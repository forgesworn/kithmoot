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
