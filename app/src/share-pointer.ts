/**
 * How the pointer shows in windows added with Share windows in the Linux
 * desktop app on Wayland, chosen in Settings › Calls: shown (the default),
 * larger, or left out. The desktop's window helper applies it to each
 * window added after a change. Left out is never quietly turned into shown:
 * where the desktop cannot leave the pointer out, the helper refuses to
 * share the window. Other ways of sharing (the system's own picker through
 * Chromium) show the pointer as the desktop draws it.
 */
import type { DeviceStore } from './device-store.js'

export type SharePointer = 'shown' | 'larger' | 'hidden'

export const SHARE_POINTER_KEY = 'kithmoot.call.sharePointer'
const CHOICES: readonly string[] = ['shown', 'larger', 'hidden']

/** A choice made this visit, kept even if it could not be saved. */
let chosen: SharePointer | undefined

/** Nothing stored, or storage unreadable: shown, the default. A stored
 * value this build does not know, perhaps a stricter choice from a later
 * one, is treated as left out. */
export function loadSharePointer(store: DeviceStore): SharePointer {
  if (chosen) return chosen
  let value: string | null
  try { value = store.get(SHARE_POINTER_KEY) } catch { return 'shown' }
  if (value === null) return 'shown'
  return CHOICES.includes(value) ? value as SharePointer : 'hidden'
}

/** Shows the setting and keeps it in step with the stored choice. A window
 * already shared keeps the pointer it was shared with, which `status` says
 * when the pointer is left out while `sharingWindows`. */
export function mountSharePointerSetting(section: HTMLElement, select: HTMLSelectElement, status: HTMLElement,
  store: DeviceStore, sharingWindows: () => boolean): void {
  select.value = loadSharePointer(store)
  select.addEventListener('change', () => {
    if (!CHOICES.includes(select.value)) { select.value = loadSharePointer(store); return }
    chosen = select.value as SharePointer
    try { store.set(SHARE_POINTER_KEY, chosen) } catch { /* Private mode or a full quota: applies to this visit. */ }
    status.textContent = chosen === 'hidden' && sharingWindows()
      ? 'The windows you’re sharing now still show the pointer. Stop sharing them and add them again to leave it out.'
      : ''
  })
  section.hidden = false
}

/** For tests: forget this visit's choice. */
export function resetSharePointerForTest(): void {
  chosen = undefined
}
