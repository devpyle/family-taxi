#!/usr/bin/env bash
# Frees the mic, runs the level check, puts the board back. ~20s of black screen.
#   ./mic-check.sh [seconds]           MIC_DEVICE=plughw:1,0 to override the mic
set -euo pipefail
pm2 stop MagicMirror >/dev/null 2>&1 || true
sleep 1
trap 'pm2 start MagicMirror >/dev/null 2>&1 || true' EXIT
"${VENV:-$HOME/whisper-venv}/bin/python" "$(dirname "$0")/mic-check.py" "${1:-12}"
