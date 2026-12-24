#!/bin/bash
# Start the Freelancer -> Telegram project alert in the background if it is not already running.
#   ./alert.sh          start (if not running)   — safe to call from cron as a watchdog
#   ./alert.sh stop     stop
#   ./alert.sh restart  restart
cd "$(dirname "$0")" || exit 1
exec 9>.alert.lock
flock -n 9 || exit 0

running() { [ -f alert.pid ] && kill -0 "$(cat alert.pid)" 2>/dev/null; }

case "$1" in
  stop|restart)
    if running; then kill "$(cat alert.pid)"; sleep 1; fi
    rm -f alert.pid
    [ "$1" = stop ] && exit 0 ;;
esac

running && exit 0
setsid nohup python3 project_alert.py >> project-alert.log 2>&1 9>&- < /dev/null &
echo $! > alert.pid
