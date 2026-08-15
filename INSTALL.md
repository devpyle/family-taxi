# From a blank SD card to a running board

The complete path: flash the OS, install MagicMirror², make it survive
reboots and power cuts unattended, then install this repo on top.

**This document is written to be executable by an AI assistant.** Every step
has a *verify* command whose expected output is stated, so an agent with ssh
access can do the whole thing and prove each stage worked before moving on.
Steps marked **[human]** need physical hands (flashing a card, plugging
things in) — an agent should ask for them and wait. Replace `pi@mirror.local`
with your username and hostname throughout.

## 0. Hardware

- Raspberry Pi 4 or 5 (2GB is enough for the board; 8GB if you want a local
  LLM on-device), SD card 16GB+, official PSU
- Any HDMI monitor or TV
- Optional, for voice: a USB microphone (any cheap conference/desktop mic)

## 1. Flash the OS **[human]**

Use [Raspberry Pi Imager](https://www.raspberrypi.com/software/):

- OS: **Raspberry Pi OS (64-bit)** — the full version *with desktop*.
  MagicMirror renders in a browser window; Lite has no display server.
- Click the gear (⚙ / "Edit settings") before writing and set: hostname
  (e.g. `mirror`), username + password, your WiFi network, and **enable
  SSH**. This is what makes the rest doable remotely.

Boot the Pi with the monitor attached.

*Verify:* `ssh pi@mirror.local 'echo ok'` prints `ok`.

## 2. System basics

```bash
ssh pi@mirror.local
sudo apt update && sudo apt full-upgrade -y
sudo timedatectl set-timezone America/New_York   # YOUR zone — calendars depend on it
sudo raspi-config nonint do_blanking 1           # never blank the screen
sudo raspi-config nonint do_boot_behaviour B4    # boot to desktop, auto-login
```

*Verify:* `timedatectl | grep "Time zone"` shows your zone;
`date` prints local time.

## 3. Node.js (current LTS)

Raspberry Pi OS's packaged node is too old for MagicMirror. Install the LTS
line from NodeSource:

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
```

*Verify:* `node -v` prints `v22.x`; `npm -v` prints a version.

## 4. MagicMirror²

```bash
cd ~
git clone https://github.com/MagicMirrorOrg/MagicMirror
cd MagicMirror
npm run install-mm        # takes several minutes on a Pi
```

Smoke-test it (this must be run from a terminal *on the Pi's desktop*, or
with the DISPLAY set as shown):

```bash
DISPLAY=:0 npm start      # the default MagicMirror screen appears on the monitor
# Ctrl-C to stop after you've seen it
```

*Verify:* the monitor shows the MagicMirror default layout (clock, compliments).

## 5. pm2 — start on boot, restart on crash, survive power cuts

The storm lesson: anything that matters must come back **unattended** after a
power cut. pm2 + a saved process list + a systemd unit does exactly that.

```bash
sudo npm install -g pm2
pm2 startup
# ^ prints ONE sudo command tailored to your user — run exactly that command.

cat > ~/mm.sh <<'EOF'
#!/usr/bin/env bash
cd ~/MagicMirror
DISPLAY=:0 npm start
EOF
chmod +x ~/mm.sh

pm2 start ~/mm.sh --name MagicMirror
pm2 save                  # REQUIRED: without this, nothing resurrects on boot
```

*Verify, in order:*

1. `pm2 list` shows `MagicMirror` as `online` and the board is on the monitor.
2. `systemctl is-enabled pm2-$USER` prints `enabled`.
3. `ls ~/.pm2/dump.pm2` exists (that file *is* the resurrection list).
4. The real test: `sudo reboot`, wait ~60s, and the board must be back on
   the monitor with `pm2 list` showing `online` — **nobody touched anything**.
   If you're feeling thorough, pull the plug instead of rebooting; that is
   the case pm2 must actually survive.

After ANY `pm2 start/delete`, re-run `pm2 save` — the unit resurrects the
saved list, not the current one.

## 6. This repo

```bash
cd ~
git clone https://github.com/devpyle/family-taxi
cd family-taxi
./setup.sh                # copies modules in, creates config.js from the example
```

Then fill in the placeholders `setup.sh` lists — [SETUP.md](SETUP.md) walks
through every one (calendars, weather key, commute, photos) — and restart:

```bash
pm2 restart MagicMirror
```

*Verify:* the monitor shows the kitchen board (month grid + today band +
weather rail), populated from your calendars within ~a minute.

## 7. Voice (optional)

```bash
sudo apt install -y python3-venv alsa-utils
# plug in the USB mic [human]
cd ~/family-taxi
./setup.sh --with-voice   # builds the venv, reports mic + credentials status
```

Follow what the report says is missing — the Google service account and the
LLM choice (local Ollama vs a hosted API) are both walked through in
[SETUP.md](SETUP.md) § Voice. Add the `MMM-VoiceCalendar` block to your
config with `dryRun: true`, restart, and say *"hey calendar, add a test
tomorrow at noon"*.

*Verify:* `arecord -l` lists the mic; `pm2 logs MagicMirror --lines 50` shows
`[voice] listening`; the dry-run card appears on the board when you speak.
Then set `dryRun: false`.

## 8. WiFi watchdog (optional, recommended for WiFi-connected Pis)

```bash
cd ~/family-taxi
./setup.sh --with-watchdog
```

*Verify:* `systemctl is-active wifi-watchdog.timer` prints `active`, and a
minute later `tail -2 /var/log/wifi-watchdog.log` shows an `ok gw=...` line
with your gateway's rtt.

## 9. Done — the standing checklist

A healthy install answers yes to all of these, months later:

- Power cut → board back on screen with no human input (pm2 + `pm2 save`)
- WiFi drop → board keeps rendering from cache, watchdog logs and heals it
- Restart *during* an outage → board replays cached calendars/weather within
  a second, labelled with their age, instead of going blank
- `./test/run.sh` in the repo passes (no Pi hardware needed — runnable
  anywhere, including CI)

## Updating later

```bash
cd ~/family-taxi && git pull && ./setup.sh && pm2 restart MagicMirror
```

`setup.sh` re-copies the modules (that's the update path) and never touches
your `config.js`.
