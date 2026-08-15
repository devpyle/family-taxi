"""
Does your voice actually cross the gate? Run from the spot you'd normally stand.

Reports the level the gate sees and whether it would have opened, using the same
constants voice_listener.py uses -- imported, not copied, so this cannot drift.
"""
import array, importlib.util, math, subprocess, sys, time

import os
_here = os.path.dirname(os.path.abspath(__file__))
_vl = os.path.join(_here, "..", "modules", "MMM-VoiceCalendar", "voice_listener.py")
if not os.path.exists(_vl):  # running on the deployed Pi instead of the repo
    _vl = os.path.expanduser("~/MagicMirror/modules/MMM-VoiceCalendar/voice_listener.py")
spec = importlib.util.spec_from_file_location("vl", _vl)
vl = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vl)

SECS = int(sys.argv[1]) if len(sys.argv) > 1 else 12

print(f"\ngate opens at RMS >= {vl.START_RMS} for "
      f"{vl.START_FRAMES} frames in a row ({vl.START_FRAMES * vl.FRAME_MS}ms)\n")
print(f"Say \"hey calendar, add sam dentist thursday at 2pm\" a few times.")
print(f"Recording {SECS}s... go.\n")

p = subprocess.Popen(
    ["arecord", "-D", os.environ.get("MIC_DEVICE", "plughw:2,0"),
     "-f", "S16_LE", "-r", str(vl.RATE),
     "-c", "1", "-t", "raw", "-q"], stdout=subprocess.PIPE)

frames, run, best_run, trips, peak = 0, 0, 0, 0, 0.0
need = int(SECS * 1000 / vl.FRAME_MS)
bar_at = 0
while frames < need:
    buf = p.stdout.read(vl.FRAME_BYTES)
    if len(buf) < vl.FRAME_BYTES:
        break
    a = array.array("h"); a.frombytes(buf)
    level = math.sqrt(sum(v * v for v in a) / len(a))
    frames += 1
    peak = max(peak, level)
    if level >= vl.START_RMS:
        run += 1
        best_run = max(best_run, run)
        if run == vl.START_FRAMES:
            trips += 1
    else:
        run = 0
    # one live meter line per ~0.5s
    if frames - bar_at >= 16:
        bar_at = frames
        n = min(40, int(level / 150))
        mark = "  <-- GATE OPEN" if level >= vl.START_RMS else ""
        print(f"  {'#' * n:<40} {level:5.0f}{mark}")
p.terminate()

print(f"\npeak RMS: {peak:.0f}   longest run over {vl.START_RMS}: "
      f"{best_run} frames   gate opened: {trips}x")
if trips:
    print("\nVERDICT: your voice clears the gate. If 'hey calendar' still does "
          "nothing,\nthe problem is downstream -- check:")
    print("  pm2 logs MagicMirror --lines 40 | grep -E 'speech:|addressed:|wake'")
elif peak >= vl.START_RMS:
    print(f"\nVERDICT: loud enough in places but never for "
          f"{vl.START_FRAMES} frames straight.\nSpeak closer, or lower "
          f"START_RMS in voice_listener.py.")
else:
    print(f"\nVERDICT: never reached {vl.START_RMS} at all (peak {peak:.0f}). "
          "Too far from the mic,\nor something is in front of it. "
          "Try again a foot away to confirm the mic itself is fine.")
