import { bytesToHex } from '@noble/hashes/utils'
import type { Event } from 'nostr-tools/pure'
import { signEvent } from 'nostr-veil'
import { buildAdvisoryMotion, createAdvisoryVote } from 'nostr-veil/profiles'
import { KithmootNodeError, manageNodeRoomPoll, readNodeRoomPoll } from '../../src/kithmoot-node.js'
import { localIdentity } from '../../src/identity.js'
import { pollHex, pollObject, readPollCircle, VEIL_POLL_MAX_VOTERS, type VeilPollHostRow, type VeilPollLink } from '../../src/veil-room-poll.js'
import type { DeviceStore } from './device-store.js'
import { loadNodeGroups, resolveNodeGroup } from './node-groups.js'
import { loadPairedNode, type BrowserNodeRoom } from './node-rooms.js'
import { veilPollUrl } from './veil-poll-link.js'
import { pollResultUrl, verifiedPollResult } from './veil-poll-result.js'

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const now = () => Math.floor(Date.now() / 1000)

function pollList(answer: Record<string, unknown>): { polls: VeilPollHostRow[]; now: number } {
  if (typeof answer.now !== 'number' || !Number.isSafeInteger(answer.now) || !Array.isArray(answer.polls)
    || !answer.polls.every(row => pollObject(row, ['id', 'question', 'closesAt', 'phase', 'ticket'])
      && pollHex(row.id) && typeof row.question === 'string' && pollHex(row.ticket)
      && Number.isSafeInteger(row.closesAt) && ['open', 'closed', 'no-quorum', 'counted'].includes(String(row.phase)))) {
    throw Error('The node returned an invalid poll list.')
  }
  return { polls: answer.polls as VeilPollHostRow[], now: answer.now }
}

function pollError(error: unknown): string {
  if (error instanceof KithmootNodeError) {
    if (error.code === 'not-found' || error.status === 404) return 'This node or poll is unavailable. Check that the node supports Veil polls.'
    if (error.code === 'invalid-poll-window') return 'The poll must close before the room ends.'
    if (error.code === 'poll-tally-unavailable') return 'A result is available after voting closes and minimum turnout is met.'
    return error.message
  }
  return error instanceof Error ? error.message : 'KithMoot could not complete this poll action.'
}

export function openVeilPollHost(held: BrowserNodeRoom, store: DeviceStore, base: string, current: () => boolean): void {
  const dialog = element<HTMLDialogElement>('roomPolls')
  if (!held.authoritySk || !current() || dialog.open) return
  const authoritySk = held.authoritySk, authority = localIdentity(authoritySk), { node, participant } = held
  const controller = new AbortController(), { signal } = controller
  const allowed = () => dialog.open && current()
  const options = { signal, allowed }
  const manage = (command: Parameters<typeof manageNodeRoomPoll>[2]) => manageNodeRoomPoll(node, authority, command, options)
  const status = element('roomPollStatus'), form = element<HTMLFormElement>('roomPollForm')
  const fields = element<HTMLFieldSetElement>('roomPollFields'), groupSelect = element<HTMLSelectElement>('roomPollGroup')
  const question = element<HTMLInputElement>('roomPollQuestion'), quorum = element<HTMLInputElement>('roomPollQuorum')
  const duration = element<HTMLSelectElement>('roomPollDuration'), choice = element<HTMLSelectElement>('roomPollChoice')
  const refresh = element<HTMLButtonElement>('roomPollRefresh'), publish = element<HTMLButtonElement>('roomPollPublish')
  const viewer = element<HTMLInputElement>('roomPollViewerLink'), voter = element<HTMLInputElement>('roomPollVoterLink')
  const share = element<HTMLAnchorElement>('roomPollShare'), shareStatus = element('roomPollShareStatus')
  const verifiedLinks = new Map<string, Promise<string>>()
  let polls: VeilPollHostRow[] = [], offset = 0, busy = false
  let pending: { input: string; motion: Event } | undefined
  const pair = loadPairedNode(store, participant)
  const scope = pair?.serviceKey === node.serviceKey && pair.origin === node.origin ? pair : undefined
  const groups = (() => {
    if (!scope) return []
    try { return loadNodeGroups(store, scope) } catch { return [] }
  })()
  const candidates = groups.map(group => ({ group, keys: resolveNodeGroup(groups, group.id).map(member => member.key) }))
    .filter(candidate => candidate.keys.length >= 2 && candidate.keys.length <= VEIL_POLL_MAX_VOTERS)

  const pollLink = (row: VeilPollHostRow): VeilPollLink => ({ origin: node.origin, authority: node.authority, poll: row.id, ticket: row.ticket })
  const selected = () => polls.find(poll => poll.id === choice.value)
  async function prepareResult(row: VeilPollHostRow): Promise<string> {
    const view = await readNodeRoomPoll(pollLink(row), options)
    if (!view.motion || !view.members) throw Error('The result proof is unavailable.')
    const vote = createAdvisoryVote(view.motion, readPollCircle(view.members), node.authority)
    return pollResultUrl(base, verifiedPollResult(view, vote, now() + offset + 30))
  }
  function renderShare(row: VeilPollHostRow | undefined): void {
    share.hidden = true
    share.removeAttribute('href')
    shareStatus.textContent = ''
    if (row?.phase !== 'counted') return
    shareStatus.textContent = 'Checking the result proof…'
    const currentResult = () => {
      const selection = selected()
      return allowed() && selection?.id === row.id && selection.phase === 'counted'
    }
    const ready = verifiedLinks.get(row.id) ?? prepareResult(row)
    verifiedLinks.set(row.id, ready)
    void ready.then(url => {
      if (!currentResult()) return
      share.href = url
      share.hidden = false
      shareStatus.textContent = ''
    }, () => {
      verifiedLinks.delete(row.id)
      if (currentResult()) shareStatus.textContent = 'The result could not be verified. Refresh polls to try again.'
    })
  }
  function renderSelection(): void {
    const row = selected()
    element('roomPollExisting').hidden = !row
    viewer.value = row ? veilPollUrl(base, { origin: node.origin, poll: row.id }) : ''
    voter.value = row ? veilPollUrl(base, pollLink(row)) : ''
    publish.hidden = row?.phase !== 'closed'
    element('roomPollPhase').textContent = row?.phase === 'open'
      ? 'Voting closes at ' + new Date(row.closesAt * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + '.'
      : row?.phase === 'closed' ? 'Voting closed. The result is ready to publish.'
      : row?.phase === 'counted' ? 'Result published.' : 'Voting closed without enough ballots for a result.'
    renderShare(row)
  }
  async function reload(selectedId = choice.value): Promise<void> {
    const answer = pollList(await manage({ action: 'list' }))
    if (!allowed()) return
    offset = answer.now - now()
    polls = answer.polls
    choice.replaceChildren(...polls.map(row => new Option(row.question, row.id)))
    choice.value = polls.find(row => row.id === selectedId)?.id ?? polls[0]?.id ?? ''
    renderSelection()
  }
  async function run(action: () => Promise<void>): Promise<void> {
    if (busy || !allowed()) return
    busy = true
    fields.disabled = refresh.disabled = publish.disabled = true
    status.textContent = ''
    try { await action() } catch (error) { if (allowed()) status.textContent = pollError(error) }
    finally {
      if (allowed()) { fields.disabled = !candidates.length; refresh.disabled = publish.disabled = false }
      busy = false
    }
  }
  async function copy(input: HTMLInputElement): Promise<void> {
    try {
      await navigator.clipboard.writeText(input.value)
      if (allowed()) status.textContent = 'Link copied.'
    } catch {
      if (!allowed()) return
      input.focus()
      input.select()
      status.textContent = 'Link selected. Copy it to share.'
    }
  }
  dialog.addEventListener('close', () => {
    controller.abort()
    viewer.value = voter.value = ''
    share.hidden = true
    share.removeAttribute('href')
    shareStatus.textContent = ''
    form.reset()
    groupSelect.replaceChildren()
    choice.replaceChildren()
    status.textContent = ''
  }, { signal })
  groupSelect.replaceChildren(new Option('Choose a group', ''), ...candidates.map(({ group, keys }) =>
    new Option(group.name + ' (' + keys.length + ')', group.id)))
  element('roomPollGroupHelp').textContent = candidates.length ? 'The poll uses the group’s enrolment keys at opening.'
    : 'Save a node group with 2 to ' + VEIL_POLL_MAX_VOTERS + ' enrolment keys to open a poll.'
  form.addEventListener('submit', event => {
    event.preventDefault()
    void run(async () => {
      const candidate = candidates.find(item => item.group.id === groupSelect.value)
      if (!scope || !candidate) return
      const members = resolveNodeGroup(loadNodeGroups(store, scope), candidate.group.id).map(member => member.key)
      if (members.join() !== candidate.keys.join()) throw Error('The group changed. Reopen Veil polls to check its current roster.')
      const circle = readPollCircle(members), minimum = quorum.valueAsNumber, seconds = Number(duration.value)
      if (!Number.isSafeInteger(minimum) || minimum > circle.size || minimum < 1) throw Error('Minimum turnout must fit the eligible group.')
      const opensAt = now() + offset - 1, closesAt = opensAt + seconds
      if (node.endsAt !== undefined && closesAt >= node.endsAt) throw Error('Choose a voting time that fits before the room ends.')
      const input = JSON.stringify([question.value.trim(), minimum, seconds, members])
      if (pending?.input !== input) pending = { input, motion: signEvent(buildAdvisoryMotion({ roundId: crypto.randomUUID(),
        question: question.value.trim(), circleId: circle.circleId, quorum: minimum, opensAt, closesAt }), bytesToHex(authoritySk)) }
      let opened
      try { opened = await manage({ action: 'open', motion: pending.motion, members }) }
      catch (error) {
        if (error instanceof KithmootNodeError && error.code === 'invalid-poll-window') pending = undefined
        throw error
      }
      if (!allowed()) return
      if (opened.poll !== pending.motion.id) throw Error('The node did not confirm this poll.')
      pending = undefined
      form.reset()
      await reload(String(opened.poll))
      if (allowed()) status.textContent = 'Poll open. Share the links below.'
    })
  }, { signal })
  choice.addEventListener('change', renderSelection, { signal })
  refresh.addEventListener('click', () => { void run(() => reload()) }, { signal })
  element('roomPollCopyViewer').addEventListener('click', () => { void copy(viewer) }, { signal })
  element('roomPollCopyVoter').addEventListener('click', () => { void copy(voter) }, { signal })
  publish.addEventListener('click', () => {
    void run(async () => {
      const row = selected()
      if (!row) return
      const link = pollLink(row), view = await readNodeRoomPoll(link, options)
      if (view.phase !== 'closed' || !view.members || !view.motion) throw Error('The poll is not ready for publication.')
      const vote = createAdvisoryVote(view.motion, readPollCircle(view.members), node.authority)
      const { template } = await manage({ action: 'prepare', poll: row.id })
      if (!allowed()) return
      if (!pollObject(template, ['kind', 'tags', 'content', 'created_at']) || template.kind !== 30383
        || !Array.isArray(template.tags) || typeof template.content !== 'string' || typeof template.created_at !== 'number') {
        throw Error('The node returned an invalid result.')
      }
      const tally = signEvent({ kind: template.kind, tags: template.tags as string[][],
        content: template.content, created_at: template.created_at }, bytesToHex(authoritySk))
      if (!vote.verifyTally(tally, now() + offset + 30).valid) throw Error('The result proof could not be verified.')
      const answer = await manage({ action: 'publish', poll: row.id, tally })
      if (!allowed()) return
      if (answer.published !== true) throw Error('The node did not confirm the result.')
      await reload(row.id)
      if (allowed()) status.textContent = 'Result published.'
    })
  }, { signal })
  renderSelection()
  dialog.showModal()
  void run(() => reload())
}
