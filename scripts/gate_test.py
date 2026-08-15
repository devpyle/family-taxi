"""Replay real audio through the gate, old vs new, and transcribe both."""
import array, collections, importlib.util, math, sys, wave

import os
_here = os.path.dirname(os.path.abspath(__file__))
_vl = os.path.join(_here, "..", "modules", "MMM-VoiceCalendar", "voice_listener.py")
if not os.path.exists(_vl):  # running on the deployed Pi instead of the repo
    _vl = os.path.expanduser("~/MagicMirror/modules/MMM-VoiceCalendar/voice_listener.py")
spec = importlib.util.spec_from_file_location("vl", _vl)
vl = importlib.util.module_from_spec(spec); spec.loader.exec_module(vl)

def frames_of(path):
    with wave.open(path) as w:
        pcm = w.readframes(w.getnframes())
    n = vl.FRAME_BYTES
    return [pcm[i:i+n] for i in range(0, len(pcm) - n, n)]

def gate(frames, preroll):
    """preroll=0 reproduces the old behaviour exactly."""
    out, state, run, hang, seg = [], "idle", 0, 0, bytearray()
    pre = collections.deque(maxlen=max(1, preroll))
    for buf in frames:
        level = vl.rms(buf)
        if state == "idle":
            pre.append(buf)
            run = run + 1 if level >= vl.START_RMS else 0
            if run >= vl.START_FRAMES:
                seg = bytearray(buf) if not preroll else bytearray(b"".join(pre))
                state, hang = "speech", 0
                pre.clear()
        else:
            seg += buf
            hang = hang + 1 if level < vl.STOP_RMS else 0
            if hang >= vl.HANG_FRAMES or len(seg) > vl.MAX_UTTERANCE_S*vl.RATE*2:
                state, run = "idle", 0
                if len(seg) > vl.RATE * 2 * 0.4:
                    out.append(bytes(seg))
                seg = bytearray()
    if len(seg) > vl.RATE * 2 * 0.4:
        out.append(bytes(seg))
    return out

from faster_whisper import WhisperModel
model = WhisperModel("tiny.en", device="cpu", compute_type="int8")
def stt(pcm):
    segs, _ = model.transcribe(vl.wav_buffer(pcm), beam_size=5, language="en")
    return "".join(s.text for s in segs).strip()

for path in sys.argv[1:]:
    fr = frames_of(path)
    print(f"\n=== {path}  ({len(fr)} frames, {len(fr)*vl.FRAME_MS/1000:.1f}s) ===")
    for label, pre in (("OLD (no pre-roll)", 0),
                       (f"NEW ({vl.PREROLL_FRAMES} frames pre-roll)",
                        vl.PREROLL_FRAMES)):
        segs = gate(fr, pre)
        ms = sum(len(s) for s in segs) / 2 / vl.RATE * 1000
        print(f"\n  {label}: {len(segs)} segment(s), {ms:.0f}ms captured")
        for i, s in enumerate(segs):
            t = stt(s)
            print(f"    [{i}] {len(s)/2/vl.RATE:.2f}s  {t[:150]!r}")
