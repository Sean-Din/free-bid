#!/bin/bash
# Start the relays in the background (one per folder in data/) if they are not already running. No sudo needed.
#   ./run.sh                    start all (safe to call from cron as a watchdog)
#   ./run.sh stop|restart       all of them
#   ./run.sh restart mauro      only one
cd "$(dirname "$0")" || exit 1
exec 9>.run.lock
flock -w 30 9 || exit 1
DATA="${RELAY_DATA:-$PWD/data}"
NODE="$(command -v node || ls -1 "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | tail -1)"
[ -n "$NODE" ] || { echo "Node.js not found"; exit 1; }

case "${1:-start}" in start|stop|restart) ;; *) echo "Usage: $0 [start|stop|restart] [name]"; exit 1 ;; esac
if [ -n "$2" ] && [ ! -d "$DATA/$2" ]; then echo "No such person: $2"; exit 1; fi

for dir in "$DATA"/${2:-*}/; do
  [ -d "$dir" ] || continue
  name="$(basename "$dir")"; pidfile="$dir/relay.pid"
  pid="$(cat "$pidfile" 2>/dev/null)"
  # the number must still belong to this relay, not to another program that got it later
  running() { [ -n "$pid" ] && [ -r "/proc/$pid/cmdline" ] && tr '\0' ' ' 2>/dev/null < "/proc/$pid/cmdline" | grep -q "server.js $name \$"; }
  if [ "$1" = stop ] || [ "$1" = restart ]; then
    if running; then
      kill "$pid"
      for _ in $(seq 50); do running || break; sleep 0.1; done
      echo "$name: stopped"
    fi
    rm -f "$pidfile"
    [ "$1" = stop ] && continue
  fi
  running && continue
  systemctl is-active --quiet "bid-relay-$name" 2>/dev/null && { echo "$name: runs as a service"; continue; }
  (umask 077; touch "$dir/relay.log")
  setsid nohup "$NODE" "$PWD/server.js" "$name" >> "$dir/relay.log" 2>&1 9>&- < /dev/null &
  echo $! > "$pidfile"
  echo "$name: started"
done
