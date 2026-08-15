#!/usr/bin/env bash
# One-command setup: run this ON the machine that hosts MagicMirror (usually
# the Pi itself, with this repo cloned there).
#
#   ./setup.sh                  board only
#   ./setup.sh --with-voice     also build the voice pipeline's Python venv
#   ./setup.sh --with-photos    also install MMM-Wallpaper for a photo background
#   ./setup.sh --with-watchdog  also install the WiFi watchdog (needs sudo)
#
# Safe to re-run: it never overwrites an existing config, and copying the
# modules again is how you pick up an update.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MM_DIR="${MM_DIR:-$HOME/MagicMirror}"
VENV="${VENV:-$HOME/whisper-venv}"

WITH_VOICE=0 WITH_WATCHDOG=0 WITH_PHOTOS=0
for arg in "$@"; do
  case "$arg" in
    --with-voice)    WITH_VOICE=1 ;;
    --with-photos)   WITH_PHOTOS=1 ;;
    --with-watchdog) WITH_WATCHDOG=1 ;;
    *) echo "unknown flag: $arg (try --with-voice, --with-photos, --with-watchdog)" >&2; exit 2 ;;
  esac
done

say () { printf '\n== %s\n' "$*"; }
die () { printf 'setup: %s\n' "$*" >&2; exit 1; }

# --- prerequisites ---------------------------------------------------------

[[ -d "$MM_DIR/modules" ]] || die "no MagicMirror install at $MM_DIR.
Starting from scratch? INSTALL.md in this repo is the full runbook (OS ->
MagicMirror -> pm2 -> here). Or point MM_DIR at an existing install:
MM_DIR=/path/to/MagicMirror ./setup.sh"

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
  "$VENV/bin/pip" install -q --upgrade faster-whisper google-api-python-client google-auth
  echo "   venv ready: $VENV"

  # The listener needs a mic and two credentials; report, don't fail --
  # setup should finish and TELL you what's missing, not die halfway.
  if command -v arecord >/dev/null && arecord -l 2>/dev/null | grep -q '^card'; then
    echo "   mic: found ($(arecord -l | grep -m1 '^card'))"
  else
    echo "   mic: NONE DETECTED -- plug in a USB mic before enabling voice"
  fi
  if [[ -f "$HOME/.config/magic-mirror-gcal.json" ]]; then
    echo "   Google service-account key: found"
  else
    echo "   Google service-account key: MISSING -- expected at"
    echo "     ~/.config/magic-mirror-gcal.json (chmod 600), see SETUP.md > Voice"
  fi
  # The LLM is whatever the config points at. Local needs no key; report
  # what we can see either way.
  if command -v ollama >/dev/null || curl -sf -m 2 http://localhost:11434/api/tags >/dev/null 2>&1; then
    echo "   LLM: local Ollama detected -- the default config uses it as-is"
    echo "        (pull the default model with: ollama pull llama3.2)"
  elif [[ -f "$HOME/.config/magic-mirror-llm.key" ]]; then
    echo "   LLM: key file found -- set llmBaseUrl/llmModel/llmApi in the config"
  else
    echo "   LLM: nothing detected. Either install Ollama (local, no key) or put"
    echo "        an API key at ~/.config/magic-mirror-llm.key (chmod 600) and"
    echo "        set llmBaseUrl/llmModel/llmApi -- SETUP.md > Voice has both paths"
  fi
  echo "   tip: set dryRun: true in the MMM-VoiceCalendar config to test the"
  echo "   whole pipeline without writing real calendar events."
fi

# --- photo background (optional) ------------------------------------------

if (( WITH_PHOTOS )); then
  say "photos (MMM-Wallpaper)"
  command -v git >/dev/null || die "git is required for --with-photos"
  command -v npm >/dev/null || die "npm is required for --with-photos (it ships with node)"
  if [[ -d "$MM_DIR/modules/MMM-Wallpaper" ]]; then
    echo "   MMM-Wallpaper already installed -- leaving it alone."
  else
    git clone -q https://github.com/kolbyjack/MMM-Wallpaper "$MM_DIR/modules/MMM-Wallpaper"
    if [[ -f "$MM_DIR/modules/MMM-Wallpaper/package.json" ]]; then
      (cd "$MM_DIR/modules/MMM-Wallpaper" && npm install --omit=dev --silent)
    fi
    echo "   installed to $MM_DIR/modules/MMM-Wallpaper"
  fi
  echo "   now pick a source -- the honest comparison (which sources work,"
  echo "   which are dead, how to get an iCloud album token, Google Photos'"
  echo "   OAuth path) is in SETUP.md > Photos, with a block to uncomment"
  echo "   in config/config.example.js."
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
  echo "   fill these in $MM_DIR/config/config.js -- SETUP.md walks through each:"
  while read -r p; do
    case "$p" in
      YOUR_OPENWEATHERMAP_KEY)            hint="SETUP.md > Weather (needs the One Call 3.0 subscription -- free tier, but easy to miss)" ;;
      YOUR_MAPBOX_TOKEN)                  hint="SETUP.md > Commute pane (or delete the mapbox block to drop the pane)" ;;
      YOUR_FAMILY_CALENDAR_ID|YOUR_SECRET) hint="SETUP.md > Calendars (Google's 'Secret address in iCal format')" ;;
      YOUR_SCHOOL_CALENDAR_ID)            hint="SETUP.md > Calendars (public feeds, ICS files, filtering)" ;;
      *)                                  hint="see SETUP.md" ;;
    esac
    echo "     - $p  ->  $hint"
  done <<< "$left"
else
  echo "   config has no placeholders left -- nice."
fi
echo "   then restart MagicMirror (pm2 restart MagicMirror, or however you run it)"
