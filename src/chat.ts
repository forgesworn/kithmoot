import type { ExpirationDeadline } from './expiration.js'
import type { RoomMessageTimers } from './room-message-timer.js'
import { fitsChatPlaintext, fitsInlineChat, inlineChatPreview, MAX_CHAT_TEXT_LENGTH } from './inline-chat.js'
import { roomStreamName } from './channel-names.js'
import { RESERVED_CHANNELS } from './epoch.js'
import { chatEventDeadline } from './chat-expiry.js'
import { privateAttachmentLocation } from './private-attachment.js'
import { finalizeEvent, getPublicKey, type Event } from 'nostr-tools/pure'
import type { ProtocolExecution } from './protocol-execution.js'
import { registerNativeChatView } from './session-native-binding.js'
import { captureProtocolData, protocolTask } from './protocol-execution.js'
import { nip44 } from 'nostr-tools'
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils'
import { hkdf } from '@noble/hashes/hkdf'
import { sha256 } from '@noble/hashes/sha2'
import { schnorr } from '@noble/curves/secp256k1.js'
import { KINDS } from './kinds.js'
import { withExpiration } from './expiration.js'
import { expiryForEvent } from './node-event-expiry.js'
import { normaliseReaction, type ChatReaction } from './reactions.js'
import { normaliseArtwork, normaliseOutgoingArtwork, MAX_CHAT_ARTWORK, type ChatArtwork } from './artwork.js'
import { roomLogoPayload } from './room-logo-payload.js'
import type { LogoImage } from './logo-image.js'
import { compareMessages } from './message-order.js'
import { chatPollFallback, normaliseChatPoll, type ChatPoll } from './chat-polls.js'
import { assignmentPayload, ASSIGNMENT_CHANNEL } from './assignments.js'
import { ROOM_BOARD_CHANNEL, validBoardPart, type BoardPart } from './room-board-wire.js'
import {
  normaliseInvite,
  normaliseMentions,
  normaliseMessageRef,
  validMessageId,
  MAX_MENTIONS,
  type ChatInvite,
  type MessageRef,
} from './messages.js'
import { verifyEventUncached } from './verify.js'
import { verifyDeviceCredential } from './credential.js'
import { hexEquals, normaliseHex } from './hex.js'
import { sanitiseDisplayName } from './display-name.js'
import { evaluateAccess } from './access.js'
import { inspectAgentOwnershipSignature, normaliseAgentOwnership, verifyAgentOwnership } from './ownership.js'
import type { HandoverPublishOptions, MonitoredSubscription, RelayTransport, SubscriptionRelayUpdate } from './relay-pool.js'
import { compareArchived, olderThan, type ArchiveCursor, type ArchiveMeta, type EventArchive } from './archive.js'
import { isQuietPolicy } from './quiet.js'
import { laneOfRelayUrl, laneOfRelays, type Lane } from './lane.js'
import type { AgentOwnership, DeviceCredential, KindredProof, RoomPolicy } from './types.js'
// `deriveChannel`, `CHANNEL_ID_INFO`, `CHANNEL_KEY_INFO` and
// `MAX_CHANNEL_NAME_LENGTH` moved to @forgesworn/fold-kit's `channel.ts`
// (see the T2.1 codec cutover); `ChatLog` and the chat event codecs below
// stay here. Re-exported under their existing names so every import of
// `./chat.js` keeps working - but NOT `CHANNEL_LABELS`: that name does not
// exist in KithMoot today (this file's own label is `CHAT_LABELS`, below).
import { deriveChannel, CHANNEL_ID_INFO, CHANNEL_KEY_INFO, MAX_CHANNEL_NAME_LENGTH } from '@forgesworn/fold-kit'
import { MAX_HISTORY_EPOCHS } from './epoch.js'
import { decodeDeliveryReceipt, encodeDeliveryReceipt, type DeliveryReceipt } from './delivery-receipt.js'
import { ChatIngestGuard, MAX_REJECTED_CHAT_EVENTS } from './chat-ingest-guard.js'

export { deriveChannel, CHANNEL_ID_INFO, CHANNEL_KEY_INFO, MAX_CHANNEL_NAME_LENGTH }

export { MAX_CHAT_TEXT_LENGTH }
export const CHAT_RETENTION_SECONDS = 30 * 24 * 60 * 60
export const MAX_CHAT_MESSAGES = 500
export const MAX_CHAT_MESSAGES_PER_MINUTE = 30
/** How many archived messages one step back through history reads. */
export const CHAT_ARCHIVE_PAGE = 100
/** Archived events decoded between two yields to the page: a decode is a
 *  signature, a credential and a decryption, a few milliseconds each. */
const ARCHIVE_DECODE_CHUNK = 40

/** What a message is, when it is not simply something somebody typed. */
export type ChatMessageKind = 'transcript' | 'directive'

export interface ChatMessage {
  /** Authenticated shared-work operation, inside room encryption only. */
  assignment?: Event
  /** One part of a change to the room's own board, in the board channel
   *  only. Not conversation: see `room-board-wire.ts`. */
  board?: BoardPart
  /**
   * The lane this message actually travelled, worked out by the reader
   * from the relay that delivered it. Never on the wire: a decoder strips
   * any `lane` a payload carries, because the sender does not get to say
   * how private the delivery was. Undefined when the transport could not
   * say. See `lane.ts`.
   */
  lane?: Lane
  id: string
  participant: string
  device: string
  /** Proof that `device` speaks for `participant` in this room. Carried with
   *  the message rather than looked up in the roster, because chat is
   *  durable: a late joiner reads history from senders who have long since
   *  left the room and are in nobody's roster any more. */
  credential: DeviceCredential
  /** Required in a gated room for the same reason it is carried on a roster
   * entry: durable chat must remain independently admissible after the live
   * presence entry has disappeared. */
  proof?: KindredProof
  /**
   * What the sender calls themselves, sanitised - see `RosterEntry.name`
   * for what that is and is not worth.
   *
   * Carried on the message rather than read off the roster for the same
   * reason the credential is: chat is durable and the roster is ephemeral,
   * so a message read out of history was sent by somebody who may be in
   * nobody's roster now.
   */
  name?: string
  text: string
  /** Room poll or ballot. Both are signed and encrypted like the rest of chat. */
  poll?: ChatPoll
  /** Encrypted reaction update; text is a readable fallback for older clients. */
  reaction?: ChatReaction
  /** Unix seconds. The signed outer expiration must match this encrypted field. */
  disappearsAt?: number
  sentAt: number
  /**
   * The same moment in milliseconds, for order only: two messages in one
   * second otherwise fall back to their ids, which is to say at random.
   * Inside the ciphertext alone - the event's `created_at` stays in
   * seconds. Kept only when it falls within `sentAt`'s second; a reader
   * drops anything else and keeps the message. Absent from older clients,
   * whose messages order as the start of their second.
   */
  sentAtMs?: number
  /**
   * `transcript` when `text` is what somebody SAID, written down by the
   * sender - an agent that was listening - rather than something the sender
   * typed. Absent on an ordinary message, so the wire is byte-identical for
   * a client that has never heard of transcripts, and such a client shows
   * it as an ordinary message from the transcriber, which is honest.
   *
   * `directive` when `text` is what the SENDER said, out loud, while
   * deliberately holding the microphone down to address the agents. It is
   * an instruction rather than conversation, and the distinction is the
   * whole point: pressing a microphone is already an unambiguous act of
   * address, so nobody should have to say a machine's name out loud to be
   * heard by one, and an adapter may treat a directive as a mention
   * whatever its engagement pattern otherwise says.
   *
   * A directive carries no `speaker`. A transcript needs one because the
   * sender is writing down somebody else's words; a directive is the
   * sender's own, so `participant` already says whose they are, and a
   * second claim would only be a weaker copy of it.
   *
   * Like a transcript it degrades honestly: a client that has never heard
   * of directives shows an ordinary message from the person who spoke.
   */
  kind?: ChatMessageKind
  /**
   * For a transcript: the participant whose words these are. A claim made
   * by the transcriber, exactly as a display name is a claim made by its
   * owner, and rendered the same way - beside a pubkey, never instead of
   * one. Absent unless `kind` is set.
   */
  speaker?: string
  /**
   * Files shared through Wildbloom, riding with the message. Absent on a
   * message that carries none, so the wire is byte-identical for a client
   * that has never heard of attachments, and such a client shows the text,
   * which the sender wrote as the caption. See `ChatAttachment`.
   */
  attachments?: ChatAttachment[]
  /** Bundled stickers and GIFs, inside the encrypted chat payload only. */
  artwork?: ChatArtwork[]
  /** Private room metadata; null deliberately removes the room override. */
  roomLogo?: LogoImage | null
  /**
   * Whose agent the sender is, when it is one and its principal has said
   * so. Carried on the message for the reason the credential is: chat is
   * durable and the roster is not, and a line read out of history was
   * written by an agent that may be in nobody's roster now. Verified by
   * `decodeChatEvent` as at the message's send time, like the credential,
   * and dropped if it does not hold. See `AgentOwnership`.
   */
  owner?: AgentOwnership
  /** Signature-valid historical claim without current owner authority. */
  ownerClaim?: AgentOwnership
  /**
   * The message this one answers, and the root of the thread it belongs
   * to. A reply to a root carries both, equal; deeper in a thread `thread`
   * is the root and `reply` the message answered. `thread` absent with
   * `reply` present means the parent is the root. A malformed reference
   * is dropped and the message stays. See `docs/messages.md`.
   */
  reply?: MessageRef
  thread?: MessageRef
  /**
   * The id of the ORIGINAL message this one replaces, same author, same
   * channel. The whole new message: text, attachments and mentions. A
   * message carrying this is an edit, not a message, and a reader shows
   * the latest edit on the original's frame; see `resolveConversation`.
   */
  replaces?: string
  /**
   * The id of the original this retracts, same author. An author-signed
   * tombstone, cooperative like every deletion here: every admitted device
   * already holds the plaintext. Carries nothing else.
   */
  retracts?: string
  /**
   * Who this addresses: participant keys, and `everyone`. The sender's
   * declaration, on the wire, so what shows as a mention is exactly what
   * an agent answers to. Absent on a message from before the field
   * existed, which readers match by name instead; see `mentionsOf`.
   */
  mentions?: string[]
  /**
   * A direct-message invitation, sealed to one member of this room. Not
   * conversation; shown to nobody but `to`. See `ChatInvite` and `dm.ts`.
   */
  invite?: ChatInvite
}

/**
 * One file shared through Wildbloom.
 *
 * Wildbloom uploads only an encrypted envelope and publishes a kind-1063
 * event naming where it is and what its bytes hash to; the key that opens
 * it is shown to the uploader once and goes nowhere public. Here it goes
 * into the chat, inside the room-key ciphertext, which is the one place
 * every member can read and nobody else can. That is not a weakening of
 * Wildbloom's model but the case it was designed for: the key travels by a
 * channel the people concerned already trust, and the room is that channel.
 * A quiet room never publishes the kind-1063 event at all, because this
 * message already carries the url, hash and key a reader needs; see
 * `src/quiet.ts`.
 *
 * The hints are what the sender chose to say about the file before anyone
 * has fetched it, so a reader can decide whether to. They are claims like a
 * display name is; the envelope's own metadata is what the file turns out
 * to be.
 */
export interface ChatAttachment {
  /** The kind-1063 event id, when one was published: where this came from,
   *  for anyone who wants to check the public record. Absent in a quiet
   *  room, which never publishes that announcement - see `src/quiet.ts` -
   *  because this message already carries everything a reader needs. */
  event?: string
  /** HTTPS storage, or a canonical paired Link fsl:// node/hash reference. */
  url: string
  /** SHA-256 of the served envelope bytes, the event's `x` tag. Checked
   *  before the key is ever applied to a download. */
  sha256: string
  /** The Wildbloom recovery key, as 64 hex characters. */
  key: string
  /** What the sender says the file is called. */
  name?: string
  /** What the sender says it is, as a media type. */
  type?: string
  /** The envelope's byte count: what a click will download. */
  size?: number
}

export const MAX_CHAT_ATTACHMENTS = 4
export const MAX_ATTACHMENT_URL_LENGTH = 2048
export const MAX_ATTACHMENT_NAME_LENGTH = 255
const MAX_ATTACHMENT_TYPE_LENGTH = 128
const MEDIA_TYPE = /^[\w.+-]+\/[\w.+-]+$/
const HEX_64 = /^[0-9a-fA-F]{64}$/

/**
 * The one honest shape of an attachment, or null. Runs on the way out as
 * well as on the way in, like a display name: the JSON off a relay is
 * anybody's, and the object handed to `send` is a caller's.
 */
export function normaliseAttachment(raw: unknown): ChatAttachment | null {
  if (!raw || typeof raw !== 'object') return null
  const a = raw as Record<string, unknown>
  if (a.event !== undefined && (typeof a.event !== 'string' || !HEX_64.test(a.event))) return null
  if (typeof a.sha256 !== 'string' || !HEX_64.test(a.sha256)) return null
  if (typeof a.key !== 'string' || !HEX_64.test(a.key)) return null
  if (typeof a.url !== 'string' || a.url.length === 0 || a.url.length > MAX_ATTACHMENT_URL_LENGTH) return null
  let url: URL
  try {
    url = new URL(a.url)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && !privateAttachmentLocation(a.url, a.sha256)) return null
  const out: ChatAttachment = {
    url: a.url,
    sha256: normaliseHex(a.sha256),
    key: normaliseHex(a.key),
  }
  if (typeof a.event === 'string') out.event = normaliseHex(a.event)
  const name = sanitiseAttachmentName(a.name)
  if (name !== undefined) out.name = name
  if (typeof a.type === 'string' && a.type.length <= MAX_ATTACHMENT_TYPE_LENGTH && MEDIA_TYPE.test(a.type)) {
    out.type = a.type.toLowerCase()
  }
  if (typeof a.size === 'number' && Number.isSafeInteger(a.size) && a.size >= 0) out.size = a.size
  return out
}

/**
 * A file name gets the display-name treatment - no invisibles, no second
 * row, no reversed direction - but a longer leash, because a file name is
 * allowed to be a sentence and is not standing in for an identity.
 */
function sanitiseAttachmentName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const collapsed = raw
    .replace(/\s+/gu, ' ')
    .replace(/\p{C}/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
  if (!collapsed) return undefined
  const characters = [...collapsed]
  if (characters.length <= MAX_ATTACHMENT_NAME_LENGTH) return collapsed
  return characters.slice(0, MAX_ATTACHMENT_NAME_LENGTH).join('').trim() || undefined
}

/** The attachments of a message in their honest shape, or undefined if
 *  there are none worth carrying. Throws when there are too many: that is
 *  a caller's mistake, not a relay's, and it should not be papered over. */
function honestAttachments(raw: unknown): ChatAttachment[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) return undefined
  const kept = raw.map(normaliseAttachment).filter((a): a is ChatAttachment => a !== null)
  if (kept.length > MAX_CHAT_ATTACHMENTS) throw new Error(`a message carries at most ${MAX_CHAT_ATTACHMENTS} attachments`)
  return kept.length ? kept : undefined
}

/** The mentions of a message in their honest shape, or undefined if none
 *  are worth carrying. Throws over the cap, for the reason attachments do. */
function honestMentions(raw: unknown): string[] | undefined {
  if (raw === undefined || !Array.isArray(raw)) return undefined
  if (raw.length > MAX_MENTIONS) throw new Error(`a message names at most ${MAX_MENTIONS} participants`)
  const kept = normaliseMentions(raw)
  return kept.length ? kept : undefined
}

/**
 * The id and key a room's traffic rides under in its current epoch. Omitted
 * in epoch 0, where they are the room id and the room key and the wire is
 * byte for byte what it was before epochs existed. See `epoch.ts`.
 */
export interface EpochRoot {
  id: string
  key: Uint8Array
}

/**
 * An epoch a log has left, kept so that a message published under it which
 * had not reached this device yet is still read. Without it, a device that
 * follows a rekey, or several in a row on coming back, stops listening to
 * the epoch it leaves before any relay has answered, and whatever was said
 * there that it had not already heard is lost without a word.
 */
export interface PastEpoch {
  /** The epoch's id and key. Undefined for epoch 0. */
  root?: EpochRoot
  /** When the room left it, in unix seconds: the rekey's `at`. */
  leftAt: number
}

/** How many left epochs a log goes on reading: the history window's
 *  `MAX_HISTORY_EPOCHS`, the rule every client applies, so what an
 *  authority's grant hands a newcomer is what a member goes on reading. A
 *  weekly schedule keeps about five inside the 30 days; removals are what
 *  push it higher. Relays cap the filters a request may carry, so not every
 *  one gets a filter of its own: see `SEPARATE_PAST_FILTERS`. */
export const MAX_PAST_EPOCHS = MAX_HISTORY_EPOCHS

/** How many of the most recently left epochs keep a filter, and so a
 *  `limit`, of their own. Any older ones share one filter with several `#d`
 *  values, so a log asks a relay for at most six filters however many
 *  epochs it reads. */
const SEPARATE_PAST_FILTERS = 4

export interface EncodeChatOptions {
  /** The room this message belongs to: what its credential is checked
   *  against, whatever epoch it rides in. */
  roomId: string
  roomKey: Uint8Array
  deviceSk: Uint8Array
  /** Which channel of the room this rides in. Omit for the main chat. See
   *  `deriveChannel`. */
  channel?: string
  /** The epoch to ride in. Omit for epoch 0. */
  epoch?: EpochRoot
  /** A conference room's end, in unix seconds: carried as a NIP-40
   *  expiration (see `withExpiration`). Omit for a room with no end. */
  expiresAt?: ExpirationDeadline
  /** `2` signs the event with a key made for this message alone and moves
   *  the device's signature inside the encryption (`CHAT_ENVELOPE_2`), so a
   *  relay's history no longer says which device wrote what. A reader older
   *  than chat envelope 2 drops such a message, so this stays off until
   *  every client's reader has shipped and had a release in the field.
   *  Omitted, the event is byte-identical to before. */
  envelope?: 2
}

/**
 * Chat envelope 2: a throwaway outer author for chat (key-schedule parity
 * doc, phase 3; `docs/protocol.md`, "Chat envelope 2").
 *
 * The kind 1460 event is signed by a key made for this one message, and
 * its NIP-44 content is `{"v":2,"body":<string>,"sig":<hex>}`. `body` is
 * the message JSON exactly as an envelope-1 event carries it, kept as a
 * string so a reader hashes the bytes the sender signed. `sig` is the
 * device's BIP-340 signature over SHA-256 of UTF-8
 * `kithmoot/v1/chat-envelope-2:<room id>:<d tag>:<outer pubkey>:<created_at>:`
 * followed by `body`. Binding the outer pubkey means the body cannot be
 * lifted into another event: anybody but the sender who wanted to restamp,
 * retag or rewrap it would need a fresh outer key, and the signature
 * names this one.
 */
export const CHAT_ENVELOPE_2 = 'kithmoot/v1/chat-envelope-2'
const CHAT_OUTER_KEY_INFO = 'kithmoot/v1/chat-outer'

/** What the device signs inside envelope 2. Every hex lower case. */
export function chatEnvelope2Digest(roomId: string, d: string, outer: string, createdAt: number, body: string): Uint8Array {
  return sha256(new TextEncoder().encode(`${CHAT_ENVELOPE_2}:${normaliseHex(roomId)}:${normaliseHex(d)}:${normaliseHex(outer)}:${createdAt}:${body}`))
}

/**
 * The outer key of one envelope-2 message: HKDF-SHA256 of the device key,
 * empty salt, info `kithmoot/v1/chat-outer:<d tag>:<message id>`. Derived,
 * not drawn, so the device can sign a NIP-09 deletion of its own messages
 * later (self-destruct, an agent tidying up) without keeping a key per
 * message. Nobody without the device key can link two of them. A reader
 * never needs this: it checks the signature inside.
 */
export function chatOuterSecretKey(deviceSk: Uint8Array, d: string, messageId: string): Uint8Array {
  const sk = hkdf(sha256, deviceSk, undefined, new TextEncoder().encode(`${CHAT_OUTER_KEY_INFO}:${normaliseHex(d)}:${messageId}`), 32)
  // Outside [1, n) with negligible probability; refuse rather than reduce.
  getPublicKey(sk)
  return sk
}

/** The root a channel derives from: the epoch's id and key when there is
 *  one, the room's otherwise. */
function rootOf(opts: { roomId: string; roomKey: Uint8Array; epoch?: EpochRoot }): EpochRoot {
  return opts.epoch ?? { id: opts.roomId, key: opts.roomKey }
}

// Inspect the raw fields before normalising them. A malformed statement
// must not become an ordinary long message when its bad parts are discarded.
function allowsLongText(msg: ChatMessage, text: unknown, channel?: string): text is string {
  return typeof text === 'string' && text.length > MAX_CHAT_TEXT_LENGTH && fitsInlineChat(text, channel)
    && [msg.kind, msg.reaction, msg.retracts, msg.invite, msg.roomLogo, msg.poll, msg.assignment, msg.board]
      .every(value => value === undefined)
}

function mayDisappear(channel?: string): boolean {
  return channel === undefined || (!roomStreamName(channel) && !RESERVED_CHANNELS.includes(channel.trim().toLowerCase()))
}

function validDisappearance(msg: ChatMessage, channel?: string): boolean {
  return msg.disappearsAt !== undefined && Number.isSafeInteger(msg.disappearsAt)
    && msg.disappearsAt > msg.sentAt && msg.disappearsAt - msg.sentAt <= 2592000
    && mayDisappear(channel) && msg.artwork === undefined
    && msg.roomLogo === undefined && msg.invite === undefined && msg.poll === undefined
}

/**
 * Encode a chat message as an event encrypted to the room key.
 *
 * This rides the same channel as the roster - the room key - so chat works
 * before any media connection exists, survives reconnects, and gives late
 * joiners history, because unlike the signalling wrap it is published under
 * a DURABLE kind (see `KINDS.CHAT`).
 */
export function encodeChatEvent(msg: ChatMessage, opts: EncodeChatOptions): Event {
  const poll = normaliseChatPoll(msg.poll)
  if (msg.poll !== undefined && (!poll || opts.channel !== undefined || msg.text !== chatPollFallback(poll) ||
      [msg.reaction, msg.replaces, msg.retracts, msg.invite, msg.assignment, msg.roomLogo, msg.board, msg.kind,
        msg.attachments, msg.artwork, msg.reply, msg.thread, msg.mentions].some(value => value !== undefined))) {
    throw new Error('Invalid room poll message')
  }
  const roomLogo = msg.roomLogo === undefined ? undefined : roomLogoPayload(msg.text, msg.roomLogo, opts.channel)
  if (msg.roomLogo !== undefined && roomLogo === undefined) throw new Error('Invalid room logo envelope')
  if (msg.assignment) {
    const payload = assignmentPayload(msg.assignment, opts.roomId)
    if (opts.channel !== ASSIGNMENT_CHANNEL || !payload || msg.assignment.pubkey !== msg.participant ||
        (payload.device !== undefined && payload.device !== msg.device)) throw new Error('Invalid assignment envelope')
  }
  if (msg.board !== undefined && (opts.channel !== ROOM_BOARD_CHANNEL || !validBoardPart(msg.board))) throw new Error('Invalid board envelope')
  // Sanitised on the way out as well as on the way in - see
  // `encodeRosterEvent` for why both. `name: undefined` is dropped by
  // JSON.stringify, so a message with no name is byte-identical to one
  // encoded before names existed.
  // `kind` and `speaker` are written only in the one honest shape, so a
  // message that is not a transcript is byte-identical to one encoded
  // before transcripts existed.
  // Attachments likewise: only the honest shape, and none at all rather
  // than an empty list, so a message without them is byte-identical to one
  // encoded before attachments existed.
  const transcript = msg.kind === 'transcript'
  const directive = msg.kind === 'directive'
  const suppliedOwner = msg.owner ? normaliseAgentOwnership(msg.owner) ?? undefined : undefined
  const currentOwner = suppliedOwner && verifyAgentOwnership(suppliedOwner, { agent: msg.participant, now: msg.sentAt }).ok ? suppliedOwner : undefined
  const historicalOwner = !currentOwner && suppliedOwner && inspectAgentOwnershipSignature(suppliedOwner, { agent: msg.participant, now: msg.sentAt }).ok ? suppliedOwner : undefined
  const claimedOwner = !currentOwner && msg.ownerClaim ? normaliseAgentOwnership(msg.ownerClaim) ?? undefined : undefined
  const longText = msg.text.length > MAX_CHAT_TEXT_LENGTH ? msg.text : undefined
  if (longText !== undefined && !allowsLongText(msg, longText, opts.channel)) {
    throw new Error('This message exceeds the text limit for this conversation.')
  }
  const plaintext = JSON.stringify({
    ...msg,
    text: longText === undefined ? msg.text : inlineChatPreview(longText),
    longText,
    name: sanitiseDisplayName(msg.name),
    kind: transcript ? 'transcript' : directive ? 'directive' : undefined,
    speaker: transcript && typeof msg.speaker === 'string' ? normaliseHex(msg.speaker) : undefined,
    attachments: honestAttachments(msg.attachments),
    artwork: normaliseOutgoingArtwork(msg.artwork),
    poll,
    roomLogo,
    reaction: msg.reaction === undefined ? undefined : normaliseReaction(msg.reaction),
    owner: currentOwner,
    ownerClaim: historicalOwner ?? (claimedOwner && inspectAgentOwnershipSignature(claimedOwner, { agent: msg.participant, now: msg.sentAt }).ok ? claimedOwner : undefined),
    // The message layer's fields, each in its one honest shape or absent,
    // so a message that says nothing about another is byte-identical to
    // one encoded before any of them existed.
    reply: msg.reply === undefined ? undefined : normaliseMessageRef(msg.reply) ?? undefined,
    thread: msg.thread === undefined ? undefined : normaliseMessageRef(msg.thread) ?? undefined,
    replaces: validMessageId(msg.replaces) ? msg.replaces : undefined,
    retracts: validMessageId(msg.retracts) ? msg.retracts : undefined,
    mentions: honestMentions(msg.mentions),
    invite: msg.invite === undefined ? undefined : normaliseInvite(msg.invite) ?? undefined,
  })
  const root = rootOf(opts)
  const { id, key } = deriveChannel(root.id, root.key, opts.channel)
  const tags = withExpiration([['d', id]], opts.expiresAt)
  if (msg.disappearsAt !== undefined) {
    if (!validDisappearance(msg, opts.channel) || chatEventDeadline({ tags }) !== msg.disappearsAt) {
      throw Error('Invalid disappearing message or unsupported content')
    }
  }
  function encrypt(body: string): string {
    if (longText !== undefined && !fitsChatPlaintext(body)) {
      throw new Error('This message is too large after formatting. Split the text or attach it as a document.')
    }
    return nip44.v2.encrypt(body, key)
  }
  if (opts.envelope !== 2) {
    return finalizeEvent({ kind: KINDS.CHAT, created_at: msg.sentAt, tags, content: encrypt(plaintext) }, opts.deviceSk)
  }
  if (!hexEquals(getPublicKey(opts.deviceSk), msg.device)) throw new Error('a chat message is signed by the device it names')
  const outerSk = chatOuterSecretKey(opts.deviceSk, id, msg.id)
  try {
    const outer = getPublicKey(outerSk)
    const sig = bytesToHex(schnorr.sign(chatEnvelope2Digest(opts.roomId, id, outer, msg.sentAt, plaintext), opts.deviceSk))
    const content = encrypt(JSON.stringify({ v: 2, body: plaintext, sig }))
    return finalizeEvent({ kind: KINDS.CHAT, created_at: msg.sentAt, tags, content }, outerSk)
  } finally {
    outerSk.fill(0)
  }
}

/** One stream of chat on the wire: its `d` tag and the key its content is
 *  sealed under (`deriveChannel` of an epoch root and a channel name). */
export interface ChatStream {
  d: string
  key: Uint8Array
}

/** Every stream for these roots and channels: the main chat (`undefined`)
 *  and each named channel, in each root, once each. */
export function chatStreamsOf(roots: readonly EpochRoot[], channels: readonly (string | undefined)[]): ChatStream[] {
  const out = new Map<string, ChatStream>()
  for (const root of roots) {
    for (const name of new Set(channels)) {
      const { id, key } = deriveChannel(root.id, root.key, name)
      if (!out.has(id)) out.set(id, { d: id, key })
    }
  }
  return [...out.values()]
}

/**
 * The envelope-2 chat events among `events` that this device wrote, each
 * with the outer key that signed it, so the device can ask for its deletion
 * (NIP-09 takes a deletion only from the event's own author). An event is
 * this device's when its stream opens it, its body names this device, and
 * the outer key derived from this device's key, the stream and the
 * message id is the event's author: nobody else can produce an event signed
 * by that key, so the inner signature need not be checked. Envelope-1
 * events are left out: the device key signed them, and is asked by author
 * as before. Never throws.
 */
export function ownEnvelope2Events(events: readonly Event[], streams: readonly ChatStream[], deviceSk: Uint8Array): Array<{ event: Event; sk: Uint8Array }> {
  const device = getPublicKey(deviceSk)
  const byD = new Map(streams.map((s) => [normaliseHex(s.d), s]))
  const out: Array<{ event: Event; sk: Uint8Array }> = []
  for (const event of events) {
    let sk: Uint8Array | undefined
    try {
      if (event.kind !== KINDS.CHAT || hexEquals(event.pubkey, device)) continue
      const d = event.tags.find((t) => t[0] === 'd')?.[1]
      const stream = d === undefined ? undefined : byD.get(normaliseHex(d))
      if (!stream) continue
      const envelope = openEnvelope2(JSON.parse(nip44.v2.decrypt(event.content, stream.key)))
      if (!envelope) continue
      const body = JSON.parse(envelope.body) as { id?: unknown; device?: unknown }
      if (typeof body.id !== 'string' || typeof body.device !== 'string' || !hexEquals(body.device, device)) continue
      sk = chatOuterSecretKey(deviceSk, stream.d, body.id)
      if (hexEquals(getPublicKey(sk), event.pubkey)) {
        out.push({ event, sk })
        sk = undefined // The caller now owns its erasure.
      }
    } catch {
      // Not ours, or not readable here: nothing to ask for.
    } finally {
      sk?.fill(0)
    }
  }
  return out
}

/** The message inside an envelope-2 plaintext, and the device signature to
 *  check it against; null for envelope 1. Throws on a malformed envelope 2,
 *  which the caller refuses. */
function openEnvelope2(parsed: unknown): { body: string; sig: string } | null {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const raw = parsed as Record<string, unknown>
  if (raw.v === undefined) return null
  const keys = Object.keys(raw).sort()
  if (raw.v !== 2 || keys.length !== 3 || keys[0] !== 'body' || keys[1] !== 'sig' || keys[2] !== 'v') throw new Error('malformed chat envelope')
  if (typeof raw.body !== 'string' || typeof raw.sig !== 'string' || !/^[0-9a-f]{128}$/.test(raw.sig)) throw new Error('malformed chat envelope')
  return { body: raw.body, sig: raw.sig }
}

export interface DecodeChatOptions {
  roomId: string
  roomKey: Uint8Array
  /** Readers without synchronised controls must never import a timed body as ordinary chat. */
  messageTimers?: RoomMessageTimers
  /** Called immediately when disappearing messages expire and are purged from this log. */
  onExpired?: (messages: ChatMessage[]) => void
  /** Unix seconds. Bounds how far into the future a message may claim to
   *  have been sent - see `MAX_CLOCK_SKEW_SECONDS`. */
  now: number
  policy?: RoomPolicy
  /** Which channel to read. Omit for the main chat. A message on another
   *  channel does not decode: it is under another id and another key. The
   *  credential inside is still checked against the ROOM, because that is
   *  what it names - a channel is a place in a room, not a room. */
  channel?: string
  /** The epoch to read. Omit for epoch 0. A message from another epoch
   *  does not decode, for the same reason a message on another channel
   *  does not: it is under another id and another key. A `ChatLog` reads
   *  the epochs it has left by decoding each under its own root; see
   *  `PastEpoch`. */
  epoch?: EpochRoot
}

/**
 * How far ahead of our own clock a message may claim to have been sent.
 *
 * The credential is checked as at `sentAt` rather than as at now, because a
 * message read out of history was sent under a credential that has since
 * expired - checking it against the reader's clock would make all history
 * unverifiable after twelve hours. The sender gains nothing by choosing
 * `sentAt`: it still has to fall inside a window during which they genuinely
 * held a credential for the participant they name. This bound is what stops
 * that window being pushed forward indefinitely.
 */
const MAX_CLOCK_SKEW_SECONDS = 300

/**
 * Decode and verify a chat event. Returns null for anything that does not
 * check out - wrong key, wrong room, bad signature, a device that did not
 * sign the message it claims to be from, or a malformed payload. Never
 * throws, because this runs inside a relay subscription handler where a
 * throw would take down the whole room.
 */
export function decodeChatEvent(event: Event, opts: DecodeChatOptions): ChatMessage | null {
  try {
    if (event.kind !== KINDS.CHAT) return null
    const root = rootOf(opts)
    const { id, key } = deriveChannel(root.id, root.key, opts.channel)
    const roomTag = event.tags.find((t) => t[0] === 'd')?.[1]
    if (roomTag === undefined || !hexEquals(roomTag, id)) return null
    if (!verifyEventUncached(event)) return null

    const outerPlaintext = nip44.v2.decrypt(event.content, key)
    const envelope2 = openEnvelope2(JSON.parse(outerPlaintext))
    const msg = JSON.parse(envelope2 ? envelope2.body : outerPlaintext) as ChatMessage & { longText?: unknown }
    if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) return null

    if (
      typeof msg.id !== 'string' ||
      typeof msg.participant !== 'string' ||
      typeof msg.device !== 'string' ||
      typeof msg.text !== 'string' ||
      typeof msg.sentAt !== 'number' ||
      typeof msg.credential !== 'object' ||
      msg.credential === null
    ) {
      return null
    }
    if (msg.id.length === 0 || msg.id.length > 128) return null
    if (msg.text.length === 0 || msg.text.length > MAX_CHAT_TEXT_LENGTH) return null
    if ('longText' in msg) {
      if (isQuietPolicy(opts.policy) || !fitsChatPlaintext(outerPlaintext) ||
          !allowsLongText(msg, msg.longText, opts.channel) || msg.text !== inlineChatPreview(msg.longText)) return null
      msg.text = msg.longText
      delete msg.longText
    }
    if (!Number.isSafeInteger(msg.sentAt)) return null
    if (opts.messageTimers && !opts.messageTimers.accepts(opts.roomId, msg.sentAt, msg.disappearsAt)) return null
    if (msg.disappearsAt !== undefined && (!opts.messageTimers || !validDisappearance(msg, opts.channel)
      || msg.sentAt !== event.created_at || chatEventDeadline(event) !== msg.disappearsAt
      || msg.disappearsAt <= opts.now)) return null
    // Order only, so a bad one costs the message nothing.
    if (msg.sentAtMs !== undefined && !(Number.isSafeInteger(msg.sentAtMs) && Math.floor(msg.sentAtMs / 1000) === msg.sentAt)) {
      delete msg.sentAtMs
    }

    // The lane is the reader's finding, never the sender's claim.
    delete (msg as { lane?: unknown }).lane

    // This is a boundary: `device`/`participant` are free-text JSON fields
    // with nothing forcing lower case. Canonicalise them here, once, same as
    // `decodeRosterEvent` - see `hex.ts`'s `normaliseHex`.
    msg.device = normaliseHex(msg.device)
    msg.participant = normaliseHex(msg.participant)

    // Attacker-controlled text off a relay, exactly as in the roster.
    const name = sanitiseDisplayName(msg.name)
    if (name === undefined) delete msg.name
    else msg.name = name

    // One statement per message. A reaction, an edit, a retraction and an
    // invitation each say one thing about one other message, and a
    // payload that carries two of them, or one of them beside conversation
    // it has no business carrying, is not a shape any client sends. It is
    // refused whole rather than read charitably, and the check is on the
    // keys as they arrived, so a malformed extra says nothing in its
    // favour.
    const raw = msg as unknown as Record<string, unknown>
    const has = (field: string): boolean => raw[field] !== undefined
    const statements = ['reaction', 'replaces', 'retracts', 'invite', 'assignment', 'roomLogo', 'board', 'poll'].filter(has)
    if (statements.length > 1) return null
    if ((has('reaction') || has('retracts') || has('invite') || has('assignment') || has('roomLogo') || has('board') || has('poll')) &&
        (has('kind') || has('attachments') || has('artwork') || has('reply') || has('thread') || has('mentions'))) return null
    if (has('replaces') && (has('kind') || has('reply') || has('thread'))) return null
    if (has('roomLogo')) {
      const roomLogo = roomLogoPayload(msg.text, msg.roomLogo, opts.channel)
      if (roomLogo === undefined) return null
      msg.roomLogo = roomLogo
    }
    if (msg.assignment) {
      const payload = assignmentPayload(msg.assignment, opts.roomId)
      if (opts.channel !== ASSIGNMENT_CHANNEL || !payload || msg.assignment.pubkey !== msg.participant ||
          (payload.device !== undefined && payload.device !== msg.device)) return null
    }
    // A board part outside the board channel, or out of shape, is not one
    // to make the best of: shown as conversation it would be noise.
    if (has('board') && (opts.channel !== ROOM_BOARD_CHANNEL || !validBoardPart(msg.board))) return null
    if (has('poll')) {
      const poll = normaliseChatPoll(msg.poll)
      if (!poll || opts.channel !== undefined || msg.text !== chatPollFallback(poll)) return null
      msg.poll = poll
    }

    if (msg.reaction !== undefined) {
      const reaction = normaliseReaction(msg.reaction)
      if (!reaction) return null
      msg.reaction = reaction
    }

    // An edit or a retraction that does not say which message is not one
    // to make the best of: shown as a message it would duplicate what it
    // meant to replace.
    if (msg.replaces !== undefined && !validMessageId(msg.replaces)) return null
    if (msg.retracts !== undefined && !validMessageId(msg.retracts)) return null
    if (msg.invite !== undefined) {
      const invite = normaliseInvite(msg.invite)
      if (!invite) return null
      msg.invite = invite
    }

    // A reference that does not check out is dropped and the message
    // stays, which is exactly what an older client shows.
    for (const field of ['reply', 'thread'] as const) {
      if (msg[field] === undefined) continue
      const ref = normaliseMessageRef(msg[field])
      if (ref) msg[field] = ref
      else delete msg[field]
    }

    // Mentions off a relay: bad entries dropped, the field gone unless
    // something is left, more than the cap refused, exactly as attachments.
    if (msg.mentions !== undefined) {
      if (!Array.isArray(msg.mentions)) {
        delete msg.mentions
      } else {
        if (msg.mentions.length > MAX_MENTIONS) return null
        const kept = normaliseMentions(msg.mentions)
        if (kept.length) msg.mentions = kept
        else delete msg.mentions
      }
    }

    // Only the one honest shape reads as a transcript; anything else is an
    // ordinary message, which is what it would be to a client that never
    // heard of transcripts. The speaker is a pubkey off the wire like any
    // other, canonicalised here so a renderer can match it to a roster
    // entry without its own case rule.
    // Only an honest shape reads as anything but an ordinary message, which
    // is what it would be to a client that never heard of either marker. A
    // speaker belongs to a transcript alone: on a directive the sender is
    // the speaker, so one arriving there is dropped rather than believed.
    if (msg.kind !== 'transcript' && msg.kind !== 'directive') {
      delete msg.kind
      delete msg.speaker
    } else if (
      msg.kind === 'transcript' &&
      typeof msg.speaker === 'string' &&
      /^[0-9a-fA-F]{64}$/.test(msg.speaker)
    ) {
      msg.speaker = normaliseHex(msg.speaker)
    } else {
      delete msg.speaker
    }

    // Attachments off a relay: each entry is checked on its own and a bad
    // one is dropped, because one malformed entry should not silence the
    // text beside it. The field goes altogether unless something valid is
    // left. More than the cap is refused outright: no conformant client
    // sends that, so it is not a message to make the best of.
    if (msg.attachments !== undefined) {
      if (!Array.isArray(msg.attachments)) {
        delete msg.attachments
      } else {
        if (msg.attachments.length > MAX_CHAT_ATTACHMENTS) return null
        const kept = msg.attachments.map(normaliseAttachment).filter((a): a is ChatAttachment => a !== null)
        if (kept.length) msg.attachments = kept
        else delete msg.attachments
      }
    }

    // Unknown catalogues remain readable, but malformed references never
    // become URLs or silence the accompanying text.
    if (msg.artwork !== undefined) {
      if (!Array.isArray(msg.artwork)) delete msg.artwork
      else {
        if (msg.artwork.length > MAX_CHAT_ARTWORK) return null
        const kept = msg.artwork.map(normaliseArtwork).filter((a): a is ChatArtwork => a !== null)
        if (kept.length) msg.artwork = kept
        else delete msg.artwork
      }
    }

    // Whose agent the sender is: verified as at send time, like the
    // credential, or not carried at all. See `decodeRosterEvent`.
    const claimed = normaliseAgentOwnership(msg.ownerClaim)
    delete msg.ownerClaim
    if (msg.owner !== undefined) {
      const proof = normaliseAgentOwnership(msg.owner)
      const verdict = proof ? verifyAgentOwnership(proof, { agent: msg.participant, now: msg.sentAt }) : { ok: false as const }
      if (proof && verdict.ok) msg.owner = proof
      else {
        delete msg.owner
        if (proof && inspectAgentOwnershipSignature(proof, { agent: msg.participant, now: msg.sentAt }).ok) {
          msg.ownerClaim = proof
        }
      }
    }
    if (msg.owner === undefined && msg.ownerClaim === undefined && claimed
      && inspectAgentOwnershipSignature(claimed, { agent: msg.participant, now: msg.sentAt }).ok) msg.ownerClaim = claimed

    // The device that signed this message must be the device the message
    // claims to be from - the same attribution guard the roster uses. In
    // envelope 1 that is the event's own signer; in envelope 2 it is the
    // signature inside, over this event's outer key, room, channel and
    // time, and the outer key is nobody in particular.
    if (envelope2) {
      if (msg.sentAt !== event.created_at) return null
      const digest = chatEnvelope2Digest(opts.roomId, roomTag, event.pubkey, event.created_at, envelope2.body)
      if (!schnorr.verify(hexToBytes(envelope2.sig), digest, hexToBytes(msg.device))) return null
    } else if (!hexEquals(msg.device, event.pubkey)) return null
    if (msg.sentAt > opts.now + MAX_CLOCK_SKEW_SECONDS) return null

    // And the credential must bind that device to the participant the
    // message names. Without this, `participant` is a free-text field: any
    // member can sign a message with their own key, name the victim, and
    // have it render on the victim's own screen labelled "you".
    const verdict = verifyDeviceCredential(msg.credential, {
      roomId: opts.roomId,
      now: msg.sentAt,
    })
    if (!verdict.ok) return null
    if (!hexEquals(verdict.device, msg.device)) return null
    if (!hexEquals(verdict.participant, msg.participant)) return null

    if (opts.policy) {
      const access = evaluateAccess(opts.policy, msg.participant, msg.proof, msg.sentAt, opts.roomId)
      if (!access.admitted) return null
    }

    return msg
  } catch {
    return null
  }
}

export interface ChatLogOptions {
  protocol?: ProtocolExecution
  /** Local filtering at ingress and display; independent of room admission. */
  isBlocked?: (participant: string) => boolean
  transport: RelayTransport
  roomId: string
  roomKey: Uint8Array
  /** This device's credential. The participant is read off it rather than
   *  passed alongside, so the two can never disagree.
   *
   *  Omit it, and `deviceSk` with it, for a log that only reads: a device
   *  that holds the room key can always read the room's chat, and sometimes
   *  wants to - to count what is new in a room it is not in right now -
   *  without publishing anything. Such a log decodes by exactly the rules
   *  above and refuses `send`. */
  credential?: DeviceCredential
  deviceSk?: Uint8Array
  /** Asked by `send` when `credential` has expired, to renew it (through
   *  `setCredential`) before the message is prepared again. A session
   *  passes its own `ensureCredential`, so a message sent just after the
   *  computer wakes waits for the renewal instead of failing. `prepare`
   *  never waits: it throws `CredentialExpiredError` for its caller. */
  renewCredential?: () => Promise<unknown>
  /** What to call this sender on every message. Sanitised here, so a
   *  caller can pass a form field straight in. */
  name?: string
  policy?: RoomPolicy
  proof?: KindredProof
  /** Injectable clock, in unix seconds. Defaults to the real one. */
  now?: () => number
  /** Milliseconds, for `sentAtMs`. Defaults to the clock `now` reads only
   *  when `now` is not supplied, so a fixed `now` writes no `sentAtMs`. */
  nowMs?: () => number
  /** Which channel of the room this log is. Omit for the main chat. See
   *  `deriveChannel`. */
  channel?: string
  /** The epoch to open in. Omit for epoch 0. `rekey` moves a log on. */
  epoch?: EpochRoot
  /** Epochs the room has already left that this log should go on reading:
   *  the ones a session passed through before the log was opened. At most
   *  `MAX_PAST_EPOCHS`, the most recently left, are kept. */
  pastEpochs?: readonly PastEpoch[]
  /** Whether a participant has been removed from the room. A message under
   *  a left epoch from one is refused: the removed still hold that epoch's
   *  key, and what they publish under it after their removal must not be
   *  heard. See `ChatLog.rekey`. */
  isRemoved?: (participant: string) => boolean
  /** Whether an outer event pubkey belongs to a known device in this room. */
  isKnownDevice?: (pubkey: string) => boolean
  /** This sender's ownership proof, when it is an agent whose principal
   *  has attested to it. Carried on every message. */
  owner?: AgentOwnership
  /** Historical signed claim; never current-owner authority. */
  ownerClaim?: AgentOwnership
  /**
   * This device's own copy of the room's events. Given one, the log shows
   * what it holds before any relay answers, keeps every event it accepts,
   * and can page back past the retention window with `loadOlder`. What it
   * reads from the archive is decoded by exactly the rules a relay's events
   * are. See `archive.ts`.
   */
  archive?: EventArchive
  /** Only for conversations whose owner-signed timer state has been synchronised. */
  messageTimers?: RoomMessageTimers
  /** Called immediately when disappearing messages expire and are purged from this log. */
  onExpired?: (messages: ChatMessage[]) => void
  /** A conference room's end: every message, reaction, edit and retraction
   *  this log sends carries it as an expiration. See `withExpiration`. */
  expiresAt?: ExpirationDeadline
  /** A node room has no built-in file service. Only a separately
   * authorised room store can accept attachments there. */
  files?: 'off' | ((file: ChatAttachment) => boolean)
  /** Delivery receipts (kind 1465) on this log's streams. Given, the log's
   *  one subscription asks for receipts too, under a filter of their own so
   *  they never displace chat history, and hands each one that passes
   *  `decodeDeliveryReceipt`, the block list and the removed list to
   *  `onReceipt`. `since` is asked each time the subscription is opened. */
  receipts?: DeliveryReceiptHooks
  /** Told of every message this log accepts, from a relay or from this
   *  device's archive, with the stream it arrived on: what a delivery
   *  receipt writer acknowledges. Never told twice for one message. */
  onAccepted?: (message: ChatMessage, d: string, log: ChatLog) => void
}

/** What a `ChatLog` asks of whoever reads its delivery receipts. */
export interface SavedChatMessage {
  message: ChatMessage
  stream: string
  expiresAt?: number
}

export interface SavedChatCursor { stream: string; before?: ArchiveCursor }
/** An explicitly selected room history source. It receives only a stream
 * and an inclusive wire cursor; search text stays on the reader's device. */
export type SavedNodeReader = (stream: string, until: number | undefined, limit: number) => Promise<{ events: Event[]; complete: boolean }>
export interface SavedChatPage { items: SavedChatMessage[]; next?: SavedChatCursor; unreadable: number }

export interface DeliveryReceiptHooks {
  /** The oldest `created_at` worth asking relays for, unix seconds: the
   *  oldest of this person's messages not yet delivered to everyone known,
   *  less a minute, or now when there is none. */
  since: () => number
  onReceipt: (receipt: DeliveryReceipt, log: ChatLog) => void
}

/** The most receipts a subscription asks a relay for. */
export const MAX_DELIVERY_RECEIPTS_FETCHED = 1000

/** What `send` may say beyond the text. */
/** What `ChatLog.prepare` hands back: the message as it will read, the
 *  signed event that carries it, and the one publish that sends it. */
export interface PreparedSend {
  message: ChatMessage
  event: Event
  publish: (options?: HandoverPublishOptions) => Promise<void>
}

/** Why a prepared message was not published: its conversation closed or
 *  moved to a new key before it went. Never reaches a relay. */
export const CONVERSATION_MOVED = 'This conversation has closed or changed its key. Copy your message into the current conversation to send it.'

/**
 * Thrown by `ChatLog.prepare` when this device's credential has expired at
 * the moment the message would be stamped. A relay would accept the
 * ciphertext and every reader would refuse it, so nothing is signed. It is
 * not the end of the conversation: a primary device renews its credential
 * (`RoomSession.ensureCredential`) and prepares again. Its message is the
 * last-resort wording for a caller that does neither.
 */
export class CredentialExpiredError extends Error {
  constructor() {
    super("This device's access to the room ran out before it could be renewed, so the message was not sent.")
    this.name = 'CredentialExpiredError'
  }
}

export interface SendOptions {
  poll?: ChatPoll
  /** A matching logo op on the control channel; never ordinary chat content. */
  roomLogo?: LogoImage | null
  reaction?: ChatReaction
  /** Mark the message a transcript of `speaker`'s words. See
   *  `ChatMessage.kind`. */
  transcriptOf?: string
  /**
   * Send this as a directive: something the sender said out loud, holding
   * the microphone, to address the agents. See `ChatMessage.kind`.
   *
   * Refused together with `transcriptOf`, because the two say different
   * things about whose words these are and a message cannot be both.
   */
  directive?: boolean
  /** Files shared through Wildbloom to carry with the text. See
   *  `ChatAttachment`. The text is the caption and is still required. */
  attachments?: ChatAttachment[]
  /** Bundled stickers and GIFs, inside the encrypted chat payload only. */
  artwork?: ChatArtwork[]
  /** Answer this message. The thread root is worked out here: the target's
   *  own root when it is in a thread, the target itself otherwise. */
  replyTo?: Pick<ChatMessage, 'id' | 'participant' | 'thread' | 'reply'>
  /** Replace this message of ours with the text and attachments given. */
  replaces?: string
  /** Retract this message of ours. The text is the readable fallback. */
  retracts?: string
  /** Who the text addresses. See `ChatMessage.mentions`. */
  mentions?: string[]
  /** Carry a sealed DM invitation. See `dm.ts`. */
  invite?: ChatInvite
}

/**
 * The chat history for one room, kept in step with events arriving over the
 * transport and appended to by `send()`.
 */
export class ChatLog {
  #opts: ChatLogOptions
  readonly #now: () => number
  readonly #nowMs: (() => number) | undefined
  #displayName?: string
  /** The credential every message goes out under. Starts as the one handed
   *  in and is replaced when the session renews - see `setCredential`.
   *  Undefined on a log that only reads. */
  #credential: DeviceCredential | undefined
  #messages: ChatMessage[] = []
  readonly #deadlines = new WeakMap<ChatMessage, number>()
  #nextDeadline = Infinity
  #expiryTimer?: ReturnType<typeof setTimeout>
  readonly #messageStreams = new WeakMap<ChatMessage, string>()
  readonly #seen = new Set<string>()
  /** Events already decoded, by event id. Decoding is the expensive part of
   *  a message, a signature, a credential and a decryption, and every relay
   *  a room uses replays the same events: an old room's history cost about
   *  3 ms an event, several seconds of a frozen page on opening it. */
  readonly #decoded = new Set<string>()
  readonly #rejected = new Set<string>()
  readonly #ingestGuard = new ChatIngestGuard()
  readonly #senderTimes = new Map<string, number[]>()
  /** Receipts already decoded, by event id: every relay replays them on
   *  every reconnect, and each costs a decryption and three signatures. */
  readonly #receiptsSeen = new Set<string>()
  readonly #listeners = new Set<(messages: ChatMessage[]) => void>()
  readonly #relayStatus = new Map<string, SubscriptionRelayUpdate>()
  readonly #relayStatusListeners = new Set<(update: SubscriptionRelayUpdate) => void>()
  readonly #streamResetListeners = new Set<() => void>()
  #monitored?: MonitoredSubscription
  #closed = false
  #unsub: () => void
  /** The epoch this log reads and writes. Undefined is epoch 0. */
  #epoch?: EpochRoot
  /** `#epoch`'s stream, worked out once per epoch rather than per event. */
  #stream = ''
  /** The epochs this log has left and still reads, by stream. */
  readonly #past = new Map<string, { root?: EpochRoot; leftAt: number }>()
  /** How many messages the log holds: `MAX_CHAT_MESSAGES`, plus a page for
   *  every step back through the archive a reader asked for. */
  #window = MAX_CHAT_MESSAGES
  /** The oldest send time a reader has paged back to, which moves the
   *  retention cut for this log. Undefined until it pages. */
  #pagedTo?: number
  /** Where the next step back through the archive starts; undefined until
   *  the archive has answered. */
  #cursor?: ArchiveCursor
  #archiveDone = false
  #recentArchiveIncomplete = false
  #finishInitialRead?: () => void
  /** Settles after the initial local reads for the authorised streams, or when the log closes. */
  readonly initialArchiveRead = new Promise<void>(resolve => { this.#finishInitialRead = resolve })
  #paging?: Promise<number>
  /** Messages read from the archive, by event id, until a relay's copy says
   *  which lane they travelled. Bounded like `#decoded`. */
  readonly #laneless = new Map<string, ChatMessage>()

  constructor(opts: ChatLogOptions) {
    opts.protocol?.check('chat-construction')
    if (opts.messageTimers && !mayDisappear(opts.channel)) throw Error('The room timer applies only to conversation')
    this.#opts = opts
    if (opts.deviceSk) this.#ingestGuard.markKnownDevice(getPublicKey(opts.deviceSk))
    this.#credential = opts.credential
    this.#epoch = opts.epoch
    this.#nowMs = opts.nowMs ?? (opts.now ? undefined : Date.now)
    this.#now = opts.now ?? (() => Math.floor(this.#nowMs!() / 1000))
    const initialReads = [this.#enterEpoch()]
    for (const past of [...opts.pastEpochs ?? []].sort((a, b) => a.leftAt - b.leftAt)) this.#keepPast(past, initialReads)
    void Promise.allSettled(initialReads).then(() => this.#finishInitialRead?.())
    this.#unsub = this.#listen()
    registerNativeChatView(this, {
      check: id => {
        if (this.#closed || !this.#credential || this.#credential.id !== id) throw new Error('native conversation changed')
      },
      apply: credential => { this.#credential = credential },
    })
  }

  /** The `d` tag this log reads and writes under now: public on the wire,
   *  and what a caller asks a relay or the archive for. */
  get stream(): string {
    return this.#stream
  }

  /** Recheck a retained event without adding it to the visible page. An
   * archive may hold records that a newer decoder no longer accepts. */
  acceptsRetainedEvent(event: Event): boolean {
    if (this.#closed) return false
    try {
      if ((chatEventDeadline(event) ?? Infinity) <= this.#now()) return false
      const d = event.tags.find(tag => tag[0] === 'd')?.[1]?.toLowerCase()
      if (d === undefined || !this.streams().some(stream => stream.d === d)) return false
      const past = d === this.#stream ? undefined : this.#past.get(d)
      const root = past ? past.root : this.#epoch
      const message = decodeChatEvent(event, { roomId: this.#opts.roomId, roomKey: this.#opts.roomKey,
        now: this.#now(), policy: this.#opts.policy, channel: this.#opts.channel, messageTimers: this.#opts.messageTimers,
        ...(root ? { epoch: root } : {}) })
      return message !== null && message.board === undefined && message.disappearsAt === undefined
    } catch { return false }
  }

  /** Recheck the complete retained archive, including messages outside the
   * visible page. Quiet provenance stays attached to the original event.
   * Migration may leave undecodable records in the local archive; they are
   * reported explicitly and never returned as exportable entries. */
  async retainedHistory(options: { unverified?: 'keep-local' } = {}): Promise<import('./archive.js').RetainedArchiveSnapshot & { localOnlyEventIds?: string[] }> {
    if (this.#closed || !this.#opts.archive?.migrationSnapshot) throw Error('The retained history cannot be read completely')
    const epoch = this.#epoch
    const streams = this.streams().map(stream => ({ kind: KINDS.CHAT, d: stream.d }))
    const snapshot = await this.#opts.archive.migrationSnapshot(streams)
    if (this.#closed || this.#epoch !== epoch) throw Error('The room changed while reading retained history')
    const entries: typeof snapshot.entries = [], localOnlyEventIds: string[] = []
    for (const entry of snapshot.entries) {
      const { event } = entry
      const d = event.tags.find(tag => tag[0] === 'd')?.[1]?.toLowerCase()
      if (!streams.some(stream => stream.d === d)) throw Error('An event in the retained history does not belong to this conversation')
      if (!this.acceptsRetainedEvent(event)) {
        if (options.unverified !== 'keep-local') throw Error('An event in the retained history does not belong to this conversation')
        localOnlyEventIds.push(event.id)
      } else entries.push(entry)
    }
    return localOnlyEventIds.length ? { ...snapshot, entries, localOnlyEventIds } : snapshot
  }

  #streamOf(epoch: EpochRoot | undefined): string {
    const root = rootOf({ roomId: this.#opts.roomId, roomKey: this.#opts.roomKey, epoch })
    return deriveChannel(root.id, root.key, this.#opts.channel).id
  }

  #enterEpoch(): Promise<void> {
    const id = this.#stream = this.#streamOf(this.#epoch)
    this.#cursor = undefined
    this.#archiveDone = !this.#opts.archive
    this.#recentArchiveIncomplete = false
    return this.#opts.archive ? this.#readArchive(id, this.#epoch) : Promise.resolve()
  }

  /** One subscription for the current epoch and every left one it still
   *  reads: one `REQ` on each relay, as before epochs were kept, since
   *  relays cap the subscriptions a connection may hold. The current epoch
   *  and the `SEPARATE_PAST_FILTERS` most recently left get a filter each,
   *  so each has its own `limit` and the newest cannot use up the rest. Any
   *  older share the last filter and its `limit`: relays cap the filters a
   *  request may carry too, and what was said that long ago is the part a
   *  reader scrolls to last and this device's archive already holds. */
  #listen(): () => void {
    const since = this.#now() - CHAT_RETENTION_SECONDS
    // The newest the log can hold, not the whole retention window: the
    // rest would be decoded only to fall off the end.
    const filter = (d: string[]) => ({ kinds: [KINDS.CHAT], '#d': d, since, limit: MAX_CHAT_MESSAGES })
    const past = [...this.#past].sort((a, b) => b[1].leftAt - a[1].leftAt).map(([d]) => d)
    const older = past.slice(SEPARATE_PAST_FILTERS)
    const receipts = this.#opts.receipts ? [{ kinds: [KINDS.DELIVERY_RECEIPT], '#d': [this.#stream, ...past], since: this.#receiptsSince(), limit: MAX_DELIVERY_RECEIPTS_FETCHED }] : []
    const filters = [filter([this.#stream]), ...past.slice(0, SEPARATE_PAST_FILTERS).map((d) => filter([d])), ...(older.length ? [filter(older)] : []), ...receipts]
    const onEvent = (event: Event, via?: string) => {
      // Receipts are not chat: none of chat's retention, rate or archive
      // rules apply to them, so they never reach `#ingest`.
      if (event.kind === KINDS.DELIVERY_RECEIPT) this.#ingestReceipt(event)
      else this.#ingest(event, via)
    }
    this.#relayStatus.clear()
    if (this.#opts.transport.subscribeMonitored) {
      const sub = this.#opts.transport.subscribeMonitored(filters, onEvent, {
        onRelay: update => {
          if (this.#closed) return
          this.#recordRelayStatus(update)
        },
      })
      this.#monitored = sub
      return () => {
        if (this.#monitored === sub) this.#monitored = undefined
        sub.unsubscribe()
      }
    }
    this.#monitored = undefined
    const urls = this.readRelays()
    for (const url of urls) this.#recordRelayStatus({ url, phase: 'checking', eventsSeen: 0 })
    return this.#opts.transport.subscribe(filters, onEvent, () => {
      if (this.#closed) return
      for (const url of urls) this.#recordRelayStatus({ url, phase: 'complete', eventsSeen: 0 })
    })
  }

  #recordRelayStatus(update: SubscriptionRelayUpdate): void {
    const copy = { ...update }
    this.#relayStatus.set(copy.url, copy)
    for (const listener of this.#relayStatusListeners) {
      try { listener(copy) } catch { /* A status observer cannot break chat delivery. */ }
    }
  }

  /** Whether this log reads from relays (as opposed to an in-memory or nearby transport). */
  relayBacked(): boolean {
    return this.#opts.transport.describe !== undefined
  }

  /** Configured read relay URLs for this log's transport, if relay-backed. */
  readRelays(): string[] {
    return (this.#opts.transport.describe?.() ?? []).filter(r => r.read).map(r => r.url)
  }

  /** Subscribe to per-relay catch-up status updates; replays known statuses immediately. */
  onRelayStatus(cb: (update: SubscriptionRelayUpdate) => void): () => void {
    this.#relayStatusListeners.add(cb)
    for (const update of this.#relayStatus.values()) {
      try { cb({ ...update }) } catch { /* A status observer cannot break chat delivery. */ }
    }
    return () => this.#relayStatusListeners.delete(cb)
  }

  /** Called when the log rekeys onto a new epoch stream and restarts its subscription. */
  onStreamReset(cb: () => void): () => void {
    this.#streamResetListeners.add(cb)
    return () => this.#streamResetListeners.delete(cb)
  }

  /** Retry only the named unfinished read relays without disturbing healthy relays. */
  retryUnfinishedRelays(urls: readonly string[], options?: { force?: boolean }): void {
    if (this.#closed || urls.length === 0) return
    this.#monitored?.retry(urls, options)
  }

  #receiptsSince(): number {
    try {
      const since = this.#opts.receipts!.since()
      if (Number.isSafeInteger(since)) return Math.max(0, Math.min(since, this.#now()))
    } catch { /* Fall back to the newest: nothing old is asked for. */ }
    return this.#now()
  }

  /** Every stream this log reads, with its key: the current epoch's and
   *  each left epoch it still reads. What a receipt is decoded against,
   *  and what a device searches for its own receipts to delete them. */
  streams(): ChatStream[] {
    const out: ChatStream[] = []
    for (const epoch of [this.#epoch, ...[...this.#past.values()].map(p => p.root)]) {
      const root = rootOf({ roomId: this.#opts.roomId, roomKey: this.#opts.roomKey, epoch })
      const { id, key } = deriveChannel(root.id, root.key, this.#opts.channel)
      if (!out.some(s => s.d === id)) out.push({ d: id, key })
    }
    return out
  }

  #ingestReceipt(event: Event): void {
    try {
      this.#opts.protocol?.check('delivery-receipt-ingress')
      const hooks = this.#opts.receipts
      if (!hooks || this.#closed || this.#receiptsSeen.has(event.id)) return
      this.#receiptsSeen.add(event.id)
      if (this.#receiptsSeen.size > MAX_DELIVERY_RECEIPTS_FETCHED * 4) {
        const first = this.#receiptsSeen.values().next().value
        if (first !== undefined) this.#receiptsSeen.delete(first)
      }
      const receipt = decodeDeliveryReceipt(event, { roomId: this.#opts.roomId, streams: this.streams(), now: this.#now(), policy: this.#opts.policy })
      if (!receipt || this.#blocked(receipt.participant) || this.#removed(receipt.participant)) return
      hooks.onReceipt(receipt, this)
    } catch {
      // A receipt is never worth the room.
    }
  }

  /**
   * Publish one delivery receipt for messages that arrived on stream `d`.
   * Resolves once a relay has taken it. Refused in a quiet room, where a
   * bare receipt would say in the open that a device just received
   * something, and on a log that only reads. When this device's credential
   * has lapsed (a computer that slept), it is renewed once first, as `send`
   * does.
   */
  async publishDeliveryReceipt(opts: { d: string; messageIds: readonly string[]; createdAt?: number; index?: number; agent?: boolean }): Promise<Event> {
    if (isQuietPolicy(this.#opts.policy)) throw new Error('quiet rooms send no delivery receipts')
    if (this.#closed) throw new Error(CONVERSATION_MOVED)
    const stream = this.streams().find(s => s.d === opts.d.toLowerCase())
    if (!stream) throw new Error('not a stream this conversation reads')
    const encode = () => {
      const deviceSk = this.#opts.deviceSk
      if (!this.#credential || !deviceSk) throw new Error('this log only reads; it was opened without a credential')
      return encodeDeliveryReceipt({
        roomId: this.#opts.roomId, stream, deviceSk, credential: this.#credential,
        ...(this.#opts.proof ? { proof: this.#opts.proof } : {}),
        ...(opts.agent ? { agent: true } : {}),
        messageIds: opts.messageIds, createdAt: opts.createdAt ?? this.#now(), index: opts.index ?? 0,
        ...(this.#opts.expiresAt !== undefined ? { expiresAt: this.#opts.expiresAt } : {}),
      })
    }
    const lapsed = () => !!this.#credential && !verifyDeviceCredential(this.#credential, { roomId: this.#opts.roomId, now: opts.createdAt ?? this.#now() }).ok
    if (lapsed() && this.#opts.renewCredential) {
      await this.#opts.renewCredential()
      if (this.#closed) throw new Error(CONVERSATION_MOVED)
    }
    const event = encode()
    await this.#opts.transport.publish(event)
    return event
  }

  /**
   * The lane a message sent now would take: the weakest of the relays this
   * log writes to. Undefined when the transport cannot say. Shown beside
   * the box people type into, so the answer is there before they send.
   */
  sendLane(): Lane | undefined {
    const relays = this.#opts.transport.describe?.()
    if (!relays) return undefined
    return laneOfRelays(relays.filter(r => r.write).map(r => r.url), circleOf(relays))
  }

  /** The lane a message read from this transport took, from the relay that
   *  delivered it, else from every relay the transport reads. */
  #laneOf(via: string | undefined): Lane | undefined {
    const relays = this.#opts.transport.describe?.()
    if (via) return laneOfRelayUrl(via, relays ? circleOf(relays) : undefined)
    if (!relays) return undefined
    return laneOfRelays(relays.filter(r => r.read).map(r => r.url), circleOf(relays))
  }

  /**
   * Move this log to a new epoch: read and write under the new id and key
   * from now on, and keep what was already read.
   *
   * The epoch being left is still read, for a while: relays deliver late,
   * and a device catching up applies several rekeys in a row, each of which
   * would otherwise drop the epoch before any relay had answered for it.
   * What arrives under it is decoded by the same rules as before, with one
   * more: nothing from a participant `isRemoved` names is heard. The removed
   * keep the old key, and what they publish under it after their removal is
   * exactly what a rekey exists to shut out. A removed person who comes back
   * under a fresh identity is no further in than the room's admission policy
   * already lets them, since the authority hands such a newcomer the current
   * epoch on the same terms. `MAX_PAST_EPOCHS` left epochs are read, none
   * left longer ago than `CHAT_RETENTION_SECONDS`. `crossed` names epochs
   * the room went through between the one left and `next`, oldest first,
   * when a catch-up handed them over: they are read the same way, each
   * from when the room left it where the catch-up said, else from
   * `leftAt`. See `epoch.ts`.
   */
  rekey(next: EpochRoot, opts: { leftAt?: number; crossed?: readonly { root: EpochRoot; leftAt?: number }[] } = {}): void {
    const left = this.#epoch
    const leftStream = this.#stream
    this.#unsub()
    this.#epoch = next
    this.#enterEpoch()
    const leftAt = opts.leftAt ?? this.#now()
    if (!this.#keepPast({ root: left, leftAt })) {
      this.#opts.archive?.release?.({ kind: KINDS.CHAT, d: leftStream })
    }
    for (const crossed of opts.crossed ?? []) this.#keepPast({ root: crossed.root, leftAt: crossed.leftAt ?? leftAt })
    for (const listener of this.#streamResetListeners) {
      try { listener() } catch { /* A status observer cannot break rekeying. */ }
    }
    this.#unsub = this.#listen()
  }

  /** Go on reading a left epoch, from the next `#listen`. Returns whether
   *  it is read. Known before the subscription that reads it is opened: a
   *  relay may replay into the handler before `subscribe` returns, and an
   *  event decoded under the wrong epoch is remembered as read and never
   *  tried again. */
  #keepPast(past: PastEpoch, initialReads?: Promise<void>[]): boolean {
    const d = this.#streamOf(past.root)
    if (d === this.#stream || this.#past.has(d)) return this.#past.has(d)
    const since = this.#now() - CHAT_RETENTION_SECONDS
    if (past.leftAt < since) return false
    this.#past.set(d, { ...(past.root ? { root: past.root } : {}), leftAt: past.leftAt })
    // Oldest left first out, and whatever has aged past the window.
    for (const [stream, kept] of [...this.#past].sort((a, b) => a[1].leftAt - b[1].leftAt)) {
      if (this.#past.size <= MAX_PAST_EPOCHS && kept.leftAt >= since) break
      this.#dropPast(stream)
    }
    if (!this.#past.has(d)) return false
    if (this.#opts.archive) {
      const read = this.#readPastArchive(d)
      initialReads?.push(read)
    }
    return true
  }

  #dropPast(d: string): void {
    if (!this.#past.delete(d)) return
    this.#opts.archive?.release?.({ kind: KINDS.CHAT, d })
  }

  /** What this device kept from a left epoch: the history a reload would
   *  otherwise hide behind the rekeys it replays on opening. */
  async #readPastArchive(d: string): Promise<void> {
    let events: Event[] = []
    try {
      events = await this.#opts.archive!.read({ kind: KINDS.CHAT, d, since: this.#now() - CHAT_RETENTION_SECONDS, limit: MAX_CHAT_MESSAGES })
    } catch {
      return
    }
    await this.#ingestAll(events, () => this.#past.has(d))
  }

  /** What this device holds, first: the same window a relay is asked for,
   *  so a room opens on its history before any relay has answered. */
  async #readArchive(d: string, epoch: EpochRoot | undefined): Promise<void> {
    const since = this.#now() - CHAT_RETENTION_SECONDS
    let incomplete = false
    let events: Event[] = []
    try {
      events = await this.#opts.archive!.read({ kind: KINDS.CHAT, d, since, limit: MAX_CHAT_MESSAGES, onIncomplete: () => { incomplete = true } })
    } catch {
      incomplete = true
      // An archive that cannot be read is a device without one; relays still answer.
    }
    if (this.#closed || this.#epoch !== epoch) return
    this.#recentArchiveIncomplete = incomplete
    // A partially painted first page may still fit the log. Let it settle
    // before a layout/scroll notification can request an older page.
    await this.#ingestAll(events, () => this.#epoch === epoch)
    if (this.#closed || this.#epoch !== epoch) return
    const oldest = events[events.length - 1]
    this.#cursor = oldest ? { at: oldest.created_at, id: oldest.id } : { at: since, id: '' }
    this.#notify()
  }

  /** The recent local read was partial, e.g. while a v1 device index is
   * still building; live relay results have independent coverage. */
  get recentArchiveIncomplete(): boolean { return this.#recentArchiveIncomplete }

  /** A search page is verified like inbound chat but never enters the live
   * window, advances read state, sends receipts, or publishes quiet events. */
  async readSavedPage(cursor?: SavedChatCursor, limit = 64, node?: SavedNodeReader): Promise<SavedChatPage> {
    const archive = this.#opts.archive, epoch = this.#epoch
    if ((!archive && !node) || this.#closed) throw Error('Saved history is unavailable for this conversation.')
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 128) throw Error('Use a saved history page size from 1 to 128.')
    const streams = [this.#stream, ...[...this.#past].sort((a, b) => b[1].leftAt - a[1].leftAt).map(([d]) => d)]
    const index = cursor ? streams.indexOf(cursor.stream) : 0
    if (index < 0) throw Error('This device no longer has access to that part of the conversation.')
    const stream = streams[index]!
    let events: Event[]
    let unreadable = 0
    if (node) {
      if (isQuietPolicy(this.#opts.policy)) throw Error('Quiet room history is only available on this device.')
      const before = cursor?.before
      // NIP-01's until includes its entire boundary second. Overlap by a
      // page and filter the previous boundary. A saturated second cannot be
      // crossed safely with a portable wire cursor.
      const requested = before ? limit * 2 + 1 : limit + 1
      const reply = await node(stream, before?.at, requested)
      if (!reply.complete || reply.events.length > requested) throw Error('The room node did not finish this history page.')
      if (reply.events.some(e => e.kind !== KINDS.CHAT || e.tags.find(t => t[0] === 'd')?.[1] !== stream ||
          !Number.isSafeInteger(e.created_at) || e.created_at < 0 || (before && e.created_at > before.at)))
        throw Error('The room node returned an invalid history page.')
      events = [...new Map(reply.events.map(e => [e.id, e])).values()].sort(compareArchived)
        .filter(e => !before || olderThan(e, before)).slice(0, limit)
      if (before && reply.events.length === requested && events.length < limit)
        throw Error('The room node has more messages at the same second than it can page reliably.')
    } else events = await archive!.read({ kind: KINDS.CHAT, d: stream, before: cursor?.before, limit, checked: true, onIncomplete: () => { unreadable++ } })
    const items: SavedChatMessage[] = []
    for (let i = 0; i < events.length; i++) {
      if (i && i % ARCHIVE_DECODE_CHUNK === 0) await new Promise(resolve => setTimeout(resolve, 0))
      if (this.#closed || epoch !== this.#epoch) throw Error(CONVERSATION_MOVED)
      const event = events[i]!
      const item = this.#decodeRetained(event)
      if (item && item.stream === stream && this.canShowSaved(item)) items.push(item)
      else unreadable++
    }
    if (this.#closed || epoch !== this.#epoch) throw Error(CONVERSATION_MOVED)
    const last = events.at(-1)
    const next = events.length >= limit && last ? { stream, before: { at: last.created_at, id: last.id } }
      : streams[index + 1] ? { stream: streams[index + 1]! } : undefined
    return { items, next, unreadable }
  }

  canShowSaved(item: SavedChatMessage): boolean {
    const past = this.#past.get(item.stream)
    let end: number | undefined
    try { end = typeof this.#opts.expiresAt === 'function' ? this.#opts.expiresAt() : this.#opts.expiresAt }
    catch { return false }
    return !this.#closed && (end === undefined || end > this.#now())
      && (item.expiresAt === undefined || item.expiresAt > this.#now())
      && (item.stream === this.stream || !!past && past.leftAt >= this.#now() - CHAT_RETENTION_SECONDS && !this.#removed(item.message.participant))
      && !this.#blocked(item.message.participant) && (!item.message.speaker || !this.#blocked(item.message.speaker))
  }

  #decodeEventForLog(event: Event): { outcome: 'invalid' } | { outcome: 'filtered' } | { outcome: 'accepted'; item: SavedChatMessage } {
    const expiresAt = chatEventDeadline(event)
    if (expiresAt !== undefined && expiresAt <= this.#now()) return { outcome: 'invalid' }
    const d = event.tags.find((t) => t[0] === 'd')?.[1]?.toLowerCase()
    const past = d === undefined || d === this.#stream ? undefined : this.#past.get(d)
    if (!d || (d !== this.#stream && !past)) return { outcome: 'invalid' }
    const epoch = past ? past.root : this.#epoch
    const msg = decodeChatEvent(event, {
      roomId: this.#opts.roomId,
      roomKey: this.#opts.roomKey,
      messageTimers: this.#opts.messageTimers,
      now: this.#now(),
      policy: this.#opts.policy,
      channel: this.#opts.channel,
      ...(epoch ? { epoch } : {}),
    })
    if (!msg) return { outcome: 'invalid' }
    // A part of a change to the room's board is not conversation. It reaches
    // a chat log only in a channel named like the board's stream, which a
    // room could open before src/channel-names.ts refused it; the board
    // reads that stream itself (src/room-board-log.ts).
    if (msg.board !== undefined) return { outcome: 'filtered' }
    const files = this.#opts.files
    if (files === 'off') delete msg.attachments
    else if (files && msg.attachments) msg.attachments = msg.attachments.filter(files)
    if (this.#blocked(msg.participant) || (msg.speaker && this.#blocked(msg.speaker)) || (past && this.#removed(msg.participant))) {
      return { outcome: 'filtered' }
    }
    return { outcome: 'accepted', item: { message: msg, stream: d, ...(expiresAt === undefined ? {} : { expiresAt }) } }
  }

  #decodeRetained(event: Event): SavedChatMessage | undefined {
    const decoded = this.#decodeEventForLog(event)
    return decoded.outcome === 'accepted' ? decoded.item : undefined
  }

  /** Whether the archive may hold messages older than the log shows. */
  get hasOlder(): boolean {
    return !this.#archiveDone && this.#cursor !== undefined
  }

  /**
   * Step back through this device's archive: read the next page of older
   * events and show them, past the retention window if need be. Resolves
   * to how many events the archive handed over; zero means there are no
   * more. The render window grows by what a reader asks for, never on its
   * own.
   */
  loadOlder(count = CHAT_ARCHIVE_PAGE): Promise<number> {
    if (this.#paging) return this.#paging
    const archive = this.#opts.archive
    const cursor = this.#cursor
    if (!archive || !cursor || this.#archiveDone || this.#closed) return Promise.resolve(0)
    const epoch = this.#epoch
    const d = this.stream
    const run = async (): Promise<number> => {
      let events: Event[]
      try {
        events = (await archive.read({ kind: KINDS.CHAT, d, before: cursor, limit: count })).filter(e => olderThan(e, cursor))
      } catch {
        return 0
      }
      if (this.#closed || this.#epoch !== epoch) return 0
      const oldest = events[events.length - 1]
      if (!oldest) {
        this.#archiveDone = true
        return 0
      }
      this.#cursor = { at: oldest.created_at, id: oldest.id }
      this.#window += events.length
      this.#pagedTo = Math.min(this.#pagedTo ?? Infinity, oldest.created_at)
      await this.#ingestAll(events, () => this.#epoch === epoch)
      return events.length
    }
    this.#paging = run().finally(() => { this.#paging = undefined })
    return this.#paging
  }

  /** Archived events in, a chunk at a time with the page given a turn in
   *  between, newest first, and one notification per chunk that showed
   *  something. Stops if the log closes, or `live` says the stream being
   *  read is no longer read. Returns whether anything showed. */
  async #ingestAll(events: readonly Event[], live: () => boolean): Promise<boolean> {
    let any = false
    for (let i = 0; i < events.length; i += ARCHIVE_DECODE_CHUNK) {
      if (i > 0) await new Promise(resolve => setTimeout(resolve, 0))
      const decode = () => {
        if (this.#closed || !live()) return false
        this.#opts.protocol?.check('chat-archive-ingress')
        let changed = false
        for (const event of events.slice(i, i + ARCHIVE_DECODE_CHUNK)) changed = this.#ingest(event, undefined, true) || changed
        if (changed) this.#notify()
        return changed
      }
      const changed = this.#opts.protocol ? await this.#opts.protocol.run('chat-archive-ingress', decode) : decode()
      if (this.#closed || !live()) return any
      any ||= changed
    }
    return any
  }

  /** Let the archive drop this conversation from memory. */
  #release(): void {
    this.#opts.archive?.release?.({ kind: KINDS.CHAT, d: this.stream })
  }

  /** The oldest send time this log shows: the retention window, or further
   *  back when a reader paged there. */
  #floor(): number {
    return Math.min(this.#now() - CHAT_RETENTION_SECONDS, this.#pagedTo ?? Infinity)
  }

  /** The channel this log is, or undefined for the main chat. */
  get channel(): string | undefined {
    return this.#opts.channel
  }

  /** Whether this log has been closed. */
  get closed(): boolean {
    return this.#closed
  }

  /** Whether this log can send, or was opened to read only. */
  get readOnly(): boolean {
    return this.#credential === undefined || this.#opts.deviceSk === undefined
  }

  send(text: string, sendOpts: SendOptions = {}): Promise<void> {
    return protocolTask(this.#opts.protocol, 'chat-send', execution => this.#sendOwned(text, sendOpts, execution))
  }
  async #sendOwned(text: string, sendOpts: SendOptions, execution: ProtocolExecution | undefined): Promise<void> {
    if (this.#opts.protocol) sendOpts = captureProtocolData(sendOpts)
    const prepare = () => this.#prepareOwned(text, sendOpts, execution)
    let prepared: PreparedSend
    try {
      prepared = execution ? await execution.run('chat-preparation', prepare) : prepare()
    } catch (error) {
      if (!(error instanceof CredentialExpiredError) || !this.#opts.renewCredential) throw error
      await this.#opts.renewCredential()
      prepared = execution ? await execution.run('chat-preparation', prepare) : prepare()
    }
    await prepared.publish()
  }

  /** Prepare one signed event. Explicit retries publish exactly the same
   * event, including after an acknowledgement was lost. A room or channel
   * that has closed or changed its key must not publish the old event. */
  prepareSend(text: string, sendOpts: SendOptions = {}): () => Promise<void> {
    return this.prepare(text, sendOpts).publish
  }

  /** `prepareSend`, with the message and the signed event it will publish,
   *  for a caller that keeps an unsent message (to show it, or to send it
   *  again after a reload). */
  prepare(text: string, sendOpts: SendOptions = {}): PreparedSend {
    // A caller-held retry acquires fresh ownership when it is invoked; its
    // preparation scope is not retained as an indefinitely active job.
    return this.#prepareOwned(text, sendOpts, this.#opts.protocol)
  }
  #prepareOwned(text: string, sendOpts: SendOptions, execution: ProtocolExecution | undefined): PreparedSend {
    this.#opts.protocol?.check('chat-preparation')
    if (this.#opts.protocol && typeof text !== 'string') throw new Error('chat text must be a string')
    if (this.#opts.protocol) { sendOpts = captureProtocolData(sendOpts); this.#opts.protocol.check('chat-preparation') }
    const files = this.#opts.files
    if (files && sendOpts.attachments?.length && (files === 'off' || !sendOpts.attachments.every(files))) {
      throw new Error('Files are not available in this node room')
    }
    if (this.#closed) throw new Error('this conversation has closed')
    const credential = this.#credential
    const deviceSk = this.#opts.deviceSk
    if (!credential || !deviceSk) throw new Error('this log only reads; it was opened without a credential')
    // A relay can accept ciphertext that every reader will reject. Refuse
    // before handing a prepared send to the outbox, so the draft stays put
    // when a sleeping device or an unavailable signer missed renewal. The
    // caller renews and prepares again; see `CredentialExpiredError`.
    const sentAt = this.#sentAt()
    const access = verifyDeviceCredential(credential, { roomId: this.#opts.roomId, now: sentAt.sentAt })
    if (!access.ok) throw new CredentialExpiredError()
    const poll = normaliseChatPoll(sendOpts.poll)
    if (sendOpts.poll !== undefined && !poll) throw new Error('Invalid room poll message')
    if (poll) text = chatPollFallback(poll)
    if (text.length === 0) throw new Error('chat message is empty')
    if (!fitsInlineChat(text, this.#opts.channel) || (text.length > MAX_CHAT_TEXT_LENGTH && isQuietPolicy(this.#opts.policy))) {
      throw new Error('This message exceeds the text limit for this conversation.')
    }
    const reaction = sendOpts.reaction === undefined ? undefined : normaliseReaction(sendOpts.reaction)
    if (sendOpts.reaction !== undefined && (!reaction || sendOpts.transcriptOf !== undefined || sendOpts.directive || sendOpts.attachments !== undefined || sendOpts.artwork !== undefined)) {
      throw new Error('invalid reaction')
    }
    // One statement per message, checked here as a caller's mistake so it
    // is never silently sent as something else. See `decodeChatEvent`.
    const statements = [sendOpts.reaction, sendOpts.replaces, sendOpts.retracts, sendOpts.invite, sendOpts.roomLogo, poll].filter((x) => x !== undefined)
    if (statements.length > 1) throw new Error('a message says one thing about another message, not two')
    const isConversation = statements.length === 0
    if (!isConversation && sendOpts.replyTo !== undefined) throw new Error('only a message can answer another')
    if ((sendOpts.reaction !== undefined || sendOpts.retracts !== undefined || sendOpts.invite !== undefined || sendOpts.roomLogo !== undefined) &&
        (sendOpts.mentions !== undefined || sendOpts.attachments !== undefined || sendOpts.artwork !== undefined || sendOpts.transcriptOf !== undefined || sendOpts.directive)) {
      throw new Error('a reaction, a retraction or an invitation carries nothing else')
    }
    if (sendOpts.replaces !== undefined && (sendOpts.transcriptOf !== undefined || sendOpts.directive)) {
      throw new Error('an edit keeps the kind of the message it replaces')
    }
    if (sendOpts.replaces !== undefined && !validMessageId(sendOpts.replaces)) throw new Error('an edit must name the message it replaces')
    if (sendOpts.retracts !== undefined && !validMessageId(sendOpts.retracts)) throw new Error('a retraction must name the message it retracts')
    const invite = sendOpts.invite === undefined ? undefined : normaliseInvite(sendOpts.invite)
    if (sendOpts.invite !== undefined && !invite) throw new Error('invalid invitation')
    const mentions = honestMentions(sendOpts.mentions)
    let reply: MessageRef | undefined
    let thread: MessageRef | undefined
    if (sendOpts.replyTo !== undefined) {
      const target = sendOpts.replyTo
      reply = normaliseMessageRef({ messageId: target.id, participant: target.participant }) ?? undefined
      if (!reply) throw new Error('a reply must name the message it answers')
      thread = target.thread ?? target.reply ?? reply
    }
    const name = this.#displayName ?? sanitiseDisplayName(this.#opts.name)
    // A caller's attachment that does not check out is a bug in the caller,
    // and one that would be silently dropped here would be a file the
    // sender believes went out and nobody received.
    let attachments: ChatAttachment[] | undefined
    if (sendOpts.attachments !== undefined) {
      if (sendOpts.attachments.length > MAX_CHAT_ATTACHMENTS) {
        throw new Error(`a message carries at most ${MAX_CHAT_ATTACHMENTS} attachments`)
      }
      attachments = sendOpts.attachments.map((a) => {
        const ok = normaliseAttachment(a)
        if (!ok) throw new Error('attachment is not a Wildbloom share')
        return ok
      })
      if (attachments.length === 0) attachments = undefined
    }
    const artwork = normaliseOutgoingArtwork(sendOpts.artwork)
    const roomLogo = sendOpts.roomLogo === undefined ? undefined : roomLogoPayload(text, sendOpts.roomLogo, this.#opts.channel)
    if (sendOpts.roomLogo !== undefined && roomLogo === undefined) throw new Error('Invalid room logo envelope')
    const msg: ChatMessage = {
      id: hex(randomBytes(16)),
      participant: credential.pubkey,
      device: getPublicKey(deviceSk),
      credential,
      ...(this.#opts.proof ? { proof: this.#opts.proof } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(sendOpts.transcriptOf !== undefined
        ? { kind: 'transcript' as const, speaker: normaliseHex(sendOpts.transcriptOf) }
        : sendOpts.directive
          ? { kind: 'directive' as const }
          : {}),
      text,
      ...(poll ? { poll } : {}),
      ...(reaction ? { reaction } : {}),
      ...sentAt,
      ...(attachments ? { attachments } : {}),
      ...(artwork ? { artwork } : {}),
      ...(roomLogo !== undefined ? { roomLogo } : {}),
      ...(this.#opts.owner ? { owner: this.#opts.owner } : {}),
      ...(this.#opts.ownerClaim ? { ownerClaim: this.#opts.ownerClaim } : {}),
      ...(reply ? { reply } : {}),
      ...(thread ? { thread } : {}),
      ...(sendOpts.replaces !== undefined ? { replaces: sendOpts.replaces } : {}),
      ...(sendOpts.retracts !== undefined ? { retracts: sendOpts.retracts } : {}),
      ...(mentions ? { mentions } : {}),
      ...(invite ? { invite } : {}),
    }
    const timers = this.#opts.messageTimers
    const timer = timers?.forSend(this.#opts.roomId, msg.sentAt)
    let deadlineForSend = timer?.seconds ? msg.sentAt + timer.seconds : Infinity
    // A later change, including Off, cannot lengthen a reference's life.
    // A missing target in a timer-enabled conversation has unknown retention.
    for (const ref of [reply, thread, reaction,
      ...(msg.replaces || msg.retracts ? [{ messageId: msg.replaces ?? msg.retracts, participant: msg.participant }] : [])]) {
      if (!ref) continue
      const target = this.#messages.find(m => m.id === ref.messageId && m.participant === ref.participant)
      if (!target && timers) throw Error('The original message is unavailable')
      if (target?.disappearsAt !== undefined) deadlineForSend = Math.min(deadlineForSend, target.disappearsAt)
    }
    const end = expiryForEvent(this.#opts.expiresAt, msg.sentAt)
    if (deadlineForSend !== Infinity) {
      msg.disappearsAt = Math.min(deadlineForSend, typeof end === 'function' ? end() : end ?? Infinity)
      if (msg.disappearsAt <= msg.sentAt) throw Error('The original message or room has expired')
    }
    const event = encodeChatEvent(msg, {
      roomId: this.#opts.roomId,
      roomKey: this.#opts.roomKey,
      deviceSk,
      channel: this.#opts.channel,
      ...(this.#epoch ? { epoch: this.#epoch } : {}),
      expiresAt: msg.disappearsAt ?? end,
    })
    const disappearing = msg.disappearsAt !== undefined
    const epoch = this.#epoch
    const deadline = chatEventDeadline(event)
    return { message: msg, event, publish: (options?: HandoverPublishOptions) => protocolTask(execution, 'chat-publication', async owned => {
      const start = () => {
      owned?.check('chat-publication')
      if (timers?.forSend(this.#opts.roomId, this.#now()) !== timer) throw Error('The room message timer changed. Prepare this message again.')
      if (deadline !== undefined && deadline <= this.#now()) throw new Error('This message has expired.')
      if (this.#closed || this.#epoch !== epoch) {
        throw new Error(CONVERSATION_MOVED)
      }
      if (owned && this.#credential?.id !== credential.id) throw new Error('conversation changed its credential since this message was prepared')
      const pending = options ? this.#opts.transport.publish(event, options) : this.#opts.transport.publish(event)
      owned?.retain(pending)
      void pending.catch(() => {})
      return { pending }
      }
      const started = owned ? await owned.run('chat-publication', start) : start()
      await started.pending
      // An acknowledgement need not be followed by a subscription echo.
      // Decode our accepted event through the same credential, policy and
      // rate checks as history, without inventing a relay/lane attribution.
      const acknowledge = () => {
      owned?.check('chat-acknowledgement')
      if (deadline !== undefined && deadline <= this.#now()) return
      if (this.#opts.protocol && (this.#closed || this.#epoch !== epoch)) throw new Error(CONVERSATION_MOVED)
      if (!disappearing && (!timers || timers.accepts(this.#opts.roomId, sentAt.sentAt, undefined))) {
        this.#opts.archive?.keep(event, this.#archiveMeta())
      }
      if (!this.#closed && this.#epoch === epoch && this.#ingest(event, undefined, true)) this.#notify()
      }
      if (owned) await owned.run('chat-acknowledgement', acknowledge); else acknowledge()
    }) }
  }

  /**
   * Present a fresh credential on every message from now on.
   *
   * A message carries its credential because chat is durable and a reader
   * checks it as at the message's send time, so a message sent after the
   * old credential lapsed under the old credential would be refused by
   * everybody. The session renews before that happens and hands the
   * replacement here. It must name the same device and participant: a
   * message signed by one device carrying another's credential is exactly
   * what `decodeChatEvent` exists to refuse.
   */
  setCredential(credential: DeviceCredential): void {
    if (!this.#credential) throw new Error('this log only reads; it was opened without a credential')
    if (credential.pubkey !== this.#credential.pubkey) throw new Error('renewed credential names a different participant')
    this.#credential = credential
  }

  /** Use this name for future messages. */
  setDisplayName(name: string): void {
    this.#displayName = sanitiseDisplayName(name)
  }

  #blocked(participant: string): boolean {
    try { return this.#opts.isBlocked?.(participant) === true } catch { return true }
  }

  #removed(participant: string): boolean {
    try { return this.#opts.isRemoved?.(participant) === true } catch { return true }
  }

  /** One wake-up per log, only when there is an expiry to enforce. */
  #scheduleExpiry(deadline: number): void {
    if (this.#closed || deadline >= this.#nextDeadline) return
    clearTimeout(this.#expiryTimer)
    this.#nextDeadline = deadline
    const remaining = deadline * 1000 - (this.#opts.now ? this.#now() * 1000 : this.#nowMs!())
    this.#expiryTimer = setTimeout(() => {
      if (this.#closed) return
      if (this.#expireMessages(this.#now())) this.#notify()
    }, Math.max(1, Math.min(remaining, 2_147_483_647)))
    if (typeof this.#expiryTimer === 'object') this.#expiryTimer.unref?.()
  }

  #expireMessages(now: number): boolean {
    clearTimeout(this.#expiryTimer)
    this.#nextDeadline = Infinity
    const expired: ChatMessage[] = []
    let next = Infinity
    this.#messages = this.#messages.filter(message => {
      const until = this.#deadlines.get(message) ?? Infinity
      if (until <= now) {
        this.#seen.delete(message.id)
        expired.push(message)
        return false
      }
      next = Math.min(next, until)
      return true
    })
    for (const [id, message] of this.#laneless) {
      const until = this.#deadlines.get(message) ?? Infinity
      if (until <= now) this.#laneless.delete(id)
      else next = Math.min(next, until)
    }
    this.#scheduleExpiry(next)
    if (expired.length > 0) {
      try { this.#opts.onExpired?.(expired) } catch { /* A consumer cannot block expiry cleanup. */ }
    }
    return expired.length > 0
  }

  /** Attach or update the room's verified disappearing-message timers on a live conversation log. */
  setMessageTimers(timers: RoomMessageTimers): void {
    if (!mayDisappear(this.#opts.channel)) throw Error('The room timer applies only to conversation')
    this.#opts = { ...this.#opts, messageTimers: timers }
  }

  /** Eagerly purge expired messages (e.g. on offline resume or page wake before display/search). */
  purgeExpired(now = this.#now()): boolean {
    if (this.#closed || this.#nextDeadline === Infinity || now < this.#nextDeadline) return false
    const changed = this.#expireMessages(now)
    if (changed) this.#notify()
    return changed
  }

  messages(): ChatMessage[] {
    // A suspended browser may deliver a read before the timer callback.
    if (this.#nextDeadline !== Infinity) {
      const now = this.#now()
      if (now >= this.#nextDeadline && this.#expireMessages(now)) {
        queueMicrotask(() => { if (!this.#closed) this.#notify() })
      }
    }
    return this.#messages.filter(message => !this.#blocked(message.participant)
      && (!message.speaker || !this.#blocked(message.speaker)))
  }

  /** Live control consumers must not apply messages received under a retired key. */
  currentMessages(): ChatMessage[] {
    return this.messages().filter(message => this.#messageStreams.get(message) === this.#stream && !this.#removed(message.participant))
  }

  refreshPolicy(): void {
    const snapshot = this.messages()
    for (const listener of this.#listeners) {
      try { listener(snapshot) } catch { /* A consumer cannot break filtering. */ }
    }
  }

  onChange(cb: (messages: ChatMessage[]) => void): () => void {
    this.#listeners.add(cb)
    return () => this.#listeners.delete(cb)
  }

  close(): void {
    this.#finishInitialRead?.()
    this.#closed = true
    clearTimeout(this.#expiryTimer)
    this.#unsub()
    this.#release()
    for (const d of [...this.#past.keys()]) this.#dropPast(d)
    this.#listeners.clear()
    this.#relayStatus.clear()
    this.#relayStatusListeners.clear()
    this.#streamResetListeners.clear()
    this.#monitored = undefined
  }

  #rememberDecoded(id: string): void {
    this.#decoded.add(id)
    if (this.#decoded.size > this.#window * 4) {
      const first = this.#decoded.values().next().value
      if (first !== undefined) this.#decoded.delete(first)
    }
  }

  #rememberRejected(id: string): void {
    this.#rejected.add(id)
    if (this.#rejected.size > MAX_REJECTED_CHAT_EVENTS) {
      const first = this.#rejected.values().next().value
      if (first !== undefined) this.#rejected.delete(first)
    }
  }

  /** Returns whether the log changed. `fromArchive` events are neither kept
   *  again nor announced one by one; the caller notifies once. */
  #ingest(event: Event, via?: string, fromArchive = false): boolean {
    this.#opts.protocol?.check('chat-ingress')
    if (this.#decoded.has(event.id)) {
      // A message first read from the archive, now arriving from a relay:
      // that relay is the lane it travelled.
      const shown = fromArchive ? undefined : this.#laneless.get(event.id)
      if (!shown) return false
      this.#laneless.delete(event.id)
      shown.lane = this.#laneOf(via)
      if (shown.lane === undefined) return false
      this.#notify()
      return true
    }
    if (this.#rejected.has(event.id)) return false
    if (event.kind !== KINDS.CHAT) return false
    // Older than everything a full log keeps: it would be decoded and
    // dropped straight away. `encodeChatEvent` writes `sentAt` as
    // `created_at`; a sender who puts an earlier one on the outside only
    // loses their own message.
    const oldest = this.#messages.length >= this.#window ? this.#messages[0] : undefined
    if (oldest && event.created_at < oldest.sentAt) return false
    const now = this.#now()
    const expiresAt = chatEventDeadline(event)
    if (expiresAt !== undefined && expiresAt <= now) return false
    const dTag = event.tags.find((t) => t[0] === 'd')?.[1]?.toLowerCase()
    if (!dTag || (dTag !== this.#stream && !this.#past.has(dTag))) return false
    if (!fromArchive) {
      let known = false
      try { known = this.#opts.isKnownDevice?.(event.pubkey.toLowerCase()) === true } catch { known = false }
      if (!this.#ingestGuard.admit(event.pubkey, via, now, known)) return false
    }
    // Which epoch it rides in, by its stream: the current one, or one this
    // log has left and still reads.
    const decoded = this.#decodeEventForLog(event)
    if (decoded.outcome === 'invalid') {
      // Keep unauthenticated event IDs out of `#decoded` so a flood cannot
      // evict legitimate decoded IDs from deduplication.
      this.#rememberRejected(event.id)
      if (!fromArchive) this.#ingestGuard.recordInvalid(event.pubkey, via, now)
      return false
    }
    this.#rememberDecoded(event.id)
    this.#ingestGuard.recordValid(event.pubkey)
    if (decoded.outcome === 'filtered') return false
    const item = decoded.item
    const { message: msg, stream: d } = item
    // An archived event has no relay to name, and the lane it once took is
    // not recorded, so it claims none until a relay's copy arrives.
    msg.lane = fromArchive ? undefined : this.#laneOf(via)
    const floor = this.#floor()
    if (msg.sentAt < floor) return false
    if (this.#seen.has(msg.id)) return false

    const senderTimes = (this.#senderTimes.get(msg.device) ?? [])
      .filter((sentAt) => sentAt >= floor)
    if (senderTimes.filter((sentAt) => Math.abs(sentAt - msg.sentAt) < 60).length >= MAX_CHAT_MESSAGES_PER_MINUTE) {
      return false
    }
    senderTimes.push(msg.sentAt)
    this.#senderTimes.set(msg.device, senderTimes)
    while (this.#senderTimes.size > this.#window) {
      const oldest = this.#senderTimes.keys().next().value
      if (oldest === undefined) break
      this.#senderTimes.delete(oldest)
    }
    this.#seen.add(msg.id)
    if (item.expiresAt !== undefined) {
      this.#deadlines.set(msg, item.expiresAt)
      this.#scheduleExpiry(item.expiresAt)
    }
    // Accepted by every rule the room has, the rate limit included, so worth
    // keeping whether or not this log has room to show it for long.
    if (!fromArchive) {
      if (msg.disappearsAt === undefined) this.#opts.archive?.keep(event, this.#archiveMeta())
    } else {
      this.#laneless.set(event.id, msg)
      if (this.#laneless.size > this.#window) this.#laneless.delete(this.#laneless.keys().next().value!)
    }

    if (d !== undefined) this.#messageStreams.set(msg, d)
    this.#messages.push(msg)
    this.#messages.sort(compareMessages)
    if (this.#opts.onAccepted && d !== undefined) {
      try { this.#opts.onAccepted(msg, d, this) } catch { /* A writer cannot refuse a message. */ }
    }
    while (this.#messages.length > this.#window) {
      const removed = this.#messages.shift()
      if (removed) this.#seen.delete(removed.id)
    }

    if (!fromArchive) this.#notify()
    return true
  }

  /** One reading of the clock for both fields, so `sentAtMs` always falls within `sentAt`. */
  #sentAt(): Pick<ChatMessage, 'sentAt' | 'sentAtMs'> {
    if (!this.#nowMs) return { sentAt: this.#now() }
    const ms = this.#nowMs()
    return { sentAt: Math.floor(ms / 1000), sentAtMs: ms }
  }

  #archiveMeta(): ArchiveMeta | undefined {
    return isQuietPolicy(this.#opts.policy) ? { quiet: true } : undefined
  }

  #notify(): void {
    const snapshot = this.messages()
    // Guarded: decodeChatEvent is written never to throw precisely because
    // this runs inside a relay subscription handler, and a throwing caller
    // callback would undo all of that.
    for (const listener of this.#listeners) {
      try {
        listener(snapshot)
      } catch {
        // A caller's render() is not allowed to close the room.
      }
    }
  }
}

/** The relays a transport marks as the circle's own boxes. */
function circleOf(relays: readonly { url: string; circle?: boolean }[]): ReadonlySet<string> {
  return new Set(relays.filter(r => r.circle).map(r => r.url))
}


function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Every wire-format literal this module owns (each one a kithmoot protocol string), frozen for
 *  `src/labels.test.ts`, which checks each module against its own exported
 *  list rather than scanning file text for matching comments. Pure data -
 *  adding this export changes no runtime behaviour.
 *
 *  `CHANNEL_ID_INFO` and `CHANNEL_KEY_INFO` moved to @forgesworn/fold-kit's
 *  `channel.ts` along with `deriveChannel` at the T2.1 codec cutover; what
 *  is left is chat envelope 2's. */
export const CHAT_LABELS = [
  'kithmoot/v1/chat-envelope-2',
  'kithmoot/v1/chat-envelope-2:',
  'kithmoot/v1/chat-outer',
  'kithmoot/v1/chat-outer:',
] as const
