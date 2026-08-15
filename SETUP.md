# Filling in the blanks

`./setup.sh` ends by listing the placeholders still in your config. This is
the how-to for each of them, plus the optional photo background. Everything
here goes in `~/MagicMirror/config/config.js` — which is gitignored, because
several of these values are secrets.

## Calendars

The board renders whatever the stock `calendar` module broadcasts, so any
feed that module can read works here. Each entry in `calendars:` needs a
`url`, a `name` (the board traces events back to kids by this exact string),
and a `color` (one hue per school/person reads best at a glance).

**Google Calendar (your family calendar).** Google Calendar → hover the
calendar → ⋮ → *Settings and sharing* → *Integrate calendar* → copy the
**Secret address in iCal format** (`.../private-XXXX/basic.ics`). That URL is
a password: anyone holding it can read the whole calendar forever. Keep it
out of screenshots and repos — if it ever leaks, the same settings page has a
*Reset* button that revokes it.

**A public Google Calendar** (many schools publish one): same page, the
public address, `.../public/basic.ics`. No secret involved.

**Any other ICS URL.** Outlook (*Settings → Calendar → Shared calendars →
Publish*), iCloud (*Calendar → share → Public Calendar*, then change
`webcal://` to `https://`), sports teams, HOA sites — if it ends in `.ics`,
paste it in.

**A file with no URL** (a school that emails a PDF/ICS): drop `whatever.ics`
into `~/MagicMirror/modules/` and use
`url: "http://localhost:8080/modules/whatever.ics"` — the mirror serves it to
itself, nothing leaves the box.

**Filtering a noisy feed.** `excludedEvents` takes regexes. The example
config shows the pattern: an exclude-everything-except lookahead
(`"^(?!.*Teacher Planning).*$"`) turns a firehose feed into just the days
that matter. It also shows the trick of listing the *same* feed twice with
different filters and `?view=x` cache-busters, to give different event kinds
different symbols.

**Time zone:** the board renders in the Pi's system zone (`timedatectl
set-timezone America/New_York`), and check the calendar's own time-zone
setting in Google — a UTC calendar makes a 2pm event display as 10am.

## Weather — `YOUR_OPENWEATHERMAP_KEY`

The board calls OpenWeatherMap **One Call 3.0**, which is its own
subscription — an API key alone is not enough, and this is the step that
catches everyone:

1. Sign up at [openweathermap.org](https://openweathermap.org) and copy your
   key from *My API keys*.
2. Subscribe to **"One Call by Call"** ([openweathermap.org/api](https://openweathermap.org/api)).
   It wants a payment card, but the first 1,000 calls/day are free and you
   can set your daily cap to 1,000 so it can never charge you. The board at
   its default 10-minute refresh uses ~144/day.
3. New keys take a couple of hours to activate — a 401 right after signup is
   normal, wait before debugging.

Set `lat`/`lon` to your home (right-click your house in Google Maps and the
coordinates are the first thing in the menu — note Maps shows *lat, lon* in
that order).

## Commute pane — `YOUR_MAPBOX_TOKEN`

Live drive time with traffic, via Mapbox's Directions API
(`driving-traffic` profile). The free tier (100k requests/month, no card) is
roughly 200× what the board uses.

1. Sign up at [mapbox.com](https://www.mapbox.com), copy the **Default public
   token** (`pk.…`) from your account page.
2. `origin` and `destination` are `"lon,lat"` — **longitude first**, the
   reverse of what Google Maps shows you. Getting them backwards doesn't
   error; it routes you across the ocean, so a nonsense minutes number means
   swapped coordinates.
3. `label` and `via` are display text only — name the destination and the
   route the way your family says them.

Don't want the pane? Delete the `mapbox:` block and the board drops it.

## Photos (optional)

`./setup.sh --with-photos` installs
[MMM-Wallpaper](https://github.com/kolbyjack/MMM-Wallpaper) and the example
config has a commented-out block for it. What's worth knowing before picking
a `source`:

- **`icloud:TOKEN` — the best family-photo option, and it works from
  Android/Windows households too if one person has an iPhone.** Make a
  Shared Album in Apple Photos, enable *Public Website*, and the token is
  the fragment in the share link (`icloud.com/sharedalbum/#B0abcXYZ` →
  `icloud:B0abcXYZ`). Adding photos to the album updates the mirror, no
  redeploy.
- **`local:/home/pi/photos`** — a folder you rsync/syncthing into. No cloud,
  no tokens.
- **`bing`** — Bing's photo-of-the-day. Works with zero setup, but it caps at
  8 images regardless of `maximumEntries`, and it's stock scenery.
- **Google Photos: not via this module.** Use
  [MMM-GooglePhotos](https://github.com/hermanho/MMM-GooglePhotos) instead —
  it needs a Google Cloud OAuth credential dance that its README walks
  through. It's the most setup of any option here.
- **Avoid `chromecast` and `firetv`** — they read static URL lists bundled
  with the module, and those CDN links are dead (404/403). They render as a
  black box that looks like a bug.

Layout honesty: MMM-KitchenBoard owns the full screen and is designed for a
lit kitchen, not a photo frame. Photos behind it (`fullscreen_below`) show
through only where the board is transparent. The arrangements that actually
work: photos as the idle view with the board on a schedule (see
[MMM-Pages](https://github.com/edward-shen/MMM-Pages)), or shrink the board's
stage and give photos a real region. Expect to spend a little CSS time either
way.

## Voice (for `--with-voice`)

**The calendar credential** (required): `~/.config/magic-mirror-gcal.json`,
`chmod 600` — a Google Cloud **service account** key. Create a service
account (no roles needed), download its JSON key, then share your family
calendar with the service account's email address with **"Make changes to
events"**. That's the whole auth story: no OAuth consent screen, no refresh
tokens, nothing to expire.

**The parsing LLM** (pick one — the pipeline is provider-agnostic; `llmApi`
in the config selects the *wire format*, not a vendor):

- **Local, no key, no cloud** (the default config): install
  [Ollama](https://ollama.com) on the Pi or any LAN box and
  `ollama pull llama3.2`. Nothing you say ever leaves your network. A small
  model on a Pi 5 takes tens of seconds to parse — fine for "add dentist
  Thursday", and pointing `llmBaseUrl` at a beefier LAN machine makes it
  instant.
- **Hosted, OpenAI-compatible** (OpenAI, Groq, Together, Gemini's compat
  endpoint, …): set `llmBaseUrl` (ends in `/v1`), `llmModel`, and put the key
  in `~/.config/magic-mirror-llm.key`, `chmod 600`.
- **Hosted, Anthropic-compatible**: same, with `llmApi: "anthropic"` and the
  base URL *without* `/v1`.

The key file just holds a bearer token — if your provider issues tokens via
an OAuth flow instead of long-lived API keys, paste the token there and it
works the same. Only the post-wake command *text* is ever sent to a hosted
LLM; speech-to-text is always local.

Run with `dryRun: true` first: full pipeline — wake word, transcription,
parse, confirm card, spoken "yes" — with the final calendar write logged
instead of sent.
