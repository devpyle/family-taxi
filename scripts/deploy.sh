#!/usr/bin/env bash
# Push config-as-code from this repo to the Pi and restart the mirror.
# The Pi's ~/MagicMirror is treated as a deploy target, never an edit surface.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOST="${MIRROR_HOST:-mirror}"
# Relative to the remote login dir -- rsync does not expand $HOME remotely.
DEST="MagicMirror"

[[ -f "$REPO/config/config.js" ]] \
  || { echo "no config/config.js yet -- copy config/config.example.js and fill it in" >&2; exit 1; }

# Fail before touching the Pi if the config isn't valid JS.
node -e 'require(process.argv[1])' "$REPO/config/config.js" \
  || { echo "config/config.js does not parse -- refusing to deploy" >&2; exit 1; }

rsync -av "$REPO/config/config.js" "$HOST:$DEST/config/config.js"

[[ -f "$REPO/config/custom.css" ]] &&
  rsync -av "$REPO/config/custom.css" "$HOST:$DEST/css/custom.css"

# shellcheck disable=SC2012
[[ -n "$(ls -A "$REPO/modules" 2>/dev/null)" ]] &&
  rsync -av --exclude='default' --exclude='__pycache__' \
    "$REPO/modules/" "$HOST:$DEST/modules/"

ssh "$HOST" 'pm2 restart MagicMirror --update-env >/dev/null && pm2 list | grep MagicMirror'
echo "deployed to $HOST"
