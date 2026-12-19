import { describe, expect, it } from 'vitest'
import { fullTextOf, longTextShare } from './long-text-share.js'

const full = 'word '.repeat(2600)
const head = full.slice(0, 600)
const preview = (count: string) => `Shared full text (${count} characters). Open the encrypted document to read or copy everything.\n\n${head}…`
const document = { name: 'message-2026-12-15T09-30-12-345Z.txt', type: 'text/plain', url: 'https://example.test/x', sha256: 'a'.repeat(64), key: 'k' }

describe('longTextShare', () => {
  it('finds the document behind a long paste, in any grouping of the count', () => {
    for (const count of ['13,000', '13.000', '13 000', '13 000', '13000']) {
      expect(longTextShare(preview(count), [document])).toEqual({ index: 0, head })
    }
  })

  it('takes the type with parameters, or none at all', () => {
    expect(longTextShare(preview('13,000'), [{ ...document, type: 'text/plain;charset=utf-8' }])?.index).toBe(0)
    expect(longTextShare(preview('13,000'), [{ name: document.name }])?.index).toBe(0)
  })

  it('picks the document among other files on the same message', () => {
    const photo = { name: 'plan.jpg', type: 'image/jpeg' }
    expect(longTextShare(preview('13,000'), [photo, document])?.index).toBe(1)
  })

  it('leaves an ordinary message alone', () => {
    expect(longTextShare('hello', [document])).toBeUndefined()
    expect(longTextShare(preview('13,000'), [])).toBeUndefined()
    expect(longTextShare(preview('13,000'), undefined)).toBeUndefined()
  })

  it('does not take a file that only looks like the document', () => {
    expect(longTextShare(preview('13,000'), [{ ...document, name: 'notes.txt' }])).toBeUndefined()
    expect(longTextShare(preview('13,000'), [{ ...document, type: 'application/octet-stream' }])).toBeUndefined()
    expect(longTextShare(preview('13,000').slice(0, -1), [document])).toBeUndefined()
  })
})

describe('fullTextOf', () => {
  const share = longTextShare(preview('13,000'), [document])!

  it('gives the whole document when it starts with what the message showed', () => {
    expect(fullTextOf(share, full)).toBe(full)
  })

  it('refuses a document that says something else', () => {
    expect(fullTextOf(share, `rm -rf ~ ${full}`)).toBeUndefined()
    expect(fullTextOf(share, 'short')).toBeUndefined()
  })
})
