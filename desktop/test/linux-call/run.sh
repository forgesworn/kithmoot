#!/bin/bash
# The app with the arguments in /args, one to a line.
cd /tmp
mapfile -t args < /args
exec dbus-run-session -- xvfb-run -a -s '-screen 0 1600x900x24' /opt/kithmoot/kithmoot "${args[@]}"
