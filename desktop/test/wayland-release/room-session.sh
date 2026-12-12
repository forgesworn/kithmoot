#!/bin/bash
set -euo pipefail
export XDG_RUNTIME_DIR=/run/user/1000 XDG_CURRENT_DESKTOP=GNOME XDG_SESSION_DESKTOP=gnome XDG_SESSION_TYPE=wayland
export WAYLAND_DISPLAY=wayland-0 GDK_BACKEND=wayland LIBGL_ALWAYS_SOFTWARE=1
logs() {
  for file in /tmp/gnome.log /tmp/pw.log /tmp/wp.log; do
    if [[ -s "$file" ]]; then
      printf '\n%s\n' "$file"
      tail -n 55 "$file"
    fi
  done
}
trap logs EXIT
dbus-update-activation-environment XDG_RUNTIME_DIR XDG_CURRENT_DESKTOP XDG_SESSION_TYPE WAYLAND_DISPLAY GDK_BACKEND LIBGL_ALWAYS_SOFTWARE
mkdir -p "$HOME/.config/xdg-desktop-portal"
printf '[preferred]\ndefault=gnome;gtk\norg.freedesktop.impl.portal.ScreenCast=gnome\n' > "$HOME/.config/xdg-desktop-portal/portals.conf"
gsettings set org.gnome.desktop.interface toolkit-accessibility true
pipewire >/tmp/pw.log 2>&1 &
for attempt in {1..50}; do
  [[ -S "$XDG_RUNTIME_DIR/pipewire-0" ]] && break
  sleep 0.2
done
test -S "$XDG_RUNTIME_DIR/pipewire-0"
wireplumber >/tmp/wp.log 2>&1 &
export DISPLAY=:27 MUTTER_DEBUG_DUMMY_MODE_SPECS=1024x768
Xvfb "$DISPLAY" -screen 0 1240x900x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
for attempt in {1..50}; do
  xdotool getdisplaygeometry >/dev/null 2>&1 && break
  sleep 0.2
done
env -u GDK_BACKEND gnome-shell --wayland --nested --no-x11 --wayland-display=wayland-0 >/tmp/gnome.log 2>&1 &
shell_pid=$!
for attempt in {1..75}; do
  kill -0 "$shell_pid"
  names="$(gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus --method org.freedesktop.DBus.ListNames)"
  if [[ -S "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY" && "$names" == *org.gnome.Mutter.ScreenCast* && "$names" == *org.gnome.Mutter.DisplayConfig* ]]; then
    printf '%s\n' "$names"
    break
  fi
  sleep 0.4
done
gdbus call --timeout 15 --session --dest org.gnome.Mutter.ScreenCast --object-path /org/gnome/Mutter/ScreenCast --method org.freedesktop.DBus.Properties.GetAll org.gnome.Mutter.ScreenCast
gdbus call --timeout 15 --session --dest org.freedesktop.portal.Desktop --object-path /org/freedesktop/portal/desktop --method org.freedesktop.DBus.Properties.GetAll org.freedesktop.portal.ScreenCast
dbus-monitor --session "interface='org.freedesktop.portal.ScreenCast'" "interface='org.freedesktop.portal.Request',member='Response'" "interface='org.freedesktop.portal.Session'" > /tmp/screen-portal-dbus.log &
monitor=$!
python3 /tmp/widgets.py > /tmp/widgets.log 2>&1 &
widgets=$!

binary=/tmp/kithmoot-release/opt/KithMoot/kithmoot
# Docker does not supply the privileged sandbox facilities. The capture
# request and portal themselves still go through the real application.
RELAY_PORT=7778 ELECTRON_RUN_AS_NODE=1 "$binary" /tmp/room-relay.cjs >/tmp/room-relay.log 2>&1 &
relay=$!
export KITHMOOT_MIXED_TURN_IP="$(hostname -I | cut -d ' ' -f1)"
export KITHMOOT_MIXED_TURN_SECRET="isolated-kithmoot-turn-test-lab"
chmod 0755 /tmp/turn-fixture
/tmp/turn-fixture >/tmp/room-turn.log 2>&1 &
turn=$!
KITHMOOT_DESKTOP_RELAY=off "$binary" --ozone-platform=wayland --no-sandbox  --ignore-certificate-errors --disable-features=LocalNetworkAccessChecks --no-proxy-server "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE $KITHMOOT_MIXED_TURN_IP" --use-fake-device-for-media-stream --allow-loopback-in-peer-connection --autoplay-policy=no-user-gesture-required --disable-audio-output  --user-data-dir=/tmp/product-lab-profile --remote-debugging-port=9122 >/tmp/electron-capture.log 2>&1 &
desktop=$!
KITHMOOT_DESKTOP_RELAY=off "$binary" --ozone-platform=wayland --no-sandbox --ignore-certificate-errors --disable-features=LocalNetworkAccessChecks --no-proxy-server "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE $KITHMOOT_MIXED_TURN_IP" --use-fake-device-for-media-stream --allow-loopback-in-peer-connection --autoplay-policy=no-user-gesture-required --disable-audio-output  --user-data-dir=/tmp/watcher-lab-profile --remote-debugging-port=9123 >/tmp/electron-watcher.log 2>&1 &
watcher=$!
ELECTRON_RUN_AS_NODE=1 timeout 235 "$binary" /tmp/room-probe.cjs >/tmp/native-window.log 2>&1 &
runner=$!
finish() {
  kill "$monitor" "$widgets" "$runner" "$desktop" "$watcher" "$relay" "$turn" 2>/dev/null || true
  cat /tmp/widgets.log /tmp/native-window.log /tmp/electron-capture.log /tmp/electron-watcher.log /tmp/room-relay.log /tmp/room-turn.log /tmp/screen-portal-dbus.log
  logs
}
trap finish EXIT
picker_result=0
python3 /tmp/room-input.py || picker_result=$?
wait "$runner"
test "$picker_result" = 0
