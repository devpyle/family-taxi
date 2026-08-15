#!/usr/bin/env bash
# Regression-test the parser's person guesses. Feed utterances on stdin, one
# per line; each is parsed dry-run (nothing is written) and the resulting
# event title is printed, so you can see WHO the parser assigned.
#
#   echo "add uniform pickup this monday at 3pm" | ./person_test.sh
#   ./person_test.sh < utterances.txt
#
# Run this after any change to the `people` roster or its notes -- a tweak
# that fixes one guess often moves another. Needs the module deployed (the
# helper writes /tmp/mmm-voicecalendar-config.json on every launch).
set -euo pipefail
cd ~/MagicMirror/modules/MMM-VoiceCalendar
while IFS= read -r line; do
  [ -z "$line" ] && continue
  out=$(timeout 120 "${VENV:-$HOME/whisper-venv}/bin/python" voice_listener.py \
    --config /tmp/mmm-voicecalendar-config.json --dry-run --text "$line" 2>&1 \
    | grep -E "^\[voice\] written" | sed 's/^\[voice\] written: //')
  printf '%-52s -> %s\n' "$line" "${out:-NO RESULT}"
done
