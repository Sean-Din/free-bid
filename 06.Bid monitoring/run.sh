#!/bin/bash
# Start Bid Monitor in the background if it is not already running.
# Used by cron (@reboot + every 5 minutes as a watchdog).
#   ./run.sh          start (if not running)
#   ./run.sh stop     stop
#   ./run.sh restart  restart
cd "$(dirname "$0")" || exit 1
exec 9>.run.lock
flock -n 9 || exit 0                       # another copy of this script is running

running() { [ -f app.pid ] && kill -0 "$(cat app.pid)" 2>/dev/null; }

case "$1" in
  stop|restart)
    if running; then kill "$(cat app.pid)"; sleep 1; fi
    rm -f app.pid
    [ "$1" = stop ] && exit 0 ;;
esac

running && exit 0
# setsid: run in its own session so closing the editor/terminal that started it can't kill it
setsid nohup python3 app.py >> bid-monitor.log 2>&1 9>&- < /dev/null &
echo $! > app.pid
