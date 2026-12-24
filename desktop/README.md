## Tor-only rooms

Start Tor with a local SOCKS listener, then choose **File → Tor-only room…**
in KithMoot Desktop. Start a text room with v3 onion relays, or paste an
invitation from another Tor-only room. The default local SOCKS port is 9050.
Change the port if your Tor service uses a different one.

KithMoot restarts with a temporary identity and keeps its local chat history
in memory. Use **KithMoot → Return to KithMoot** to switch back to your regular
profile.

## Desktop 0.1.168

People shows unread encrypted Nostr messages and requests from new senders.
The inbox starts with your published inbox relays in Nostr mode. Reply on
Nostr or send an invitation to chat privately on your paired KithMoot node.

## Desktop 0.1.167

Every caller has a named microphone waveform, including You, with a level bar when reduced motion is on. A recovering camera keeps its last picture visible while the replacement is getting ready. Calls can recover from a lost initial connection answer, and the meters use decoded audio when the browser’s track mute status is stale.

## Desktop 0.1.166: call connection details

More → Connection details shows observed direct or TURN media paths, relay hostnames where exposed, and the room node separately. The video watchdog accepts presented-frame progress when the playback clock stalls, avoiding an unnecessary reset. Automated checks cover this regression; the reported Android-to-desktop flashes still need live-call acceptance.

# KithMoot desktop preview

Version 0.1.165 keeps a decoded camera visible through missing progress readings while the caller still advertises it. Call labels can fall back to locally held contact or private-chat names without enabling public profile lookups. Live-call acceptance on the intended devices remains separate from the automated checks.

Version 0.1.164 replaces the filled loudness history with a live PCM peak waveform. A white baseline and cyan sound trace keep detail visible on the dark plot. Written states, muted-playback metering and reduced-motion bars remain available.

Version 0.1.162 keeps call pictures full-sized while spare receivers await their first frame and stops recovery from repeatedly reviving stalled pictures without fresh media. Quiet audio traces are white; sound uses the theme accent. See [call video stability](../docs/call-video-stability.md).

## Version 0.1.161

Version 0.1.161 gives each person their own name for a one-to-one chat. By default, you see the other person's profile name. Choose a private label in Room info → Name and picture; it syncs only with your own account. Use their name restores the default. Group names remain shared. See [direct-chat names](../docs/direct-chat-names.md).

The release uses the existing signing and update paths. Package checks and publication receipts remain separate from the owner's installed-app and physical-device acceptance.

## Version 0.1.160

Adds Metadata connection visibility, local file metadata cleaning, readable update notes and reliable Spry pairing prompts during a running call.

## Version 0.1.159

Calls show measured microphone and incoming audio activity, with text states
and a reduced-motion level bar. Incoming activity remains visible when
playback is muted. See [visual audio activity](../docs/audio-activity.md).

Version 0.1.158 explains that a node has no more room for calls and that space frees up when someone leaves a call, including when one large call fills the node.

The desktop client shares the web call/video, mobile layout, long-text and notification controls.

## 15 October 2026: relay read evidence

Desktop 0.1.84 bundles relay read evidence and write refusal reasons. The Mac
archive is Developer ID signed, notarised and stapled; Gatekeeper accepted it,
and the packaged app passed the sandbox/profile smoke. All 99 desktop unit
tests passed. Linux tarballs and Debian packages, and the unsigned Windows
portable archive, were built from the same source; all four bundles carry the
same 350 web files. Installed-app update from 0.1.83 is not yet observed.

## 15 October 2026: board agents

Desktop 0.1.83 bundles the direct card-assignment flow. The Mac archive is
Developer ID signed, notarised and stapled; Gatekeeper accepted it. The actual
packaged app passed the sandbox/profile smoke and durable Boards/pop-out checks.
All 99 desktop and 4,237 client unit tests passed. The combined source passed
typechecking, a clean production dependency audit, and the two-agent shared-board
journey without another user installation. Linux tarballs and Debian packages, and the
unsigned Windows portable archive, were built from the same source. These are
package and automated checks; the owner's installed-app update and real Oathrun
provider completion remain separate acceptance gates.

## Build and run

The [built-in call relay](../docs/design/2026-10-28-built-in-relay.md) runs
the bundled `spry-node` in supervised mode (`relay-host.mjs`,
`relay-supervisor.mjs`, `relay-identity.mjs`). It is reached from Settings,
Calls, Call relay on this computer (and File, Call relay on this
computer…). It is released to everyone and is Off on every launch until the
person turns it on; start the app with `KITHMOOT_DESKTOP_RELAY=off` to hide it. The page asks before Turn on and talks to the main
process through `relay-ipc.mjs`.

To see any state of that page without a router, run an unpackaged build with
`KITHMOOT_DESKTOP_RELAY_PREVIEW=<state id>` (`S1`, `S4`, `S5`, `S7:double-nat`
and so on; `relay-preview.mjs` lists them) and, for a check result,
`KITHMOOT_DESKTOP_RELAY_PREVIEW_CHECK=reachable|same-network|inbound|allocate|declined|credentials|noanswer`.
Start and Stop are logged and ignored, and a packaged build never reads either.

An unpackaged run uses a helper staged by `scripts/spry-helper.mjs`, or the
absolute path in `KITHMOOT_DESKTOP_SPRY_NODE`. It replaces the
[earlier hosting preview](../docs/2026-10-26-desktop-spry-hosting.md).

The separate [mapping diagnostic](../docs/2026-10-26-proton-mapping-diagnostic.md)
validates an owner plan without network traffic by default. Its explicit live
mode observes a small NAT-PMP mapping set and one renewal cycle; it does not
start hosting or establish Proton reachability.

Use Node 24 from the repository root. Root dependencies must already be installed.

Every main window keeps local network addresses out of calls
([details](../docs/2026-10-26-desktop-proton-routing.md)): WebRTC follows the
default network route and offers no host candidate. It does not detect Proton
or provide a VPN kill switch, and Hide IP still requires a working TURN media
relay.

```sh
npm ci --prefix desktop
npm run setup --prefix desktop
npm run build --prefix desktop
npm test --prefix desktop
npm run test:smoke --prefix desktop
npx playwright test --config desktop/playwright.config.ts
npm run package:mac --prefix desktop
npm run package:linux --prefix desktop
npm run package:windows --prefix desktop
```

Open `desktop/out/KithMoot-darwin-arm64/KithMoot.app`, or copy it to `~/Applications`.

The Windows build is a portable `KithMoot-<version>-windows-x64.zip`. Extract the whole archive and open `KithMoot.exe`. It is currently unsigned, has manual updates and may be reported as an unknown publisher or refused by local Windows security policy. Building the archive on macOS verifies the x64 PE executable and packaged ASAR; it is not clean-machine Windows acceptance.
The ZIP alongside it is the same app for another Apple Silicon Mac.

## Behaviour

Unread room counts and the Dock badge clear when the conversation is visible,
uncovered and at the bottom. Focusing the app or receiving a message behind
Room details or a closed call chat does not mark it read.

- The app serves its bundled web assets inside an isolated, persistent Electron session. No local HTTP listener is required. HTTPS is intercepted only for `/j/` on the KithMoot origin; network services such as TURN and encrypted file storage retain their normal endpoints. Browser and desktop profiles are separate.
- Sign in with the same Nostr account using an existing supported remote signer or account option. Browser signer extensions are not installed in Electron. Project/room sync follows the existing account policies; installing the app does not copy browser keys or local history.
- Microphone and camera start only through existing call controls and macOS consent. Screen sharing uses the native macOS 15+ picker when available and an explicit screen/window menu otherwise. Without macOS Screen Recording permission the app says so and offers to open System Settings rather than failing with "Invalid capture constraints". Public Mac releases use the same Apple Developer ID identity; local ad-hoc previews may lose that permission when the bundle is replaced. Closing during a call asks first. Leaving a call keeps the room chat available.
- Calls disable app suspension while joined. Closing the window ends its call; the macOS Dock app remains available to reopen.
- To hide the window and keep receiving calls from saved rooms, choose **File → Keep listening for calls**. Reopen it from the KithMoot tray icon, the app launcher or an incoming-call notification. The menu item is available while the app is idle. **Close window** and **Quit KithMoot** stop listening.
- Chat and its composer fill the available width when there is no media beside them.
- Share an area has four large corner resize handles and a draggable Move bar; focused controls support arrow keys. The pane stays above normal windows and across Mac fullscreen spaces. Its KithMoot control restores and raises the call window, then the sharing frame retakes the front when focus moves away. Drawing colours appear in a bottom legend once per author, fading with their last mark.
- On Linux, start an ordinary screen or window share, choose **Share app sound**, then pick a playing app. The call receives that one playback stream. **Stop sharing app sound** leaves the picture up. The Debian package recommends `pulseaudio-utils`. For the portable archive, install your distribution's package containing `pactl` and `parec`.
- Hide part of the screen adds a redaction box: a see-through, dashed frame on the real screen whose area is covered with a pattern in every outgoing screen and area share before anything is encoded, so what is under it never leaves the computer. Boxes can be moved by their bar, resized from any corner, nudged with arrow keys, turned off and on singly or all together, and added before or during a share. Whole-screen shares in the desktop app always go through that canvas, and anything the app cannot place for certain (an unknown source, a changed display) is sent wholly covered. Hide my share, shown while a share is on, covers the whole picture and silences the share's sound until Show my share is pressed, on the same track. Each press of the button adds another box. Boxes cannot follow a single app's window yet, so an app share is refused while one is on and the chooser says how many windows it left out; they are not offered on Wayland, where an app cannot place its own window. See docs/share-redaction.md.
- Wide windows show call video beside the conversation. Smaller windows stack bounded panels while keeping the composer and red Leave call control visible.
- Native Edit, zoom, fullscreen and window menus are available. External links require confirmation and open in the browser. Downloads use a save dialog.
- The renderer is sandboxed, has no Node APIs and receives a narrow IPC bridge for call state, unread counts, bounded notifications and notification room clicks. Main-frame sender checks, navigation restrictions, CSP, asset traversal guards and a permission allowlist protect that boundary. Clipboard reading, USB, serial and location permissions are denied.
- PWA service workers and update reloads are disabled. Desktop preview upgrades are manual replacements of the app bundle, retaining its profile.

## Distribution and acceptance boundaries

The published 0.1.12 Mac preview is **Developer ID signed and notarised**, with hardened runtime and a stapled Apple ticket. Mac 0.1.14 is the next release candidate. It remains a preview: physical capture/audio acceptance and the first automatic update from 0.1.12 still require a completed installed-app check. Earlier published previews were ad-hoc signed.

Linux x64 and ARM64 tarballs include a user-level Python installer and a matching applications-menu desktop entry. Windows x64 is a portable unsigned preview with manual updates. iOS remains future work. Linux preview archives are not repository-signed.

Automated media checks use disposable accounts, a local relay, a fake camera, a synthetic oscillator microphone and a separate browser. They never capture the user's camera, microphone or screen. Real M1/M4 permission prompts, device switching, Bluetooth audio, screen picker, screen audio, notifications, sleep/reconnect, remote signer login and account sync still need physical acceptance. Screen/system audio support must not be inferred from camera/microphone tests.

The test-only profile override is ignored in packaged apps; the standard `--user-data-dir=/absolute/path` argument can isolate a packaged smoke check without relaxing production security.

Sources: [Electron security](https://www.electronjs.org/docs/latest/tutorial/security), [session permissions and screen picker](https://www.electronjs.org/docs/latest/api/session), [supported releases](https://releases.electronjs.org/).

## 16 September 2026 evidence

- Root and app TypeScript checks passed; desktop build passed.
- Three desktop boundary tests passed (allowed navigation, bundled asset containment/service worker blocking, external schemes/denied permissions).
- Development and packaged-app smoke checks passed: bundled UI, secure context, no renderer Node APIs, narrow preload bridge, CSP, asset traversal rejection, no service worker, notification permission available, and profile persistence across an actual app restart.
- Desktop-to-browser call test passed in 18.9 seconds with a local relay: moving decoded camera images, incoming synthetic audio energy, messages both ways, cancelling a native close, leaving only the Mac call and continuing to chat. Composer and Leave call bounds passed at 1320×852, 1024×700 and 900×612.
- Home and call screenshots were inspected (`desktop/artifacts/`).
- `codesign --verify --deep --strict` passed for the local preview; this verifies the ad-hoc signature, not notarisation.
- ZIP SHA-256: `c06955db3bdbd707d525dd4e134e4293cf0583eb54af8e44507bf3699fdc5edc`.
- Installed app.asar SHA-256: `90a1a5bc2a7a855660c69ac5c5036a33ca9221fa0c1db4f918971227818e156f`. Installed main/preload/policy/web entry bytes matched the tested source.
- No Git commits, pushes, public release or PWA deployment were performed.
- Installed at `~/Applications/KithMoot.app` on both M1 and M4. M4 ZIP and installed ASAR hashes match the values above, and its ad-hoc signature verifies. Automated launch/media evidence is from the M1; M4 physical runtime acceptance remains open.

## Version 0.1.1: room switching

Room changes now keep the desktop frame in place with an Opening message, rather than flashing the invitation/home layout. Saved rooms open in place. Local media and old-room handlers stop synchronously, while the old relay transport stays alive only long enough to send its bounded farewell. Cleanup captures that old transport and cannot close the next room's connections.

Normal chat joins prepare default TURN credentials in the background. Explicit relay-only joins still wait and fail closed without usable TURN credentials. Each asynchronous result is checked against its room generation so an old room cannot replace the new room's ICE state. Admission and epoch checks are unchanged.

Validation: typechecks/build passed; 18 ICE/privacy unit tests passed; native/browser moving video, synthetic audio, chat, close/leave and window layout checks passed. The desktop switching test measured **83 ms** to an editable next room with the farewell acknowledgement withheld and the TURN fetch delayed 4.5 seconds. It also checked no entry-screen flash, the same document, and separate drafts across repeated switches. A second desktop test confirmed relay-only mode makes no peer connections while TURN is pending or after its failure. This is a local controlled measurement, not a promise about arbitrary relay/admission latency.

Packaged-app smoke and ad-hoc signature checks passed. ZIP SHA-256: `5b6b43f9a074a1ad43aa52f84f5b1db5444bc4aafcbbaee9f5620dbfb6b96afe`. ASAR SHA-256: `be94449b99cd423eadf6b4f5ae8b7d9da9642430081061b9e2855bf20dc30a9e`.

The checked installer is staged at `~/kithmoot-desktop-update-20260916/install.py`. It refuses to replace a running or unexpected app, preserves the previous 0.1.0 bundle and leaves the account profile untouched. Installation status is recorded separately below.

0.1.1 delivery: installed and signature/hash verified on both M1 and M4. The M1 installation completed after the user quit 0.1.0; its installed ASAR matches the tested candidate above. The previous app bundle was retained for rollback. No account data was read or changed during packaging/installation.


## 0.1.2: Linux and desktop notifications

Extract the matching `KithMoot-0.1.2-linux-x64.tar.gz` or `KithMoot-0.1.2-linux-arm64.tar.gz`, then run `python3 install.py` inside the extracted folder. No sudo is required. The installer checks the ELF CPU type, installs under `$XDG_DATA_HOME/kithmoot-desktop` (default `~/.local/share`), creates `dev.forgesworn.kithmoot.desktop`, refuses to replace a running installed executable and keeps the profile separate. Each tarball has a `.sha256` file. Current desktop Linux with GTK3/NSS/ALSA and permitted unprivileged user namespaces is required. The production launcher never disables the Chromium sandbox; distributions restricting user namespaces may require administrator configuration.

Native notification banners name the room and sender. Text previews remain opt-in; room keys and invitation links are never sent to the OS notification service. Clicking a banner uses its room ID to find the current account's local bookmark, then follows the existing room-switch confirmation rules. Banners are rate-limited per conversation to five seconds, with bounded retained notification objects.

The Zen bell is an original three-partial bowl tone with a soft attack, quiet level and decay to silence. Its switch and Preview sound control appear when desktop notifications are enabled. Automatic bells are limited to one per five seconds and suppressed while on a call, including listen-only calls. The bell is application audio; its switch controls it independently of the OS notification sound. Native banners are silent to avoid a doubled sound. OS focus/notification settings still control native banners.

Desktop badges count resolved, unretracted messages from other participants, using existing room read positions and active conversation read state. Counts do not depend on notification permission and do not disappear merely because another room has focus. Saved rooms for which the device holds a valid key remain watched while another room is open. Quiet rooms retain their existing open-room-only delivery restriction. The app must remain open or minimised; closing the last Linux window or quitting stops delivery. No push service or background daemon was added.

Linux badge integration uses Electron's LauncherEntry D-Bus API with the installed `.desktop` identity. KDE/Ubuntu-style launchers can display the number; plain GNOME setups may need a dock extension. The window title carries the same count as a fallback. See [Electron badge documentation](https://www.electronjs.org/docs/latest/api/app#appsetbadgecountcount-linux-macos) and [native notifications](https://www.electronjs.org/docs/latest/tutorial/notifications).

Share Area is available in the Linux desktop app on X11 and Wayland. On X11 it uses the same movable, resizable crop frame as macOS and Windows, as a shaped window: the hole is cut out of it, so clicks there go to whatever is beneath without KithMoot watching the cursor, and marks show in the hole only while Draw is on. `test/linux-x11/` drives the packaged app with the real pointer under Cinnamon's window manager. Wayland does not let an app position its own window or read screen coordinates, so there Share an area opens a preview window instead: the system's screen-share dialog chooses the monitor, the person drags a box on the preview, and only that box is sent, through the same crop and drawing path. The selection can be moved while sharing. `KITHMOOT_DESKTOP_AREA_MODE=preview` forces the preview in an unpackaged run so `test/area-preview.spec.ts` can drive it on a Mac; the portal itself is only exercised on a real Wayland desktop. Ordinary screen sharing on Wayland takes the portal's one answer without a second KithMoot menu. Linux shares video without system audio: Electron's display-media loopback output is not supported on Linux. An id-less capture source is accepted only on a single-display desktop; KithMoot refuses to guess on a multi-display setup because guessing could expose the wrong monitor.
Direct drawings over a selected native window or entire display are described in [shared-window drawing](../docs/shared-window-drawing.md). Native Wayland requires the opt-in [GNOME or Plasma companion](compositors/README.md); packages include its source and installer under `resources/drawing`.

On Wayland, **Share windows** opens the system picker separately for each window. The desktop package uses PipeWire and libportal for the selected picture. On GNOME, whose own pointer in a window share moves only when the window repaints or the pointer moves quickly, the helper asks the portal for the pointer's position and shape instead and draws it into the picture, so it follows slow movement over a still window and shows only while it is over the window; other desktops keep the pointer the desktop draws in. Settings › Calls › Pointer in shared windows can show it larger or leave it out, both on GNOME only; left out uses the portal's hidden mode, and any other desktop gets no window share rather than one with the pointer. The setting covers windows added with Share windows; anything shared another way, such as the screen or a window with redaction, goes through Chromium, which shows the pointer. Portable installs need those libraries, a running PipeWire service and a desktop screen-sharing portal that offers individual windows.


Validation:

- Root/app typechecks and 25 notification/scope/room-watch tests pass; five native boundary/security tests pass.
- All five desktop end-to-end checks pass (15.7 seconds in the final run). They exercise synthetic native/browser calls, fast room changes, relay-only failure, background saved-room messages, badge clearing on reading, private notification content and room-click routing. Playwright's routed WebSocket fixture throws on closing-state sends, unlike Chromium's native socket; only that exact fixture diagnostic is excluded from the notification test's page-error assertion.
- Test teardown now destroys only the disposable test windows before closing Electron, avoiding orphaned helper processes from abrupt `app.exit()` teardown.
- The actual Preview sound handler was rendered into OfflineAudioContext: peak 0.145, early RMS 0.064, late RMS 0.000149 and a silent tail. Nothing was played through the user's speakers. Listening acceptance remains pending.
- Linux ARM64 package installed and launched under Debian Bookworm/Xvfb with dunst in a disposable container. The actual native D-Bus notification carried the synthetic room/sender, and LauncherEntry published count 7 with the correct desktop identity. Installation while running was refused; an update after exit preserved a synthetic localStorage profile value. The Linux home screenshot was visually inspected.
- The root-owned container test alone uses `--no-sandbox`; this is not production sandbox acceptance. Linux x64's ELF architecture and package were checked, but x64 execution and physical GNOME/KDE/Wayland, microphone, camera, sound and dock appearance are not yet verified.
- The macOS packaged smoke verifies secure context, restricted bridge, traversal denial, service-worker exclusion and profile persistence; ad-hoc signature verification passes. Real macOS notification delivery, notification permission and Dock badge appearance still need user acceptance.

Final archives:

- Linux x64 SHA-256: `ab985cf0c79af93d1ddd735f1f1832b1dbbea2f1bd735fa20fbef539789b742d`.
- Linux ARM64 SHA-256: `e22b5d3f2e37ca2f4912f96766b11458cf18c56f46011b95740ceae1e95df8f0`.
- macOS arm64 ZIP SHA-256: `18e7e579e4191fd65fe901736029e0d43c5d7939e88a4308f6d343c8635f3a31`.
- macOS app ASAR SHA-256: `2deb459115f129fbbde6e8b0f8ba3151b2ff315f92a35f7d0f22208ef979cb59`.

0.1.2 delivery: installed and signature/hash verified on both M1 and M4. M1 installation completed after the user confirmed the app was closed; its bundle version is 0.1.2 and its ASAR matches the tested candidate above. The checked installer and ZIP are retained on both Macs at `~/kithmoot-desktop-notifications-20260916`. The installer preserves 0.1.1 and refuses running or unexpected apps. The macOS and both Linux 0.1.2 archives were subsequently published as desktop previews at https://kithmoot.forgesworn.dev/downloads/ on 16 September 2026. Marketing source and release evidence live in the `kithmoot-desktop-downloads` worktree, branch `docs/desktop-downloads`. Versioned binaries are served from `/apk/desktop/0.1.2/`. The marketing-only release preserves the deployed PWA and Android APK. No commits or pushes were performed.


## Mac signing and permission continuity

Normal `npm run package:mac` now requires a Developer ID Application identity
and a `notarytool` keychain profile. There is no silent ad-hoc fallback:
ad-hoc designated requirements change between builds and macOS cannot rely on
them to retain screen-recording consent across upgrades.

Set `KITHMOOT_MAC_SIGNING_IDENTITY` to the full `Developer ID Application: ...`
name, `KITHMOOT_MAC_NOTARY_PROFILE` to the existing notarytool credential profile,
and, if needed, `KITHMOOT_MAC_SIGNING_KEYCHAIN` to its keychain path. The packager
signs Electron's nested code with hardened runtime, submits the ZIP to Apple,
requires Accepted status, staples and validates the ticket, and checks Gatekeeper
before creating the public archive filename.

For a dedicated notarisation keychain, set `KITHMOOT_MAC_NOTARY_KEYCHAIN` to
its absolute path. It can be separate from the signing keychain. For unattended
builds, also set `KITHMOOT_MAC_NOTARY_PASSWORD_FILE` to a file owned by the
build user with mode `0600`, containing that dedicated keychain's password.
The helper unlocks only this keychain for the notarytool operation and restores
its original lock state afterwards. It passes the file path rather than the
password on the command line. Keep the password file and credentials outside
the repository; the login keychain and its settings need no change.

For a disposable local build only, `KITHMOOT_MAC_LOCAL_PREVIEW=1 npm run package:mac`
produces an explicitly named `-local-preview.zip`. Do not publish it as a normal
Mac update. Developer ID signing still needs physical upgrade/capture acceptance;
it cannot silently transfer a permission previously granted to an ad-hoc build.

## Automatic Mac updates

Signed Apple Silicon builds before 0.1.282 check the static Squirrel.Mac feed
at `/downloads/updates/darwin/arm64/RELEASES.json`, which must stay. From
0.1.282 the app reads the signed `downloads/release.json` itself, downloads the
Mac ZIP with the signed size and SHA-256 enforced, and serves it to Squirrel
from a loopback server (`mac-feed.mjs`), so Squirrel's own requests never leave
the computer and the app's version is not on the wire. Squirrel then requires
the new app to satisfy the running app's code-signing requirement. KithMoot
uses the same unfinished-work and active-call gates as PWA updates, and may
restart itself when idle under the rules in `docs/updates.md`. The Mac updater offers a restart only for a newer release. Before
restarting it checks Launch Services for another copy and records the requested
version in the local profile. If the previous version reopens and the same
download is offered, the notice explains how to retry. Starting the requested
version or a newer one clears the record. Development builds keep the updater disabled;
the Debian package is updated by apt (below).

## Automatic Windows and Linux tarball updates

The Windows ZIP and the Linux tarball update themselves through
`archive-updater.mjs`. They trust nothing the download server says without
a signature: `downloads/release.json` must carry an Ed25519 signature by a
key built into the app, and the archive must then match the size and SHA-256
that signed manifest gives. The verified archive is unpacked beside the app
and swapped in when the person accepts the restart. See `docs/updates.md`.

## Debian package and APT repository

`npm run package:linux` also builds `out/kithmoot_<version>_{amd64,arm64}.deb`
(`scripts/package-deb.mjs`, which runs `dpkg-deb` in a `debian:bookworm-slim`
container, so Docker must be running). The package installs to `/opt/KithMoot`,
adds `/usr/bin/kithmoot`, the `dev.forgesworn.kithmoot.desktop` menu entry and
icon, ships `chrome-sandbox` setuid root, and installs an AppArmor profile
(`linux/apparmor-profile`) where AppArmor understands it, which Ubuntu 23.10 and
later need for Chromium's namespace sandbox. It also ships
`/etc/apt/sources.list.d/kithmoot.sources`, a conffile with the archive key
embedded in its `Signed-By`, so installing the package once subscribes the
machine to updates, and a plain `apt remove` never leaves a source without its
key (0.1.33 shipped the key as a separate file, which `remove` deleted). Its `postinst` removes the
menu entry the tarball's `install.py` wrote, only when it points at that
installer's default location, so the old copy no longer shadows the package.
No package step reads or writes `~/.config/KithMoot`.

The repository is flat and lives in the assets of the rolling GitHub release
tagged `apt` (`https://github.com/forgesworn/kithmoot/releases/download/apt/`),
signed by the KithMoot archive key `D6D7B42A690985CC3DDCC676F546951EDCB5E0DC`,
whose private half is in `~/.kithmoot-signing/apt`. `npm run publish:apt`
indexes and signs `out/kithmoot_<version>_*.deb` and uploads them, packages
first and `InRelease` last, keeping the previous version's packages. A
version must sort higher than the last for apt to offer it.

A packaged Linux copy carries `resources/kithmoot-version`. When apt replaces
the app underneath a running KithMoot, `package-updater.mjs` sees the new
version and offers the same restart as the Mac updater.

Needs apt 2.4 or later (Ubuntu 22.04, Debian 12) for the embedded key.
Tested in containers on Debian 12 and 13 and Ubuntu 22.04 and 24.04 (ARM64,
and x64 on Ubuntu 24.04 and Debian 12): install, signed upgrade, a running app
offering the restart, a refused tampered index, and purge, with a profile file
kept throughout. Not yet tested on a physical desktop or under Ubuntu's
AppArmor user-namespace restriction.

Every Mac release must update `site/downloads/release.json`, its archive and the
static feed together. `npm test` in this directory refuses version, URL, size or
digest drift. The first updater-capable release still needs a manual install;
automatic delivery starts with the following signed release.

## Version 0.1.69 release preparation

Room and Dock unread counts persist while a call hides chat or Room details
covers it. Reading a visible conversation at the bottom clears both counts.
Roster controls preserve focus and pressed actions while presence refreshes.

All six desktop archives were checked against the bundled application bytes.
The Mac archive is Developer ID signed, notarised and stapled; its Apple
submission `17d23f8e-4fb1-4ae4-8425-ffb148645bda` is Accepted. Both Linux
architectures have verified Debian payloads and a signed APT index. Windows
remains an unsigned preview. The [preparation receipt](../docs/evidence/desktop-0.1.69-signed-build-2026-10-10.json)
keeps archive and automated unread evidence separate from public feed activation
and installed-app acceptance.


## Version 0.1.70 release preparation

Send keeps the newest pending message in view and retains its row until the
conversation shows the message. Accepted sends pass the normal protocol
checks and appear without waiting for a subscription echo. Rejected sends
remain pending, and retries publish the same signed event.

The Mac candidate is Developer ID signed, notarised and stapled; Gatekeeper
accepts it. Linux tarballs, both Debian packages and the unsigned Windows
preview contain the same verified web and desktop runtime. The
[preparation receipt](../docs/evidence/desktop-0.1.70-signed-build-2026-10-10.json)
records the exact source and all six archive hashes. Publication and installed
Mac acceptance remain separate checks.


## Version 0.1.71 recording controls

The room creator sees a labelled Record call control beside microphone, camera
and screen sharing. Audio-only and video recording keep the existing participant
notices, pause/export controls and explicit encrypted sharing. The focused browser
journeys and an Electron packaged-app save/playback check passed with synthetic
media. Physical-device and long-session acceptance remain separate.

Desktop 0.1.72 keeps conversation order and timestamps tied to actual messages,
with unknown history visible under Other rooms. Temporary-room admission uses
fresh matching account proofs; other guests await a member decision. Record call
remains visible beside microphone and camera for the room creator after joining.
The signed build and pending publication gates are recorded in
[release evidence](../docs/evidence/conversation-admission-release-2026-10-10.json).

## Version 0.1.80: Signet contacts and board/call layout

Find an authorised Signet contact and choose Message to create or reopen a
private conversation with chat, calls and collaboration. Encrypted invitations
can be opened on a later visit without a shared room or the sender online.
Contact access remains a separate confirmed Signet grant; incoming invitations
require deliberate Open. This is invitation transport into KithMoot rooms, not
ordinary NIP-17 chat interoperability. Real Signet and physical-device acceptance
remain separate from automated journeys and publication.

The call gallery stays below board shortcuts, including when creating a board
during a call and at enlarged text sizes.
