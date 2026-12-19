/**
 * An in-memory implementation of the delivery driver contract (acceptance
 * check F-FAKE). Development builds only: `driver-client.ts` imports it behind
 * a build-time constant, so a product build never contains it.
 *
 * It lets the screens be built and checked before the engine pieces exist. It
 * never replaces the two-browser checks that promise real delivery. A test or a
 * person drives it through `window.__privateGroupsFake` (see `FakeHandle`).
 */
import type {
  DeviceState, DriverEvent, DriverSnapshot, ExchangeCodec, FrameScanner, GroupSummary, HomeBox, HomeLink,
  HomeSetupInput, InvitationReview, InvitationState, InviteProblem, JoinProblem, MemberState, MessageView,
  MessageState, Payload, PasteCheck, PersonRef, PrivateGroupsDriver, SetupProblem,
} from './contract.js'

const now = () => Math.floor(Date.now() / 1000)
const key = (name: string) => Array.from(new TextEncoder().encode(name.padEnd(32, '.'))).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 64)
const HOUR = 3600
const DAY = 24 * HOUR

type FakeGroup = {
  summary: GroupSummary
  messages: MessageView[]
  members: { person: string; name: string; isYou: boolean; admin: boolean; pending: boolean; removing: boolean; claimCopy?: string; canContinueRemoval?: boolean }[]
  invitations: InvitationState[]
  fail?: boolean
}

export type Scenario = 'ready' | 'empty' | 'not-set-up' | 'signed-out-signer' | 'non-keeper' | 'unsupported-signer'

/** What a test can do to the fake. Every change emits the matching event. */
export interface FakeHandle {
  reset(scenario?: Scenario): void
  setDevice(device: DeviceState): void
  setHome(link: HomeLink): void
  setKeeper(here: boolean): void
  patchGroup(session: string, patch: Partial<GroupSummary>): void
  setMessageState(session: string, id: string, state: MessageState): void
  addMessage(session: string, message: Partial<MessageView> & { text: string }): void
  setMembers(session: string, members: MemberState[]): void
  setHistoryLimit(session: string): void
  /** Make the next send stay in a state instead of delivering. */
  holdSends(state: MessageState | undefined): void
  /** Make the invitation payload exchange fail with this problem next time. */
  failInvite(problem: InviteProblem | undefined): void
  failReceive(problem: JoinProblem | undefined): void
  failSetup(problem: SetupProblem | undefined): void
  /** The inviter's identity in the next received invitation. */
  setInviter(inviter: { key: string; name: string }): void
  /** Consent prompts shown so far, for the "one approval" check. */
  consentPrompts(): number
  groups(): GroupSummary[]
  sessionByName(name: string): string | undefined
  /** Where the fake pretends the person is not signed in to a signer that can set up. */
  deliveryDelayMs: number
}

declare global {
  interface Window { __privateGroupsFake?: FakeHandle }
}

export function createFakeDriver(): PrivateGroupsDriver {
  const listeners = new Set<(event: DriverEvent) => void>()
  const emit = (event: DriverEvent) => { for (const listener of [...listeners]) listener(event) }

  let home: HomeLink = { state: 'connected', since: now() }
  let device: DeviceState = { state: 'ready', credentialExpiresAt: now() + 25 * DAY }
  let keeperHere = true
  let groups = new Map<string, FakeGroup>()
  let openSession: string | undefined
  let consentCount = 0
  let consentResolver: ((approved: boolean) => void) | undefined
  let holdState: MessageState | undefined
  let inviteFailure: InviteProblem | undefined
  let receiveFailure: JoinProblem | undefined
  let setupFailure: SetupProblem | undefined
  let inviter = { key: key('Ash'), name: 'Ash' }
  let pendingReview: InvitationReview | undefined
  let counter = 0
  let hidden = document.visibilityState !== 'visible'
  const handle = { deliveryDelayMs: 700 }
  const uid = (prefix: string) => `${prefix}${(++counter).toString(36)}${Math.random().toString(36).slice(2, 7)}`

  const ash = key('Ash'), sam = key('Sam'), rin = key('Rin'), jo = key('Jo')
  function seed(scenario: Scenario): void {
    groups = new Map()
    keeperHere = scenario !== 'non-keeper'
    home = { state: 'connected', since: now() }
    device = scenario === 'not-set-up' ? { state: 'not-set-up' }
      : scenario === 'unsupported-signer' ? { state: 'unsupported-signer' }
      : { state: 'ready', credentialExpiresAt: now() + 25 * DAY }
    if (scenario === 'ready' || scenario === 'non-keeper') {
      const t = now()
      const mk = (session: string, name: string, extra: Partial<GroupSummary>, messages: MessageView[], members: FakeGroup['members']): void => {
        const last = messages.at(-1)
        groups.set(session, {
          summary: { session, name, memberCount: members.length, isAdmin: members.some(m => m.isYou && m.admin), isKeeperDevice: keeperHere,
            phase: 'active', sync: 'up-to-date', bindingExpiresAt: t + 20 * DAY, renewalDue: false,
            last: last ? { sender: last.mine ? 'You' : last.senderName, mine: last.mine, text: last.text, at: last.at } : undefined,
            unread: 0, heldCount: 0, ...extra },
          messages, members, invitations: [],
        })
      }
      const m = (id: string, who: 'Ash' | 'Sam' | 'Rin' | 'Jo', text: string, ago: number, state: MessageState = { state: 'deposited' }): MessageView =>
        ({ id, sender: key(who), person: key(who), senderName: who === 'Ash' ? 'You' : who, mine: who === 'Ash', text, at: t - ago, state })
      mk('g-allotment', 'Allotment committee', { unread: 1 }, [
        m('a1', 'Sam', 'Morning all. Who has the key to the shed?', 4000),
        m('a2', 'Ash', 'I do. Saturday works for the seed order.', 3600),
        m('a3', 'Jo', 'Seeds arrive Friday, so Saturday is fine.', 1800),
        m('a4', 'Sam', 'Saturday is fine', 600),
      ], [
        { person: ash, name: 'Ash', isYou: true, admin: true, pending: false, removing: false },
        { person: sam, name: 'Sam', isYou: false, admin: false, pending: false, removing: false },
        { person: rin, name: 'Rin', isYou: false, admin: false, pending: true, removing: false },
        { person: jo, name: 'Jo', isYou: false, admin: false, pending: false, removing: false },
      ])
      mk('g-book', 'Book club', {}, [
        m('b1', 'Jo', 'Next month is the one about bees.', 90000),
        m('b2', 'Ash', 'Next month works.', 86000),
      ], [
        { person: ash, name: 'Ash', isYou: true, admin: scenario !== 'non-keeper', pending: false, removing: false },
        { person: jo, name: 'Jo', isYou: false, admin: scenario === 'non-keeper', pending: false, removing: false },
      ])
    }
  }
  seed('ready')

  const summaries = () => [...groups.values()].map(g => g.summary)
  const emitGroups = () => emit({ type: 'groups', groups: summaries() })
  const memberStates = (g: FakeGroup): MemberState[] => g.members.map(member => ({
    person: member.person,
    devices: [{ leaf: `leaf-${member.person.slice(0, 6)}`, own: member.isYou, admin: member.admin, pending: member.pending, removing: member.removing }],
    claimCopy: member.claimCopy, canContinueRemoval: !!member.canContinueRemoval,
  }))
  function refreshLast(g: FakeGroup): void {
    const last = g.messages.at(-1)
    g.summary.last = last ? { sender: last.mine ? 'You' : last.senderName, mine: last.mine, text: last.text, at: last.at } : undefined
    g.summary.heldCount = g.messages.filter(x => x.state.state === 'held').length
    g.summary.memberCount = g.members.length
    g.summary.isAdmin = g.members.some(x => x.isYou && x.admin)
  }
  function changeMessage(session: string, id: string, state: MessageState): void {
    const g = groups.get(session); const msg = g?.messages.find(x => x.id === id)
    if (!g || !msg) return
    msg.state = state; refreshLast(g)
    emit({ type: 'messages', session, added: [], changed: [{ id, state }] }); emitGroups()
  }
  function setHome(next: HomeLink): void { home = next; emit({ type: 'home', link: next }) }
  function setDevice(next: DeviceState): void { device = next; emit({ type: 'device', device: next }) }
  document.addEventListener('visibilitychange', () => {
    hidden = document.visibilityState !== 'visible'
    if (hidden) setHome({ state: 'paused', reason: 'hidden' })
    else setHome({ state: 'connected', since: now() })
  })

  const codec: ExchangeCodec = {
    frames(payload) {
      const id = uid('x').slice(0, 6), size = 60
      const count = Math.max(1, Math.ceil(payload.text.length / size))
      return Array.from({ length: count }, (_, i) => `PG1:${payload.kind}:${id}:${i + 1}:${count}:${btoa(payload.text.slice(i * size, (i + 1) * size))}`)
    },
    scanner(expect): FrameScanner {
      const parts = new Map<number, string>(); let total = 0; let transfer = ''; let closed = false
      return {
        read(frame) {
          const m = /^PG1:([a-z-]+):([a-z0-9]+):(\d+):(\d+):([A-Za-z0-9+/=]+)$/.exec(frame)
          if (closed || !m || m[1] !== expect || (transfer && transfer !== m[2])) throw new Error('mixed')
          transfer = m[2]; total = Number(m[4]); parts.set(Number(m[3]), atob(m[5]))
          if (parts.size !== total) return undefined
          closed = true
          return Array.from({ length: total }, (_, i) => parts.get(i + 1) ?? '').join('')
        },
        get received() { return parts.size }, get total() { return total },
        close() { closed = true; parts.clear() },
      }
    },
  }

  const prefix: Record<Payload['kind'], string> = { 'home-pass': 'PGFAKE-pass:', 'join-code': 'PGFAKE-join:', invitation: 'PGFAKE-invite:', reply: 'PGFAKE-reply:' }
  const stripGuide = (text: string) => text.split('\n').filter(line => !line.startsWith('KithMoot private group invitation.')).join('\n').trim()

  function consent(scope: string): Promise<boolean> {
    consentCount++
    emit({ type: 'consent-needed', scope })
    return new Promise(resolve => { consentResolver = resolve })
  }

  const api: PrivateGroupsDriver = {
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    snapshot(): DriverSnapshot {
      return { home, device, groups: summaries(), keeperHere,
        invitations: Object.fromEntries([...groups].map(([k, g]) => [k, g.invitations])),
        members: Object.fromEntries([...groups].map(([k, g]) => [k, memberStates(g)])),
        historyLimited: [...groups].filter(([, g]) => g.fail).map(([k]) => k) }
    },
    open(session) { openSession = session; void openSession },
    tryNow() { if (home.state === 'unreachable' || home.state === 'limited') setHome({ state: 'connecting' }); setTimeout(() => setHome({ state: 'connected', since: now() }), 300) },
    codec() { return codec },
    checkPaste(text, expect, context): PasteCheck {
      void context
      const body = stripGuide(text)
      if (!body) return { ok: false, why: 'incomplete' }
      if (!body.startsWith('PGFAKE-')) return { ok: false, why: 'not-a-code' }
      if (!body.startsWith(prefix[expect])) return { ok: false, why: 'wrong-kind' }
      return { ok: true, text: body }
    },
    async homeBoxes(): Promise<HomeBox[]> {
      return [{ id: 'box-ash', ownerName: 'Ash', ownerIsYou: true, supportsPrivateGroups: true, keeperHere }]
    },
    async setUp(input: HomeSetupInput) {
      setDevice({ state: 'setting-up', step: 'home' })
      await new Promise(r => setTimeout(r, 350))
      if (setupFailure) { const problem = setupFailure; setupFailure = undefined; setDevice({ state: 'not-set-up' }); return { ok: false as const, problem } }
      if ('homePass' in input && !input.homePass.startsWith('PGFAKE-pass:')) { setDevice({ state: 'not-set-up' }); return { ok: false as const, problem: 'pass-used' as const } }
      setDevice({ state: 'setting-up', step: 'restore' })
      await new Promise(r => setTimeout(r, 350))
      setDevice({ state: 'setting-up', step: 'device', waiting: 'consent' })
      const approved = await consent('device credential, group signatures and home box sign-in')
      if (!approved) { setDevice({ state: 'not-set-up' }); return { ok: false as const, problem: 'stopped' as const } }
      setDevice({ state: 'setting-up', step: 'device' })
      await new Promise(r => setTimeout(r, 300))
      setDevice({ state: 'ready', credentialExpiresAt: now() + 30 * DAY })
      return { ok: true as const }
    },
    answerConsent(approved) { const r = consentResolver; consentResolver = undefined; r?.(approved) },
    renewNow() { setDevice({ state: 'ready', credentialExpiresAt: now() + 30 * DAY }) },
    async removeThisDevice() { setDevice({ state: 'not-set-up' }) },
    async devices() { return [{ id: 'this', own: true }, { id: 'phone', own: false }] },
    groupCountOnThisHome() { return groups.size },

    async create({ name }) {
      const session = uid('g-')
      groups.set(session, {
        summary: { session, name, memberCount: 1, isAdmin: true, isKeeperDevice: keeperHere, phase: 'active', sync: 'up-to-date', bindingExpiresAt: now() + 30 * DAY, renewalDue: false, unread: 0, heldCount: 0 },
        messages: [], members: [{ person: ash, name: 'Ash', isYou: true, admin: true, pending: false, removing: false }], invitations: [],
      })
      emitGroups()
      return { ok: true as const, session }
    },
    async rename(session, name) { const g = groups.get(session); if (g) { g.summary.name = name; emitGroups() } },
    async messages(session) { return [...(groups.get(session)?.messages ?? [])] },
    retryHistory(session) { const g = groups.get(session); if (g) { g.summary.sync = 'up-to-date'; emitGroups() } },
    async send(session, text) {
      const g = groups.get(session)
      const id = uid('m')
      if (!g) return { state: 'refused', reason: 'busy' }
      const message: MessageView = { id, sender: ash, person: ash, senderName: 'You', mine: true, text, at: now(), state: { state: 'sending' } }
      g.messages.push(message); refreshLast(g)
      emit({ type: 'messages', session, added: [message], changed: [] }); emitGroups()
      const forced = holdState
      setTimeout(() => {
        if (forced) changeMessage(session, id, forced)
        else if (home.state === 'unreachable') changeMessage(session, id, { state: 'held', reason: 'box-unreachable' })
        else changeMessage(session, id, { state: 'deposited' })
      }, handle.deliveryDelayMs)
      return { state: 'queued', id }
    },
    markRead(session) { const g = groups.get(session); if (g && g.summary.unread) { g.summary.unread = 0; emitGroups() } },
    people(session): PersonRef[] { return (groups.get(session)?.members ?? []).map(x => ({ person: x.person, name: x.name, isYou: x.isYou, role: x.admin ? 'admin' : 'member' })) },
    homeName() { return keeperHere ? 'your home box' : "Ash's home box" },
    async leave(session) { groups.delete(session); emitGroups() },
    async forget(session) { groups.delete(session); emitGroups() },
    async removeMember(session, person) {
      const g = groups.get(session); const target = g?.members.find(x => x.person === person)
      if (!g || !target) return
      target.removing = true; emit({ type: 'members', session, members: memberStates(g) })
      setTimeout(() => { g.members = g.members.filter(x => x.person !== person); refreshLast(g); emit({ type: 'members', session, members: memberStates(g) }); emitGroups() }, 900)
    },
    async continueRemoval(session, person) { void session; void person },
    async setAdmin(session, person, admin) {
      const g = groups.get(session); const target = g?.members.find(x => x.person === person)
      if (!g || !target) return { ok: false }
      if (!admin && g.members.filter(x => x.admin).length <= 1) return { ok: false }
      target.admin = admin; refreshLast(g); emit({ type: 'members', session, members: memberStates(g) }); emitGroups()
      return { ok: true }
    },

    startInvitation(session, label) {
      const g = groups.get(session)
      if (!g) return undefined
      const id = uid('inv-')
      const invitation: InvitationState = { id, label, leg: 1, expiresAt: now() + 24 * HOUR }
      g.invitations.push(invitation)
      emit({ type: 'invitations', session, invitations: g.invitations })
      return { id, skipHomePass: false }
    },
    async invitationPayload(id, leg) {
      for (const g of groups.values()) {
        const inv = g.invitations.find(x => x.id === id)
        if (!inv) continue
        if (leg === 'invitation') {
          const consented = await consent(`invite ${inv.label} to ${g.summary.name}`)
          if (!consented) return undefined
        }
        return { kind: leg === 'invitation' ? 'invitation' : 'home-pass', text: `${prefix[leg === 'invitation' ? 'invitation' : 'home-pass']}${id}:${'x'.repeat(40)}` }
      }
      return undefined
    },
    async submitInvitationPayload(id, leg, text) {
      void text
      let owner: FakeGroup | undefined, inv: InvitationState | undefined
      for (const g of groups.values()) { inv = g.invitations.find(x => x.id === id); if (inv) { owner = g; break } }
      if (!owner || !inv) return { ok: false as const, problem: 'expired' as const }
      if (inviteFailure) { const problem = inviteFailure; inviteFailure = undefined; return { ok: false as const, problem } }
      const session = owner.summary.session
      if (leg === 'join-code') { inv.leg = 3; emit({ type: 'invitations', session, invitations: owner.invitations }); return { ok: true as const } }
      inv.leg = 'adding'; emit({ type: 'invitations', session, invitations: owner.invitations })
      const person = key(inv.label)
      owner.members.push({ person, name: inv.label, isYou: false, admin: false, pending: true, removing: false })
      emit({ type: 'members', session, members: memberStates(owner) })
      setTimeout(() => {
        owner!.members.find(x => x.person === person)!.pending = false
        owner!.invitations = owner!.invitations.filter(x => x.id !== id); refreshLast(owner!)
        emit({ type: 'members', session, members: memberStates(owner!) })
        emit({ type: 'invitations', session, invitations: owner!.invitations }); emitGroups()
      }, 1200)
      return { ok: true as const }
    },
    async cancelInvitation(id) {
      for (const [session, g] of groups) {
        if (g.invitations.some(x => x.id === id)) { g.invitations = g.invitations.filter(x => x.id !== id); emit({ type: 'invitations', session, invitations: g.invitations }) }
      }
    },

    async joinHomePass(text) {
      if (setupFailure) { const problem = setupFailure; setupFailure = undefined; return { ok: false as const, problem } }
      return text.startsWith('PGFAKE-pass:') ? { ok: true as const } : { ok: false as const, problem: 'pass-used' as const }
    },
    async joinCode() { return { kind: 'join-code', text: `${prefix['join-code']}${uid('j')}:${'y'.repeat(40)}` } },
    async receiveInvitation(text) {
      void text
      if (receiveFailure) { const problem = receiveFailure; receiveFailure = undefined; return { ok: false as const, problem } }
      pendingReview = { inviter: inviter.key, inviterName: inviter.name, group: 'Allotment committee', memberCount: 4, digest: uid('d'),
        safety: { youSay: 'maple orbit candle', theySay: 'harbour lemon drift' } }
      return { ok: true as const, review: pendingReview }
    },
    async acceptInvitation(digest) {
      if (!pendingReview || pendingReview.digest !== digest) return { ok: false as const }
      const session = uid('g-')
      groups.set(session, {
        summary: { session, name: pendingReview.group, memberCount: pendingReview.memberCount, isAdmin: false, isKeeperDevice: false, phase: 'joining', sync: 'not-checked', bindingExpiresAt: now() + 20 * DAY, renewalDue: false, unread: 0, heldCount: 0 },
        messages: [], members: [{ person: ash, name: 'Ash', isYou: true, admin: false, pending: false, removing: false }], invitations: [],
      })
      emitGroups()
      return { ok: true as const, reply: { kind: 'reply', text: `${prefix.reply}${uid('r')}:${'z'.repeat(40)}` } }
    },
    declineInvitation() { pendingReview = undefined },
    needsHomePass() { return device.state !== 'ready' },
  }

  const fake: FakeHandle = {
    reset(scenario = 'ready') { seed(scenario); emit({ type: 'home', link: home }); emit({ type: 'device', device }); emitGroups() },
    setDevice, setHome,
    setKeeper(here) { keeperHere = here; for (const g of groups.values()) g.summary.isKeeperDevice = here; emitGroups() },
    patchGroup(session, patch) { const g = groups.get(session); if (g) { Object.assign(g.summary, patch); emitGroups() } },
    setMessageState(session, id, state) { changeMessage(session, id, state) },
    addMessage(session, partial) {
      const g = groups.get(session); if (!g) return
      const mine = partial.mine ?? false
      const message: MessageView = { id: uid('m'), sender: mine ? ash : sam, person: mine ? ash : sam, senderName: mine ? 'You' : 'Sam', mine, at: now(), state: { state: 'deposited' }, ...partial }
      g.messages.push(message); refreshLast(g)
      emit({ type: 'messages', session, added: [message], changed: [] }); emitGroups()
    },
    setMembers(session, members) {
      const g = groups.get(session); if (!g) return
      g.members = members.map(m => ({ person: m.person, name: g.members.find(x => x.person === m.person)?.name ?? 'Member', isYou: m.devices.some(d => d.own),
        admin: m.devices.some(d => d.admin), pending: m.devices.some(d => d.pending), removing: m.devices.some(d => d.removing), claimCopy: m.claimCopy, canContinueRemoval: m.canContinueRemoval }))
      emit({ type: 'members', session, members }); emitGroups()
    },
    setHistoryLimit(session) { emit({ type: 'history-limit', session }) },
    holdSends(state) { holdState = state },
    failInvite(problem) { inviteFailure = problem },
    failReceive(problem) { receiveFailure = problem },
    failSetup(problem) { setupFailure = problem },
    setInviter(next) { inviter = next },
    consentPrompts() { return consentCount },
    groups: summaries,
    sessionByName(name) { return [...groups.values()].find(g => g.summary.name === name)?.summary.session },
    get deliveryDelayMs() { return handle.deliveryDelayMs },
    set deliveryDelayMs(value: number) { handle.deliveryDelayMs = value },
  }
  window.__privateGroupsFake = fake
  void hidden
  return api
}
