import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import {
  BLOCKED_ATTACHMENT_ERROR,
  isBlockedAttachmentSender,
  runUnblockedAttachmentFetch,
} from './blocked-fetch.js'

describe('blocked-contact attachment fetch guard', () => {
  it('fails closed when participant or speaker is blocked, or when the predicate throws', async () => {
    const fetcher = vi.fn(async () => new Blob(['should never be fetched']))
    const blocked = 'aa'.repeat(32)
    const allowed = 'bb'.repeat(32)
    const isBlocked = (p: string) => {
      if (p === 'throws') throw new Error('store broken')
      return p === blocked
    }

    expect(isBlockedAttachmentSender({ participant: blocked }, isBlocked)).toBe(true)
    expect(isBlockedAttachmentSender({ participant: allowed, speaker: blocked }, isBlocked)).toBe(true)
    expect(isBlockedAttachmentSender({ participant: 'throws' }, isBlocked)).toBe(true)
    expect(isBlockedAttachmentSender({ participant: allowed }, isBlocked)).toBe(false)

    await expect(runUnblockedAttachmentFetch({ participant: blocked }, isBlocked, fetcher))
      .rejects.toThrow(BLOCKED_ATTACHMENT_ERROR)
    await expect(runUnblockedAttachmentFetch({ participant: 'throws' }, isBlocked, fetcher))
      .rejects.toThrow(BLOCKED_ATTACHMENT_ERROR)
    expect(fetcher).not.toHaveBeenCalled()

    const ok = await runUnblockedAttachmentFetch({ participant: allowed }, isBlocked, fetcher)
    expect(await ok.text()).toBe('should never be fetched')
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it('guards openAttachmentFile in app/src/main.ts before any network fetch', () => {
    const main = readFileSync(new URL('./main.ts', import.meta.url), 'utf8')
    const start = main.indexOf('function openAttachmentFile(')
    const end = main.indexOf('function attachmentCard(', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const body = main.slice(start, end)
    expect(body).toContain('isBlockedAttachmentSender(')
    expect(body).toContain('runUnblockedAttachmentFetch(')
  })
})
