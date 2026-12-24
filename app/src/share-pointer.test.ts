import { afterEach, expect, it } from 'vitest'
import type { DeviceStore } from './device-store.js'
import { loadSharePointer, mountSharePointerSetting, resetSharePointerForTest, SHARE_POINTER_KEY } from './share-pointer.js'

afterEach(resetSharePointerForTest)

function memoryStore(entries: Record<string, string> = {}, failing: { get?: boolean; set?: boolean } = {}): DeviceStore & { data: Map<string, string> } {
  const data = new Map(Object.entries(entries))
  return {
    data,
    get: key => { if (failing.get) throw new Error('no storage'); return data.get(key) ?? null },
    set: (key, value) => { if (failing.set) throw new Error('quota'); data.set(key, value) },
    remove: key => { data.delete(key) },
    keys: () => [...data.keys()],
  }
}

// Enough of a select, its section and status for the setting, without a DOM.
function controls(value = '') {
  const listeners: (() => void)[] = []
  const select = { value, addEventListener: (_type: string, listener: () => void) => { listeners.push(listener) } }
  const section = { hidden: true }
  const status = { textContent: '' }
  const choose = (next: string) => { select.value = next; for (const listener of listeners) listener() }
  return { select: select as unknown as HTMLSelectElement, section: section as unknown as HTMLElement,
    status: status as unknown as HTMLElement, choose, raw: select, rawSection: section, rawStatus: status }
}

it('shows the pointer unless this device chose otherwise', () => {
  expect(loadSharePointer(memoryStore())).toBe('shown')
  expect(loadSharePointer(memoryStore({ [SHARE_POINTER_KEY]: 'larger' }))).toBe('larger')
  expect(loadSharePointer(memoryStore({ [SHARE_POINTER_KEY]: 'hidden' }))).toBe('hidden')
  expect(loadSharePointer(memoryStore({}, { get: true }))).toBe('shown')
})

it('treats a stored value it does not know as leaving the pointer out', () => {
  for (const value of ['', 'Hidden', 'none', 'true', ' hidden', 'invisible'])
    expect(loadSharePointer(memoryStore({ [SHARE_POINTER_KEY]: value }))).toBe('hidden')
})

it('saves a choice, and keeps it for the visit when it cannot be saved', () => {
  const store = memoryStore()
  const { select, section, status, choose, raw, rawSection } = controls()
  mountSharePointerSetting(section, select, status, store, () => false)
  expect(rawSection.hidden).toBe(false)
  expect(raw.value).toBe('shown')
  choose('hidden')
  expect(store.data.get(SHARE_POINTER_KEY)).toBe('hidden')
  expect(loadSharePointer(store)).toBe('hidden')
  resetSharePointerForTest()
  const full = memoryStore({}, { set: true })
  const other = controls()
  mountSharePointerSetting(other.section, other.select, other.status, full, () => false)
  other.choose('hidden')
  expect(full.data.size).toBe(0)
  expect(loadSharePointer(full)).toBe('hidden')
})

it('ignores a value the select should never hold', () => {
  const store = memoryStore({ [SHARE_POINTER_KEY]: 'hidden' })
  const { select, section, status, choose, raw } = controls()
  mountSharePointerSetting(section, select, status, store, () => false)
  expect(raw.value).toBe('hidden')
  choose('shown-ish')
  expect(raw.value).toBe('hidden')
  expect(store.data.get(SHARE_POINTER_KEY)).toBe('hidden')
})

it('says when windows being shared keep the pointer after it is left out', () => {
  let sharing = true
  const { select, section, status, choose, rawStatus } = controls()
  mountSharePointerSetting(section, select, status, memoryStore(), () => sharing)
  choose('larger')
  expect(rawStatus.textContent).toBe('')
  choose('hidden')
  expect(rawStatus.textContent).toMatch(/still show the pointer/)
  choose('shown')
  expect(rawStatus.textContent).toBe('')
  sharing = false
  choose('hidden')
  expect(rawStatus.textContent).toBe('')
})
