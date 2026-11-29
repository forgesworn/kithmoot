# Pair and choose KithMoot nodes

## Screens and revision

- **Settings → Calls → Your KithMoot node** lists each node, its status and the
  default host. The pairing form stays available when a node is already paired.
- **New room** offers a **Node** choice when **Host on my node** is on. The
  choices are the hostnames saved for this account on this device.

Maintainer must review and approve UI work on Settings → Calls → Your KithMoot node and New room host selection before merging or approval. ZAT pending.

Review source `563559d3c4e4b693884daf7894197025c86be864`. The web preview is at
<https://localhost:4469/j/> and the desktop renderer preview is at
<https://localhost:4470/j/> when the fixture runner is active. Production builds
are in `app/dist` and `desktop/web` in the candidate checkout.

| Production build | Entry script | Main bundle |
| --- | --- | --- |
| Web | `index-Dd9mg2Mq.js` | `main-Bx0AyzjD.js` |
| Desktop | `index-DWi_uY7t.js` | `main-DGhHJQ7A.js` |

## Run the candidate

From the candidate checkout, install the locked dependencies with `npm ci`
and Chromium with `npx playwright install chromium`. Set the executable paths
to Wok Roomd v0.7.0 (`0318126ec461`) and Spry (`0ef20ce652be`). For the local
candidate, the binaries are staged in `.local/multi-node-review/bin`. Keep
`spry-turn` beside `spry-node`.

```sh
E2E_PORT=4469 \
E2E_NODE_SHELTER_BINARY="$PWD/.local/multi-node-review/bin/wok-roomd" \
E2E_NODE_SPRY_BINARY="$PWD/.local/multi-node-review/bin/spry-node" \
npm run test:e2e -- test/kithmoot-node-ui.spec.ts --project=chromium --workers=1 \
  --grep 'new rooms default|two paired nodes keep|People invitation uses|ending a room contacts'
```

The runner builds and starts both previews, a public-relay fixture and
disposable Mac and Archy node fixtures. It seeds an actual legacy pairing
for the Mac fixture. Run with `PWDEBUG=1` to step through the review in
Playwright Inspector. To run the same cases against the desktop renderer,
add `E2E_BASE_URL=https://localhost:4470/j/` to the command. The fixture
previews close when the runner exits.

The production web build was served and checked at <https://127.0.0.1:4472/j/>.
To open that build again, run `npx vite preview --config app/vite.config.ts --host 127.0.0.1 --port 4472 --strictPort`.
Use a disposable profile and keep the same origin and profile when upgrading
from the old build to check migration against your separate test nodes.

For hands-on review, use two disposable nodes with distinct hostnames and
service keys, a test Nostr signer that owns both, a second test account and a
guest profile. Allow the review origin on the test nodes and use fresh links
from **Pair with KithMoot** on each node. For the private-chat check, give
both test accounts a separate public inbox relay.
Use synthetic chat and call content. For the embedded review, load this source
revision in a disposable Archipelago test package, launch KithMoot from its
dashboard and repeat the two screen checks in the embedded view. Record the
package build ID and the reviewed KithMoot source with the decision.

## Review steps

| Action | Expected result |
| --- | --- |
| Open **Your KithMoot node** in a profile with the old Mac pairing. Add Archy and confirm its address. Reload. | Mac appears immediately as the default. Archy is added alongside it and both survive reload. The pairing field clears after success. |
| Activate **Check status** on each row with the keyboard. Pause one disposable node and check both again. | Each action contacts that row’s hostname and reports progress and the result in the same row. The reachable node can still report its status. |
| Open **New room**, choose Mac and create a test room. Create a second room on Archy. Turn **Host on my node** off in a fresh form. | The form initially selects Mac. **Room info → Hosted on** shows the hostname selected for each room. The standard room form is available when hosting is off. |
| Make Archy the default, then unpair Mac. Open **New room** again. Switch accounts in the same profile, then switch back. | Archy is preselected. Mac disappears from new-room choices. The second account sees only its own pairings, and the first keeps Archy when restored. |
| Reopen the Mac room. Read its history, copy its invite, admit the guest, exchange a message and turn on voice and video on both clients. | The room still shows Mac as host. Admission, history, chat and call media work through Mac. |
| In that Mac room, use **End room for everyone**. Reopen the Archy room. | Mac accepts the request and closes its room. The Archy room still opens with its saved history. |
| Pair Mac again and keep Archy as the default. Use **People → Invite → A private chat** for a contact who qualifies for a hosted chat. Accept the invitation from the recipient. Change the default to Mac and reopen the chat. | The invitation travels sealed through the configured inbox. The chat is hosted on Archy and reopens there after the default changes. |
| Review at 320, 390, 768 and 1440 CSS pixels, and at 844 × 390. Repeat at 320 px with Huge text. Tab through both screens. | The controls wrap or scroll vertically, the node names and actions remain reachable, and focus stays visible. Both confirmation dialogs name the selected node. |

[Web settings at 1440 px](2026-11-29-multi-node-pairing/web-settings-1440.png) ·
[Web settings at 390 px](2026-11-29-multi-node-pairing/web-settings-390.png) ·
[Web settings at 320 px with Huge text](2026-11-29-multi-node-pairing/web-settings-320-huge.png) ·
[Web New room at 390 px](2026-11-29-multi-node-pairing/web-new-room-390.png) ·
[Desktop New room at 1440 px](2026-11-29-multi-node-pairing/desktop-new-room-1440.png)

## Verification

- Chromium reproduced the close failure before the fix. With Archy set as
  default, the signed Mac room produced no close request. On the candidate,
  Mac returned success and the room was purged. The two-node test also closed
  the old room successfully after Mac had been unpaired.
- The browser and desktop renderer fixture runs used two independent native
  relays and TURN services. Both participants decoded video and received audio
  in the reopened Mac room. Only Mac issued its call credentials. The hosted
  private-chat test checked the signed host and sealed invitation across a
  default change.
- The macOS Electron 44.9.3 smoke test used the production desktop renderer
  with web security enabled. It claimed a fixture node, checked its status
  and created a room through the real desktop HTTPS runtime.
- The expanded Chromium run passed seven of eight cases, including both
  room-move cases. The older single-node call test timed out. Its forced
  credential-rotation step timed out on both the candidate and its unchanged
  base `f7d11912` in separate runs.
- Type checking and all 39 focused unit tests passed. The full unit run had
  9,377 passes, eight skips and two room-tidy-up timeouts. All 19 room-tidy-up
  tests passed when rerun together.
- Android source `643124239801cfc3d9fd2764e3172d56fc012119` stores one pairing
  per account and uses it for new hosted rooms and private chats. The Android
  room closer already uses the signed room host. The node suite passed 176
  JVM tests. The opt-in real-backend test passed separately, including
  admission, encrypted chat, revocation, closure and the purge receipt.
  The multi-node list and host picker are web and desktop features in this
  candidate. [Android source](https://github.com/forgesworn/kithmoot-android/tree/643124239801cfc3d9fd2764e3172d56fc012119/app/src/main/kotlin/dev/forgesworn/kithmoot/node)

The Archipelago embedded review and approval are pending.
