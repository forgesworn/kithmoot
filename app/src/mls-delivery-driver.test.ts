import { describe, expect, it, vi } from 'vitest'
import { safetyWords, type SafetyWordsTranscript } from './mls-safety-words.js'
import type { Event } from './mls-delivery-contract.js'
import { BrowserMlsDeliveryDriver, BUSY_RETRY_MS, IDLE_POLL_MS, MAX_BACKOFF_MS, OPEN_POLL_MS, ownMessageState, persistedOrTracked, type DeliveryPort, type GroupReading, type MessageContext, type RoundReading } from './mls-delivery-driver.js'

const S = 'a'.repeat(64), OWN = 'b'.repeat(64), PEER = 'c'.repeat(64)
// The port is a fake, so the transcript's contents do not matter here.
const TRANSCRIPT = { inviterPersona: '1'.repeat(64), inviteePersona: '2'.repeat(64), joinCodeHash: '3'.repeat(64), invitationHash: '4'.repeat(64), commitment: '5'.repeat(64), nonce: '6'.repeat(64) }
const DAY = 86_400
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve() }

function harness() {
  let now = 1_000_000_000
  const timers: { at: number; run: () => void; id: number }[] = []
  let ids = 0
  const clock = {
    now: () => now,
    setTimeout: (run: () => void, ms: number) => { const id = ++ids; timers.push({ at: now + ms, run, id }); return id },
    clearTimeout: (id: unknown) => { const i = timers.findIndex(t => t.id === id); if (i >= 0) timers.splice(i, 1) },
  }
  const state = { visible: true, switchOn: true, signedIn: true, quiet: false, token: 'account-1:1' as string | undefined }
  const fences = { visible: () => state.visible, switchOn: () => state.switchOn, signedIn: () => state.signedIn, quiet: () => state.quiet, token: () => state.token }
  const listeners = new Set<() => void>()
  const visibility = { addEventListener: (_: string, fn: () => void) => { listeners.add(fn) }, removeEventListener: (_: string, fn: () => void) => { listeners.delete(fn) } } as any
  const group: GroupReading = { session: S, name: 'Allotment committee', phase: 'Active', isAdmin: true, isKeeperDevice: true,
    bindingExpiresAt: now / 1000 + 6 * DAY, updateRequired: false, compromisedHold: false,
    members: [{ leafId: OWN, identity: '1'.repeat(64), own: true, pending: false, admin: true }, { leafId: PEER, identity: '2'.repeat(64), own: false, pending: false, admin: false }],
    history: [], historyLimited: false, outbox: [] }
  const doneRound = (extra: Partial<Extract<RoundReading, { state: 'done' }>> = {}): RoundReading => ({ state: 'done', complete: true, processed: 0, limited: false, stalled: false, records: {}, ...extra })
  const cfg = { credentialExpiresAt: now / 1000 + 20 * DAY, groupsValue: [group] as GroupReading[], nextRound: [] as RoundReading[], defaultRound: doneRound() }
  const port = {
    get credentialExpiresAt() { return cfg.credentialExpiresAt }, set credentialExpiresAt(v: number) { cfg.credentialExpiresAt = v },
    get groupsValue() { return cfg.groupsValue }, set groupsValue(v: GroupReading[]) { cfg.groupsValue = v },
    get nextRound() { return cfg.nextRound },
    get defaultRound() { return cfg.defaultRound }, set defaultRound(v: RoundReading) { cfg.defaultRound = v },
    device: vi.fn(async (): Promise<any> => ({ state: 'done' as const, value: { state: 'ready' as const, credentialExpiresAt: cfg.credentialExpiresAt } })),
    groups: vi.fn(async (): Promise<any> => ({ state: 'done' as const, value: structuredClone(cfg.groupsValue) })),
    round: vi.fn(async (_session: string): Promise<any> => ({ state: 'done' as const, value: cfg.nextRound.shift() ?? cfg.defaultRound })),
    send: vi.fn(async (_s: string, _t: string, _allocated?: (operation: string) => void): Promise<any> => ({ state: 'done', value: { state: 'sent', operation: '1:' + OWN, records: ['r1'] } })),
    renew: vi.fn(async (_s: string, _i: boolean): Promise<any> => ({ state: 'done', value: { state: 'renewed', bindingExpiresAt: 0 } })),
    decideWords: vi.fn(async (_s: string, decision: 'confirmed' | 'rejected', _id?: string): Promise<any> => ({ state: 'done', value: { state: decision } })),
    deriveWords: vi.fn(async (_s: string, _t: unknown, _id?: string): Promise<any> => ({ state: 'done', value: { state: 'ready', say: 'end just whip' } })),
    invalidate: vi.fn(async () => undefined),
  } satisfies DeliveryPort & Record<string, unknown>
  const driver = new BrowserMlsDeliveryDriver(port, fences, clock, visibility)
  const events: Event[] = []
  const advance = async (ms: number) => {
    const until = now + ms
    for (;;) {
      timers.sort((a, b) => a.at - b.at)
      const due = timers[0]
      if (!due || due.at > until) break
      timers.shift(); now = Math.max(now, due.at); due.run(); await flush()
    }
    now = until; await flush()
  }
  const hide = () => { state.visible = false; for (const fn of listeners) fn() }
  const show = () => { state.visible = true; for (const fn of listeners) fn() }
  const of = <T extends Event['type']>(type: T) => events.filter((e): e is Extract<Event, { type: T }> => e.type === type)
  return { driver, port, state, timers, events, advance, hide, show, of, group, doneRound, now: () => now, start: async () => { driver.subscribe(e => events.push(structuredClone(e))); await advance(0) } }
}

describe('Private groups foreground delivery driver', () => {
  it('starts when subscribed and rounds automatically, every 30 s idle and 5 s with a conversation open', async () => {
    const h = harness()
    await h.start()
    expect(h.of('home').map(e => e.link.state)).toEqual(['paused', 'connecting', 'connected'])
    expect(h.port.round).toHaveBeenCalledTimes(1)
    await h.advance(IDLE_POLL_MS - 1); expect(h.port.round).toHaveBeenCalledTimes(1)
    await h.advance(1); expect(h.port.round).toHaveBeenCalledTimes(2)
    h.driver.open(S); await h.advance(0)
    expect(h.port.round).toHaveBeenCalledTimes(3)
    await h.advance(OPEN_POLL_MS); expect(h.port.round).toHaveBeenCalledTimes(4)
  })

  it('delivery runs only while visible: hiding stops synchronously and leaves no timer', async () => {
    const h = harness()
    await h.start()
    h.driver.open(S); await h.advance(0)
    const calls = h.port.round.mock.calls.length
    h.hide()
    // Synchronous: paused is the latest home event before any await.
    expect(h.of('home').at(-1)!.link).toEqual({ state: 'paused', reason: 'hidden' })
    expect(h.timers).toHaveLength(0)
    expect(h.port.invalidate).toHaveBeenCalled()
    await h.advance(10 * 60_000)
    expect(h.port.round).toHaveBeenCalledTimes(calls)
    expect(h.port.device).toHaveBeenCalledTimes(calls)
    h.show(); await h.advance(0)
    expect(h.port.round).toHaveBeenCalledTimes(calls + 1)
  })

  it('a hide during a round discards its late answer', async () => {
    const h = harness()
    let release!: () => void
    h.port.round.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ state: 'done', value: h.doneRound() }) }))
    h.driver.subscribe(e => h.events.push(structuredClone(e)))
    await h.advance(0)
    h.hide()
    release(); await h.advance(0)
    expect(h.of('home').at(-1)!.link).toEqual({ state: 'paused', reason: 'hidden' })
    expect(h.port.groups).toHaveBeenCalledTimes(1)
    expect(h.timers).toHaveLength(0)
  })

  it('maps each fence to its pause reason and makes no box request while paused', async () => {
    for (const [change, reason] of [
      [(s: any) => { s.quiet = true }, 'tor-only'],
      [(s: any) => { s.switchOn = false }, 'switch-off'],
      [(s: any) => { s.signedIn = false }, 'signed-out'],
      [(s: any) => { s.token = undefined }, 'signed-out'],
    ] as const) {
      const h = harness()
      change(h.state)
      await h.start()
      expect(h.of('home').at(-1)!.link).toEqual({ state: 'paused', reason })
      expect(h.port.device).not.toHaveBeenCalled()
      expect(h.timers).toHaveLength(0)
    }
    const quiet = harness(); quiet.state.quiet = true; await quiet.start()
    expect(await quiet.driver.send(S, 'hello')).toEqual({ state: 'refused', reason: 'paused-tor-only' })
    expect(quiet.port.send).not.toHaveBeenCalled()
  })

  it('an account change drops every group and late answer from the old account', async () => {
    const h = harness()
    await h.start()
    expect(h.of('groups').at(-1)!.groups).toHaveLength(1)
    h.state.token = 'account-2:2'
    h.driver.tryNow();
    expect(h.of('groups').at(-1)!.groups).toEqual([])
    expect(h.port.invalidate).toHaveBeenCalled()
    await h.advance(0)
    expect(h.of('groups').at(-1)!.groups).toHaveLength(1)
  })

  it('invalidate (lock or sign-out) stops at once and holds until resumed', async () => {
    const h = harness()
    await h.start()
    const rounds = h.port.round.mock.calls.length
    await h.driver.invalidate()
    expect(h.timers).toHaveLength(0)
    expect(h.of('groups').at(-1)!.groups).toEqual([])
    await h.advance(IDLE_POLL_MS * 3)
    expect(h.port.round).toHaveBeenCalledTimes(rounds)
    h.driver.resume(); await h.advance(0)
    expect(h.port.round).toHaveBeenCalledTimes(rounds + 1)
  })

  it('after sign-out, signing in to another account resumes delivery while the page stays visible', async () => {
    const h = harness()
    await h.start()
    const rounds = h.port.round.mock.calls.length
    h.state.signedIn = false; h.state.token = undefined
    await h.driver.invalidate()
    h.driver.resume(); await h.advance(IDLE_POLL_MS)
    expect(h.of('home').at(-1)!.link).toEqual({ state: 'paused', reason: 'signed-out' })
    expect(h.port.round).toHaveBeenCalledTimes(rounds)
    h.state.signedIn = true; h.state.token = 'account-2:3'
    h.driver.resume(); await h.advance(0)
    expect(h.port.round).toHaveBeenCalledTimes(rounds + 1)
    expect(h.of('home').at(-1)!.link.state).toBe('connected')
    await h.advance(IDLE_POLL_MS)
    expect(h.port.round).toHaveBeenCalledTimes(rounds + 2)
  })

  it('backs off to 60 s while the home box is unreachable, and Try now resets it', async () => {
    const h = harness()
    h.port.defaultRound = { state: 'unreachable' }
    await h.start()
    const first = h.of('home').at(-1)!.link
    expect(first).toMatchObject({ state: 'unreachable', nextAttemptAt: h.now() + IDLE_POLL_MS })
    await h.advance(IDLE_POLL_MS)
    expect(h.of('home').at(-1)!.link).toMatchObject({ state: 'unreachable', since: (first as any).since, nextAttemptAt: h.now() + MAX_BACKOFF_MS })
    await h.advance(MAX_BACKOFF_MS)
    expect(h.of('home').at(-1)!.link).toMatchObject({ nextAttemptAt: h.now() + MAX_BACKOFF_MS })
    h.port.defaultRound = h.doneRound()
    h.driver.tryNow(); await h.advance(0)
    expect(h.of('home').at(-1)!.link).toMatchObject({ state: 'connected' })
  })

  it('reports rate limiting and a refused device distinctly', async () => {
    const limited = harness(); limited.port.defaultRound = { state: 'limited' }; await limited.start()
    expect(limited.of('home').at(-1)!.link).toEqual({ state: 'limited', nextAttemptAt: limited.now() + MAX_BACKOFF_MS })
    const refused = harness(); refused.port.defaultRound = { state: 'refused', reason: 'credential' }; await refused.start()
    expect(refused.of('home').at(-1)!.link).toEqual({ state: 'refused', reason: 'credential' })
  })

  it('treats a busy owner as a short retry, not an unreachable box', async () => {
    const h = harness()
    h.port.round.mockResolvedValueOnce({ state: 'busy' } as any)
    await h.start()
    expect(h.of('home').map(e => e.link.state)).not.toContain('unreachable')
    await h.advance(BUSY_RETRY_MS)
    expect(h.of('home').at(-1)!.link.state).toBe('connected')
  })

  it('a matching authenticated echo shows Delivered to home box, with its evidence', async () => {
    const h = harness()
    await h.start()
    h.port.groupsValue = [{ ...h.group, history: [], outbox: ['r1'] }]
    h.port.send.mockImplementationOnce(async () => {
      const op = '1:' + OWN
      h.port.groupsValue = [{ ...h.group, history: [{ id: 'sent:' + op, direction: 'sent', leaf: OWN, text: 'Seed order is in.' }], outbox: ['r1'] }]
      return { state: 'done', value: { state: 'sent', operation: '1:' + OWN, records: ['r1'] } }
    })
    h.port.nextRound.push(h.doneRound({ records: { r1: 'held' } }))
    const sent = await h.driver.send(S, 'Seed order is in.')
    await h.advance(0)
    const id = (sent as { id: string }).id
    expect(h.of('messages').flatMap(e => e.added).find(m => m.id === id)!.state).toEqual({ state: 'sending' })
    // The box stored it and echoed this envelope's hash over the paired route.
    h.port.nextRound.push(h.doneRound({ records: { r1: 'echo' } }))
    h.port.groupsValue = [{ ...h.port.groupsValue[0], outbox: [] }]
    await h.advance(IDLE_POLL_MS)
    expect(h.of('messages').flatMap(e => e.changed).filter(c => c.id === id).at(-1)!.state).toEqual({ state: 'deposited', evidence: 'echo' })
  })

  it('a mismatched echo never shows delivered', async () => {
    const h = harness()
    await h.start()
    h.port.send.mockImplementationOnce(async () => {
      const op = '1:' + OWN
      h.port.groupsValue = [{ ...h.group, history: [{ id: 'sent:' + op, direction: 'sent', leaf: OWN, text: 'Gate code changed.' }], outbox: ['r1'] }]
      return { state: 'done', value: { state: 'sent', operation: '1:' + OWN, records: ['r1'] } }
    })
    // The message driver turns an echo naming other bytes into a refusal.
    h.port.nextRound.push(h.doneRound({ records: { r1: 'refused' } }))
    const sent = await h.driver.send(S, 'Gate code changed.')
    await h.advance(0)
    const id = (sent as { id: string }).id
    const states = () => h.of('messages').flatMap(e => [...e.added.filter(m => m.id === id).map(m => m.state), ...e.changed.filter(c => c.id === id).map(c => c.state)])
    expect(states().at(-1)).toEqual({ state: 'held', reason: 'refused' })
    // Leaving the outbox without evidence is not delivery either.
    h.port.nextRound.push(h.doneRound({ records: {} }))
    h.port.groupsValue = [{ ...h.port.groupsValue[0], outbox: [] }]
    await h.advance(IDLE_POLL_MS)
    expect(states().some(state => state?.state === 'deposited')).toBe(false)
    expect(states().at(-1)).toEqual({ state: 'held', reason: 'unknown-outcome' })
  })

  it('delivery evidence survives a restart through the persisted record ids', async () => {
    const h = harness()
    const sent = (n: number, records?: string[]) => ({ id: 'sent:' + n.toString(16).padStart(64, '0'), direction: 'sent' as const, leaf: OWN, text: 'm' + n, ...(records ? { records } : {}) })
    const pending = 'ab'.repeat(32)
    h.port.groupsValue = [{ ...h.group, outbox: [pending], history: [
      sent(1, ['0123456789abcdef', 'fedcba9876543210']), // both left the outbox: delivered on a matching echo
      sent(2, [pending.slice(0, 16)]),                   // still in the outbox
      sent(3, []),                                       // only this device: nothing was deposited
      sent(4),                                           // saved before records were kept
    ] }]
    await h.start()
    const states = Object.fromEntries(h.of('messages').flatMap(e => e.added).map(m => [m.text, m.state]))
    expect(states).toEqual({
      m1: { state: 'deposited', evidence: 'echo' },
      m2: { state: 'sending' },
      m3: { state: 'held', reason: 'unknown-outcome' },
      // Without records, something still in the outbox may be this send.
      m4: { state: 'sending' },
    })
    // A lock and unlock forgets the in-memory outcomes; the evidence stays.
    await h.driver.invalidate(); h.driver.resume(); await h.advance(0)
    expect(h.of('messages').flatMap(e => e.added).filter(m => m.text === 'm1').at(-1)!.state).toEqual({ state: 'deposited', evidence: 'echo' })
  })

  it('deposited needs evidence for every record; signed only when all are signed', () => {
    const c: MessageContext = { phase: 'active', outbox: [], quiet: false, credentialExpired: false, compromisedHold: false, updateRequired: false, consentNeeded: false, link: 'connected' }
    const tracked = (outcomes: Record<string, any>, records = ['r1', 'r2']) => ({ records, outcomes, at: 0 })
    expect(ownMessageState(tracked({ r1: 'signed', r2: 'signed' }), c, false)).toEqual({ state: 'deposited', evidence: 'signed' })
    expect(ownMessageState(tracked({ r1: 'signed', r2: 'echo' }), c, false)).toEqual({ state: 'deposited', evidence: 'echo' })
    expect(ownMessageState(tracked({ r1: 'echo', r2: 'echo' }), c, false)).toEqual({ state: 'deposited', evidence: 'echo' })
    expect(ownMessageState(tracked({ r1: 'echo', r2: 'held' }), c, false)).toEqual({ state: 'held', reason: 'unknown-outcome' })
    expect(ownMessageState(tracked({ r1: 'echo', r2: 'refused' }), c, false)).toEqual({ state: 'held', reason: 'unknown-outcome' })
    expect(ownMessageState(tracked({ r1: 'echo' }), { ...c, outbox: ['r2'] }, false)).toEqual({ state: 'sending' })
    expect(ownMessageState(tracked({}, []), c, false)).toEqual({ state: 'held', reason: 'unknown-outcome' })
    expect(ownMessageState(tracked({ r1: 'refused' }), { ...c, outbox: ['r1'] }, false)).toEqual({ state: 'held', reason: 'refused' })
    expect(ownMessageState(tracked({}), { ...c, outbox: ['r1'], link: 'unreachable' }, false)).toEqual({ state: 'held', reason: 'box-unreachable' })
    expect(ownMessageState(tracked({}), { ...c, outbox: ['r1'] }, true)).toEqual({ state: 'held', reason: 'earlier-held' })
    expect(ownMessageState(tracked({}), { ...c, outbox: ['r1'], quiet: true }, false)).toEqual({ state: 'held', reason: 'paused-tor-only' })
    expect(ownMessageState(tracked({}), { ...c, outbox: ['r1'], updateRequired: true, consentNeeded: true }, false)).toEqual({ state: 'held', reason: 'consent-needed' })
    expect(ownMessageState(tracked({}), { ...c, outbox: ['r1'] }, false)).toEqual({ state: 'sending' })
    expect(ownMessageState(undefined, { ...c, phase: 'removed' }, false)).toEqual({ state: 'failed', reason: 'removed' })
    expect(ownMessageState(undefined, { ...c, phase: 'ended' }, false)).toEqual({ state: 'failed', reason: 'group-ended' })
  })

  it('a pending join waiting for the safety words gets no rounds, so no Welcome is fetched', async () => {
    const h = harness()
    const join = { expiresAt: h.now() / 1000 + 86_400, words: 'pending' as const }
    h.port.groupsValue = [{ ...h.group, phase: 'PendingJoin', join, members: [] }]
    await h.start()
    await h.advance(IDLE_POLL_MS * 3)
    expect(h.port.round).not.toHaveBeenCalled()
    expect(h.of('groups').at(-1)!.groups[0].phase).toBe('joining')
    expect(h.of('invitations').at(-1)).toEqual({ type: 'invitations', session: S,
      invitations: [{ id: S, label: 'Allotment committee', role: 'invitee', leg: 'compare-words', expiresAt: join.expiresAt }] })
    // A press before the words exist records nothing.
    expect(await h.driver.confirmWords(S)).toEqual({ state: 'refused', reason: 'not-ready' })
    expect(await h.driver.rejectWords(S)).toEqual({ state: 'refused', reason: 'not-ready' })
    expect(h.port.decideWords).not.toHaveBeenCalled()
    // The invitation flow, which holds the reveal, derives the phrase to say.
    expect(await h.driver.prepareWords(S, TRANSCRIPT)).toEqual({ state: 'ready', say: 'end just whip' })
    expect(h.port.deriveWords).toHaveBeenCalledWith(S, TRANSCRIPT, undefined)
    expect(h.of('invitations').at(-1)!.invitations[0].words).toEqual({ say: 'end just whip' })
    expect(h.port.round).not.toHaveBeenCalled()
  })

  it('confirming the words lets the pending join run rounds and shows it as adding', async () => {
    const h = harness()
    const join = { expiresAt: h.now() / 1000 + 86_400, words: 'pending' as const }
    h.port.groupsValue = [{ ...h.group, phase: 'PendingJoin', join, members: [] }]
    await h.start()
    h.port.decideWords.mockImplementationOnce(async () => {
      h.port.groupsValue = [{ ...h.group, phase: 'PendingJoin', join: { ...join, words: 'confirmed' }, members: [] }]
      return { state: 'done', value: { state: 'confirmed' } }
    })
    await h.driver.prepareWords(S, TRANSCRIPT)
    expect(await h.driver.confirmWords(S)).toEqual({ state: 'confirmed' })
    // A second press is answered by the room, not turned into not-ready.
    expect(await h.driver.confirmWords(S)).toEqual({ state: 'confirmed' })
    expect(h.port.decideWords).toHaveBeenCalledTimes(2)
    expect(h.port.decideWords).toHaveBeenCalledWith(S, 'confirmed', undefined)
    expect(h.of('invitations').at(-1)!.invitations[0].leg).toBe('adding')
    await h.advance(0)
    expect(h.port.round).toHaveBeenCalledWith(S)
    // Welcome adopted: the group is active and the invitation is done.
    h.port.groupsValue = [{ ...h.group }]
    await h.advance(IDLE_POLL_MS)
    expect(h.of('invitations').at(-1)!.invitations[0].leg).toBe('done')
    expect(h.of('groups').at(-1)!.groups[0].phase).toBe('active')
  })

  it('rejecting the words abandons the pending join: mismatch, then the group is gone', async () => {
    const h = harness()
    const join = { expiresAt: h.now() / 1000 + 86_400, words: 'pending' as const }
    h.port.groupsValue = [{ ...h.group, phase: 'PendingJoin', join, members: [] }]
    await h.start()
    h.port.decideWords.mockImplementationOnce(async () => {
      h.port.groupsValue = [] // the port no longer lists a rejected join
      return { state: 'done', value: { state: 'rejected' } }
    })
    await h.driver.prepareWords(S, TRANSCRIPT)
    expect(await h.driver.rejectWords(S)).toEqual({ state: 'rejected' })
    expect(h.of('invitations').at(-1)!.invitations[0]).toMatchObject({ leg: 'compare-words', error: 'mismatch' })
    await h.advance(0)
    expect(h.of('groups').at(-1)!.groups).toEqual([])
    expect(h.port.round).not.toHaveBeenCalled()
  })

  it('passes the inviter\'s invitation id through and reports a repeated decision', async () => {
    const h = harness()
    await h.start()
    const invitation = 'f'.repeat(64)
    expect(await h.driver.confirmWords(S, invitation)).toEqual({ state: 'refused', reason: 'not-ready' })
    await h.driver.prepareWords(S, TRANSCRIPT, invitation)
    expect(h.port.deriveWords).toHaveBeenCalledWith(S, TRANSCRIPT, invitation)
    // Words for one invitation do not make another ready.
    expect(await h.driver.confirmWords(S, 'e'.repeat(64))).toEqual({ state: 'refused', reason: 'not-ready' })
    h.port.decideWords.mockResolvedValueOnce({ state: 'done', value: { state: 'refused', reason: 'already-decided' } })
    expect(await h.driver.confirmWords(S, invitation)).toEqual({ state: 'refused', reason: 'already-decided' })
    expect(h.port.decideWords).toHaveBeenCalledWith(S, 'confirmed', invitation)
    h.hide()
    expect(await h.driver.rejectWords(S, invitation)).toEqual({ state: 'refused', reason: 'busy' })
  })

  it('a lock forgets derived words: the answer is not-ready until derived again', async () => {
    const h = harness()
    await h.start()
    await h.driver.prepareWords(S, TRANSCRIPT)
    await h.driver.invalidate(); h.driver.resume(); await h.advance(0)
    expect(await h.driver.confirmWords(S)).toEqual({ state: 'refused', reason: 'not-ready' })
    expect(h.port.decideWords).not.toHaveBeenCalled()
  })

  it('passes a refusal from the engine side through, and refuses words that do not open', async () => {
    const h = harness()
    await h.start()
    await h.driver.prepareWords(S, TRANSCRIPT)
    h.port.decideWords.mockResolvedValueOnce({ state: 'done', value: { state: 'refused', reason: 'not-ready' } })
    expect(await h.driver.confirmWords(S)).toEqual({ state: 'refused', reason: 'not-ready' })
    h.port.deriveWords.mockResolvedValueOnce({ state: 'done', value: { state: 'refused', reason: 'mismatch' } })
    expect(await h.driver.prepareWords('d'.repeat(64), TRANSCRIPT)).toEqual({ state: 'refused', reason: 'mismatch' })
    expect(await h.driver.confirmWords('d'.repeat(64))).toEqual({ state: 'refused', reason: 'not-ready' })
  })

  it('a quiet call starting pauses delivery at once, and ending it resumes without an extra round otherwise', async () => {
    const h = harness()
    await h.start()
    const rounds = h.port.round.mock.calls.length
    // Re-checking with nothing changed forces no round.
    h.driver.recheck(); await h.advance(0)
    expect(h.port.round).toHaveBeenCalledTimes(rounds)
    h.state.quiet = true; h.driver.recheck()
    expect(h.of('home').at(-1)!.link).toEqual({ state: 'paused', reason: 'tor-only' })
    expect(h.timers).toHaveLength(0)
    await h.advance(IDLE_POLL_MS * 2)
    expect(h.port.round).toHaveBeenCalledTimes(rounds)
    h.state.quiet = false; h.driver.recheck(); await h.advance(0)
    expect(h.port.round).toHaveBeenCalledTimes(rounds + 1)
    expect(h.of('home').at(-1)!.link.state).toBe('connected')
  })

  it('no empty claim before the first complete fetch', async () => {
    const h = harness()
    h.port.nextRound.push(h.doneRound({ complete: false, stalled: true }))
    await h.start()
    const syncs = h.of('groups').map(e => e.groups[0]?.sync).filter(Boolean)
    expect(syncs).not.toContain('up-to-date')
    expect(syncs.at(-1)).toBe('partial')
    await h.advance(MAX_BACKOFF_MS)
    expect(h.of('groups').at(-1)!.groups[0].sync).toBe('up-to-date')
  })

  it('keeps catching up immediately while records arrive, within a bound', async () => {
    const h = harness()
    h.port.defaultRound = h.doneRound({ complete: false, processed: 3 })
    await h.start()
    await h.advance(0)
    expect(h.port.round.mock.calls.length).toBeGreaterThanOrEqual(5)
    expect(h.port.round.mock.calls.length).toBeLessThanOrEqual(6)
    expect(h.of('groups').at(-1)!.groups[0].sync).toBe('catching-up')
  })

  it('deduplicates messages by id across rounds', async () => {
    const h = harness()
    h.port.groupsValue = [{ ...h.group, history: [{ id: 'received:' + 'd'.repeat(64), direction: 'received', leaf: PEER, text: 'hello' }] }]
    await h.start()
    await h.advance(IDLE_POLL_MS)
    await h.advance(IDLE_POLL_MS)
    expect(h.of('messages').flatMap(e => e.added).map(m => m.id)).toEqual(['received:' + 'd'.repeat(64)])
    const summary = h.of('groups').at(-1)!.groups[0]
    expect(summary).toMatchObject({ memberCount: 2, phase: 'active', last: { sender: PEER, mine: false, text: 'hello' } })
    expect(h.of('members').at(-1)!.members.map(m => m.devices.map(d => d.admin))).toEqual([[true], [false]])
  })

  it('emits consent-needed once per scope and never prompts from an automatic round', async () => {
    const h = harness()
    h.port.defaultRound = { state: 'consent-needed', scope: 'signBoxRequestV1/1' }
    await h.start()
    await h.advance(IDLE_POLL_MS * 2)
    expect(h.of('consent-needed')).toEqual([{ type: 'consent-needed', scope: 'signBoxRequestV1/1' }])
  })
})

describe('foreground renewal (E8)', () => {
  it('renews a binding due within 4 days without prompting, at most hourly, and Renew now asks interactively', async () => {
    const h = harness()
    h.port.groupsValue = [{ ...h.group, bindingExpiresAt: h.now() / 1000 + 2 * DAY }]
    h.port.renew.mockResolvedValue({ state: 'done', value: { state: 'consent-needed', scope: 'signLeafBindingV1/1' } })
    await h.start()
    expect(h.port.renew).toHaveBeenCalledWith(S, false)
    await h.advance(IDLE_POLL_MS)
    expect(h.port.renew).toHaveBeenCalledTimes(1)
    expect(h.of('consent-needed')).toHaveLength(1)
    expect(h.of('groups').at(-1)!.groups[0].renewalDue).toBe(true)
    h.driver.renewNow(); await h.advance(0)
    expect(h.port.renew).toHaveBeenLastCalledWith(S, true)
    await h.advance(60 * 60_000)
    expect(h.port.renew).toHaveBeenLastCalledWith(S, false)
  })

  it('renews when the engine requires an Update before sending', async () => {
    const h = harness()
    h.port.groupsValue = [{ ...h.group, updateRequired: true }]
    await h.start()
    expect(h.port.renew).toHaveBeenCalledWith(S, false)
  })

  it('reports the device credential as renewal-due within 3 days and expired after, holding sends', async () => {
    const h = harness()
    h.port.credentialExpiresAt = h.now() / 1000 + 2 * DAY
    await h.start()
    expect(h.of('device').at(-1)!.device).toEqual({ state: 'renewal-due', at: h.port.credentialExpiresAt })
    const expired = harness()
    expired.port.device.mockResolvedValue({ state: 'done', value: { state: 'expired' } } as any)
    await expired.start()
    expect(expired.of('device').at(-1)!.device).toEqual({ state: 'expired' })
    expect(expired.port.round).not.toHaveBeenCalled()
  })

  it('pauses as not set up without polling', async () => {
    const h = harness()
    h.port.device.mockResolvedValue({ state: 'done', value: { state: 'not-set-up' } } as any)
    await h.start()
    expect(h.of('home').at(-1)!.link).toEqual({ state: 'paused', reason: 'not-set-up' })
    expect(h.timers).toHaveLength(0)
  })
})

describe('Paired private invitation transfer', () => {
  const persona = '22'.repeat(32), inviter = '11'.repeat(32)
  const device = '88'.repeat(32), rendezvous = '99'.repeat(32), leafHome = '77'.repeat(32)
  const invitationId = '44'.repeat(32)
  function side() {
    const h = harness()
    const signedContext = { inviterPersona: inviter, joinerPersona: persona, joinerDevice: device, joinerRz: rendezvous,
      joinerHome: leafHome, groupHome: leafHome, returnRoute: { type: 'PrivateOob' }, invitationId, expiresAt: Math.floor(Date.now() / 1000) + 7200 }
    const actions: string[] = []
    function answer(value: unknown) { return { state: 'done' as const, value: { state: 'active', value } } }
    const invitation: NonNullable<DeliveryPort['invitation']> = async (route, action) => {
      expect(route).toBe('home')
      actions.push(action.type)
      switch (action.type) {
        case 'join-target': return answer({ target: { persona, device, rendezvous, leafHome } })
        case 'issue':
          expect(action.target).toEqual({ persona, device, rendezvous, leafHome, expiresAt: signedContext.expiresAt })
          return answer({ signedContext, session: S, invitationId, authorization: Uint8Array.of(1, 2, 3) })
        case 'accept':
          expect(action.expectedInviterPersona).toEqual(inviter)
          expect(action.authorization).toEqual(Uint8Array.of(1, 2, 3))
          return answer({ signedContext, session: S, response: { envelope: Uint8Array.of(4, 5, 6) } })
        case 'record': case 'registration-request': case 'add':
          expect(action.authorization).toEqual(Uint8Array.of(1, 2, 3))
          expect(action.envelope).toEqual(Uint8Array.of(4, 5, 6))
          if (action.type === 'add') expect(action.receipt).toEqual(Uint8Array.of(7))
          return answer({ registrationRequest: Uint8Array.of(8) })
        case 'register-package':
          expect(action.request).toEqual(Uint8Array.of(8))
          return answer({ registrationReceipt: Uint8Array.of(7) })
        default: throw Error('Unexpected call')
      }
    }
    Object.assign(h.port, { invitation })
    h.port.deriveWords.mockImplementation(async (_s, t, id) =>
      ({ state: 'done', value: { state: 'ready', say: safetyWords(t as SafetyWordsTranscript)[id ? 'inviter' : 'invitee'] } }))
    return { ...h, signedContext, actions }
  }
  const prepare = async () => {
    vi.stubEnv('VITE_MLS_INVITATION_PROFILE', 'admin2')
    const a = side(), b = side()
    await a.start(); await b.start()
    const host = a.driver.pairedInvitation('home')!, guest = b.driver.pairedInvitation('home')!
    const join = await guest.joinCode()
    const invite = await host.issue(S, join.text, a.signedContext.expiresAt)
    const reply = await guest.accept(invite.text, inviter, 'Allotment')
    return { a, b, host, guest, reply }
  }

  it('requires confirmation and separate storage approval on the paired route before adding', async () => {
    try {
      const { host, guest, reply, a } = await prepare()
      await host.record(reply.text)
      await expect(host.registerAndAdd()).rejects.toThrow()
      const other = await guest.compare()
      await host.compare()
      await host.decide(other.say)
      await host.registerAndAdd()
      expect(a.actions).toEqual(['issue', 'record', 'registration-request', 'register-package', 'add'])
      await expect(host.registerAndAdd()).rejects.toThrow()
    } finally { vi.unstubAllEnvs() }
  })

  it('uses the witnessed reply, both spoken decisions and the original bytes in their proper order', async () => {
    try {
      const { a, b, host, guest, reply } = await prepare()
      await expect(host.compare()).rejects.toThrow()
      const scan = host.codec().scanner('reply')
      const code = scan.read(guest.codec().frames(reply)[0])!
      expect(host.checkPaste(code, 'reply')).toEqual({ ok: true, text: reply.text })
      await host.record(code)
      await expect(host.registrationRequest()).rejects.toThrow()
      await expect(host.decide('anything')).rejects.toThrow()
      const first = await host.compare(), second = await guest.compare()
      await expect(host.decide(first.say)).rejects.toThrow()
      expect(a.port.decideWords).not.toHaveBeenCalled()
      await expect(host.add(Uint8Array.of(7))).rejects.toThrow()
      expect(await guest.decide(first.say)).toBe('confirmed')
      expect(await host.decide(second.say)).toBe('confirmed')
      expect(b.port.decideWords).toHaveBeenCalledWith(S, 'confirmed', undefined)
      expect(a.port.decideWords).toHaveBeenCalledWith(S, 'confirmed', invitationId)
      expect(await host.registrationRequest()).toEqual(Uint8Array.of(8))
      await host.add(Uint8Array.of(7))
      expect(a.actions).toEqual(['issue', 'record', 'registration-request', 'add'])
      expect(b.actions).toEqual(['join-target', 'accept'])
      await expect(host.add(Uint8Array.of(7))).rejects.toThrow()
    } finally { vi.unstubAllEnvs() }
  })
  it('withholds the decision across invalidation, a new attempt or a paused device', async () => {
    try {
      const { a, b, host, guest, reply } = await prepare()
      await host.record(reply.text)
      const reading = await guest.compare()
      await host.compare()
      b.hide()
      await expect(guest.compare()).rejects.toThrow()
      a.state.token = 'account-2:2'
      await expect(host.decide(reading.say)).rejects.toThrow()
      expect(a.port.decideWords).not.toHaveBeenCalled()
      const next = a.driver.pairedInvitation('home')!
      const later = a.driver.pairedInvitation('home')!
      await expect(next.joinCode()).rejects.toThrow()
      await a.driver.invalidate()
      await expect(later.joinCode()).rejects.toThrow()
      a.state.switchOn = false
      expect(a.driver.pairedInvitation('home')).toBeUndefined()
    } finally { vi.unstubAllEnvs() }
  })
  it('makes explicit refusal final and does not expose the driver under a standard profile', async () => {
    try {
      const { a, host, guest, reply } = await prepare()
      await host.record(reply.text)
      await host.compare()
      const reading = await guest.compare()
      expect(await host.decide(null)).toEqual('rejected')
      await expect(host.decide(reading.say)).rejects.toThrow()
      await expect(host.registrationRequest()).rejects.toThrow()
      expect(a.actions).toEqual(['issue', 'record'])
      vi.stubEnv('VITE_MLS_INVITATION_PROFILE', 'disabled')
      expect(a.driver.pairedInvitation('home')).toBeUndefined()
    } finally { vi.unstubAllEnvs() }
  })
})

describe('Private group screen state', () => {
  it('gives the invitation action the owner between polls, then resumes delivery', async () => {
    const h = harness()
    let release!: () => void
    h.port.round.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ state: 'done', value: h.doneRound() }) }))
    await h.start()
    let finish!: () => void
    const action = vi.fn(() => new Promise<void>(resolve => { finish = resolve }))
    const result = h.driver.interact(action)
    await h.advance(0)
    expect(action).not.toHaveBeenCalled()
    release()
    await h.advance(0)
    expect(action).toHaveBeenCalledOnce()
    h.driver.tryNow()
    await h.advance(IDLE_POLL_MS)
    expect(h.port.round).toHaveBeenCalledOnce()
    finish()
    await result
    await h.advance(0)
    expect(h.port.round).toHaveBeenCalledTimes(2)
  })

  it('never starts an action held behind a delivery round after the switch goes off', async () => {
    const h = harness()
    let release!: () => void
    h.port.round.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ state: 'done', value: h.doneRound() }) }))
    await h.start()
    const action = vi.fn(async () => {})
    const result = h.driver.interact(action)
    h.state.switchOn = false
    h.driver.recheck()
    release()
    await expect(result).rejects.toThrow()
    expect(action).not.toHaveBeenCalled()
    expect(h.timers).toHaveLength(0)
  })

  it('replays only the retained window to a late screen and drops the old account synchronously', async () => {
    const h = harness()
    const received = (id: string) => ({ id, leaf: PEER, direction: 'received' as const, text: id })
    h.group.history.push(received('first'), received('second'))
    await h.start()
    h.group.history.splice(0, 1)
    h.group.history.push(received('third'))
    h.driver.tryNow()
    await h.advance(0)
    h.events.length = 0
    h.driver.open(S)
    expect(h.of('messages').at(-1)?.added.map(m => m.id)).toEqual(['second', 'third'])
    expect(h.driver.currentMessages(S).map(m => m.id)).toEqual(['second', 'third'])
    h.state.token = 'another'
    expect(h.driver.currentMessages(S)).toEqual([])
    expect(h.driver.currentMembers(S)).toEqual([])
    expect(h.driver.currentGroups()).toEqual([])
  })
})

it('tracks the generation-bound ID returned by the witnessed send', async () => {
  const h = harness()
  await h.start()
  const operation = '37:' + OWN
  h.port.send.mockResolvedValueOnce({ state: 'done', value: { state: 'sent', operation, records: ['r1'] } })
  expect(await h.driver.send(S, 'Seed order')).toEqual({ state: 'queued', id: 'sent:' + operation })
  expect(h.port.send).toHaveBeenCalledWith(S, 'Seed order', expect.any(Function))
})

it('keeps a completed send queued if the tab becomes hidden before the answer arrives', async () => {
  const h = harness()
  await h.start()
  const operation = '12:' + OWN
  h.port.send.mockImplementationOnce(async () => {
    h.hide()
    return { state: 'done', value: { state: 'sent', operation, records: [OWN] } }
  })
  expect(await h.driver.send(S, 'Draft')).toEqual({ state: 'queued', id: 'sent:' + operation })
  expect(h.timers).toHaveLength(0)
})

it('uses a witnessed outbox transition from another tab without losing a refusal or inventing evidence', () => {
  const c: MessageContext = { phase: 'active', outbox: [], quiet: false, credentialExpired: false, compromisedHold: false, updateRequired: false, consentNeeded: false, link: 'connected' }
  const tracked = { records: [OWN], outcomes: {}, at: 0 }
  const saved = [OWN.slice(0, 16)]
  const echo = { state: 'deposited', evidence: 'echo' }
  expect(persistedOrTracked(tracked, saved, c, false)).toEqual(echo)
  expect(persistedOrTracked({ ...tracked, outcomes: { [OWN]: 'held' } }, saved, c, false)).toEqual(echo)
  expect(persistedOrTracked({ ...tracked, outcomes: { [OWN]: 'refused' } }, saved, c, false).state).toBe('held')
  expect(persistedOrTracked(tracked, [PEER.slice(0, 16)], c, false).state).toBe('held')
  expect(persistedOrTracked(tracked, undefined, c, false).state).toBe('held')
  expect(persistedOrTracked(tracked, saved, { ...c, outbox: [OWN] }, false).state).toBe('sending')
})

it('distinguishes a lost reply after allocation from a definitely unstarted send', async () => {
  const h = harness()
  await h.start()
  h.port.send.mockResolvedValueOnce({ state: 'interrupted' })
  expect(await h.driver.send(S, 'Before')).toEqual({ state: 'refused', reason: 'busy' })
  const operation = '12:' + OWN
  h.port.send.mockImplementationOnce(async (_s, _t, allocated) => {
    allocated!(operation)
    return { state: 'interrupted' }
  })
  expect(await h.driver.send(S, 'After')).toEqual({ state: 'checking', id: 'sent:' + operation })
  await h.advance(0)
  expect(h.port.send).toHaveBeenCalledTimes(2)
})
