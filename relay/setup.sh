#!/usr/bin/env bash
# One-step setup of the Bid Assistant relays on a Linux VPS.
#   sudo bash setup.sh                 set up everyone in data/ (also after an update)
#   sudo bash setup.sh <name> <port>   add a person, e.g.  sudo bash setup.sh mauro 9111
# Installs Node.js if missing, runs one service per person (bid-relay-<name>, starts on boot),
# opens the port, and prints each PAIRING CODE to paste into that person's extensions.
set -e
DIR="$(cd "$(dirname "$0")" && pwd)"
DATA="$DIR/data"
UNITS="${UNITS:-/etc/systemd/system}"
RUN_USER="${SUDO_USER:-$(whoami)}"

if [ "$(id -u)" != "0" ]; then echo "Please run with sudo:  sudo bash $0"; exit 1; fi

if [ -n "$1" ]; then
  [[ "$1" =~ ^[a-z0-9_-]+$ ]] || { echo "Name: small letters, digits, - and _ only"; exit 1; }
  if [ -n "$2" ]; then
    [[ "$2" =~ ^[0-9]+$ ]] && [ "$2" -ge 1 ] && [ "$2" -le 65535 ] || { echo "Port: a number from 1 to 65535"; exit 1; }
    for f in "$DATA"/*/port.txt; do
      [ -f "$f" ] || continue
      if [ "$f" != "$DATA/$1/port.txt" ] && [ "$(tr -d '[:space:]' < "$f")" = "$2" ]; then echo "Port $2 is already used by $(basename "$(dirname "$f")")"; exit 1; fi
    done
    mkdir -p "$DATA/$1"; echo "$2" > "$DATA/$1/port.txt"
  fi
  [ -s "$DATA/$1/port.txt" ] || { echo "Usage: sudo bash $0 <name> <port>"; exit 1; }
fi
ls "$DATA"/*/port.txt >/dev/null 2>&1 || { echo "Nobody is set up yet. Usage: sudo bash $0 <name> <port>"; exit 1; }

if ! command -v node >/dev/null 2>&1; then
  echo "Installing Node.js…"
  if command -v apt-get >/dev/null; then apt-get update -qq && apt-get install -y -qq nodejs
  elif command -v dnf >/dev/null; then dnf install -y -q nodejs
  elif command -v yum >/dev/null; then yum install -y -q nodejs
  else echo "Install Node.js manually, then run this again."; exit 1; fi
fi

IP="$(curl -s --max-time 5 https://api.ipify.org || true)"
[ -z "$IP" ] && IP="$(hostname -I | awk '{print $1}')"

# the old single service (every relay used the same name) would hold the port
if [ -f "$UNITS/bid-relay.service" ]; then systemctl disable --now bid-relay >/dev/null 2>&1 || true; fi

FAILED=0
for d in "$DATA"/*/; do
  NAME="$(basename "$d")"
  if [ -n "$1" ] && [ "$NAME" != "$1" ]; then continue; fi
  if [ ! -s "$d/port.txt" ]; then echo "✗ $NAME: no port.txt, skipped"; FAILED=1; continue; fi
  PORT="$(tr -d '[:space:]' < "$d/port.txt")"
  # secret token (kept across re-runs)
  [ -s "$d/token.txt" ] || head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$d/token.txt"
  chown -R "$RUN_USER" "$d"; chmod 700 "$d"; chmod 600 "$d"/*
  # one started by run.sh would hold the port
  sudo -u "$RUN_USER" bash "$DIR/run.sh" stop "$NAME"

  cat > "$UNITS/bid-relay-$NAME.service" <<UNIT
[Unit]
Description=Bid Assistant relay ($NAME)
After=network.target

[Service]
WorkingDirectory=$DIR
ExecStart="$(command -v node)" "$DIR/server.js" $NAME
Restart=always
RestartSec=3
User=$RUN_USER

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable "bid-relay-$NAME" >/dev/null 2>&1
  systemctl restart "bid-relay-$NAME"

  if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then ufw allow "$PORT/tcp" >/dev/null; fi
  if command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then
    firewall-cmd --add-port="$PORT/tcp" --permanent >/dev/null && firewall-cmd --reload >/dev/null
  fi

  sleep 1
  if systemctl is-active --quiet "bid-relay-$NAME"; then
    echo "✓ $NAME: running (starts automatically on reboot)"
    echo "    PAIRING CODE:  $IP:$PORT/$(cat "$d/token.txt")"
  else
    echo "✗ $NAME: did not start. See: journalctl -u bid-relay-$NAME -n 30"; FAILED=1
  fi
done
echo
echo "Paste each code into that person's B1 popup (here on the VPS) and B2 popup (their PC)."
echo "If your VPS provider has its own firewall / security group, allow these TCP ports there."
exit $FAILED
