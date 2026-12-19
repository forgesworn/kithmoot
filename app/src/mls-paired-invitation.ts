import type { AdminInvitationContext } from '../../src/vmls/admin-invitation.js'
import type { BrowserMlsRoomDevelopmentOwner } from './mls-room-development-owner.js'
import type { BrowserMlsDeliveryDriver } from './mls-delivery-driver.js'
import { base64Decode, base64Encode } from './mls-vault.js'
import { checkPrivatePaste, invitationText, openPrivateReply, privateGroupCodec, readInvitation, readJoinCode, startPrivateJoin } from './mls-private-transfer.js'
import { checkSpokenPhrase, safetyWords, type SafetyWordsTranscript } from './mls-safety-words.js'
import type { Payload } from './private-groups/contract.js'

export type InvitationOperation = BrowserMlsRoomDevelopmentOwner['invitation']
type Action = Parameters<InvitationOperation>[1]
type Driver = Pick<BrowserMlsDeliveryDriver, 'prepareWords' | 'confirmWords' | 'rejectWords'>
type Issued = { session: string; code: string; signed: AdminInvitationContext }
type Comparison = { session: string; invitationId?: string; transcript: SafetyWordsTranscript; expiresAt: number }
function refuse(): never { throw new Error('Check the current private invitation and try again.') }
function bytes(text: string): Uint8Array { return base64Decode(text) ?? refuse() }

/** One foreground exchange for two already paired devices. The owner supplies
 * verified device details and asks for consent. Only the engine can admit a
 * device. No transport data goes into storage or the ordinary composer. */
export class PairedInvitation {
  #draft?: ReturnType<typeof startPrivateJoin>
  #issued?: Issued
  #original?: string
  #comparison?: Comparison
  #sealed?: string
  #confirmed = false
  #shown = false
  #finished = false
  #pending = false
  #closed = false
  constructor(private route: string, private run: InvitationOperation, private driver: Driver,
    private current: () => boolean) {}

  close() {
    this.#closed = true
    this.#draft?.close()
    this.#draft = this.#issued = this.#original = this.#comparison = this.#sealed = undefined
  }

  #check() {
    if (this.#closed || !this.current()) { this.close(); refuse() }
  }

  codec() { this.#check(); return privateGroupCodec(this.#original) }
  checkPaste(text: string, kind: Payload['kind']) {
    this.#check()
    return checkPrivatePaste(text, kind, this.#original)
  }

  async #work<T>(operation: () => Promise<T>): Promise<T> {
    this.#check()
    if (this.#pending) refuse()
    this.#pending = true
    try {
      const value = await operation()
      this.#check()
      return value
    } finally { this.#pending = false }
  }

  async #owner(action: Action) {
    this.#check()
    try {
      const answer = await this.run(this.route, action)
      this.#check()
      if (answer.state !== 'done' || answer.value?.state !== 'active') refuse()
      return answer.value.value
    } finally {
      if ('authorization' in action) action.authorization.fill(0)
      if ('envelope' in action) action.envelope.fill(0)
      if ('receipt' in action) action.receipt.fill(0)
      if ('request' in action) action.request.fill(0)
    }
  }

  joinCode(): Promise<Payload> {
    return this.#work(async () => {
      if (this.#draft || this.#issued || this.#finished) refuse()
      const { target } = await this.#owner({ type: 'join-target' })
      this.#draft = startPrivateJoin(target)
      return { kind: 'join-code' as const, text: this.#draft.text }
    })
  }

  issue(session: string, code: string, expiresAt: number): Promise<Payload> {
    return this.#work(async () => {
      if (this.#issued || this.#draft || this.#finished) refuse()
      const { persona, device, rendezvous, leafHome } = readJoinCode(code)
      const answer = await this.#owner({ type: 'issue', session, target: { persona, device, rendezvous, leafHome, expiresAt } })
      const signed: AdminInvitationContext = answer.signedContext
      try {
        if (!signed || answer.session !== session || signed.invitationId !== answer.invitationId ||
            signed.joinerPersona !== persona || signed.joinerDevice !== device || signed.joinerRz !== rendezvous ||
            signed.joinerHome !== leafHome || signed.groupHome !== leafHome || signed.returnRoute.type !== 'PrivateOob') refuse()
        const raw = base64Encode(answer.authorization)
        const text = invitationText(raw)
        this.#original = raw
        this.#issued = { session, code, signed }
        return { kind: 'invitation' as const, text }
      } finally { answer.authorization?.fill(0) }
    })
  }

  /** The expected inviter must be selected independently of the received code. */
  accept(text: string, expectedInviterPersona: string, name: string): Promise<Payload> {
    return this.#work(async () => {
      if (!this.#draft || this.#comparison) refuse()
      const original = readInvitation(text)
      const answer = await this.#owner({ type: 'accept', authorization: bytes(original), expectedInviterPersona, name })
      const signed: AdminInvitationContext = answer.signedContext
      try {
        if (!signed || signed.inviterPersona !== expectedInviterPersona || !answer.session) refuse()
        const result = this.#draft.reply(original, signed, base64Encode(answer.response.envelope))
        this.#original = original
        this.#comparison = { session: answer.session, transcript: result.transcript, expiresAt: signed.expiresAt }
        return { kind: 'reply' as const, text: result.text }
      } finally { answer.response?.envelope?.fill(0) }
    })
  }

  record(text: string) {
    return this.#work(async () => {
      if (!this.#issued || !this.#original || this.#comparison) refuse()
      const { session, code, signed } = this.#issued
      const { raw, transcript } = openPrivateReply(code, this.#original, signed, text)
      await this.#owner({ type: 'record', session, authorization: bytes(this.#original), envelope: bytes(raw) })
      this.#sealed = raw
      this.#comparison = { session, transcript, invitationId: signed.invitationId, expiresAt: signed.expiresAt }
    })
  }

  #ready() {
    if (!this.#comparison || this.#confirmed || !(this.#comparison.expiresAt > Date.now() / 1000)) refuse()
    return this.#comparison
  }

  compare() {
    return this.#work(async () => {
      const { session, transcript, invitationId } = this.#ready()
      this.#shown = false
      const reading = await this.driver.prepareWords(session, transcript, invitationId)
      if (reading.state !== 'ready' || reading.say !== safetyWords(transcript)[invitationId ? 'inviter' : 'invitee']) refuse()
      this.#shown = true
      return { session, say: reading.say }
    })
  }

  /** A mismatch allows correction. A deliberate rejection ends this exchange. */
  decide(heard: string | null) {
    return this.#work(async () => {
      const { session, transcript, invitationId } = this.#ready()
      if (!this.#shown) refuse()
      if (heard !== null && (heard.length > 512 || !checkSpokenPhrase(transcript, invitationId ? 'invitee' : 'inviter', heard))) refuse()
      const answer = await (heard === null ? this.driver.rejectWords(session, invitationId) : this.driver.confirmWords(session, invitationId))
      if (answer.state !== (heard === null ? 'rejected' : 'confirmed')) refuse()
      this.#finished = true
      this.#confirmed = answer.state === 'confirmed'
      this.#comparison = undefined
      this.#draft?.close()
      this.#draft = undefined
      if (!this.#confirmed) { this.#issued = undefined; this.#sealed = undefined; this.#original = undefined }
      return answer.state
    })
  }

  #approved() {
    if (!this.#confirmed || !this.#issued || !this.#original || !this.#sealed || !(this.#issued.signed.expiresAt > Date.now() / 1000)) refuse()
    return { session: this.#issued.session, authorization: bytes(this.#original), envelope: bytes(this.#sealed) }
  }

  registrationRequest(): Promise<Uint8Array> {
    return this.#work(async () => (await this.#owner({ type: 'registration-request', ...this.#approved() })).registrationRequest)
  }
  /** The requesting admin also needs independent storage authority on
   * this exact home. Its signed receipt stays inside the live exchange. */
  registerAndAdd() {
    return this.#work(async () => {
      const requested = await this.#owner({ type: 'registration-request', ...this.#approved() })
      const request = requested?.registrationRequest
      if (!(request instanceof Uint8Array) || !request.length) refuse()
      const result = await this.#owner({ type: 'register-package', request })
      const receipt = result?.registrationReceipt
      if (!(receipt instanceof Uint8Array) || !receipt.length) refuse()
      try {
        await this.#owner({ type: 'add', ...this.#approved(), receipt })
        this.#issued = undefined; this.#sealed = undefined; this.#original = undefined
      } finally { receipt.fill(0) }
    })
  }

  add(receipt: Uint8Array) {
    return this.#work(async () => {
      await this.#owner({ type: 'add', ...this.#approved(), receipt: receipt.slice() })
      this.#issued = undefined; this.#sealed = undefined; this.#original = undefined
    })
  }
}
