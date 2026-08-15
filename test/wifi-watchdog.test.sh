#!/usr/bin/env bash
# wifi-watchdog escalation-ladder test, fully sandboxed.
#
# The one hard rule here: this test must be INCAPABLE of touching the machine
# it runs on. The first version of this harness put fake binaries on $PATH and
# trusted them; the script resets PATH internally (as a root daemon should),
# the fakes were silently discarded, and the "simulated" reboot was real -- it
# took down the dev PC on 2026-08-10. Two independent layers now prevent that,
# and this file asserts both:
#
#   1. the script's own PATH= line is rewritten to put the fake bin dir back
#      in front, and the rewrite is verified before anything runs
#   2. the script refuses to run recovery actions unless root (or
#      WD_ALLOW_UNPRIV=1, which only this test sets, with every command faked)
set -u
cd "$(dirname "${BASH_SOURCE[0]}")/.."

S=$(mktemp -d)
trap 'rm -rf "$S"' EXIT

pass=0; failed=0
ok () { # ok <description> <command...>
  local desc=$1; shift
  if "$@" >/dev/null 2>&1; then
    echo "ok  - $desc"; pass=$((pass + 1))
  else
    echo "FAIL - $desc"; failed=$((failed + 1))
  fi
}

# --- fakes for every external command the ladder can run ------------------
mkdir -p "$S/bin"
cat > "$S/bin/ping" <<EOF
#!/bin/bash
[[ -f $S/net-down ]] && exit 1
echo "rtt min/avg/max/mdev = 1.9/2.4/2.9/0.4 ms"
EOF
cat > "$S/bin/ip" <<'EOF'
#!/bin/bash
echo "default via 192.168.1.1 dev wlan0 proto dhcp src 192.168.1.50 metric 600"
EOF
cat > "$S/bin/nmcli" <<EOF
#!/bin/bash
case "\$*" in
  *"con show --active"*) echo "HomeWiFi:802-11-wireless:wlan0";;
  *) echo "nmcli \$*" >> $S/actions;;
esac
EOF
cat > "$S/bin/wpa_cli" <<'EOF'
#!/bin/bash
printf 'bssid=aa:bb:cc:11:22:33\nfreq=5745\nssid=HomeWiFi\nwpa_state=COMPLETED\n'
EOF
cat > "$S/bin/vcgencmd" <<'EOF'
#!/bin/bash
echo "temp=39.5'C"
EOF
for c in modprobe systemctl sync; do
  cat > "$S/bin/$c" <<EOF
#!/bin/bash
echo "$c \$*" >> $S/actions
EOF
done
chmod +x "$S/bin/"*
printf ' wlan0: 0000   50.  -60.  -256        0      0      0    312      0        0\n' > "$S/wireless"

# --- neutralise the script's internal PATH reset, and PROVE it worked -----
sed -e "s#^PATH=#PATH=$S/bin:#" \
    -e "s#/proc/net/wireless#$S/wireless#" \
    scripts/wifi-watchdog.sh > "$S/wd.sh"
ok "sandbox: PATH rewrite landed (fake bin dir is in front)" \
  grep -q "^PATH=$S/bin:" "$S/wd.sh"
ok "sandbox: no other PATH assignment survived" \
  bash -c "! grep -qE '^PATH=(/usr|/bin|/sbin)' '$S/wd.sh'"

run () { # run <extra env...>
  env WD_LOG="$S/log" WD_STATE="$S/fails" WD_ALLOW_UNPRIV=1 "$@" \
    bash "$S/wd.sh" >/dev/null 2>&1
}

# --- 1. healthy check ------------------------------------------------------
run
ok "healthy check logs ok with gateway and rtt" \
  bash -c "tail -1 '$S/log' | grep -q 'ok gw=192.168.1.1 rtt=2.4ms'"
ok "healthy check leaves the failure counter at 0" \
  bash -c "[[ \$(cat '$S/fails') == 0 ]]"

# --- 2. the full ladder: 12 consecutive failures --------------------------
touch "$S/net-down"
for _ in $(seq 1 12); do run WD_MIN_UPTIME_REBOOT=0; done
ok "failure counter reached 12" bash -c "[[ \$(cat '$S/fails') == 12 ]]"
ok "step 1 at 3 fails: profile bounced via nmcli" \
  bash -c "grep -q 'nmcli con down HomeWiFi' '$S/actions' && grep -q 'nmcli con up HomeWiFi' '$S/actions'"
ok "step 2 at 6 fails: brcmfmac driver reloaded" \
  bash -c "grep -q 'modprobe -r brcmfmac' '$S/actions' && grep -q 'modprobe brcmfmac' '$S/actions'"
ok "step 3 at 12 fails: reboot requested (via the FAKE systemctl)" \
  grep -qx "systemctl reboot" "$S/actions"
ok "escalation order is reconnect, then driver, then reboot" bash -c "
  a=\$(grep -n 'nmcli con down' '$S/actions' | head -1 | cut -d: -f1)
  b=\$(grep -n 'modprobe -r brcmfmac\$' '$S/actions' | head -1 | cut -d: -f1)
  c=\$(grep -n 'systemctl reboot' '$S/actions' | head -1 | cut -d: -f1)
  [[ -n \$a && -n \$b && -n \$c ]] && (( a < b && b < c ))"

# --- 3. the boot-loop guard ------------------------------------------------
echo 11 > "$S/fails"; : > "$S/actions"
run WD_MIN_UPTIME_REBOOT=999999999
ok "reboot is skipped when the box only just booted" \
  bash -c "grep -q 'action=reboot_skipped' '$S/log' && ! grep -q 'systemctl reboot' '$S/actions'"

# --- 4. the not-root guard (the layer that was missing on 2026-08-10) -----
if (( EUID != 0 )); then
  echo 11 > "$S/fails"; : > "$S/actions"
  env WD_LOG="$S/log" WD_STATE="$S/fails" bash "$S/wd.sh" >/dev/null 2>&1
  ok "unprivileged run observes only: no action at 12 fails" \
    bash -c "! [[ -s '$S/actions' ]]"
  ok "unprivileged run says so in the log" \
    grep -q "not root: observe only" "$S/log"
else
  echo "ok  - (skipped not-root guard assertions: running as root)"
fi

echo "wifi-watchdog: $pass passed, $failed failed"
exit $(( failed > 0 ))
