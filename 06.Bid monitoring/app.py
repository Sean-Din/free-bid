"""Freelancer.com bid monitor.

Track a freelancer by username, pull their bids from the official Freelancer API,
store them in SQLite, and show project links + bid counts per day / week / month.
"""
import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class HTTPException(Exception):
    def __init__(self, status, detail):
        super().__init__(detail)
        self.status, self.detail = status, detail

BASE_DIR = Path(__file__).parent
DB_PATH = BASE_DIR / "bids.db"
API = "https://www.freelancer.com/api"
PROJECT_URL = "https://www.freelancer.com/projects/"


def load_env():
    env = BASE_DIR / ".env"
    if env.exists():
        for line in env.read_text().splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip())


load_env()
TOKEN = os.environ.get("FREELANCER_TOKEN", "")
KEEP_DAYS = int(os.environ.get("KEEP_DAYS", "14"))  # only keep bids from the last N days
# A "day" runs from DAY_START_HOUR to DAY_START_HOUR next day, in UTC+TZ_HOURS (default 05:00 JST)
TZ_HOURS = int(os.environ.get("TZ_HOURS", "9"))
DAY_START_HOUR = int(os.environ.get("DAY_START_HOUR", "5"))
TZ = timezone(timedelta(hours=TZ_HOURS))
DAY_SHIFT = (TZ_HOURS - DAY_START_HOUR) * 3600  # add to a unix ts, then take the UTC date
DAY_SQL = f"date(b.time_submitted + {DAY_SHIFT}, 'unixepoch')"
SYNC_MINUTES = int(os.environ.get("SYNC_MINUTES", "30"))      # auto-sync interval (0 = off)
HOST = os.environ.get("HOST", "127.0.0.1")                    # 0.0.0.0 = reachable from outside
# Login: viewers can look, admin can also Track / Untrack / Sync. Empty = login disabled.
VIEW_PASSWORD = os.environ.get("VIEW_PASSWORD", "")
ADMIN_PASSWORD = os.environ.get("ADMIN_PASSWORD", "")
SECRET = (os.environ.get("SECRET_KEY") or secrets.token_hex(32)).encode()
SESSION_DAYS = 30
COOKIE = "bm_session"


# ---------------------------------------------------------------- auth
def make_session(role):
    payload = f"{role}|{int(time.time()) + SESSION_DAYS * 86400}"
    sig = hmac.new(SECRET, payload.encode(), hashlib.sha256).hexdigest()
    return f"{payload}|{sig}"


def read_session(value):
    """Return 'admin' / 'viewer' for a valid cookie, else None."""
    try:
        role, exp, sig = value.split("|")
        good = hmac.new(SECRET, f"{role}|{exp}".encode(), hashlib.sha256).hexdigest()
        if hmac.compare_digest(sig, good) and int(exp) > time.time() and role in ("admin", "viewer"):
            return role
    except (ValueError, AttributeError):
        pass
    return None


def check_password(pw):
    if ADMIN_PASSWORD and hmac.compare_digest(pw.encode(), ADMIN_PASSWORD.encode()):
        return "admin"
    if VIEW_PASSWORD and hmac.compare_digest(pw.encode(), VIEW_PASSWORD.encode()):
        return "viewer"
    return None


_failed = {}  # ip -> (count, first_fail_time): slow down password guessing
_failed_lock = threading.Lock()


def login_blocked(ip):
    with _failed_lock:
        count, since = _failed.get(ip, (0, 0))
        if time.time() - since > 900:
            _failed.pop(ip, None)
            return False
        return count >= 10  # 10 wrong passwords -> locked for 15 minutes


def login_failed(ip):
    with _failed_lock:
        now = time.time()
        for k in [k for k, (_, s) in _failed.items() if now - s > 900]:
            del _failed[k]  # forget expired entries so the dict can't grow forever
        count, since = _failed.get(ip, (0, now))
        _failed[ip] = (count + 1, since)


# ---------------------------------------------------------------- database
def db():
    conn = sqlite3.connect(DB_PATH, timeout=30)  # wait instead of "database is locked"
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    with db() as c:
        c.executescript("""
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY, username TEXT UNIQUE, display_name TEXT,
            country TEXT, added_at INTEGER, last_sync INTEGER
        );
        CREATE TABLE IF NOT EXISTS projects (
            id INTEGER PRIMARY KEY, title TEXT, seo_url TEXT, currency TEXT,
            budget_min REAL, budget_max REAL, type TEXT, skills TEXT, status TEXT,
            usd_rate REAL
        );
        CREATE TABLE IF NOT EXISTS bids (
            id INTEGER PRIMARY KEY, bidder_id INTEGER, project_id INTEGER,
            amount REAL, period INTEGER, time_submitted INTEGER,
            award_status TEXT, retracted INTEGER, sealed INTEGER
        );
        CREATE INDEX IF NOT EXISTS ix_bids_bidder_time ON bids(bidder_id, time_submitted);
        -- Won (awarded) bids: kept for all time, not pruned with KEEP_DAYS
        CREATE TABLE IF NOT EXISTS wins (
            bid_id INTEGER PRIMARY KEY, bidder_id INTEGER, project_id INTEGER,
            title TEXT, seo_url TEXT, currency TEXT, usd_rate REAL, type TEXT, skills TEXT,
            budget_min REAL, budget_max REAL, hireme INTEGER,
            amount REAL, period INTEGER, sealed INTEGER,
            project_posted INTEGER, bid_submitted INTEGER, time_awarded INTEGER,
            time_accepted INTEGER, work_status TEXT, paid_status TEXT,
            country TEXT, country_code TEXT, city TEXT
        );
        CREATE INDEX IF NOT EXISTS ix_wins_bidder_awarded ON wins(bidder_id, time_awarded);
        -- Platform-wide top earners (refreshed daily from Freelancer's directory top list)
        CREATE TABLE IF NOT EXISTS platform_earners (
            user_id INTEGER PRIMARY KEY, username TEXT, display_name TEXT, country TEXT,
            dir_rank INTEGER, reviews INTEGER,
            earned_week REAL, earned_month REAL, earned_year REAL,
            won_week INTEGER, won_month INTEGER, won_year INTEGER,
            top_title TEXT, top_url TEXT, top_usd REAL, updated_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
        -- Payment tracking: the API gives each project's paid total but not when it was paid.
        -- paid_seen keeps the last total we saw; payments logs every increase on the day we saw it.
        CREATE TABLE IF NOT EXISTS paid_seen (
            bid_id INTEGER PRIMARY KEY, bidder_id INTEGER,
            baseline_paid REAL, last_paid REAL, first_seen INTEGER
        );
        CREATE TABLE IF NOT EXISTS payments (
            bid_id INTEGER, bidder_id INTEGER, seen_at INTEGER, delta_paid REAL, usd_rate REAL
        );
        CREATE INDEX IF NOT EXISTS ix_payments_bidder ON payments(bidder_id, seen_at);
        """)
        cols = [r[1] for r in c.execute("PRAGMA table_info(projects)")]
        for col in ("usd_rate REAL", "country TEXT", "country_code TEXT", "city TEXT"):
            if col.split()[0] not in cols:  # migrate databases created before this column
                c.execute(f"ALTER TABLE projects ADD COLUMN {col}")
        wcols = [r[1] for r in c.execute("PRAGMA table_info(wins)")]
        if "award_status" not in wcols:
            c.execute("ALTER TABLE wins ADD COLUMN award_status TEXT DEFAULT 'awarded'")
        if "paid_amount" not in wcols:
            c.execute("ALTER TABLE wins ADD COLUMN paid_amount REAL")
        if "completed_at" not in wcols:
            c.execute("ALTER TABLE wins ADD COLUMN completed_at INTEGER")
        pcols = [r[1] for r in c.execute("PRAGMA table_info(platform_earners)")]
        if "earned_3m" not in pcols:
            for col in ("earned_3m REAL", "earned_6m REAL", "won_3m INTEGER", "won_6m INTEGER"):
                c.execute(f"ALTER TABLE platform_earners ADD COLUMN {col}")
            c.execute("DELETE FROM meta WHERE k='platform_updated'")  # refetch with the new windows


# ---------------------------------------------------------------- API client
def api_get(path, params):
    if not TOKEN:
        raise HTTPException(500, "FREELANCER_TOKEN missing in .env")
    for attempt in range(4):
        url = f"{API}{path}?{urllib.parse.urlencode(params)}"
        req = urllib.request.Request(url, headers={"freelancer-oauth-v1": TOKEN,
                                                   "User-Agent": "bid-monitor/1.0"})
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                data = json.load(r)
        except urllib.error.HTTPError as e:
            if e.code == 429:                         # rate limited: back off
                time.sleep(5 * (attempt + 1))
                continue
            try:
                data = json.load(e)
            except Exception:
                raise HTTPException(502, f"Freelancer API HTTP {e.code}")
        if data.get("status") != "success":
            raise HTTPException(502, f"Freelancer API error: {data.get('message', data)}")
        return data["result"]
    raise HTTPException(429, "Freelancer API rate limit, try again later")


def lookup_user(username):
    res = api_get("/users/0.1/users/", {"usernames[]": username})
    users = list(res.get("users", {}).values())
    if not users:
        raise HTTPException(404, f"User '{username}' not found")
    return users[0]


def sync_user(user_id):
    """Fetch bids newer than what we have (or last KEEP_DAYS on first run)."""
    with db() as c:
        row = c.execute("SELECT MAX(time_submitted) FROM bids WHERE bidder_id=?",
                        (user_id,)).fetchone()
    latest = row[0]
    keep_from = int(time.time()) - KEEP_DAYS * 86400
    cutoff = max(latest - 3600, keep_from) if latest else keep_from

    offset, new_bids = 0, 0
    while True:
        res = api_get("/projects/0.1/bids/", {
            "bidders[]": user_id, "limit": 100, "offset": offset,
            "project_details": "true", "job_details": "true",
        })
        bids = res.get("bids", [])
        if not bids:
            break
        projects = res.get("projects", {}) or {}
        with db() as c:
            for p in projects.values():
                budget = p.get("budget") or {}
                c.execute("""INSERT INTO projects
                    (id,title,seo_url,currency,budget_min,budget_max,type,skills,status,usd_rate)
                    VALUES (?,?,?,?,?,?,?,?,?,?)
                    ON CONFLICT(id) DO UPDATE SET title=excluded.title, seo_url=excluded.seo_url,
                      currency=excluded.currency, budget_min=excluded.budget_min,
                      budget_max=excluded.budget_max, type=excluded.type, skills=excluded.skills,
                      status=excluded.status, usd_rate=excluded.usd_rate""", (
                    p["id"], p.get("title"), p.get("seo_url"),
                    (p.get("currency") or {}).get("code"),
                    budget.get("minimum"), budget.get("maximum"), p.get("type"),
                    ", ".join(j["name"] for j in (p.get("jobs") or [])), p.get("status"),
                    (p.get("currency") or {}).get("exchange_rate")))
            for b in bids:
                if b["time_submitted"] < cutoff:
                    continue
                cur = c.execute("""INSERT OR REPLACE INTO bids
                    (id,bidder_id,project_id,amount,period,time_submitted,award_status,retracted,sealed)
                    VALUES (?,?,?,?,?,?,?,?,?)""", (
                    b["id"], b["bidder_id"], b["project_id"], b.get("amount"), b.get("period"),
                    b["time_submitted"], b.get("award_status"),
                    int(bool(b.get("retracted"))), int(bool(b.get("sealed")))))
                new_bids += cur.rowcount
        if min(b["time_submitted"] for b in bids) < cutoff or len(bids) < 100:
            break
        offset += 100
        time.sleep(0.4)  # be polite to the API

    prune_old()
    fill_project_countries()
    sync_wins(user_id)
    with db() as c:
        c.execute("UPDATE users SET last_sync=? WHERE id=?", (int(time.time()), user_id))
    return new_bids


WINS_MAX_PAGES = 30  # 3000 wins per freelancer is plenty


def completed_at(b):
    """When the project was marked complete (final payment usually happens then), else None."""
    if b.get("complete_status") == "complete":
        return b.get("complete_status_changed_time") or None
    return None


def spread(amount, start, end, since, now):
    """Part of `amount` that falls in [since, now] if it was paid evenly from start to end
    (end = completion date, or now while the project is still running)."""
    end = min(end or now, now)
    start = start or end
    if end <= start:                           # paid at a single moment
        return amount if start >= since else 0.0
    return amount * max(0, end - max(start, since)) / (end - start)


def record_paid(c, bid_id, bidder_id, paid, usd_rate, now):
    """Remember a project's paid total. The first time we see it, it becomes the baseline
    (dated by completion/award date); any later increase is logged as a payment made now."""
    paid = paid or 0
    row = c.execute("SELECT last_paid FROM paid_seen WHERE bid_id=?", (bid_id,)).fetchone()
    if row is None:
        c.execute("INSERT INTO paid_seen VALUES (?,?,?,?,?)", (bid_id, bidder_id, paid, paid, now))
        return paid, 0.0                       # (baseline, nothing new)
    delta = paid - (row[0] or 0)
    if abs(delta) >= 0.01:                     # paid more (or refunded): log it today
        c.execute("INSERT INTO payments VALUES (?,?,?,?,?)", (bid_id, bidder_id, now, delta, usd_rate))
        c.execute("UPDATE paid_seen SET last_paid=? WHERE bid_id=?", (paid, bid_id))
    base = c.execute("SELECT baseline_paid FROM paid_seen WHERE bid_id=?", (bid_id,)).fetchone()[0]
    return base or 0, delta


def sync_wins(user_id):
    """Fetch every award of the user: accepted ('awarded') and awaiting acceptance ('pending').
    Full list each time, so statuses stay current and declined/revoked awards disappear."""
    offset, seen = 0, set()
    for _ in range(WINS_MAX_PAGES):
        res = api_get("/projects/0.1/bids/", [
            ("bidders[]", user_id), ("award_statuses[]", "awarded"), ("award_statuses[]", "pending"),
            ("limit", 100), ("offset", offset), ("project_details", "true"), ("job_details", "true"),
        ])
        bids = res.get("bids", [])
        projects = res.get("projects", {}) or {}
        with db() as c:
            for b in bids:
                status = b.get("award_status")
                if status not in ("awarded", "pending"):
                    continue
                p = projects.get(str(b["project_id"])) or projects.get(b["project_id"]) or {}
                budget, cur = p.get("budget") or {}, p.get("currency") or {}
                seen.add(b["id"])
                c.execute("""INSERT INTO wins (bid_id,bidder_id,project_id,title,seo_url,currency,
                    usd_rate,type,skills,budget_min,budget_max,hireme,amount,period,sealed,
                    project_posted,bid_submitted,time_awarded,time_accepted,work_status,paid_status,
                    award_status,paid_amount,completed_at)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                    ON CONFLICT(bid_id) DO UPDATE SET title=excluded.title,
                      seo_url=excluded.seo_url, currency=excluded.currency,
                      usd_rate=excluded.usd_rate, type=excluded.type, skills=excluded.skills,
                      budget_min=excluded.budget_min, budget_max=excluded.budget_max,
                      hireme=excluded.hireme, amount=excluded.amount, period=excluded.period,
                      sealed=excluded.sealed, project_posted=excluded.project_posted,
                      bid_submitted=excluded.bid_submitted, time_awarded=excluded.time_awarded,
                      time_accepted=excluded.time_accepted, work_status=excluded.work_status,
                      paid_status=excluded.paid_status, award_status=excluded.award_status,
                      paid_amount=excluded.paid_amount, completed_at=excluded.completed_at""", (
                    b["id"], b["bidder_id"], b["project_id"], p.get("title"), p.get("seo_url"),
                    cur.get("code"), cur.get("exchange_rate"), p.get("type"),
                    ", ".join(j["name"] for j in (p.get("jobs") or [])),
                    budget.get("minimum"), budget.get("maximum"), int(bool(p.get("hireme"))),
                    b.get("amount"), b.get("period"), int(bool(b.get("sealed"))),
                    p.get("time_submitted") or p.get("submitdate"), b.get("time_submitted"),
                    b.get("time_awarded") or b.get("award_status_changed_time"),
                    # API fills time_accepted even for pending awards, so ignore it there
                    b.get("time_accepted") if status == "awarded" else None,
                    b.get("frontend_bid_status"), b.get("paid_status"), status,
                    b.get("paid_amount"), completed_at(b)))
                if status == "awarded":
                    record_paid(c, b["id"], b["bidder_id"], b.get("paid_amount"),
                                cur.get("exchange_rate"), int(time.time()))
        if len(bids) < 100:
            break
        offset += 100
        time.sleep(0.4)
    else:
        seen = None  # hit the page cap: list may be incomplete, so don't delete anything
    if seen is not None:
        with db() as c:  # awards that were revoked / no longer listed
            known = [r[0] for r in c.execute("SELECT bid_id FROM wins WHERE bidder_id=?", (user_id,))]
            gone = [i for i in known if i not in seen]
            c.executemany("DELETE FROM wins WHERE bid_id=?", [(i,) for i in gone])
    fill_project_countries("wins", "project_id")


def prune_old():
    """Drop bids older than KEEP_DAYS and projects no longer referenced by any bid."""
    with db() as c:
        c.execute("DELETE FROM bids WHERE time_submitted < ?",
                  (int(time.time()) - KEEP_DAYS * 86400,))
        c.execute("DELETE FROM projects WHERE id NOT IN (SELECT DISTINCT project_id FROM bids)")


def fill_project_countries(table="projects", key="id"):
    """Bids don't include the client's location, so look it up via the projects endpoint."""
    with db() as c:
        ids = [r[0] for r in c.execute(  # table/key are fixed names from our code, not user input
            f"SELECT DISTINCT {key} FROM {table} WHERE country IS NULL ORDER BY {key} DESC")]
    for i in range(0, len(ids), 100):
        chunk = ids[i:i + 100]
        res = api_get("/projects/0.1/projects/",
                      [("projects[]", pid) for pid in chunk] + [("owner_info", "true")])
        found = {p["id"]: p.get("owner_info") or {} for p in res.get("projects", [])}
        with db() as c:
            for pid in chunk:
                info = found.get(pid, {})
                country = info.get("country") or {}
                # '' marks "looked up, unknown" so we don't fetch it again
                c.execute(f"UPDATE {table} SET country=?, country_code=?, city=? WHERE {key}=?",
                          (country.get("name") or "", country.get("code") or "",
                           info.get("city") or "", pid))
        time.sleep(0.4)


# ---------------------------------------------------------------- app logic
def time_ranges():
    """[start, end) unix timestamps; days start at DAY_START_HOUR (JST), weeks on Monday."""
    now = datetime.now(TZ)
    today = now.replace(hour=DAY_START_HOUR, minute=0, second=0, microsecond=0)
    if now < today:  # before 05:00 -> still in the day that began yesterday 05:00
        today -= timedelta(days=1)
    monday = today - timedelta(days=today.weekday())
    ts = lambda d: int(d.timestamp())
    far = ts(today + timedelta(days=1))
    return {
        "today": (ts(today), far),
        "yesterday": (ts(today - timedelta(days=1)), ts(today)),
        "this_week": (ts(monday), far),
        "last_week": (ts(monday - timedelta(days=7)), ts(monday)),
    }


def get_user(username):
    with db() as c:
        u = c.execute("SELECT * FROM users WHERE username=? COLLATE NOCASE",
                      (username,)).fetchone()
    if not u:
        raise HTTPException(404, "User not tracked")
    return u


def list_users():
    with db() as c:
        rows = c.execute("""
            SELECT u.*, COUNT(b.id) AS total_bids,
              (SELECT COUNT(*) FROM wins w WHERE w.bidder_id=u.id) AS wins,
              SUM(b.time_submitted >= strftime('%s','now','-1 day')) AS last_24h
            FROM users u LEFT JOIN bids b ON b.bidder_id=u.id
            GROUP BY u.id ORDER BY u.added_at DESC""").fetchall()
    return [dict(r) for r in rows]


def track_user(raw):
    username = (raw or "").strip().lstrip("@").rstrip("/").split("/")[-1]  # accepts profile URL
    if not username:
        raise HTTPException(400, "Username required")
    u = lookup_user(username)
    country = ((u.get("location") or {}).get("country") or {}).get("name")
    with db() as c:
        c.execute("""INSERT OR IGNORE INTO users (id,username,display_name,country,added_at)
                     VALUES (?,?,?,?,?)""",
                  (u["id"], u["username"], u.get("display_name"), country, int(time.time())))
    return {"username": u["username"], "new_bids": sync_user(u["id"])}


def untrack(username):
    u = get_user(username)
    with db() as c:
        c.execute("DELETE FROM bids WHERE bidder_id=?", (u["id"],))
        c.execute("DELETE FROM wins WHERE bidder_id=?", (u["id"],))
        c.execute("DELETE FROM users WHERE id=?", (u["id"],))
    return {"ok": True}


def wins(username):
    u = get_user(username)
    with db() as c:
        rows = c.execute("""SELECT *, ROUND(amount * usd_rate, 0) AS amount_usd FROM wins
                            WHERE bidder_id=?
                            ORDER BY award_status='pending' DESC, time_awarded DESC""",
                         (u["id"],)).fetchall()
    out = []
    for r in rows:
        d = dict(r)
        d["url"] = PROJECT_URL + d["seo_url"] if d.get("seo_url") else \
            f"{PROJECT_URL}{d['project_id']}"
        out.append(d)
    return out


def stats(username):
    u = get_user(username)
    with db() as c:
        counts = {name: c.execute(
            "SELECT COUNT(*) FROM bids WHERE bidder_id=? AND time_submitted>=? AND time_submitted<?",
            (u["id"], start, end)).fetchone()[0] for name, (start, end) in time_ranges().items()}
        counts["total"] = c.execute("SELECT COUNT(*) FROM bids WHERE bidder_id=?",
                                    (u["id"],)).fetchone()[0]
        rows = c.execute(f"""
            SELECT {DAY_SQL} AS day,
                   COUNT(*) AS bids, ROUND(AVG(b.amount * p.usd_rate), 0) AS avg_usd
            FROM bids b LEFT JOIN projects p ON p.id=b.project_id
            WHERE b.bidder_id=? GROUP BY day""", (u["id"],)).fetchall()
    by_day = {r["day"]: dict(r) for r in rows}
    today = datetime.fromtimestamp(time.time() + DAY_SHIFT, timezone.utc).date()
    series = []  # one entry per day for the kept window, zero-filled
    for i in range(KEEP_DAYS - 1, -1, -1):
        d = (today - timedelta(days=i)).isoformat()
        series.append(by_day.get(d, {"day": d, "bids": 0, "avg_usd": None}))
    return {"user": dict(u), "counts": counts, "series": series, "keep_days": KEEP_DAYS,
            "day_start": f"{DAY_START_HOUR:02d}:00 UTC{TZ_HOURS:+d}"}


def bids(username, range_="", day="", limit=500):
    u = get_user(username)
    sql = """SELECT b.*, p.title, p.seo_url, p.currency, p.budget_min, p.budget_max,
                    p.type, p.skills, p.status AS project_status,
                    p.country, p.country_code, p.city,
                    ROUND(b.amount * p.usd_rate, 0) AS amount_usd
             FROM bids b LEFT JOIN projects p ON p.id=b.project_id
             WHERE b.bidder_id=?"""
    args = [u["id"]]
    ranges = time_ranges()
    if range_ in ranges:
        sql += " AND b.time_submitted>=? AND b.time_submitted<?"
        args += list(ranges[range_])
    elif day:
        sql += f" AND {DAY_SQL}=?"
        args.append(day)
    try:
        limit = max(1, min(int(limit), 5000))
    except (TypeError, ValueError):
        raise HTTPException(400, "limit must be a number")
    sql += " ORDER BY b.time_submitted DESC LIMIT ?"
    args.append(limit)
    with db() as c:
        rows = c.execute(sql, args).fetchall()
    out = []
    for r in rows:
        d = dict(r)
        d["url"] = PROJECT_URL + d["seo_url"] if d.get("seo_url") else \
            f"{PROJECT_URL}{d['project_id']}"
        out.append(d)
    return out


LEADER_PERIODS = {"week": 7, "month": 30, "3m": 90, "6m": 180, "year": 365, "all": None}  # days


def leaderboard(period):
    """Rank tracked freelancers by money paid to them (USD) in the window.
    Payments the app saw arrive count on the day it saw them (payments log). Money already paid
    when the app first saw a project is spread evenly from award to completion (or to today if
    the project is still running). Projects won are counted by award date."""
    if period not in LEADER_PERIODS:
        raise HTTPException(400, "period must be week, month, 3m, 6m, year or all")
    days = LEADER_PERIODS[period]
    now = int(time.time())
    since = now - days * 86400 if days else 0
    with db() as c:
        users = c.execute("SELECT id, username, display_name, country FROM users").fetchall()
        wins_ = c.execute("""SELECT w.*, ps.baseline_paid FROM wins w
                             LEFT JOIN paid_seen ps ON ps.bid_id = w.bid_id
                             WHERE w.award_status = 'awarded'""").fetchall()
        deltas = {}
        for bid_id, dp in c.execute("SELECT bid_id, SUM(delta_paid) FROM payments "
                                    "WHERE seen_at >= ? GROUP BY bid_id", (since,)):
            deltas[bid_id] = dp
    per_user = {u["id"]: {"username": u["username"], "display_name": u["display_name"],
                          "country": u["country"], "earned_usd": 0.0, "won": 0,
                          "paid_projects": 0, "in_progress": 0, "top": None} for u in users}
    for w in wins_:
        d = per_user.get(w["bidder_id"])
        if not d:
            continue
        base = w["baseline_paid"] if w["baseline_paid"] is not None else (w["paid_amount"] or 0)
        native = spread(base, w["time_awarded"], w["completed_at"], since, now) \
            + deltas.get(w["bid_id"], 0)
        usd = native * (w["usd_rate"] or 0)
        d["earned_usd"] += usd
        if (w["time_awarded"] or 0) >= since:
            d["won"] += 1
        if w["work_status"] == "in_progress":
            d["in_progress"] += 1
        if usd >= 1:
            d["paid_projects"] += 1
            if not d["top"] or usd > d["top"]["usd"]:
                d["top"] = {"title": w["title"], "usd": usd,
                            "url": PROJECT_URL + w["seo_url"] if w["seo_url"]
                            else f"{PROJECT_URL}{w['project_id']}"}
    out = sorted(per_user.values(), key=lambda d: (-d["earned_usd"], -d["won"]))
    for d in out:
        d["earned_usd"] = round(d["earned_usd"])
        if d["top"]:
            d["top"]["usd"] = round(d["top"]["usd"])
    return {"period": period, "since": since, "rows": out}


# ---------------------------------------------------------------- platform-wide top earners
PLATFORM_CANDIDATES = int(os.environ.get("PLATFORM_CANDIDATES", "500"))  # directory top N to check
PLATFORM_REFRESH_HOURS = 24
PLATFORM_SHOW = 30                        # how many top earners the page lists
PLATFORM_MAX_PAGES = 40                   # per freelancer: 4000 awards in a year is plenty
platform_status = {"running": False, "done": 0, "total": 0, "error": None}
_platform_lock = threading.Lock()


def platform_user_earnings(uid):
    """Paid USD in the last 7 / 30 / 90 / 180 / 365 days for any freelancer: increases we saw are
    dated the day we saw them; money already paid when first seen is spread evenly from award to
    completion (to today while still running). Projects won are counted by award date."""
    now = int(time.time())
    cut = {k: now - d * 86400 for k, d in LEADER_PERIODS.items() if d}  # week, month, 3m, 6m, year
    earned = dict.fromkeys(cut, 0.0)
    won = dict.fromkeys(cut, 0)
    top = None
    for page in range(PLATFORM_MAX_PAGES):
        res = api_get("/projects/0.1/bids/", [
            ("bidders[]", uid), ("award_statuses[]", "awarded"), ("limit", 100),
            ("offset", page * 100), ("project_details", "true")])
        bids = res.get("bids", [])
        projects = res.get("projects", {}) or {}
        with db() as c:
            for b in bids:
                t = b.get("time_awarded") or 0
                done = completed_at(b)
                if (done or now) < cut["year"]:      # finished more than a year ago
                    continue
                p = projects.get(str(b["project_id"])) or projects.get(b["project_id"]) or {}
                rate = (p.get("currency") or {}).get("exchange_rate") or 0
                base, _ = record_paid(c, b["id"], uid, b.get("paid_amount"), rate, now)
                deltas = dict.fromkeys(cut, 0.0)
                for seen_at, dp in c.execute(
                        "SELECT seen_at, delta_paid FROM payments WHERE bid_id=? AND seen_at>=?",
                        (b["id"], cut["year"])):
                    for k in cut:
                        if seen_at >= cut[k]:
                            deltas[k] += dp
                for k in cut:
                    usd = (spread(base, t, done, cut[k], now) + deltas[k]) * rate
                    earned[k] += usd
                    if t >= cut[k]:
                        won[k] += 1
                usd_year = (spread(base, t, done, cut["year"], now) + deltas["year"]) * rate
                if usd_year and (not top or usd_year > top[2]):
                    seo = p.get("seo_url")
                    top = (p.get("title"), PROJECT_URL + seo if seo else f"{PROJECT_URL}{b['project_id']}",
                           usd_year)
        # Results come roughly newest first: stop once a whole page is older than a year
        if len(bids) < 100 or all((b.get("time_awarded") or 0) < cut["year"] for b in bids):
            break
        time.sleep(0.4)
    return earned, won, top


def refresh_platform():
    if not _platform_lock.acquire(blocking=False):
        return  # already running
    try:
        platform_status.update(running=True, done=0, total=0, error=None)
        users, seen_ids = [], set()
        while len(users) < PLATFORM_CANDIDATES:  # directory returns at most 100 per call
            res = api_get("/users/0.1/users/directory/", [
                ("limit", min(100, PLATFORM_CANDIDATES - len(users))), ("offset", len(users)),
                ("reputation", "true")])
            page = res.get("users") or []
            page = list(page.values()) if isinstance(page, dict) else page
            page = [u for u in page if u["id"] not in seen_ids]
            if not page:
                break
            seen_ids.update(u["id"] for u in page)
            users += page
            time.sleep(0.4)
        platform_status["total"] = len(users)
        rows = []
        for rank, u in enumerate(users, 1):
            try:
                earned, won, top = platform_user_earnings(u["id"])
            except Exception as e:
                print(f"platform: {u.get('username')} failed: {e}", flush=True)
                continue
            rep_ = ((u.get("reputation") or {}).get("entire_history") or {})
            top = top or (None, None, None)
            rows.append({
                "user_id": u["id"], "username": u.get("username"), "display_name": u.get("display_name"),
                "country": ((u.get("location") or {}).get("country") or {}).get("name"),
                "dir_rank": rank, "reviews": rep_.get("reviews"),
                **{f"earned_{k}": v for k, v in earned.items()}, **{f"won_{k}": v for k, v in won.items()},
                "top_title": top[0], "top_url": top[1], "top_usd": top[2], "updated_at": int(time.time())})
            platform_status["done"] = rank
            time.sleep(0.4)
        with db() as c:  # replace the whole list at once so the page never shows half a refresh
            c.execute("DELETE FROM platform_earners")
            if rows:
                cols = list(rows[0])
                c.executemany(f"INSERT INTO platform_earners ({','.join(cols)}) "
                              f"VALUES ({','.join(':' + k for k in cols)})", rows)
            c.execute("INSERT OR REPLACE INTO meta VALUES ('platform_updated', ?)", (str(int(time.time())),))
        print(f"platform: refreshed {len(rows)} freelancers", flush=True)
    except Exception as e:
        platform_status["error"] = str(getattr(e, "detail", e))
        print(f"platform refresh failed: {e}", flush=True)
    finally:
        platform_status["running"] = False
        _platform_lock.release()


def platform_loop():
    while True:
        with db() as c:
            row = c.execute("SELECT v FROM meta WHERE k='platform_updated'").fetchone()
        age = time.time() - int(row[0]) if row else None
        if age is None or age > PLATFORM_REFRESH_HOURS * 3600:
            refresh_platform()
            age = 0
        time.sleep(max(60, PLATFORM_REFRESH_HOURS * 3600 - age))


def platform_top(period, n=PLATFORM_SHOW):
    if period not in ("week", "month", "3m", "6m", "year"):
        period = "year"
    with db() as c:
        rows = c.execute(f"""SELECT * FROM platform_earners WHERE earned_{period} > 0
                             ORDER BY earned_{period} DESC LIMIT ?""", (n,)).fetchall()
        upd = c.execute("SELECT v FROM meta WHERE k='platform_updated'").fetchone()
        tracked = {r[0] for r in c.execute("SELECT id FROM users")}
    out = []
    for r in rows:
        d = dict(r)
        out.append({"username": d["username"], "display_name": d["display_name"],
                    "country": d["country"], "dir_rank": d["dir_rank"], "reviews": d["reviews"],
                    "earned_usd": round(d[f"earned_{period}"]), "won": d[f"won_{period}"],
                    "top": {"title": d["top_title"], "url": d["top_url"], "usd": round(d["top_usd"])}
                    if d["top_title"] else None, "tracked": d["user_id"] in tracked})
    return {"period": period, "rows": out, "updated": int(upd[0]) if upd else None,
            "candidates": PLATFORM_CANDIDATES, "show": n, "status": platform_status}


def auto_sync_loop():
    while True:  # sync right away at startup (catch up after downtime), then every SYNC_MINUTES
        with db() as c:
            ids = [r["id"] for r in c.execute("SELECT id FROM users")]
        for uid in ids:
            try:
                sync_user(uid)
            except Exception as e:  # keep the loop alive
                print(f"auto-sync failed for {uid}: {e}", flush=True)
        time.sleep(SYNC_MINUTES * 60)


# ---------------------------------------------------------------- HTTP server
class Handler(BaseHTTPRequestHandler):
    server_version = "BidMonitor"
    sys_version = ""

    def _send(self, status, body, ctype="application/json", headers=None):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "no-store")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def _role(self):
        if not (VIEW_PASSWORD or ADMIN_PASSWORD):
            return "admin"  # login disabled
        for part in (self.headers.get("Cookie") or "").split(";"):
            k, _, v = part.strip().partition("=")
            if k == COOKIE:
                return read_session(urllib.parse.unquote(v))
        return None

    def _body(self):
        try:
            n = min(int(self.headers.get("Content-Length") or 0), 10_000)
        except ValueError:
            raise HTTPException(400, "Bad Content-Length")
        return self.rfile.read(n)

    def _json(self):
        try:
            body = json.loads(self._body() or b"{}")
        except (ValueError, UnicodeDecodeError):
            raise HTTPException(400, "Invalid JSON")
        if not isinstance(body, dict):
            raise HTTPException(400, "Invalid JSON")
        return body

    def _route(self, method):
        url = urllib.parse.urlparse(self.path)
        q = {k: v[0] for k, v in urllib.parse.parse_qs(url.query).items()}
        parts = [urllib.parse.unquote(p) for p in url.path.strip("/").split("/") if p]
        try:
            # ---- login / logout (no session needed)
            if parts == ["login"]:
                if method == "GET":
                    return self._send(200, (BASE_DIR / "static" / "login.html").read_bytes(),
                                      "text/html; charset=utf-8")
                if method == "POST":
                    ip = self.client_address[0]
                    if login_blocked(ip):
                        return self._send(429, {"detail": "Too many wrong passwords. Try again in 15 minutes."})
                    pw = str(self._json().get("password") or "")
                    role = check_password(pw)
                    if not role:
                        login_failed(ip)
                        time.sleep(1)
                        return self._send(401, {"detail": "Wrong password"})
                    cookie = (f"{COOKIE}={urllib.parse.quote(make_session(role))}; Path=/; HttpOnly; "
                              f"SameSite=Strict; Max-Age={SESSION_DAYS * 86400}")
                    return self._send(200, {"role": role}, headers={"Set-Cookie": cookie})
            if parts == ["logout"]:
                return self._send(302, b"", "text/plain", headers={
                    "Location": "/login", "Set-Cookie": f"{COOKIE}=; Path=/; Max-Age=0"})

            role = self._role()
            if not role:
                if parts[:1] == ["api"]:
                    return self._send(401, {"detail": "Login required"})
                return self._send(302, b"", "text/plain", headers={"Location": "/login"})

            if method == "GET" and not parts:
                return self._send(200, (BASE_DIR / "static" / "index.html").read_bytes(),
                                  "text/html; charset=utf-8")
            if parts == ["api", "me"]:
                return self._send(200, {"role": role,
                                        "login": bool(VIEW_PASSWORD or ADMIN_PASSWORD)})
            # Everything that changes data or uses API quota is admin-only
            if method in ("POST", "DELETE") and parts[:1] == ["api"] and role != "admin":
                return self._send(403, {"detail": "View-only access: ask the admin to do this"})

            if parts == ["api", "platform"] and method == "GET":
                return self._send(200, platform_top(q.get("period", "month")))
            if parts == ["api", "platform", "refresh"] and method == "POST":
                threading.Thread(target=refresh_platform, daemon=True).start()
                return self._send(200, {"started": True})
            if parts == ["api", "leaderboard"] and method == "GET":
                return self._send(200, leaderboard(q.get("period", "month")))
            if parts[:2] == ["api", "users"]:
                if len(parts) == 2:
                    if method == "GET":
                        return self._send(200, list_users())
                    if method == "POST":
                        return self._send(200, track_user(str(self._json().get("username") or "")))
                name = parts[2]
                if len(parts) == 3 and method == "DELETE":
                    return self._send(200, untrack(name))
                if len(parts) == 4:
                    if parts[3] == "sync" and method == "POST":
                        return self._send(200, {"new_bids": sync_user(get_user(name)["id"])})
                    if parts[3] == "stats" and method == "GET":
                        return self._send(200, stats(name))
                    if parts[3] == "wins" and method == "GET":
                        return self._send(200, wins(name))
                    if parts[3] == "bids" and method == "GET":
                        return self._send(200, bids(name, q.get("range", ""),
                                                    q.get("day", ""), q.get("limit", 500)))
            self._send(404, {"detail": "Not found"})
        except HTTPException as e:
            self._send(e.status, {"detail": e.detail})
        except Exception as e:
            print(f"error on {method} {url.path}: {e!r}")
            self._send(500, {"detail": "Internal error"})

    def do_GET(self): self._route("GET")
    def do_POST(self): self._route("POST")
    def do_DELETE(self): self._route("DELETE")

    def log_message(self, fmt, *args):  # quieter console
        pass


class Server(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        # Scanners that connect and hang up are normal on a public port: don't log a traceback
        import sys
        if isinstance(sys.exc_info()[1], (ConnectionResetError, BrokenPipeError, TimeoutError)):
            return
        super().handle_error(request, client_address)


def main():
    init_db()
    prune_old()
    if SYNC_MINUTES > 0:
        threading.Thread(target=auto_sync_loop, daemon=True).start()
    threading.Thread(target=platform_loop, daemon=True).start()
    port = int(os.environ.get("PORT", "8000"))
    if HOST != "127.0.0.1" and not (VIEW_PASSWORD and ADMIN_PASSWORD):
        raise SystemExit("Refusing to listen publicly without VIEW_PASSWORD and ADMIN_PASSWORD in .env")
    print(f"Bid Monitor running on {HOST}:{port}  (auto-sync every {SYNC_MINUTES} min)", flush=True)
    Server((HOST, port), Handler).serve_forever()


if __name__ == "__main__":
    main()
