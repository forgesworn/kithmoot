import { signMlsMove, verifyMlsMove } from '../room-mls-move.js'
import { createHmac } from 'node:crypto'
import { inspectNodeRoomLink } from '@forgesworn/fold-kit/node-room'
import { parseArgs } from 'node:util'
import { readFile, writeFile, mkdir, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { InvitationDeclinedError } from '../invitation.js'
import { nip19 } from 'nostr-tools'
import { sanitiseLightningAddress } from '../donations.js'
import { RoomAgent, DEFAULT_RELAYS } from '../agent.js'
import type { KeeperState, KnockNotice } from '../agent.js'
import { parseKeeperState, serialiseKeeperState } from '../keeper-state.js'
import { parseForwarderRef } from '../descriptor.js'
import type { ForwarderRef } from '../types.js'
import { issueAgentOwnership, normaliseAgentOwnership, verifyAgentOwnership } from '../ownership.js'
import type { AgentOwnership } from '../types.js'
import { localIdentity } from '../identity.js'
import { localPeerCrypt, openInvite } from '../dm.js'
import { ContextFileStore } from './context-store.js'
import { checkIdentity, npubOrHex } from './identity-guard.js'
import { parseRoomLink } from '../link.js'
import { deriveRoom } from '../room.js'
import { chatStreamsOf, type ChatStream, type EpochRoot } from '../chat.js'
import { deriveEpoch } from '../epoch.js'
import { CONTROL_CHANNEL } from '../control.js'
import { ASSIGNMENT_CHANNEL } from '../assignments.js'
import { KINDS } from '../kinds.js'
import { requireRoomEnds } from '../expiration.js'
import { AgentRuntime } from './runtime.js'
import type { Persona } from './runtime.js'
import { AnthropicBrain, OllamaBrain, StdioBrain } from './brains.js'
import type { Brain, Completer } from './brains.js'
import { serveMcp } from './mcp.js'
import { WhisperXTranscriber, FixedTranscriber } from './transcriber.js'
import type { Transcriber } from './transcriber.js'
import { createWeriftFactory } from './webrtc.js'
import type { WeriftFactoryOptions } from './webrtc.js'
import { resolveNodeIceServers } from './ice-resolve.js'
import { isDefaultIceUrls } from '../ice-defaults.js'
import { AgentHost, loadCatalogue } from './host.js'
import { Scribe } from './scribe.js'
import { Nudger, nip17Sender } from './nudge.js'
import type { NudgeStore } from './nudge.js'
import { NostrRelayPool } from '../relay-pool.js'
import { deleteSignedEvents } from '../self-destruct.js'
import { destructDeviceKey, removeRoomFiles, selfDestructOnce } from './self-destruct.js'
import type { RoomFiles } from './self-destruct.js'
import { validateAssignmentActions } from '../assignments.js'
import { STDIO_PROTOCOL } from './stdio-protocol.js'
import { acquireStateLock, StateLockHeldError } from './state-lock.js'
import { groupGrantLedgerPath, groupGrantsFromFlags, movedAsideLedgers, refuseSilentWithdrawal, withdrawnGroupGrants } from './group-grants-config.js'

const USAGE = `kithmoot-agent - be in a KithMoot room without a browser

  kithmoot-agent --stdio-protocol
      Print the JSON-lines interface version and exit without reading identity
      or room configuration, creating files, or connecting to a room.

  kithmoot-agent create --base <https://host/j/> --name <name> [--state <file>] [options]
      Make a room and keep it. Prints the link. Holds the root inviter key, so it
      admits newcomers for as long as it runs; --state persists the room across
      restarts. This is what a room that stays open for days wants. --admin
      names who may remove members, mute them or close the room from the app.
      --ends <time> makes it a conference room that ends then (unix seconds or an
      ISO date, within 30 days). --destruct makes it self-destruct: at its end, or
      when it is closed, every member's agent deletes what it wrote on the relays
      and every file it kept for the room, and the keeper does the same.
      --room-name puts a name on the link; --nudge lets members who signed in
      with a Nostr key ask to be DM'd (NIP-17, from this keeper's key, over the
      room's relays) when there are new messages and they are not in the room.
      --ask-first makes a room whose link only knocks: each newcomer is put
      to the room's admins as a card, and comes in only when one of them
      answers "let in". It needs at least one --admin. A room that lets in
      anyone with its link changes to asking first only from the room, when
      an admin turns on "Ask before letting people in": the keeper then
      retires the old link, rekeys and writes the new link to <file>.link.
      From then on that switch only decides whether knocks are asked about
      or let straight in.

  kithmoot-agent keeper-info --state <file>
      Print a keeper's two public values, and nothing else: its authority key
      (authority <hex>) and its room id (room <hex>), as a storage node's
      --group-keeper line wants them. Never the link, the state or a secret.

  kithmoot-agent keeper-mls --state <file> --room-id <hex> --mls-target <commitment>
      After checking the group and its devices, sign its destination once.
      Keep <file>.mls-move with the keeper backup. Give the printed code to
      members privately. This command never joins, publishes or sends chat.

  kithmoot-agent join <link> --name <name> [options]
      Join the room behind a link, as an ordinary member, and answer that link
      for the next arrival while the delegation lasts. On a link to a room that
      asks first, knock and wait to be let in, for up to --wait <minutes>
      (10 by default); a "not now" stops it. Once let in, the same identity is
      let in again on every restart with no question.

  kithmoot-agent mcp <link> --name <name> [options]
      Join, and serve the room as an MCP server over stdio, so an MCP client is
      the participant. Logs go to stderr.

  kithmoot-agent host <link> --catalogue <dir> [--name <name>] [--state <dir>]
      Join as an agent host: say what agents the catalogue can run, and start
      one into the room when somebody in it clicks "Invite". Each <dir>/<id>.json
      is one agent: {"name", "brain": ollama|anthropic|none, "model", "persona",
      "description", "respond", "listen"}. Hosted agents keep their identity and
      memory under --state (default ~/.kithmoot/host).

  kithmoot-agent scribe <link> --name <name> [--brain ollama|anthropic|none] [options]
      Join listening, transcribe what reaches it, and write minutes into the
      minutes channel: when anybody types !minutes in the chat, and when a call
      ends (media had been in the room and none has been for --call-ends-after).
      A model writes attendees, decisions, actions and open questions; --brain
      none, the default here, writes the transcript grouped by speaker instead,
      so it works with no model at all.

  kithmoot-agent attest --agent <pubkey|npub> (--nsec <key> | --identity <file>) [--label <text>] [--expires <30d|12h|unix>]
      As a principal, say that an agent is yours: prints an ownership proof
      (JSON) signed by your key, to give the agent as --owner-proof. Room
      independent, renewed at most every 30 days; --expires can shorten that.

Options
  --context <file>         Encrypted room context cache; private collections excluded
  --context-server <url>  Enable a Wildbloom/Blossom HTTPS origin; repeatable
  --name <name>            What the room calls this agent (required)
  --zap <address>          A Lightning address (name@host) people can zap to thank
                           whoever runs this agent. Published on the roster entry
                           like the name: self-declared, not verified.
  --owner-proof <file>     This agent's ownership proof, from attest; carried on
                           every roster entry and message so people see whose it is
  --forwarder <json|file>  (create) A forwarder the room may promote to: the line
                           kithmoot-forwarder prints, {"url","pubkey","label"}, or a
                           file holding one or a list. Repeatable. The keeper
                           publishes the room descriptor at start, after every
                           rekey, and for every arrival, so nobody has to from the app.
  --admin <pubkey>         (create) A participant who may act on the room: remove
                           a member, close it, ask somebody to mute. Repeatable;
                           hex or npub. The keeper announces the list, signed.
  --relays <a,b>           Your own relays, comma separated (same as repeated --relay).
                           Used after the room's own, which are always included.
                           With none, a link naming no relays uses ${DEFAULT_RELAYS.join(', ')}.
  --identity <file>        Participant key, hex, created if missing (kept 0600)
  --nsec <nsec|hex>        Participant key, given directly. Visible to anyone on
                           this machine who can run ps; prefer --identity <file>.
  --expect-pubkey <k>      Refuse to start unless the key resolves to this.
                           npub or hex. Use it for any agent whose npub is
                           written down anywhere: --identity mints a fresh
                           key when the file is missing rather than failing,
                           and an agent running as the wrong key looks
                           exactly like one running correctly.
  --forbid-pubkey <k>      Refuse to start if the key resolves to this.
                           Repeatable; npub or hex. This is for PRINCIPALS -
                           a person's key, never an agent's. An agent holding
                           its principal's key can attest that it belongs to
                           itself and approve its own requests, because it is
                           the principal those checks look for.
  --relay <url>            Relay hint; repeatable. Overrides the link's.
  --ice <url>              STUN/TURN url; repeatable. Overrides the link's. With
                           neither this nor the link naming any, this process
                           derives its own from the room's origin (the same
                           /turn endpoint the web app uses), refreshed for a
                           long-running room - see docs/decisions.md.
  --turn-credential <u:p>  Static credentials for every TURN url given.
                           Visible to anyone on this machine who can run ps;
                           prefer KITHMOOT_TURN_CREDENTIAL (below) instead
  --persona <file>         Markdown: the character, put in front of the model
  --memory <dir>           Append everything seen and said to <dir>/log.jsonl
  --brain <kind>           stdio (default) | ollama | anthropic | none
  --model <name>           Model for ollama (required) or anthropic (default claude-opus-5)
  --ollama-url <url>       Default http://127.0.0.1:11434
  --respond <when>         mentions (default) | always
  --dm <who>               (join) Accept private conversations from: owner (default:
                           the principal on --owner-proof, and the room's admins) |
                           anyone | off. Each one is a room of two, opened with the
                           same brain, which answers everything said in it. With
                           --state <dir> they are remembered and reopened on restart.
  --veil-roster <file>     (join) Private Veil roster for a hosted chat meeting.
  --veil-key <file>        (join) Its dedicated private enrolment key in hex or nsec.
  --listen                 Receive audio and write transcripts (needs --whisperx)
  --whisperx <url>         WhisperX server, default http://127.0.0.1:8765
  --language <code>        Force the transcription language
  --fake-transcriber       Write "(speech)" for every utterance; for plumbing checks
  --catalogue <dir>        (host) the agents this host can run
  --call-ends-after <min>  (scribe) minutes without media before the call is over; default 3
  --room-name <name>       (create) what the room is called; rides in the link
  --nudge                  (create) DM members who asked, when they miss messages
  --rekey-every <days>     (create) Turn the room's key over every <days> days (plus
                           up to six hours), when somebody other than the keeper
                           has said something since the last turn. 0, the default,
                           is off. Old app releases show each turn as a line in
                           the room, so leave it off until members have updated.
  --group-node <url>       (create) A group storage node (an https base URL, for example
                           https://files.example.net; http only for a node on this
                           machine, localhost or 127.x) whose grants this
                           keeper signs for every device it admits, sends in the
                           room, renews and revokes. Repeatable (or comma separated
                           in KITHMOOT_GROUP_NODES). Needs --state and --group-bytes.
                           The nodes are also signed into the room, in this order
                           (at most 8, first is preferred): a client that
                           implements group storage keeps the group's files on
                           them: the library (GroupStorage) and the web, desktop
                           and Android apps. Each node enrols this keeper before
                           anyone joins (wildbloomd --group-keeper); the value is
                           written to <state>.enrol. A restart without these
                           flags refuses to start while the room lists nodes (or
                           while <state>.grants names any): give the same flags
                           again, or --group-withdraw. Do not run an older keeper
                           on this state. Experimental. Onion nodes are not
                           supported.
  --group-bytes <n>        (create) The most one device may upload to a group node,
                           in bytes (KITHMOOT_GROUP_BYTES). No default: whoever
                           runs the nodes chooses it.
  --group-reset            (create) Start even though the grant ledger (<state>.grants)
                           is unreadable: move it aside (never deleted), sign a reset
                           at every group node so nothing issued before it stands,
                           then issue fresh grants. Ignored when the ledger reads.
                           A ledger that is missing for a room that already existed
                           needs no flag: the keeper signs that reset on its own. To
                           distrust a ledger that reads, move it aside by hand first.
                           With --group-withdraw, an unreadable ledger is moved aside
                           and the room starts with no grant keeper.
  --group-withdraw         (create) Stop listing the room's group storage nodes: sign
                           an empty list into the room (KITHMOOT_GROUP_WITHDRAW=1).
                           Needs --state; not with --group-node or --group-bytes. Nothing is minted
                           or renewed afterwards, but a removal still revokes at the
                           nodes in <state>.grants, and the empty list is signed
                           again on every start.
  --quiet                  No log lines on stderr

Every option can also come from the environment, for a systemd unit's
EnvironmentFile: KITHMOOT_NAME, KITHMOOT_BASE, KITHMOOT_STATE,
KITHMOOT_IDENTITY, KITHMOOT_RELAYS (comma separated), KITHMOOT_ICE (comma
separated), KITHMOOT_TURN_ENDPOINT (your own TURN credential service, none by default), KITHMOOT_ADMINS (comma separated), KITHMOOT_PERSONA,
KITHMOOT_MEMORY, KITHMOOT_BRAIN, KITHMOOT_MODEL, KITHMOOT_WHISPERX,
KITHMOOT_LANGUAGE, KITHMOOT_CALL_ENDS_AFTER, KITHMOOT_OWNER_PROOF,
KITHMOOT_FORWARDER (JSON, or a file path), KITHMOOT_LINK, KITHMOOT_ROOM_NAME,
KITHMOOT_NUDGE (1 to turn it on), KITHMOOT_DESTRUCT (1 to turn it on), KITHMOOT_REKEY_EVERY (days),
KITHMOOT_ASK_FIRST (1 to turn it on), KITHMOOT_WAIT (minutes),
KITHMOOT_GROUP_NODES (comma separated), KITHMOOT_GROUP_BYTES, KITHMOOT_GROUP_RESET (1 to turn it on), KITHMOOT_GROUP_WITHDRAW (1 to turn it on),
KITHMOOT_TURN_CREDENTIAL (user:pass). A flag wins over the environment. With --state, the room link is also written
beside the state file as <state>.link, readable by the keeper's user only.

A keeper with group nodes keeps what it has signed and what it has yet to
deliver in <state>.grants (private, replaced whole, never logged), under the
same lock. Without --group-node nothing about group storage runs.

A keeper with --state holds <state>.lock while it runs, so two keepers
cannot share one state file (each would rekey the room its own way). The
lock names the process and host; a second keeper refuses to start and says
which process holds it. A lock left by a keeper that was killed is taken
over when that process is no longer running on this host, or the machine
has rebooted since. A lock from another host is never taken over: delete it
by hand once you are sure no keeper is running there.

A keeper records the room's epoch, who has been removed and who asked to be
nudged in its state, so a restart reopens the same room in the same epoch,
keeps refusing the same people and keeps nudging the ones who asked. It also
records when the epoch began, the room's last month of epoch secrets (so a
newcomer is still handed them after a restart) and the devices seen in that
month (which a scheduled rekey is also sealed to). A
closed room is not reopened: delete the state to make a new one. After a
removal a v1 link that carried the room secret is dead, and the keeper
prints the current link again.
`

/** `KITHMOOT_<NAME>` from the environment, or undefined. */
function env(name: string): string | undefined {
  const value = process.env[`KITHMOOT_${name}`]
  return value === undefined || value === '' ? undefined : value
}

function envList(name: string): string[] {
  return (env(name) ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

/** `KITHMOOT_<NAME>=1` (or true, yes, on) turns a switch on. */
function envFlag(name: string): boolean {
  const value = env(name)?.trim().toLowerCase()
  return value !== undefined && ['1', 'true', 'yes', 'on'].includes(value)
}

interface Common {
  name: string
  identity?: string
  nsec?: string
  relays: string[]
  ice: string[]
  turnCredential?: string
  persona?: string
  memory?: string
  brain: string
  model?: string
  ollamaUrl?: string
  respond: 'mentions' | 'always'
  listen: boolean
  whisperx?: string
  language?: string
  fakeTranscriber: boolean
  callEndsAfter?: string
  ownerProof?: string
  zap?: string
  expectPubkey?: string
  forbidPubkey: string[]
  quiet: boolean
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  if (argv.length === 1 && argv[0] === '--stdio-protocol') {
    process.stdout.write(JSON.stringify(STDIO_PROTOCOL) + '\n')
    return
  }
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      base: { type: 'string' },
      state: { type: 'string' },
      'room-id': { type: 'string' },
      'mls-target': { type: 'string' },
      name: { type: 'string' },
      admin: { type: 'string', multiple: true },
      forwarder: { type: 'string', multiple: true },
      identity: { type: 'string' },
      'veil-roster': { type: 'string' },
      'veil-key': { type: 'string' },
      context: { type: 'string' },
      'context-server': { type: 'string', multiple: true },
      nsec: { type: 'string' },
      relay: { type: 'string', multiple: true },
      relays: { type: 'string' },
      ice: { type: 'string', multiple: true },
      'turn-credential': { type: 'string' },
      persona: { type: 'string' },
      memory: { type: 'string' },
      brain: { type: 'string' },
      model: { type: 'string' },
      'ollama-url': { type: 'string' },
      respond: { type: 'string', default: 'mentions' },
      dm: { type: 'string' },
      listen: { type: 'boolean', default: false },
      whisperx: { type: 'string' },
      language: { type: 'string' },
      'fake-transcriber': { type: 'boolean', default: false },
      catalogue: { type: 'string' },
      'call-ends-after': { type: 'string' },
      'room-name': { type: 'string' },
      ends: { type: 'string' },
      destruct: { type: 'boolean', default: false },
      nudge: { type: 'boolean', default: false },
      'ask-first': { type: 'boolean', default: false },
      wait: { type: 'string' },
      'rekey-every': { type: 'string' },
      'group-node': { type: 'string', multiple: true },
      'group-bytes': { type: 'string' },
      'group-reset': { type: 'boolean', default: false },
      'group-withdraw': { type: 'boolean', default: false },
      'owner-proof': { type: 'string' },
      zap: { type: 'string' },
      'expect-pubkey': { type: 'string' },
      'forbid-pubkey': { type: 'string', multiple: true },
      agent: { type: 'string' },
      label: { type: 'string' },
      expires: { type: 'string' },
      quiet: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  })
  const command = positionals[0]
  if (values.help || !command || !['create', 'join', 'mcp', 'host', 'scribe', 'attest', 'keeper-info', 'keeper-mls'].includes(command)) {
    process.stderr.write(USAGE)
    process.exitCode = command ? 2 : 0
    return
  }
  if (command === 'attest') {
    await attest({ agent: values.agent, nsec: values.nsec, identity: values.identity ?? env('IDENTITY'), label: values.label, expires: values.expires })
    return
  }
  if (command === 'keeper-mls') {
    const path = values.state, room = values['room-id'], target = values['mls-target']
    if (!path || !room || !target || !/^[a-f0-9]{64}$/.test(target)) fail('Specify --state, --room-id and the verified --mls-target')
    const state = await loadKeeperState(path)
    if (!state) fail('No keeper state there')
    const source = deriveRoom(state.secret)
    try {
      if (source.roomId !== room) fail('Room does not match this keeper')
      // A different invocation may win the race. Only return a code after
      // reading and verifying the exclusive file, including on retry.
      const file = path + '.mls-move'
      try {
        await writeFile(file, signMlsMove(room, target, state.inviterSk), { flag: 'wx', mode: 0o600 })
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      }
      const code = await readFile(file, 'utf8')
      if (verifyMlsMove(room, getPublicKey(state.inviterSk), code) !== target) fail('The saved move differs or is unreadable')
      process.stdout.write(code + '\n')
    } finally { state.inviterSk.fill(0); state.secret.fill(0); source.roomKey.fill(0) }
    return
  }
  if (command === 'keeper-info') {
    await keeperInfo(values.state ?? env('STATE'))
    return
  }
  const name = values.name ?? env('NAME') ?? (command === 'host' ? 'Agent host' : undefined)
  if (!name) fail('--name is required')
  if (values.respond !== 'mentions' && values.respond !== 'always') fail('--respond must be mentions or always')
  const dmMode = values.dm ?? env('DM') ?? 'owner'
  if (dmMode !== 'owner' && dmMode !== 'anyone' && dmMode !== 'off') fail('--dm must be owner, anyone or off')

  const relays = [...(values.relay ?? []), ...(values.relays ? values.relays.split(',') : [])].map((s) => s.trim()).filter(Boolean)
  const common: Common = {
    name,
    identity: values.identity ?? env('IDENTITY'),
    nsec: values.nsec,
    relays: relays.length ? relays : envList('RELAYS'),
    ice: values.ice?.length ? values.ice : envList('ICE'),
    turnCredential: values['turn-credential'] ?? env('TURN_CREDENTIAL'),
    persona: values.persona ?? env('PERSONA'),
    memory: values.memory ?? env('MEMORY'),
    // A scribe with no model still works, so none is its default; a joiner
    // with no brain named is a pipe.
    brain: command === 'mcp' || command === 'host' ? 'none' : (values.brain ?? env('BRAIN') ?? (command === 'scribe' ? 'none' : 'stdio')),
    model: values.model ?? env('MODEL'),
    ollamaUrl: values['ollama-url'],
    respond: values.respond,
    // A scribe that cannot hear has nothing to write.
    listen: values.listen || command === 'scribe',
    whisperx: values.whisperx ?? env('WHISPERX'),
    language: values.language ?? env('LANGUAGE'),
    fakeTranscriber: values['fake-transcriber'],
    callEndsAfter: values['call-ends-after'] ?? env('CALL_ENDS_AFTER'),
    ownerProof: values['owner-proof'] ?? env('OWNER_PROOF'),
    // Checked here, before anything is opened, but only for the commands
    // that publish a roster entry: a stray KITHMOOT_ZAP must not stop
    // attest or any other subcommand that never carries one.
    zap: ['create', 'join', 'mcp', 'scribe', 'host'].includes(command ?? '') ? zapOption(values.zap ?? env('ZAP')) : undefined,
    expectPubkey: values['expect-pubkey'] ?? env('EXPECT_PUBKEY'),
    forbidPubkey: [...(values['forbid-pubkey'] ?? []), ...envList('FORBID_PUBKEY')],
    quiet: values.quiet,
  }
  // Refused before joining, so a mistyped flag does not leave a ghost in
  // the roster for the whole presence timeout.
  if (command === 'scribe' && !['ollama', 'anthropic', 'none'].includes(common.brain)) {
    fail(`a scribe is written by ollama, anthropic or none, not ${common.brain}`)
  }
  const base = values.base ?? env('BASE')
  const statePath = values.state ?? env('STATE')
  const roomName = values['room-name'] ?? env('ROOM_NAME')
  const nudge = values.nudge || envFlag('NUDGE')
  const askFirstFlag = values['ask-first'] || envFlag('ASK_FIRST')
  if (askFirstFlag && command !== 'create') fail('--ask-first is for create: it is how the room is made')
  if (askFirstFlag && values.ends !== undefined) fail('A room that asks first cannot be a conference room yet: drop --ends or --ask-first.')
  const adminArgs = [...(values.admin ?? []), ...envList('ADMINS')]
  if (askFirstFlag && !adminArgs.length) fail('An ask-first room needs at least one --admin to let people in.')
  const waitMinutes = command === 'create' ? 10 : knockWait(values.wait ?? env('WAIT'))
  const rekeyEveryDays = rekeyEvery(values['rekey-every'] ?? env('REKEY_EVERY'))
  const log = common.quiet ? () => {} : (line: string) => process.stderr.write(`[kithmoot-agent] ${line}\n`)
  // Group storage nodes, refused here when the flags cannot work, before a lock is taken or a relay dialled.
  let groupGrants: ReturnType<typeof groupGrantsFromFlags>
  const groupWithdraw = values['group-withdraw'] || envFlag('GROUP_WITHDRAW')
  try {
    groupGrants = groupGrantsFromFlags({
      nodes: [...(values['group-node'] ?? []), ...envList('GROUP_NODES')].flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean),
      bytes: values['group-bytes'] ?? env('GROUP_BYTES'),
      reset: values['group-reset'] || envFlag('GROUP_RESET'),
      withdraw: groupWithdraw,
      command, statePath, log,
    })
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err))
  }

  // One keeper per state file, taken before anything else is read or
  // written: two would each rekey the room their own way. Released on any
  // exit short of being killed; see state-lock.ts for a lock left behind.
  let lockRelease: (() => void) | undefined
  if (command === 'create' && statePath) {
    try {
      const lock = acquireStateLock(statePath)
      lockRelease = () => lock.release()
      process.once('exit', () => lock.release())
    } catch (err) {
      if (err instanceof StateLockHeldError) fail(err.message)
      throw err
    }
  }

  const participantSk = await participantKey(common, log)
  const identity = localIdentity(participantSk)

  // Said out loud on every start, and checked before anything joins a room
  // or signs a single event. An agent that has silently come up as the wrong
  // key is indistinguishable from a working one until somebody asks it in
  // chat what its own npub is - and it will answer wrongly and with
  // confidence, because nothing ever told it otherwise.
  log(`identity ${npubOrHex(identity.pubkey)}`)
  try {
    checkIdentity({ pubkey: identity.pubkey, expect: common.expectPubkey, forbid: common.forbidPubkey })
  } catch (err) {
    fail((err as Error).message)
  }
  const owner = common.ownerProof ? await loadOwnerProof(common.ownerProof, identity.pubkey) : undefined
  const persona = await loadPersona(common)
  const turn = common.turnCredential ? splitCredential(common.turnCredential) : undefined
  if (values['turn-credential']) {
    // Same exposure as --nsec: the credential is in argv for as long as the
    // process runs, readable by anyone on this machine who can run ps.
    log('--turn-credential puts the credential on the command line, where anyone on this machine who can run ps can read it. Prefer KITHMOOT_TURN_CREDENTIAL instead.')
  }

  // Everything this process keeps for a room, so a self-destructing room can
  // take it with it. A shared --memory directory loses its log.jsonl whole.
  const keptFiles = (room?: { roomId: string }): RoomFiles => ({
    files: [
      ...(command === 'create' && statePath ? [statePath, `${statePath}.link`, `${statePath}.enrol`, `${statePath}.lock`, groupGrantLedgerPath(statePath), ...movedAsideLedgers(statePath)] : []),
      ...(command === 'join' && statePath ? [join(statePath, 'private.json')] : []),
      ...(common.memory ? [join(common.memory, 'log.jsonl')] : []),
      ...(values.context ? [values.context, `${values.context}.lock`] : []),
    ],
    dirs: room ? [join(common.memory ?? join(homedir(), '.kithmoot', 'agents', identity.pubkey), 'assignments', room.roomId)] : [],
  })

  // Cleared when a self-destructing room is being wiped, so no late state
  // write brings the file back.
  let keeperWrites = true
  let agent: RoomAgent
  if (command === 'create') {
    if (!base) fail('--base is required: where the app is served, e.g. https://kithmoot.example/j/')
    let state = statePath ? await loadKeeperState(statePath) : undefined
    const destruct = values.destruct || envFlag('DESTRUCT') || state?.destruct === true
    if (destruct && state && !state.destruct) state = { ...state, destruct: true }
    // A room that self-destructed while this keeper was down: the end passed
    // or an admin closed it. Nothing joins; what it kept is asked off the
    // relays and thrown away, and the keeper does not start.
    if (state?.destruct && (state.closed || (state.endsAt !== undefined && Math.floor(Date.now() / 1000) >= state.endsAt))) {
      await wipeStaleKeeper(state, { statePath: statePath!, relays: common.relays.length ? common.relays : [...DEFAULT_RELAYS], identitySk: participantSk, files: keptFiles({ roomId: deriveRoom(state.secret).roomId }), log })
      lockRelease?.()
      fail(`${statePath}: this room self-destructed; what this keeper kept for it is gone`)
    }
    if (state?.closed) fail(`${statePath}: this room was closed. Delete the state file to make a new one.`)
    if (askFirstFlag && state && !state.askFirst) fail(`${statePath}: This room lets in anyone with its link. Recreate it, or wait for the switch (P7).`)
    const askFirst = askFirstFlag || state?.askFirst === true
    if (askFirst && !adminArgs.length) fail('An ask-first room needs at least one --admin to let people in.')
    // A room that already withdrew its storage nodes goes on revoking at the nodes its ledger names, with no flags needed.
    if (!groupGrants && state?.storage?.length === 0 && statePath) groupGrants = withdrawnGroupGrants(statePath, log)
    // No flags, and a state that does not say what the room lists (an older keeper dropped it, or the room ran with nodes under S4): its ledger decides.
    if (!groupGrants && !groupWithdraw && statePath) {
      try { await refuseSilentWithdrawal(statePath, state) } catch (err) { fail(err instanceof Error ? err.message : String(err)) }
    }
    const admins = adminArgs.map(adminPubkey)
    const forwarders = await forwarderRefs([...(values.forwarder ?? []), ...(env('FORWARDER') ? [env('FORWARDER')!] : [])])
    const factory = common.listen ? await createWeriftFactory(iceFactoryOptions(common.ice, new URL(base).origin, turn)) : undefined
    const endsAt = values.ends !== undefined ? roomEnd(values.ends) : undefined
    agent = await RoomAgent.create({
      base,
      ...(endsAt !== undefined ? { endsAt } : {}),
      ...(destruct ? { destruct: true } : {}),
      // A room that self-destructs is kept by one device key however often
      // this keeper restarts, so every restart can still ask for everything
      // it ever signed to be deleted.
      ...(destruct ? { deviceKeyForRoom: (roomId: string) => destructDeviceKey(participantSk, roomId) } : {}),
      roomName,
      name: common.name,
      zap: common.zap,
      identity,
      relays: common.relays.length ? common.relays : undefined,
      iceUrls: common.ice,
      factory,
      state,
      owner,
      admins,
      forwarders,
      rekeyEverySeconds: Math.round(rekeyEveryDays * 86_400),
      ...(groupGrants ? { groupGrants } : {}),
      ...(groupWithdraw ? { groupWithdraw: true as const } : {}),
      ...(askFirst ? { askFirst: true as const } : {}),
      onState: statePath ? (next) => (keeperWrites ? saveKeeperState(statePath, next) : undefined) : undefined,
    })
    if (statePath) {
      if ((!state || (destruct && !state.destruct)) && agent.keeperState) await saveKeeperState(statePath, agent.keeperState)
      // The link beside the state, so an operator can `cat` it rather than
      // dig it out of a log. Same mode as the state: it is a capability.
      await writeFile(`${statePath}.link`, agent.url + '\n', { mode: 0o600 })
    }
    const epoch = agent.session.epoch
    log(
      statePath
        ? `room ${agent.roomId.slice(0, 8)} open${state ? ' again' : ''}${epoch ? `, epoch ${epoch}` : ''}. link written to ${statePath}.link`
        : `room ${agent.roomId.slice(0, 8)} open${epoch ? `, epoch ${epoch}` : ''}. link: ${agent.url}`,
    )
    if (admins.length) log(`admins: ${admins.map((a) => a.slice(0, 8)).join(', ')}`)
    else log('no admins: only this process can remove a member or close the room')
    if (agent.keeperState?.askFirst) {
      log(agent.keeperState.asking === false
        ? `room ${agent.roomId.slice(0, 8)} lets people in on its link without asking: an admin switched asking off`
        : `room ${agent.roomId.slice(0, 8)} asks before letting people in${askFirstFlag ? '' : ' (its state says so)'}`)
    }
    agent.onKnock((notice) => log(knockLine(notice)))
    agent.onAskFirst((notice) => {
      const by = notice.by ? ` by ${notice.by.slice(0, 8)}` : ''
      if (notice.refused) { log(`ask first ${notice.on ? 'on' : 'off'}${by}: refused, ${notice.refused}`); return }
      if (!notice.changed) return
      if (notice.converted) {
        // The new link, written where the old one was: the old one is retired.
        if (statePath) void writeFile(`${statePath}.link`, agent.url + '\n', { mode: 0o600 }).catch(() => log(`could not write ${statePath}.link`))
        log(`room ${agent.roomId.slice(0, 8)} now asks before letting people in${by}; its old link is retired.` +
          (statePath ? ` link written to ${statePath}.link` : ` link: ${agent.url}`))
        return
      }
      log(notice.on ? `room ${agent.roomId.slice(0, 8)} asks before letting people in again${by}` : `room ${agent.roomId.slice(0, 8)} lets people in without asking${by}`)
    })
    if (groupGrants?.withdrawn) {
      log(`group storage: the room lists no storage nodes; no grant is minted or renewed, and a removal still revokes at the nodes in ${groupGrantLedgerPath(statePath!)}`)
    } else if (groupGrants) {
      log(`group storage: grants signed for ${groupGrants.nodes.length} node${groupGrants.nodes.length === 1 ? '' : 's'} (${groupGrants.nodes.map((n) => new URL(n).hostname).join(', ')}), up to ${groupGrants.bytes} bytes per device; ledger ${groupGrantLedgerPath(statePath!)}`)
      // What each node's operator enrols, before anyone joins: a node that refuses this keeper as not enrolled is
      // signed for no more until a daily probe. It names the room, so it goes beside the state like the link, not in
      // the log; it holds only the room's public authority key and its id.
      const authority = agent.link.invitation?.inviter
      if (authority && statePath) {
        await writeFile(`${statePath}.enrol`, `--group-keeper ${authority}:<group ceiling bytes>:${agent.roomId}\n`, { mode: 0o600 })
        log(`group storage: what each node enrols for this room is written to ${statePath}.enrol`)
      }
    }
    for (const f of forwarders) log(`forwarder: ${f.url}${f.pubkey ? ` (${f.pubkey.slice(0, 8)})` : ''}${f.label ? ` ${f.label}` : ''}, in the room descriptor`)
    log(
      rekeyEveryDays > 0
        ? `scheduled rekeys: every ${rekeyEveryDays} day${rekeyEveryDays === 1 ? '' : 's'} (plus up to six hours), when somebody has spoken since the last`
        : 'scheduled rekeys: off (--rekey-every <days> to turn them on)',
    )
    agent.onEpoch((notice) => {
      const who = notice.removed.map((p) => p.slice(0, 8)).join(', ')
      log(
        `epoch ${notice.epoch}${notice.scheduled ? ' (scheduled)' : ''}${who ? `: removed ${who}` : ''}${notice.by ? ` by ${notice.by.slice(0, 8)}` : ''}` +
          (statePath ? `. link written to ${statePath}.link` : `. link: ${agent.url}`),
      )
    })
  } else {
    const link = positionals[1] ?? env('LINK')
    if (!link) fail(`${command} needs a link`)
    const hosted = inspectNodeRoomLink(link, Math.floor(Date.now() / 1000))
    if (hosted && common.listen) fail('Hosted bots currently support chat. Remove --listen.')
    const iceUrls = common.ice.length ? common.ice : hosted ? [] : parseRoomLink(link).iceUrls
    let veil: NonNullable<import('../agent-node-admission.js').AgentNodeOptions['veil']> | undefined
    if (values['veil-roster'] || values['veil-key']) {
      if (hosted?.state !== 'open' || !values['veil-roster'] || !values['veil-key']) fail('Provide both Veil files for an open hosted meeting.')
      const roster = await readFile(values['veil-roster'], 'utf8')
      const key = (await readFile(values['veil-key'], 'utf8')).trim()
      if (roster.length > 16384 || !/^(?:[a-f0-9]{64}|nsec1[a-z0-9]{58})$/.test(key)) fail('Use the organiser’s roster and a private Veil enrolment key.')
      let enrolmentKey: Uint8Array
      try {
        const decoded = key.startsWith('nsec1') ? nip19.decode(key) : undefined
        if (decoded && decoded.type !== 'nsec') throw Error('Invalid key type')
        enrolmentKey = decoded?.data ?? hexToBytes(key)
      } catch { fail('Use a private Veil enrolment key.') }
      try { veil = { ...JSON.parse(roster), key: enrolmentKey } }
      catch { enrolmentKey.fill(0); fail('Use the organiser’s private Veil roster.') }
    }
    const factory = common.listen ? await createWeriftFactory(iceFactoryOptions(iceUrls, new URL(link).origin, turn)) : undefined
    log('joining…')
    const asksFirst = !hosted && parseRoomLink(link).invitation?.ownerApprovedRoom !== undefined
    const waitUntil = Date.now() + waitMinutes * 60_000
    const joinOnce = () => RoomAgent.join({
      link,
      name: common.name,
      zap: common.zap,
      identity,
      relays: common.relays.length ? common.relays : undefined,
      factory,
      owner,
      ...(hosted ? {
        deviceKeyForRoom: (room: string) => createHmac('sha256', participantSk).update('kithmoot-bot-node-device-v1:').update(room).digest(),
        nodeOptions: { veil },
      } : {}),
    })
    try {
      if (asksFirst) log('this room asks first: waiting for an admin to let this agent in')
      for (;;) {
        try {
          agent = await joinOnce()
          break
        } catch (err) {
          // Nobody answered this knock: knock again, until --wait runs out.
          // A "not now", a retired link or anything else stops here.
          if (!asksFirst || !/not answering this invitation/.test((err as Error).message) || Date.now() >= waitUntil) throw err
          log('waiting for an admin to let this agent in')
        }
      }
    } catch (err) {
      // A self-destructing room that is already over: nothing to join, and
      // whatever this agent kept for it from before goes.
      if ((err as { destruct?: boolean }).destruct === true) {
        await removeRoomFiles(keptFiles())
        fail('this room self-destructed; what this agent kept for it is gone')
      }
      if (err instanceof InvitationDeclinedError) fail('an admin answered "not now": this agent was not let in')
      if (asksFirst && /not answering this invitation/.test((err as Error).message)) fail(`nobody let this agent in within ${waitMinutes} minute${waitMinutes === 1 ? '' : 's'}`)
      throw err
    } finally { veil?.key.fill(0) }
    log(`joined room ${agent.roomId.slice(0, 8)} as ${agent.participant.slice(0, 8)}${agent.hosting ? ', answering the link' : ''}${agent.session.epoch ? `, epoch ${agent.session.epoch}` : ''}`)
    agent.onEpoch((notice) => {
      const who = notice.removed.map((p) => p.slice(0, 8)).join(', ')
      log(`epoch ${notice.epoch}${who ? `: removed ${who}` : ''}${notice.by ? ` by ${notice.by.slice(0, 8)}` : ''}`)
    })
  }

  const context = values.context ? new ContextFileStore(values.context, { identity: { ...identity, ...localPeerCrypt(participantSk) }, room: agent.roomId, servers: values['context-server'] }) : undefined
  const runtime = new AgentRuntime(agent, { persona, memoryDir: common.memory, context }).start()
  // Assignments are for an agent that can act, or one an operator has handed
  // an action catalogue. A keeper with no brain answers none, and must not
  // go writing under a home directory its unit keeps read-only: on the box
  // that EACCES took every room down with it.
  const assignmentEnv = process.env.KITHMOOT_ASSIGNMENT_ACTIONS
  if (common.brain !== 'none' || assignmentEnv !== undefined) {
    const assignmentActions = validateAssignmentActions(JSON.parse(assignmentEnv ?? '[]'))
    if (!assignmentActions) throw new Error('KITHMOOT_ASSIGNMENT_ACTIONS is not a valid action catalogue')
    await runtime.enableAssignments(join(common.memory ?? join(homedir(), '.kithmoot', 'agents', agent.participant), 'assignments', agent.roomId), assignmentActions)
  }

  // The keeper nudges members who asked. Only a keeper: a joiner is not
  // the room's availability, and two nudgers would be two DMs.
  let nudger: Nudger | undefined
  let nudgePool: NostrRelayPool | undefined
  if (nudge && command === 'create') {
    nudgePool = new NostrRelayPool(agent.relays)
    nudger = new Nudger({
      agent,
      send: nip17Sender(participantSk, nudgePool),
      store: keeperNudgeStore(agent),
      roomName,
      log,
    })
    await nudger.start()
    log(`nudging: members who ask are DM'd once an hour at most when they miss messages${statePath ? '' : ' (no --state, so who asked is forgotten on restart)'}`)
  } else if (nudge) {
    log('--nudge only means something to a keeper (create); ignored')
  }
  if (rekeyEveryDays > 0 && command !== 'create') log('--rekey-every only means something to a keeper (create); ignored')

  if (common.listen) {
    const transcriber: Transcriber = common.fakeTranscriber
      ? new FixedTranscriber()
      : new WhisperXTranscriber({ endpoint: common.whisperx, language: common.language })
    runtime.listen(transcriber, { onError: (err) => log(`transcription: ${err instanceof Error ? err.message : String(err)}`) })
    log('listening: what reaches this agent is transcribed into the transcript channel')
  }

  // Private conversations. A person in the room asks for a word in private
  // by sending an invitation sealed to this agent; the agent opens the
  // room of two beside the room it was given, with the same persona and a
  // brain of its own that answers everything, because in a room of two
  // there is nobody else it could be talking to. Only for `join`: a
  // keeper, a host and a scribe are the room's furniture, not somebody's
  // agent, and an MCP client's runtime is the one room it was pointed at.
  //
  // Remembered under --state (a directory, for join) as private.json, so a
  // restarted agent is back in every conversation it accepted rather than
  // silently gone from them.
  const privateRooms = new Map<string, AgentRuntime>()
  if (command === 'join' && dmMode !== 'off') {
    if (common.brain === 'stdio') log('private conversations need --brain ollama or anthropic; stdio is one room only')
    else {
      const crypt = localPeerCrypt(participantSk)
      const privateFile = statePath ? join(statePath, 'private.json') : undefined
      const remembered: Record<string, { link: string; from: string; name?: string }> = privateFile ? await readPrivateRooms(privateFile) : {}
      // The display name a person or an invitation chose is deliberately not
      // a parameter here: a log is a different, longer-lived audience than
      // the terminal a person is watching, and it needs only enough of the
      // key to tell one conversation from another - never who it is with.
      const openPrivateRoom = async (room: string, link: string, from: string): Promise<void> => {
        if (privateRooms.has(room)) return
        const dm = await RoomAgent.join({ link, name: common.name, identity, relays: common.relays.length ? common.relays : undefined, owner })
        const dmRuntime = new AgentRuntime(dm, { persona, memoryDir: common.memory }).start()
        privateRooms.set(room, dmRuntime)
        const brain = makeBrain({ ...common, respond: 'always' }, log)
        if (brain) await brain.start(dmRuntime)
        log(`private conversation with ${from.slice(0, 8)} open (room ${dm.roomId.slice(0, 8)})`)
        const forget = () => {
          void dmRuntime.close()
          privateRooms.delete(room)
          delete remembered[room]
          if (privateFile) void writePrivateRooms(privateFile, remembered)
        }
        dm.onRemoved(forget)
        dm.onClosed(forget)
      }
      for (const [room, entry] of Object.entries(remembered)) {
        openPrivateRoom(room, entry.link, entry.from).catch((err) => log(`private conversation ${room.slice(0, 8)} could not be reopened: ${err instanceof Error ? err.message : String(err)}`))
      }
      agent.onInvite((invitation) => {
        void (async () => {
          const from = invitation.from
          const allowed = dmMode === 'anyone' || (owner !== undefined && owner.principal === from) || agent.admins.includes(from)
          if (!allowed) { log(`private conversation from ${from.slice(0, 8)} declined: not the owner or an admin (--dm anyone to accept)`); return }
          if (privateRooms.has(invitation.room)) return
          const link = await openInvite(invitation.invite, { self: agent.participant, sender: from, crypt })
          if (!link) { log(`private conversation from ${from.slice(0, 8)}: could not open the invitation`); return }
          await openPrivateRoom(invitation.room, link, from)
          remembered[invitation.room] = { link, from, ...(invitation.name ? { name: invitation.name } : {}) }
          if (privateFile) await writePrivateRooms(privateFile, remembered)
        })().catch((err) => log(`private conversation from ${invitation.from.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`))
      })
      log(`private conversations: ${dmMode === 'anyone' ? 'anyone in the room' : 'the owner and admins'} may start one${privateFile ? `, remembered in ${privateFile}` : ' (no --state, so forgotten on restart)'}`)
    }
  }

  let hostStop: (() => Promise<void>) | undefined
  const stop = () => {
    log('leaving')
    nudger?.stop()
    nudgePool?.close()
    // The farewell is the last thing out, and the process waits for it:
    // exiting first leaves a tile on everybody's screen for the whole
    // presence timeout. Bounded, because a relay that never answers must
    // not keep a process that was told to stop alive.
    const bound = new Promise<void>((resolve) => setTimeout(resolve, 3_000).unref())
    const closing = Promise.all([runtime.close(), ...[...privateRooms.values()].map((r) => r.close())])
    void Promise.race([closing, bound]).then(() => process.exit(0))
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  // A room that self-destructs: when it ends (its time, or its keeper closing
  // it with the flag) this agent deletes what it signed, forgets the room's
  // files and exits. The keeper closes the room itself at its end.
  const selfDestruct = selfDestructOnce({
    agent,
    log,
    stop: async () => {
      keeperWrites = false
      nudger?.stop()
      nudgePool?.close()
      await Promise.all([runtime.close(), ...[...privateRooms.values()].map((r) => r.close()), hostStop?.()])
      await keeperStateFlush()
    },
    files: () => keptFiles(agent),
    done: () => lockRelease?.(),
  })
  const destructAndExit = (why: string) => { void selfDestruct(why).finally(() => process.exit(0)) }
  agent.onEnded(() => destructAndExit('its end has come'))
  // Removed, or the room closed under this agent: there is nothing left to
  // be in. A keeper closing its own room ends the same way, and its state
  // file already says closed, so a supervisor's restart makes no new room.
  agent.onApprovalIgnored((ignored) => log(`approval ${ignored.id.startsWith('knock-') ? `knock ${ignored.id.slice(6, 14)}` : ignored.id}: ignored "${ignored.verdict}" from ${ignored.by.slice(0, 8)} (${ignored.reason})`))
  agent.onRemoved((notice) => {
    log(`removed from the room${notice.by ? ` by ${notice.by.slice(0, 8)}` : ''}`)
    stop()
  })
  agent.onClosed((notice) => {
    if (notice.destruct || agent.destruct) {
      log(`the room was closed${notice.by ? ` by ${notice.by.slice(0, 8)}` : ''}`)
      destructAndExit('closed')
      return
    }
    log(`the room was closed${notice.by ? ` by ${notice.by.slice(0, 8)}` : ''}`)
    stop()
  })

  if (command === 'mcp') {
    await serveMcp(runtime, { name: `kithmoot:${common.name}` })
    log('mcp server ready on stdio')
    return
  }

  if (command === 'scribe') {
    const completer = makeCompleter(common, log)
    const after = Number(common.callEndsAfter ?? 3)
    if (!Number.isFinite(after) || after <= 0) fail('--call-ends-after must be a number of minutes')
    const scribe = new Scribe(runtime, { completer, callEndsAfterMs: after * 60_000, log })
    await scribe.start()
    log(
      `scribe: minutes on !minutes and ${after} minute${after === 1 ? '' : 's'} after the last media leaves, ${
        completer ? `written by ${common.brain}` : 'as the transcript grouped by speaker (no model)'
      }`,
    )
    return
  }

  if (command === 'host') {
    const dir = values.catalogue ?? env('CATALOGUE')
    if (!dir) fail('host needs --catalogue <dir>')
    const catalogue = await loadCatalogue(dir)
    if (catalogue.length === 0) fail(`${dir}: no <id>.json agents in it`)
    const host = new AgentHost({
      agent,
      catalogue,
      stateDir: statePath ?? join(homedir(), '.kithmoot', 'host'),
      log,
    })
    await host.start()
    log(`hosting ${catalogue.map((c) => c.name).join(', ')}`)
    hostStop = () => host.stop()
    process.once('SIGINT', () => void host.stop())
    process.once('SIGTERM', () => void host.stop())
    return
  }

  const brain = makeBrain(common, log)
  if (brain) await brain.start(runtime)
  else log('no brain: in the room, saying nothing')
}

/** The private conversations a joined agent has accepted, by room id. A
 *  link is a room key, so the file is the agent's alone: mode 0600. */
async function readPrivateRooms(file: string): Promise<Record<string, { link: string; from: string; name?: string }>> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as { rooms?: Record<string, { link: string; from: string; name?: string }> }
    return parsed.rooms ?? {}
  } catch {
    return {}
  }
}

async function writePrivateRooms(file: string, rooms: Record<string, { link: string; from: string; name?: string }>): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify({ rooms }, null, 2) + '\n', { mode: 0o600 })
}

/** `--ends`: unix seconds or a date, within what a room may last. */
function roomEnd(text: string): number {
  const seconds = /^\d+$/.test(text.trim()) ? Number(text) : Math.floor(Date.parse(text) / 1000)
  try {
    return requireRoomEnds(seconds, Math.floor(Date.now() / 1000))
  } catch (err) {
    return fail(`--ends: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** Wait for every keeper state write asked for so far. */
const keeperStateFlush = (): Promise<void> => keeperStateWrites.catch(() => {})

/** The chat streams a keeper's state can name: every channel it knew, in
 *  epoch 0, its current epoch and the left epochs it kept. */
function keeperChatStreams(state: KeeperState): ChatStream[] {
  const room = deriveRoom(state.secret)
  const roots: EpochRoot[] = [{ id: room.roomId, key: room.roomKey }]
  if (state.epoch && state.epochSecret) {
    const keys = deriveEpoch({ epoch: state.epoch, secret: state.epochSecret })
    roots.push({ id: keys.id, key: keys.key })
  }
  for (const left of state.past ?? []) {
    const keys = deriveEpoch(left)
    roots.push({ id: keys.id, key: keys.key })
  }
  return chatStreamsOf(roots, [undefined, CONTROL_CHANNEL, ASSIGNMENT_CHANNEL, ...(state.channels ?? [])])
}

/** A self-destructing room found over at start-up: the keeper's device key
 *  is derived, so what it signed in earlier runs can still be asked for. */
async function wipeStaleKeeper(
  state: KeeperState,
  opts: { statePath: string; relays: string[]; identitySk: Uint8Array; files: RoomFiles; log: (line: string) => void },
): Promise<void> {
  const pool = new NostrRelayPool(opts.relays)
  try {
    const deviceSk = destructDeviceKey(opts.identitySk, deriveRoom(state.secret).roomId)
    const report = await deleteSignedEvents({
      transport: pool,
      keys: [{ sk: deviceSk }, { sk: state.inviterSk, kinds: [KINDS.GROUP_INVITATION] }],
      chat: { deviceSk, streams: keeperChatStreams(state) },
      now: () => Math.floor(Date.now() / 1000),
      timeoutMs: 15_000,
    })
    opts.log(`room self-destructed while this keeper was down: asked the relays to delete ${report.requested} of ${report.found} events`)
  } finally {
    pool.close()
  }
  const left = await removeRoomFiles(opts.files)
  if (left.length) opts.log(`could not remove ${left.length} file${left.length === 1 ? '' : 's'}: delete them by hand`)
}

function makeBrain(common: Common, log: (line: string) => void): Brain | undefined {
  switch (common.brain) {
    case 'stdio':
      return new StdioBrain()
    case 'ollama':
      if (!common.model) fail('--brain ollama needs --model')
      return new OllamaBrain({ model: common.model, url: common.ollamaUrl, respond: common.respond, log })
    case 'anthropic':
      return new AnthropicBrain({ model: common.model, respond: common.respond, log })
    case 'none':
      return undefined
    default:
      return fail(`unknown brain ${common.brain}`)
  }
}

/** The model behind a brain, on its own, for the scribe. */
function makeCompleter(common: Common, log: (line: string) => void): Completer | undefined {
  switch (common.brain) {
    case 'ollama':
      if (!common.model) fail('--brain ollama needs --model')
      return new OllamaBrain({ model: common.model, url: common.ollamaUrl, log }).completer()
    case 'anthropic':
      // Minutes run longer than a turn of chat.
      return new AnthropicBrain({ model: common.model, maxTokens: 4_000, log }).completer()
    case 'none':
      return undefined
    default:
      return fail(`a scribe is written by ollama, anthropic or none, not ${common.brain}`)
  }
}

async function participantKey(common: Common, log: (line: string) => void): Promise<Uint8Array> {
  if (common.nsec) {
    // Still accepted, for whatever already passes it in, but a command-line
    // argument sits in this process's argv for as long as it runs - readable
    // by anyone on the machine who can run ps, not just root. --identity
    // keeps the same key on disk instead (mode 0600), minting one on first
    // use, so prefer it for anything that is not a one-off.
    log('--nsec puts the key on the command line, where anyone on this machine who can run ps can read it. Prefer --identity <file> instead.')
    if (common.nsec.startsWith('nsec1')) {
      const decoded = nip19.decode(common.nsec)
      if (decoded.type !== 'nsec') fail('--nsec is not an nsec')
      return decoded.data
    }
    return hexToBytes(common.nsec)
  }
  if (common.identity) {
    try {
      const hex = (await readFile(common.identity, 'utf8')).trim()
      return hexToBytes(hex)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      const sk = generateSecretKey()
      await mkdir(dirname(common.identity), { recursive: true })
      await writeFile(common.identity, bytesToHex(sk) + '\n', { mode: 0o600 })
      // Loudly. A named key file that does not exist gets a FRESH identity
      // rather than an error, which is convenient for an ad-hoc agent and a
      // trap for a named one: the key is written, so every restart after
      // this reuses it and the deployment looks settled. If this line
      // appears for an agent whose npub is on a list somewhere, the wrong
      // key is now in place.
      log(
        `MINTED A NEW IDENTITY at ${common.identity} - that file did not exist. ` +
          'If this agent is supposed to have a published key, stop it now: it is not that key. ' +
          'Use --expect-pubkey to make this a startup failure instead.',
      )
      return sk
    }
  }
  return generateSecretKey()
}

async function loadPersona(common: Common): Promise<Persona> {
  if (!common.persona) return { name: common.name, system: '' }
  return { name: common.name, system: await readFile(common.persona, 'utf8') }
}

async function loadKeeperState(path: string): Promise<KeeperState | undefined> {
  let json: string
  try {
    json = await readFile(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw err
  }
  try {
    return parseKeeperState(json)
  } catch (err) {
    // JSON's own message quotes the file, which holds the room's keys.
    if (err instanceof SyntaxError) return fail(`${path}: not a keeper state file (it is not valid JSON)`)
    return fail(`${path}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/**
 * `keeper-info`: the keeper's two public values on stdout, and nothing
 * else, for a storage node's `--group-keeper` line. No identity, no lock,
 * no relay; never the state, the link or a key.
 */
async function keeperInfo(path: string | undefined): Promise<void> {
  if (!path) fail('keeper-info needs --state <file>: the keeper state to read')
  const state = await loadKeeperState(path)
  if (!state) fail(`${path}: no keeper state there`)
  process.stdout.write(`authority ${getPublicKey(state.inviterSk)}\nroom ${deriveRoom(state.secret).roomId}\n`)
}

/** `--wait <minutes>`: how long `join` knocks on a room that asks first. */
function knockWait(value: string | undefined): number {
  if (value === undefined) return 10
  const minutes = Number(value)
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 7 * 24 * 60) fail('--wait must be a number of minutes, above 0 and at most a week')
  return minutes
}

/** One line for each knock, in short forms only: never a name, a full key or the link. */
function knockLine(notice: KnockNotice): string {
  const id = notice.request.slice(0, 8)
  const who = notice.from === 'account' ? 'a signed-in account' : 'a guest'
  switch (notice.outcome) {
    case 'asked': return `knock ${id} from ${who}: asked ${notice.admins ?? 0} admin${notice.admins === 1 ? '' : 's'}`
    case 'let in': return `knock ${id}: let in by an admin`
    case 'not now': return `knock ${id}: not now`
    case 'nobody answered': return `knock ${id}: nobody answered`
    case 'known': return `knock ${id} from ${who}: let in, known to the room`
    case 'removed': return `knock ${id} from ${who}: refused, removed from the room`
    case 'busy': return `knock ${id} from ${who}: not asked, eight knocks already waiting`
    case 'too late': return `knock ${id} from ${who}: not asked, too late to answer`
    case 'failed': return `knock ${id}: the grant could not be sent`
    case 'without asking': return `knock ${id} from ${who}: let in, asking is off`
  }
}

/** Keeper state writes, one at a time and in the order asked for. */
let keeperStateWrites: Promise<void> = Promise.resolve()
let keeperStateTmp = 0

/**
 * Write the state to a temporary file beside it and rename that over it, so
 * a keeper killed mid-write leaves the last good state rather than a
 * truncated file holding the room's secret, which a restart could not read.
 * It is written hourly once a cadence is on, and can hold a thousand
 * credentials.
 */
async function saveKeeperState(path: string, state: KeeperState): Promise<void> {
  const json = serialiseKeeperState(state)
  const write = keeperStateWrites.then(async () => {
    await mkdir(dirname(path), { recursive: true })
    const tmp = `${path}.${process.pid}.${++keeperStateTmp}.tmp`
    try {
      await writeFile(tmp, json, { mode: 0o600 })
      await rename(tmp, path)
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {})
      throw err
    }
  })
  keeperStateWrites = write.catch(() => {})
  return write
}

/** Who asked to be nudged, kept in the keeper's own state - the same
 *  record the epoch and the removed ride in, saved by the same `onState`,
 *  so it survives a restart and is backed up with the room. */
function keeperNudgeStore(agent: RoomAgent): NudgeStore {
  return {
    load: async () => [...(agent.keeperState?.nudge ?? [])],
    save: (pubkeys) => agent.amendKeeperState({ nudge: pubkeys }),
  }
}

/**
 * `--forwarder` values: each is JSON (an object, or a list of them) or the
 * path of a file holding the same. Refused with a reason before the keeper
 * joins anything.
 */
async function forwarderRefs(values: string[]): Promise<ForwarderRef[]> {
  const out: ForwarderRef[] = []
  for (const value of values) {
    const trimmed = value.trim()
    let text = trimmed
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
      try {
        text = await readFile(trimmed, 'utf8')
      } catch (err) {
        return fail(`--forwarder ${trimmed}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      return fail(`--forwarder ${trimmed.slice(0, 60)}: not JSON. Expected the line kithmoot-forwarder prints: {"url","pubkey","label"}`)
    }
    for (const entry of Array.isArray(raw) ? raw : [raw]) {
      try {
        out.push(parseForwarderRef(entry))
      } catch (err) {
        return fail(`--forwarder: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }
  return out
}

/** A proof from `attest`, checked here against this agent's own key so a
 *  proof for some other agent fails at start rather than being carried
 *  around and dropped by every reader. */
async function loadOwnerProof(path: string, agent: string): Promise<AgentOwnership> {
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(path, 'utf8'))
  } catch (err) {
    return fail(`--owner-proof ${path}: ${err instanceof Error ? err.message : String(err)}`)
  }
  const proof = normaliseAgentOwnership(raw)
  if (!proof) return fail(`--owner-proof ${path}: not an ownership proof`)
  const verdict = verifyAgentOwnership(proof, { agent, now: Math.floor(Date.now() / 1000) })
  if (!verdict.ok) return fail(`--owner-proof ${path}: ${verdict.reason}`)
  return proof
}

/** `attest`: a principal signs that an agent is theirs. Stdout, so it can
 *  go straight to a file; nothing else is printed there. */
async function attest(opts: { agent?: string; nsec?: string; identity?: string; label?: string; expires?: string }): Promise<void> {
  if (!opts.agent) fail('attest needs --agent <pubkey|npub>: the agent this proof is about')
  if (!opts.nsec && !opts.identity) fail('attest needs the principal key: --nsec or --identity (an existing file)')
  const agent = pubkeyArg(opts.agent, '--agent')
  let principalSk: Uint8Array
  if (opts.nsec) {
    principalSk = await participantKey({ nsec: opts.nsec } as Common, (line) =>
      process.stderr.write(`[kithmoot-agent] ${line}\n`),
    )
  } else {
    try {
      principalSk = hexToBytes((await readFile(opts.identity!, 'utf8')).trim())
    } catch (err) {
      return fail(`--identity ${opts.identity}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  const issuedAt = Math.floor(Date.now() / 1000)
  const expiresAt = opts.expires === undefined ? undefined : expiryArg(opts.expires, issuedAt)
  const proof = issueAgentOwnership({ principalSk, agent, issuedAt, expiresAt, label: opts.label })
  process.stdout.write(JSON.stringify(proof, null, 2) + '\n')
}

/** `30d`, `12h`, `90m`, or unix seconds. */
function expiryArg(raw: string, now: number): number {
  const m = /^(\d+)([dhm])$/.exec(raw.trim())
  if (m) {
    const n = Number(m[1])
    const unit = m[2] === 'd' ? 86_400 : m[2] === 'h' ? 3_600 : 60
    if (n <= 0) fail('--expires must be positive')
    return now + n * unit
  }
  const at = Number(raw)
  if (Number.isSafeInteger(at) && at > now) return at
  return fail('--expires must be a duration like 30d, 12h or 90m, or unix seconds in the future')
}

/** A pubkey as typed: hex or npub, to lower-case hex. */
function pubkeyArg(raw: string, flag: string): string {
  const value = raw.trim()
  if (value.startsWith('npub1')) {
    try {
      const decoded = nip19.decode(value)
      if (decoded.type === 'npub') return decoded.data
    } catch {
      // Falls through to the failure below.
    }
    return fail(`${flag} ${value}: not an npub`)
  }
  if (!/^[0-9a-fA-F]{64}$/.test(value)) return fail(`${flag} ${value}: not a pubkey (64 hex characters or an npub)`)
  return value.toLowerCase()
}

/** An admin as typed: hex or npub, to lower-case hex. */
function adminPubkey(raw: string): string {
  const value = raw.trim()
  if (value.startsWith('npub1')) {
    try {
      const decoded = nip19.decode(value)
      if (decoded.type === 'npub') return decoded.data
    } catch {
      // Falls through to the failure below.
    }
    return fail(`--admin ${value}: not an npub`)
  }
  if (!/^[0-9a-fA-F]{64}$/.test(value)) return fail(`--admin ${value}: not a pubkey (64 hex characters or an npub)`)
  return value.toLowerCase()
}

function splitCredential(pair: string): { username: string; credential: string } {
  const at = pair.indexOf(':')
  if (at <= 0) fail('--turn-credential must be user:password')
  return { username: pair.slice(0, at), credential: pair.slice(at + 1) }
}

/**
 * The ICE options to hand `createWeriftFactory` for one command's own
 * connections.
 *
 * `iceUrls` naming its own servers - a room's own link, or an explicit
 * `--ice`/`KITHMOOT_ICE` - is used exactly as given, with `--turn-
 * credential` as its static pair: unchanged from before this existed.
 *
 * Otherwise (the ICE defaults - see `isDefaultIceUrls`) this derives an
 * origin-relative default the same way the web app does, from `origin`
 * (`--base` for `create`, the room link's own origin for `join`):
 * `resolveNodeIceServers`, refreshed on the same schedule as a
 * long-running room's minted TURN credential (`createWeriftFactory`'s
 * `refresh` option) - so a scribe, clerk or other agent run on an ordinary
 * home connection behind NAT still gets a working STUN/TURN by default,
 * rather than the host-candidates-only default that suits a box with a
 * public address but not a home one. See docs/decisions.md, 2026-09-13,
 * for why the previous default (Google's public STUN server) was removed
 * everywhere rather than merely narrowed.
 */
function iceFactoryOptions(
  iceUrls: string[],
  origin: string,
  turn: { username: string; credential: string } | undefined,
): WeriftFactoryOptions {
  if (!isDefaultIceUrls(iceUrls)) return { iceUrls, turn }
  const turnEndpoint = process.env.KITHMOOT_TURN_ENDPOINT || undefined
  return { refresh: { resolve: () => resolveNodeIceServers({ origin, turnEndpoint }) } }
}

/** `--rekey-every <days>`: a number of days, zero (off) by default. */
function rekeyEvery(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 0
  const days = Number(raw)
  if (!Number.isFinite(days) || days < 0) fail(`--rekey-every must be a number of days, 0 or more; got ${raw}`)
  if (days > 0 && days * 86_400 < 3_600) fail('--rekey-every must be at least an hour (about 0.042 days), or 0 for off')
  return days
}

/** `--zap`, checked before anything is opened: an address that would be
 *  silently dropped on the roster is a mistake worth stopping for. */
export function zapOption(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const address = sanitiseLightningAddress(value)
  if (address === undefined) return fail('--zap (or KITHMOOT_ZAP) must be a Lightning address like you@your-wallet.example')
  return address
}

function fail(message: string): never {
  process.stderr.write(`kithmoot-agent: ${message}\n`)
  process.exit(2)
}
