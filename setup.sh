#!/usr/bin/env bash
# One-command setup: run this ON the machine that hosts MagicMirror (usually
# the Pi itself, with this repo cloned there).
#
#   ./setup.sh                  board only
#   ./setup.sh --with-voice     also build the voice pipeline's Python venv
#   ./setup.sh --with-watchdog  also install the WiFi watchdog (needs sudo)
#
# Safe to re-run: it never overwrites an existing config, and copying the
# modules again is how you pick up an update.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MM_DIR="${MM_DIR:-$HOME/MagicMirror}"
VENV="${VENV:-$HOME/whisper-venv}"

WITH_VOICE=0 WITH_WATCHDOG=0
for arg in "$@"; do
  case "$arg" in
    --with-voice)    WITH_VOICE=1 ;;
    --with-watchdog) WITH_WATCHDOG=1 ;;
    *) echo "unknown flag: $arg (try --with-voice, --with-watchdog)" >&2; exit 2 ;;
  esac
done

say () { printf '\n== %s\n' "$*"; }
die () { printf 'setup: %s\n' "$*" >&2; exit 1; }

# --- prerequisites ---------------------------------------------------------

[[ -d "$MM_DIR/modules" ]] || die "no MagicMirror install at $MM_DIR.
Install MagicMirror² first (https://docs.magicmirror.builders/), or point
MM_DIR at it:  MM_DIR=/path/to/MagicMirror ./setup.sh"

command -v node >/dev/null || die "node is required (MagicMirror needs it anyway)"

# --- config: copy the example ONCE, never clobber --------------------------

say "config"
if [[ -f "$MM_DIR/config/config.js" ]]; then
  echo "   $MM_DIR/config/config.js already exists -- leaving it alone."
  echo "   (compare against config/config.example.js for new options)"
else
  cp "$REPO/config/config.example.js" "$MM_DIR/config/config.js"
  echo "   created $MM_DIR/config/config.js from the example"
fi

if [[ ! -f "$MM_DIR/css/custom.css" ]]; then
  mkdir -p "$MM_DIR/css"
  cp "$REPO/config/custom.css" "$MM_DIR/css/custom.css"
  echo "   installed css/custom.css"
else
  echo "   css/custom.css already exists -- leaving it alone."
fi

# --- modules ---------------------------------------------------------------

say "modules"
for m in MMM-KitchenBoard MMM-VoiceCalendar; do
  mkdir -p "$MM_DIR/modules/$m"
  # cp -r, not rsync: rsync isn't guaranteed present on a fresh Pi OS Lite.
  (cd "$REPO/modules/$m" && find . -name '__pycache__' -prune -o -type f -print) |
  while read -r f; do
    mkdir -p "$MM_DIR/modules/$m/$(dirname "$f")"
    cp "$REPO/modules/$m/$f" "$MM_DIR/modules/$m/$f"
  done
  echo "   $m -> $MM_DIR/modules/$m"
done

# --- voice pipeline (optional) --------------------------------------------

if (( WITH_VOICE )); then
  say "voice pipeline"
  command -v python3 >/dev/null || die "python3 is required for --with-voice"
  if [[ ! -x "$VENV/bin/python" ]]; then
    echo "   creating venv at $VENV (faster-whisper pulls ~200MB, be patient)"
    python3 -m venv "$VENV"
  fi
  "$VENV/bin/pip" install -q --upgrade faster-whisper google-api-python-client google-auth anthropic
  echo "   venv ready: $VENV"

  # The listener needs a mic and two credentials; report, don't fail --
  # setup should finish and TELL you what's missing, not die halfway.
  if command -v arecord >/dev/null && arecord -l 2>/dev/null | grep -q '^card'; then
    echo "   mic: found ($(arecord -l | grep -m1 '^card'))"
  else
    echo "   mic: NONE DETECTED -- plug in a USB mic before enabling voice"
  fi
  for f in "$HOME/.config/magic-mirror-gcal.json:Google service-account key" \
           "$HOME/.config/magic-mirror-kimi.key:LLM API key"; do
    path="${f%%:*}" label="${f#*:}"
    if [[ -f "$path" ]]; then
      echo "   $label: found"
    else
      echo "   $label: MISSING -- expected at $path (chmod 600)"
    fi
  done
  echo "   tip: set dryRun: true in the MMM-VoiceCalendar config to test the"
  echo "   whole pipeline without writing real calendar events."
fi

# --- WiFi watchdog (optional, needs sudo) ---------------------------------

if (( WITH_WATCHDOG )); then
  say "wifi watchdog (installing locally with sudo)"
  bash -n "$REPO/scripts/wifi-watchdog.sh"
  sudo install -m 755 -o root -g root "$REPO/scripts/wifi-watchdog.sh" /usr/local/bin/wifi-watchdog.sh
  sudo install -m 644 -o root -g root "$REPO/scripts/wifi-watchdog.service" /etc/systemd/system/
  sudo install -m 644 -o root -g root "$REPO/scripts/wifi-watchdog.timer" /etc/systemd/system/
  sudo systemctl daemon-reload
  sudo systemctl enable --now wifi-watchdog.timer
  echo "   $(systemctl is-enabled wifi-watchdog.timer) / $(systemctl is-active wifi-watchdog.timer)"
fi

# --- what's left is exactly the placeholders still in your config ----------

say "still yours to do"
left=$(grep -o 'YOUR_[A-Z_]*' "$MM_DIR/config/config.js" | sort -u || true)
if [[ -n "$left" ]]; then
  echo "   fill these in $MM_DIR/config/config.js:"
  echo "$left" | sed 's/^/     - /'
else
  echo "   config has no placeholders left -- nice."
fi
echo "   then restart MagicMirror (pm2 restart MagicMirror, or however you run it)"
