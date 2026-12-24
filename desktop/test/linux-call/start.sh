#!/bin/bash
# start.sh <tcp ports> <udp ports>, each a list with commas. Those ports of the
# computer outside answer here at 127.0.0.1. Nothing else can be reached.
# NETEM holds tc's own words for what a bad network does to all that is sent,
# such as "delay 80ms loss 2%". LOSS_IN is the part of what comes that is lost.
set -e
host=$(getent ahostsv4 host.docker.internal | head -1 | cut -d' ' -f1)
for kind in tcp udp; do
  for port in ${1//,/ }; do
    iptables -t nat -A OUTPUT -d 127.0.0.1 -p $kind --dport "$port" -j DNAT --to-destination "$host:$port"
    iptables -A OUTPUT -d "$host" -p $kind --dport "$port" -j ACCEPT
  done
  shift
done
iptables -t nat -A POSTROUTING -d "$host" -j MASQUERADE
iptables -A OUTPUT -o lo -j ACCEPT
# Answers on the one published port, by which the trial drives the app.
iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
iptables -A OUTPUT -j REJECT
iptables -t nat -A PREROUTING -p tcp --dport 9444 -j DNAT --to-destination 127.0.0.1:9333
[ -z "$NETEM" ] || tc qdisc add dev eth0 root netem $NETEM
[ -z "$LOSS_IN" ] || iptables -A INPUT -p udp -m statistic --mode random --probability "$LOSS_IN" -j DROP
if curl -s -m 3 -o /dev/null https://1.1.1.1; then echo 'The outside can be reached'; exit 1; fi
# As an installed copy: owned by root, with Chromium's own sandbox usable.
cp -a /package /opt/kithmoot && chown -R root:root /opt/kithmoot && chmod -R a+rX /opt/kithmoot && chmod 4755 /opt/kithmoot/chrome-sandbox
mkdir -p /profile && chown node /profile
echo 'sealed'
exec setpriv --reuid=node --regid=node --init-groups env HOME=/profile /run.sh
