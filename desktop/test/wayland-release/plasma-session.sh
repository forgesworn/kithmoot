#!/bin/bash
set -euo pipefail
export LANG=C.UTF-8 XDG_MENU_PREFIX=plasma- KDE_FULL_SESSION=true
export XDG_RUNTIME_DIR=/run/user/1000 XDG_CURRENT_DESKTOP=KDE XDG_SESSION_TYPE=wayland
export WAYLAND_DISPLAY=wayland-0 GDK_BACKEND=wayland QT_QPA_PLATFORM=wayland
export QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1 LIBGL_ALWAYS_SOFTWARE=1 KWIN_COMPOSE=O2

logs() {
  for file in /tmp/kwin.log /tmp/pw.log /tmp/wp.log; do
    if [[ -s "$file" ]]; then
      printf '\n%s\n' "$file"
      tail -n 55 "$file"
    fi
  done
}
trap logs EXIT
dbus-update-activation-environment XDG_RUNTIME_DIR XDG_CURRENT_DESKTOP XDG_SESSION_TYPE \
  WAYLAND_DISPLAY GDK_BACKEND QT_QPA_PLATFORM QT_LINUX_ACCESSIBILITY_ALWAYS_ON \
  LIBGL_ALWAYS_SOFTWARE KDE_FULL_SESSION XDG_MENU_PREFIX LANG
mkdir -p "$HOME/.config/xdg-desktop-portal"
printf '[preferred]\ndefault=kde\norg.freedesktop.impl.portal.ScreenCast=kde\n' \
  > "$HOME/.config/xdg-desktop-portal/portals.conf"
gdbus call --session --dest org.a11y.Bus --object-path /org/a11y/bus --method org.a11y.Bus.GetAddress
QT_QPA_PLATFORM=offscreen kbuildsycoca6 --noincremental
pipewire >/tmp/pw.log 2>&1 &
for attempt in {1..50}; do
  [[ -S "$XDG_RUNTIME_DIR/pipewire-0" ]] && break
  sleep 0.2
done
test -S "$XDG_RUNTIME_DIR/pipewire-0"
wireplumber >/tmp/wp.log 2>&1 &
# The test copy runs without the file capabilities on Debian's system binary.
env -u GDK_BACKEND -u QT_QPA_PLATFORM /usr/local/bin/kwin_wayland --virtual \
  --width 1024 --height 768 --socket "$WAYLAND_DISPLAY" --no-lockscreen >/tmp/kwin.log 2>&1 &
kwin=$!
for attempt in {1..75}; do
  kill -0 "$kwin"
  names="$(gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus --method org.freedesktop.DBus.ListNames)"
  if [[ -S "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY" && "$names" == *org.kde.KWin* ]]; then
    break
  fi
  sleep 0.4
done
support="$(gdbus call --timeout 15 --session --dest org.kde.KWin --object-path /KWin --method org.kde.KWin.supportInformation)"
printf '%s\n' "$support" | tr '\\' '\n' | sed -n '/Compositing Type:/p; /OpenGL renderer string:/p'
[[ "$support" == *"Compositing Type: OpenGL"* ]]
gdbus call --timeout 15 --session --dest org.freedesktop.portal.Desktop \
  --object-path /org/freedesktop/portal/desktop --method org.freedesktop.DBus.Properties.GetAll \
  org.freedesktop.portal.ScreenCast

source /tmp/room-clients.sh
