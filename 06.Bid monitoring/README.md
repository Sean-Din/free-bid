# Bid Monitor

Track Freelancer.com freelancers by username: see the projects they bid on (with links)
and how many bids they submitted today, yesterday, this week and last week (last 14 days kept).

It also lists every project they **won** (accepted) or were awarded but **haven't accepted yet**: when the project was posted, when it was awarded,
how long that took, the bid, the client's country, and work / payment status. Wins are kept
for all time (not limited by `KEEP_DAYS`) and refreshed on every sync.

The **Top earners** tab ranks all tracked freelancers by money paid to them (USD) over the
last 7 days / 30 days / 3 months / 6 months / 12 months / all time. Freelancer's API gives each
project's paid total but not payment dates, so the app records the total at every refresh and
counts any increase on the day it sees it (`payments` table). Money already paid before the app
first saw a project is spread evenly from its award date to its completion date (or today if it is
still running).
It also shows the **Freelancer.com top 30**: once a day the app takes the top `PLATFORM_CANDIDATES`
(default 500) freelancers from Freelancer's directory ranking and totals what each was paid in the
last 7 days / 30 days / 3 months / 6 months / 12 months. Admins can press **Refresh now** (takes about an hour).

## Run

```bash
./run.sh            # start in background (if not running)
./run.sh restart    # restart after changing code or .env
./run.sh stop       # stop
```

Cron starts it at boot and checks every 5 minutes that it is still running
(`crontab -l` to see). Log: `bid-monitor.log`.

Shared URL: http://2.24.128.76:8000 — log in with:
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
