"""Freelancer.com new-project alert -> Telegram.

Polls the official Freelancer API for newly posted projects and sends each one
to a Telegram chat. Standard library only. Settings come from .env (shared with app.py).

    python3 project_alert.py          run forever
    python3 project_alert.py --test   print the 3 newest projects as they would be sent
    python3 project_alert.py --send-test   send the newest project to Telegram once
"""
import gzip
import json
import re
import os
import socket
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

BASE_DIR = Path(__file__).parent
DB_PATH = BASE_DIR / "alerts.db"
API = "https://www.freelancer.com/api/projects/0.1/projects/active/"
PROJECT_URL = "https://www.freelancer.com/projects/"


# Try IPv4 first, IPv6 only as the backup: on some servers IPv6 to Telegram mostly fails, and Python
# then waits for the full timeout (40 s) on every message before it tries the next address.
_getaddrinfo = socket.getaddrinfo


def _ipv4_first(*args, **kwargs):
    return sorted(_getaddrinfo(*args, **kwargs), key=lambda x: x[0] != socket.AF_INET)


socket.getaddrinfo = _ipv4_first


def load_env():
    env = BASE_DIR / ".env"
    if env.exists():
        for line in env.read_text().splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip())


load_env()
# A token from a FREELANCER (bidder) account is needed to see client usernames;
# employer-account tokens get owner_id hidden. ALERT_TOKEN wins over FREELANCER_TOKEN.
FREELANCER_TOKEN = os.environ.get("ALERT_TOKEN") or os.environ.get("FREELANCER_TOKEN", "")
BOT_TOKEN = os.environ.get("TELEGRAM_BOT_TOKEN", "")
CHAT_ID = os.environ.get("TELEGRAM_CHAT_ID", "")
POLL_SECONDS = max(10, int(os.environ.get("ALERT_POLL_SECONDS", "15")))
# Old projects sometimes reappear in the feed (re-listed / approved late): skip anything older
# Same project (same title + client country) posted again and again: send it at most N times
MAX_REPEATS = int(os.environ.get("ALERT_MAX_REPEATS", "2"))
REPEAT_DAYS = 7
# Every SWEEP_MINUTES, re-check the latest 100 projects and send any the normal check missed
SWEEP_MINUTES = int(os.environ.get("ALERT_SWEEP_MINUTES", "30"))
SWEEP_MAX_AGE_MIN = int(os.environ.get("ALERT_SWEEP_MAX_AGE_MIN", "120"))
# If nothing was sent for this many minutes, send a short "bot is alive" status message (0 = off)
STATUS_MINUTES = int(os.environ.get("ALERT_STATUS_MINUTES", "10"))
STATS = {"new": 0, "sent": 0, "filtered": 0, "errors": 0, "last_error": ""}  # since last message
MAX_SKILLS = int(os.environ.get("ALERT_MAX_SKILLS", "7"))  # skills shown per alert
MAX_AGE_MIN = int(os.environ.get("ALERT_MAX_AGE_MIN", "15"))
TZ = timezone(timedelta(hours=int(os.environ.get("TZ_HOURS", "9"))))
# Optional filters (empty = send everything)
SKILLS = {s.strip().lower() for s in os.environ.get("ALERT_SKILLS", "").split(",") if s.strip()}
KEYWORDS = [s.strip().lower() for s in os.environ.get("ALERT_KEYWORDS", "").split(",") if s.strip()]
# Block lists: skip a project if one of these appears in its title or skills (ALERT_EXCLUDE),
# or anywhere incl. the description (ALERT_EXCLUDE_DESC). Words of 1-2 letters (X, PE) match
# only as whole UPPERCASE words; everything else ignores case, and "-" counts as a space.
def _patterns(name):
    out = []
    for w in (x.strip() for x in os.environ.get(name, "").split(",")):
        if not w:
            continue
        body = r"[\s\-]*".join(re.escape(part) for part in w.split())
        flags = 0 if len(w) <= 2 else re.IGNORECASE
        out.append((w, re.compile(rf"(?<![\w]){body}(?![\w])", flags)))
    return out


EXCLUDE = _patterns("ALERT_EXCLUDE")
EXCLUDE_TITLE = _patterns("ALERT_EXCLUDE_TITLE")  # checked in the title only
# Skip projects where at least this share of skills is in these Freelancer categories
SKIP_CATEGORIES = {s.strip().lower() for s in os.environ.get("ALERT_SKIP_CATEGORIES", "").split(",")
                   if s.strip()}
# Clients from these countries asking for beginner designers are skipped
BEGINNER_COUNTRIES = {s.strip().upper() for s in
                      os.environ.get("ALERT_BEGINNER_COUNTRIES", "").split(",") if s.strip()}
BEGINNER_WORDS = _patterns("ALERT_BEGINNER_WORDS")
CATEGORY_SHARE = float(os.environ.get("ALERT_CATEGORY_SHARE", "0.5"))
EXCLUDE_DESC = _patterns("ALERT_EXCLUDE_DESC")
# Fixed projects whose maximum budget (in the project's own currency) is below this are skipped
MIN_BUDGET = float(os.environ.get("ALERT_MIN_BUDGET", "0") or 0)
MIN_HOURLY = float(os.environ.get("ALERT_MIN_HOURLY", "0") or 0)   # same for hourly rates
# Only projects in these currencies (empty = all)
ALLOW_CURRENCIES = {s.strip().upper() for s in os.environ.get("ALERT_CURRENCIES", "").split(",")
                    if s.strip()}
SKIP_CURRENCIES = {s.strip().upper() for s in os.environ.get("ALERT_SKIP_CURRENCIES", "").split(",")
                   if s.strip()}
MIN_USD = float(os.environ.get("ALERT_MIN_USD", "0") or 0)          # compares the budget maximum
# Only clients from these countries (2-letter codes); empty = all countries
ALLOW_COUNTRIES = {s.strip().upper() for s in os.environ.get("ALERT_COUNTRIES", "").split(",")
                   if s.strip()}
SKIP_COUNTRIES = {s.strip().upper() for s in os.environ.get("ALERT_SKIP_COUNTRIES", "").split(",")
                  if s.strip()}


def log(msg):
    print(f"{datetime.now(TZ):%Y-%m-%d %H:%M:%S} {msg}", flush=True)


# ---------------------------------------------------------------- storage
def db():
    c = sqlite3.connect(DB_PATH, timeout=30)
    c.execute("CREATE TABLE IF NOT EXISTS seen (id INTEGER PRIMARY KEY, seen_at INTEGER)")
    c.execute("CREATE TABLE IF NOT EXISTS posts (key TEXT, project_id INTEGER PRIMARY KEY, at INTEGER)")
    c.execute("CREATE INDEX IF NOT EXISTS ix_posts_key ON posts(key)")
    return c


def setting(key, value=None):
    """Read (value=None) or write a small persistent setting."""
    with db() as c:
        c.execute("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)")
        if value is None:
            row = c.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
            return row[0] if row else None
        c.execute("INSERT OR REPLACE INTO settings VALUES (?,?)", (key, str(value)))
        return value


def today():
    return datetime.now(TZ).strftime("%Y-%m-%d")


def log_filtered(p, reason):
    """Remember a filtered project (for the "All" command); kept 7 days."""
    now = int(time.time())
    with db() as c:
        c.execute("CREATE TABLE IF NOT EXISTS filtered (seq INTEGER PRIMARY KEY AUTOINCREMENT,"
                  " id INTEGER UNIQUE, title TEXT, url TEXT, reason TEXT, at INTEGER)")
        c.execute("INSERT OR REPLACE INTO filtered (id, title, url, reason, at) VALUES (?,?,?,?,?)",
                  (p["id"], p.get("title") or "", project_url(p), reason, now))
        c.execute("DELETE FROM filtered WHERE at < ?", (now - 7 * 86400,))


def count(kind, project=None):
    """Add 1 to today's 'sent' or 'filtered' counter; remember sent projects for /last."""
    with db() as c:
        c.execute("CREATE TABLE IF NOT EXISTS daily (day TEXT PRIMARY KEY, sent INTEGER DEFAULT 0,"
                  " filtered INTEGER DEFAULT 0)")
        c.execute("INSERT OR IGNORE INTO daily (day) VALUES (?)", (today(),))
        c.execute(f"UPDATE daily SET {kind}={kind}+1 WHERE day=?", (today(),))
        if project:
            c.execute("CREATE TABLE IF NOT EXISTS sent_log (id INTEGER PRIMARY KEY, title TEXT,"
                      " url TEXT, budget TEXT, at INTEGER)")
            c.execute("INSERT OR REPLACE INTO sent_log VALUES (?,?,?,?,?)",
                      (project["id"], project.get("title"), project_url(project),
                       budget_line(project), int(time.time())))
            c.execute("DELETE FROM sent_log WHERE at < ?", (int(time.time()) - 30 * 86400,))


def save_batch(items):
    """Store a status report's skipped projects; return its id (used by the View All button)."""
    now = int(time.time())
    with db() as c:
        c.execute("CREATE TABLE IF NOT EXISTS batches (id INTEGER PRIMARY KEY AUTOINCREMENT,"
                  " at INTEGER, items TEXT)")
        c.execute("DELETE FROM batches WHERE at < ?", (now - 7 * 86400,))
        return c.execute("INSERT INTO batches (at, items) VALUES (?,?)",
                         (now, json.dumps(items))).lastrowid


def load_batch(batch_id):
    with db() as c:
        c.execute("CREATE TABLE IF NOT EXISTS batches (id INTEGER PRIMARY KEY AUTOINCREMENT,"
                  " at INTEGER, items TEXT)")
        row = c.execute("SELECT at, items FROM batches WHERE id=?", (batch_id,)).fetchone()
    return (row[0], json.loads(row[1])) if row else (None, None)


def repeat_key(p):
    title = "".join(ch for ch in (p.get("title") or "").lower() if ch.isalnum())
    country = ((p.get("owner_info") or {}).get("country") or {}).get("code") or ""
    return f"{country.lower()}|{title}"


def times_posted(p):
    """Record this posting and return how many times this project has been posted (incl. this)."""
    now, key = int(time.time()), repeat_key(p)
    with db() as c:
        c.execute("DELETE FROM posts WHERE at < ?", (now - REPEAT_DAYS * 86400,))
        c.execute("INSERT OR IGNORE INTO posts VALUES (?,?,?)", (key, p["id"], now))
        return c.execute("SELECT COUNT(*) FROM posts WHERE key=?", (key,)).fetchone()[0]


def filter_new(ids):
    with db() as c:
        known = {r[0] for r in c.execute(
            f"SELECT id FROM seen WHERE id IN ({','.join('?' * len(ids))})", ids)} if ids else set()
    return [i for i in ids if i not in known]


def mark_seen(ids):
    now = int(time.time())
    with db() as c:
        c.executemany("INSERT OR IGNORE INTO seen VALUES (?,?)", [(i, now) for i in ids])
        c.execute("DELETE FROM seen WHERE seen_at < ?", (now - 30 * 86400,))  # keep 30 days


# ---------------------------------------------------------------- Freelancer API
def fetch_projects(limit=50):
    params = {"limit": limit, "sort_field": "submitdate", "job_details": "true",
              "full_description": "true",
              "owner_info": "true", "user_details": "true", "compact": "true"}
    headers = {"User-Agent": "project-alert/1.0", "Accept-Encoding": "gzip"}  # ~6x less data
    if FREELANCER_TOKEN:
        headers["freelancer-oauth-v1"] = FREELANCER_TOKEN
    req = urllib.request.Request(f"{API}?{urllib.parse.urlencode(params)}", headers=headers)
    with urllib.request.urlopen(req, timeout=30) as r:
        raw = r.read()
        if r.headers.get("Content-Encoding") == "gzip":  # plain answers still work
            raw = gzip.decompress(raw)
        data = json.loads(raw)
    if data.get("status") != "success":
        raise RuntimeError(f"Freelancer API error: {data.get('message', data)}")
    res = data["result"]
    users = res.get("users") or {}
    projects = res.get("projects", [])
    for p in projects:  # attach the client's username when the API reveals it
        u = users.get(str(p.get("owner_id"))) or {}
        p["owner_username"] = u.get("username")
    return projects


# ---------------------------------------------------------------- formatting
def flag(code):
    code = (code or "").upper()
    if len(code) != 2 or not code.isalpha():
        return "🌐"
    return "".join(chr(0x1F1E6 + ord(ch) - ord("A")) for ch in code)


def money(x):
    return f"{x:,.0f}" if x is not None else ""


def budget_line(p):
    b = p.get("budget") or {}
    cur = p.get("currency") or {}
    sign, code = cur.get("sign") or "", (cur.get("code") or "").upper()
    lo, hi = b.get("minimum"), b.get("maximum")

    def rng(a, z, pre="", post=""):
        return f"{pre}{money(a)} – {money(z)}{post}" if z else f"{pre}{money(a)}+{post}"

    if code and code != "USD":  # e.g. 100 – 250 GBP (127 – 318 USD)
        amount = rng(lo, hi, post=f" {code}")
        rate = cur.get("exchange_rate")
        if rate and (lo or hi):
            amount += f" ({rng(lo * rate if lo else None, hi * rate if hi else None, post=' USD')})"
    else:
        amount = rng(lo, hi, pre=sign or "$")
    if p.get("type") == "hourly":
        return f"🟠 Hourly {amount}"
    return f"🟢 Fixed {amount}"


def esc(s):
    return (s or "").replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def format_message(p):
    country = (p.get("owner_info") or {}).get("country") or {}
    code = (country.get("code") or "").upper()
    name = country.get("name") or "Unknown"
    posted = datetime.fromtimestamp(p.get("time_submitted") or p.get("submitdate") or time.time(), TZ)
    url = project_url(p)
    skills = ", ".join(j["name"] for j in (p.get("jobs") or [])[:MAX_SKILLS])
    return "\n".join([
        f"{flag(code)} {esc(name)} ({posted:%H:%M})",
        f"Title: {esc(p.get('title'))}",
        f"👤{esc(p.get('owner_username') or 'hidden')} | {posted:%b} {posted.day}, {posted:%Y}",
        f"<code>{esc(url)}</code>",  # tap to copy in Telegram (the button opens it)
        f"Skills: {esc(skills)}",
        esc(budget_line(p)),
    ])


def blocked(p):
    """Return the reason a project is blocked, or None."""
    if p.get("local"):
        return "local project"
    if (p.get("upgrades") or {}).get("fulltime"):
        return "full-time project"
    jobs = p.get("jobs") or []
    if SKIP_CATEGORIES and jobs:
        hits = [j for j in jobs if ((j.get("category") or {}).get("name") or "").lower()
                in SKIP_CATEGORIES]
        if len(hits) / len(jobs) >= CATEGORY_SHARE:
            return f"{hits[0]['category']['name']} project"
    country = (((p.get("owner_info") or {}).get("country") or {}).get("code") or "").upper()
    if country in BEGINNER_COUNTRIES:
        design = "design" in (p.get("title") or "").lower() or any(
            ((j.get("category") or {}).get("name") or "").startswith("Design") for j in jobs)
        text = f"{p.get('title', '')} {p.get('description') or p.get('preview_description') or ''}"
        if design and any(rx.search(text) for _, rx in BEGINNER_WORDS):
            return f"beginner designer wanted ({country})"
    for word, rx in EXCLUDE_TITLE:
        if rx.search(p.get("title") or ""):
            return f"title word: {word}"
    short = f"{p.get('title', '')} | " + " | ".join(j["name"] for j in jobs)
    for word, rx in EXCLUDE:
        if rx.search(short):
            return word
    full = f"{short} | {p.get('description') or p.get('preview_description') or ''}"
    for word, rx in EXCLUDE_DESC:
        if rx.search(full):
            return word
    return None


def skip_reason(p):
    """Why a project is filtered out, or None if it should be sent."""
    word = blocked(p)
    if word:
        return word if word.endswith(("project", ")")) or ":" in word else f"blocked word: {word}"
    cur = ((p.get("currency") or {}).get("code") or "").upper()
    if cur in SKIP_CURRENCIES or (ALLOW_CURRENCIES and cur not in ALLOW_CURRENCIES):
        return f"currency: {cur or '?'}"
    b = p.get("budget") or {}
    top = b.get("maximum") or b.get("minimum") or 0  # max of the range; "$30+" -> 30; none -> 0
    if p.get("type") == "hourly" and top < MIN_HOURLY:
        return f"hourly under {MIN_HOURLY:g}/hr"
    if p.get("type") != "hourly" and top < MIN_BUDGET:
        return f"budget under {MIN_BUDGET:g}"
    cinfo = (p.get("owner_info") or {}).get("country") or {}
    country = (cinfo.get("code") or "").upper()
    if (country and country in SKIP_COUNTRIES) or (ALLOW_COUNTRIES and country not in ALLOW_COUNTRIES):
        return f"country: {cinfo.get('name') or 'unknown'}"
    if SKILLS and not SKILLS & {j["name"].lower() for j in (p.get("jobs") or [])}:
        return "skills filter"
    if KEYWORDS:
        text = f"{p.get('title', '')} {p.get('preview_description', '')}".lower()
        if not any(k in text for k in KEYWORDS):
            return "keywords filter"
    if MIN_USD:
        rate = (p.get("currency") or {}).get("exchange_rate") or 1
        if top * rate < MIN_USD:
            return f"under {MIN_USD:g} USD"
    return None


def wanted(p):
    return skip_reason(p) is None


# ---------------------------------------------------------------- Telegram
def project_url(p):
    return PROJECT_URL + p["seo_url"] if p.get("seo_url") else f"{PROJECT_URL}{p['id']}"


def send_project(p):
    send_telegram(format_message(p), button_url=project_url(p))


def send_telegram(text, button_url=None, buttons=None):
    fields = {"chat_id": CHAT_ID, "text": text, "parse_mode": "HTML",
              "disable_web_page_preview": "true"}
    if button_url:  # "Open project" button under the message
        buttons = [{"text": "Open project", "url": button_url}]
    if buttons:
        fields["reply_markup"] = json.dumps({"inline_keyboard": [buttons]})
    return telegram("sendMessage", fields)


def telegram(method, fields, timeout=30):
    body = urllib.parse.urlencode(fields).encode()
    url = f"https://api.telegram.org/bot{BOT_TOKEN}/{method}"
    for attempt in range(5):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, data=body),
                                        timeout=timeout + 10) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            info = {}
            try:
                info = json.load(e)
            except Exception:
                pass
            if e.code == 429:  # Telegram rate limit: wait as told
                time.sleep(int((info.get("parameters") or {}).get("retry_after", 5)) + 1)
                continue
            raise RuntimeError(f"Telegram HTTP {e.code}: {info.get('description', '')}")
        except urllib.error.URLError:
            time.sleep(3 * (attempt + 1))
    raise RuntimeError("Telegram: gave up after retries")


# ---------------------------------------------------------------- main loop
def poll_once(first_run=False, limit=50, max_age_min=None, label=""):
    projects = fetch_projects(limit)
    new_ids = filter_new([p["id"] for p in projects])
    if first_run:  # don't flood the chat with everything already posted
        for p in projects:
            if p["id"] in new_ids:
                times_posted(p)
        mark_seen(new_ids)
        log(f"started: {len(new_ids)} existing projects marked as seen")
        return
    new = sorted((p for p in projects if p["id"] in new_ids),
                 key=lambda p: p.get("time_submitted") or 0)
    sent, repeats = 0, 0
    cutoff = time.time() - (max_age_min or MAX_AGE_MIN) * 60
    for p in new:
        repeated = times_posted(p) > MAX_REPEATS
        repeats += repeated
        too_old = (p.get("time_submitted") or time.time()) < cutoff
        reason = ("posted 3+ times" if repeated else
                  "old project re-listed" if too_old else skip_reason(p))
        if reason is None and PAUSED.is_set():
            reason = "bot paused"
        if reason is None:
            send_project(p)
            count("sent", p)
            sent += 1
            STATS["last_sent"] = time.time()
            time.sleep(1.1)  # stay under Telegram's per-chat limit
        else:
            count("filtered")
            log_filtered(p, reason)
            STATS["filtered"] += 1
        mark_seen([p["id"]])  # mark one by one so a crash doesn't resend everything
    STATS["new"] += len(new)
    STATS["sent"] += sent
    if new or label:
        log(f"{label}{len(new)} new, {sent} sent" + (f", {repeats} repeat(s) skipped" if repeats else ""))


def send_status():
    mins = STATUS_MINUTES
    since = STATS.get("since") or time.time()
    lines = [f"🟢 Bot running | {datetime.now(TZ):%H:%M}",
             f"No new matching project in the last {mins} min.",
             f"Since {datetime.fromtimestamp(since, TZ):%H:%M}: {STATS['new']} new projects, "
             f"{STATS['sent']} sent, {STATS['filtered']} filtered."]
    if STATS["errors"]:
        lines = [f"⚠️ Bot running with errors | {datetime.now(TZ):%H:%M}",
                 f"No project sent in the last {mins} min.",
                 f"{STATS['errors']} error(s), last: {STATS['last_error'][:200]}"]
    send_telegram(esc("\n".join(lines)))  # no View All button (removed on request)
    STATS.update(new=0, sent=0, filtered=0, errors=0, last_error="", last_sent=time.time(),
                 since=time.time())


def send_batch(batch_id):
    at, items = load_batch(batch_id)
    if items is None:
        send_telegram("This list has expired (lists are kept for 7 days).")
        return
    sent = [it for it in items if it.get("sent")]
    filtered = [it for it in items if not it.get("sent")]
    parts = [f"📋 All projects ({len(items)}) | report {datetime.fromtimestamp(at, TZ):%H:%M}"]
    for title, group in ((f"✅ Sent ({len(sent)})", sent), (f"⛔ Filtered ({len(filtered)})", filtered)):
        if not group:
            continue
        parts.append(f"<b>{title}</b>")
        for i, it in enumerate(group, 1):
            entry = f"{i}. {esc(it['title'])}\n<code>{esc(it['url'])}</code>"  # tap link to copy
            if not it.get("sent"):
                entry += f"\n⛔ {esc(it['reason'])}"
            parts.append(entry)
    chunks, cur = [], ""
    for part in parts:  # Telegram limit is 4096 chars per message
        if cur and len(cur) + len(part) + 2 > 3800:
            chunks.append(cur)
            cur = part
        else:
            cur = f"{cur}\n\n{part}" if cur else part
    chunks.append(cur)
    for ch in chunks:
        send_telegram(ch)
        time.sleep(1.1)


def button_listener():
    """Answer taps on the View All button (long-polls Telegram for button presses)."""
    offset = None
    while True:
        try:
            fields = {"timeout": 25, "allowed_updates": json.dumps(["callback_query", "message"])}
            if offset:
                fields["offset"] = offset
            res = telegram("getUpdates", fields, timeout=25)
            for u in res.get("result", []):
                offset = u["update_id"] + 1
                m = u.get("message") or {}
                if m and str((m.get("chat") or {}).get("id")) == str(CHAT_ID):
                    try:
                        handle_command((m.get("text") or "").strip())
                    except Exception as e:
                        send_telegram(esc(f"⚠️ Command failed: {e}"))
                    continue
                q = u.get("callback_query") or {}
                chat = ((q.get("message") or {}).get("chat") or {}).get("id")
                data = q.get("data") or ""
                if not q or str(chat) != str(CHAT_ID):
                    continue
                telegram("answerCallbackQuery", {"callback_query_id": q["id"]})
                if data.startswith("all:"):
                    send_batch(int(data[4:]))
        except Exception as e:
            log(f"button listener error: {e}")
            time.sleep(5)


# ---------------------------------------------------------------- Telegram commands
PAUSED = threading.Event()

HELP = """🤖 Commands
/status – is the bot running, today's numbers
/filters – your current filter settings
/pause – stop sending alerts (bot keeps running)
/resume – start sending alerts again
/last – the last 5 projects sent to you
All – every filtered project since 00:00 JST (or since your last "All")
/skip word – add a blocked word (title + skills)
/unskip word – remove a blocked word
/help – this list"""


def _ago(sec):
    sec = int(sec)
    d, h, m = sec // 86400, sec % 86400 // 3600, sec % 3600 // 60
    return f"{d}d {h}h {m}m" if d else f"{h}h {m}m"


def cmd_status():
    with db() as c:
        c.execute("CREATE TABLE IF NOT EXISTS daily (day TEXT PRIMARY KEY, sent INTEGER DEFAULT 0,"
                  " filtered INTEGER DEFAULT 0)")
        row = c.execute("SELECT sent, filtered FROM daily WHERE day=?", (today(),)).fetchone()
    sent, filtered = row or (0, 0)
    state = "⏸ Paused (send /resume)" if PAUSED.is_set() else "🟢 Running"
    lines = [f"{state} | {datetime.now(TZ):%H:%M}",
             f"Up for {_ago(time.time() - STATS.get('started', time.time()))}, "
             f"checks every {POLL_SECONDS}s",
             f"Today: {sent} sent, {filtered} filtered",
             f"Since start: {STATS['new']} new, {STATS['sent']} sent, {STATS['filtered']} filtered",
             f"Last check: {_ago(time.time() - STATS.get('last_check', time.time()))} ago"
             + (" ⚠️" if time.time() - STATS.get("last_check", time.time()) > 5 * POLL_SECONDS
                else " ✅")]
    if STATS.get("errors"):
        lines.append(f"⚠️ {STATS['errors']} error(s), last: {STATS['last_error'][:200]}")
    else:
        lines.append("No errors")
    return "\n".join(lines)


def cmd_filters():
    def show(xs):
        xs = sorted(xs)
        return ", ".join(xs) if xs else "all"
    return "\n".join([
        "⚙️ Filters",
        f"Countries ({len(ALLOW_COUNTRIES)}): {show(ALLOW_COUNTRIES)}",
        f"Currencies: {show(ALLOW_CURRENCIES)}" + (f" | never: {show(SKIP_CURRENCIES)}"
                                                    if SKIP_CURRENCIES else ""),
        f"Fixed min: {MIN_BUDGET:g} | Hourly min: {MIN_HOURLY:g}/hr (max of range, own currency)",
        f"Skip categories (≥{CATEGORY_SHARE:.0%} of skills): {show(c.title() for c in SKIP_CATEGORIES) if SKIP_CATEGORIES else 'none'}",
        f"Beginner designers skipped from: {show(BEGINNER_COUNTRIES) if BEGINNER_COUNTRIES else 'none'}",
        f"Same project max {MAX_REPEATS}x in 7 days | skip if older than {MAX_AGE_MIN} min",
        f"Blocked words (title + skills): {', '.join(w for w, _ in EXCLUDE) or 'none'}",
        f"Blocked words (also description): {', '.join(w for w, _ in EXCLUDE_DESC) or 'none'}",
        f"Blocked title words: {', '.join(w for w, _ in EXCLUDE_TITLE) or 'none'}",
    ])


def cmd_last():
    with db() as c:
        c.execute("CREATE TABLE IF NOT EXISTS sent_log (id INTEGER PRIMARY KEY, title TEXT,"
                  " url TEXT, budget TEXT, at INTEGER)")
        rows = c.execute("SELECT title, url, budget, at FROM sent_log ORDER BY at DESC LIMIT 5"
                         ).fetchall()
    if not rows:
        return None, "No projects sent yet."
    parts = ["🕘 Last 5 sent"]
    for i, (title, url, budget, at) in enumerate(rows, 1):
        parts.append(f"{i}. {esc(title)} ({datetime.fromtimestamp(at, TZ):%H:%M})\n"
                     f"<code>{esc(url)}</code>\n{esc(budget)}")
    return "\n\n".join(parts), None


def set_env(key, value):
    """Change one KEY=value line in .env (add it if missing)."""
    env = BASE_DIR / ".env"
    lines = env.read_text().splitlines()
    for i, line in enumerate(lines):
        if line.startswith(f"{key}="):
            lines[i] = f"{key}={value}"
            break
    else:
        lines.append(f"{key}={value}")
    env.write_text("\n".join(lines) + "\n")


def change_blocked(word, add):
    global EXCLUDE
    words = [w for w, _ in EXCLUDE]
    low = [w.lower() for w in words]
    if add:
        if word.lower() in low:
            return f"“{word}” is already blocked."
        words.append(word)
    else:
        if word.lower() not in low:
            return f"“{word}” is not in the blocked words (title + skills)."
        words = [w for w in words if w.lower() != word.lower()]
    os.environ["ALERT_EXCLUDE"] = ",".join(words)
    set_env("ALERT_EXCLUDE", ",".join(words))
    EXCLUDE = _patterns("ALERT_EXCLUDE")
    return (f"⛔ Now skipping projects with “{word}” in the title or skills." if add else
            f"✅ “{word}” removed from blocked words.") + f"\n{len(words)} blocked words."


def send_chunked(parts):
    """Send text parts joined by blank lines, split under Telegram's 4096-char limit."""
    chunks, cur = [], ""
    for part in parts:
        if cur and len(cur) + len(part) + 2 > 3800:
            chunks.append(cur)
            cur = part
        else:
            cur = f"{cur}\n\n{part}" if cur else part
    chunks.append(cur)
    for ch in chunks:
        send_telegram(ch)
        time.sleep(1.1)


def send_all_filtered():
    midnight = int(datetime.now(TZ).replace(hour=0, minute=0, second=0, microsecond=0).timestamp())
    last_at = float(setting("last_all") or 0)
    last_row = int(setting("last_all_row") or 0)  # newest row already shown by "All"
    with db() as c:
        c.execute("CREATE TABLE IF NOT EXISTS filtered (seq INTEGER PRIMARY KEY AUTOINCREMENT,"
                  " id INTEGER UNIQUE, title TEXT, url TEXT, reason TEXT, at INTEGER)")
        rows = c.execute("SELECT seq, title, url, reason, at FROM filtered"
                         " WHERE at >= ? AND seq > ? ORDER BY seq",
                         (midnight, last_row if last_at >= midnight else 0)).fetchall()
        top = c.execute("SELECT MAX(seq) FROM filtered").fetchone()[0] or 0
    setting("last_all", time.time())
    setting("last_all_row", max(top, last_row))
    since = last_at if last_at >= midnight else midnight
    label = "your last “All”" if last_at >= midnight else "00:00 JST"
    head = (f"⛔ Filtered projects since {label} ({datetime.fromtimestamp(since, TZ):%H:%M}): "
            f"{len(rows)}")
    if not rows:
        send_telegram(esc(head + "\nNothing new was filtered."))
        return
    parts = [esc(head)]
    for i, (_, title, url, reason, at) in enumerate(rows, 1):
        parts.append(f"{i}. {esc(title)} ({datetime.fromtimestamp(at, TZ):%H:%M})\n"
                     f"<code>{esc(url)}</code>\n⛔ {esc(reason)}")
    send_chunked(parts)


def handle_command(text):
    if not text:
        return
    cmd, _, arg = text.partition(" ")
    cmd = cmd.lower().split("@")[0]  # /status@freenewproject_bot -> /status
    arg = arg.strip()
    if cmd in ("all", "/all"):
        send_all_filtered()
    elif cmd in ("/start", "/help"):
        send_telegram(esc(HELP))
    elif cmd == "/status":
        send_telegram(esc(cmd_status()))
    elif cmd == "/filters":
        send_telegram(esc(cmd_filters()))
    elif cmd == "/pause":
        PAUSED.set()
        setting("paused", "1")
        log("paused from Telegram")
        send_telegram("⏸ Paused. No alerts or status reports until you send /resume.")
    elif cmd == "/resume":
        PAUSED.clear()
        setting("paused", "0")
        log("resumed from Telegram")
        send_telegram("▶️ Resumed. New projects will be sent again.\n"
                      "(Projects posted while paused are not sent.)")
    elif cmd == "/last":
        html, plain = cmd_last()
        send_telegram(html or esc(plain))
    elif cmd in ("/skip", "/unskip"):
        if not arg or "," in arg:
            send_telegram(esc(f"Usage: {cmd} word   (one word or phrase, no commas)"))
        else:
            send_telegram(esc(change_blocked(arg, cmd == "/skip")))
            log(f"{cmd} {arg} from Telegram")
    else:
        send_telegram("Unknown command. Send /help to see what I can do.")



def main():
    if "--test" in sys.argv:
        for p in fetch_projects(3):
            print(format_message(p), end="\n\n")
        return
    if not (BOT_TOKEN and CHAT_ID):
        raise SystemExit("Add TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID to .env")
    if "--send-test" in sys.argv:
        send_project(fetch_projects(1)[0])
        print("sent")
        return

    with db() as c:
        first_run = c.execute("SELECT COUNT(*) FROM seen").fetchone()[0] == 0
    log(f"project alert running, every {POLL_SECONDS}s, catch-up check every {SWEEP_MINUTES} min")
    last_sweep = 0.0  # also run a catch-up right after start (covers downtime)
    STATS["last_sent"] = STATS["since"] = STATS["started"] = time.time()
    if setting("paused") == "1":
        PAUSED.set()
        log("starting paused (send /resume in Telegram)")
    threading.Thread(target=button_listener, daemon=True).start()
    while True:
        try:
            poll_once(first_run)
            STATS["last_check"] = time.time()
            if not first_run and SWEEP_MINUTES and time.time() - last_sweep >= SWEEP_MINUTES * 60:
                last_sweep = time.time()
                poll_once(limit=100, max_age_min=SWEEP_MAX_AGE_MIN, label="catch-up (latest 100): ")
            first_run = False
        except Exception as e:  # network hiccups etc.: keep going
            log(f"error: {e}")
            STATS["errors"] += 1
            STATS["last_error"] = str(e)
        try:
            if PAUSED.is_set():
                STATS["last_sent"] = time.time()  # no status reports while paused
            elif STATUS_MINUTES and time.time() - STATS["last_sent"] >= STATUS_MINUTES * 60:
                send_status()
                log("status message sent")
        except Exception as e:
            log(f"status error: {e}")
        time.sleep(POLL_SECONDS)


if __name__ == "__main__":
    main()
