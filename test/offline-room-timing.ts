import type { Page } from '@playwright/test'

/** Measure the first rendered message after an actual restart and room tap.
 * Date.now spans the test process and the renderer on the same machine. */
export async function timeSavedRoom(page: Page, launchStartedAt: number, roomLabel: string) {
  return page.evaluate(({ launchStartedAt, roomLabel }) => new Promise<{ launchToMessageMs: number; tapToMessageMs: number }>(resolve => {
    let tappedAt = 0
    const onClick = (event: MouseEvent) => {
      const target = (event.target as Element | null)?.closest('button')
      if (target?.getAttribute('aria-label') === roomLabel) tappedAt = Date.now()
    }
    document.addEventListener('click', onClick, true)
    const observer = new MutationObserver(() => {
      const log = document.querySelector<HTMLElement>('#chatLog')
      if (!tappedAt || !log?.clientHeight || !log.querySelector('.msg')) return
      observer.disconnect()
      requestAnimationFrame(() => {
        const at = Date.now()
        document.removeEventListener('click', onClick, true)
        resolve({ launchToMessageMs: at - launchStartedAt, tapToMessageMs: at - tappedAt })
      })
    })
    observer.observe(document.body, { subtree: true, childList: true })
  }), { launchStartedAt, roomLabel })
}
