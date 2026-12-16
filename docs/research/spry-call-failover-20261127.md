# Automatic Spry standby in relay-only browser calls

27 November 2026

Two browser clients recovered the same room call after a Spry process
stopped and after a local proxy silently discarded its traffic. Each
client reviewed and saved one login per relay through Settings. Both
faults passed in three runs each. The standby received no connection
before the fault.

| Fault | Audio recovery observed | Video recovery observed |
| --- | --- | --- |
| Primary stopped | 611–631 ms in both directions | 611–631 ms in both directions |
| Silent loss | 8,802–8,809 ms in the unmuted direction | 8,802–9,429 ms in both directions |

The time starts just before the fixture cuts the route. The receiver
must select a new relay/relay candidate pair using TLS and show growing
inbound counters. During silent loss one participant kept their mic
muted. After the switch their audio sender stayed disabled and the
receiver's audio energy stayed flat in the test window. Audio resumed
368–396 ms after the participant deliberately unmuted.

Chat flowed during the outage and after recovery. Participants kept
their room links, page instances and saved settings. The receiver
displayed fresh protected share frames with the private marker covered
after switching. Each peer configuration used exactly one of that
device's approved logins and retained the relay-only policy. The browser
fixture denied external HTTP and WebSocket traffic and observed no
attempt.

## Reproduce

The test used Playwright 1.62.1 Chromium on macOS arm64. Two Spry
processes shared the same loopback host and used separate certificates
and authentication secrets. The test Chromium ignores fixture
certificate errors. The Spry source was
[`0ef20ce`](https://github.com/forgesworn/spry-turn/tree/0ef20ce652be08572b71d717c58c85baed6fa528).
The SHA-256 of its local TLS-enabled binary was
`d14548beb4c4a987b6693fc3595d95bca3607072609817f5e96c871cb24e51cc`.

Build Spry with `cargo build --locked --release --features tls --bin spry-turn`.
Run the test from KithMoot after installing the locked npm dependencies
and Playwright Chromium.

```sh
E2E_SPRY_RELAY_BINARY=/absolute/path/to/spry-turn npm run test:spry-failover -- --repeat-each 3
```

The browser test covers established calls using a device's saved relay
settings. Public certificate validation, separate networks, fresh guest
bootstrap and physical handset handover have their own acceptance steps.
[Independent call requirements](call-independence-requirements.md)

## Sustained speech after a switch, 16 December 2026

The first two attempts of [main CI](https://github.com/forgesworn/kithmoot/actions/runs/49839683929)
lost one direction of speech after unmuting or stopping the primary.
Chromium reported an enabled, negotiated microphone with increasing
sample duration and energy. Its active outbound stream sent zero
packets. The other browser's received packet count stopped at 258
or 266. A few packets during the switch could pass the old check.

The web and desktop clients now use two consecutive call measurements
to recognise this condition and replace the affected pair once on
the approved standby. A connection created on standby does not arm
another recovery. The check never turns on the microphone.

The command above now repeats four cases. Half the cases delay sending
the first two offers by 240 ms per browser to exercise simultaneous
offers. After recovery both browsers must receive increasing audio
energy and decoded frames for ten consecutive one-second intervals
on the same streams and allocations. The test checks the masked area
of the share again and sends a chat message in the same room.

On the M4, 12 of 12 runs passed with two local Chromium clients and
synthetic microphones. The Spry revision above produced binary SHA-256
`2e3780d2856623d1cf99e0708f71a20592f7619525a4ab77a3d62714b410359d`.

| Primary fault | Runs | First received speech on standby | After manual unmute |
| --- | ---: | ---: | ---: |
| Stopped | 6 | 626–945 ms, both directions | Already speaking |
| Silently discarded packets | 6 | 6,405–8,506 ms, unmuted direction | 203–2,183 ms |

Two stop runs used a second connection on each device. The sustained
check took 10.049–13.065 seconds, including any resets. The first
speech figures measure initial recovery and can precede a further gap.
These local timings do not predict a handset's recovery on mobile data.

For a separate comparison, run the same test with
`--grep='stop.*delayed' --repeat-each=6 --max-failures=1`. With the
app and library from `1da4aed5`, the fifth trial reached initial
playback but timed out on the sustained check after 35 seconds.
The sixth trial was skipped. With the recovery change all six trials
passed, including one that replaced the connection on both devices.
