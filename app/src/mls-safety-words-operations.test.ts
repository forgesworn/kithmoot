import { afterEach, beforeEach, expect, test, vi } from 'vitest'
// Room operations wired to a host that really runs the witnessed edits: the
// stored room is read in `before`, then the step, then `persist` saves it.
const mocks = vi.hoisted(() => ({ room: undefined as any, saved: [] as any[], process: vi.fn() }))
vi.mock('./mls-engine.js', () => ({ loadMlsEngine: async () => ({ Platform: class { free() {} }, Session: {} }) }))
vi.mock('./mls-room-store.js', async original => ({ ...await original<typeof import('./mls-room-store.js')>(),
  readMlsRoom: async () => structuredClone(mocks.room), saveMlsRoom: async (_tx: unknown, room: unknown) => { mocks.saved.push(structuredClone(room)); mocks.room = structuredClone(room) } }))
vi.mock('./mls-admin-storage-evidence-gate.js', () => ({ withAdminStorageEvidenceGate: (_p: string, _s: string, work: () => unknown) => work() }))
vi.mock('./mls-session-host.js', async original => {
  const actual = await original<typeof import('./mls-session-host.js')>()
  return { ...actual, BrowserMlsSessionHost: class {
    invalidate() {}
    async step(_context: unknown, _id: string, call: (s: unknown) => { value: unknown }, edits: any) {
      const tx = {}
      await edits.before?.(tx, session)
      const result = call(session)
      await edits.persist?.(tx, session, result.value)
      return { state: 'active', value: result.value }
    }
  } }
})
import { openPrivateReply, startPrivateJoin } from './mls-private-transfer.js'
import { BrowserMlsRoomOperations } from './mls-room-operations.js'
import { forgetDerivedSafetyWords, rememberRecordedReply } from './mls-safety-words-gate.js'
import { createSafetyWordsCommitment, safetyWords, safetyWordsBinding, safetyWordsHash, type SafetyWordsTranscript } from './mls-safety-words.js'

const h = '11'.repeat(32), CONTEXT = '33'.repeat(32), box = '55'.repeat(32)
const session = { profile: () => 'InvitationAdmins2', generation: () => 1n, homeBox: () => new Uint8Array(32), installation: () => null,
  phase: () => ({ type: 'PendingJoin' }), process: (...args: unknown[]) => mocks.process(...args) }
const pendingJoin = () => ({ version: 1, profile: 'InvitationAdmins2', session: h, name: 'Allotment', generation: '1', history: [],
  invitation: { groupId: h, groupInstallation: h, hostInstallation: h, localAnchor: h, adminSetCommitment: h, context: CONTEXT },
  binding: { device: h, credentialId: h, rendezvousKey: h, homeBox: box, installation: null },
  join: { operation: CONTEXT, adderRz: h, introductionBox: box, counter: '0', expiresAt: 2_000_000_000 } })
const context = { vault: { persona: h, principal: 'https://candidate.test', generation: 0 }, rendezvousKey: h, current: () => true } as any
const credential = { device: { device: h, credentialId: h, credentialExpiresAt: 2_000_000_000 }, credential: { pubkey: h, created_at: 1, tags: [], content: '', sig: h + h } }
const welcome = { mailbox: new Uint8Array(32), envelope: new Uint8Array([1, 2, 3]), homeBox: box, installation: '66'.repeat(32) }
let operations: BrowserMlsRoomOperations
beforeEach(() => {
  vi.clearAllMocks(); vi.stubEnv('DEV', false); vi.stubEnv('VITE_MLS_INVITATION_PROFILE', 'admin2')
  for (const flag of ['VITE_BROWSER_MLS_PREVIEW', 'VITE_BROWSER_MLS_INVITATION_PREVIEW', 'VITE_BROWSER_MLS_ADMIN_INVITATION_PREVIEW', 'VITE_MIXED_INVITATION_LAB', 'VITE_MIXED_VAULT_ENGINE']) vi.stubEnv(flag, '')
  mocks.room = pendingJoin(); mocks.saved = []
  mocks.process.mockImplementation(() => { throw new Error('Welcome processed') })
  operations = new BrowserMlsRoomOperations({} as any, {
    current: () => true,
    engineCredential: async () => ({ ok: true, value: { ...credential, revoked: [] } }),
    checkRoomDevice: async () => ({ ok: true, value: undefined }),
  } as any, () => 1_900_000_000)
})
afterEach(() => { vi.unstubAllEnvs(); forgetDerivedSafetyWords() })
// The invitee here is persona h; the inviter persona is 22...
function transcript(seed: number): SafetyWordsTranscript {
  const { nonce, commitment } = createSafetyWordsCommitment(h, bytes => bytes.fill(seed))
  return { inviterPersona: '22'.repeat(32), inviteePersona: h, joinCodeHash: safetyWordsHash(Uint8Array.of(seed)), invitationHash: safetyWordsHash(Uint8Array.of(seed, 1)), commitment, nonce }
}

test('an early confirm is not ready and leaves the Welcome held', async () => {
  expect(await operations.decideSafetyWords(context, h, 'confirmed')).toEqual({ state: 'refused', reason: 'safety-words-not-ready' })
  expect(await operations.decideSafetyWords(context, h, 'rejected')).toEqual({ state: 'refused', reason: 'safety-words-not-ready' })
  expect(mocks.saved).toEqual([])
  expect(await operations.process(context, h, welcome)).toEqual({ state: 'refused', reason: 'safety-words-unconfirmed' })
  expect(mocks.process).not.toHaveBeenCalled()
})

test('derivation needs the invitee\'s own transcript whose reveal opens the commitment', async () => {
  const t = transcript(1)
  expect(await operations.deriveSafetyWords(context, h, { ...t, nonce: '00'.repeat(32) })).toEqual({ state: 'refused', reason: 'safety-words-mismatch' })
  expect(await operations.deriveSafetyWords(context, h, { ...t, inviteePersona: '44'.repeat(32) })).toEqual({ state: 'refused', reason: 'wrong-invitation-context' })
  expect(await operations.decideSafetyWords(context, h, 'confirmed')).toEqual({ state: 'refused', reason: 'safety-words-not-ready' })
  expect(await operations.deriveSafetyWords(context, h, t)).toEqual({ state: 'active', value: { role: 'invitee', say: safetyWords(t).invitee } })
})

test('a confirmation bound to stale material does not release the Welcome', async () => {
  const first = transcript(1), second = transcript(2)
  await operations.deriveSafetyWords(context, h, first)
  expect(await operations.decideSafetyWords(context, h, 'confirmed')).toEqual({ state: 'active', value: { state: 'confirmed' } })
  // Different material derived since: the old confirmation counts as absent.
  await operations.deriveSafetyWords(context, h, second)
  expect(await operations.process(context, h, welcome)).toEqual({ state: 'refused', reason: 'safety-words-unconfirmed' })
  expect(mocks.process).not.toHaveBeenCalled()
  // The stale confirmation is gone from the record, not merely masked.
  expect(mocks.room.safetyWords).toEqual({})
  // So a lock or restart, which forgets the derived words, does not revive it.
  forgetDerivedSafetyWords()
  expect(await operations.process(context, h, welcome)).toEqual({ state: 'refused', reason: 'safety-words-unconfirmed' })
  expect(mocks.process).not.toHaveBeenCalled()
  expect(await operations.decideSafetyWords(context, h, 'confirmed')).toEqual({ state: 'refused', reason: 'safety-words-not-ready' })
})

test('the same material derived again keeps its confirmation, across a restart too', async () => {
  const t = transcript(1)
  await operations.deriveSafetyWords(context, h, t)
  await operations.decideSafetyWords(context, h, 'confirmed')
  await operations.deriveSafetyWords(context, h, t)
  expect(await operations.decideSafetyWords(context, h, 'confirmed')).toEqual({ state: 'active', value: { state: 'confirmed' } })
  forgetDerivedSafetyWords()
  await expect(operations.process(context, h, welcome)).rejects.toThrow('Welcome processed')
})

test('process refuses a pending join\'s Welcome before the engine sees it, until the invitee confirms', async () => {
  expect(await operations.process(context, h, welcome)).toEqual({ state: 'refused', reason: 'safety-words-unconfirmed' })
  expect(mocks.process).not.toHaveBeenCalled()
  const t = transcript(1)
  expect((await operations.deriveSafetyWords(context, h, t)).state).toBe('active')
  expect(await operations.decideSafetyWords(context, h, 'confirmed')).toEqual({ state: 'active', value: { state: 'confirmed' } })
  expect(mocks.saved.at(-1).safetyWords).toEqual({ [CONTEXT]: 'confirmed:' + safetyWordsBinding(t) })
  // Now the gate lets the record through to the engine.
  await expect(operations.process(context, h, welcome)).rejects.toThrow('Welcome processed')
  expect(mocks.process).toHaveBeenCalledOnce()
})

test('a rejected pending join never reaches the engine and cannot be confirmed later', async () => {
  await operations.deriveSafetyWords(context, h, transcript(1))
  expect(await operations.decideSafetyWords(context, h, 'rejected')).toEqual({ state: 'active', value: { state: 'rejected' } })
  expect(await operations.process(context, h, welcome)).toEqual({ state: 'refused', reason: 'safety-words-rejected' })
  expect(await operations.decideSafetyWords(context, h, 'confirmed')).toEqual({ state: 'refused', reason: 'safety-words-decided' })
  expect(mocks.process).not.toHaveBeenCalled()
  expect(mocks.room.safetyWords).toEqual({ [CONTEXT]: 'rejected' })
})

test('the inviter can only decide for an invitation it issued', async () => {
  mocks.room = { ...pendingJoin(), join: undefined, binding: { ...pendingJoin().binding, installation: '66'.repeat(32) },
    invitation: { ...pendingJoin().invitation, context: undefined, issued: ['44'.repeat(32)] } }
  delete mocks.room.join; delete mocks.room.invitation.context
  const joined = { ...session, homeBox: () => new Uint8Array(32).fill(0x55), installation: () => new Uint8Array(32).fill(0x66) }
  Object.assign(session, joined)
  try {
    expect(await operations.decideSafetyWords(context, h, 'confirmed', '77'.repeat(32))).toEqual({ state: 'refused', reason: 'invitation-absent' })
    expect(mocks.saved).toEqual([])
    expect(await operations.decideSafetyWords(context, h, 'rejected', '44'.repeat(32))).toEqual({ state: 'refused', reason: 'safety-words-not-ready' })
    const invitee = '22'.repeat(32), { nonce, commitment } = createSafetyWordsCommitment(invitee, bytes => bytes.fill(3))
    const asInviter = { inviterPersona: h, inviteePersona: invitee, joinCodeHash: safetyWordsHash(Uint8Array.of(3)), invitationHash: safetyWordsHash(Uint8Array.of(4)), commitment, nonce }
    // The inviter derives only after recording the reply on this page.
    expect(await operations.deriveSafetyWords(context, h, asInviter, '44'.repeat(32))).toEqual({ state: 'refused', reason: 'safety-words-not-ready' })
    // Stand-in for a successful record action (the real one runs the engine;
    // the Admin2 journey covers it in a browser).
    rememberRecordedReply(h, h, '44'.repeat(32))
    expect(await operations.deriveSafetyWords(context, h, asInviter, '44'.repeat(32))).toEqual({ state: 'active', value: { role: 'inviter', say: safetyWords(asInviter).inviter } })
    expect(await operations.decideSafetyWords(context, h, 'rejected', '44'.repeat(32))).toEqual({ state: 'active', value: { state: 'rejected' } })
    expect(mocks.room.safetyWords).toEqual({ ['44'.repeat(32)]: 'rejected' })
  } finally { Object.assign(session, { homeBox: () => new Uint8Array(32), installation: () => null }) }
})

test('a complete private transfer still holds the Welcome until this device decides', async () => {
  const inviterPersona = '22'.repeat(32)
  const draft = startPrivateJoin({ persona: h, device: h, rendezvous: h, leafHome: box })
  const signed = { inviterPersona, joinerPersona: h, joinerDevice: h, joinerRz: h, joinerHome: box,
    groupHome: box, returnRoute: { type: 'PrivateOob' as const } }
  const original = 'YWJj'
  const reply = draft.reply(original, signed, 'eHl6')
  const opened = openPrivateReply(draft.text, original, signed, reply.text)
  draft.close()
  const derived = await operations.deriveSafetyWords(context, h, reply.transcript)
  expect(derived).toEqual({ state: 'active', value: { role: 'invitee', say: safetyWords(opened.transcript).invitee } })
  expect(await operations.process(context, h, welcome)).toEqual({ state: 'refused', reason: 'safety-words-unconfirmed' })
  expect(mocks.process).not.toHaveBeenCalled()
  expect(await operations.decideSafetyWords(context, h, 'confirmed')).toEqual({ state: 'active', value: { state: 'confirmed' } })
  expect(mocks.saved.at(-1).safetyWords).toEqual({ [CONTEXT]: 'confirmed:' + safetyWordsBinding(opened.transcript) })
  expect(JSON.stringify(mocks.saved)).not.toContain(reply.transcript.nonce)
  await expect(operations.process(context, h, welcome)).rejects.toThrow('Welcome processed')
  expect(mocks.process).toHaveBeenCalledOnce()
})
