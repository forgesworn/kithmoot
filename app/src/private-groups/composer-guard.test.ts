import { describe, expect, it } from 'vitest'
import { composerRefusal, looksLikePrivateGroupCode } from './composer-guard.js'
import { COPY } from './copy.js'

describe('ordinary composer guard', () => {
  it('refuses the copied first line, a VMI2 frame and a pasted code', () => {
    expect(composerRefusal(`${COPY['C-P9-13']}\n\nPGFAKE-join:abc`)).toBe(COPY['C-RM-1'])
    expect(looksLikePrivateGroupCode('VMI2:A:' + 'a'.repeat(64) + ':' + 'b'.repeat(64) + ':1:2:QUJD')).toBe(true)
    expect(looksLikePrivateGroupCode('look at PG1:join-code:abc123:1:3:QUJDRA==')).toBe(true)
  })
  it('lets ordinary text through', () => {
    for (const text of ['', 'See you at seven', 'VMI is a thing', 'The code is 1234']) expect(composerRefusal(text)).toBeUndefined()
  })
})
