/**
 * The state gallery (acceptance check 25). Development builds only: it is
 * imported behind the same build-time constant as the fake driver.
 *
 *   ?pgFake=1&pgSignedIn=1&pgState=expired
 *
 * puts the fake into one named state and opens the screen that shows it.
 * `window.__privateGroupsGallery.apply(name)` does the same from a test.
 */
import type { HoldReason, FailureReason } from './contract.js'
import type { Ctx, Navigator } from './ctx.js'
import type { FakeHandle } from './fake-driver.js'

type Gallery = { apply(name: string): Promise<void>; states: string[] }
declare global { interface Window { __privateGroupsGallery?: Gallery; __pgContacts?: Array<{ p: string; name?: string }> } }

const HOLDS: HoldReason[] = ['box-unreachable', 'earlier-held', 'update-required', 'consent-needed', 'credential-expired', 'compromised-hold', 'paused-tor-only', 'refused', 'unknown-outcome']
const FAILS: FailureReason[] = ['group-ended', 'removed', 'fenced']
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
const q = <T extends HTMLElement>(selector: string): T | null => document.querySelector<T>(selector)

async function until<T>(read: () => T | null | undefined | false, ms = 4000): Promise<T | undefined> {
  const end = Date.now() + ms
  while (Date.now() < end) { const value = read(); if (value) return value; await wait(40) }
  return undefined
}

export const STATES = [
  'renewal-due', 'expired', 'refused', 'rate-limited', 'compromised', 'partial-history', 'history-limit', 'joining', 'removed', 'rejoin',
  'unsupported-signer', 'keeper-waiting', 'lookalike', 'words-unconfirmed', 'invite-expired', 'wrong-device', 'join-code-mismatch', 'reply-mismatch',
  'camera-denied', 'unreachable', 'tor-only', 'catching-up', 'not-checked',
  ...HOLDS.map(r => `held:${r}`), ...FAILS.map(r => `failed:${r}`),
]

export async function runGallery(ctx: Ctx, go: Navigator): Promise<void> {
  const fake = (): FakeHandle => window.__privateGroupsFake!
  const allotment = (): string => fake().sessionByName('Allotment committee')!
  const type = (field: HTMLInputElement | HTMLTextAreaElement, text: string): void => { field.value = text; field.dispatchEvent(new Event('input', { bubbles: true })) }

  async function openInviteTo(mode: 'together' | 'apart', leg: 'join-code' | 'reply' | 'start'): Promise<void> {
    go.openGroup(allotment()); go.openInfo(allotment())
    ;(await until(() => q('[data-pg-invite]')))?.click()
    const name = await until(() => q<HTMLInputElement>('#pgInviteName'))
    if (!name) return
    type(name, 'Sam')
    if (leg === 'start') return
    q(`[data-pg-how="${mode}"]`)?.click()
    if (leg === 'reply') {
      // Leg 1 (home pass), leg 2 (join code), leg 3 (invitation), then the reply.
      for (const next of ['join-code-paste', 'invitation-next'] as const) {
        if (next === 'join-code-paste') {
          ;(await until(() => q('[data-pg-next]')))?.click()
          const field = await until(() => q<HTMLTextAreaElement>('[data-pg-paste]'))
          if (field) type(field, 'PGFAKE-join:abc')
        } else (await until(() => q('[data-pg-leg="invitation"] [data-pg-next]')))?.click()
      }
    }
  }

  async function apply(name: string): Promise<void> {
    const f = fake(), session = allotment()
    const [kind, detail] = name.split(':')
    switch (kind) {
      case 'renewal-due':
        f.setDevice({ state: 'renewal-due', at: Date.now() / 1000 + 2 * 86400 }); f.patchGroup(session, { renewalDue: true, bindingExpiresAt: Date.now() / 1000 + 2 * 86400 }); go.openGroup(session); return
      case 'expired': f.setDevice({ state: 'expired' }); go.openGroup(session); return
      case 'refused': f.setHome({ state: 'refused', reason: 'device' }); go.openGroup(session); return
      case 'rate-limited': f.setHome({ state: 'limited', nextAttemptAt: Date.now() / 1000 + 20 }); go.openGroup(session); return
      case 'compromised': f.addMessage(session, { text: 'Held while the lost device is dealt with', mine: true, state: { state: 'held', reason: 'compromised-hold' } }); go.openGroup(session); return
      case 'partial-history': f.patchGroup(session, { sync: 'partial' }); go.openGroup(session); return
      case 'history-limit': f.setHistoryLimit(session); go.openGroup(session); return
      case 'joining': f.patchGroup(session, { phase: 'joining', sync: 'not-checked' }); go.openGroup(session); return
      case 'removed': f.patchGroup(session, { phase: 'removed' }); go.openGroup(session); return
      case 'rejoin': f.patchGroup(session, { phase: 'fenced' }); go.openGroup(session); return
      case 'unsupported-signer': f.setDevice({ state: 'unsupported-signer' }); go.openSettings(); return
      case 'keeper-waiting': f.setDevice({ state: 'setting-up', step: 'restore', waiting: 'keeper' }); go.openSetup(); return
      case 'unreachable': f.setHome({ state: 'unreachable', since: Date.now() / 1000, nextAttemptAt: Date.now() / 1000 + 30 }); go.openGroup(session); return
      case 'tor-only': f.setHome({ state: 'paused', reason: 'tor-only' }); go.openGroup(session); return
      case 'catching-up': f.patchGroup(session, { sync: 'catching-up' }); go.openGroup(session); return
      case 'not-checked': f.patchGroup(session, { sync: 'not-checked' }); f.setHistoryLimit(session); go.openGroup(session); return
      case 'held': f.addMessage(session, { text: `Held: ${detail}`, mine: true, state: { state: 'held', reason: detail as HoldReason } }); go.openGroup(session); return
      case 'failed': f.addMessage(session, { text: `Failed: ${detail}`, mine: true, state: { state: 'failed', reason: detail as FailureReason } }); go.openGroup(session); return
      case 'lookalike':
        window.__pgContacts = [{ p: 'c'.repeat(64), name: 'Ash' }]; f.setInviter({ key: 'd'.repeat(64), name: 'Ash' }); await joinToReview(); return
      case 'words-unconfirmed': f.setInviter({ key: 'e'.repeat(64), name: 'Taylor' }); await joinToReview(); return
      case 'invite-expired': f.failInvite('expired'); await openInviteTo('apart', 'start'); await finishName('apart'); await pasteJoinCode(); return
      case 'wrong-device': f.failReceive('wrong-device'); await joinToReview(true); return
      case 'join-code-mismatch': f.failInvite('wrong-join-code'); await openInviteTo('apart', 'start'); await finishName('apart'); await pasteJoinCode(); return
      case 'reply-mismatch': f.failInvite('wrong-reply'); await openInviteTo('apart', 'reply'); await pasteReply(); return
      case 'camera-denied':
        Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: () => Promise.reject(new DOMException('no', 'NotAllowedError')) } })
        go.openJoin(); await until(() => q('[data-pg-how="together"]')); q('[data-pg-how="together"]')?.click(); await until(() => q('[data-pg-leg], .pgSheet')); await joinThroughCode(); return
    }
  }

  async function finishName(mode: 'together' | 'apart'): Promise<void> {
    q(`[data-pg-how="${mode}"]`)?.click(); await wait(80)
    ;(await until(() => q('[data-pg-next]')))?.click()
  }
  async function pasteJoinCode(): Promise<void> {
    const field = await until(() => q<HTMLTextAreaElement>('[data-pg-paste]'))
    if (field) type(field, 'PGFAKE-join:abc')
  }
  async function pasteReply(): Promise<void> {
    const field = await until(() => q<HTMLTextAreaElement>('[data-pg-paste]'))
    if (field) type(field, 'PGFAKE-reply:abc')
  }
  async function joinThroughCode(): Promise<void> {
    await until(() => q('[data-pg-next]'))
    q('[data-pg-next]')?.click()
  }
  async function joinToReview(failReceive = false): Promise<void> {
    go.openJoin()
    ;(await until(() => q('[data-pg-how="apart"]')))?.click()
    ;(await until(() => q('[data-pg-next]')))?.click()
    const field = await until(() => q<HTMLTextAreaElement>('[data-pg-paste]'))
    if (field) type(field, 'PGFAKE-invite:abc')
    void failReceive
  }

  window.__privateGroupsGallery = { apply, states: STATES }
  const params = new URLSearchParams(location.search)
  const scenario = params.get('pgScenario')
  if (scenario) fake().reset(scenario as Parameters<FakeHandle['reset']>[0])
  const view = params.get('pgView'), state = params.get('pgState')
  await wait(150)
  if (state) { await apply(state); return }
  switch (view) {
    case 'chats': q<HTMLElement>('#chatFilters [data-filter="private-groups"]')?.click(); break
    case 'conversation': go.openGroup(allotment()); break
    case 'info': go.openGroup(allotment()); go.openInfo(allotment()); break
    case 'settings': go.openSettings(); break
    case 'setup': go.openSetup(); break
    case 'new': go.openNewGroup(); break
    case 'invite': await openInviteTo('together', 'start'); break
    case 'join': go.openJoin(); break
    case 'member': go.openGroup(allotment()); go.openInfo(allotment()); await wait(100); q('[data-pg-member]:not([data-pg-member="' + 'x' + '"])')?.click(); break
  }
  void ctx
}
