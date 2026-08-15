# family-taxi

A family dashboard built on [MagicMirror²](https://magicmirror.builders/) for a
Raspberry Pi — a month of household calendar at a glance, weather, a commute
pane, and a **local-first voice assistant** that adds calendar events when you
say *"hey calendar, add Sam's dentist Thursday at 2pm."*

Built for a real kitchen: an ordinary 1080p monitor read from several feet away
by people carrying groceries, on household WiFi that sometimes drops, and with
conversations in the room that should never leave it. Those constraints shaped
everything, and the code comments record what broke and why.

![The board: month grid sized by demand, today band, weather rail, per-kid school status, live commute](docs/board.png)

The whole screen is **one designed surface, not a collage of widgets** — a
single fullscreen module owns the layout, so the calendar, weather, school
band and commute negotiate for space instead of overlapping, the type scales
with the panel, and everything stays legible from across a room. (The
screenshots are the real modules rendering mock data — regenerate them
anytime with `test/screenshot-harness.html`, no Pi needed.)

**Every pane fits itself to *your* family.** Kids in school get a per-kid
"In school / Off today · back Tue" band; configure no school-age people and
the band simply isn't there. No commute worth showing? Delete the mapbox
block and the pane disappears. The voice roster takes any household shape —
teens, a kindergartner, a preschooler, a baby, adults only — and the parsing
LLM is fully pluggable (local Ollama by default, or any OpenAI-/Anthropic-
compatible API).

## What's here

```
config/config.example.js     annotated example config (copy to config.js)
modules/MMM-KitchenBoard/    the whole screen: calendar grid, today band,
                             weather rail, commute, school-status band
modules/MMM-VoiceCalendar/   "hey calendar" -> Whisper -> LLM parse ->
                             confirm card -> Google Calendar
scripts/                     deploy, WiFi watchdog, mic diagnostics
test/                        no-hardware test suite (node + bash)
```

## MMM-KitchenBoard

One fullscreen module instead of five stock ones, because the pieces compete
for the same pixels and need to negotiate:

- **Demand-weighted month grid.** Week rows are sized by each week's busiest
  day, not `repeat(4, 1fr)` — a packed week gets three times the height of an
  empty one, and every event stays visible. Cell cost is measured in *height
  units*, not row counts, because an all-day chip and a timed line are
  different sizes.
- **A Today band that never lies.** Finished events are dropped before
  anything is truncated, overflow says `+N more today` instead of silently
  eating your evening, and the band's height trades off against the grid via a
  measured, scale-invariant capacity ratio (pixel constants measured in a dev
  browser will be wrong on the real panel — everything is a ratio of stage
  height).
- **Offline-restart survival.** Every feed is cached to disk **per calendar**
  with atomic writes. A restart while the network is down replays the last
  known state in under a second, an empty or partial broadcast can never
  clobber good data, and stale data is *labelled* stale — a confidently wrong
  board is worse than a blank one, because nobody re-checks a board that looks
  fine.
- **School status per kid** — "In school · out 2:40", "Off today · back Tue",
  with weekends handled explicitly, because no school feed publishes "closed
  Saturday".

## MMM-VoiceCalendar

Wake-phrase voice input, designed so that **audio never leaves the device
unless you addressed the board**:

```
energy gate (0.3% CPU) -> faster-whisper tiny.en (local) -> LLM parse ->
on-screen confirm card -> spoken "yes" -> Google Calendar write
```

![The confirm card: what you approve is the exact request that gets written](docs/voice-card.png)

- STT is fully local (faster-whisper `tiny.en`, ~0.9s per utterance on a
  Pi 5). Only the post-wake command *text* goes to the parsing LLM.
- Nothing is written without an on-screen card and a spoken confirmation, and
  the card renders the exact API request being confirmed — not the model's
  paraphrase of it.
- Pre-wake speech is logged as a word count only; transcripts are never
  written to disk, and audio is processed in memory (`BytesIO`, never a temp
  file).
- The parser gets a family roster (ages, schools, freeform notes) so "add
  uniform pickup Monday" lands titled with the right kid's name. Wrong
  guesses cost nothing: the confirm card shows the title before anything is
  written.

**Hard-won lessons encoded in this module** (each one broke a live test
first): an energy gate needs a ~300ms pre-roll buffer or it eats the first
word of every utterance — and Whisper *hallucinates a fluent replacement*
rather than returning nothing, corrupting exactly the word that decides
whether the wake phrase matched. People also naturally pause after the wake
phrase, so a bare "hey calendar" opens a 10-second command window with a
"Listening…" chip. And every timed calendar write carries an explicit
`timeZone` — a 2pm event written without one can display as 10am.

## The WiFi watchdog

`scripts/wifi-watchdog.sh` + systemd timer: one log line a minute
(temperature, signal, BSSID, gateway rtt) and a gentle escalation ladder —
profile bounce after 3 failed minutes, driver reload after 6, reboot after
12, never within 15 minutes of boot so a dead AP can't boot-loop the Pi.

It refuses to run recovery actions without root. That guard exists because a
sandboxed test of this script once rebooted the development desktop: the
script hardens its own `PATH` (correct for a root daemon), which silently
discarded the test's fake binaries, and `systemctl reboot` is the one
recovery command logind happily executes for any active desktop session
without a password. The test suite now rewrites the `PATH=` line and asserts
the rewrite landed before running anything. Test destructive scripts in a
sandbox you have *proven* is sealed, not one you assume is.

## Setup

**Starting from a blank SD card?** [INSTALL.md](INSTALL.md) is the complete
runbook — OS, Node, MagicMirror², pm2 autostart that survives power cuts,
then this repo — with a verify step after every command. It's written so you
can hand it to an AI assistant with ssh access and have it do the whole
thing.

Already have MagicMirror² running? Clone this repo next to it, then:

```
./setup.sh                  # board only
./setup.sh --with-voice     # also build the voice pipeline's Python venv
./setup.sh --with-photos    # also install MMM-Wallpaper for a photo background
./setup.sh --with-watchdog  # also install the WiFi watchdog (needs sudo)
```

It copies the modules in, creates `config.js` from the example **only if you
don't have one** (re-running never clobbers your edits), and finishes by
listing exactly which placeholders are still yours to fill in, each with a
pointer into **[SETUP.md](SETUP.md)** — the walkthrough for every blank:
adding calendars (Google's secret iCal address, public school feeds, any
`.ics` URL or file, regex filtering), the OpenWeatherMap One Call 3.0
subscription and its gotchas, the Mapbox commute pane, family photos
(iCloud shared albums, local folders, Google Photos — and which sources are
dead), and the voice credentials.

Voice needs a Google **service account** with "Make changes to events" on
your family calendar (no OAuth dance, no token expiry) and an LLM for
parsing — **any** LLM: the default config uses a local Ollama (no key, no
cloud, nothing you say leaves your network), or point it at any OpenAI- or
Anthropic-compatible API with a key file. Set `dryRun: true` to exercise the
whole pipeline without writing real events — setup tells you which pieces it
found and which are missing.

Developing from another machine instead? `scripts/deploy.sh` rsyncs config
and modules to the Pi and restarts — treat the Pi as a deploy target, never
an edit surface — and `scripts/install-wifi-watchdog.sh` installs the
watchdog over ssh (idempotent; `--uninstall` to remove).

Real config never leaves your machine: `config/config.js` is gitignored
because it holds calendar secrets, API keys, and your home coordinates.

## Tests

```
./test/run.sh
```

Covers the offline cache (round-trip, partial-broadcast survival, atomic
writes, corrupt-file tolerance) and the watchdog escalation ladder — no Pi,
no network, no browser, no microphone needed.

## Built on

This project is based on **[MagicMirror²](https://magicmirror.builders/)**
([MagicMirrorOrg/MagicMirror](https://github.com/MagicMirrorOrg/MagicMirror),
MIT) — the modules here are MagicMirror² modules, the calendar fetching uses
its stock `calendar` module, and none of this runs without it. Other projects
doing heavy lifting: [faster-whisper](https://github.com/SYSTRAN/faster-whisper)
for on-device speech recognition, [Ollama](https://ollama.com) as the default
local LLM runtime, [pm2](https://pm2.keymetrics.io/) for survive-anything
process management, and optionally
[MMM-Wallpaper](https://github.com/kolbyjack/MMM-Wallpaper) for photos.

## License

[MIT](LICENSE)
