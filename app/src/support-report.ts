import { bytesToHex, randomBytes } from '@noble/hashes/utils'
import { wrapEvent } from 'nostr-tools/nip17'
import { generateSecretKey } from 'nostr-tools/pure'
import { forwardedCallFacts, type AgentDiagnosticsInput, type ConnectionFacts } from './agent-diagnostics.js'
import { publishToInboxRelays, type InboxCarrier } from './nostr-message-publish.js'

declare const __DIAGNOSTICS_VERSION__: string

// Pin the public support recipient and its kind-10050 inbox list. No
// room, link, profile lookup or local setting can redirect these DMs.
export const SUPPORT_RECIPIENT = 'da19f1cd34beca44be74da4b306d9d1dd86b6343cef94ce22c49c6f59816e5bd'
export const SUPPORT_RELAYS = Object.freeze(['wss://relay.trotters.cc/', 'wss://nos.lol/', 'wss://relay.damus.io/', 'wss://relay.primal.net/'])

const word = (value: unknown, choices: string[]) => typeof value === 'string' && choices.includes(value) ? value : '?'
const count = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? Math.min(n, 999999) : '?'
const flag = (value: unknown) => value === true ? 'yes' : value === false ? 'no' : '?'

// Only locally defined diagnostic codes can enter the message. Never
// forward an arbitrary string even if it looks like a status code.
const callCodes = new Set([
  'ROOM_ROUTE_CONNECTED', 'ROOM_ROUTE_UNCONFIRMED', 'ROOM_ROUTE_UNREACHABLE', 'CALL_ROOM_REQUIRED', 'TEXT_ONLY_ROOM',
  'CALL_RELAY_AT_CAPACITY', 'CALL_RELAY_DATA_FAILED', 'CALL_RELAY_NO_ALLOCATION', 'CALL_RELAY_PATH_CONFIRMED',
  'CALL_RELAY_REQUIRED', 'CALL_RELAY_UNVERIFIED', 'CALL_MEDIA_CONFIRMED', 'CALL_MEDIA_UNCONFIRMED',
  'CALL_NEEDS_ANOTHER_PERSON', 'CALL_NEEDS_MEDIA_CONFIRMATION', 'CALL_AUDIO_CLEAN', 'CALL_AUDIO_PATCHY',
  'CALL_MIC_FEW_SKIPS', 'CALL_MIC_SKIPPING', 'CALL_MIC_STEADY',
])

function peerLine(c: ConnectionFacts, i: number, now: number): string {
  const state = word(c.connection, ['new', 'connecting', 'connected', 'disconnected', 'failed', 'closed'])
  const signal = word(c.signalling, ['stable', 'have-local-offer', 'have-remote-offer', 'closed'])
  const ice = word(c.ice, ['new', 'checking', 'connected', 'completed', 'failed', 'disconnected', 'closed'])
  const age = count(Math.floor((now - c.madeAt) / 1000))
  const lines = [`Peer ${i + 1} ${state} age=${age}s signalling=${signal} ICE=${ice} relay=${count(c.gathered.relay)}`]
  if (c.stats) lines.push(`Remote relays=${count(c.stats.remoteCandidates?.relay ?? 0)} selected pair=${flag(!!c.stats.selected)}`)
  for (const row of c.stats?.inbound.slice(0, 4) ?? []) {
    if (row.kind === 'audio') lines.push(`Audio packets ${count(row.packets)} recent=${count(row.recent?.packets)} in ${count(row.recent?.ms)}ms`)
    if (row.kind === 'video') lines.push(`Video received/decoded/shown in ${count(row.recent?.ms)}ms ${count(row.recent?.framesReceived)}/${count(row.recent?.framesDecoded)}/${count(row.recent?.tileFrames)} freezes=${count(row.freezes)}`)
  }
  for (const row of c.stats?.outbound.slice(0, 4) ?? []) {
    if (row.kind === 'audio') lines.push(`Audio sent recently ${count(row.recent?.packets)}`)
    if (row.kind === 'video') lines.push(`Video encoded/sent recently ${count(row.recent?.framesEncoded)}/${count(row.recent?.framesSent)}`)
  }
  for (const track of c.fleetwing?.slice(0, 4) ?? []) {
    lines.push(`Fleetwing ${word(track.role, ['mic', 'camera', 'screen', 'screen-audio'])} accepted/rejected ${count(track.accepted)}/${count(track.rejected)}`)
  }
  return lines.join('\n')
}

/** Build a new message from allowed fields. Never parse, copy or append
 * the detailed export, room responses, logs or free-form problem text. */
export function prepareSupportReport(input: AgentDiagnosticsInput) {
  const reference = bytesToHex(randomBytes(6))
  const platform = word(input.app.platform, ['Web', 'Web on Android', 'Desktop', 'Desktop on Windows', 'Desktop on macOS', 'Desktop on Linux'])
  // The PWA uses its bundled release ID. Accept only that exact value
  // so a version-shaped label cannot carry arbitrary text to support.
  const web = platform === 'Web' || platform === 'Web on Android'
  const version = web ? (input.app.version === __DIAGNOSTICS_VERSION__ ? __DIAGNOSTICS_VERSION__ : '?')
    : /^\d{1,4}\.\d{1,4}\.\d{1,6}$/.test(input.app.version) ? input.app.version : '?'
  const scope = word(input.scope, ['device', 'room', 'call'])
  const lines = [`KithMoot report ${reference}`, `${platform} ${version} · ${scope}`, `Online=${flag(input.app.online)}`]
  if (scope === 'call' || scope === 'room') {
    const login = input.node?.login
    lines.push(`Route=${word(input.room?.route, ['node', 'relays', 'bothy'])} connected relays=${count(input.room?.relays.filter(r => r.state === 'connected').length)}`)
    if (login) lines.push(`Relay stopped=${flag(login.stopped)} expired=${flag(login.expired)} retry=${flag(login.retryPending)}`)
  }
  for (const check of input.checks.slice(0, 16)) {
    const stage = word(check.stage, ['account', 'rooms', 'invitation', 'access', 'node', 'room', 'route', 'accepted', 'received',
      'microphone', 'camera', 'sound', 'signalling', 'turn', 'media', 'audio', 'outgoing'])
    const code = scope === 'call' && callCodes.has(check.code) ? ` ${check.code}` : ''
    if (stage !== '?') lines.push(`${stage} ${word(check.outcome, ['passed', 'problem', 'unknown', 'ready'])}${code}`)
  }
  if (scope === 'call') {
    const live = input.connections.filter(c => c.current)
    lines.push(`On call=${flag(input.call?.onCall)} relay ready=${flag(input.call?.relayReady)} peers=${count(live.length)} recent attempts=${count(input.connections.length - live.length)}`)
    const forwarded = forwardedCallFacts(input.call?.forwarded)
    if (forwarded) lines.push(`Forwarded call ${forwarded.phase ?? '?'} people=${count(forwarded.people)} unheard=${count(forwarded.unheard)} trouble=${forwarded.trouble ?? 'none'} joined=${count(forwarded.audiences)} failed=${count(forwarded.failures)} keeping=${flag(forwarded.keeping)}`)
    if (input.media) {
      const active = input.media.localTracks.filter(t => t.readyState === 'live' && t.enabled && !t.muted)
      lines.push(`Active local tracks audio=${count(active.filter(t => t.kind === 'audio').length)} video=${count(active.filter(t => t.kind === 'video').length)}`)
    }
    for (const [i, c] of live.slice(0, 8).entries()) {
      const line = peerLine(c, i, input.app.now)
      if (lines.join('\n').length + line.length > 4000) { lines.push('Further connections omitted'); break }
      lines.push(line)
    }
  }
  const text = lines.join('\n')
  // The preview is immutable. The DOM and the clipboard are never read
  // for sending, even when the user retries an unconfirmed report.
  let event: ReturnType<typeof wrapEvent> | undefined
  return Object.freeze({ reference, text, async send(current: () => boolean, open: (relay: string) => InboxCarrier) {
    if (!current()) throw Error('Report cancelled')
    if (!event) {
      const key = generateSecretKey()
      try { event = wrapEvent(key, { publicKey: SUPPORT_RECIPIENT }, text) }
      finally { key.fill(0) }
    }
    await publishToInboxRelays(event, SUPPORT_RELAYS, current, open)
  } })
}
