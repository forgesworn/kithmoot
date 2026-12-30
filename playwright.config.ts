import { defineConfig, devices } from '@playwright/test'

// Config for the single acceptance E2E spec (test/e2e.spec.ts). Deliberately
// separate from vitest: it drives a real built app in a real browser against
// live public relays, which vitest.config.ts's node environment cannot do,
// and it must stay out of `npm test` for the same reason test/live.test.ts
// does - real network, real relay weather, not something every `npm test`
// run should pay for or be flaky because of.
const appPort = Number(process.env.E2E_PORT ?? 4173)
// The companion relay/Blossom server's port. `E2E_RELAY_PORT` names it
// directly; failing that, when `E2E_PORT` moves the app it carries the
// relay with it at `E2E_PORT + 100`, so moving a whole run beside another
// checkout's needs setting only one variable. Neither set, and this is 7777 -
// today's fixed value, which is what CI still gets.
const relayPort = Number(process.env.E2E_RELAY_PORT ?? (process.env.E2E_PORT ? appPort + 100 : 7777))

// CI splits the Chromium run across several runners, because on one worker
// it takes over half an hour. Playwright's own `--shard` cuts the test list
// into equal counts in file order, which here would put every call spec -
// a third of the whole run - on the same runner, so the split is by measured
// time instead: `E2E_GROUP=<name>` runs one group. Each group matches whole
// files (call-stability.spec.ts is split by title, its tests each build
// their own browsers), and `rest` is everything no other group claims, so a
// new or renamed spec lands in `rest` rather than nowhere. The groups only
// decide which runner a test goes to: together they are exactly the
// unfiltered run, which `--list` on each confirms.
const specFiles = (...names: string[]) =>
  new RegExp(`^\\S+ (?:${names.map((n) => n.replace(/[.]/g, '\\.')).join('|')}) `)
const relayFaultCases = /^\S+ call-stability\.spec\.ts .*\bcase 7[ab]: /
const e2eGroups: Record<string, { grep: RegExp[], grepInvert?: RegExp[] }> = {
  'call-relays': { grep: [relayFaultCases, specFiles('soak.spec.ts')] },
  calls: {
    grep: [specFiles('call-stability.spec.ts', 'call-chat-divider.spec.ts', 'call-dock.spec.ts')],
    grepInvert: [relayFaultCases],
  },
  // Its own runner: with it, `calls` ran past its 20-minute budget (about
  // 8 minutes of call-surface on top of 9 of the rest, on a slow runner).
  'call-surface': { grep: [specFiles('call-surface.spec.ts')] },
  media: { grep: [specFiles('media.spec.ts', 'voice-mask.spec.ts', 'face-privacy.spec.ts', 'call-focus.spec.ts', 'call-layout.spec.ts', 'effects.spec.ts',
    'recording-video.spec.ts', 'participant-recording.spec.ts', 'leave-call-recording.spec.ts', 'recording-sharing.spec.ts', 'voice-note.spec.ts', 'peer-delayed-answer.spec.ts')] },
  rooms: {
    grep: [specFiles('peer-assist.spec.ts', 'agent.spec.ts', 'bad-relays.spec.ts', 'join-chat-race.spec.ts', 'nostr-rooms.spec.ts', 'contact-messaging.spec.ts', 'legacy-messages.spec.ts', 'ordinary-nostr-message.spec.ts', 'ordinary-nostr-inbox.spec.ts', 'home.spec.ts',
      'drafts.spec.ts', 'quiet.spec.ts', 'updates.spec.ts', 'e2e.spec.ts', 'share-viewer.spec.ts', 'workspace-work.spec.ts', 'projects-flow.spec.ts', 'home-controls.spec.ts', 'meeting-codes.spec.ts', 'blocked-contact-fetches.spec.ts')],
  },
}
const e2eGroup = process.env.E2E_GROUP || undefined
if (e2eGroup && e2eGroup !== 'rest' && !(e2eGroup in e2eGroups)) {
  throw new Error(`E2E_GROUP=${e2eGroup} is not one of: ${[...Object.keys(e2eGroups), 'rest'].join(', ')}`)
}
// `E2E_SKIP_GROUP=<name>` runs everything except one group, for a project
// that is sharded by count but has one group on a runner of its own. Only a
// group without its own exclusions can be skipped this way, and only when no
// group is selected.
const e2eSkipGroup = process.env.E2E_SKIP_GROUP || undefined
if (e2eSkipGroup && (e2eGroup || !(e2eSkipGroup in e2eGroups) || e2eGroups[e2eSkipGroup]!.grepInvert)) {
  throw new Error(`E2E_SKIP_GROUP=${e2eSkipGroup} needs no E2E_GROUP and a group without grepInvert`)
}
const groupFilter = e2eSkipGroup ? { grepInvert: e2eGroups[e2eSkipGroup]!.grep }
  : !e2eGroup ? {} : e2eGroup === 'rest'
    ? { grepInvert: Object.values(e2eGroups).flatMap((g) => g.grep) }
    : e2eGroups[e2eGroup]!

export default defineConfig({
  testDir: './test',
  // Three specs, and they are very different animals. e2e.spec.ts drives real
  // public relays and inherits real relay weather. effects.spec.ts needs no
  // network at all: it points Chromium's fake camera at a generated scene
  // and measures the pixels that come back out. relay-capability.spec.ts
  // needs no network either - four peer connections inside one page - and
  // answers the one question feature detection cannot: whether this browser
  // will actually carry somebody else's encoded frames. peer-assist.spec.ts
  // is the same kind of animal one level up: it measures which path carried a
  // pair, what happens when the volunteer shuts its laptop, and what carrying
  // two pairs costs the person doing it. media.spec.ts is the acceptance test
  // for the only question a person in a room actually asks - can I see you,
  // can I hear you - measured off the decoded pixels and the audio energy,
  // and it lives beside e2e.spec.ts because it needs the same real relays.
  // no-google-ice.spec.ts is the regression test for the ICE default fix in
  // docs/decisions.md, 13 September 2026: it reads back the real
  // RTCConfiguration every RTCPeerConnection in the page was built with and
  // checks none of them ever names a Google host. Deliberately run against
  // this local build, not a live deployment - test/turn-relay.spec.ts
  // covers a real /turn endpoint separately, on a deployment you name.
  // safari-ice.spec.ts feeds the resolved production protocol set straight
  // to a real browser constructor; WebKit runs it specifically so an
  // optional URI Safari does not implement cannot make joining fail again.
  // rooms.spec.ts is the front page: the rooms this device has been in,
  // with what is new and who is here read off the relays without joining.
  // verification.spec.ts is the one question the unit tests cannot answer:
  // whether the word on one person's screen is the word the other is waiting
  // to hear. Two independent browsers, or it proves nothing.
  // speaking.spec.ts checks that the tile lights for real audio and, more
  // importantly, goes dark again on mute - an analyser that is never pulled
  // reports silence for ever with nothing in the console, so this feature
  // can fail by simply never happening.
  testMatch: ['fleetwing-android.spec.ts', 'new-voice-kept.spec.ts', 'join-answers.spec.ts', 'chat-shortcuts.spec.ts', 'offline-speech.spec.ts', 'agent-file-guidance.spec.ts', 'disappearing-messages.spec.ts', 'transfer-responsiveness.spec.ts', 'identity-safety-let-in.spec.ts', 'catch-up-read-sync.spec.ts', 'fleetwing.spec.ts', 'chat-groups.spec.ts', 'metadata.spec.ts', 'saved-room-ring.spec.ts', 'board-during-call.spec.ts', 'gallery-shape.spec.ts', 'audio-strip-placement.spec.ts', 'audio-activity.spec.ts', 'call-video-stability.spec.ts', 'kithmoot-node-cross-client.spec.ts', 'agent-zap.spec.ts', 'kithmoot-node-ui.spec.ts', 'call-mic-on-join.spec.ts', 'call-devices.spec.ts', 'attachment-web-security.spec.ts', 'spry-pairing.spec.ts', 'attachment-safety.spec.ts', 'blocked-contact-fetches.spec.ts', 'files-public-first.spec.ts', 'own-file-server.spec.ts', 'group-storage.spec.ts', 'group-storage-wildbloomd.spec.ts', 'face-privacy.spec.ts', 'boards.spec.ts', 'room-board.spec.ts', 'chat-position.spec.ts', 'saved-conversation-search.spec.ts', 'recording-audio.spec.ts', 'peer-delayed-answer.spec.ts', 'admission-preview.spec.ts', 'voice-mask.spec.ts', 'recording-sharing.spec.ts', 'voice-note.spec.ts', 'recording-video.spec.ts', 'participant-recording.spec.ts', 'leave-call-recording.spec.ts', 'notification-settings.spec.ts', 'admission-account-claim.spec.ts', 'knock.spec.ts', 'private-room.spec.ts', 'confirmations.spec.ts', 'den-journey.spec.ts', 'assignments.spec.ts', 'relay-settings.spec.ts', 'room-relays.spec.ts', 'agent-receipts.spec.ts', 'context.spec.ts', 'persistent-groups.spec.ts', 'conference-rooms.spec.ts', 'self-destruct.spec.ts', 'workspace.spec.ts', 'share-viewer.spec.ts', 'screen-share-audio.spec.ts', 'chat-comfort.spec.ts', 'calm-reactions.spec.ts', 'calm-composer.spec.ts', 'calm-shell.spec.ts', 'calls-settings.spec.ts', 'privacy-dial-doors.spec.ts', 'keeper-ask-first.spec.ts', 'diagnostics.spec.ts', 'agent-diagnostics.spec.ts', 'rail-divider.spec.ts', 'rich-chat.spec.ts', 'phone-chat.spec.ts', 'chat-polls.spec.ts', 'messages.spec.ts', 'message-tables.spec.ts', 'phone-message-links.spec.ts', 'quiet.spec.ts', 'contact-card.spec.ts', 'model-shortcuts.spec.ts', 'e2e.spec.ts', 'media.spec.ts', 'no-google-ice.spec.ts', 'local-addresses.spec.ts', 'safari-ice.spec.ts', 'volume.spec.ts', 'soak.spec.ts', 'agent.spec.ts', 'effects.spec.ts', 'camera-effects-no-phone-home.spec.ts', 'relay-capability.spec.ts', 'peer-assist.spec.ts', 'rooms.spec.ts', 'speaking.spec.ts', 'speaking-quiet-device.spec.ts', 'verification.spec.ts', 'channels.spec.ts', 'room-name.spec.ts', 'chat-reliability.spec.ts', 'send-feedback.spec.ts', 'room-archive.spec.ts', 'updates.spec.ts', 'nostr-rooms.spec.ts', 'contact-messaging.spec.ts', 'legacy-messages.spec.ts', 'ordinary-nostr-message.spec.ts', 'ordinary-nostr-inbox.spec.ts', 'people.spec.ts', 'people-thread.spec.ts', 'room-switching.spec.ts', 'room-logo.spec.ts', 'conversation-search.spec.ts', 'drafts.spec.ts', 'home.spec.ts', 'open-in-app.spec.ts', 'site.spec.ts', 'forget-this-browser.spec.ts', 'sign-out-clears-bunker-key.spec.ts', 'room-list-sections.spec.ts', 'bunker-reconnect.spec.ts', 'wake-lock.spec.ts', 'call-stability.spec.ts', 'call-dock.spec.ts', 'call-surface.spec.ts', 'mute-badge.spec.ts', 'meeting.spec.ts', 'desktop-room-layout.spec.ts', 'portrait-share.spec.ts', 'call-layout.spec.ts', 'call-focus.spec.ts', 'call-chat-divider.spec.ts', 'call-bell.spec.ts', 'shortcuts.spec.ts', 'call-prefs.spec.ts', 'share-pointer.spec.ts', 'mobile-landscape.spec.ts', 'bad-relays.spec.ts', 'join-chat-race.spec.ts', 'workspace-work.spec.ts', 'projects-flow.spec.ts', 'home-controls.spec.ts', 'meeting-codes.spec.ts', 'profile-lookups.spec.ts', 'public-call-relays.spec.ts', 'delivery-ticks.spec.ts', 'node-short-links.spec.ts', 'weekly-meeting.spec.ts', 'veil-poll-result.spec.ts', 'large-text-call.spec.ts', 'appearance.spec.ts', 'pq-ordinary-rooms.spec.ts', 'node-guest-calls.spec.ts'],
  // Public relays take a few seconds to round-trip a roster event, and the
  // join-last case waits on three of those in sequence: A's entry, B's, and
  // then A and B answering C's arrival. The stage-1 live test used similar
  // multi-second settle windows; this is deliberately generous, because the
  // answer to a slow relay is patience, not a weaker assertion.
  timeout: 180_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  // One spec at a time, across files as well as within them.
  //
  // `fullyParallel: false` only serialises the tests inside a file; the files
  // themselves still went to one worker per two cores. Each of these specs
  // drives two or three real browsers, each decoding video and each running
  // the segmentation pipeline for its own camera, so two specs at once is six
  // of those on a four-core runner. Oversubscribing it does not buy anything:
  // measured here, the whole suite took 10.6 minutes on two workers and 4.5
  // on one, because the contention was the slow part. Whatever is left over
  // goes to the 90-second polls, which is the difference between a picture
  // that is late and one that is missing.
  workers: 1,
  retries: 0,
  ...groupFilter,
  reporter: 'list',
  use: {
    // Carries the `/j/` sub-path the app is published under (see the `base`
    // in app/vite.config.ts) - `vite preview` serves nothing at the root.
    baseURL: process.env.E2E_BASE_URL ?? `https://localhost:${appPort}/j/`,
    // app/vite.config.ts's basicSsl() plugin runs under `vite preview` too,
    // so the app is only ever reachable here over a self-signed cert.
    // Irrelevant to getUserMedia's secure-context check either way -
    // localhost is a secure context regardless of certificate validity -
    // but the browser still needs telling not to block the navigation on it.
    ignoreHTTPSErrors: true,
    trace: 'retain-on-failure',
    // Joining a call switches the microphone on (1 November 2026). The specs
    // were written for a call that starts silent, so their devices save 'off';
    // call-mic-on-join.spec.ts clears it to check the default.
    storageState: { cookies: [], origins: [appPort, appPort + 1].map(port => ({
      origin: `https://localhost:${port}`,
      localStorage: [{ name: 'kithmoot.call.micOnJoin', value: 'off' }],
    })) },
  },
  projects: [
    {
      name: 'firefox',
      testMatch: ['chat-groups.spec.ts', 'metadata.spec.ts', 'peer-delayed-answer.spec.ts', 'attachment-web-security.spec.ts', 'own-file-server.spec.ts', 'boards.spec.ts', 'room-board.spec.ts', 'chat-position.spec.ts', 'saved-conversation-search.spec.ts', 'recording-audio.spec.ts', 'admission-preview.spec.ts', 'admission-account-claim.spec.ts', 'knock.spec.ts', 'private-room.spec.ts', 'confirmations.spec.ts', 'den-journey.spec.ts', 'assignments.spec.ts', 'relay-settings.spec.ts', 'room-relays.spec.ts', 'agent-receipts.spec.ts', 'context.spec.ts', 'persistent-groups.spec.ts', 'workspace.spec.ts', 'chat-comfort.spec.ts', 'rich-chat.spec.ts', 'phone-chat.spec.ts', 'chat-polls.spec.ts', 'messages.spec.ts', 'message-tables.spec.ts', 'quiet.spec.ts', 'contact-card.spec.ts', 'model-shortcuts.spec.ts', 'chat-reliability.spec.ts', 'delivery-ticks.spec.ts', 'send-feedback.spec.ts', 'room-archive.spec.ts', 'nostr-rooms.spec.ts', 'contact-messaging.spec.ts', 'legacy-messages.spec.ts', 'ordinary-nostr-message.spec.ts', 'ordinary-nostr-inbox.spec.ts', 'room-switching.spec.ts', 'room-logo.spec.ts', 'conversation-search.spec.ts', 'drafts.spec.ts', 'home.spec.ts', 'room-list-sections.spec.ts', 'site.spec.ts', 'bad-relays.spec.ts', 'workspace-work.spec.ts', 'projects-flow.spec.ts', 'home-controls.spec.ts', 'node-short-links.spec.ts', 'weekly-meeting.spec.ts', 'veil-poll-result.spec.ts'],
      use: { ...devices['Desktop Firefox'] },
    },
    {
      name: 'webkit',
      testMatch: ['chat-groups.spec.ts', 'people.spec.ts', 'people-thread.spec.ts', 'metadata.spec.ts', 'peer-delayed-answer.spec.ts', 'attachment-web-security.spec.ts', 'own-file-server.spec.ts', 'spry-pairing.spec.ts', 'boards.spec.ts', 'room-board.spec.ts', 'chat-position.spec.ts', 'saved-conversation-search.spec.ts', 'recording-audio.spec.ts', 'admission-preview.spec.ts', 'admission-account-claim.spec.ts', 'knock.spec.ts', 'private-room.spec.ts', 'confirmations.spec.ts', 'den-journey.spec.ts', 'assignments.spec.ts', 'relay-settings.spec.ts', 'room-relays.spec.ts', 'agent-receipts.spec.ts', 'context.spec.ts', 'persistent-groups.spec.ts', 'workspace.spec.ts', 'chat-comfort.spec.ts', 'rich-chat.spec.ts', 'phone-chat.spec.ts', 'chat-polls.spec.ts', 'messages.spec.ts', 'message-tables.spec.ts', 'quiet.spec.ts', 'contact-card.spec.ts', 'model-shortcuts.spec.ts', 'chat-reliability.spec.ts', 'delivery-ticks.spec.ts', 'send-feedback.spec.ts', 'room-archive.spec.ts', 'nostr-rooms.spec.ts', 'contact-messaging.spec.ts', 'legacy-messages.spec.ts', 'ordinary-nostr-message.spec.ts', 'ordinary-nostr-inbox.spec.ts', 'room-switching.spec.ts', 'room-logo.spec.ts', 'conversation-search.spec.ts', 'drafts.spec.ts', 'home.spec.ts', 'room-list-sections.spec.ts', 'site.spec.ts', 'safari-ice.spec.ts', 'updates.spec.ts', 'bad-relays.spec.ts', 'workspace-work.spec.ts', 'projects-flow.spec.ts', 'home-controls.spec.ts', 'node-short-links.spec.ts', 'weekly-meeting.spec.ts', 'veil-poll-result.spec.ts'],
      use: { ...devices['Desktop Safari'] },
    },
    {
      name: 'chromium',
      // Everything but the desktop shell's own spec, which needs the other
      // build and runs in `chromium-desktop` below.
      testIgnore: ['desktop-room-layout.spec.ts', 'built-in-relay-settings.spec.ts'],
      use: {
        ...devices['Desktop Chrome'],
        launchOptions: {
          args: [
            // Grants camera/mic with synthetic media and no permission
            // prompt - there is no human present to click "Allow".
            '--use-fake-device-for-media-stream',
            // A fake audio sink with a real-time clock. Without it every
            // AudioContext is clocked by the machine's output device, and a
            // device that is asleep or stalled - seen on a Mac mini - leaves
            // the microphone pipeline producing no samples and WebRTC sending
            // no audio, which reads exactly like an application bug.
            '--disable-audio-output',
            '--use-fake-ui-for-media-stream',
            // Every page here is on one machine and no STUN server answers,
            // and the library sends no host candidate except mDNS names and
            // loopback (src/local-address-filter.ts). A page that holds camera
            // permission gets raw interface addresses rather than mDNS names,
            // so without loopback two local pages would have nothing to offer
            // each other. Production browsers never gather loopback.
            '--allow-loopback-in-peer-connection',
            // Remote audio has to be allowed to actually play. A person
            // clicks "Join room" and that gesture is what permits playback;
            // with no human present the policy has to be lifted explicitly,
            // or an `<audio>` element sits there unplayed - and an audio
            // track with no sink is never decoded, so it reports exactly
            // zero energy and media.spec.ts cannot tell "silent because
            // nothing arrived" from "silent because nothing was played".
            '--autoplay-policy=no-user-gesture-required',
            // The same favour for getDisplayMedia, which otherwise opens a
            // picker no test can answer. Needed by media.spec.ts's screen
            // share case; harmless everywhere else.
            '--auto-accept-this-tab-capture',
            '--auto-select-desktop-capture-source=Entire screen',
          ],
        },
      },
    },
    {
      // The installed desktop window, in a browser.
      //
      // `desktop-room-layout.spec.ts` is about the shell that only exists in
      // a VITE_DESKTOP build: the chat drawer, and a room whose height is
      // fixed by the window instead of running off the bottom of a scrolling
      // page. Neither is in the ordinary build, so this project points at a
      // second preview server serving `desktop/web` (see `webServer` below)
      // rather than quietly skipping - a layout spec that skips is exactly
      // how the last two attempts at this "passed".
      name: 'chromium-desktop',
      testMatch: ['fleetwing-android.spec.ts', 'fleetwing.spec.ts', 'nostr-rooms.spec.ts', 'chat-shortcuts.spec.ts', 'offline-speech.spec.ts', 'agent-file-guidance.spec.ts', 'disappearing-messages.spec.ts', 'transfer-responsiveness.spec.ts', 'identity-safety-let-in.spec.ts', 'catch-up-read-sync.spec.ts', 'chat-groups.spec.ts', 'chat-polls.spec.ts', 'metadata.spec.ts', 'saved-room-ring.spec.ts', 'board-during-call.spec.ts', 'gallery-shape.spec.ts', 'audio-strip-placement.spec.ts', 'audio-activity.spec.ts', 'call-video-stability.spec.ts', 'camera-effects-no-phone-home.spec.ts', 'attachment-web-security.spec.ts', 'attachment-safety.spec.ts', 'blocked-contact-fetches.spec.ts', 'files-public-first.spec.ts', 'own-file-server.spec.ts', 'group-storage.spec.ts', 'calm-reactions.spec.ts', 'calm-composer.spec.ts', 'message-tables.spec.ts', 'calm-shell.spec.ts', 'face-privacy.spec.ts', 'relay-settings.spec.ts', 'contact-messaging.spec.ts', 'legacy-messages.spec.ts', 'ordinary-nostr-message.spec.ts', 'ordinary-nostr-inbox.spec.ts', 'boards.spec.ts', 'room-board.spec.ts', 'chat-position.spec.ts', 'saved-conversation-search.spec.ts', 'recording-audio.spec.ts', 'admission-preview.spec.ts', 'room-logo.spec.ts', 'admission-account-claim.spec.ts', 'knock.spec.ts', 'keeper-ask-first.spec.ts', 'private-room.spec.ts', 'recording-video.spec.ts', 'participant-recording.spec.ts', 'leave-call-recording.spec.ts', 'meeting.spec.ts', 'send-feedback.spec.ts', 'voice-mask.spec.ts', 'call-surface.spec.ts', 'desktop-room-layout.spec.ts', 'portrait-share.spec.ts', 'call-layout.spec.ts', 'call-focus.spec.ts', 'call-chat-divider.spec.ts', 'rail-divider.spec.ts', 'self-destruct.spec.ts', 'workspace-work.spec.ts', 'projects-flow.spec.ts', 'home-controls.spec.ts', 'profile-lookups.spec.ts', 'built-in-relay-settings.spec.ts', 'calls-settings.spec.ts', 'call-mic-on-join.spec.ts', 'call-devices.spec.ts', 'agent-diagnostics.spec.ts'],
      use: {
        ...devices['Desktop Chrome'],
        baseURL: process.env.E2E_DESKTOP_BASE_URL ?? `https://localhost:${appPort + 1}/j/`,
        launchOptions: {
          args: [
            '--use-fake-device-for-media-stream',
            '--disable-audio-output',
            '--use-fake-ui-for-media-stream',
            '--allow-loopback-in-peer-connection',
            '--autoplay-policy=no-user-gesture-required',
            '--auto-accept-this-tab-capture',
            '--auto-select-desktop-capture-source=Entire screen',
          ],
        },
      },
    },
  ],
  // Builds the app and serves app/dist on localhost via `vite preview`,
  // which - like `npm run demo` - runs under app/vite.config.ts's basicSsl
  // plugin, so it's HTTPS with a self-signed cert (see ignoreHTTPSErrors
  // above). Skipped entirely when E2E_BASE_URL points somewhere already
  // running (e.g. a developer's own `npm run demo`).
  //
  // The acceptance companion starts beside it. With local relay settings the
  // specs use its deterministic NIP-01 side; with E2E_RELAYS=live that side
  // is unused, but its test-only Blossom endpoint still receives real upload
  // streams. CI uses the local relay, with no public-relay weather.
  webServer: [
    ...(process.env.E2E_BASE_URL ? [] : [
      {
        // A quiet room's slot is five minutes in a real build; the suite's
        // browsers cannot wait that long for a message, so the acceptance
        // build shortens it. The variable can only shorten, see main.ts.
        // It also names a code service and a TURN credential endpoint, mocked
        // by meeting-codes.spec.ts and no-google-ice.spec.ts, so both stay
        // covered for deployers who run them; the desktop build below names
        // neither, as ForgeSworn's own builds do.
        command: `VITE_SHORT_NODE_LINKS=true VITE_MEETING_CODES_BASE=/codes VITE_TURN_CREDENTIAL_ENDPOINT=/turn VITE_TEST_DIAGNOSTICS=true VITE_QUIET_SLOT_SECONDS=8 VITE_TEST_ROOM_END_SECONDS=90 npm run build && E2E_RELAY_PORT=${relayPort} npx vite preview --config app/vite.config.ts --port ${appPort} --strictPort`,
        url: `https://localhost:${appPort}/j/`,
        ignoreHTTPSErrors: true,
        // Never reused unless asked. Several checkouts of this repo run the
        // suite on one machine, and a run that finds the port taken would
        // otherwise test whichever checkout got there first, passing or
        // failing on code it never built. E2E_REUSE=1 is for a developer
        // pointing the suite at their own `npm run demo`; E2E_PORT moves a
        // run beside another one.
        reuseExistingServer: process.env.E2E_REUSE === '1',
        timeout: 120_000,
      },
    ]),
    ...(process.env.E2E_DESKTOP_BASE_URL ? [] : [
      {
        // The same app built as the installed desktop window. `VITE_DESKTOP`
        // gates both the chat drawer's wiring in desktop-layout.ts and every
        // rule in desktop.css, and app/vite.config.ts sends that build to
        // `desktop/web` rather than `app/dist`, so the two can be served side
        // by side without either clobbering the other. Costs one extra build
        // per fresh run; E2E_REUSE=1 means you pay it once locally. Sits one
        // port above the app server so E2E_PORT moves both together.
        command: `VITE_DESKTOP=true VITE_SHORT_NODE_LINKS=true VITE_TEST_DIAGNOSTICS=true VITE_QUIET_SLOT_SECONDS=8 VITE_TEST_ROOM_END_SECONDS=90 npm run build && VITE_DESKTOP=true E2E_RELAY_PORT=${relayPort} npx vite preview --config app/vite.config.ts --port ${appPort + 1} --strictPort`,
        url: `https://localhost:${appPort + 1}/j/`,
        ignoreHTTPSErrors: true,
        reuseExistingServer: process.env.E2E_REUSE === '1',
        timeout: 180_000,
      },
    ]),
    {
      // Besides the deterministic relay, this companion supplies the
      // test-only Blossom endpoint proxied by Vite. It is still needed
      // when E2E_RELAYS=live even though its WebSocket side is not.
      command: `RELAY_PORT=${relayPort} node test/ws-relay.mjs`,
      url: `http://127.0.0.1:${relayPort}/`,
      // Same rule as the app server. A relay borrowed from another run
      // dies when that run ends, mid-room for this one. Its port moves with
      // `relayPort` above, so two checkouts can each set E2E_PORT (or
      // E2E_RELAY_PORT directly) and run at the same time; the one that
      // still finds its chosen port taken fails at startup, which is the
      // honest outcome.
      reuseExistingServer: process.env.E2E_REUSE === '1',
      timeout: 30_000,
    },
  ],
})
