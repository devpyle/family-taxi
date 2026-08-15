#!/usr/bin/env bash
# Install (or refresh) the WiFi watchdog on the Pi. Idempotent.
#   ./scripts/install-wifi-watchdog.sh            install/refresh
#   ./scripts/install-wifi-watchdog.sh --uninstall remove it entirely
set -euo pipefail
HOST="${MIRROR_HOST:-mirror}"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ "${1:-}" == "--uninstall" ]]; then
  ssh "$HOST" 'sudo -n systemctl disable --now wifi-watchdog.timer 2>/dev/null || true
    sudo -n rm -f /etc/systemd/system/wifi-watchdog.{service,timer} /usr/local/bin/wifi-watchdog.sh
    sudo -n systemctl daemon-reload
    echo "wifi-watchdog removed (log kept at /var/log/wifi-watchdog.log)"'
  exit 0
fi

bash -n "$REPO/scripts/wifi-watchdog.sh"   # refuse to ship a script that will not parse

scp -q "$REPO/scripts/wifi-watchdog.sh" "$HOST:/tmp/wifi-watchdog.sh"
scp -q "$REPO/scripts/wifi-watchdog.service" "$REPO/scripts/wifi-watchdog.timer" "$HOST:/tmp/"

ssh "$HOST" 'set -e
  sudo -n install -m 755 -o root -g root /tmp/wifi-watchdog.sh /usr/local/bin/wifi-watchdog.sh
  sudo -n install -m 644 -o root -g root /tmp/wifi-watchdog.service /etc/systemd/system/
  sudo -n install -m 644 -o root -g root /tmp/wifi-watchdog.timer   /etc/systemd/system/
  rm -f /tmp/wifi-watchdog.sh /tmp/wifi-watchdog.service /tmp/wifi-watchdog.timer
  sudo -n systemctl daemon-reload
  sudo -n systemctl enable --now wifi-watchdog.timer
  echo "--- timer ---"; systemctl is-enabled wifi-watchdog.timer; systemctl is-active wifi-watchdog.timer
  echo "--- first run ---"; sudo -n systemctl start wifi-watchdog.service
  sleep 2; tail -2 /var/log/wifi-watchdog.log'
