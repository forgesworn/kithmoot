import { MAX_CHAT_TEXT_LENGTH } from './chat.js'
import { canonicalChannels } from './epoch.js'
import { isRoomMessageTimer, type RoomMessageTimer } from './room-message-timer.js'
import { MAX_ROOM_RELAYS } from './room-relays.js'
import { MAX_ROOM_STORAGE_NODES } from './room-storage.js'
import { validateAssignmentActions, type AssignmentAction } from './assignments.js'
import { MAX_DISPLAY_NAME_LENGTH, sanitiseDisplayName } from './display-name.js'
import { canonicalSpeakers, isRecordingCapture, type RecordingCaptureNotice } from './meeting.js'
import { readRoomLogoOp, type RoomLogoOp } from './room-logo-payload.js'
import { GROUP_GRANT_KIND, type GroupEvent } from './group-grants.js'
import { readNodeMigrationFrame, type NodeMigrationFrame } from '@forgesworn/fold-kit/node-migration'
import { readNodeRoom } from '@forgesworn/fold-kit/node-room'
import type { Event } from 'nostr-tools/pure'

/**
 * The channel a room's agent hosts and its people use to ask for agents.
 *
 * A named channel like `agents` and `transcript`, derived from the room key
 * (`deriveChannel`), so every member can read it and nobody outside the
 * room can find it. What rides on it is small JSON messages: a host saying
 * what it can run, a person asking it to run one, the host saying it did.
 * Text, because the chat is text; bounded, because the chat is bounded.
 */
export { CONTROL_CHANNEL } from './channel-names.js'

/** One agent a host can start. */
export interface CatalogueEntry {
  /** Stable, short, what a person clicks. */
  id: string
  /** What the room will call it. */
  name: string
  /** One line, for the person choosing. */
  description?: string
  /** Whether it transcribes what it is allowed to hear. */
  listens?: boolean
  /** Model shortcuts this host has enabled for this agent's tasks. */
  models?: ModelShortcut[]
  actions?: AssignmentAction[]
}

export interface ModelShortcut {
  id: string
  label: string
}

/** One agent a host is running now. */
export interface RunningAgent {
  id: string
  name: string
  /** The participant it joined as, once known. */
  participant?: string
  /** Unix seconds. */
  since: number
}

export type ControlMessage =
  | NodeMigrationFrame
  /** An admitted member's logo change; pixels ride separately inside the same
   * encrypted message. Existing clients ignore this unfamiliar operation. */
  | RoomLogoOp
  /** A host, saying what it can run and what it is running. Sent when it
   *  starts, whenever that changes, and in answer to `catalogue?`. */
  | { op: 'catalogue'; host: string; name: string; agents: CatalogueEntry[]; running: RunningAgent[] }
  /** Anybody: every host, please say again. A person opening the room an
   *  hour after the host started should not have to wait for a change. */
  | { op: 'catalogue?' }
  /** Anybody: host, start this one. */
  | { op: 'invite'; host: string; agent: string }
  /** Anybody: host, stop this one. */
  | { op: 'dismiss'; host: string; agent: string }
  /** The host: it started. */
  | { op: 'invited'; host: string; agent: string; name: string; participant?: string }
  /** The host: it stopped, for whatever reason. */
  | { op: 'dismissed'; host: string; agent: string; name: string; reason?: string }
  /** The host: it could not. */
  | { op: 'error'; host: string; agent?: string; message: string }
  /**
   * The room's keeper, saying who may act on the room: remove a member,
   * close it, ask somebody to mute. `sig` is the authority key's signature
   * over the room id, the epoch and the list (`signAdmins` in `epoch.ts`),
   * because this channel is one every member can write to and a claim to
   * be the admin list is exactly what a member would forge. A client checks
   * it against the inviter pinned in the link and ignores one that fails.
   * Sent when the keeper starts, on every epoch, and in answer to
   * `catalogue?`.
   */
  | { op: 'admins'; host: string; admins: string[]; epoch: number; sig: string }
  /**
   * The channels this room has, beyond the main chat.
   *
   * Signed by the authority and bound to the epoch exactly as the admin list
   * is, and for the same reason: every member holds the room key, so an
   * unsigned list of channels is the first thing a member would forge, and
   * a channel is structure. A client checks it against the inviter pinned in
   * its link and ignores one that fails, which is what makes "nothing a chat
   * message says may change the structure of a room" true rather than
   * merely intended - typing a channel name into the chat creates nothing.
   *
   * The main chat is not in the list. It is the room, it has no name, and
   * `deriveChannel` already spells that `undefined`.
   */
  | { op: 'channels'; host: string; channels: string[]; epoch: number; sig: string }
  /**
   * The relays everybody in the room should use, besides the ones they
   * already do. Signed by the authority over the room id, `version` and the
   * list (`signRoomRelays` in `room-relays.ts`); a client checks it against
   * the inviter pinned in its link and takes only the highest version. Any
   * member may repost it, since the signature, not the sender, is what
   * counts, so it has no `host`.
   */
  | { op: 'relays'; relays: string[]; version: number; sig: string }
  /** Check the authority signature before applying this to new chat. */
  | RoomMessageTimer
  /**
   * The room's group storage nodes, in order of preference: the nodes its
   * keeper grants at, signed by the authority over the room id, `version` and
   * the list (`signRoomStorage` in `room-storage.ts`). A client takes only the
   * highest version, and checks it against the inviter pinned in its link. `[]`
   * is the withdrawal of every node. Like `relays`, any member may repost it,
   * so it has no `host`.
   */
  | { op: 'storage'; nodes: string[]; version: number; sig: string }
  /**
   * The room in meeting mode or out of it, and who its speakers are. Signed
   * by the authority over the room id, `version`, the mode and the list
   * (`signMeetingPolicy` in `meeting.ts`); a client checks it against the
   * inviter pinned in its link and takes only the highest version. Like
   * `relays`, any member may repost it, so it has no `host`.
   */
  | { op: 'meeting'; on: boolean; speakers: string[]; version: number; sig: string; audio?: string; stage?: string }
  /**
   * A recording running, or stopped. Signed by the authority as the meeting
   * policy is (`signRecordingNotice`), reposted every
   * `RECORDING_REPOST_SECONDS` while it runs, and shown by every client for
   * as long as it stands. An honest client records only after posting one.
   */
  | { op: 'recording'; on: boolean; id: string; version: number; sig: string }
  /** The room's authority: detailed statistics are shared in this room, or
   *  not. Signed (`signStatsNotice` in stats-sharing.ts); an "on" lasts
   *  until `until` and the authority signs a fresh one while present, so a
   *  replayed old one runs out. Missing, expired or unverifiable is off. */
  | { op: 'stats'; on: boolean; version: number; until: number; sig: string }
  /** Authenticated capture/recorder details for the same id and version.
   * Does not start or stop a recording, and never replaces its legacy notice. */
  | ({ op: 'recording-capture'; sig: string } & RecordingCaptureNotice)
  /** Any member: my hand is up, or down. The sender is the chat message's
   *  credential-bound participant, like `nudge`, so there is nothing to
   *  name and nothing to sign. */
  | { op: 'hand'; up: boolean }
  /**
   * A group grant, revocation or reset (kind 27541), as the keeper signed it,
   * whole and unaltered: one event per op, about 750 characters, at most 1,070
   * (docs/GROUP-GRANTS.md in wildbloom-node, 7.1). Signed by the authority, so
   * believed whoever sent it and whenever it is read; any member may repost a
   * revocation or reset, so it has no `host`. Reading it for what it says is
   * `parseGroupEvent` and `GrantReceiver` in `group-grants.ts`; this decoder
   * checks only that it has the shape of an event. Never published on a relay
   * bare: it travels only inside this encrypted channel and by HTTP to a node.
   */
  | { op: 'storage-grant'; event: GroupEvent }
  /** Pinned node policy. Receivers also check their room and authority.
   * This announcement never authorises automatic migration of a room. */
  | { op: 'node'; event: Event }
  /** Signed node grants travel inside the encrypted control channel. */
  | { op: 'node-grant'; event: GroupEvent }
  /** Any member: keeper, send my storage grants again. The asker is the
   *  message's credential-bound device, as for `hand`, so it names nothing. */
  | { op: 'storage-grant?' }
  /** An admin: keeper, remove this participant. Acted on only when the
   *  sender is on the announced list; the keeper checks. */
  | { op: 'remove'; participant: string }
  /**
   * An admin: keeper, open a channel by this name, or close it.
   *
   * A request, not an announcement. Anybody can send one of these - it is a
   * chat message on the control channel like any other - and the keeper acts
   * on it only when the sender is on the announced admin list. What the room
   * BELIEVES is the signed `channels` list the keeper publishes afterwards,
   * so a forged request changes nothing even if a relay carries it.
   *
   * Closing a channel removes it from the list. It does not and cannot
   * delete what was said there: the messages are encrypted under a key
   * derived from the room key, which everybody admitted still holds. It
   * means "this is no longer one of the room's conversations", not "this
   * never happened", and the interface should not imply otherwise.
   */
  | { op: 'channel'; name: string; open: boolean }
  /** An admin: keeper, close the room. */
  | { op: 'close' }
  /**
   * An admin: keeper, ask before letting people in (`on`), or stop asking.
   * The first `on` in a room whose link carries its key changes the door
   * for good: a new link that only knocks, the old one retired, the room
   * rekeyed, and from then on the keeper's desk hands the key only to the
   * members it knew then and the people let in since. After that `on` and
   * `off` change only whether a knock is put to the admins or let straight
   * in; the door never again carries the key. Idempotent; from anybody but
   * an admin, ignored.
   */
  | { op: 'ask-first'; on: boolean }
  /**
   * The keeper: whether the room asks before letting people in, and whether
   * this keeper can ask at all. Signed by the authority over the room id,
   * the version and both flags (`signAskFirstState` in `ask-first.ts`); a
   * client checks it against the inviter pinned in its link and takes only
   * the highest version. Sent when the keeper starts, on every epoch, on
   * every switch and in answer to `catalogue?`. A keeper that announces its
   * admins and never this predates the switch. Like `storage`, any member may
   * repost it, so it has no `host`.
   */
  | { op: 'ask-first-state'; on: boolean; can: boolean; version: number; sig: string }
  /**
   * The keeper of a room that asks first: its link is now the version 8 link
   * for this room and authority with this bearer (64 hex). Signed by the
   * authority over the room id, the version, the room's `rotatedAt` and the
   * bearer (`signRoomLink` in `ask-first.ts`); a client checks it against its
   * pinned inviter, takes the highest version, stores the rotation with that
   * `rotatedAt`, and shares that link from then on. Sent with
   * `ask-first-state`.
   */
  | { op: 'link'; bearer: string; version: number; rotatedAt: number; sig: string }
  /**
   * An admin: this participant, please stop sending. A request the target's
   * own client honours by stopping its outgoing tracks, and nothing more:
   * media goes device to device, so nothing in the middle could enforce it,
   * and a client that ignores this is a client that ignores it. Removal is
   * what enforces; this is manners.
   */
  | { op: 'mute'; participant: string }
  /** A member, to the room's keeper: tell me over Nostr when there are new
   *  messages here and I am not. The sender is the message's participant,
   *  bound by its credential like any chat message, so there is nothing to
   *  name. See `Nudger` in src/node/nudge.ts. */
  | { op: 'nudge'; on: boolean }
  /**
   * Any member: the room is now called `name`, for everybody. A label, not
   * structure, so it needs no authority's signature: the sender is the chat
   * message's credential-bound participant, like `nudge`. `id` and `at`
   * (unix milliseconds) are the rename's own order key, chosen by whoever
   * renamed; a member carrying the current name into a new epoch, or back
   * inside the retention window, copies them unchanged and sets `carried`,
   * so a copy never outranks a later rename. See `room-name.ts` and
   * `docs/room-name.md`.
   */
  | { op: 'name'; name: string; id: string; at: number; carried?: true }
  /**
   * An agent asking a person for a decision, where everybody can see it
   * asked. `options` are the verdicts it will take, `approve`/`decline`
   * when absent; `expiresAt` is unix seconds after which it stops waiting.
   * Answered by an `approval` from somebody the agent will listen to: a
   * participant on the keeper's announced admin list, or the agent's own
   * verified principal (`AgentOwnership`). Anybody else's answer is
   * ignored, and the agent says so to whoever is driving it.
   */
  | { op: 'approval-request'; id: string; text: string; options?: string[]; expiresAt?: number; knock?: KnockDetails }
  /** A person's answer to an `approval-request`, one of its options. The
   *  sender is the chat message's credential-bound participant, which is
   *  what makes it a signed answer. */
  | { op: 'approval'; id: string; verdict: string; note?: string }

/**
 * Who is knocking, on a keeper's `approval-request` whose id starts
 * `knock-`: somebody opened the room's ask-first link and the keeper is
 * asking its admins whether to let them in. `name` is what the person calls
 * themselves, a claim like any display name. `participant` is the account
 * they proved they hold, present exactly when `verified` is true: a claimed
 * account with no proof is not carried at all. Additive: a reader that
 * predates it drops it and shows the question's text alone.
 */
export interface KnockDetails {
  name?: string
  participant?: string
  verified: boolean
}

/** The longest name a knock carries as written, before it is sanitised as a
 *  display name (which caps it shorter). Anything longer is no knock. */
const MAX_KNOCK_NAME = 64

const HEX64 = /^[0-9a-f]{64}$/
/** A rename's id: 16 random bytes in lower-case hex, as a message id is. */
const ROOM_NAME_ID = /^[0-9a-f]{32}$/
const ID = /^[a-z0-9][a-z0-9_-]{0,31}$/
const MAX_AGENTS = 12
const MAX_ADMINS = 32
/** More channels than this in one room is a directory, not a conversation,
 *  and a list nobody can read at a glance is a list nobody reads. */
const MAX_CHANNELS = 32
/** An approval id: what the agent chose, short and safe to put in a DOM id. */
const APPROVAL_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/i
const APPROVAL_OPTION = /^[a-z0-9][a-z0-9 _-]{0,31}$/i
export const MAX_APPROVAL_TEXT = 500
export const MAX_APPROVAL_OPTIONS = 8
export const DEFAULT_APPROVAL_OPTIONS: readonly string[] = ['approve', 'decline']
const MAX_DESCRIPTION = 140

function str(v: unknown, max: number): string | undefined {
  return typeof v === 'string' && v.length > 0 && v.length <= max ? v : undefined
}

/** A knock as `KnockDetails` has it, or undefined for anything else. */
function readKnock(raw: unknown): KnockDetails | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const k = raw as Record<string, unknown>
  if (typeof k.verified !== 'boolean') return undefined
  const out: KnockDetails = { verified: k.verified }
  if (k.name !== undefined) {
    if (typeof k.name !== 'string' || [...k.name].length > MAX_KNOCK_NAME) return undefined
    const name = sanitiseDisplayName(k.name)
    if (name) out.name = name
  }
  const participant = typeof k.participant === 'string' ? k.participant.toLowerCase() : undefined
  if (k.participant !== undefined && (participant === undefined || !HEX64.test(participant))) return undefined
  // An account is carried only beside the proof that it is theirs.
  if (k.verified) {
    if (participant === undefined) return undefined
    out.participant = participant
  }
  return out
}

export function encodeControl(message: ControlMessage): string {
  const text = JSON.stringify(message)
  if (text.length > MAX_CHAT_TEXT_LENGTH) throw new Error('control message too long')
  return text
}

/**
 * Read a control message off the channel. Null for anything that is not
 * one, which includes a person typing into the channel by hand; nothing
 * here throws, because it runs inside a chat listener.
 */
export function decodeControl(text: string): ControlMessage | null {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof raw !== 'object' || raw === null) return null
  const m = raw as Record<string, unknown>
  const host = typeof m.host === 'string' ? m.host.toLowerCase() : undefined
  const hostOk = host !== undefined && HEX64.test(host)
  const agent = str(m.agent, 32)
  const agentOk = agent !== undefined && ID.test(agent)
  switch (m.op) {
    case 'logo': return readRoomLogoOp(m) ?? null
    case 'catalogue?':
      return { op: 'catalogue?' }
    case 'catalogue': {
      if (!hostOk || !Array.isArray(m.agents) || !Array.isArray(m.running)) return null
      const name = str(m.name, 64) ?? 'Agent host'
      const agents: CatalogueEntry[] = []
      for (const e of m.agents.slice(0, MAX_AGENTS)) {
        if (typeof e !== 'object' || e === null) continue
        const x = e as Record<string, unknown>
        const id = str(x.id, 32)
        const n = str(x.name, 64)
        if (!id || !ID.test(id) || !n) continue
        const entry: CatalogueEntry = { id, name: n }
        const d = str(x.description, MAX_DESCRIPTION)
        if (d) entry.description = d
        if (x.listens === true) entry.listens = true
        if (x.actions !== undefined) {
          const actions = validateAssignmentActions(x.actions)
          if (!actions) continue
          entry.actions = actions
        }
        if (x.models !== undefined) {
          if (!Array.isArray(x.models) || x.models.length > 8) continue
          const models: ModelShortcut[] = []
          for (const model of x.models) {
            if (!model || typeof model !== 'object') break
            const id = str(model.id, 32)
            const label = str(model.label, 64)
            if (!id || !ID.test(id) || !label || /[\r\n\t]/.test(label) || models.some(m => m.id === id)) break
            models.push({ id, label })
          }
          if (models.length !== x.models.length) continue
          entry.models = models
        }
        agents.push(entry)
      }
      const running: RunningAgent[] = []
      for (const e of m.running.slice(0, MAX_AGENTS)) {
        if (typeof e !== 'object' || e === null) continue
        const x = e as Record<string, unknown>
        const id = str(x.id, 32)
        const n = str(x.name, 64)
        if (!id || !ID.test(id) || !n || typeof x.since !== 'number') continue
        const r: RunningAgent = { id, name: n, since: x.since }
        const p = typeof x.participant === 'string' ? x.participant.toLowerCase() : undefined
        if (p && HEX64.test(p)) r.participant = p
        running.push(r)
      }
      return { op: 'catalogue', host: host!, name, agents, running }
    }
    case 'invite':
    case 'dismiss':
      if (!hostOk || !agentOk) return null
      return { op: m.op, host: host!, agent: agent! }
    case 'invited': {
      if (!hostOk || !agentOk) return null
      const name = str(m.name, 64)
      if (!name) return null
      const out: ControlMessage = { op: 'invited', host: host!, agent: agent!, name }
      const p = typeof m.participant === 'string' ? m.participant.toLowerCase() : undefined
      if (p && HEX64.test(p)) out.participant = p
      return out
    }
    case 'dismissed': {
      if (!hostOk || !agentOk) return null
      const name = str(m.name, 64)
      if (!name) return null
      const out: ControlMessage = { op: 'dismissed', host: host!, agent: agent!, name }
      const reason = str(m.reason, MAX_DESCRIPTION)
      if (reason) out.reason = reason
      return out
    }
    case 'error': {
      if (!hostOk) return null
      const message = str(m.message, MAX_DESCRIPTION)
      if (!message) return null
      const out: ControlMessage = { op: 'error', host: host!, message }
      if (agentOk) out.agent = agent
      return out
    }
    case 'admins': {
      if (!hostOk || !Array.isArray(m.admins) || m.admins.length > MAX_ADMINS) return null
      if (!m.admins.every((a) => typeof a === 'string' && HEX64.test(a.toLowerCase()))) return null
      if (!Number.isSafeInteger(m.epoch) || (m.epoch as number) < 0) return null
      if (typeof m.sig !== 'string' || !/^[0-9a-f]{128}$/i.test(m.sig)) return null
      return {
        op: 'admins',
        host: host!,
        admins: [...new Set((m.admins as string[]).map((a) => a.toLowerCase()))].sort(),
        epoch: m.epoch as number,
        sig: m.sig.toLowerCase(),
      }
    }
    case 'channel': {
      if (typeof m.name !== 'string' || typeof m.open !== 'boolean') return null
      // Held to the registry's own rule here, so a request that could never
      // be announced is refused at the door rather than by the keeper.
      try {
        canonicalChannels([m.name])
      } catch {
        return null
      }
      return { op: 'channel', name: m.name, open: m.open }
    }
    case 'channels': {
      if (!hostOk || !Array.isArray(m.channels) || m.channels.length > MAX_CHANNELS) return null
      if (!Number.isSafeInteger(m.epoch) || (m.epoch as number) < 0) return null
      if (typeof m.sig !== 'string' || !/^[0-9a-f]{128}$/i.test(m.sig)) return null
      // Canonicalised here rather than trusted, so the list a caller
      // verifies the signature over is the same list it renders. A name
      // that is not a legal channel name, or one the room already means
      // something else by, makes the whole message unreadable rather than
      // being quietly dropped - a registry missing an entry is worse than
      // one that refuses to load, because nobody can see what is absent.
      let channels: string[]
      try {
        channels = canonicalChannels(m.channels as string[])
      } catch {
        return null
      }
      return { op: 'channels', host: host!, channels, epoch: m.epoch as number, sig: m.sig.toLowerCase() }
    }
    case 'message-timer': return isRoomMessageTimer(m) ? m : null
    case 'relays': {
      if (!Array.isArray(m.relays) || m.relays.length === 0 || m.relays.length > MAX_ROOM_RELAYS) return null
      if (!m.relays.every((url) => typeof url === 'string' && url.length <= 256)) return null
      if (!Number.isSafeInteger(m.version) || (m.version as number) < 0) return null
      if (typeof m.sig !== 'string' || !/^[0-9a-f]{128}$/i.test(m.sig)) return null
      // Kept as sent: the signature is over the canonical list, and one that
      // is not canonical fails `verifyRoomRelays` rather than being mended.
      return { op: 'relays', relays: [...(m.relays as string[])], version: m.version as number, sig: m.sig.toLowerCase() }
    }
    case 'storage': {
      // Exactly these keys: the web app's snapshot custody refuses a control
      // message whose decoded form differs from what was sent.
      if (Object.keys(m).length !== 4 || !Array.isArray(m.nodes) || m.nodes.length > MAX_ROOM_STORAGE_NODES) return null
      if (!m.nodes.every((url) => typeof url === 'string' && url.length <= 256)) return null
      if (!Number.isSafeInteger(m.version) || (m.version as number) < 0) return null
      if (typeof m.sig !== 'string' || !/^[0-9a-f]{128}$/i.test(m.sig)) return null
      // Kept as sent, like `relays`: a list that is not canonical fails
      // `verifyRoomStorage` rather than being mended. An empty list is the
      // withdrawal of every node, not an error.
      return { op: 'storage', nodes: [...(m.nodes as string[])], version: m.version as number, sig: m.sig.toLowerCase() }
    }
    case 'meeting': {
      if (typeof m.on !== 'boolean' || !Array.isArray(m.speakers)) return null
      if (!m.speakers.every((p) => typeof p === 'string')) return null
      if (!Number.isSafeInteger(m.version) || (m.version as number) < 0) return null
      if (typeof m.sig !== 'string' || !/^[0-9a-f]{128}$/i.test(m.sig)) return null
      // Kept as sent, like `relays`: a list that is not canonical fails
      // `verifyMeetingPolicy` rather than being mended here. One that could
      // never be canonical is not a meeting policy at all.
      try {
        canonicalSpeakers(m.speakers as string[])
      } catch {
        return null
      }
      const audio = m.on && typeof m.audio === 'string' && /^[0-9a-f]{128}$/i.test(m.audio) ? m.audio.toLowerCase() : undefined
      return { op: 'meeting', on: m.on, speakers: [...(m.speakers as string[])], version: m.version as number, sig: m.sig.toLowerCase(), ...(audio && { audio }), ...(!audio && m.on && !m.speakers.length && typeof m.stage === 'string' && { stage: m.stage }) }
    }
    case 'recording': {
      if (typeof m.on !== 'boolean' || typeof m.id !== 'string' || !/^[0-9a-f]{32}$/.test(m.id)) return null
      if (!Number.isSafeInteger(m.version) || (m.version as number) < 0) return null
      if (typeof m.sig !== 'string' || !/^[0-9a-f]{128}$/i.test(m.sig)) return null
      return { op: 'recording', on: m.on, id: m.id, version: m.version as number, sig: m.sig.toLowerCase() }
    }
    case 'stats': {
      if (typeof m.on !== 'boolean' || !Number.isSafeInteger(m.version) || (m.version as number) < 0) return null
      if (!Number.isSafeInteger(m.until) || (m.until as number) < 0) return null
      if (typeof m.sig !== 'string' || !/^[0-9a-f]{128}$/i.test(m.sig)) return null
      return { op: 'stats', on: m.on, version: m.version as number, until: m.until as number, sig: m.sig.toLowerCase() }
    }
    case 'recording-capture': {
      if (typeof m.id !== 'string' || !/^[0-9a-f]{32}$/.test(m.id) || !isRecordingCapture(m.capture)) return null
      if (!Number.isSafeInteger(m.version) || (m.version as number) < 0) return null
      if (typeof m.recorder !== 'string' || !HEX64.test(m.recorder) || typeof m.device !== 'string' || !HEX64.test(m.device)) return null
      if (typeof m.sig !== 'string' || !/^[0-9a-f]{128}$/i.test(m.sig)) return null
      return { op: 'recording-capture', id: m.id, version: m.version as number, capture: m.capture, recorder: m.recorder, device: m.device, sig: m.sig.toLowerCase() }
    }
    case 'storage-grant?':
      // Strict: the web app's snapshot custody refuses a control message whose
      // decoded form differs from what was sent, so nothing may be dropped.
      return Object.keys(m).length === 1 ? { op: 'storage-grant?' } : null
    case 'node-migration':
      return readNodeMigrationFrame(m)
    case 'node': {
      if (Object.keys(m).length !== 2 || !m.event || typeof m.event !== 'object' || Array.isArray(m.event)) return null
      const event = m.event as Event
      if (Object.keys(event).length !== 7 || !readNodeRoom(event, event.created_at)) return null
      return { op: 'node', event }
    }
    case 'node-grant':
    case 'storage-grant': {
      if (Object.keys(m).length !== 2) return null
      const e = m.event
      if (typeof e !== 'object' || e === null || Array.isArray(e)) return null
      const ev = e as Record<string, unknown>
      if (Object.keys(ev).length !== 7 || ev.kind !== GROUP_GRANT_KIND || typeof ev.id !== 'string' || typeof ev.pubkey !== 'string' ||
          typeof ev.sig !== 'string' || typeof ev.content !== 'string' || !Number.isSafeInteger(ev.created_at) ||
          !Array.isArray(ev.tags) || !ev.tags.every((t) => Array.isArray(t) && t.every((v) => typeof v === 'string'))) return null
      return { op: m.op, event: ev as unknown as GroupEvent }
    }
    case 'hand':
      if (typeof m.up !== 'boolean') return null
      return { op: 'hand', up: m.up }
    case 'remove':
    case 'mute': {
      const participant = typeof m.participant === 'string' ? m.participant.toLowerCase() : undefined
      if (participant === undefined || !HEX64.test(participant)) return null
      return { op: m.op, participant }
    }
    case 'close':
      return { op: 'close' }
    case 'ask-first':
      if (typeof m.on !== 'boolean') return null
      return { op: 'ask-first', on: m.on }
    case 'ask-first-state': {
      if (typeof m.on !== 'boolean' || typeof m.can !== 'boolean') return null
      if (!Number.isSafeInteger(m.version) || (m.version as number) < 0) return null
      if (typeof m.sig !== 'string' || !/^[0-9a-f]{128}$/i.test(m.sig)) return null
      return { op: 'ask-first-state', on: m.on, can: m.can, version: m.version as number, sig: m.sig.toLowerCase() }
    }
    case 'link': {
      const bearer = typeof m.bearer === 'string' ? m.bearer.toLowerCase() : undefined
      if (bearer === undefined || !HEX64.test(bearer)) return null
      if (!Number.isSafeInteger(m.version) || (m.version as number) < 0) return null
      if (!Number.isSafeInteger(m.rotatedAt) || (m.rotatedAt as number) <= 0) return null
      if (typeof m.sig !== 'string' || !/^[0-9a-f]{128}$/i.test(m.sig)) return null
      return { op: 'link', bearer, version: m.version as number, rotatedAt: m.rotatedAt as number, sig: m.sig.toLowerCase() }
    }
    case 'approval-request': {
      const id = str(m.id, 64)
      const text = str(m.text, MAX_APPROVAL_TEXT)
      if (!id || !APPROVAL_ID.test(id) || !text) return null
      const out: ControlMessage = { op: 'approval-request', id, text }
      if (m.options !== undefined) {
        if (!Array.isArray(m.options) || m.options.length === 0 || m.options.length > MAX_APPROVAL_OPTIONS) return null
        if (!m.options.every((o) => typeof o === 'string' && APPROVAL_OPTION.test(o))) return null
        out.options = [...new Set(m.options as string[])]
      }
      if (m.expiresAt !== undefined) {
        if (!Number.isSafeInteger(m.expiresAt) || (m.expiresAt as number) <= 0) return null
        out.expiresAt = m.expiresAt as number
      }
      // Dropped rather than refused when malformed: the question still reads.
      const knock = m.knock === undefined ? undefined : readKnock(m.knock)
      if (knock) out.knock = knock
      return out
    }
    case 'approval': {
      const id = str(m.id, 64)
      const verdict = str(m.verdict, 32)
      if (!id || !APPROVAL_ID.test(id) || !verdict || !APPROVAL_OPTION.test(verdict)) return null
      const out: ControlMessage = { op: 'approval', id, verdict }
      const note = str(m.note, MAX_DESCRIPTION)
      if (note) out.note = note
      return out
    }
    case 'nudge':
      if (typeof m.on !== 'boolean') return null
      return { op: 'nudge', on: m.on }
    case 'name': {
      // Refused rather than cut: a name over the cap is not one an honest
      // client writes, and a limit that silently drops the tail is a limit
      // somebody aims at. What is left is sanitised exactly as a display
      // name or a link's `n` is, and nothing left means no rename.
      if (typeof m.name !== 'string' || [...m.name].length > MAX_DISPLAY_NAME_LENGTH) return null
      const name = sanitiseDisplayName(m.name)
      if (name === undefined) return null
      if (typeof m.id !== 'string' || !ROOM_NAME_ID.test(m.id)) return null
      if (!Number.isSafeInteger(m.at) || (m.at as number) <= 0) return null
      if (m.carried !== undefined && m.carried !== true) return null
      return m.carried ? { op: 'name', name, id: m.id, at: m.at as number, carried: true } : { op: 'name', name, id: m.id, at: m.at as number }
    }
    default:
      return null
  }
}

/** What a member can ask an agent host to do with an agent in its
 *  catalogue: bring it into the room, or stop it. */
export type HostCommand = 'invite' | 'dismiss'

/** Whether a request will be acted on, and what to tell the room when it
 *  will not. Shaped like `OwnershipVerdict`: a refusal carries its reason,
 *  so the reason a host logs is the reason the room is given. */
export type HostCommandVerdict = { ok: true } | { ok: false; reason: string }

/**
 * Whether a participant may make an agent host act.
 *
 * The control channel is derived from the room key, so anybody holding a
 * link can write to it, and a link is forwarded by design. That makes
 * "which member sent this" the only thing worth asking, and it is already
 * on the message: a control message is a chat message, bound to a
 * participant by the credential it carries and checked by every reader.
 *
 * The rule is deliberately asymmetric, and `docs/decisions.md` has the
 * reasoning. Inviting starts a process on somebody else's machine and
 * hands the room's key to an agent nobody vouched for, so only the
 * person the host belongs to may do it. Dismissing stops one, and its
 * worst outcome is an agent that has to be invited again, so any member
 * may. A host that cannot say whose it is refuses every invitation:
 * absent an answer, the answer is no.
 *
 * `principal` is a key, not a proof, because how a caller established it is
 * the caller's business. `AgentHost` takes it from the ownership proof the
 * host carries and re-verifies that proof at every use, since a proof
 * cannot be revoked except by expiring.
 */
export function mayCommandHost(opts: { op: HostCommand; sender: string; principal?: string }): HostCommandVerdict {
  if (opts.op === 'dismiss') return { ok: true }
  if (!opts.principal) {
    return { ok: false, reason: 'this host has not been told whose it is, so nobody may invite: give it --owner-proof' }
  }
  if (opts.sender.toLowerCase() !== opts.principal.toLowerCase()) {
    return { ok: false, reason: 'only the person this host belongs to may start an agent on it' }
  }
  return { ok: true }
}
