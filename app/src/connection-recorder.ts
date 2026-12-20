/**
 * What each call connection did, kept in memory for "Copy detailed
 * diagnostics". A snapshot taken when somebody presses the button cannot
 * show a connection that never gathered a relay candidate, was refused by
 * the relay or closed a minute ago; this keeps that history.
 *
 * Kept: ICE settings without logins, state changes, candidate types and
 * coded ICE errors. Never kept: credentials, addresses or SDP.
 */

export type ConnectionTier = 'direct' | 'turn' | 'assist' | 'forwarder' | string

export interface ConnectionRecord {
  /** Monotonic, so two records sort by when they were made. */
  serial: number
  /** Opaque local room-session identity. Never exported. */
  session?: object
  tier: ConnectionTier
  /** The remote device's key, in full: shortened when written out. */
  remote?: string
  madeAt: number
  policy?: RTCIceTransportPolicy
  /** `turn:` and `stun:` addresses only, with whether a login came with them. */
  servers: Array<{ urls: string[]; login: boolean }>
  /** Oldest first, capped. Each entry is `HH:MM:SS what state`. */
  timeline: string[]
  /** Local candidate types gathered, by type. */
  gathered: Record<string, number>
  /** Coded ICE errors: the STUN/TURN error code and the server address. */
  errors: Array<{ at: string; code: number; server?: string }>
  closedAt?: number
  pc: WeakRef<RTCPeerConnection>
}

const TIMELINE_LIMIT = 40
const ERROR_LIMIT = 20
const RECENT_LIMIT = 24

let serial = 0
const records = new WeakMap<RTCPeerConnection, ConnectionRecord>()
const recent: ConnectionRecord[] = []

function clock(at = Date.now()): string {
  return new Date(at).toISOString().slice(11, 19)
}

/** A `turn:` or `stun:` address as given, minus anything after a stray `@`
 *  or `#`. Never a login: those travel in separate fields. */
export function iceAddress(url: string): string | undefined {
  const match = /^(turns?|stuns?):([^@#\s]+)$/i.exec(url.trim())
  return match ? `${match[1]!.toLowerCase()}:${match[2]}` : undefined
}

function serversOf(pc: RTCPeerConnection): Pick<ConnectionRecord, 'policy' | 'servers'> {
  try {
    const config = pc.getConfiguration()
    return {
      policy: config.iceTransportPolicy,
      servers: (config.iceServers ?? []).map(server => ({
        urls: ([] as string[]).concat(server.urls ?? []).map(iceAddress).filter((url): url is string => !!url),
        login: !!server.username,
      })),
    }
  } catch {
    return { servers: [] }
  }
}

/** Starts recording `pc` once; later calls return the same record. */
export function recordConnection(pc: RTCPeerConnection, context: { tier?: ConnectionTier; remote?: string; session?: object } = {}): ConnectionRecord {
  const existing = records.get(pc)
  if (existing) return existing
  const record: ConnectionRecord = {
    serial: ++serial, session: context.session, tier: context.tier ?? 'direct', remote: context.remote, madeAt: Date.now(),
    ...serversOf(pc), timeline: [], gathered: {}, errors: [], pc: new WeakRef(pc),
  }
  records.set(pc, record)
  recent.push(record)
  if (recent.length > RECENT_LIMIT) recent.shift()
  const note = (what: string) => {
    record.timeline.push(`${clock()} ${what}`)
    if (record.timeline.length > TIMELINE_LIMIT) record.timeline.splice(1, 1)
  }
  note(`recorded (connection ${pc.connectionState}, ice ${pc.iceConnectionState}, gathering ${pc.iceGatheringState})`)
  pc.addEventListener('connectionstatechange', () => {
    note(`connection ${pc.connectionState}`)
    if (pc.connectionState === 'closed') record.closedAt = Date.now()
  })
  pc.addEventListener('iceconnectionstatechange', () => note(`ice ${pc.iceConnectionState}`))
  pc.addEventListener('icegatheringstatechange', () => {
    note(`gathering ${pc.iceGatheringState}`)
    // A repaired connection is given a new configuration (a fresh login or
    // another relay route); read it again.
    if (pc.iceGatheringState === 'gathering') Object.assign(record, serversOf(pc))
  })
  pc.addEventListener('signalingstatechange', () => {
    note(`signalling ${pc.signalingState}`)
    if (pc.signalingState === 'closed') record.closedAt ??= Date.now()
  })
  pc.addEventListener('icecandidate', event => {
    const type = (event as RTCPeerConnectionIceEvent).candidate?.type
    if (type) record.gathered[type] = (record.gathered[type] ?? 0) + 1
  })
  pc.addEventListener('icecandidateerror', event => {
    const error = event as RTCPeerConnectionIceErrorEvent
    record.errors.push({ at: clock(), code: error.errorCode, server: error.url ? iceAddress(error.url) : undefined })
    if (record.errors.length > ERROR_LIMIT) record.errors.shift()
  })
  return record
}

/** The record for `pc`, if it was recorded. */
export function connectionRecord(pc: RTCPeerConnection): ConnectionRecord | undefined {
  return records.get(pc)
}

/** The most recent records, newest last, including closed connections. */
export function recentConnections(): readonly ConnectionRecord[] {
  return recent
}

/** A long-running peer can have fallen out of the recent ring altogether.
 * Keep all live peers, then fill the remaining places with recent attempts
 * from this session. A flapping device can take at most three history rows. */
export function diagnosticConnections(open: ReadonlySet<RTCPeerConnection>, session: object): ConnectionRecord[] {
  const selected = new Set<ConnectionRecord>()
  for (const pc of open) {
    const record = records.get(pc)
    if (record?.session === session) selected.add(record)
  }
  const counts = new Map<string | undefined, number>()
  for (let i = recent.length - 1; i >= 0 && selected.size < 12; i--) {
    const record = recent[i]!
    if (record.session !== session || selected.has(record)) continue
    const count = counts.get(record.remote) ?? 0
    if (count >= 3) continue
    counts.set(record.remote, count + 1)
    selected.add(record)
  }
  return [...selected].sort((a, b) => a.serial - b.serial)
}
