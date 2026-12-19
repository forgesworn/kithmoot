import { bytesToHex } from '@noble/hashes/utils.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { base64Decode } from './mls-vault.js'

// An in-person transfer of existing Admin2 bytes. Hashes detect mixed scans.
// Only the trusted contact check and native engine can authenticate a peer.
const chunk = 384
const limit = { A: 16384, R: 65536 }
const frame = /^VMI2:([AR]):([a-f0-9]{64}):([a-f0-9]{64}):([1-9][0-9]{0,2}):([1-9][0-9]{0,2}):([a-zA-Z0-9+/]+={0,2})$/
function refuse(): never { throw new Error('Private codes do not match. Start a new scan with the intended person.') }
export function invitationDigest(value: string, kind: 'A' | 'R'): string {
  if (!value.length || value.length > limit[kind]) refuse()
  const bytes = base64Decode(value)
  if (!bytes) refuse()
  try { return bytesToHex(sha256(bytes)) } finally { bytes.fill(0) }
}

/** Supply the original invitation when returning its response. */
export function invitationQrFrames(value: string, invitation?: string): string[] {
  const kind = invitation === undefined ? 'A' : 'R'
  const hash = invitationDigest(value, kind)
  const original = invitation === undefined ? hash : invitationDigest(invitation, 'A')
  const count = Math.ceil(value.length / chunk)
  return Array.from({ length: count }, (_, i) =>
    ['VMI2', kind, original, hash, i + 1, count, value.slice(i * chunk, (i + 1) * chunk)].join(':'))
}

export class InvitationQrScan {
  readonly #original?: string
  #hash?: string
  #parts = new Map<number, string>()
  #count = 0
  #closed = false
  constructor(invitation?: string) {
    if (invitation !== undefined) this.#original = invitationDigest(invitation, 'A')
  }
  get received() { return this.#parts.size }
  get total() { return this.#count }
  close(): void { this.#closed = true; this.#parts.clear() }

  read(text: string): string | undefined {
    try {
      const match = !this.#closed && text.length <= 544 && frame.exec(text)
      if (!match || match[0] !== text) refuse()
      const [, direction, original, hash, part, size, data] = match
      const kind = this.#original === undefined ? 'A' : 'R'
      const i = Number(part), count = Number(size)
      if (direction !== kind || original !== (this.#original ?? hash) ||
          (this.#hash !== undefined && (this.#hash !== hash || this.#count !== count)) ||
          i > count || count > Math.ceil(limit[kind] / chunk) || data.length > chunk ||
          data.length % 4 || (i < count && (data.length !== chunk || data.includes('='))) ||
          (this.#parts.has(i) && this.#parts.get(i) !== data)) refuse()
      this.#hash = hash
      this.#count = count
      this.#parts.set(i, data)
      if (this.received !== count) return
      const value = Array.from({ length: count }, (_, n) => this.#parts.get(n + 1)).join('')
      if (invitationDigest(value, kind) !== hash) refuse()
      this.close()
      return value
    } catch { this.close(); refuse() }
  }
}
