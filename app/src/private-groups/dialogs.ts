import { COPY } from './copy.js'
import { button, h } from './dom.js'

const open = new Set<PgDialog>()
/** Run each cleanup synchronously before a new account can open a dialog.
 * The browser's native close event can arrive on a later task. */
export function closeDialogs(): void {
  for (const dialog of [...open].reverse()) dialog.close()
}

export interface PgDialog {
  dialog: HTMLDialogElement
  body: HTMLElement
  close(): void
  setTitle(title: string): void
}

/**
 * A modal for one screen. Title and Close stay at the top; the body scrolls;
 * nothing is pinned at the bottom, so landscape phones keep their height. The
 * opener gets focus back. Escape closes it and the caller decides what stays
 * pending.
 */
export function openDialog(options: { title: string; className?: string; onClose?: () => void; focus?: () => HTMLElement | null | undefined }): PgDialog {
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : undefined
  const titleId = `pgDialogTitle${Math.random().toString(36).slice(2, 8)}`
  const title = h('h2', { id: titleId, class: 'pgDialogTitle', tabindex: '-1' }, options.title)
  const body = h('div', { class: 'pgDialogBody' })
  const close = button(COPY['C-P9-12'], () => api.close(), 'quiet pgClose', { 'aria-label': COPY['C-P9-12'] })
  const dialog = h('dialog', { class: `pgDialog ${options.className ?? ''}`.trim(), 'aria-labelledby': titleId, 'data-private-groups': '' },
    h('header', { class: 'pgDialogHead' }, title, close), body)
  let closed = false
  const api: PgDialog = {
    dialog, body,
    setTitle(text) { title.textContent = text },
    close() {
      if (closed) return
      closed = true
      open.delete(api)
      if (dialog.open) dialog.close()
      dialog.remove()
      options.onClose?.()
      if (opener?.isConnected) opener.focus({ preventScroll: true })
    },
  }
  // Closing the host (account switch or opt-out) must also release a
  // mounted camera and any foreground code held by a nested screen.
  dialog.addEventListener('close', () => api.close(), { once: true })
  dialog.addEventListener('cancel', event => { event.preventDefault(); api.close() })
  document.body.append(dialog)
  dialog.showModal()
  open.add(api)
  queueMicrotask(() => (options.focus?.() ?? title).focus({ preventScroll: true }))
  return api
}

/** A confirmation inside the app's own queue. Danger actions are never the default. */
export function confirmDanger(confirm: (o: { title: string; message: string; confirmLabel: string; cancelLabel?: string; danger?: boolean }) => Promise<boolean>,
  title: string, message: string, confirmLabel: string, cancelLabel: string): Promise<boolean> {
  return confirm({ title, message, confirmLabel, cancelLabel, danger: true })
}
