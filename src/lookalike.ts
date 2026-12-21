/**
 * Local lookalike and changed-key contact matcher.
 *
 * Extends KithMoot's changed-key memory to names and NIP-05 addresses with
 * confusable characters, invisible or bidirectional marks, and small spelling
 * changes across authorised local contacts only (locally verified keys, active
 * Signet contact grants, saved contact cards and follows).
 *
 * Pure and deterministic, with zero dependencies and zero network calls.
 * Similarity alone is strictly advisory: it never grants access, merges
 * identities or accuses anyone of being an impostor.
 */

export type ContactSource = 'verified' | 'signet' | 'card' | 'follow'

export interface KnownIdentityContact {
  /** 64-character lowercase hex public key. */
  pubkey: string
  /** Display name from an authorised local source. */
  name?: string
  /** NIP-05 address already held locally for this contact. */
  nip05?: string
  /** Authorised local source of this contact record. */
  source: ContactSource
  /** True only for a locally checked key or a fresh Signet identity check. */
  checked?: boolean
  /** Unix seconds when checked or saved, used for deterministic ordering. */
  checkedAt?: number
}

export interface LookalikeCandidate {
  /** 64-character hex public key when proved or identified, omitted for unsigned requests. */
  pubkey?: string
  /** Raw or sanitised display name offered by the candidate. */
  name?: string
  /** Raw NIP-05 address claimed or locally known for the candidate. */
  nip05?: string
}

export type LookalikeStatus = 'none' | 'known' | 'known-renamed' | 'warning'

export type LookalikeReason =
  | 'exact-name'
  | 'invisible-marks'
  | 'confusable-characters'
  | 'similar-spelling'
  | 'exact-nip05'
  | 'confusable-nip05'
  | 'similar-nip05'

export interface LookalikeMatch {
  contactPubkey: string
  contactName?: string
  contactNip05?: string
  contactSource: ContactSource
  contactChecked: boolean
  contactCheckedAt?: number
  field: 'name' | 'nip05'
  reason: LookalikeReason
  /** True when the resembled contact's key was previously checked locally or in Signet. */
  changedCheckedKey: boolean
  /** Factual, non-accusatory explanation of the exact difference. */
  difference: string
}

export interface NormalisedIdentityLabel {
  raw: string
  stripped: string
  folded: string
  skeleton: string
  compactSkeleton: string
  hasInvisibleOrBidi: boolean
  invisibleCodePoints: string[]
}

export interface LookalikeAssessment {
  status: LookalikeStatus
  knownContact?: {
    pubkey: string
    name?: string
    nip05?: string
    source: ContactSource
    checked: boolean
    checkedAt?: number
  }
  /** Previously known name when `status === 'known-renamed'`. */
  previousName?: string
  matches: LookalikeMatch[]
  /** Factual, non-accusatory summary headline. */
  summary?: string
  /** Actionable verification path shown beside the warning. */
  verifyHint?: string
}

export interface AuthorisedContactsInput {
  selfPubkey?: string
  blocked?: ReadonlySet<string>
  verified?: readonly { participant: string; name?: string; nip05?: string; verifiedAt?: number }[]
  signet?: {
    status: 'disconnected' | 'waiting' | 'ready' | 'stale' | 'lapsed' | 'revoked' | 'unavailable'
    contacts: readonly { pubkey: string; name?: string; nip05?: string; checked?: boolean; checkedAt?: number }[]
  }
  cards?: readonly { pubkey: string; name?: string; nip05?: string; readAt?: number }[]
  follows?: readonly { pubkey: string; name?: string; nip05?: string }[]
}

const HEX64 = /^[0-9a-f]{64}$/

const SOURCE_RANK: Record<ContactSource, number> = {
  verified: 4,
  signet: 3,
  card: 2,
  follow: 1,
}

const REASON_RANK: Record<LookalikeReason, number> = {
  'invisible-marks': 6,
  'exact-name': 5,
  'exact-nip05': 5,
  'confusable-characters': 4,
  'confusable-nip05': 4,
  'similar-spelling': 3,
  'similar-nip05': 3,
}

const CONFUSABLE_MAP: Readonly<Record<string, string>> = {
  // Digits & ASCII visual homoglyphs
  '0': 'o',
  '1': 'l',
  '|': 'l',
  // Cyrillic lowercase (after lowercasing)
  '\u0430': 'a', // а
  '\u0432': 'b', // в
  '\u0433': 'r', // г
  '\u0435': 'e', // е
  '\u0454': 'e', // є
  '\u043a': 'k', // к
  '\u043c': 'm', // м
  '\u043d': 'h', // н
  '\u043e': 'o', // о
  '\u043f': 'n', // п
  '\u0440': 'p', // р
  '\u0441': 'c', // с
  '\u0442': 't', // т
  '\u0443': 'y', // у
  '\u0445': 'x', // х
  '\u0455': 's', // ѕ
  '\u0456': 'i', // і
  '\u0458': 'j', // ј
  '\u0475': 'v', // ѵ
  '\u04bb': 'h', // һ
  '\u04cf': 'l', // ӏ
  '\u0501': 'd', // ԁ
  '\u051b': 'q', // ԛ
  '\u051d': 'w', // ԝ
  // Greek lowercase
  '\u03b1': 'a', // α
  '\u03b2': 'b', // β
  '\u03b5': 'e', // ε
  '\u03b6': 'z', // ζ
  '\u03b7': 'n', // η
  '\u03b9': 'i', // ι
  '\u03ba': 'k', // κ
  '\u03bc': 'u', // μ
  '\u03bd': 'v', // ν
  '\u03bf': 'o', // ο
  '\u03c1': 'p', // ρ
  '\u03c2': 'c', // ς
  '\u03c4': 't', // τ
  '\u03c5': 'u', // υ
  '\u03c7': 'x', // χ
  '\u03f2': 'c', // ϲ
  // Latin extended, IPA & small capitals
  '\u00df': 'ss', // ß
  '\u00e6': 'ae', // æ
  '\u00f0': 'd', // ð
  '\u00f8': 'o', // ø
  '\u0111': 'd', // đ
  '\u0131': 'i', // ı (dotless i)
  '\u0142': 'l', // ł
  '\u0153': 'oe', // œ
  '\u017f': 's', // ſ
  '\u0192': 'f', // ƒ
  '\u0237': 'j', // ȷ (dotless j)
  '\u0261': 'g', // ɡ
  '\u026a': 'i', // ɪ
  '\u0280': 'r', // ʀ
  '\u028f': 'y', // ʏ
  '\u1d00': 'a', // ᴀ
  '\u1d04': 'c', // ᴄ
  '\u1d05': 'd', // ᴅ
  '\u1d07': 'e', // ᴇ
  '\u1d0a': 'j', // ᴊ
  '\u1d0b': 'k', // ᴋ
  '\u1d0d': 'm', // ᴍ
  '\u1d0f': 'o', // ᴏ
  '\u1d18': 'p', // ᴘ
  '\u1d1b': 't', // ᴛ
  '\u1d1c': 'u', // ᴜ
  '\u1d20': 'v', // ᴠ
  '\u1d21': 'w', // ᴡ
  '\u1d22': 'z', // ᴢ
  '\u2113': 'l', // ℓ
  // Punctuation lookalikes
  '\u2010': '-',
  '\u2011': '-',
  '\u2012': '-',
  '\u2013': '-',
  '\u2014': '-',
  '\u2015': '-',
  '\u2212': '-',
  '\u2018': "'",
  '\u2019': "'",
  '\u201c': '"',
  '\u201d': '"',
}

function isInvisibleOrBidi(cp: number): boolean {
  if (cp <= 0x0008 || cp === 0x000b || cp === 0x000c || (cp >= 0x000e && cp <= 0x001f)) return true
  if (cp >= 0x007f && cp <= 0x009f) return true
  if (cp === 0x00ad || cp === 0x034f || cp === 0x061c || cp === 0x115f || cp === 0x1160) return true
  if (cp === 0x17b4 || cp === 0x17b5 || cp === 0x180e || cp === 0xfeff || cp === 0xffa0) return true
  if (cp >= 0x200b && cp <= 0x200f) return true
  if (cp >= 0x202a && cp <= 0x202e) return true
  if (cp >= 0x2060 && cp <= 0x206f) return true
  if (cp >= 0xfe00 && cp <= 0xfe0f) return true
  if (cp >= 0xe0000 && cp <= 0xe007f) return true
  if (cp >= 0xe0100 && cp <= 0xe01ef) return true
  return false
}

function isWhitespaceCp(cp: number): boolean {
  return (
    cp === 0x0009 ||
    cp === 0x000a ||
    cp === 0x000d ||
    cp === 0x0020 ||
    cp === 0x00a0 ||
    cp === 0x1680 ||
    (cp >= 0x2000 && cp <= 0x200a) ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    cp === 0x202f ||
    cp === 0x205f ||
    cp === 0x3000
  )
}

function isCombiningMark(cp: number): boolean {
  return (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe20 && cp <= 0xfe2f)
  )
}

function formatCodePoint(cp: number): string {
  return 'U+' + cp.toString(16).toUpperCase().padStart(4, '0')
}

function stripCombining(value: string): string {
  let out = ''
  for (const ch of value.normalize('NFD')) {
    const cp = ch.codePointAt(0)!
    if (!isCombiningMark(cp)) out += ch
  }
  return out
}

function collapseSpaces(value: string): string {
  return value.replace(/ +/g, ' ').trim()
}

function foldMidWordCapitalI(nfkc: string): string {
  const tokens = nfkc.split(' ')
  return tokens
    .map(token => {
      const chars = Array.from(token)
      const hasLower = chars.some(ch => /\p{Ll}/u.test(ch))
      if (!hasLower) return token
      return chars.map((ch, idx) => (idx > 0 && ch === 'I' ? 'l' : ch)).join('')
    })
    .join(' ')
}

/** Normalise a name or address component for deterministic lookalike comparison. */
export function normaliseIdentityLabel(raw: string): NormalisedIdentityLabel {
  const invisibleSet = new Set<string>()
  const invisibleCodePoints: string[] = []
  let cleaned = ''
  for (const ch of raw) {
    const cp = ch.codePointAt(0)!
    if (isInvisibleOrBidi(cp)) {
      const code = formatCodePoint(cp)
      if (!invisibleSet.has(code)) {
        invisibleSet.add(code)
        invisibleCodePoints.push(code)
      }
      continue
    }
    cleaned += isWhitespaceCp(cp) ? ' ' : ch
  }
  const stripped = collapseSpaces(cleaned)
  const nfkc = stripped.normalize('NFKC')
  const folded = collapseSpaces(stripCombining(nfkc.toLowerCase()))

  const midIFolded = foldMidWordCapitalI(nfkc)
  const baseForSkeleton = stripCombining(midIFolded.toLowerCase())
  let mapped = ''
  for (const ch of baseForSkeleton) {
    mapped += CONFUSABLE_MAP[ch] ?? ch
  }
  const skeleton = collapseSpaces(mapped.replace(/rn/g, 'm').replace(/vv/g, 'w'))
  const compactSkeleton = skeleton.replace(/[\s._-]+/g, '')

  return {
    raw,
    stripped,
    folded,
    skeleton,
    compactSkeleton,
    hasInvisibleOrBidi: invisibleCodePoints.length > 0,
    invisibleCodePoints,
  }
}

/** Optimal string alignment (Damerau-Levenshtein) distance on Unicode code points. */
export function damerauLevenshtein(a: string, b: string): number {
  const s = Array.from(a)
  const t = Array.from(b)
  const m = s.length
  const n = t.length
  if (m === 0) return n
  if (n === 0) return m
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0))
  for (let i = 0; i <= m; i++) dp[i]![0] = i
  for (let j = 0; j <= n; j++) dp[0]![j] = j
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1
      let best = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + cost)
      if (i > 1 && j > 1 && s[i - 1] === t[j - 2] && s[i - 2] === t[j - 1]) {
        best = Math.min(best, dp[i - 2]![j - 2]! + 1)
      }
      dp[i]![j] = best
    }
  }
  return dp[m]![n]!
}

function isSmallSpellingDifference(a: string, b: string): boolean {
  if (!a || !b || a === b) return false
  const minLen = Math.min(a.length, b.length)
  const maxLen = Math.max(a.length, b.length)
  if (minLen < 3) return false
  const dist = damerauLevenshtein(a, b)
  if (minLen >= 8) return dist <= 2
  if (minLen >= 4) return dist === 1
  // Length 3 vs 4: flag only an affix extension such as Ada vs Ada2 or Sam vs Samm,
  // avoiding noisy alerts between unrelated 3-letter names like Sam and Pam.
  return maxLen === 4 && dist === 1 && (a.startsWith(b) || b.startsWith(a))
}

function leadingLowerLVsCapitalI(candStripped: string, knownStripped: string): boolean {
  const candTokens = candStripped.split(' ')
  const knownTokens = knownStripped.split(' ')
  if (candTokens.length !== knownTokens.length) return false
  let swappedAny = false
  const normCand: string[] = []
  const normKnown: string[] = []
  for (let i = 0; i < candTokens.length; i++) {
    const ct = candTokens[i]!
    const kt = knownTokens[i]!
    const cFirst = ct[0]
    const kFirst = kt[0]
    if ((cFirst === 'l' && kFirst === 'I') || (cFirst === 'I' && kFirst === 'l')) {
      swappedAny = true
      normCand.push('l' + ct.slice(1))
      normKnown.push('l' + kt.slice(1))
    } else {
      normCand.push(ct)
      normKnown.push(kt)
    }
  }
  if (!swappedAny) return false
  return normaliseIdentityLabel(normCand.join(' ')).skeleton === normaliseIdentityLabel(normKnown.join(' ')).skeleton
}

function scriptName(cp: number): string {
  if (cp >= 0x0400 && cp <= 0x052f) return 'Cyrillic'
  if (cp >= 0x0370 && cp <= 0x03ff) return 'Greek'
  if (cp >= 0xff00 && cp <= 0xffef) return 'fullwidth'
  if (cp >= 0x0030 && cp <= 0x0039) return 'digit'
  if (cp <= 0x007f) return 'Latin'
  return 'Unicode'
}

function describeConfusableDifference(candRaw: string, knownRaw: string): string {
  const candChars = Array.from(candRaw)
  const knownChars = Array.from(knownRaw)
  const details: string[] = []
  const limit = Math.min(candChars.length, knownChars.length)
  for (let i = 0; i < limit && details.length < 3; i++) {
    const c = candChars[i]!
    const k = knownChars[i]!
    if (c === k) continue
    if (c.toLowerCase() === k.toLowerCase() && !(c === 'I' && k === 'l') && !(c === 'l' && k === 'I')) continue
    const cCp = c.codePointAt(0)!
    const kCp = k.codePointAt(0)!
    details.push(`${scriptName(cCp)} “${c}” (${formatCodePoint(cCp)}) instead of ${scriptName(kCp)} “${k}” (${formatCodePoint(kCp)})`)
  }
  if (details.length > 0) return details.join(', ')
  if (candRaw.toLowerCase().includes('rn') && !knownRaw.toLowerCase().includes('rn')) {
    return 'uses “rn” which can resemble “m”'
  }
  if (candRaw.toLowerCase().includes('vv') && !knownRaw.toLowerCase().includes('vv')) {
    return 'uses “vv” which can resemble “w”'
  }
  return `“${candRaw}” visually resembles “${knownRaw}”`
}

interface ParsedNip05 {
  local: NormalisedIdentityLabel
  domain: NormalisedIdentityLabel
  strippedFull: string
  hasInvisibleOrBidi: boolean
  invisibleCodePoints: string[]
}

function parseNip05(raw: string | undefined): ParsedNip05 | undefined {
  if (!raw) return undefined
  const whole = normaliseIdentityLabel(raw)
  const at = whole.stripped.lastIndexOf('@')
  if (at <= 0 || at === whole.stripped.length - 1) return undefined
  const localRaw = whole.stripped.slice(0, at).trim()
  const domainRaw = whole.stripped.slice(at + 1).trim()
  if (!localRaw || !domainRaw || !domainRaw.includes('.')) return undefined
  return {
    local: normaliseIdentityLabel(localRaw),
    domain: normaliseIdentityLabel(domainRaw),
    strippedFull: `${localRaw}@${domainRaw}`,
    hasInvisibleOrBidi: whole.hasInvisibleOrBidi,
    invisibleCodePoints: whole.invisibleCodePoints,
  }
}

interface GroupedContact {
  pubkey: string
  primaryName?: string
  primaryNip05?: string
  source: ContactSource
  checked: boolean
  checkedAt?: number
  names: string[]
  nip05s: string[]
}

function groupAuthorisedContacts(contacts: readonly KnownIdentityContact[]): GroupedContact[] {
  const byKey = new Map<string, GroupedContact>()
  for (const row of contacts) {
    const key = row.pubkey.toLowerCase()
    if (!HEX64.test(key)) continue
    const existing = byKey.get(key)
    const cleanName = row.name ? normaliseIdentityLabel(row.name).stripped : undefined
    const cleanNip05 = row.nip05 ? normaliseIdentityLabel(row.nip05).stripped : undefined
    const checked = row.checked === true
    if (!existing) {
      byKey.set(key, {
        pubkey: key,
        ...(cleanName ? { primaryName: cleanName } : {}),
        ...(cleanNip05 ? { primaryNip05: cleanNip05 } : {}),
        source: row.source,
        checked,
        ...(row.checkedAt !== undefined ? { checkedAt: row.checkedAt } : {}),
        names: cleanName ? [cleanName] : [],
        nip05s: cleanNip05 ? [cleanNip05] : [],
      })
      continue
    }
    const betterSource =
      SOURCE_RANK[row.source] > SOURCE_RANK[existing.source] ||
      (SOURCE_RANK[row.source] === SOURCE_RANK[existing.source] &&
        (row.checkedAt ?? -1) > (existing.checkedAt ?? -1))
    if (betterSource) {
      existing.source = row.source
      if (cleanName) existing.primaryName = cleanName
      if (cleanNip05) existing.primaryNip05 = cleanNip05
    } else {
      if (!existing.primaryName && cleanName) existing.primaryName = cleanName
      if (!existing.primaryNip05 && cleanNip05) existing.primaryNip05 = cleanNip05
    }
    if (checked) {
      existing.checked = true
      if (row.checkedAt !== undefined && (existing.checkedAt === undefined || row.checkedAt > existing.checkedAt)) {
        existing.checkedAt = row.checkedAt
      }
    }
    if (cleanName && !existing.names.includes(cleanName)) existing.names.push(cleanName)
    if (cleanNip05 && !existing.nip05s.includes(cleanNip05)) existing.nip05s.push(cleanNip05)
  }
  return [...byKey.values()]
}

function keySuffix(hasProvedKey: boolean): string {
  return hasProvedKey ? 'with a different key' : 'with no verified account key'
}

function compareNamePair(
  cand: NormalisedIdentityLabel,
  knownRaw: string,
  hasProvedKey: boolean,
): { reason: LookalikeReason; difference: string } | undefined {
  const known = normaliseIdentityLabel(knownRaw)
  if (!cand.stripped || !known.stripped) return undefined

  if (cand.folded === known.folded) {
    if (cand.hasInvisibleOrBidi) {
      return {
        reason: 'invisible-marks',
        difference: `Contains hidden or direction-control characters (${cand.invisibleCodePoints.join(', ')}); visible text reads “${cand.stripped}”, matching “${known.stripped}” ${keySuffix(hasProvedKey)}.`,
      }
    }
    if (cand.stripped.toLowerCase() !== known.stripped.toLowerCase()) {
      return {
        reason: 'confusable-characters',
        difference: `Uses lookalike characters (${describeConfusableDifference(cand.stripped, known.stripped)}) resembling “${known.stripped}” ${keySuffix(hasProvedKey)}.`,
      }
    }
    return {
      reason: 'exact-name',
      difference: `Uses the same name as “${known.stripped}” ${keySuffix(hasProvedKey)}.`,
    }
  }

  const skeletonEqual =
    cand.skeleton === known.skeleton ||
    (cand.compactSkeleton.length >= 4 && cand.compactSkeleton === known.compactSkeleton) ||
    leadingLowerLVsCapitalI(cand.stripped, known.stripped)

  if (skeletonEqual) {
    if (cand.hasInvisibleOrBidi) {
      return {
        reason: 'invisible-marks',
        difference: `Contains hidden or direction-control characters (${cand.invisibleCodePoints.join(', ')}) and resembles “${known.stripped}” ${keySuffix(hasProvedKey)}.`,
      }
    }
    return {
      reason: 'confusable-characters',
      difference: `Uses lookalike characters (${describeConfusableDifference(cand.stripped, known.stripped)}) resembling “${known.stripped}” ${keySuffix(hasProvedKey)}.`,
    }
  }

  if (isSmallSpellingDifference(cand.skeleton, known.skeleton)) {
    if (cand.hasInvisibleOrBidi) {
      return {
        reason: 'invisible-marks',
        difference: `Contains hidden or direction-control characters (${cand.invisibleCodePoints.join(', ')}) and is spelled similarly to “${known.stripped}” ${keySuffix(hasProvedKey)}.`,
      }
    }
    return {
      reason: 'similar-spelling',
      difference: `Spelled similarly to “${known.stripped}” (“${cand.stripped}” vs “${known.stripped}”) ${keySuffix(hasProvedKey)}.`,
    }
  }

  return undefined
}

function compareNip05Pair(
  cand: ParsedNip05,
  knownRaw: string,
  hasProvedKey: boolean,
): { reason: LookalikeReason; difference: string } | undefined {
  const known = parseNip05(knownRaw)
  if (!known) return undefined

  if (cand.local.folded === known.local.folded && cand.domain.folded === known.domain.folded) {
    if (cand.hasInvisibleOrBidi) {
      return {
        reason: 'invisible-marks',
        difference: `Nostr address contains hidden or direction-control characters (${cand.invisibleCodePoints.join(', ')}) and matches ${known.strippedFull} ${keySuffix(hasProvedKey)}.`,
      }
    }
    if (cand.strippedFull.toLowerCase() !== known.strippedFull.toLowerCase()) {
      return {
        reason: 'confusable-nip05',
        difference: `Nostr address “${cand.strippedFull}” uses lookalike characters (${describeConfusableDifference(cand.strippedFull, known.strippedFull)}) resembling ${known.strippedFull} ${keySuffix(hasProvedKey)}.`,
      }
    }
    return {
      reason: 'exact-nip05',
      difference: `Uses the same Nostr address (${known.strippedFull}) ${keySuffix(hasProvedKey)}.`,
    }
  }

  const localSkelMatch =
    cand.local.skeleton === known.local.skeleton || leadingLowerLVsCapitalI(cand.local.stripped, known.local.stripped)
  const domainSkelMatch =
    cand.domain.skeleton === known.domain.skeleton || leadingLowerLVsCapitalI(cand.domain.stripped, known.domain.stripped)

  if (localSkelMatch && domainSkelMatch) {
    if (cand.hasInvisibleOrBidi) {
      return {
        reason: 'invisible-marks',
        difference: `Nostr address contains hidden or direction-control characters (${cand.invisibleCodePoints.join(', ')}) and resembles ${known.strippedFull} ${keySuffix(hasProvedKey)}.`,
      }
    }
    return {
      reason: 'confusable-nip05',
      difference: `Nostr address “${cand.strippedFull}” uses lookalike characters (${describeConfusableDifference(cand.strippedFull, known.strippedFull)}) resembling ${known.strippedFull} ${keySuffix(hasProvedKey)}.`,
    }
  }

  if (domainSkelMatch && isSmallSpellingDifference(cand.local.skeleton, known.local.skeleton)) {
    return {
      reason: cand.hasInvisibleOrBidi ? 'invisible-marks' : 'similar-nip05',
      difference: `Nostr address “${cand.strippedFull}” is spelled similarly to ${known.strippedFull} ${keySuffix(hasProvedKey)}.`,
    }
  }

  if (localSkelMatch) {
    const minDom = Math.min(cand.domain.skeleton.length, known.domain.skeleton.length)
    const distDom = damerauLevenshtein(cand.domain.skeleton, known.domain.skeleton)
    if ((minDom >= 4 && distDom === 1) || (minDom >= 10 && distDom <= 2)) {
      return {
        reason: cand.hasInvisibleOrBidi ? 'invisible-marks' : 'similar-nip05',
        difference: `Nostr address domain in “${cand.strippedFull}” is spelled similarly to ${known.strippedFull} ${keySuffix(hasProvedKey)}.`,
      }
    }
  }

  return undefined
}

function sortMatches(matches: LookalikeMatch[]): LookalikeMatch[] {
  return [...matches].sort((a, b) => {
    if (a.changedCheckedKey !== b.changedCheckedKey) return a.changedCheckedKey ? -1 : 1
    if (REASON_RANK[a.reason] !== REASON_RANK[b.reason]) return REASON_RANK[b.reason] - REASON_RANK[a.reason]
    if (SOURCE_RANK[a.contactSource] !== SOURCE_RANK[b.contactSource]) {
      return SOURCE_RANK[b.contactSource] - SOURCE_RANK[a.contactSource]
    }
    const aAt = a.contactCheckedAt ?? -1
    const bAt = b.contactCheckedAt ?? -1
    if (aAt !== bAt) return bAt - aAt
    if (a.contactPubkey !== b.contactPubkey) return a.contactPubkey < b.contactPubkey ? -1 : 1
    return a.field.localeCompare(b.field)
  })
}

function findMatchesAgainst(
  others: readonly GroupedContact[],
  candName: NormalisedIdentityLabel | undefined,
  candNip05: ParsedNip05 | undefined,
  hasProvedKey: boolean,
): LookalikeMatch[] {
  const bestByKeyField = new Map<string, LookalikeMatch>()
  const consider = (match: LookalikeMatch) => {
    const k = `${match.contactPubkey}:${match.field}`
    const prev = bestByKeyField.get(k)
    if (!prev || REASON_RANK[match.reason] > REASON_RANK[prev.reason]) {
      bestByKeyField.set(k, match)
    }
  }

  for (const contact of others) {
    if (candName && candName.stripped) {
      for (const knownName of contact.names) {
        const hit = compareNamePair(candName, knownName, hasProvedKey)
        if (!hit) continue
        consider({
          contactPubkey: contact.pubkey,
          contactName: knownName,
          ...(contact.primaryNip05 ? { contactNip05: contact.primaryNip05 } : {}),
          contactSource: contact.source,
          contactChecked: contact.checked,
          ...(contact.checkedAt !== undefined ? { contactCheckedAt: contact.checkedAt } : {}),
          field: 'name',
          reason: hit.reason,
          changedCheckedKey: contact.checked,
          difference: hit.difference,
        })
      }
    }
    if (candNip05) {
      for (const knownNip05 of contact.nip05s) {
        const hit = compareNip05Pair(candNip05, knownNip05, hasProvedKey)
        if (!hit) continue
        consider({
          contactPubkey: contact.pubkey,
          ...(contact.primaryName ? { contactName: contact.primaryName } : {}),
          contactNip05: knownNip05,
          contactSource: contact.source,
          contactChecked: contact.checked,
          ...(contact.checkedAt !== undefined ? { contactCheckedAt: contact.checkedAt } : {}),
          field: 'nip05',
          reason: hit.reason,
          changedCheckedKey: contact.checked,
          difference: hit.difference,
        })
      }
    }
  }

  return sortMatches([...bestByKeyField.values()])
}

/**
 * Build the authorised local contact list from verified keys, active Signet
 * grants, saved contact cards and follows.
 *
 * Revoked, lapsed, waiting, disconnected or unavailable Signet grants contribute
 * nothing. Stale Signet grants keep names only without checked authority.
 * Blocked keys and the viewer's own key are excluded from every source.
 */
export function authorisedLookalikeContacts(input: AuthorisedContactsInput): KnownIdentityContact[] {
  const self = input.selfPubkey?.toLowerCase()
  const blocked = new Set<string>()
  if (input.blocked) for (const k of input.blocked) blocked.add(k.toLowerCase())
  const allowed = (key: string): string | undefined => {
    const lower = key.toLowerCase()
    if (!HEX64.test(lower) || lower === self || blocked.has(lower)) return undefined
    return lower
  }

  const out: KnownIdentityContact[] = []

  for (const row of input.verified ?? []) {
    const pubkey = allowed(row.participant)
    if (!pubkey) continue
    out.push({
      pubkey,
      ...(row.name ? { name: row.name } : {}),
      ...(row.nip05 ? { nip05: row.nip05 } : {}),
      source: 'verified',
      checked: true,
      ...(row.verifiedAt !== undefined ? { checkedAt: row.verifiedAt } : {}),
    })
  }

  if (input.signet && (input.signet.status === 'ready' || input.signet.status === 'stale')) {
    const fresh = input.signet.status === 'ready'
    for (const row of input.signet.contacts) {
      const pubkey = allowed(row.pubkey)
      if (!pubkey) continue
      const checked = fresh && row.checked === true
      out.push({
        pubkey,
        ...(row.name ? { name: row.name } : {}),
        ...(row.nip05 ? { nip05: row.nip05 } : {}),
        source: 'signet',
        checked,
        ...(checked && row.checkedAt !== undefined ? { checkedAt: row.checkedAt } : {}),
      })
    }
  }

  for (const row of input.cards ?? []) {
    const pubkey = allowed(row.pubkey)
    if (!pubkey) continue
    out.push({
      pubkey,
      ...(row.name ? { name: row.name } : {}),
      ...(row.nip05 ? { nip05: row.nip05 } : {}),
      source: 'card',
      checked: false,
      ...(row.readAt !== undefined ? { checkedAt: row.readAt } : {}),
    })
  }

  for (const row of input.follows ?? []) {
    const pubkey = allowed(row.pubkey)
    if (!pubkey) continue
    out.push({
      pubkey,
      ...(row.name ? { name: row.name } : {}),
      ...(row.nip05 ? { nip05: row.nip05 } : {}),
      source: 'follow',
      checked: false,
    })
  }

  return out
}

/**
 * Assess a candidate name, NIP-05 address and optional proved public key
 * against authorised local contacts only.
 */
export function assessIdentityLookalike(
  contacts: readonly KnownIdentityContact[],
  candidate: LookalikeCandidate,
): LookalikeAssessment {
  const grouped = groupAuthorisedContacts(contacts)
  const candKey = candidate.pubkey && HEX64.test(candidate.pubkey.toLowerCase())
    ? candidate.pubkey.toLowerCase()
    : undefined
  const candName = candidate.name !== undefined ? normaliseIdentityLabel(candidate.name) : undefined
  const candNip05 = parseNip05(candidate.nip05)

  const own = candKey ? grouped.find(c => c.pubkey === candKey) : undefined
  if (own) {
    const knownContact = {
      pubkey: own.pubkey,
      ...(own.primaryName ? { name: own.primaryName } : {}),
      ...(own.primaryNip05 ? { nip05: own.primaryNip05 } : {}),
      source: own.source,
      checked: own.checked,
      ...(own.checkedAt !== undefined ? { checkedAt: own.checkedAt } : {}),
    }
    const renamed =
      Boolean(candName?.stripped) &&
      own.names.length > 0 &&
      !own.names.some(existing => normaliseIdentityLabel(existing).folded === candName!.folded)

    if (!renamed) {
      return { status: 'known', knownContact, matches: [] }
    }

    // Known key using a new name: inform calmly, and also note if the new name
    // happens to resemble a different authorised contact.
    const others = grouped.filter(c => c.pubkey !== own.pubkey)
    const otherMatches = findMatchesAgainst(others, candName, candNip05, true)
    const previousName = own.primaryName ?? own.names[0]
    const summary = otherMatches.length
      ? `Same key you know as “${previousName}”, now using “${candName!.stripped}”, which resembles ${otherMatches[0]!.contactName ?? 'another contact'}.`
      : `Same key you know as “${previousName}”, now using the name “${candName!.stripped}”.`
    return {
      status: 'known-renamed',
      knownContact,
      ...(previousName ? { previousName } : {}),
      matches: otherMatches,
      summary,
      ...(otherMatches.length
        ? { verifyHint: 'Inspect the key details or confirm directly with them if you were expecting someone else.' }
        : {}),
    }
  }

  const matches = findMatchesAgainst(grouped, candName, candNip05, candKey !== undefined)
  if (matches.length === 0) {
    return { status: 'none', matches: [] }
  }

  const top = matches[0]!
  const targetLabel = top.field === 'nip05'
    ? (top.contactNip05 ?? top.contactName ?? 'a saved contact')
    : (top.contactName ?? 'a saved contact')
  const distinctContacts = new Set(matches.map(m => m.contactPubkey)).size

  const summary = top.changedCheckedKey
    ? candKey
      ? `Different key from a contact you previously checked (${targetLabel}).`
      : `Resembles a contact you previously checked (${targetLabel}), with no verified account key.`
    : distinctContacts > 1
      ? `Resembles ${distinctContacts} saved contacts using “${targetLabel}” on different keys.`
      : candKey
        ? `New key resembling your contact “${targetLabel}”.`
        : `Name resembles your contact “${targetLabel}”, with no verified account key.`

  const verifyHint = candKey
    ? 'Inspect the full key and verify directly with the person (for example on a call or in person) before deciding. Two people can legitimately share a name.'
    : 'Ask them to sign in or verify directly with the person before deciding. A guest-supplied name is not checked.'

  return {
    status: 'warning',
    matches,
    summary,
    verifyHint,
  }
}
