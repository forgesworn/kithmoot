#!/bin/bash
set -euo pipefail
useradd -m lab
shopt -s nullglob
for device in /dev/dri/card*; do
  chgrp lab "$device"
  chmod g+rw "$device"
done
install -d -m 0700 -o lab -g lab /run/user/1000
mkdir -p /run/dbus /tmp/kithmoot-release
dbus-daemon --system --fork
if [[ -d /run/systemd/seats ]]; then mv /run/systemd/seats /tmp/headless-lab-seats; fi
arch="$(dpkg --print-architecture)"
archive="/stage/kithmoot_0.1.264_${arch}.deb"
sha256sum -c /stage/release.sha256
test "$(dpkg-deb -f "$archive" Version)" = 0.1.264
test "$(dpkg-deb -f "$archive" Architecture)" = "$arch"
dpkg-deb -x "$archive" /tmp/kithmoot-release
root=/tmp/kithmoot-release/opt/KithMoot
cat "$root/resources/kithmoot-version"
chown lab:lab "$root"
runuser -u lab -- test -x "$root/kithmoot"
runuser -u lab -- test -x "$root/resources/wayland-window-helper/wayland-window"
sha256sum "$root/kithmoot" "$root/resources/app.asar" "$root/resources/wayland-window-helper/wayland-window"
cp /stage/{widgets.py,room-session.sh,room-clients.sh,room-probe.cjs,room-input.py,room-relay.cjs,turn-fixture} /tmp/
install -o lab -g lab -m 0600 /stage/probe-key.pem /tmp/probe-key.pem
install -m 0644 /stage/probe-cert.pem /tmp/probe-cert.pem
chown lab:lab /tmp/turn-fixture
chmod 755 /tmp/room-session.sh
runuser -u lab -- dbus-run-session -- /tmp/room-session.sh
