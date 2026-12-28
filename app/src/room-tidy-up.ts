/**
 * Leave a room and remove what this person left on its relays, as far as
 * NIP-09 allows.
 *
 * Learned by doing it by hand for a real room on 14 September 2026:
 *
 * - Order matters. The group invitation and retirement notice are signed by
 *   the link keys, and New link or Forget throws those keys away. They go
 *   first, while the keys still exist.
 * - A retirement notice is what stops an old link opening the room. It is
 *   deleted only when every relay has accepted deleting the invitation and
 *   none still returns it; otherwise the notice stays and the report says why.
 * - Some relays honour a kind 5 naming an addressable record only by its
 *   `e` id, others only by its `a` address. Both are sent.
 * - A second tab in the room keeps publishing under the same device key, so
 *   every tab leaves first, or nothing is deleted.
 * - One silent relay must not stop the rest. The other relays and the file
 *   server are still asked, and every key stays in this browser until it has
 *   answered, so it can be asked the same later.
 *
 * A deletion request is a request. An accepting relay may still keep a copy,
 * other relays and members may have copied it already, and other members'
 * events are theirs. The report says what was asked, each relay's answer,
 * and what a fresh query still finds.
 */
import { finalizeEvent, getPublicKey, type Event, type EventTemplate } from 'nostr-tools/pure'
import type { Filter } from 'nostr-tools/filter'
import { normalizeURL } from 'nostr-tools/utils'
import type { HistoryReadResult } from '../../src/history-import.js'
import type { PublicDeletionRelayOutcome } from './public-deletion-relay-writer.js'
import { KINDS } from '../../src/kinds.js'
import { ownEnvelope2Events, type ChatStream } from '../../src/chat.js'
import { ownDeliveryReceipts } from '../../src/delivery-receipt.js'
import { scanChatHistory } from '../../src/chat-history-scan.js'
import type { FileDeletionReport } from './blob-deletion.js'

export type TidyStepId = 'end' | 'invitations' | 'retirement' | 'tabs' | 'device' | 'files' | 'bookmark' | 'account' | 'local' | 'check'

export interface TidyStep { id: TidyStepId; label: string }

export interface TidyStepReport {
  id: TidyStepId
  label: string
  /** Events found to delete, across every relay asked. */
  found: number
  /** Each relay's answer to the deletion request, when one was sent. */
  answers: PublicDeletionRelayOutcome[]
  /** Relays whose history could not be checked completely. */
  unread: string[]
  /** Why the step did not run, when it did not. */
  skipped?: string
  /** The files step's own report: what the file server was asked. */
  files?: FileDeletionReport
}

export interface TidyRemaining { what: string; relay: string; count: number }

export interface TidyUpReport {
  steps: TidyStepReport[]
  /** What a fresh query still finds, by relay. */
  remaining: TidyRemaining[]
  /** Set when the tidy-up stopped before deleting anything. */
  refused?: string
  /** Some remote steps ran, but local custody must remain available for recovery. */
  localRetained?: string
}

/** What nobody can delete, said every time. */
export const TIDY_UP_LIMITS = [
  'Other members’ messages and roster entries are theirs, and stay.',
  'Anything a member, a relay or anybody else already copied stays with them.',
  'A relay that accepts a deletion request may still keep a copy.',
  'Files other members shared are theirs. Anyone who opened a file may have kept it, and a file server may ignore a deletion.',
]

export interface TidyUpDeps {
  now: () => number
  /** Relays the room's own events went to. */
  roomRelays: readonly string[]
  /** Relays the account's records went to. */
  accountRelays: readonly string[]
  read: (relay: string, filter: Filter) => Promise<HistoryReadResult>
  publish: (relays: readonly string[], event: Event) => Promise<PublicDeletionRelayOutcome[]>
  /** The link keys, when this browser started the room. */
  inviter?: { sk: Uint8Array; invitationId: string }
  device: { sk: Uint8Array }
  /** The room's chat streams this device may have written in
   *  (`RoomSession.chatStreams`). Chat envelope 2 messages are signed by a
   *  key of their own, so no `authors` query finds them: these streams are
   *  read and each message this device wrote is asked for under its own key.
   *  Omitted, only what the device key signed is found. */
  chatStreams?: readonly ChatStream[]
  /** The signed-in account, when there is one. */
  account?: {
    pubkey: string
    sign: (template: EventTemplate) => Promise<Event>
    /** The read-position record's `d`, when this browser holds the room key. */
    readPositionD?: string
    /** Forget the room's bookmark with a signed tombstone. Resolves with
     *  the tombstone's `d` once a relay has accepted it, if one did. */
    forgetBookmark: () => Promise<string | undefined>
    deleteTombstone: boolean
  }
  /** Ask the file server to delete the files this device shared in the
   *  room. Given the events the device step found, whose own file
   *  announcements name uploads made before this device kept a record. */
  files?: (deviceEvents: readonly Event[]) => Promise<FileDeletionReport>
  /** End the room for everyone first, when this browser can and was asked to. */
  endRoom?: () => Promise<void>
  /** Ask every other tab in this room to leave. False when one did not. */
  leaveOtherTabs: () => Promise<boolean>
  /** Stop this browser publishing read positions for the room, and wait for
   *  anything already on its way to a relay. Called once every tab has left,
   *  before the account's records are deleted: a read marker is published on
   *  a delay, so one scheduled minutes ago would otherwise land after the
   *  deletion and outlive it. */
  stopReadPositions?: () => Promise<void>
  /** Is another tab in this room? Asked before anything is deleted. */
  otherTabsAnswer: () => Promise<boolean>
  leaveHere: () => Promise<void>
  clearLocal: () => void | Promise<void>
  progress?: (report: TidyStepReport) => void
}

const QUERY_LIMIT = 1000
/** Questions in a row a relay may leave unanswered. Each costs its whole
 *  deadline, so one that has used these up is not asked again this time. */
const SILENT_AFTER = 3
const NOT_ASKED = 'not asked again: it left the last questions unanswered'
const KEPT_LINK = 'Kept: a relay did not say what it holds, and deleting the notice from the others could let the old link open the room again.'

/** `deps`, but for a relay that has stopped answering. A refusal is an answer. */
function askingOnlyWhoAnswers(deps: TidyUpDeps): TidyUpDeps {
  const unanswered = new Map<string, number>()
  // A relay is asked under the address the room gives and answers under its normal form.
  const named = (relay: string) => { try { return normalizeURL(relay) } catch { return relay } }
  const silent = (relay: string) => (unanswered.get(named(relay)) ?? 0) >= SILENT_AFTER
  const heard = (relay: string, answered: boolean) => { unanswered.set(named(relay), answered ? 0 : (unanswered.get(named(relay)) ?? 0) + 1) }
  return {
    ...deps,
    read: async (relay, filter) => {
      if (silent(relay)) return { terminal: 'unavailable', events: [], detail: NOT_ASKED }
      try {
        const result = await deps.read(relay, filter)
        heard(relay, result.terminal === 'complete' || result.terminal === 'closed')
        return result
      } catch (error) { heard(relay, false); throw error }
    },
    publish: async (relays, event) => {
      const asked = relays.filter(relay => !silent(relay))
      const answers = asked.length ? await deps.publish(asked, event) : []
      for (const answer of answers) heard(answer.relay, answer.status === 'accepted' || answer.status === 'refused')
      return [...answers, ...relays.filter(relay => !asked.includes(relay)).map(relay => ({ relay: named(relay), status: 'timed-out' as const, detail: NOT_ASKED }))]
    },
  }
}
const IDS_PER_REQUEST = 300

export function tidyUpSteps(opts: { creator: boolean; account: boolean; deleteTombstone: boolean; end?: boolean; files?: boolean }): TidyStep[] {
  const steps: TidyStep[] = []
  if (opts.end) steps.push({ id: 'end', label: 'End the room for everyone and retire its link' })
  if (opts.creator) {
    steps.push({ id: 'invitations', label: 'Delete the room’s group invitations, signed with its link keys' })
    steps.push({ id: 'retirement', label: 'Delete the link’s retirement notice, only if no relay still holds an invitation' })
  }
  steps.push({ id: 'tabs', label: 'Leave the room in every tab of this browser' })
  steps.push({ id: 'device', label: 'Delete this device’s chat, file announcements and roster entries for the room' })
  if (opts.files) steps.push({ id: 'files', label: 'Ask the file server to delete the files this device shared in the room' })
  if (opts.account) {
    steps.push({ id: 'bookmark', label: 'Forget the room on your Nostr account with a signed tombstone' })
    steps.push({ id: 'account', label: opts.deleteTombstone
      ? 'Delete your read position for the room, and the tombstone'
      : 'Delete your read position for the room' })
  }
  steps.push({ id: 'check', label: 'Ask the relays again and show what is left' })
  steps.push({ id: 'local', label: 'Clear every key and cache for the room in this browser' })
  return steps
}

/** One NIP-09 request. Addressable records are named by `e` and `a`. */
export function deletionTemplate(events: readonly Event[], now: number, addresses: readonly string[] = []): EventTemplate {
  const kinds = [...new Set(events.map(event => event.kind))].sort((a, b) => a - b)
  return {
    kind: 5,
    created_at: now,
    content: 'Left this KithMoot room and tidied up.',
    tags: [
      ...events.map(event => ['e', event.id]),
      ...addresses.map(address => ['a', address]),
      ...kinds.map(kind => ['k', String(kind)]),
    ],
  }
}

interface Gathered { events: Event[]; unread: string[]; perRelay: Map<string, number> }

async function gather(deps: TidyUpDeps, relays: readonly string[], filter: Filter): Promise<Gathered> {
  const byId = new Map<string, Event>()
  const unread: string[] = []
  const perRelay = new Map<string, number>()
  await Promise.all(relays.map(async relay => {
    let result: HistoryReadResult
    try { result = await deps.read(relay, { ...filter, limit: QUERY_LIMIT }) }
    catch { unread.push(relay); return }
    if (result.terminal !== 'complete') unread.push(relay)
    let count = 0
    for (const event of result.events) {
      // A deletion is not deleted: the request is the record that it was asked.
      if (event.kind === 5) continue
      count++
      byId.set(event.id, event)
    }
    perRelay.set(relay, count)
  }))
  return { events: [...byId.values()].sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1)), unread: unread.sort(), perRelay }
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

/** Merge several requests' answers into one per relay: the worst answer wins. */
function worst(answers: PublicDeletionRelayOutcome[][]): PublicDeletionRelayOutcome[] {
  const rank = { accepted: 0, unknown: 1, 'timed-out': 2, refused: 3 } as const
  const byRelay = new Map<string, PublicDeletionRelayOutcome>()
  for (const outcome of answers.flat()) {
    const held = byRelay.get(outcome.relay)
    if (!held || rank[outcome.status] > rank[held.status]) byRelay.set(outcome.relay, outcome)
  }
  return [...byRelay.values()].sort((a, b) => a.relay < b.relay ? -1 : 1)
}

async function requestDeletion(
  deps: TidyUpDeps,
  relays: readonly string[],
  events: readonly Event[],
  sign: (template: EventTemplate) => Promise<Event>,
  addresses: readonly string[] = [],
): Promise<PublicDeletionRelayOutcome[]> {
  if (events.length === 0 && addresses.length === 0) return []
  const groups = events.length ? chunks(events, IDS_PER_REQUEST) : [[]]
  const answers: PublicDeletionRelayOutcome[][] = []
  for (const [index, group] of groups.entries()) {
    // Addresses ride on the first request only; they name every version.
    const event = await sign(deletionTemplate(group, deps.now(), index === 0 ? addresses : []))
    answers.push(await deps.publish(relays, event))
  }
  return worst(answers)
}

const secretSigner = (sk: Uint8Array) => async (template: EventTemplate) => finalizeEvent(template, sk)

/** Chat streams named in one filter's `#d`. */
const STREAMS_PER_FILTER = 20

/** This device's chat envelope 2 messages on the room's relays, with the
 *  outer key of each, and how many each relay holds. */
async function gatherOwnChat(deps: TidyUpDeps, streams: readonly ChatStream[]): Promise<{ own: Array<{ event: Event; sk: Uint8Array }>; gathered: Gathered }> {
  const byId = new Map<string, { event: Event; sk: Uint8Array }>()
  const unread = new Set<string>()
  const perRelay = new Map<string, number>()
  for (const group of chunks(streams, STREAMS_PER_FILTER)) {
    await Promise.all(deps.roomRelays.map(async relay => {
      const seen = new Set<string>()
      const complete = await scanChatHistory({ kinds: [KINDS.CHAT, KINDS.DELIVERY_RECEIPT], '#d': group.map(s => s.d) }, async filter => {
        const result = await deps.read(relay, filter)
        return { events: result.events, complete: result.terminal === 'complete' }
      }, events => {
        const unseen = events.filter(e => !seen.has(e.id))
        for (const m of [...ownEnvelope2Events(unseen, group, deps.device.sk), ...ownDeliveryReceipts(unseen, group, deps.device.sk)]) {
          seen.add(m.event.id)
          if (byId.has(m.event.id)) m.sk.fill(0)
          else byId.set(m.event.id, m)
        }
      })
      if (!complete) unread.add(relay)
      perRelay.set(relay, (perRelay.get(relay) ?? 0) + seen.size)
    }))
  }
  const own = [...byId.values()].sort((a, b) => a.event.created_at - b.event.created_at || (a.event.id < b.event.id ? -1 : 1))
  return { own, gathered: { events: own.map(o => o.event), unread: [...unread].sort(), perRelay } }
}

export async function runTidyUp(given: TidyUpDeps): Promise<TidyUpReport> {
  const deps = askingOnlyWhoAnswers(given)
  const steps: TidyStepReport[] = []
  const labels = new Map(tidyUpSteps({ creator: !!deps.inviter, account: !!deps.account, deleteTombstone: !!deps.account?.deleteTombstone, end: !!deps.endRoom, files: !!deps.files }).map(step => [step.id, step.label]))
  const record = (report: Omit<TidyStepReport, 'label'>) => {
    const full = { ...report, label: labels.get(report.id) ?? report.id }
    steps.push(full)
    deps.progress?.(full)
    return full
  }

  // Refuse before anything irreversible if a tab in the room cannot be
  // reached: it would go on publishing under the device key being tidied.
  if (!await deps.otherTabsAnswer()) {
    return { steps, remaining: [], refused: 'Another tab in this browser has the room open and did not answer. Leave the room there or close that tab, then try again.' }
  }

  if (deps.endRoom) {
    await deps.endRoom()
    record({ id: 'end', found: 0, answers: [], unread: [] })
  }

  const devicePub = getPublicKey(deps.device.sk)
  const inviterPub = deps.inviter ? getPublicKey(deps.inviter.sk) : undefined
  /** What this browser's keys may still be needed to delete, by relay. */
  const unchecked: TidyRemaining[] = []
  const notRead = (what: string, relays: readonly string[]) => {
    for (const relay of relays) unchecked.push({ what: `${what} (history could not be checked completely)`, relay, count: -1 })
  }

  if (deps.inviter) {
    const filter: Filter = { kinds: [KINDS.GROUP_INVITATION], authors: [inviterPub!], '#d': [deps.inviter.invitationId] }
    let found = await gather(deps, deps.roomRelays, filter)
    for (let retry = 1; found.unread.length > 0 && retry < 3; retry++) found = await gather(deps, deps.roomRelays, filter)
    if (found.unread.length > 0) {
      notRead('Link-key records', found.unread)
      record({ id: 'invitations', found: found.events.length, answers: [], unread: found.unread, skipped: KEPT_LINK })
      record({ id: 'retirement', found: 0, answers: [], unread: [], skipped: KEPT_LINK })
    } else {
      const answers = await requestDeletion(deps, deps.roomRelays, found.events, secretSigner(deps.inviter.sk))
      record({ id: 'invitations', found: found.events.length, answers, unread: found.unread })

      const retirements = await gather(deps, deps.roomRelays, { kinds: [KINDS.INVITATION_RETIREMENT], authors: [inviterPub!], '#d': [deps.inviter.invitationId] })
      const after = await gather(deps, deps.roomRelays, filter)
      const clear = found.unread.length === 0 && after.unread.length === 0 && after.events.length === 0
        && answers.every(answer => answer.status === 'accepted')
      if (retirements.events.length === 0) record({ id: 'retirement', found: 0, answers: [], unread: retirements.unread })
      else if (!clear) {
        record({ id: 'retirement', found: retirements.events.length, answers: [], unread: retirements.unread,
          skipped: 'Kept: a relay may still hold the group invitation, and without the notice the old link would open the room again.' })
      } else {
        record({ id: 'retirement', found: retirements.events.length, unread: retirements.unread,
          answers: await requestDeletion(deps, deps.roomRelays, retirements.events, secretSigner(deps.inviter.sk)) })
      }
    }
  }

  const left = await deps.leaveOtherTabs()
  await deps.leaveHere()
  // Leaving stops the chat; the read position it left behind is published on
  // a delay and would land after the deletion below. Every tab is out of the
  // room by now, so this is the moment nothing more can be read.
  await deps.stopReadPositions?.()
  record({ id: 'tabs', found: 0, answers: [], unread: [], ...(left ? {} : { skipped: 'A tab did not confirm it left. Close any other tab with this room open.' }) })

  const device = await gather(deps, deps.roomRelays, { authors: [devicePub] })
  const deviceAnswers = await requestDeletion(deps, deps.roomRelays, device.events, secretSigner(deps.device.sk))
  // Chat envelope 2: one request per message, each under its own outer key.
  const chat = deps.chatStreams?.length ? await gatherOwnChat(deps, deps.chatStreams) : undefined
  const chatAnswers: PublicDeletionRelayOutcome[][] = []
  for (const { event, sk } of chat?.own ?? []) {
    try { chatAnswers.push(await requestDeletion(deps, deps.roomRelays, [event], secretSigner(sk))) } finally { sk.fill(0) }
  }
  record({ id: 'device', found: device.events.length + (chat?.own.length ?? 0),
    unread: [...new Set([...device.unread, ...(chat?.gathered.unread ?? [])])].sort(),
    answers: chatAnswers.length ? worst([deviceAnswers, ...chatAnswers]) : deviceAnswers })

  notRead('This device’s chat', chat?.gathered.unread ?? [])

  // After the relays are asked, before the wipe: the record of what this
  // device uploaded goes with the room. A delete that does not go through
  // is kept for another try by `deps.files` itself, not by holding the wipe.
  if (deps.files) {
    let files: FileDeletionReport | undefined
    try { files = await deps.files(device.events) } catch (error) {
      record({ id: 'files', found: 0, answers: [], unread: [], skipped: `File cleanup paused: ${error instanceof Error ? error.message : String(error)}` })
      return { steps, remaining: unchecked, localRetained: 'Local room keys and upload records were retained because file cleanup could not finish safely.' }
    }
    if (files) {
      record({ id: 'files', found: files.found, answers: [], unread: [], files })
      if (files.refused) return { steps, remaining: unchecked, localRetained: 'Some file targets could not be verified. Local room keys and upload records were retained for recovery.' }
    }
  }

  // Before anything that forgets the room: the keys that could ask the silent
  // relay again, and this browser's record of the room, all stay.
  if (unchecked.length) {
    const hosts = [...new Set(unchecked.map(left => new URL(left.relay).host))]
    return { steps, remaining: unchecked,
      localRetained: `What you left on ${hosts.join(' and ')} couldn’t be checked completely, so your keys for this room stay in this browser. Try again, or forget the room in your list to remove them.` }
  }

  let tombstoneD: string | undefined
  if (deps.account) {
    tombstoneD = await deps.account.forgetBookmark()
    record({ id: 'bookmark', found: tombstoneD ? 1 : 0, answers: [], unread: [],
      ...(tombstoneD ? {} : { skipped: 'No relay confirmed the tombstone yet. Your other devices may still list the room until one does.' }) })

    const account = deps.account
    const ds = [account.readPositionD, account.deleteTombstone ? tombstoneD : undefined].filter((d): d is string => !!d)
    if (ds.length === 0) record({ id: 'account', found: 0, answers: [], unread: [], skipped: 'Nothing of your account’s for this room was known to this browser.' })
    else {
      const filter: Filter = { kinds: [30078], authors: [account.pubkey], '#d': ds }
      const addresses = ds.map(d => `30078:${account.pubkey}:${d}`)
      const askedAt = deps.now()
      const found = await gather(deps, deps.accountRelays, filter)
      const answers = await requestDeletion(deps, deps.accountRelays, found.events, account.sign, addresses)
      // A record that landed while that request was in flight is newer than
      // the request, and a NIP-09 deletion naming an address does not reach
      // past its own `created_at`. Ask again for anything dated since, so a
      // late marker is covered rather than left as the one thing remaining.
      const late = (await gather(deps, deps.accountRelays, filter)).events.filter(event => event.created_at >= askedAt)
      const lateAnswers = late.length ? await requestDeletion(deps, deps.accountRelays, late, account.sign, addresses) : []
      record({ id: 'account', found: found.events.length + late.length, unread: found.unread,
        answers: late.length ? worst([answers, lateAnswers]) : answers })
    }
  }

  const remaining: TidyRemaining[] = []
  let chatChecked = true
  const tally = (what: string, found: Gathered) => {
    for (const [relay, count] of found.perRelay) if (count > 0) remaining.push({ what, relay, count })
    for (const relay of found.unread) remaining.push({ what: `${what} (history could not be checked completely)`, relay, count: -1 })
  }
  tally('This device’s events', await gather(deps, deps.roomRelays, { authors: [devicePub] }))
  if (deps.chatStreams?.length) {
    const left = await gatherOwnChat(deps, deps.chatStreams)
    for (const { sk } of left.own) sk.fill(0)
    chatChecked = left.gathered.unread.length === 0
    tally('This device’s chat', left.gathered)
  }
  if (inviterPub) tally('Link-key records', await gather(deps, deps.roomRelays, { authors: [inviterPub], '#d': [deps.inviter!.invitationId] }))
  if (deps.account) {
    const ds = [deps.account.readPositionD, deps.account.deleteTombstone ? tombstoneD : undefined].filter((d): d is string => !!d)
    if (ds.length) tally('Your account’s records', await gather(deps, deps.accountRelays, { kinds: [30078], authors: [deps.account.pubkey], '#d': ds }))
  }
  record({ id: 'check', found: remaining.filter(r => r.count > 0).reduce((sum, r) => sum + r.count, 0), answers: [], unread: [] })
  if (!chatChecked) return { steps, remaining,
    localRetained: 'Local room keys and upload records were retained because the final chat history check was incomplete. Cleanup can be resumed.' }
  await deps.clearLocal()
  record({ id: 'local', found: 0, answers: [], unread: [] })
  return { steps, remaining: remaining.sort((a, b) => a.what < b.what ? -1 : a.what > b.what ? 1 : a.relay < b.relay ? -1 : 1) }
}
