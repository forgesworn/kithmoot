# KithMoot product goals

**11 December 2026 proposal** · [Conferencing, everyday experience and Level 11](experience-and-level-11.md)
adds G19–G30 below. First priority is clear, reliable conferences with screen
sharing, scaling to 16 on stage and 2,000 additional live viewers. Start with
G19a. These goals are open. The G1–G18 acceptance and physical checks still apply.

The [11 December follow-up](#g31--send-a-voice-note-instead-of-typing) adds
voice notes, disappearing messages and faster startup. Run the G10 idle power
checks from the start. Keep live audio, video and screen sharing first.

Recorded 2026-09-09. These are accepted product goals; all remain open.
Individual foundations already exist, but none of the complete journeys below
is declared finished by this document.

Roadmap additions recorded 2026-10-09: G10–G17 cover battery use, recording,
room capacity, persistent call surfaces, room/project identity, shorter invites
and admission/UI polish. All eight remain open.

Additions accepted 2026-10-26:
strengthen G1–G3, G7, G9, G10 and G12 with local custody, recovery, bounded history,
audio continuity, efficient group media and typed agent interactions; add G18
for ordinary Nostr messaging. Improve the existing stack; a transport replacement is outside the current
plan. These additions
remain open and make no new runtime or release claim.

The [client roadmap](client-roadmap.md) sequences this work: finish and
physically accept the PWA before desktop shells or further native-client
expansion become the primary delivery lane.

The [capability audit](workspace-capability-audit.md) records implemented work,
remaining integrations and the T3 Code comparison. These goals extend the
existing assignment, Den attention, agent-host and scoped-context models.

## The need

One person runs several projects with overlapping groups of people and agents.
They need one chat-focused workspace to organise those projects, collaborate,
make decisions and direct agent work from a desktop or a phone while away.
The same person or agent can participate in several projects with different
colleagues, roles and permissions in each.

The primary outcome is less time directing agents. People should spend their
time communicating and collaborating with people, delegating outcomes once,
and making decisions that need their judgement. Agents should retrieve relevant
authorised context, coordinate routine work and verify results within agreed
authority, without repeatedly asking for instructions already given.

KithMoot is the everyday interface for this work: conversations, daily calls,
agent requests, task control and results. Routine remote operation must not
require opening a separate Claude or Codex remote-control interface, terminal,
SSH client or remote desktop. Agents execute on connected hosts; KithMoot
provides the authenticated, permissioned controls and visibility.

The browser experience and Android app should expose the same project and
work model, with layouts suited to desktop and touch. Supporting services and
data may live on hardware the person owns. Browser messaging, home deployment
and access to contacts already using WhatsApp, Signal or Telegram remain
supporting goals; access to those external networks is a separate integration,
not satisfied merely by sending a KithMoot invitation.

## Primary experiences — clarified 2026-09-09

Projects organise the primary experience: everyday chat among their people
and agents. Human principals also hold daily
video calls with agents listening, transcribing and taking assigned work away
to execute asynchronously. Alongside that persistent workspace, people need
anonymous temporary meetings reached through a link shared in Signal or a
similar service, with video, voice masking, chat and screen sharing.

These are distinct room experiences with visible retention rules:

| | Workspace room | Temporary meeting |
| --- | --- | --- |
| Entrance | Return to a project and its conversations | Open a shared link and check devices/privacy before joining |
| Main surface | Conversation and composer; calls open alongside chat | Meeting stage; chat and screen sharing remain easy to reach |
| Identity | Continuing membership, human principals and attributed agents | Fresh meeting identity; no account or existing profile required |
| Agent work | Visible listening, transcript, decisions and delegated tasks | Proposed default: agents, transcripts and retained tasks disabled |
| After departure | Conversation and authorised agent work continue | Automatic room closure and application-managed cleanup |

“Public” here means joinable by people holding the shared link. Searchable
public discovery is not implied. “Offline tasks” means asynchronous work after
the people leave the call; operation without network connectivity is a
separate capability.

Use clear entry actions such as **Start a conversation** and **Start a temporary
meeting**, with matching terms and behaviour in the PWA and Android app. Room
mode must be visible before joining. A temporary meeting must not silently
become a saved workspace or acquire transcript/archive retention.

## G1 — Everyday messaging from a phone browser

Complete the ordinary messaging journey without requiring a native KithMoot
app, a phone number, a paid account or a desktop computer.

Acceptance:

- On physical iPhone and Android devices, open an invitation, establish a
  recoverable identity, send and receive direct and group messages, share and
  retrieve encrypted files, and make and answer voice/video calls.
- Reopen after browser suspension, a device restart and a Wi-Fi/mobile-data
  change without losing membership or acknowledged messages. Pending and
  failed sends remain visible and retry without duplicate messages.
- Recover on a replacement device using an explicitly saved recovery method;
  explain what cannot be recovered when the person has not saved one.
- Exercise identity, room admission, ownership, history and file recovery
  separately with the original device unavailable. Explain what each backup
  holder can read or control, and identify missing ciphertext or lost authority.
- Complete the existing protected-storage work for ordinary room secrets and
  private metadata. Inventory production writers, qualify coherent migration,
  restart, backup and coordinated forgetting, and preserve original data on
  refusal. Qualify desktop key custody separately. An external signer or a
  non-extractable browser key alone does not close local-profile protection.
- Document any browser permission or home-screen installation requirement per
  feature. A required external signer app must not be hidden inside a claim
  that no native app is needed.

## G2 — Notifications while the phone is in a pocket

Deliver useful message and incoming-call alerts when the conversation is not
open, with explicit consent and control over what a lock screen reveals.

Acceptance:

- Demonstrate delivery on physical iOS and Android devices while locked and
  with the app closed, recording the browser/OS versions, installation mode,
  latency and any platform-imposed limits separately.
- Opening a message alert reaches the correct conversation and catches up;
  answering a supported call alert joins the intended call. Expired calls
  become missed calls rather than invitations to a dead session.
- Exercise denied/revoked permission, expired subscriptions, offline delivery,
  duplicate alerts, mute settings and notification-host replacement.
- Keep message contents and room keys out of push infrastructure. Disclose
  remaining metadata and any browser/OS push-provider dependency. An owned
  nudger alone is not proof of independence from platform push services.
- Qualify the existing native Android listener on physical GrapheneOS without
  Google Play: locked phone, Doze, reboot, Wi-Fi/mobile transition, rekey,
  removed membership, mute and duplicate suppression. Measure battery use;
  distinguish first-contact invitations from established-room alerts. Keep
  native Android evidence separate from browser/iPhone delivery limits.

This extends the existing M5 optional nudger direction. Open-tab notifications
or a Nostr nudge alone do not close this goal.

The [hidden-chat unread regression](evidence/unread-counts-2026-10-10.json)
keeps incoming messages unread while a call hides chat or Room details covers
it. The active room row, title and native macOS Dock badge track the same
count; only a visible conversation at the bottom advances its read position.
Synthetic browser and Electron checks do not close physical phone acceptance.

## G3 — Durable history and useful search

Let a person find and recover their conversations beyond the current
30-day/500-message client window, using an optional encrypted archive.

Acceptance:

- Recover and search a conversation older than 90 days containing more than
  10,000 messages on a fresh browser, including replies and file references.
- Page local and remote history without loading the whole conversation at
  startup or for each page/search. Bound memory and work, commit ingestion
  before advancing per-source cursors, and handle tied timestamps, duplicates,
  interrupted reads and restart without skipping messages.
- State coverage separately for the active conversation, imported account
  history and encrypted archive. Exercise missing keys and unavailable copies;
  incomplete coverage must not appear as an empty or complete history.
- Verify archive data before use and enforce membership/epoch access rules;
  a storage host must not receive plaintext messages or room keys.
- Restore after loss of an archive node from an independently held copy,
  retrieve referenced file bytes, and identify incomplete history honestly.
- Provide understandable retention, export, recovery and local cache controls;
  distinguish local deletion from deletion of copies held by other parties.

This extends M3. Bothy is the preferred optional archive host; a Bothy mailbox
with bounded retention is not by itself a durable KithMoot archive.

## G4 — An integrated home messaging setup

Offer a documented setup that brings KithMoot, Bothy and Wildbloom storage
together on hardware the person controls. Include an Umbrel installation path
alongside a standalone Linux path, with explicit supported hardware and versions.

Acceptance:

- From a clean supported machine, install, pair a phone, create a conversation,
  store an encrypted attachment on owned storage and retrieve it from another
  member's device. Show which services and copies are actually in use.
- Repeat away from home over mobile data, with no manual router changes on the
  default supported path. Record any public relay, reachability, HTTPS or push
  dependency rather than describing the deployment as entirely local.
- Demonstrate restart, upgrade, rollback, backup and restoration on a replacement
  host. Archive and notification integration must meet G2 and G3, not merely
  start their processes successfully.
- Replace each configured service without changing the person's identity or
  losing access to recoverable conversations. Hosted and independently operated
  alternatives remain usable; Bothy is never mandatory for joining a room.

Wildbloom supplies encrypted file delivery and owned Blossom storage; Bothy
supplies the personal shelter and planned archive/nudger integration. This is
an integration goal, not a claim that the complete appliance exists today.

## G5 — Existing conversations from one browser surface

Enable a person to retain conversations with WhatsApp, Signal and Telegram
contacts through an optional integration they operate. Those contacts should
not have to move to KithMoot to satisfy this goal.

Acceptance and feasibility gates, tracked separately for each service:

- Establish the supported integration route, account/number requirements,
  primary-device obligations and service terms from current primary sources
  before choosing an implementation. Record restrictions and unsupported
  features; usernames alone are not evidence of phone independence.
- Prove bidirectional text and attachment delivery with a real consenting
  contact, then exercise relinking, restart, offline catch-up and disconnect.
  Show feature support, including calls, per service instead of implying parity.
- Keep credentials and sessions on the explicitly chosen host. Explain where
  messages are decrypted and who can read them: a connector that sees plaintext
  changes the end-to-end encryption boundary.
- Make each connector opt-in, isolated and revocable. Its failure must not
  interrupt native KithMoot rooms. Existing networks remain external services
  even when their clients or connectors run at home.

A feasibility report is the first deliverable, not completion of this goal.
If a service prevents the intended journey, retain that service as blocked
with evidence and an explicit limitation; an invitation link is not a bridge.

## G6 — A clear option for keeping messaging execution at home

Serve people who want the messaging client and persistent decrypted state on
their home machine, beyond simply avoiding a native phone app.

Acceptance:

- Define and prototype an explicit home-execution mode, then verify what
  executes and persists on the home host and phone. Screen display and input
  still expose content to the phone; promise no stronger boundary than measured.
- Demonstrate mobile text entry, attachments, session locking, reconnection and
  remote-access authentication. Document call/media support and notification
  behaviour rather than inheriting claims from native browser mode.
- Explain the trade-off: normal KithMoot decrypts in the member's browser;
  home execution makes the selected home host a trusted endpoint. Neither
  mode silently changes the other's custody model.

Oathrun may optionally host a permissioned assistant participating in a room.
It is not a prerequisite for messaging, a remote desktop, or an assumed bridge
to the existing networks. Agent access must remain explicit and revocable.

## G7 — Daily workspace calls with accountable agent follow-up

Keep persistent chat as the primary surface on both platforms. A daily call
brings the human principals together, with clearly identified agents able to
listen and transcribe under the existing explicit media-access controls.

Acceptance:

- Move from room chat into a video call and back without losing the draft,
  reading position, thread or call. On Android, everyday conversation must be
  a primary screen rather than available only in a call screen's bottom sheet.
- Show which agents are present, whose they are, who can hear each participant,
  and whether transcription is active. Each participant can revoke agent media
  access. Joining a call must not silently enable it.
- Present attributed transcript, decisions and proposed actions in the room.
  Distinguish agent transcription/summaries from statements actually sent by
  participants; corrections remain possible.
- Give accepted tasks an accountable principal, named agent, relevant context,
  status and a route back to the source conversation. Agents can continue on
  an available host after people leave the call, request required approvals,
  and return results to the same project. Show host unavailability honestly.
- Keep task context scoped to the room/project and authorised task. Continuing
  work does not grant an agent unrestricted access to other projects.
- Make transcript, task and any recording retention visible, including whether
  an external model provider receives meeting content. Audio recording is a
  separate choice from transcription.

Existing foundations include [agents](agents.md), per-participant agent media
access, transcription, minutes and approval cards. This goal concerns the
complete daily-call journey and does not declare platform parity complete.

### Call quality and continuity — added 26 October 2026

- Establish audio-first baselines for the ordinary WebRTC call and the separate
  realtime SDK. Measure actual decoded/playout audio, longest gaps, delay,
  duplicate playback and recovery time under burst loss, reordering, constrained
  upload, a slow receiver and Wi-Fi/mobile/VPN changes. Declare pass budgets
  before qualification; connection state and packet counts alone are insufficient.
- Keep speech and mute/leave controls responsive during camera/share overload
  and recovery. Bound capture, worker/native bridge, transport, decoder and
  playback work; prefer current media over accumulating stale frames. Classify
  deliberate expiry, network loss, decoder recovery and playback underruns
  separately in synthetic diagnostics. Tune jitter, FEC/concealment and media
  deadlines where our engine owns them; do not replace browser WebRTC policy
  with unqualified copied constants.
- Recover only the failed media source where possible. Negotiate supported
  capabilities and preserve protected capture, room/media keys and relay-only
  refusal through every restart. Reload, leave, cancellation and late async
  results must release owned tracks, workers, handles and pending sends.
- Qualify ordinary browsers, installed desktop clients and physical no-Play
  GrapheneOS separately, including five-minute calls and network transitions
  (owner's immediate reliability target, 2 November 2026).
  The published SDK preview is not the normal call engine. Its integration
  requires the same product and cross-client acceptance, rather than replacing
  the ordinary path on the strength of a synthetic benchmark.

Use synthetic/consented qualification media and privacy-safe aggregate results.
The [no-call-records requirement](research/call-independence-requirements.md#no-call-records-from-the-calling-stack)
still applies: no persistent/exported records of real calls or automatic
telemetry. This work adds no publisher service dependency.

## G8 — Anonymous temporary meetings with automatic teardown

A person shares a meeting link through Signal or another channel. Guests can
join without a KithMoot account, use a temporary name, and participate in
video, voice-masked audio, ephemeral group chat and screen sharing. Leaving
must not create a saved room or recoverable meeting history by default.

Acceptance:

- Generate independent meeting identities and keys. Do not attach an existing
  account, contact card, profile or stable identifier automatically. Offer
  camera/microphone controls and a local voice preview before transmitting.
- Test voice masking on PWA and Android. If the selected mask fails or stalls,
  mute outgoing audio and explain the failure; never silently publish raw
  microphone audio. Test device changes, audio interruptions and reconnection.
- Keep controls reachable during a call, while typing, and during screen
  sharing. The invitation and pre-join screen state the temporary lifetime.
- Proposed lifecycle: a short, declared reconnect grace after the last human
  leaves, plus a hard meeting expiry. Agents must not keep the meeting alive
  indefinitely. Support an explicit host end action and expired-link screen.
  Specify partition/reconnection behaviour so an expired meeting cannot revive.
- Enforce expiry and key retirement independently of browser unload callbacks.
  Exercise closing the tab, force-stopping Android, network loss, host loss,
  multiple devices, late joins and stale invitations on supported clients.
- Keep meeting content and credentials out of saved-room lists, archives,
  search indexes, analytics, notification previews, agent memories and routine
  application logs. Verify IndexedDB/local storage, service-worker caches,
  Android databases/backups, owned services and temporary media buffers. Static
  application assets can remain cached; meeting data must not be mixed into them.
- Proposed default: no recording/transcription agents or retained task export.
  Adding any retention requires an explicit change visible to every participant;
  that meeting cannot retain the same no-history promise.
- Define and test network-metadata exposure separately from temporary identity
  and encryption. Voice masking, camera blur and anonymous names are not proof
  of anonymity from other participants or infrastructure operators.

### Teardown claim and current gaps

The product intent is a meeting that disappears when it ends. Release copy
must describe the verified scope of application-managed deletion and avoid an
absolute “without a trace” guarantee: a participant can retain a recording,
invitation copies remain in external messengers, and infrastructure can retain
metadata. [NIP-40](https://github.com/nostr-protocol/nips/blob/master/40.md)
explicitly permits indefinite relay storage of expired events, so expiration
alone cannot establish erasure.

Existing temporary admission and ephemeral presence events do not establish
this complete lifecycle. The browser's [voice-mask failure handling](voice-mask-failure.md)
keeps a selected mask and mutes capture on startup, clock or processor failure;
only an explicitly selected Off permits raw capture. This does not complete G8:
Android masking, physical-device interruptions, temporary admission/storage,
agent retention and authoritative teardown still need their full journeys.

The browser voice-mask fix is [published and verified](evidence/voice-mask-publication-2026-10-10.json)
from web main `5a59381`: all twelve hosted checks passed, deployed assets match,
and a fresh phone-sized browser loaded the public home. That home check uses
blocked relays and does not prove a live call or physical-device interruption.

## G9 — One workspace for projects, people and remote agent work

Make KithMoot the single daily control surface across all of a person's
projects. People and agents can be members of multiple projects without
requiring separate accounts, application instances or vendor-specific remote
control tools. Project membership, authority and context remain explicit.

The PWA [shared project directory](shared-projects.md) supplies signed project
identities, deliberate membership joins and encrypted device synchronisation.
Oathrun authority mapping and a native Android directory are implemented;
their integrated physical-phone journey remains acceptance work. Directory
membership grants no task or context authority by itself.

The [10 October browser journey](evidence/workspace-project-membership-2026-10-10.json)
checks three projects with overlapping and disjoint human/agent directory
membership, deliberate joins, recovery on a fresh phone-sized profile, and
separate unsent drafts retained while switching projects. Both ordinary and
desktop browser builds passed against an offline relay. This covers navigation
and directory recovery; it does not establish physical-phone, live executor,
cross-project Inbox/Work or representative performance acceptance.

The [cross-project Inbox/Work receipt](evidence/workspace-inbox-2026-10-10.json)
records browser navigation through three deliberately admitted projects: agent
questions and exact-result reviews, human mentions and replies, source routing,
project filters and retained drafts. The PWA uses bounded read-only activity and
the originating room controls for signed decisions. Android 0.6.77 now supplies native Inbox/All work views and originating-room
routing, with its own JVM/emulator checks and [verified production channels](evidence/android-0.6.77-publication-2026-10-10.json).
The [combined project/call receipt](evidence/workspace-call-inbox-2026-10-10.json)
records four local Chromium phone/desktop journeys, including a Release call
retained while answering and reviewing work in Design. Both participants keep
receiving audio and video at routing checkpoints, the call's origin and media
connections stay stable, and Leave still acts on Release while Design is open.
All twelve hosted checks passed, including an unchanged-source rerun of an
existing Firefox private-conversation failure. Fresh-device summaries, older work
coverage, native combined-call acceptance, live execution and physical
acceptance remain open; this does not complete G9.

Desktop 0.1.68 is [published and publicly verified](evidence/workspace-inbox-2026-10-10.json):
all six archive downloads match, the Mac bundle is notarised and Gatekeeper
verified, both APT signatures verify, and the site/update feeds match the release.
Physical upgrade, call and capture acceptance remains separate and open.

The [delayed-agent unread regression](evidence/agent-unread-reclassification-2026-10-10.json)
now clears a human unread badge when signed agent presence catches up with its
message, while preserving keyboard focus and unsent drafts. Six controlled
desktop/phone Chromium/Firefox journeys and all twelve hosted checks passed;
the merged browser fix is published with matching deployed and HTTP assets.
Physical acceptance remains open.

### Proposed navigation

- **Inbox:** decisions needing this person's judgement, alongside human mentions
  and replies across authorised projects. Routine progress stays in the project;
  completion summaries can be batched. Every item names its project and opens
  the originating conversation or task. Reuse Den's next-action projection and
  the canonical assignment ID instead of creating another editable task store.
- **Projects:** switch projects and their rooms directly. Inside a project,
  conversation is the main surface; work, files, people/agents and calls are
  available in context. Switching does not discard drafts or reading position.
- **Work:** a cross-project view of assigned tasks, with project filters and
  visible responsible humans and agents. Users only see work they can access.
- Search and a people/agent directory make existing collaborators easy to
  find and deliberately invite into another project. An invitation does not
  carry another project's conversations, credentials or permissions with it.

On desktop, retain project navigation beside the conversation, with task or
thread detail alongside when useful. On phones, use a small set of stable
navigation destinations and full-screen conversation/task views. These are
layout proposals; validate them through the end-to-end journeys below.
Temporary meetings remain a separate entrance and must not populate this
persistent history by default.

### Remote work acceptance

- From one desktop session and a physical phone, operate at least three
  projects with overlapping and disjoint human/agent memberships. Switch
  between them without signing in again or losing the selected conversation.
- Keep navigation responsive with representative project and conversation
  histories. Load authorised summaries for the inbox and hydrate conversation
  detail as needed; opening navigation must not subscribe to every project's
  complete history. Measure switching, scrolling, reconnect and memory use on
  the physical phone as well as desktop.
- Assign an agent work from chat, a thread or a meeting action; state the
  intended project, scope, responsible principal and authorised capabilities.
  Accept commands only from authorised principals, independently of chat
  membership. Other participants can discuss work without inheriting control.
- Inspect progress and results, answer a question, approve or reject a concrete
  action, redirect a task, request pause/resume, cancel and retry from the PWA
  and Android app. Where a runtime cannot support a control, say so before it
  is requested; do not simulate success.
- Show task states separately from connection state: queued, running, awaiting
  input, awaiting approval, completed, failed and cancelled; host offline,
  reconnecting or status stale. A sent command is not an acknowledged command,
  and a cancel request is not proof that execution has stopped.
- Use a project-bound agent session or equivalent enforced context boundary
  for each task. The same named agent may serve several projects concurrently,
  but membership alone grants no ambient access to their combined histories,
  memories, tools or credentials. Deliberate sharing must be scoped,
  attributable and revocable, with enforcement in execution and retrieval.
- Closing the PWA or Android app must not stop tasks on an available host.
  The user can resume control from another device over mobile data without
  entering a vendor remote-control tool. If the execution host is asleep or
  disconnected, show unavailability; do not imply work is continuing.
- Exercise locked-phone notifications, expired approvals, concurrent decisions
  from two devices, lost acknowledgements, duplicate delivery, host restart
  and membership revocation. Reconnection must not execute an action twice
  or replay stale authority. Task context, identity and approval state survive
  supported recovery without leaking into another project.
- Results, code changes, files and decision records return to the originating
  project with a useful summary and an inspectable result. Task completion,
  review, merge and deployment remain distinguishable states.

Runtime adapters may connect independent agent hosts, including an Oathrun
host where appropriate. The user-facing work controls must not depend on
knowing which provider or harness powers an agent. This goal does not claim
that current chat, host controls or approval messages already form a complete
remote work interface.

### Minimal supervision, context and efficient execution

- Starting work should need an outcome and any new constraints. Reuse the
  project's deliberately selected agent profile, available host, tool grants,
  budget and completion criteria. Show inherited choices compactly and permit
  overrides; do not silently expand permission when switching projects.
- Within that authority, agents retrieve evidence, resolve routine implementation
  choices, run checks and coordinate authorised work without involving the
  principal in every tool call. Bring a concrete decision, recommendation and
  consequences when judgement, new authority or an unresolved trade-off is
  required. Do not merely suppress requests while execution remains blocked.
- Establish reusable, bounded execution and communication permissions explicitly.
  The isolated Oathrun assignment route has a reviewed delivery policy for
  routine progress and results; supported live-host acceptance remains open.
  Preserve separate approval where an action exceeds the standing authority.
- Continue from an authorised task checkpoint after an interruption. Avoid
  repeated context gathering and duplicate execution. A permission renewal,
  reconnect or retry must not silently revive cancelled or uncertain work.
- Extend the existing signed context collections with retrieval of relevant
  decisions, code relationships, task history and evidence. Graphify-like links
  should be attributable, correctable and derived from authorised sources.
  Enforce project boundaries before retrieval and before releasing derived
  output; shared membership never permits a combined cross-project memory.
- Reuse Oathrun's task profiles, model selection, cache scoping, bounded inputs
  and usage accounting. Measure cost and tokens per accepted outcome including
  retries and human review; cache hit rate alone is not success. Model escalation
  and delegation must remain within an explicitly authorised profile and budget.
- Record a baseline and compare the same representative tasks after changes:
  human minutes directing/reviewing, avoidable interruptions per accepted result,
  time to useful work, repeated context requests, duplicate execution and total
  cost. Demonstrate the journey from a physical phone as well as desktop.

Already implemented: shared assignment creation, progress, questions, exact
result review, cancellation/handoff and Den links; hosted-agent discovery;
Oathrun project policies, context verification and prompt-efficiency controls.
Remaining work includes integrated live acceptance of the assignment-to-Oathrun
execution bridge and native Android work controls, unified project/attention
surfaces, durable session integration and graph retrieval. This is not a new
task-engine proposal.

### Typed agent interactions — added 26 October 2026

Extend existing cards with bounded choices, callbacks, copy and safe-link
actions where they improve a real workspace task, with readable text fallback.
Bind actions to the card version, account, room, membership and expiry; exercise
retries, concurrent devices, edits and revocation. Distinguish personal responses
from shared results. Navigation and ordinary choices grant no execution authority;
principal-only approvals and exact-result acceptance retain their existing rules.

## G10 — Battery optimisation backed by physical measurements

Make KithMoot practical for long conversations and calls on laptops and phones.

Acceptance:

- Establish repeatable idle, chat-only, audio-call, video-call and screen-share
  baselines, including background/locked operation, a docked call and open
  popouts. Record battery drain per hour, CPU, memory, network use and thermal
  behaviour over at least 45 minutes on named physical devices and releases.
- Profile relay subscriptions/reconnects, timers, speaking analysis, rendering,
  hidden video decoding, duplicate media views and optional blur/masking.
  Prioritise measured costs; define improvement targets from the baseline.
- Reduce unnecessary work when views are hidden or people are off the current
  gallery page. Preserve live audio, timely speaking indicators and the media
  actually visible in the gallery, stage or popouts. Explain any deliberate
  quality or background limitation before somebody depends on it.
- Repeat the same journeys after optimisation, including foreground recovery
  and network changes. Accept on physical iPhone, Android and laptop devices;
  a simulator, browser CPU profile or battery API reading alone is insufficient.

Existing speaking analysis and optional media processing are investigation
starting points. The P4 battery gate remains open until measurements exist.

The [opt-in workload collector](performance-qualification.md) now covers
foreground idle, chat, audio, video and one screen share, plus docked calls and
one live share popout. Its [short synthetic runs](evidence/performance-workloads-2026-10-10.json)
verify per-stream, renderer and transport collection without retaining message
contents or network addresses. They provide no battery/thermal qualification;
background/locked operation and the named physical-device runs remain open.

## G11 — Audio and video recording people can use confidently

Offer audio-only and video recording, with clear controls and an explicit
choice of what the video contains: gallery, speaker or screen share with camera.

Acceptance:

- Make start, elapsed time, pause/resume where supported, stop, save, discard
  and deliberate sharing discoverable. Show who is recording and what is being
  captured to everyone, including late joiners and people navigating away.
  Preserve the room's recording authority and visible retention rules.
- Record the authorised call audio and chosen video layout in sync, with
  correct participant/share attribution through joins, departures, mute/camera
  changes, active-speaker changes and screen-share replacement. Define how a
  paused interval appears in the exported timeline.
- Keep the recording attached to its originating call during room navigation;
  never capture another room accidentally. Stop or visibly recover on leaving,
  expiry, permission loss, recorder failure or storage/size limits. Explain
  unsupported formats and capture capabilities before starting.
- Play back and export a 45-minute recording on each supported client/device,
  checking synchronisation, file size, bounded memory, interruptions and
  encrypted room sharing. Recording in temporary meetings must visibly change
  the no-history promise described in G8.

Current foundation: the PWA's [local recorder](video-recording.md) offers audio
and three video layouts, with signed capture notices, elapsed time, pause and
save/share/discard controls. Android [understands the notices](recording-capture-notices.md)
but does not yet record/export a call itself. The [10 October browser receipt](evidence/recording-long-session-2026-10-10.json)
adds a passed 45-minute two-participant synthetic gallery capture and complete
playback on an M1 Mac mini. It measures paired total track duration and browser
RSS, not instantaneous A/V offset or battery use. The runtime predates the local
save-retention UI fix. Native/physical cross-client, encrypted long-recording
sharing and the complete latest-release journey remain open.

The [recording permission receipt](evidence/recording-permission-guidance-2026-10-10.json)
adds a visible disabled Record control and explanation for non-creators in
the Call view and persistent call dock. Browser capture, sharing and navigation
checks passed; publication and physical-device acceptance remain separate.

## G12 — Tested room capacity and a gallery that scales

Answer “how many people can we support?” with measured supported configurations,
and keep both the gallery and speaker view usable as a room grows.

Acceptance:

- Stress chat-only, audio, all-camera and camera-plus-screen-share rooms at
  2, 4, 8, 12, 16 and 24 connected devices, then above that where configuration
  allows. Count people, devices, simultaneous publishers and agents separately.
  Exercise joins/leaves, reconnect bursts, multiple shares and a long soak.
- Measure direct mesh, assist, forwarder and TURN routes separately where
  applicable, including mixed clients, constrained mobile uplinks, latency and
  packet loss. Record join success/time, audio gaps, video frame rate/freezes,
  speaking-indicator delay, UI responsiveness, CPU/memory, client bandwidth and
  forwarding bandwidth. Set pass thresholds before qualifying a release.
- Reuse one encoder per equivalent source/quality profile where supported,
  isolate a slow recipient and bound per-recipient pending work. Measure actual
  publisher upload as receiver count grows: shared encoding alone does not
  remove mesh copies. Qualify the SDK's encrypted single-publication forwarding
  separately before considering normal-call integration.
- Exercise audio and control continuity during camera/share congestion and
  video dependency recovery. Record queue residence, stale drops, picture age,
  audio gaps and teardown as well as throughput. Compare like media profiles
  and routes; count forwarding bandwidth and relay costs explicitly.
- Add usable gallery paging with visible page/count controls, keyboard and
  touch navigation, readable tiles and stable ordering during joins/leaves.
  Show who is speaking even when they are off-page; speaker view may follow
  the voice with a hold interval, while manual pages and pins stay under the
  person's control. Camera-off participants remain identifiable.
- Publish a supported envelope by client/device, route and media mode, with
  the observed first bottleneck and graceful overload behaviour. Distinguish
  synthetic signalling loads from real encoded/decoded media and physical
  acceptance; a configured cap is not a supported headcount.

The Gallery on web and desktop puts additional tiles on new pages and shows
when a person on another page is speaking. Gallery, Speaker and Screen layouts,
speaker hold and strip ordering live in `call-layout.ts` and `call-stage.ts`.
The reference forwarder
defaults to 24 devices per room (`server/forwarder.mjs`). The
[experimental adapter qualification](realtime-call-adapter.md#qualification)
records the measured media envelope separately.

## G13 — Attributed screen-share popouts with the sharer's camera

A popped-out screen must always identify whose screen it is and show that
person's camera alongside it when available.

Acceptance:

- Put the sharer's name and originating room/project in both the popout title
  and visible header. Bind the view to the participant, device and share track,
  so duplicate names or a second share cannot silently substitute the source.
- Include the sharer's live camera beside or over the screen, with resize/hide
  controls, a speaking indicator and a named fallback when their camera is off.
  Keep the sharer identifiable when somebody else is the active speaker.
- Keep attribution and media current through name changes, track replacement,
  reconnection and navigation. Explicitly show a share ending or its owner
  leaving; never leave a frozen picture appearing live.
- Support multiple popouts where the platform permits it. Closing a viewer
  must not stop the call or share; avoid duplicate audio playback and preserve
  zoom, annotations and a usable fullscreen/inline fallback.

The existing `ShareViewer` has screen-share popout, zoom and annotation
foundations. Its source model needs extending for the associated camera and
durable origin attribution.

## G14 — A persistent top video gallery across room navigation

Keep the active call's video gallery at the top of the workspace while browsing
other rooms/projects, and keep its existing popouts showing live media.

Acceptance:

- Switching conversations preserves camera tiles, speaking indicators, page,
  pins and popout windows without a call rejoin. Offer a compact/collapsed form
  on phones and small windows while leaving call controls reachable.
- Always label the active call's originating room/project, independently of
  the conversation being read. Keep microphone, camera, screen-share, recording
  and Leave actions attached to that call. Navigation must not publish media or
  recording into the newly viewed room.
- Return to the call's room without replacing its media tracks or losing viewer
  state. An explicit Leave, room expiry, removal or ended share performs the
  appropriate cleanup across the gallery and popouts.
- Accept a physical call in room A while reading/writing in rooms B and C,
  switching projects, opening multiple shares, paging the gallery and returning
  to A. Verify continuous media, correct destinations and no duplicate audio.

Current foundation: `call-dock.ts` and `main.ts` preserve a call while navigating
other rooms. That does not establish a persistent top gallery or surviving
popouts. Implement the call/session ownership contract before polishing its
individual views; G13 uses the same contract.

## G15 — Custom logos for rooms and projects

Make rooms and projects recognisable through their own optional logo.

Acceptance:

- Let authorised people upload, crop/preview, replace and remove a logo, with
  sensible image/size limits and a useful initials/default fallback.
- Show it consistently in project navigation, room lists/headers, invitation
  and admission screens where authorised, and the originating-call label.
  Keep names visible and accessible; a logo does not prove identity or access.
- Define project-logo inheritance and room overrides. Synchronise changes to
  admitted devices and account recovery, with offline/cache behaviour and no
  arbitrary third-party image fetches exposing room visits.
- Check light/dark surfaces, tiny navigation sizes, phones, missing/invalid
  images and permissions. Shared metadata/protocol changes must be compatible
  across clients; circle-layer changes land in fold-kit first.

## G16 — Shorter room invitations, considering z1p.app

Make invitations convenient to share and type without weakening admission.

Candidate: a dedicated `https://z1p.app/k/<opaque-token>` route, keeping the
existing Z1P site at `/`. Live verification on 2026-10-09 found the site serving
its Z1P landing page over HTTPS; no short-invite service was verified.

Acceptance:

- Choose between a compact fragment capability and an opaque lookup token for
  an encrypted invitation envelope. Document length, entropy, expiry, revocation,
  resolver availability and metadata exposure. A path token that alone grants
  entry is itself a bearer secret; keeping only the final link in a fragment
  does not remove that exposure from HTTP infrastructure.
- Keep plaintext invitation capabilities and room traffic keys out of resolver
  storage, request paths/query strings, logs and link-preview responses. If a
  hosted lookup is chosen, keep envelope decryption material in the fragment;
  define secure token generation and abuse/rate controls. Quantify guessing
  resistance rather than choosing memorable aliases as credentials.
- Preserve inviter binding, closed-room admission, rotation and expiry. Opening
  a link preview must not consume access or admit its crawler. Show useful
  expired, revoked, unavailable and waiting-for-host states.
- Provide copy, QR and supported PWA/Android opening, plus the full invitation
  as a fallback. Test external messengers, browser redirects and fragment
  preservation. Record the added hosting dependency before choosing the route.

This is a design/feasibility goal; it does not authorise repurposing the domain's
existing home page or claim that shortening the current payload is already done.

The [short-invitation feasibility](short-invitation-feasibility.md) proposes an
84-character encrypted lookup with its decryption key only in the fragment,
compares measured synthetic full links and records revocation, metadata and
service-isolation constraints. Its local crypto experiment is not a deployed
resolver or client integration; G16 remains open.

## G17 — Closed-room admission and consistent UI/UX polish

Make closed-room entry understandable for both the waiting guest and the person
admitting them, then apply the same clarity throughout the workspace.

The [roster-control regression](evidence/roster-controls-2026-10-10.json)
reproduces a presence refresh swallowing a private-message click in Room details.
The repair keeps action, identity-check and volume controls connected while
updating their handlers and removing departed or newly disallowed controls.
Narrow and wide browser journeys cover interrupted clicks, keyboard focus and
volume dragging. This is one control repair; the admission states, wider
accessibility review and unfamiliar guest/host acceptance below remain open.

The [authenticated-refusal receipt](evidence/admission-refusal-2026-10-10.json)
adds a distinct declined guest state, acknowledgement-aware host feedback and
immutable refusal retry across four browser configurations. Delayed-connection, authentication and background-retry write guards are
qualified in unit and browser checks; final-head CI and publication remain.
The full preview/state/cross-client and unfamiliar-user gates below remain open.

Acceptance:

- Give guests a clear room identity where permitted, device preview, request
  action and distinct sending, waiting, admitted, declined, expired, host-offline
  and reconnecting states. Offer cancel/retry without duplicate requests; retain
  entered details while waiting and explain the next useful action.
- Give hosts an obvious pending queue showing who wants to join, the available
  identity evidence and individual admit/decline controls. Handle multiple
  requests, returning devices, duplicate names, concurrent hosts and stale
  requests without noisy repeated prompts or implying an unverified identity.
- Preserve admission authority underneath the UI. Guests cannot receive room
  contents or call media before admission; dismissal is not admission, and a
  success animation is not an acknowledged grant. Test revocation, expiry and
  admission completed while the host is viewing another room.
- Review create/join, room/project navigation, gallery/paging, popouts, recording,
  files, permission/recovery states and destructive actions as connected journeys.
  Standardise spacing, labels, button hierarchy and empty/loading/error states;
  verify keyboard focus, screen-reader announcements, contrast, large text,
  touch targets and reduced motion on desktop and physical phones.
- Observe an unfamiliar guest and host completing a closed-room join without
  coaching. Record time, wrong turns and uncertainty, fix the findings, and
  repeat alongside the existing physical-feedback register.

## G18 — Ordinary Nostr messages with existing clients

Let a person exchange ordinary encrypted Nostr messages with someone using an
independent client, without requiring the other person to join a KithMoot room.
Make this a daily messaging workflow in People on desktop, web and native
Android. People shows an unread count and lets the user read and reply to
contacts, follows and new senders. Chats is where the user goes after accepting
an invitation to a private KithMoot conversation.

Acceptance:

- With KithMoot open on another screen, receive a first-contact DM from an
  independent client. Increment People's unread count once and show the sender
  in Message requests. Opening their thread clears its unread count. The user
  can reply, dismiss or block without leaving KithMoot.
- Read the account's public kind-3 follow list and resolve signed kind-0
  profiles for follows and verified Nostr senders. Use the device cache on
  reopening and prefer newer signed metadata. Keep the public profile switch
  effective and show a public key when a profile is unavailable.
- Qualify the [existing ordinary-message candidate](ordinary-nostr-message.md)
  from an exact built revision, then prove NIP-17 text and reply exchange in both
  directions with an independent client and an actual supported external signer.
  Record sender/recipient versions, inbox-relay behaviour and restart recovery.
- Ordinary Nostr DMs use the accounts' published inbox relays. Starting a
  KithMoot chat is a separate invitation. Its admission and room traffic stay
  on the explicitly selected private route, including when that route fails.
  The public DM history and room history stay in their respective views.
- Exercise missing or changed inbox lists, signer refusal/account changes,
  relay rejection, partial acknowledgement and exact-envelope retries without
  duplicate messages or stale authority. Relay acceptance is not recipient delivery.
- Publish the supported subset and unsupported signer/client behaviour.
  Application-specific edits, groups and bot controls require their own
  interoperability evidence; they are not implied by NIP-17 text support.

The [People inbox design](ordinary-nostr-message.md#people-inbox-design)
defines the flow and release checks. The existing Settings view and
contact-to-room invitations are foundations for this goal.

## G19 — Hear everyone clearly from the first word

Make speakerphone, laptop and mixed-device calls reliable without headsets.
Measure actual speech at the listener, keep it clear through interruptions,
and preserve it under camera, sharing and audience load. Reproduce feedback
at safe volume and distinguish local duplication from acoustic echo.

## G20 — Make video and screen sharing the centre of the meeting

Keep faces, names and controls legible from two people to sixteen. Present
two independently controlled windows, read fine text and follow one pointer.
Verify the protected picture, audio and source attribution at every output.

## G21 — Run a moderated stage of sixteen

Support sixteen simultaneous microphone and camera publishers, including the
host, plus screen sharing. Run invitations, waiting, promotion, demotion,
role handover and removal without interrupting the meeting or leaking backstage
media. Measure resource ceilings on mixed clients.

## G22 — Watch a moderated event from any supported client

Give viewers a simple watch link, reliable sound, legible programme, captions,
questions and a way onto the stage. Deliver one consented production through
operator-chosen infrastructure with bounded cost at the sending devices.

**G22d · [Stream a game at 60 fps](experience-and-level-11.md#g22d--stream-a-game-at-60-fps).**
Let a host play on desktop and share the chosen game at 1080p60 with stereo
game sound and commentary. Viewers follow the room link, watch at normal
speed and chat with the host. Keep play responsive and sound continuous
as picture quality adapts to each connection.

## G23 — Prove sixteen on stage with two thousand watching

Sustain both loads together for an hour, including questions, screen changes,
reconnects and operator failures. Publish the tested deployment size, costs,
quality percentiles, first bottleneck, safe limits and unsupported combinations.

**G23d · [Prove game streaming with 2,000 viewers](experience-and-level-11.md#g23d--prove-game-streaming-with-2000-viewers).**
Run a separate event where 2,000 people can watch one host play a
fast-moving game and chat with them. Measure the frames viewers see,
the delay before they see them and the effect on the host's game. Report
full-quality and mixed-quality results separately. Both event goals remain open.

## G24 — Make everyday navigation and setup feel effortless

Keep the conversation recognisable and usable while opening settings or a call.
An unfamiliar guest can join, reach the right people, improve privacy and return
to the draft with keyboard, touch or assistive technology. Measure this on the
actual layouts and repeat after fixing wrong turns.

## G25 — Understand the device and room privacy dials

Show the actual scope, achieved level, next useful action and supporting evidence.
Keep progress made ahead of time. One benchmark explains every credited point.
Accept when both clients agree across the same inputs, including unavailable
calls, unknown routes, old settings, expiry and changes of room.

## G26 — Help people choose and verify their services

Let a household move messages, files and calls to services it controls in
stages. Show every permitted fallback, who operates it and what an outage
will do. Require the effective route to agree with the device and room controls.

## G27 — Protect identity, local data and recovery

Make device verification, loss, replacement and revocation understandable.
Recover only the history explicitly covered by the chosen policy. Prove that
notifications, diagnostics, exports and agent hand-offs respect that boundary.

## G28 — Earn Level 9 with fresh message keys

Complete the protected invitation and MLS lifecycle on supported clients.
Demonstrate group exclusion and direct forward secrecy through membership
changes, restart and recovery. Give existing rooms a deliberate migration path.

## G29 — Earn Level 10 by reducing observable metadata

Carry the private conversation over qualified Vennel routes. Check discovery,
addresses and relationship exposure through failure and recovery. Target
82/85 messaging points on the named participant-operated setup.

## G30 — Earn Level 11 in a real conversation

Deliver device-held attachments, relationship protection and protected calls
together. Require 85/85 messaging and 15/15 calls on one supported setup,
independent build and privacy review, and repeatable evidence after updates.

The [delivery plan](experience-and-level-11.md) gives the acceptance tests,
dependencies and agent assignments for each of G19–G30. Its targets are proposals
for this series. The dated delivery records below cover the earlier work.

## G31 — Send a voice note instead of typing

1. **Record locally.** Open the mic beside Send, deliberately start and stop,
   listen, discard or add to the draft. No recording on opening, no upload
   during preview, no camera, no call audio, no silent bypass of voice masking.
   Bound length and memory. Release capture on denial, interruption, app
   backgrounding, room change and late permissions.
2. **Deliver as encrypted audio.** Use the existing file path, room storage
   policy, metadata cleaning, retry and safety checks. Show who stores the
   file before upload. Test Android ↔ web ↔ desktop with real recorded audio,
   including the first word, seeking and playback after reconnect. Supply
   a cross-client fixture for Kinclude. Keep ordinary audio-file readers working.
3. **Make it easy to listen.** One explicit playback action, duration, progress,
   pause, speed and accessible controls. Preserve existing consent before
   downloading. No autoplay. Stop playback on device handover or call entry.
   Enforce G32 for the note, its previews and any future transcript.

## G32 — Let a room choose disappearing messages

The room owner chooses Off (default), 5 minutes, 1 hour, 1 day, 7 days or
30 days. These intervals are proposed. Show the setting to everyone before
they join and beside the composer. Show a message's expiry time on demand.
Suggested copy for a one-day room follows.

> New messages disappear after 24 hours on supported devices. People can
> keep copies. We cannot verify removal from other devices or services.

1. **Agree the policy first.** The owner signs a versioned policy with an
   effective time. Changes apply to new sends only. Time starts on sending,
   including for offline readers. Retries, edits and restores never extend
   the original deadline. Earlier room expiry wins. Define clock uncertainty,
   stale policy and delayed offline sends in shared web and Android vectors.
   Refuse incompatible history, clients or storage in a strict room. Do not
   offer a guarantee on routes whose retention cannot be controlled.
2. **Erase controlled copies.** Enforce before display, push, archive, search,
   export, background sync, reseed and restore. Erase plaintext, ciphertext,
   file keys, indexes, quotes, edits, reactions, previews, voice notes, local
   notifications and queued work. Redact notification bodies from the start.
   Skip durable history, backups, agent mirroring and recording in strict
   rooms unless they can enforce the deadline too. Offline devices must
   purge before use on waking. No reliance on a running foreground timer.
3. **Verify the limits.** Use the earlier expiry on outgoing events. Track
   deletion requests to controlled relays, Wildbloom, Bothy, group storage and
   caches. Distinguish confirmed removals, failed requests and unknowns.
   [NIP-40](https://github.com/nostr-protocol/nips/blob/master/40.md)
   permits retention, and [NIP-09](https://github.com/nostr-protocol/nips/blob/master/09.md)
   is a request. A copied message, an independent screenshot or a recipient's
   backup is outside the sender's control. Never label an expired item
   universally erased or award dial points for an unverified deletion.

Test expiry during a call, while suspended, on an offline phone, after a
clock change, with an old client, after reinstall and from a pre-expiry
backup. A retained relay record must never make a message reappear. Review
recoverable keys and ciphertext separately before claiming cryptographic
erasure. [Conference expiry](protocol.md) and a finite history query alone
do not meet this goal.

## G33 — Open the app and return to a conversation quickly

1. **Baseline.** Instrument launch → usable room list → selected conversation
   painted → composer responds, plus notification → Answer → first speech.
   Separate warm, cold, fresh install, offline and a large restored account.
   Report p50 and p95 across 30 launches per case with device, build, initial
   bytes, CPU time, peak memory and long tasks. Use local aggregate timings.
2. **Shorten the critical path.** Remove duplicate startup work and defer
   unused capture, effects, file and studio code. Paint authorised cached data
   early. Keep ownership, migration, signer, expiry and account isolation
   checks ahead of protected content. Test deep links and cancelled openings.
3. **Hold the gain.** Proposed p95 on the reference phone is under 1 s warm
   and 2.5 s cold to a usable cached conversation. Gate on repeated A/B runs,
   not a splash screen. Report network waits separately. No regression to
   ringing, first speech or the G10 energy budget.

### G10 follow-up — Power with the screen off and between calls

Park metering, stats collection, effects and unused video work when idle.
Keep active background audio, incoming calls, expiry enforcement and delivery
working. Run paired 60-minute screen-off chat, foreground chat, background
voice, camera, sharing and audience trials on GrapheneOS without Google Play
and stock Android. Compare wakeups, CPU, radio traffic, temperature and
energy per hour at fixed brightness and network, with repeated runs in both
orders. Measure desktop idle CPU and wakeups too. A timer count proves the
work removed. It cannot establish battery life.

**Assignment.** Run G31 UI and accessibility at medium effort, G31 media
interop, G33 profiling and G10 lifecycle work at high effort. Give G32 policy,
storage and recovery separate high-effort implementation and independent
review, with the lead resolving cross-client contracts before enabling a
room setting. Use the [same handoff and evidence rules](experience-and-level-11.md#running-a-goal)
as the conference goals.

## Delivery and evidence

The [guest admission preview](guest-admission-preview.md) provides the browser
and desktop review screen, local camera/microphone checks, deliberate request,
cancel/retry and relay connection feedback. It does not establish native parity,
authenticated host availability or unfamiliar-person physical acceptance.

The [closed-room feedback foundation](closed-room-admission-ui.md) distinguishes
approval, grant publication and send failure, preserves pending controls during
new requests and checks the originating room after a decision. Its
[browser receipt](evidence/admission-grant-feedback-2026-10-10.json) includes
delayed/rejected grants, deliberate guest retry, cancellation by navigation and
same-name requests. G17 remains open for the complete admission/authority
journey, native Android and unfamiliar-person physical acceptance.

G9 defines the product shell and remote work journey; G7 fits daily calls into
that workspace, and G8 provides the separate temporary meeting experience.
Prioritise a complete desktop-to-phone journey through project selection,
conversation, task assignment, an approval and a returned result.

G10–G17 are the 9 October roadmap additions. Proposed sequence: measure battery
and capacity first (G10/G12), while designing the admission journey (G17); then
establish call continuity and attributed popouts (G14/G13), finish recording
(G11), and deliver logos and shorter invites (G15/G16). Apply UI polish within
each journey. Measurements may change this order; existing release blockers
retain priority. Re-run performance qualification with the completed gallery,
popouts and recording enabled, since those features change the workload.

The 26 October additions fit the existing phases: audio continuity, lifecycle
and bounded group media in P1 (G7/G10/G12); custody, recovery, history,
notifications and ordinary Nostr qualification in P2 (G1–G3/G18); typed agent
interactions in P3 (G9). Reuse existing components before adding parallel
implementations. Pins/forwarding, public-community discovery, a recovery-master
key schedule and forward-secrecy changes remain separate proposals, not accepted
work from this comparison.

Preserve the existing protocol, archive, search and push dependencies described
in the README. G1 spans those releases; G4 integrates them into an owned deployment.
Investigate G5 and G6 independently so external-service restrictions do not
hold up native messaging improvements.

For each goal, link implementation work and acceptance evidence here as it
lands. Evidence must name revisions, devices, service versions, configuration,
observed results and unresolved limits, using synthetic or consented data with
no credentials or recovery keys. Automated checks, physical-device acceptance
and published availability are separate states. Adding this roadmap does not
change the [current limitations](../README.md#what-does-not-work-yet).
