import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  COUNTDOWN_SECONDS, QUIET_MS, RETRY_AFTER_REFUSAL_MS, SNOOZE_MS, SOAK_MS,
  automaticBlockReason, countdownBlockReason, createAutoApply, inputActive, mayApplyAutomatically, parseBuildTime, readPolicy, snoozeStore,
  type AutoApply, type AutomaticFacts, type CountdownView, type UpdatePolicy,
} from './auto-update.js'

const idle: AutomaticFacts = {
  manualBlock: undefined, recording: false, voiceNote: false, ringing: false, modalOpen: false, signInBusy: false,
  joinBusy: false, editableFocused: false, msSinceInput: QUIET_MS + 1, draftAnywhere: false, identityRestores: true,
  signerSilent: false, roomOpen: true, roomReopens: true,
}

describe('what stops an automatic update', () => {
  it('lets an idle page through', () => {
    expect(automaticBlockReason(idle)).toBeUndefined()
    expect(automaticBlockReason({ ...idle, msSinceInput: QUIET_MS })).toBeUndefined()
    expect(automaticBlockReason({ ...idle, roomOpen: false, roomReopens: false })).toBeUndefined()
  })

  const blockers: Array<[string, Partial<AutomaticFacts>]> = [
    ['the manual gate (unsent work, board edits, a call, an action, a room being deleted)', { manualBlock: 'Finish the current action' }],
    ['a recording running or unsaved', { recording: true }],
    ['a voice note', { voiceNote: true }],
    ['a ringing call', { ringing: true }],
    ['an open modal dialog', { modalOpen: true }],
    ['a sign-in in progress', { signInBusy: true }],
    ['a join in progress', { joinBusy: true }],
    ['a focused editable element', { editableFocused: true }],
    ['input in the last minute', { msSinceInput: QUIET_MS - 1 }],
    ['no known input time', { msSinceInput: Number.NaN }],
    ['a non-empty draft in any room, saved or not', { draftAnywhere: true }],
    ['a pasted key that a reload would lose', { identityRestores: false }],
    ['a remote signer that has not answered', { signerSilent: true }],
    ['an open room that would not reopen by itself', { roomOpen: true, roomReopens: false }],
  ]
  it.each(blockers)('waits for %s', (_name, change) => {
    expect(automaticBlockReason({ ...idle, ...change })).toBeTypeOf('string')
  })
})

describe('what the build says about applying', () => {
  it('reads only a full UTC time', () => {
    expect(parseBuildTime('2026-12-18T09:30:00Z')).toBe(Date.UTC(2026, 11, 18, 9, 30))
    expect(parseBuildTime('2026-12-18T09:30:00.250Z')).toBe(Date.UTC(2026, 11, 18, 9, 30, 0, 250))
    for (const bad of ['2026-12-18', '2026-12-18T09:30:00', '2026-12-18T09:30:00+01:00', '2026-02-30T00:00:00Z', 1, null, undefined]) {
      expect(parseBuildTime(bad)).toBeUndefined()
    }
  })

  it('only the boolean true switches it on, and the time must be a day old', () => {
    const built = Date.UTC(2026, 11, 18, 9, 30)
    expect(readPolicy({ applyWhenIdle: 'true', builtAt: '2026-12-18T09:30:00Z' })).toEqual({ applyWhenIdle: false, builtAtMs: built })
    expect(readPolicy({ builtAt: '2026-12-18T09:30:00Z' })?.applyWhenIdle).toBe(false)
    expect(readPolicy(undefined)).toBeUndefined()
    const on: UpdatePolicy = { applyWhenIdle: true, builtAtMs: built }
    expect(mayApplyAutomatically(on, built + SOAK_MS)).toBe(true)
    expect(mayApplyAutomatically(on, built + SOAK_MS - 1)).toBe(false)
    expect(mayApplyAutomatically(on, built - 1)).toBe(false)
    expect(mayApplyAutomatically({ applyWhenIdle: false, builtAtMs: built }, built + 9 * SOAK_MS)).toBe(false)
    expect(mayApplyAutomatically({ applyWhenIdle: true, builtAtMs: undefined }, built + 9 * SOAK_MS)).toBe(false)
    expect(mayApplyAutomatically(undefined, built + 9 * SOAK_MS)).toBe(false)
  })
})

describe('the countdown', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-20T12:00:00Z')) })
  afterEach(() => { vi.useRealTimers() })

  const oldBuild: UpdatePolicy = { applyWhenIdle: true, builtAtMs: Date.UTC(2026, 11, 18, 9, 30) }

  interface Tab { apply: AutoApply; facts: AutomaticFacts; views: CountdownView[]; reloads: number; activations: number }
  function tab(shared = { snoozedUntil: 0 }, extra: Partial<{
    policy: UpdatePolicy | undefined; signerAnswers: boolean; peers: () => Tab[]; activate: () => Promise<boolean>; visible: boolean; preflight: () => Promise<'ok' | 'later' | 'never'>
  }> = {}): Tab {
    const t: Tab = { facts: { ...idle }, views: [], reloads: 0, activations: 0, apply: undefined as unknown as AutoApply }
    t.apply = createAutoApply({
      policy: async () => ('policy' in extra ? extra.policy : oldBuild),
      block: () => automaticBlockReason(t.facts),
      blockWhileCounting: () => countdownBlockReason(t.facts),
      inputPause: () => inputActive(t.facts),
      preflight: extra.preflight,
      signerAnswers: async () => extra.signerAnswers ?? true,
      activateIfAllIdle: extra.activate ?? (async () => {
        // The waiting worker asks every window, this one included.
        const all = [t, ...(extra.peers?.() ?? [])]
        if (!all.every(other => { const answer = other.apply.idleForProbe(); return answer.idle && !answer.snoozed })) return false
        t.activations++
        return true
      }),
      reload: () => { t.reloads++ },
      render: view => t.views.push(view),
      visible: () => extra.visible ?? true,
      snooze: { get: () => shared.snoozedUntil, set: until => { shared.snoozedUntil = until } },
    })
    return t
  }
  const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve() }
  const run = async (seconds: number) => { for (let i = 0; i < seconds; i++) { await vi.advanceTimersByTimeAsync(1000) } await flush() }

  it('counts 10 seconds, looks again, activates once everything is idle and reloads', async () => {
    const t = tab()
    t.apply.ready('release-1')
    t.apply.consider()
    await flush()
    expect(t.views[0]).toEqual({ kind: 'counting', seconds: COUNTDOWN_SECONDS, paused: false })
    await run(COUNTDOWN_SECONDS - 1)
    expect(t.reloads).toBe(0)
    await run(1)
    expect(t.views.at(-1)).toEqual({ kind: 'applying' })
    expect(t.activations).toBe(1)
    expect(t.reloads).toBe(1)
  })

  it.each(blockersAtTheLastSecond())('a blocker (%s) appearing one second before the end stops the countdown', async (_name, change) => {
    const t = tab()
    t.apply.ready('release-1')
    t.apply.consider()
    await flush()
    await run(COUNTDOWN_SECONDS - 2)
    Object.assign(t.facts, change)
    await run(5)
    expect(t.views.at(-1)).toEqual({ kind: 'off' })
    expect(t.activations).toBe(0)
    expect(t.reloads).toBe(0)
  })

  it('a blocker appearing while the final checks run stops the activation', async () => {
    const t = tab(undefined, { signerAnswers: false })
    t.apply.ready('release-1')
    t.apply.consider()
    await flush()
    await run(COUNTDOWN_SECONDS)
    expect(t.activations).toBe(0)
    expect(t.reloads).toBe(0)
    expect(t.views.at(-1)).toEqual({ kind: 'off' })
  })

  it('Cancel holds it off for an hour in every tab, then it counts again', async () => {
    const shared = { snoozedUntil: 0 }
    const a = tab(shared)
    const b = tab(shared)
    a.apply.ready('release-1'); b.apply.ready('release-1')
    a.apply.consider()
    await flush()
    a.apply.cancel()
    expect(shared.snoozedUntil).toBe(Date.now() + SNOOZE_MS)
    expect(a.views.at(-1)).toEqual({ kind: 'off' })
    b.apply.consider()
    await flush()
    expect(b.views).toEqual([])
    await vi.advanceTimersByTimeAsync(SNOOZE_MS - 1)
    a.apply.consider(); b.apply.consider()
    await flush()
    expect(a.views.filter(view => view.kind === 'counting')).toHaveLength(1)
    expect(b.views).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    b.apply.consider()
    await flush()
    expect(b.views[0]).toEqual({ kind: 'counting', seconds: COUNTDOWN_SECONDS, paused: false })
  })

  it('does not activate while another tab holds a draft, or is snoozed, and asks again a minute later', async () => {
    const other = tab()
    other.facts.draftAnywhere = true
    const t = tab(undefined, { peers: () => [other] })
    t.apply.ready('release-1')
    t.apply.consider()
    await flush()
    await run(COUNTDOWN_SECONDS)
    expect(t.activations).toBe(0)
    expect(t.reloads).toBe(0)
    t.apply.consider()
    await flush()
    expect(t.views.at(-1)).toEqual({ kind: 'off' })
    other.facts.draftAnywhere = false
    await vi.advanceTimersByTimeAsync(RETRY_AFTER_REFUSAL_MS)
    t.apply.consider()
    await flush()
    await run(COUNTDOWN_SECONDS)
    expect(t.activations).toBe(1)
    expect(t.reloads).toBe(1)
  })

  it('a probe answers snoozed when any tab snoozed', () => {
    const shared = { snoozedUntil: Date.now() + 1000 }
    expect(tab(shared).apply.idleForProbe()).toEqual({ idle: true, snoozed: true })
  })

  it('makes one automatic attempt per release per launch, and a newer release gets its own', async () => {
    const t = tab(undefined, { activate: async () => { throw new Error('activation failed') } })
    t.apply.ready('release-1')
    t.apply.consider()
    await flush()
    await run(COUNTDOWN_SECONDS)
    expect(t.reloads).toBe(0)
    expect(t.views.at(-1)).toEqual({ kind: 'off' })
    const countdowns = () => t.views.filter(view => view.kind === 'counting' && view.seconds === COUNTDOWN_SECONDS && !view.paused).length
    expect(countdowns()).toBe(1)
    await vi.advanceTimersByTimeAsync(10 * RETRY_AFTER_REFUSAL_MS)
    t.apply.consider()
    await flush()
    expect(countdowns()).toBe(1)
    t.apply.ready('release-2')
    t.apply.consider()
    await flush()
    expect(countdowns()).toBe(2)
  })

  it('the notice only, with no countdown, when the build is not marked, is a day too young, or the window is hidden', async () => {
    const off = tab(undefined, { policy: { applyWhenIdle: false, builtAtMs: oldBuild.builtAtMs } })
    off.apply.ready('release-1'); off.apply.consider(); await flush()
    const young = tab(undefined, { policy: { applyWhenIdle: true, builtAtMs: Date.now() - SOAK_MS + 1 } })
    young.apply.ready('release-1'); young.apply.consider(); await flush()
    const noPolicy = tab(undefined, { policy: undefined })
    noPolicy.apply.ready('release-1'); noPolicy.apply.consider(); await flush()
    const hidden = tab(undefined, { visible: false })
    hidden.apply.ready('release-1'); hidden.apply.consider(); await flush()
    for (const view of [off, young, noPolicy, hidden]) {
      await run(COUNTDOWN_SECONDS + 1)
      expect(view.views).toEqual([])
      expect(view.reloads).toBe(0)
    }
  })

  it('input holds the countdown where it is, with Cancel still there, and it carries on when the person stops', async () => {
    const t = tab()
    t.apply.ready('release-1')
    t.apply.consider()
    await flush()
    await run(4)
    expect(t.views.at(-1)).toMatchObject({ kind: 'counting', seconds: COUNTDOWN_SECONDS - 4, paused: false })
    // A key press, then a focused text field: held, not ended.
    t.facts.msSinceInput = 500
    await run(30)
    expect(t.views.at(-1)).toEqual({ kind: 'counting', seconds: COUNTDOWN_SECONDS - 4, paused: true })
    expect(t.views.some(view => view.kind === 'off')).toBe(false)
    t.facts.msSinceInput = QUIET_MS + 1
    t.facts.editableFocused = true
    await run(30)
    expect(t.views.at(-1)).toEqual({ kind: 'counting', seconds: COUNTDOWN_SECONDS - 4, paused: true })
    expect(t.reloads).toBe(0)
    // Hands off. The count resumes from where it stopped, and the final look wants a quiet minute.
    t.facts.editableFocused = false
    await run(COUNTDOWN_SECONDS - 5)
    expect(t.reloads).toBe(0)
    await run(1)
    expect(t.activations).toBe(1)
    expect(t.reloads).toBe(1)
  })

  it('input just before the end sends it back to the notice rather than applying', async () => {
    const t = tab()
    t.apply.ready('release-1')
    t.apply.consider()
    await flush()
    await run(COUNTDOWN_SECONDS - 1)
    // Input arrived and went quiet again, but not for a whole minute.
    t.facts.msSinceInput = 10_000
    await run(2)
    expect(t.activations).toBe(0)
    expect(t.reloads).toBe(0)
    expect(t.views.at(-1)).toEqual({ kind: 'off' })
  })

  it('asks the main process before counting, and leaves the release on the notice when it says never', async () => {
    const answers: Array<'ok' | 'later' | 'never'> = ['later', 'ok']
    const t = tab(undefined, { preflight: async () => answers.shift() ?? 'never' })
    t.apply.ready('release-1')
    t.apply.consider()
    await flush()
    expect(t.views).toEqual([])
    t.apply.consider()
    await flush()
    expect(t.views).toEqual([])
    await vi.advanceTimersByTimeAsync(RETRY_AFTER_REFUSAL_MS)
    t.apply.consider()
    await flush()
    expect(t.views[0]).toEqual({ kind: 'counting', seconds: COUNTDOWN_SECONDS, paused: false })
    const never = tab(undefined, { preflight: async () => 'never' })
    never.apply.ready('release-1')
    never.apply.consider()
    await flush()
    await vi.advanceTimersByTimeAsync(10 * RETRY_AFTER_REFUSAL_MS)
    never.apply.consider()
    await flush()
    expect(never.views).toEqual([])
  })

  it('does not start while anything is in the way', async () => {
    const t = tab()
    t.facts.draftAnywhere = true
    t.apply.ready('release-1')
    t.apply.consider()
    await flush()
    t.apply.consider()
    await flush()
    expect(t.views).toEqual([])
  })
})

function blockersAtTheLastSecond(): Array<[string, Partial<AutomaticFacts>]> {
  return [
    ['a recording', { recording: true }], ['a voice note', { voiceNote: true }], ['a ringing call', { ringing: true }],
    ['a modal', { modalOpen: true }], ['sign-in', { signInBusy: true }], ['a join', { joinBusy: true }],
    ['a draft', { draftAnywhere: true }],
    ['a call', { manualBlock: 'on a call' }],
  ]
}

describe('the snooze shared by tabs', () => {
  it('is read back by another tab through storage, and falls back to this tab alone without it', () => {
    const data = new Map<string, string>()
    const storage = { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value) } }
    const a = snoozeStore(storage)
    const b = snoozeStore(storage)
    a.set(12345)
    expect(b.get()).toBe(12345)
    const lone = snoozeStore(undefined)
    lone.set(99)
    expect(lone.get()).toBe(99)
    const broken = snoozeStore({ getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') } })
    broken.set(7)
    expect(broken.get()).toBe(7)
  })
})
