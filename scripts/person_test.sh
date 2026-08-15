cd ~/MagicMirror/modules/MMM-VoiceCalendar
while IFS= read -r line; do
  [ -z "$line" ] && continue
  out=$(timeout 120 ~/whisper-venv/bin/python voice_listener.py \
    --config /tmp/mmm-voicecalendar-config.json --dry-run --text "$line" 2>&1 \
    | grep -E "^\[voice\] written" | sed 's/^\[voice\] written: //')
  printf '%-52s -> %s\n' "$line" "${out:-NO RESULT}"
done
