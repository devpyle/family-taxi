#!/usr/bin/env bash
#
# wifi-watchdog -- keep the kitchen board on the network, and record why it fell
# off when it does.
#
# Written after the Pi spent 2026-08-08 to 2026-08-10 completely unreachable while
# powered and running the whole time. Everything that leaves a fingerprint was
# checked afterwards and was clean: throttled=0x0 (no undervoltage, no thermal),
# WiFi power-save disabled, and no reboot at all across the outage. So the radio
# link dropped and NetworkManager never got it back, and there was no evidence
# left to say why -- the journal lives in /run on this box and is wiped on reboot.
#
# Hence two jobs, in this order of importance:
#
#   1. LOG. One line a minute of temperature, signal, BSSID and reachability, to
#      a plain file on disk. Next time it drops we will know whether it ran hot,
#      whether the signal decayed first, and whether it had wandered to a
#      different AP. Every one of those is currently unanswerable.
#   2. HEAL. Escalate gently, so a two-day outage becomes a two-minute one.
#
# Deliberately conservative: it logs for two minutes before touching anything,
# and will not reboot a box that has only just come up.
set -u

LOG=${WD_LOG:-/var/log/wifi-watchdog.log}
STATE=${WD_STATE:-/run/wifi-watchdog.fails}
IFACE=${WD_IFACE:-wlan0}

# Consecutive failed checks (~= minutes) before each escalation step.
T_RECONNECT=${WD_T_RECONNECT:-3}
T_RELOAD=${WD_T_RELOAD:-6}
T_REBOOT=${WD_T_REBOOT:-12}
# Never reboot a Pi that just booted -- that is how you get a boot loop when the
# AP itself is the thing that is down.
MIN_UPTIME_REBOOT=${WD_MIN_UPTIME_REBOOT:-900}

# Keep roughly a fortnight at one line a minute, trimmed in one pass so this
# never grows without bound on an SD card.
LOG_MAX_LINES=${WD_LOG_MAX_LINES:-25000}
LOG_TRIM_TO=${WD_LOG_TRIM_TO:-20000}

PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

log () {
  printf '%s %s\n' "$(date -Is)" "$*" >> "$LOG"
}

# --- observations, all passive: nothing here triggers a scan, which could
# --- itself disturb the link we are trying to measure.

read_fails () { [[ -r $STATE ]] && cat "$STATE" 2>/dev/null || echo 0; }
write_fails () { printf '%s' "$1" > "$STATE" 2>/dev/null; }

temp_c () {
  local t
  t=$(vcgencmd measure_temp 2>/dev/null) && { printf '%s' "${t#temp=}" | tr -d "'C"; return; }
  t=$(cat /sys/class/thermal/thermal_zone0/temp 2>/dev/null) && printf '%s' "$((t / 1000))"
}

# link quality / signal dBm / cumulative retries, straight from the kernel.
wireless_stats () {
  awk -v i="$IFACE:" '$1 == i {
    gsub(/\./, "", $3); gsub(/\./, "", $4);
    printf "link=%s level=%s retry=%s", $3, $4, $9
  }' /proc/net/wireless 2>/dev/null
}

# Which AP are we actually on? The roaming hypothesis lives or dies on this.
assoc_info () {
  local s
  s=$(wpa_cli -i "$IFACE" status 2>/dev/null) || return
  printf 'bssid=%s freq=%s state=%s' \
    "$(sed -n 's/^bssid=//p' <<< "$s" | head -1)" \
    "$(sed -n 's/^freq=//p' <<< "$s" | head -1)" \
    "$(sed -n 's/^wpa_state=//p' <<< "$s" | head -1)"
}

gateway () { ip -4 route show default dev "$IFACE" 2>/dev/null | awk '{print $3; exit}'; }

connection_name () {
  nmcli -t -f NAME,TYPE,DEVICE con show --active 2>/dev/null \
    | awk -F: -v d="$IFACE" '$2 ~ /wireless/ && $3 == d {print $1; exit}'
}

# --- escalating recovery -----------------------------------------------------

do_reconnect () {
  local con; con=$(connection_name)
  if [[ -n ${con:-} ]]; then
    log "action=reconnect con=$con"
    nmcli con down "$con" >/dev/null 2>&1
    sleep 3
    nmcli con up "$con" >/dev/null 2>&1
  else
    # No ACTIVE profile. Prefer waking a SAVED wifi profile by name: activating
    # the bare device marches NM through a need-auth window that can summon a
    # GUI secrets prompt onto the board (measured 2026-08-16 -- the wall asked
    # the kitchen for the WiFi password, which was never actually needed). A
    # named profile with its system-stored psk asks nobody. If your desktop
    # panel has a network widget, consider removing it too: a kiosk should
    # have no component capable of drawing a credentials prompt.
    con=$(nmcli -t -f NAME,TYPE con show 2>/dev/null \
          | awk -F: '$2 ~ /wireless/ {print $1; exit}')
    if [[ -n ${con:-} ]]; then
      log "action=profile_up con=$con (no active profile)"
      nmcli con up "$con" >/dev/null 2>&1
    else
      log "action=device_reconnect (no saved profile either)"
      nmcli device disconnect "$IFACE" >/dev/null 2>&1
      sleep 2
      nmcli device connect "$IFACE" >/dev/null 2>&1
    fi
  fi
}

# For a wedged brcmfmac firmware, which a profile bounce cannot fix.
do_reload_driver () {
  log "action=reload_driver brcmfmac"
  modprobe -r brcmfmac_wcc 2>/dev/null
  modprobe -r brcmfmac 2>/dev/null
  sleep 2
  modprobe brcmfmac 2>/dev/null
  sleep 8
  local con; con=$(connection_name)
  [[ -n ${con:-} ]] && nmcli con up "$con" >/dev/null 2>&1
}

do_reboot () {
  local up; up=$(awk '{print int($1)}' /proc/uptime)
  if (( up < MIN_UPTIME_REBOOT )); then
    log "action=reboot_skipped uptime=${up}s < ${MIN_UPTIME_REBOOT}s"
    return
  fi
  log "action=reboot uptime=${up}s"
  sync
  systemctl reboot
}

trim_log () {
  local n
  n=$(wc -l < "$LOG" 2>/dev/null) || return
  (( n > LOG_MAX_LINES )) || return
  tail -n "$LOG_TRIM_TO" "$LOG" > "$LOG.tmp" 2>/dev/null && mv "$LOG.tmp" "$LOG"
}

# --- one check ---------------------------------------------------------------

main () {
  mkdir -p "$(dirname "$LOG")" 2>/dev/null
  local gw obs fails rtt
  gw=$(gateway)
  obs="temp=$(temp_c) $(wireless_stats) $(assoc_info)"

  if [[ -z ${gw:-} ]]; then
    fails=$(( $(read_fails) + 1 ))
    write_fails "$fails"
    log "FAIL no-default-route fails=$fails $obs"
  elif rtt=$(ping -n -c 2 -W 3 -I "$IFACE" "$gw" 2>/dev/null \
             | sed -n 's#.*= [0-9.]*/\([0-9.]*\)/.*#\1#p'); [[ -n ${rtt:-} ]]; then
    # Reachable. Clear the counter and record the healthy sample -- the healthy
    # samples are what make the failures interpretable.
    [[ $(read_fails) != 0 ]] && log "RECOVERED after $(read_fails) failed checks"
    write_fails 0
    log "ok gw=$gw rtt=${rtt}ms $obs"
    trim_log
    return 0
  else
    fails=$(( $(read_fails) + 1 ))
    write_fails "$fails"
    log "FAIL gw=$gw unreachable fails=$fails $obs"
  fi

  # Recovery needs root (modprobe, nmcli, systemctl reboot) -- but an
  # unprivileged run can still *partly* act, because logind will reboot a
  # desktop for any active session with no password asked. That is exactly how
  # a sandboxed test of this script rebooted the dev PC on 2026-08-10: the
  # PATH reset above discarded the test's fake binaries, and the one command
  # that still worked without root was the reboot. So without root, observe
  # and log only. Tests set WD_ALLOW_UNPRIV=1 (with every command faked) to
  # exercise the ladder.
  if (( EUID != 0 )) && [[ -z ${WD_ALLOW_UNPRIV:-} ]]; then
    (( fails >= T_RECONNECT )) && log "would-act fails=$fails (not root: observe only)"
    trim_log
    return 1
  fi

  # Escalate on exact thresholds only, so each step is tried once rather than
  # every minute forever.
  if   (( fails == T_RECONNECT )); then do_reconnect
  elif (( fails == T_RELOAD ));    then do_reload_driver
  elif (( fails >= T_REBOOT )) && (( fails % T_REBOOT == 0 )); then do_reboot
  fi
  trim_log
  return 1
}

main "$@"
