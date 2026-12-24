# KithMoot Node Linux installer

The signed Linux release candidates are for Debian 13 or Ubuntu 24.04 with
systemd and glibc 2.39 or later, on a rented server or hosted Archy. Whoever
deploys the node runs it.
Do not run it at home. The node keeps encrypted room traffic and device access
records, and holds no room or keeper signing keys. Disable provider snapshots
and backups where the deployment permits it; deletion cannot erase those copies.

Download the signed release candidate, manifest, signature and verifier from
[KithMoot releases](https://github.com/forgesworn/kithmoot/releases). Follow
the verifier command in that release's notes before extracting an archive.
The bundles include Node.js, Spry and Shelter. Shelter is `wok-roomd`, the
room relay in the public Wok repository. The release includes dependency
provenance and redistribution notices.

## Build and verify a release candidate

Use Node 24. Supply a protected local input directory containing Linux `node`,
`spry-node`, `wok-roomd`, `provenance.json` and the notices `Node-LICENSE.txt`,
`Spry-LICENSE.txt`, `Spry-NOTICE.txt`, `Spry-THIRD_PARTY_LICENSES.txt`,
`Shelter-LICENSE.txt` and `Shelter-THIRD_PARTY_LICENSES.txt`. The builder
copies them to `licenses/` and fails if any is missing or empty.
`Shelter-*` files come from Wok. The provenance array has exactly three entries with `name` (`node`,
`spry`, `shelter`), exact `revision`, `visibility` (`public` or `private`) and
a provenance description; the `shelter` entry records the Wok revision
`wok-roomd` was built from. Use the merged node-profile version of Spry and
Wok 0.7.0 or later, which has `wok-roomd`; arbitrary older builds lack
required access and purge controls. Wok 0.8.4 and later ship
`THIRD_PARTY_LICENSES.txt`, the source of `Shelter-THIRD_PARTY_LICENSES.txt`;
for an earlier Wok, assemble that file from its dependencies' licences.
A `provenance/` subdirectory holds each program's publication record, which
the builder copies into the bundle and requires: `node-SHASUMS256.txt.asc`
(Node.js's signed checksums), `spry-release-manifest.json`, and Wok's
`wok-roomd-release.json` with `wok-roomd-release-attestation.json`. A bundle
whose three dependencies are all `public` is labelled `public-release`;
otherwise it is a `private-candidate`.

```
node deploy/node/build-release.mjs --inputs INPUTS --output NEW_OUTPUT --platform linux-arm64 \
  --archive kithmoot-node-VERSION-linux-arm64.tar.gz
```

`linux-x64` is also a packaging target; only ARM64 has the recorded Linux
execution proof. The builder reads current source, creates no network request
and never uploads binaries. It records the exact files, modes and SHA-256
hashes in `release.json`. With `--archive` it also packs the bundle as a
`.tar.gz` whose entries are owned by 0:0 with normalised modes and one
timestamp: `SOURCE_DATE_EPOCH` when set, otherwise the source commit's time.
The same source, inputs and timestamp give the same `release.json` and the
same tar; the compressed bytes can differ between zlib builds, so compare a
rebuild with a published archive after decompressing it. Installation verifies the source bundle and its
copied staging directory. This detects damaged or substituted files; an
integrity manifest is not a publisher signature. Verify external archive
provenance before running any downloaded executable with root authority.

## Install

Both `node.example` and `turn.node.example` must resolve to this server's
assigned, publicly routable IPv4 address. This first profile requires that
address on an interface. It refuses private, reserved and carrier NAT ranges.
Selecting `rented` or `archy` is an operator assertion, not ISP detection.

From a verified release bundle, run its `kithmoot-node` executable with sudo:

```
sudo ./kithmoot-node install --name node.example
```

The terminal wizard asks for hosting, interface address, aggregate bytes per
second, storage ceiling, free-space reserve, maximum rooms, allowed KithMoot
sites, firewall management and an existing certificate and protected key.
The certificate must cover both names. A non-interactive installation supplies
those values with `--hosting`, `--relay-ip`, `--bandwidth`, `--storage-bytes`,
`--min-free-bytes`, `--max-rooms`, `--origins`, `--certificate` and
`--certificate-key`, or a version-1 configuration file with `--configuration`.
All resource limits require explicit choices. `--public-ip` is optional.

The default firewall plan is TCP 443, TCP/UDP 3478, TCP 5349 and UDP
49160:49191. A configuration file can explicitly set `relayPortFirst` and
`relayPortCount` (1–512); the firewall plan and backend allocation limits use
that same range. The group profile needs a compatible Spry build; see
[local group qualification](node-call-endurance.md).
`--firewall ufw` adds tagged rules to an already active UFW firewall, preserving
identical existing rules. It never enables UFW or changes SSH rules.
`--firewall external` leaves host and provider firewall changes to the
operator. Provider firewall rules always need operator configuration.

Instead of existing certificate files, `--acme --accept-acme-terms` installs
Certbot and requests a certificate for both names. HTTP validation requires
inbound TCP 80 and that port to be free. ACME terms must be accepted explicitly.
The installer uses a certificate name scoped to this node, creates a deploy
hook that copies only that lineage into the protected TLS directory and
reloads the front and supervisor, and enables the Certbot renewal timer.
Existing ACME lineages are not overwritten. To supply renewed external
certificates, run `certificates --certificate FILE --certificate-key FILE`.
Invalid or mismatched pairs are refused before replacement.

The two systemd services use separate unprivileged users. Only the TLS front
has permission to bind a privileged port. Its sole public listener is 443:
HTTPS/WSS uses the node name and TURN TLS uses `turn.<node-name>`. Spry also
listens on 3478 UDP/TCP and 5349 TLS. Internal HTTP and Unix control endpoints
are not exposed. Services have no request, address, room or pairing logs.
The room relay reports at most once a minute how many connections it turned
away or closed as silent, with no address, key or room; the supervisor passes
on only that line, and the shipped units discard it.

Installation retains ownership and grants under `/var/lib/kithmoot-node`,
root-owned setup under `/etc/kithmoot-node`, and verified immutable releases
under `/opt/kithmoot-node/releases`. The front can read the certificate key but
cannot read supervisor state or its service identity and TURN secret.

## Pair and check

```
sudo /opt/kithmoot-node/current/kithmoot-node doctor
sudo /opt/kithmoot-node/current/kithmoot-node pair
```

Pairing requires a local terminal and prints a one-use link and QR code valid
for six minutes. Open it on the owner's device and approve there. Do not paste
the code into logs, evidence or support messages. Guests use the room's ask
link; they do not enter server names, logins or ports.

Doctor checks local readiness, service identity, both names' DNS, storage,
the relay's authentication challenge and refusal of standalone STUN on
all four transports. Use a paired Spry build with this refusal. A green
result does not prove outside reachability, TURN allocation or media. The
JSON output lists those remaining checks. The recorded private proof adds
actual authenticated allocation on all four transports, including the real
TLS 443 front, and the complete SDK admission/chat/close journey.

## Update, recovery and removal

### Before updating to rc.7

[KithMoot Node 0.1.0-rc.7](https://github.com/forgesworn/kithmoot/releases/tag/node-v0.1.0-rc.7)
bundles Shelter (`wok-roomd`) from [Wok 0.10.0](https://github.com/forgesworn/wok/releases/tag/v0.10.0).
Opening an existing room database migrates it to **schema 6**. The relay in
rc.6 and earlier releases cannot reopen it. This also applies to installations
that used `bothyd`. The node ledger has its own version. As in rc.5, the first
applied hosting message advances that ledger to schema 4.

1. Verify the new bundle and retain the previous verified release. Plan for a
   call interruption. Stop both services before copying any state.
   ```sh
   sudo systemctl stop kithmoot-node-front.service kithmoot-node.service
   ```
2. Take a protected, encrypted copy of `/var/lib/kithmoot-node` and
   `/etc/kithmoot-node` together. Include SQLite sidecars, the installation
   journal and all identity material. Preserve ownership and permissions.
   Keep the matching release, active link and service units for recovery.
3. Restore the copy to an isolated location. Compare the files, owners and
   modes and check SQLite integrity there before continuing. Keep the copy
   offline. It contains secrets and may retain data later deleted from the
   node. Never bring two copies of the same identity online.
4. From the verified new bundle, run `sudo ./kithmoot-node update`. The
   installer records the update before switching releases. It checks local
   readiness and runs doctor. Confirm the service identity and check room
   access and outside reachability before resuming use.

### Interrupted installation or update

Run `sudo ./kithmoot-node resume` from a verified bundle. Initial setup fills
only missing secret files and preserves existing valid identity material.
The installer refuses changed configuration, unsafe files and invalid partial
writes. Modified service units require operator review. Operator mutations
hold an OS lock released on process exit. No automatic update ping is sent.

If an update fails, the installer attempts to reactivate the previous release.
Resuming an interrupted update also attempts this rollback. **Switching the
executable back does not restore the databases.** Recovery remains pending if
the previous release cannot start or pass doctor against the current state.

If a room store has migrated, stop both services and preserve the new state
separately. Restore the verified pre-upgrade state and configuration together
with their original release, active link and units. Reload systemd, start both
services and run doctor again. Reconcile subsequent writes, revocations and
room closures before allowing clients back in. Never lower SQLite's
`user_version` or remove indexes to force an older build to open a store.
Dispose of temporary copies securely once the recovery window closes.

### Removal

Close each hosted room from its keeper's app and wait for signed completion.
Then run:

```
sudo /opt/kithmoot-node/current/kithmoot-node uninstall --delete-everything
```

Removal refuses active rooms, grants or pending close operations. The server
cannot sign a keeper closure or command a device wipe by itself. Removal stops
both services, deletes their state and installed releases, removes their own
users, units, tagged firewall rules and certificate copies, and removes an
installer-managed ACME lineage and deploy hook. It preserves supplied source
certificates, unrelated ACME accounts and certificates, and existing firewall
rules. Do not delete server files as a substitute for closing rooms.

The final empty-node check records a durable deletion intent before teardown.
It serialises against enrolment and refuses new rooms, grants and owner claims,
including after restart. An interrupted removal can be retried. To abandon
removal and use the retained node again, start its service and explicitly run:

```
sudo runuser -u kithmoot-node -- /opt/kithmoot-node/current/kithmoot-node cancel-delete --state /var/lib/kithmoot-node
```

Archy's host controller uses the same local `prepare-delete --state DIRECTORY`
command before destructive removal. These operations use the private local
socket; they are not public HTTP endpoints.

## Evidence and remaining acceptance

[The installer receipt](evidence/kithmoot-node-installer-20261102.json) records
the exact private Linux bundle and checks. The opt-in tests
`test/kithmoot-node-installed.mjs` and
`test/kithmoot-node-install-lifecycle.mjs` run only in the disposable offline
systemd fixture identified by `E2E_NODE_INSTALLED_FIXTURE`. They intentionally
pair, update, close and remove that fixture; never run them against a live node.

Public certificate issuance and renewal, outside firewall reachability,
independent NATs, forced TLS 443 media across clients, capacity and
physical GrapheneOS acceptance remain separate gates. Web and Android UI
candidates are held for the maintainer's reviewed-revision approval. Archy
packaging has its own install, app-gate, port coexistence and UI acceptance.
