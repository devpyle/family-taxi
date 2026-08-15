#!/usr/bin/env python3
"""
Voice -> calendar listener for MMM-VoiceCalendar.

Owns the whole pipeline, because every awkward dependency (faster-whisper,
google-api-python-client) already works in the Pi's venv and none of it has a
sane Node equivalent:

    mic -> energy gate -> tiny.en -> wake phrase -> LLM parse -> confirm -> Calendar

Emits one JSON object per line on stdout; node_helper.js forwards those to the
board. Nothing here writes to the calendar without an explicit spoken "yes".

Test modes (no microphone needed):
    --text "add Sam dentist Thursday at two pm"   parse + write path only
    --file utterance.wav                            STT + everything downstream
    --dry-run                                       never touch the real calendar

Every measurement baked into the defaults below came from testing on a real
Pi 5 with a USB mic; the comments on each constant say what was measured and
what broke at other values -- read them before tuning.
"""

from __future__ import annotations

import argparse
import array
import collections
import datetime
import difflib
import io
import json
import math
import os
import queue
import re
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import wave

# ---------------------------------------------------------------- defaults

RATE = 16000
FRAME_MS = 30
FRAME_BYTES = int(RATE * FRAME_MS / 1000) * 2  # 16-bit mono

# Measured kitchen ambient: median RMS 436, p90 909, p99 1638, max 2789.
# 900 fired on 10% of silent frames. 2000 + 4 consecutive frames does not.
START_RMS = 2000
STOP_RMS = 900
START_FRAMES = 4          # 120ms of sustained level before we call it speech
HANG_FRAMES = 33          # ~1s of quiet ends the utterance
# Frames kept before the gate opens, so the word that opened it survives intact.
# 10 frames = 300ms, comfortably more than START_FRAMES (120ms) plus a word's
# attack. Cheap: 300ms of 16k mono is 9.6KB.
PREROLL_FRAMES = 10
MAX_UTTERANCE_S = 12

# How long a bare "hey calendar" waits for the command to arrive as a second
# utterance. Long enough to think of the sentence, short enough that unrelated
# conversation is unlikely to wander in and be parsed as a command.
COMMAND_WINDOW_S = 10.0

def _system_tz() -> str:
    # The Google API needs an IANA zone name. /etc/timezone is present on
    # Raspberry Pi OS / Debian; fall back to the TZ env var, then UTC.
    try:
        with open("/etc/timezone", encoding="ascii") as fh:
            tz = fh.read().strip()
            if tz:
                return tz
    except OSError:
        pass
    return os.environ.get("TZ") or "UTC"


# Every timed write carries an explicit timeZone -- Google honours this field
# over the calendar's own setting, so a mis-set calendar cannot silently shift
# a 2pm event to 10am. The `timeZone` config key overrides; the default is the
# system zone, which is also what the prompt's "right now it is ..." uses.
TZ = _system_tz()

YES = {"yes", "yeah", "yep", "yup", "correct", "confirm", "confirmed",
       "do it", "sure", "ok", "okay", "right", "save it", "add it"}
NO = {"no", "nope", "cancel", "nevermind", "never mind", "stop",
      "discard", "wrong", "forget it", "delete"}


def emit(**payload) -> None:
    """One JSON object per line. node_helper.js parses these."""
    payload.setdefault("ts", time.time())
    sys.stdout.write(json.dumps(payload) + "\n")
    sys.stdout.flush()


def log(msg: str) -> None:
    """Human-readable diagnostics go to stderr so they land in pm2 logs."""
    sys.stderr.write(f"[voice] {msg}\n")
    sys.stderr.flush()


# ------------------------------------------------------------------ config

def load_config(path: str | None) -> dict:
    cfg = {
        "pythonBin": sys.executable,
        "micDevice": "plughw:2,0",
        "whisperModel": "tiny.en",
        "wakePhrase": "hey calendar",
        "wakeThreshold": 0.72,     # fuzzy ratio; STT mangles "calendar" often
        "confirmSeconds": 25,
        "calendarId": "",
        "gcalKeyFile": "",
        # The parsing LLM. Defaults to a local Ollama, which needs no key at
        # all; any OpenAI- or Anthropic-compatible endpoint works. `llmApi`
        # picks the wire format, not the vendor: "openai" fits Ollama,
        # LM Studio, OpenAI, Groq, Together, Gemini's compat endpoint, vLLM;
        # "anthropic" fits Anthropic and Anthropic-style gateways.
        "llmBaseUrl": "http://localhost:11434/v1",
        "llmModel": "llama3.2",
        "llmApi": "openai",        # "openai" | "anthropic"
        "llmKeyFile": "",          # a file containing a bearer token, or...
        "llmEnvFile": "",          # ...an .env to scrape LLM_API_KEY from.
                                   # Both empty is fine for local endpoints.
        "people": [],              # [{name, aliases:[], school}]
        "defaultPerson": "family",
        "timeZone": "",            # IANA name; empty = the system zone
        "dryRun": False,
    }
    if path:
        with open(path, encoding="utf-8") as fh:
            cfg.update(json.load(fh))
    if cfg.get("timeZone"):
        global TZ
        TZ = cfg["timeZone"]
    return cfg


def read_llm_key(cfg: dict) -> str:
    """
    Any bearer token works -- an API key or a token minted by an OAuth flow;
    the request layer doesn't care where it came from. An empty result is
    fine too: local endpoints (Ollama, LM Studio) need no key at all.
    """
    if cfg.get("llmKeyFile"):
        return open(cfg["llmKeyFile"], encoding="utf-8").read().strip()
    if cfg.get("llmEnvFile"):
        pat = re.compile(r'\s*(?:export\s+)?LLM_API_KEY\s*=\s*["\']?([^"\'\s]+)')
        with open(cfg["llmEnvFile"], encoding="utf-8", errors="replace") as fh:
            for line in fh:
                m = pat.match(line)
                if m:
                    return m.group(1)
    return ""


# ------------------------------------------------------------- wake phrase

def normalise(text: str) -> str:
    return re.sub(r"[^a-z0-9 ]", " ", text.lower()).strip()


# Plausible transcriptions of a spoken "hey". Deliberately does NOT include
# "the" or "a": matching the wake phrase on a joined string made "the calendar
# says we have a dentist appointment" fire, which is an ordinary thing to say at
# dinner. The lead word is held strictly and the rest fuzzily.
LEAD_ALIASES = {"hey": {"hey", "hay", "ay", "heya"}}


def match_wake(text: str, phrase: str, threshold: float) -> str | None:
    """
    Return the command with the wake phrase stripped, or None if not present.

    Matches word-by-word rather than on the joined string. The lead word must be
    an exact alias or a near-exact fuzzy hit; later words are matched loosely,
    because tiny.en happily produces "calender", "calandar" and "calendars".
    """
    words = normalise(text).split()
    target = normalise(phrase).split()
    if not target or len(words) < len(target):
        return None
    lead, tail = target[0], target[1:]
    aliases = LEAD_ALIASES.get(lead, {lead})

    # Allow one filler word in front, e.g. "okay hey calendar ...".
    for start in (0, 1):
        if len(words) < start + len(target):
            continue
        head = words[start]
        if head not in aliases and \
                difflib.SequenceMatcher(None, head, lead).ratio() < 0.85:
            continue
        if any(difflib.SequenceMatcher(None, words[start + 1 + i], word).ratio()
               < threshold for i, word in enumerate(tail)):
            continue
        rest = words[start + len(target):]
        if rest and rest[0] == "s":       # "hey calendar's ..." artifact
            rest = rest[1:]
        return " ".join(rest).strip()
    return None


def looks_addressed(text: str, phrase: str) -> bool:
    """
    Did this utterance at least *try* to say the wake phrase?

    True when the lead word is there but the full match failed -- "hey calendars
    doing", "hey, colander". Those are the only near-misses worth logging: they
    tell you the wake matcher rejected something aimed at the board, which is
    otherwise indistinguishable from the mic hearing nothing. Ordinary
    conversation does not open with "hey", and when it does ("hey, can you hand
    me the calculator") it is fair to log, because that is precisely the false
    fire the matcher exists to reject and the case worth being able to inspect.
    """
    words = normalise(text).split()
    lead = normalise(phrase).split()[0]
    aliases = LEAD_ALIASES.get(lead, {lead})
    return any(w in aliases or
               difflib.SequenceMatcher(None, w, lead).ratio() >= 0.85
               for w in words[:2])


def match_yes_no(text: str) -> str | None:
    n = normalise(text)
    if not n:
        return None
    # Check longest phrases first so "never mind" beats a bare "mind".
    for word in sorted(NO, key=len, reverse=True):
        if re.search(rf"\b{re.escape(word)}\b", n):
            return "no"
    for word in sorted(YES, key=len, reverse=True):
        if re.search(rf"\b{re.escape(word)}\b", n):
            return "yes"
    return None


# ------------------------------------------------------------------ parser

def build_system_prompt(cfg: dict) -> str:
    now = datetime.datetime.now()
    people = cfg.get("people") or []

    def describe_person(p: dict) -> str:
        # Grade before school: "kindergarten at St. Anne's" places a child on an age
        # scale, which is what the model actually reasons from. School alone left
        # it guessing between a five-year-old and a fifteen-year-old.
        bits = [b for b in (p.get("grade"), p.get("school")) if b]
        detail = " at ".join(bits) if len(bits) == 2 else (bits[0] if bits else "")
        if p.get("notes"):
            detail = f"{detail}; {p['notes']}" if detail else p["notes"]
        return f"{p['name']}" + (f" ({detail})" if detail else "")

    roster = "; ".join(describe_person(p) for p in people) or "the family"
    return (
        "You extract exactly one calendar event from a spoken utterance that was "
        "transcribed by speech recognition, so expect minor transcription "
        "artifacts and correct them silently.\n"
        f"Right now it is {now.strftime('%A %Y-%m-%d %H:%M')} in {TZ}.\n"
        "Resolve every relative date to an absolute YYYY-MM-DD date. "
        "A bare weekday means the soonest one that has not yet passed. "
        f"People: {roster}.\n"
        # Everything lands on the one shared family calendar regardless of
        # person -- the field only decides whether the title says whose thing it
        # is. So inferring is cheap: a wrong guess is visible on the confirm card
        # and costs one spoken "no". Being vague is the more annoying failure.
        "Work out WHO an event belongs to even when no name is spoken. Use the "
        "whole roster entry, not just the school name: the grade tells you how "
        "old someone is, so age-specific things land on the right child (a "
        "college visit belongs to a high schooler, a field trip to a "
        "kindergartner), and the notes record local facts that override any "
        "assumption you would otherwise make. Anything tied to one school -- its "
        "uniforms, carpool, classroom, teacher, homework, sports or events -- "
        "belongs to that school's child. "
        "Only fall back to "
        f"'{cfg.get('defaultPerson', 'family')}' when the event genuinely "
        "involves the whole household (a holiday, a family dinner, a trip) or "
        "there is really no signal at all. Do not set ambiguous=true merely "
        "because you inferred the person.\n"
        "If the date or time is ambiguous, or the utterance describes a "
        "REPEATING event (which cannot be stored), still give your best guess, "
        "set ambiguous=true, and explain briefly in ambiguity_reason."
    )


def event_tool(cfg: dict) -> dict:
    names = [p["name"] for p in (cfg.get("people") or [])]
    names.append(cfg.get("defaultPerson", "family"))
    return {
        "name": "create_event",
        "description": "Record the calendar event described by the utterance.",
        "input_schema": {
            "type": "object",
            "properties": {
                "title": {"type": "string",
                          "description": "short, no person prefix"},
                "person": {"type": "string", "enum": sorted(set(names))},
                "date": {"type": "string", "description": "YYYY-MM-DD"},
                "start_time": {"type": ["string", "null"],
                               "description": "HH:MM 24-hour, null if all-day"},
                "duration_minutes": {"type": ["integer", "null"]},
                "all_day": {"type": "boolean"},
                "ambiguous": {"type": "boolean"},
                "ambiguity_reason": {"type": ["string", "null"]},
            },
            "required": ["title", "person", "date", "all_day", "ambiguous"],
        },
    }


def parse_utterance(cfg: dict, key: str, command: str, attempts: int = 3):
    """
    Providers disagree on response shape, and some return a shape with no
    payload while still reporting a clean stop (measured on one gateway:
    roughly 1 call in 8). So: check the tool-call slot, fall back to JSON
    embedded in the text, and retry when neither yields anything. Without the
    retry an event silently vanishes every ~8th utterance, with no error.
    """
    api = cfg.get("llmApi", "openai")
    base = cfg["llmBaseUrl"].rstrip("/")
    tool = event_tool(cfg)
    if api == "anthropic":
        # Anthropic convention: base WITHOUT /v1 (https://api.anthropic.com).
        url = f"{base}/v1/messages"
        body = {
            "model": cfg["llmModel"],
            "max_tokens": 1024,
            "system": build_system_prompt(cfg),
            "tools": [tool],
            "tool_choice": {"type": "tool", "name": tool["name"]},
            # Some gateways enable thinking by default and 400 on a forced
            # tool_choice unless it is explicitly disabled. Harmless elsewhere.
            "thinking": {"type": "disabled"},
            "messages": [{"role": "user", "content": command}],
        }
        headers = {"Content-Type": "application/json",
                   "anthropic-version": "2023-06-01"}
        if key:
            headers["x-api-key"] = key                    # Anthropic proper
            headers["Authorization"] = f"Bearer {key}"    # gateways vary
    elif api == "openai":
        # OpenAI convention: base WITH /v1 (http://localhost:11434/v1).
        url = f"{base}/chat/completions"
        body = {
            "model": cfg["llmModel"],
            "messages": [
                {"role": "system", "content": build_system_prompt(cfg)},
                {"role": "user", "content": command},
            ],
            "tools": [{"type": "function",
                       "function": {"name": tool["name"],
                                    "description": tool["description"],
                                    "parameters": tool["input_schema"]}}],
            "tool_choice": {"type": "function",
                            "function": {"name": tool["name"]}},
        }
        headers = {"Content-Type": "application/json"}
        if key:
            headers["Authorization"] = f"Bearer {key}"
    else:
        raise RuntimeError(f"llmApi must be 'openai' or 'anthropic', got {api!r}")

    data = json.dumps(body).encode()
    last_err = None
    for attempt in range(1, attempts + 1):
        req = urllib.request.Request(url, data, headers)
        try:
            # 120s: a small local model on the Pi itself is the slow case.
            resp = json.load(urllib.request.urlopen(req, timeout=120))
        except urllib.error.HTTPError as exc:
            last_err = f"HTTP {exc.code}: {exc.read().decode()[:200]}"
            log(f"parse attempt {attempt}: {last_err}")
            continue
        except Exception as exc:                     # noqa: BLE001
            last_err = f"{type(exc).__name__}: {exc}"
            log(f"parse attempt {attempt}: {last_err}")
            continue

        ev = _extract_event(api, resp)
        if ev is not None:
            return ev
        last_err = "response carried no usable payload"
        log(f"parse attempt {attempt}: {last_err} — retrying")
    raise RuntimeError(last_err or "parse failed")


def _extract_event(api: str, resp: dict):
    """Tool-call slot first, then JSON fished out of plain text. None = retry."""
    if api == "anthropic":
        for block in resp.get("content", []):
            if block.get("type") == "tool_use":
                return block["input"]
        texts = [b.get("text", "") for b in resp.get("content", [])
                 if b.get("type") == "text"]
    else:
        msg = (resp.get("choices") or [{}])[0].get("message") or {}
        for call in msg.get("tool_calls") or []:
            args = (call.get("function") or {}).get("arguments")
            if args:
                try:
                    return json.loads(args)
                except json.JSONDecodeError:
                    pass
        texts = [msg.get("content")] if isinstance(msg.get("content"), str) else []
    for text in texts:
        m = re.search(r"\{.*\}", text, re.S)
        if m:
            try:
                return json.loads(m.group(0))
            except json.JSONDecodeError:
                pass
    return None


# --------------------------------------------------------------- calendar

def gcal_service(cfg: dict):
    from google.oauth2 import service_account
    from googleapiclient.discovery import build
    creds = service_account.Credentials.from_service_account_file(
        cfg["gcalKeyFile"], scopes=["https://www.googleapis.com/auth/calendar"])
    return build("calendar", "v3", credentials=creds, cache_discovery=False)


def to_gcal_body(ev: dict, cfg: dict) -> dict:
    """
    Always stamp timeZone explicitly. The calendar's own setting is Eastern now,
    but this is what Google actually honours and it survives that being changed.
    """
    person = ev.get("person") or cfg.get("defaultPerson", "family")
    title = ev.get("title") or "Untitled"
    # The person prefix earns its space by saying *whose* thing this is at
    # kitchen-glance speed. The default person says nothing -- "family — Uniform
    # pickup" is just "Uniform pickup" with 9 characters of noise in front, and
    # grid cells truncate on width. So prefix only a named person.
    if person.lower() in ("", cfg.get("defaultPerson", "family").lower()) \
            or title.lower().startswith(person.lower()):
        summary = title
    else:
        summary = f"{person} — {title}"
    body = {"summary": summary,
            "description": "Added by voice via the kitchen board."}
    if ev.get("all_day") or not ev.get("start_time"):
        day = datetime.date.fromisoformat(ev["date"])
        body["start"] = {"date": day.isoformat()}
        body["end"] = {"date": (day + datetime.timedelta(days=1)).isoformat()}
    else:
        hh, mm = (int(x) for x in str(ev["start_time"]).split(":")[:2])
        start = datetime.datetime.fromisoformat(ev["date"]).replace(hour=hh, minute=mm)
        dur = ev.get("duration_minutes") or 60
        end = start + datetime.timedelta(minutes=int(dur))
        body["start"] = {"dateTime": start.isoformat(), "timeZone": TZ}
        body["end"] = {"dateTime": end.isoformat(), "timeZone": TZ}
    return body


def write_event(cfg: dict, ev: dict) -> dict:
    body = to_gcal_body(ev, cfg)
    if cfg.get("dryRun"):
        log(f"DRY RUN, not writing: {json.dumps(body)}")
        return {"id": "dry-run", "htmlLink": "", "summary": body["summary"],
                "body": body}
    created = gcal_service(cfg).events().insert(
        calendarId=cfg["calendarId"], body=body, sendUpdates="none").execute()
    return {"id": created["id"], "htmlLink": created.get("htmlLink", ""),
            "summary": body["summary"], "body": body}


# ------------------------------------------------------------------ audio

class Microphone:
    """arecord in a thread, frames onto a queue.

    Threaded so transcription (~1s) does not drop the audio behind it — which
    matters most for catching a quick "yes" during the confirm window.
    """

    def __init__(self, device: str):
        self.device = device
        self.frames: queue.Queue[bytes] = queue.Queue(maxsize=400)  # ~12s
        self.proc: subprocess.Popen | None = None
        self.stop = threading.Event()

    def start(self) -> None:
        self.proc = subprocess.Popen(
            ["arecord", "-D", self.device, "-f", "S16_LE", "-r", str(RATE),
             "-c", "1", "-t", "raw", "-q"],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        threading.Thread(target=self._pump, daemon=True).start()

    def _pump(self) -> None:
        while not self.stop.is_set():
            buf = self.proc.stdout.read(FRAME_BYTES)
            if not buf or len(buf) < FRAME_BYTES:
                break
            try:
                self.frames.put_nowait(buf)
            except queue.Full:
                try:                     # drop oldest, keep current
                    self.frames.get_nowait()
                    self.frames.put_nowait(buf)
                except queue.Empty:
                    pass

    def close(self) -> None:
        self.stop.set()
        if self.proc:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                self.proc.kill()


def rms(buf: bytes) -> float:
    a = array.array("h")
    a.frombytes(buf)
    return math.sqrt(sum(x * x for x in a) / max(len(a), 1))


def utterances(mic: Microphone):
    """
    Yield PCM segments that look like speech. Never returns.

    Keeps a rolling pre-roll and prepends it when the gate opens. Without it the
    segment began at the frame that crossed the threshold, discarding the
    START_FRAMES that proved it was speech plus the whole attack ramp before
    them -- 150-250ms off the front of every utterance. Mid-sentence
    conversation survives that; a wake phrase does not, because "hey" is a
    ~200ms word and it is the entire thing being matched. This is what made the
    first two live tests fail with a perfectly healthy mic.
    """
    state, run, hang, seg = "idle", 0, 0, bytearray()
    pre: collections.deque[bytes] = collections.deque(maxlen=PREROLL_FRAMES)
    while True:
        try:
            buf = mic.frames.get(timeout=1.0)
        except queue.Empty:
            continue
        level = rms(buf)
        if state == "idle":
            pre.append(buf)
            run = run + 1 if level >= START_RMS else 0
            if run >= START_FRAMES:
                # pre already ends with the trigger frames, so this recovers
                # both them and what came before.
                state, seg, hang = "speech", bytearray(b"".join(pre)), 0
                pre.clear()
        else:
            seg += buf
            hang = hang + 1 if level < STOP_RMS else 0
            if hang >= HANG_FRAMES or len(seg) > MAX_UTTERANCE_S * RATE * 2:
                state, run = "idle", 0
                if len(seg) > RATE * 2 * 0.4:        # ignore <0.4s blips
                    yield bytes(seg)
                seg = bytearray()


# In memory, not a temp file. The gate trips on any speech in the room, so a
# file would leave the last thing said in the kitchen sitting on disk.
def wav_buffer(pcm: bytes) -> io.BytesIO:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(pcm)
    buf.seek(0)
    return buf


# ------------------------------------------------------------- state machine

class Session:
    def __init__(self, cfg: dict):
        self.cfg = cfg
        self.llm_key = read_llm_key(cfg)
        self.pending: dict | None = None
        self.pending_until = 0.0
        # Open after a bare "hey calendar", so the command can arrive as its own
        # utterance. See handle_text.
        self.await_until = 0.0
        log(f"loading whisper {cfg['whisperModel']} ...")
        from faster_whisper import WhisperModel
        t0 = time.monotonic()
        self.model = WhisperModel(cfg["whisperModel"], device="cpu",
                                  compute_type="int8")
        log(f"whisper ready in {time.monotonic()-t0:.1f}s")

    def transcribe(self, pcm: bytes) -> str:
        segs, _ = self.model.transcribe(wav_buffer(pcm), beam_size=5,
                                        language="en")
        return "".join(s.text for s in segs).strip()

    def expire_pending(self) -> None:
        now = time.monotonic()
        if self.pending and now > self.pending_until:
            log("confirm window expired, discarding")
            self.pending = None
            emit(type="discarded", reason="timeout")
        if self.await_until and now > self.await_until:
            log("command window expired")
            self.await_until = 0.0
            emit(type="listening", wake=self.cfg["wakePhrase"])

    def handle_text(self, text: str) -> None:
        if not text:
            return
        # The transcript itself is deliberately NOT logged here: the gate trips
        # on any speech in the room, so this line sees the family's private
        # conversation. Only utterances addressed to the board get recorded, in
        # the wake branch below.
        #
        # But *something* has to be logged, or there is no way to tell "the mic
        # heard nothing" from "the mic heard you and the wake match failed" --
        # which is exactly the wall the first live test hit. Word count and
        # duration are enough to split those two, and reveal nothing.
        if self.cfg.get("logTranscripts"):
            log(f"heard: {text!r}")
        elif looks_addressed(text, self.cfg["wakePhrase"]):
            # Aimed at the board but about to be judged by the matcher. Log it:
            # if the matcher rejects it, this line is the only evidence of why.
            log(f"addressed: {text!r}")
        else:
            log(f"speech: {len(text.split())} words transcribed")

        # A pending event captures plain yes/no with no wake phrase needed.
        if self.pending:
            verdict = match_yes_no(text)
            log(f"confirm window: heard {verdict or 'neither yes nor no'}")
            if verdict == "yes":
                ev = self.pending
                self.pending = None
                emit(type="writing", event=ev)
                try:
                    res = write_event(self.cfg, ev)
                    log(f"written: {res['summary']}")
                    emit(type="written", event=ev, result=res)
                except Exception as exc:              # noqa: BLE001
                    log(f"write failed: {exc}")
                    emit(type="error", stage="write", message=str(exc))
                return
            if verdict == "no":
                self.pending = None
                emit(type="discarded", reason="user")
                return
            # Anything else during the window: fall through, maybe it is a
            # fresh "hey calendar ..." replacing the pending one.

        command = match_wake(text, self.cfg["wakePhrase"],
                             self.cfg["wakeThreshold"])

        # Two-phase speech. Everyone has been trained by every other assistant
        # to say the wake word, wait for an acknowledgement, then talk -- and the
        # gate closes an utterance after 750ms of quiet, so that pause always
        # splits it in two. Before this, phase two arrived with no wake phrase
        # and was silently dropped, which is exactly how the first live test
        # failed. A bare wake phrase now opens a window where the next utterance
        # is taken as the command.
        if command is None and self.await_until:
            if time.monotonic() <= self.await_until:
                command = normalise(text)
                log(f"command window: {len(command.split())} words")
            self.await_until = 0.0

        if command is None:
            return          # not for us — the usual case, stay silent
        if not command:
            log(f"wake phrase, no command -- listening {COMMAND_WINDOW_S:.0f}s"
                " for one")
            self.await_until = time.monotonic() + COMMAND_WINDOW_S
            emit(type="prompt", message="Listening…",
                 expires_in=COMMAND_WINDOW_S)
            return

        self.await_until = 0.0
        log(f"wake + command: {command!r}")
        emit(type="parsing", text=command)
        try:
            ev = parse_utterance(self.cfg, self.llm_key, command)
        except Exception as exc:                       # noqa: BLE001
            log(f"parse failed: {exc}")
            emit(type="error", stage="parse", message=str(exc))
            return

        self.pending = ev
        self.pending_until = time.monotonic() + self.cfg["confirmSeconds"]
        log(f"pending: {json.dumps(ev)}")
        emit(type="pending", event=ev, heard=command,
             body=to_gcal_body(ev, self.cfg),
             expires_in=self.cfg["confirmSeconds"])

    def run_mic(self) -> None:
        mic = Microphone(self.cfg["micDevice"])
        mic.start()
        emit(type="listening", wake=self.cfg["wakePhrase"])
        log(f"listening for '{self.cfg['wakePhrase']}' on {self.cfg['micDevice']}")
        try:
            gen = utterances(mic)
            while True:
                self.expire_pending()
                try:
                    pcm = next(gen)
                except StopIteration:
                    break
                self.handle_text(self.transcribe(pcm))
        finally:
            mic.close()


# -------------------------------------------------------------------- main

def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--config")
    ap.add_argument("--text", help="skip mic+STT, parse this text directly")
    ap.add_argument("--file", help="skip mic, transcribe this wav")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    cfg = load_config(args.config)
    if args.dry_run:
        cfg["dryRun"] = True

    if args.text:
        # Test path: pretend it was heard, wake phrase optional.
        sess = Session.__new__(Session)      # skip loading whisper
        sess.cfg, sess.pending, sess.pending_until = cfg, None, 0.0
        sess.llm_key = read_llm_key(cfg)
        text = args.text
        if match_wake(text, cfg["wakePhrase"], cfg["wakeThreshold"]) is None:
            text = f"{cfg['wakePhrase']} {text}"
        sess.handle_text(text)
        if sess.pending:
            log("auto-confirming for --text test")
            sess.handle_text("yes")
        return 0

    sess = Session(cfg)
    if args.file:
        sess.handle_text(sess.transcribe(open(args.file, "rb").read()
                                         if args.file.endswith(".raw")
                                         else _pcm_from_wav(args.file)))
        if sess.pending:
            log("auto-confirming for --file test")
            sess.handle_text("yes")
        return 0

    sess.run_mic()
    return 0


def _pcm_from_wav(path: str) -> bytes:
    with wave.open(path, "rb") as w:
        if w.getframerate() != RATE or w.getnchannels() != 1:
            raise RuntimeError(f"{path}: need {RATE}Hz mono")
        return w.readframes(w.getnframes())


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(0)
