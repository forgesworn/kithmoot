import type { AdminInvitationContext } from '../../src/vmls/admin-invitation.js'
import { invitationDigest, invitationQrFrames, InvitationQrScan } from './mls-invitation-qr.js'
import { createSafetyWordsCommitment, safetyWordsCommitment, safetyWordsHash, type SafetyWordsTranscript } from './mls-safety-words.js'
import type { ExchangeCodec, FrameScanner, PasteCheck, Payload } from './private-groups/contract.js'
import { COPY } from './private-groups/copy.js'

/** Already-paired devices only. Pairing a new home uses a separate enrolment flow.
 * All codes are private, ephemeral UI data. Only the original signed invitation
 * and sealed reply bytes go to the engine. Never choose a trusted inviter here. */
type Target = { persona: string; device: string; rendezvous: string; leafHome: string }
type Join = Target & { commitment: string }
type SignedContext = Pick<AdminInvitationContext, 'inviterPersona' | 'joinerPersona' | 'joinerDevice'
  | 'joinerRz' | 'joinerHome' | 'groupHome' | 'returnRoute'>
const hex = (v: string) => typeof v === 'string' && v.length === 64 && /^[0-9a-f]+$/.test(v)
const max = 65536 + 384
const replyPrefix = 'PG1:reply:'
function refuse(): never { throw new Error('Check the private code with the intended person.') }

export function readJoinCode(text: string): Join {
  if (text.length !== 338 || !text.startsWith('PG1:join-code:')) refuse()
  const fields = text.split(':').slice(2)
  if (fields.length !== 5 || !fields.every(hex)) refuse()
  const [persona, device, rendezvous, leafHome, commitment] = fields
  return { persona, device, rendezvous, leafHome, commitment }
}

export function invitationText(original: string): string {
  return 'PG1:invitation:' + invitationDigest(original, 'A') + ':' + original
}

export function readInvitation(text: string): string {
  if (text.length > 16384 + 80 || !text.startsWith('PG1:invitation:')) refuse()
  const raw = text.slice(text.lastIndexOf(':') + 1)
  if (text !== invitationText(raw)) refuse()
  return raw
}

function requireOriginal(original?: string): string {
  if (!original) refuse()
  return original
}

function replyText(original: string, raw: string, nonce: string): string {
  if (!hex(nonce)) refuse()
  return replyPrefix + [nonce, invitationDigest(original, 'A'), invitationDigest(raw, 'R'), raw].join(':')
}

export function readReply(original: string, text: string): { raw: string; nonce: string } {
  if (text.length > 65536 + 205 || !text.startsWith(replyPrefix)) refuse()
  const nonce = text.slice(replyPrefix.length, replyPrefix.length + 64)
  const raw = text.slice(text.lastIndexOf(':') + 1)
  if (text !== replyText(original, raw, nonce)) refuse()
  return { raw, nonce }
}

/** Use the context inspected by the engine for this exact signed invitation.
 * A successful parse is never evidence of consent, a receipt or admission. */
function transcript(joinCode: string, original: string, c: SignedContext, nonce: string): SafetyWordsTranscript {
  const join = readJoinCode(joinCode)
  if (!hex(c.inviterPersona) || c.joinerPersona !== join.persona || c.joinerDevice !== join.device ||
      c.joinerRz !== join.rendezvous || c.joinerHome !== join.leafHome || c.groupHome !== join.leafHome ||
      c.returnRoute.type !== 'PrivateOob' || safetyWordsCommitment(join.persona, nonce) !== join.commitment) refuse()
  return { inviterPersona: c.inviterPersona, inviteePersona: join.persona,
    joinCodeHash: safetyWordsHash(new TextEncoder().encode(joinCode)), invitationHash: invitationDigest(original, 'A'),
    commitment: join.commitment, nonce }
}

/** Inviter. Keep the original join code and check the signed destination before
 * importing a reply. Pass the transcript to prepareWords only after the import. */
export function openPrivateReply(joinCode: string, original: string, context: SignedContext, text: string) {
  const { raw, nonce } = readReply(original, text)
  return { raw, transcript: transcript(joinCode, original, context, nonce) }
}

/** Invitee. Keep one code in memory. Re-exporting the identical sealed reply
 * is allowed until close(). A new invitation needs a new code. */
export function startPrivateJoin(target: Target, random?: (bytes: Uint8Array) => Uint8Array) {
  const { persona, device, rendezvous, leafHome } = target
  if (![persona, device, rendezvous, leafHome].every(hex)) refuse()
  const draft = createSafetyWordsCommitment(persona, random)
  const text = ['PG1', 'join-code', persona, device, rendezvous, leafHome, draft.commitment].join(':')
  let bound: string | undefined
  return {
    text,
    /** Use only after native acceptance and export, with the inspected context. */
    reply(original: string, context: SignedContext, sealed: string) {
      if (!draft.nonce) refuse()
      const t = transcript(text, original, context, draft.nonce)
      const binding = t.invitationHash + invitationDigest(sealed, 'R') + t.inviterPersona
      if (bound !== undefined && binding !== bound) refuse()
      bound = binding
      return { text: replyText(original, sealed, draft.nonce), transcript: t }
    },
    close() { draft.nonce = '' },
  }
}

export function checkPrivatePaste(input: string, expect: Payload['kind'], original?: string): PasteCheck {
  if (input.length > max) return { ok: false, why: 'not-a-code' }
  let text = input.trim()
  for (const separator of ['\n\n', '\r\n\r\n']) {
    const prefix = COPY['C-P9-13'] + separator
    if (text.startsWith(prefix)) { text = text.slice(prefix.length); break }
  }
  if ('PG1:'.startsWith(text)) return { ok: false, why: 'incomplete' }
  if (!text.startsWith('PG1:')) return { ok: false, why: 'not-a-code' }
  const start = 'PG1:' + expect + ':'
  if (start.startsWith(text)) return { ok: false, why: 'incomplete' }
  if (!text.startsWith(start) || expect === 'home-pass') return { ok: false, why: 'wrong-kind' }
  try {
    if (expect === 'join-code') readJoinCode(text)
    else if (expect === 'invitation') readInvitation(text)
    else readReply(requireOriginal(original), text)
    return { ok: true, text }
  } catch { return { ok: false, why: 'mismatch' } }
}

/** A join code fits in one symbol. Keep VMI2 invitation frames intact.
 * Each VMI2 reply frame travels with the same reveal in a PG1 wrapper. */
class PrivateScan implements FrameScanner {
  readonly #reader?: InvitationQrScan
  #closed = false
  #nonce?: string
  constructor(private kind: Payload['kind'], private original?: string) {
    if (kind === 'home-pass') refuse()
    if (kind !== 'join-code') this.#reader = new InvitationQrScan(kind === 'reply' ? requireOriginal(original) : undefined)
  }
  get received() { return this.#reader?.received ?? 0 }
  get total() { return this.#reader?.total ?? 1 }
  close() { this.#closed = true; this.#nonce = undefined; this.original = undefined; this.#reader?.close() }
  read(frame: string): string | undefined {
    try {
      if (this.#closed || frame.length > 619) refuse()
      if (this.kind === 'join-code') { readJoinCode(frame); this.close(); return frame }
      if (this.kind === 'reply') {
        if (!frame.startsWith(replyPrefix)) refuse()
        const nonce = frame.slice(replyPrefix.length, replyPrefix.length + 64)
        if (!hex(nonce) || (this.#nonce !== undefined && this.#nonce !== nonce) || frame[replyPrefix.length + 64] !== ':') refuse()
        this.#nonce = nonce
        frame = frame.slice(replyPrefix.length + 65)
      }
      const raw = this.#reader!.read(frame)
      if (raw === undefined) return
      const text = this.kind === 'reply' ? replyText(requireOriginal(this.original), raw, this.#nonce!) : invitationText(raw)
      this.close()
      return text
    } catch { this.close(); refuse() }
  }
}

/** Use the locally retained original invitation for both sides of the reply. */
export function privateGroupCodec(original?: string): ExchangeCodec {
  return {
    frames({ kind, text }) {
      if (kind === 'join-code') { readJoinCode(text); return [text] }
      if (kind === 'invitation') return invitationQrFrames(readInvitation(text))
      if (kind !== 'reply') return refuse()
      const { raw, nonce } = readReply(requireOriginal(original), text)
      return invitationQrFrames(raw, original).map(frame => replyPrefix + nonce + ':' + frame)
    },
    scanner(kind) { return new PrivateScan(kind, original) },
  }
}
