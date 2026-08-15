#!/usr/bin/env bash
# Frees the mic, runs the level check, puts the board back. ~20s of black screen.
set -euo pipefail
pm2 stop MagicMirror >/dev/null 2>&1 || true
sleep 1
trap 'pm2 start MagicMirror >/dev/null 2>&1 || true' EXIT
~/whisper-venv/bin/python ~/mic-check.py "${1:-12}"
