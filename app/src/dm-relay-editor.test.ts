import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_NOSTR_INBOX_RELAYS } from './nostr-inbox-settings.js'
import {
  DM_RELAY_DEFAULTS_READY, DM_RELAY_LOOKING, DM_RELAY_PARTIAL, DM_RELAY_SETTINGS_LOOKUP_MS, DM_RELAY_UNCONFIRMED,
  DmRelayEditorGate, loadDmRelayEditor, type DmRelayEditorView,
} from './dm-relay-editor.js'
import type { DmRelayListLookup } from './dm-relay-lookup.js'

function page() {
  const state = { field: 'untouched', editable: true, save: true, retry: false, status: '' }
  const view: DmRelayEditorView = {
    setField: (value, editable) => { state.field = value; state.editable = editable },
    setSaveEnabled: enabled => { state.save = enabled },
    setRetryVisible: visible => { state.retry = visible },
    setStatus: text => { state.status = text },
  }
  return { state, view }
}
const always = () => true

describe('the Nostr inbox relays page', () => {
  it('waits longer than the quick lookups other callers use', () => {
    expect(DM_RELAY_SETTINGS_LOOKUP_MS).toBeGreaterThan(2_500)
  })

  it('locks the page while it looks', async () => {
    const { state, view } = page()
    let release!: (result: DmRelayListLookup) => void
    const pending = loadDmRelayEditor(view, () => new Promise(done => { release = done }), always)
    expect(state).toEqual({ field: '', editable: false, save: false, retry: false, status: DM_RELAY_LOOKING })
    release({ status: 'unknown' })
    await pending
  })

  it('shows a found list and allows saving', async () => {
    const { state, view } = page()
    const ready = await loadDmRelayEditor(view, async () => ({ status: 'found', relays: ['wss://mine.example/', 'wss://also.example/'], everyoneAnswered: true }), always)
    expect(ready).toBe(true)
    expect(state).toEqual({ field: 'wss://mine.example/\nwss://also.example/', editable: true, save: true, retry: false, status: '' })
  })

  it('says so when a found list may not be the newest', async () => {
    const { state, view } = page()
    await loadDmRelayEditor(view, async () => ({ status: 'found', relays: ['wss://mine.example/'], everyoneAnswered: false }), always)
    expect(state.status).toBe(DM_RELAY_PARTIAL)
    expect(state.save).toBe(true)
  })

  it('offers the public defaults only once the account is confirmed to have no list', async () => {
    const { state, view } = page()
    const ready = await loadDmRelayEditor(view, async () => ({ status: 'absent' }), always)
    expect(ready).toBe(true)
    expect(state).toEqual({ field: DEFAULT_NOSTR_INBOX_RELAYS.join('\n'), editable: true, save: true, retry: false, status: DM_RELAY_DEFAULTS_READY })
  })

  it('never offers the defaults, and keeps Save off, when the list could not be confirmed', async () => {
    const { state, view } = page()
    const ready = await loadDmRelayEditor(view, async () => ({ status: 'unknown' }), always)
    expect(ready).toBe(false)
    expect(state).toEqual({ field: '', editable: false, save: false, retry: true, status: DM_RELAY_UNCONFIRMED })
    expect(state.status).toMatch(/^We could not confirm your current list/)
    for (const relay of DEFAULT_NOSTR_INBOX_RELAYS) expect(state.field).not.toContain(relay)
  })

  it('treats a lookup that throws as unknown', async () => {
    const { state, view } = page()
    const ready = await loadDmRelayEditor(view, async () => { throw new Error('Nostr mode is off') }, always)
    expect(ready).toBe(false)
    expect(state).toMatchObject({ save: false, retry: true, editable: false, status: DM_RELAY_UNCONFIRMED })
  })

  it('leaves the page alone when the account changed under the lookup', async () => {
    const { state, view } = page()
    let live = true
    const ready = await loadDmRelayEditor(view, async () => { live = false; return { status: 'absent' } }, () => live)
    expect(ready).toBe(false)
    expect(state).toMatchObject({ field: '', editable: false, save: false, status: DM_RELAY_LOOKING })
  })
})

describe('the gate in front of Save', () => {
  const account = { pubkey: 'a' }
  const other = { pubkey: 'b' }

  it('refuses to save before any lookup, while one runs and after an unknown one, so nothing is published', async () => {
    const publish = vi.fn()
    const gate = new DmRelayEditorGate<typeof account>()
    const save = (who: typeof account) => { if (gate.allows(who)) publish() }
    save(account)
    let release!: (result: DmRelayListLookup) => void
    const pending = gate.load(account, () => account, page().view, () => new Promise(done => { release = done }))
    save(account)
    release({ status: 'unknown' })
    expect(await pending).toBe(false)
    save(account)
    expect(publish).not.toHaveBeenCalled()
  })

  it('allows saving after a found or confirmed-absent lookup, for that account only', async () => {
    const gate = new DmRelayEditorGate<typeof account>()
    expect(await gate.load(account, () => account, page().view, async () => ({ status: 'absent' }))).toBe(true)
    expect(gate.allows(account)).toBe(true)
    expect(gate.allows(other)).toBe(false)
    expect(gate.allows(undefined)).toBe(false)
  })

  it('closes again when Retry starts a new lookup and it comes back unknown', async () => {
    const gate = new DmRelayEditorGate<typeof account>()
    await gate.load(account, () => account, page().view, async () => ({ status: 'found', relays: ['wss://a.example/'], everyoneAnswered: true }))
    expect(gate.allows(account)).toBe(true)
    await gate.load(account, () => account, page().view, async () => ({ status: 'unknown' }))
    expect(gate.allows(account)).toBe(false)
  })

  it('lets a late answer to an older lookup change nothing', async () => {
    const gate = new DmRelayEditorGate<typeof account>()
    let releaseOld!: (result: DmRelayListLookup) => void
    const old = gate.load(account, () => account, page().view, () => new Promise(done => { releaseOld = done }))
    expect(await gate.load(account, () => account, page().view, async () => ({ status: 'unknown' }))).toBe(false)
    releaseOld({ status: 'absent' })
    expect(await old).toBe(false)
    expect(gate.allows(account)).toBe(false)
  })

  it('stops allowing the account once it is no longer the active one', async () => {
    const gate = new DmRelayEditorGate<typeof account>()
    let active = account
    expect(await gate.load(account, () => active, page().view, async () => { active = other; return { status: 'absent' } })).toBe(false)
    expect(gate.allows(account)).toBe(false)
  })
})
