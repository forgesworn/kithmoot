import type { ContactMatch } from './ctx.js'

/**
 * Compares an inviter with saved contacts (S1, first rule). A saved key that
 * matches exactly is the independently obtained trust pin. A different key
 * under a name that resembles a contact is a lookalike. Anything else is
 * unknown, and the person must compare the safety words.
 */
export function matchContact(saved: ReadonlyArray<{ p: string; name?: string }>, key: string, name: string): ContactMatch {
  const wanted = key.toLowerCase()
  const exact = saved.find(c => c.p.toLowerCase() === wanted)
  if (exact) return { kind: 'exact', name: exact.name?.trim() || name }
  const fold = (value: string): string => value.normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
  const target = fold(name)
  if (target) {
    const alike = saved.find(c => c.name && fold(c.name) === target)
    if (alike) return { kind: 'lookalike', name: alike.name!.trim() }
  }
  return { kind: 'none' }
}
