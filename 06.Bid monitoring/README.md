# Bid Monitor

Track Freelancer.com freelancers by username: see the projects they bid on (with links)
and how many bids they submitted today, yesterday, this week and last week (last 14 days kept).

## Run

```bash
./run.sh            # start in background (if not running)
./run.sh restart    # restart after changing code or .env
./run.sh stop       # stop
```

Cron starts it at boot and checks every 5 minutes that it is still running
(`crontab -l` to see). Log: `bid-monitor.log`.

Shared URL: http://31.132.61.107:8000 — log in with:
- `VIEW_PASSWORD`: view only (give this to others)
- `ADMIN_PASSWORD`: can also Track / Untrack / Sync (keep for yourself)

Change a password in `.env`, then `./run.sh restart`. Changing `SECRET_KEY` logs everyone out.

No packages to install, only Python 3 standard library.

## Settings (`.env`)

| Key | Default | Meaning |
|---|---|---|
| `FREELANCER_TOKEN` | — | Your token from Freelancer → Develop with Freelancer.com |
| `KEEP_DAYS` | 14 | Only keep bids from the last N days (older ones are deleted) |
| `SYNC_MINUTES` | 30 | Auto-refresh all tracked users (0 = off) |
| `PORT` | 8000 | Web port |
| `HOST` | 127.0.0.1 | `0.0.0.0` to allow access from other computers (requires both passwords) |
| `VIEW_PASSWORD` / `ADMIN_PASSWORD` | — | Login passwords |
| `SECRET_KEY` | random | Signs login cookies |
| `TZ_HOURS` / `DAY_START_HOUR` | 9 / 5 | A "day" = 05:00 → 05:00 JST |

Data is stored in `bids.db` (SQLite). Never share `.env`.

---

# Project Alert (Telegram)

`project_alert.py` checks Freelancer.com every 15 seconds for newly posted projects and sends each one
to Telegram. It is separate from the Bid Monitor and uses the same `.env`.

1. In Telegram, message **@BotFather** → `/newbot` → copy the bot token.
2. Send any message to your new bot, then open
   `https://api.telegram.org/bot<TOKEN>/getUpdates` and copy `"chat":{"id": ...}`.
3. Add to `.env`:
   ```
   TELEGRAM_BOT_TOKEN=123456:ABC...
   TELEGRAM_CHAT_ID=123456789
   ALERT_TOKEN=...   # token from a FREELANCER account: needed to show client usernames
   ```
4. `python3 project_alert.py --send-test` (sends one message), then `./alert.sh` to run it.
   For cron: `@reboot` and `*/5 * * * *` → `"/home/hiroshi/Documents/06.Bid monitoring/alert.sh"`.

`./alert.sh stop` / `./alert.sh restart`. Log: `project-alert.log`. On the first run it only records
the projects that are already open; after that, every new project is sent.

Optional filters in `.env` (empty = send everything):

| Key | Example | Meaning |
|---|---|---|
| `ALERT_SKILLS` | `Python,Web Scraping` | Only projects with at least one of these skills |
| `ALERT_KEYWORDS` | `scraper,bot` | Only if the title/description contains one |
| `ALERT_MIN_BUDGET` | `50` | Skip fixed projects whose max budget is below this (project's own currency) |
| `ALERT_MIN_HOURLY` | `0` | Same for hourly rates |
| `ALERT_CURRENCIES` | `USD,CAD,EUR` | Only projects in these currencies (empty = all) |
| `ALERT_SKIP_CURRENCIES` | `INR` | Skip projects in these currencies |
| `ALERT_MIN_USD` | `100` | Budget maximum in USD at least this much |
| `ALERT_COUNTRIES` | `US,CA,GB` | Only clients from these countries (empty = all) |
| `ALERT_SKIP_COUNTRIES` | `IN,PK` | Skip clients from these countries |
| `ALERT_MAX_REPEATS` | `2` | Same title + client country posted more often than this in 7 days is skipped |
| `ALERT_SWEEP_MINUTES` | `30` | Re-check the latest 100 projects and send any missed (0 = off) |
| `ALERT_SWEEP_MAX_AGE_MIN` | `120` | The catch-up only sends projects newer than this |
| `ALERT_STATUS_MINUTES` | `10` | No alert for this long -> send a "bot running" status message (0 = off) |
| `ALERT_SKIP_CATEGORIES` | `Writing & Content` | Skip if `ALERT_CATEGORY_SHARE` (0.5 = half) or more of the skills are in these categories |
| `ALERT_EXCLUDE_TITLE` | `translate,writer` | Skip if the title contains one of these |
| `ALERT_BEGINNER_COUNTRIES` / `ALERT_BEGINNER_WORDS` | `GB` / `beginner,fresher` | Skip design projects from these countries that ask for beginners |
| `ALERT_POLL_SECONDS` | `15` | How often to check (min 10) |
| `ALERT_MAX_AGE_MIN` | `15` | Skip projects posted longer ago than this (old ones re-appearing) |
