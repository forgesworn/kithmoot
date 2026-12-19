import { invitationFixture } from './mls-invitation-fixture.js'
import { BrowserMlsRoomDevelopmentPanel } from '../app/src/mls-room-development-panel.js'
const active = (label: string, r: any): any => { if (r?.state !== 'active') throw new Error(label + ': ' + r?.state + '/' + (r?.reason ?? '')); return r.value }
const refused = async (work: () => Promise<any>, expected: string | number) => {
  let result: any
  try { result = await work() }
  catch (error) {
    const native = error as { kind?: string; code?: string; number?: number }
    if (typeof expected === 'number' && native.kind === 'engine' && native.number === expected && native.code === 'AdminRequired') return true
    throw error
  }
  if (typeof expected !== 'string' || result?.state !== 'refused' || result.reason !== expected) throw new Error(`Expected exact refusal ${expected}; received ${JSON.stringify(result)}`)
  return true
}
async function added(f: any, from: string, to: string, observers: string[] = []) {
  const issued = active('issue', await f.issue(from, to)), accepted = active('accept', await f.accept(to, from, issued.authorization))
  const pending = active('pending state', await f.read(to))
  if (pending.adminRoles) throw new Error('Pending join exposed applied admin roles')
  active('record', await f.record(from, issued.authorization, accepted.response.envelope))
  const add = active('add', await f.add(from, issued.authorization, accepted.response.envelope)), committed = await f.commit(from, add, observers)
  if (committed.welcomes.length !== 1) throw new Error('Expected one real Welcome')
  active('welcome', await f.process(to, committed.welcomes[0]))
  const update = active('member Update', await f.update(to)); await f.commit(to, update, [from, ...observers])
}
async function deliver(f: any, from: string, to: string[], text: string) {
  const sent = active('send', await f.send(from, text)); for (const out of sent.outbound) for (const peer of to) active('receive', await f.process(peer, out))
}
export async function lifecycle() {
  const f: any = await invitationFixture('InvitationAdmins2')
  active('create', await f.create('alice')); await added(f, 'alice', 'bob')
  let a = active('admin read', await f.read('alice')), b = active('member read', await f.read('bob'))
  if (!a.adminRoles.ownIsAdmin || b.adminRoles.ownIsAdmin) throw new Error('Creator/member roles differ')
  const bobLeaf = b.members.find((m: any) => m.own).leafId, aliceLeaf = a.members.find((m: any) => m.own).leafId
  const memberInviteRefused = await refused(() => f.issue('bob', 'carol'), 195), memberRemoveRefused = await refused(() => f.remove('bob', aliceLeaf), 'admin-required')
  const lastRemoveRefused = await refused(() => f.remove('alice', aliceLeaf), 'last-admin'), lastDemoteRefused = await refused(() => f.role('alice', aliceLeaf, false, a.adminRoles.adminSetCommitment), 'last-admin')
  await deliver(f, 'bob', ['alice'], 'ordinary member message')
  const ordinaryDelivered = active('Alice receives member message', await f.read('alice')).history.some((entry: any) => entry.direction === 'received' && new TextDecoder().decode(entry.body) === 'ordinary member message')
  const original = a.adminRoles.adminSetCommitment
  const promote = active('promote exact member device', await f.role('alice', bobLeaf, true, original)); await f.commit('alice', promote, ['bob'])
  const staleRefused = await refused(() => f.role('alice', bobLeaf, false, original), 'stale-admin-policy')
  a = active('applied promotion', await f.read('alice')); b = active('applied member promotion', await f.read('bob'))
  if (!b.adminRoles.ownIsAdmin || a.adminRoles.adminSetCommitment === original) throw new Error('Promotion was not applied')
  const stored = active('stored policy', await f.saved('alice'))
  if (stored.profile !== 'InvitationAdmins2' || stored.invitation.adminSetCommitment !== a.adminRoles.adminSetCommitment) throw new Error('Protected policy did not track applied native roles')
  await f.restart('alice'); await f.restart('bob')
  a = active('restart admin', await f.read('alice')); b = active('restart promoted member', await f.read('bob'))
  if (!b.adminRoles.ownIsAdmin) throw new Error('Trusted restart lost applied roles')
  const snapshot = active('snapshot', await f.summary('alice'))
  const demote = active('demote creator device', await f.role('bob', aliceLeaf, false, b.adminRoles.adminSetCommitment)); await f.commit('bob', demote, ['alice'])
  const demotedInviteRefused = await refused(() => f.issue('alice', 'carol'), 195)
  await added(f, 'bob', 'carol', ['alice'])
  const remove = active('current admin removes demoted creator', await f.remove('bob', aliceLeaf)); await f.commit('bob', remove, ['alice', 'carol'])
  const later = active('post-removal send', await f.send('bob', 'after removal'))
  if (later.outbound.length !== 1) throw new Error('Expected one survivor record')
  const record = later.outbound[0]
  const survivor = active('post-removal receive', await f.process('carol', record))
  if (survivor.outcome?.type !== 'Accepted' || !active('survivor history', await f.read('carol')).history.some(
    (entry: any) => entry.direction === 'received' && new TextDecoder().decode(entry.body) === 'after removal',
  )) throw new Error('Survivor did not read the later message')
  f.restart('alice')
  const dropped = active('removed session', await f.process('alice', record))
  if (dropped.outcome?.type !== 'Dropped' || dropped.outcome.code !== 'WrongPhase' || dropped.events.length !== 0)
    throw new Error('Removed session did not refuse the survivor record at the phase check')
  return { memberInviteRefused, memberRemoveRefused, lastRemoveRefused, lastDemoteRefused, staleRefused, demotedInviteRefused,
    snapshotVersion: snapshot.snapshotVersion, removedPhase: active('removed', await f.read('alice')).phase.type,
    ordinaryDelivered, removedRecord: dropped.outcome.code,
    typedPolicyConsents: f.stats().invitationPolicyConsents.length, keeperActors: f.stats().packagesBy }
}
let panel: BrowserMlsRoomDevelopmentPanel | undefined
export function openPanel() { panel = new BrowserMlsRoomDevelopmentPanel(() => undefined); panel.open() }

export async function revokedInviter(inboxNode?: string) {
  const f = await invitationFixture('InvitationAdmins2', inboxNode)
  active('create', await f.create('alice'))
  const invitation = active('issue', await f.issue('alice', 'bob'))
  await f.observeIssuerTombstone('bob', 'alice')
  f.restart('bob')
  const before = f.stats().leafConsents
  try {
    await f.accept('bob', 'alice', invitation.authorization)
  } catch (error) {
    const native = error as { kind?: string; code?: string; number?: number }
    if (native.kind !== 'engine' || native.number !== 32 || native.code !== 'CredentialRevoked') throw error
    return { code: native.code, leafPrompts: f.stats().leafConsents - before }
  }
  throw new Error('The engine did not reject the revoked issuer')
}

export async function unrelatedRevocation(node?: string) {
  const control = await invitationFixture('InvitationAdmins2', node)
  active('control create', await control.create('alice'))
  const invitation = active('control issue', await control.issue('alice', 'bob'))
  await control.observeIssuerTombstone('bob', 'carol')
  control.restart('bob')
  active('unrelated credential', await control.accept('bob', 'alice', invitation.authorization))
  return { unrelatedAccepted: true }
}

// This lab exercises two different decisions. A signed deletion changes
// admission policy. Removing an existing member still needs an admin Commit.
export async function linkedDecisions(node: string) {
  if (!/^[0-9a-f]{64}$/.test(node)) throw Error('Missing Link peer')
  const refused = await revokedInviter(node)
  await unrelatedRevocation(node)

  const f = await invitationFixture('InvitationAdmins2', node)
  active('group create', await f.create('bob'))
  await added(f, 'bob', 'alice')
  await added(f, 'bob', 'carol', ['alice'])
  const own = active('member', await f.read('alice')).members.find((m: any) => m.own)
  if (!own || own.device !== f.metadata('alice').device) throw Error('Missing target device')
  await f.observeIssuerTombstone('bob', 'alice')
  f.restart('bob')
  const roster = active('before admin decision', await f.read('bob')).members
  if (!roster.some((m: any) => m.leafId === own.leafId && m.device === own.device)) throw Error('Premature removal')
  const removal = active('admin removal', await f.remove('bob', own.leafId))
  await f.commit('bob', removal, ['alice', 'carol'])
  f.restart('bob')
  const after = active('applied roster', await f.read('bob')).members
  if (after.some((m: any) => m.leafId === own.leafId || m.device === own.device)) throw Error('Stale removed member')
  await deliver(f, 'bob', ['carol'], 'surviving member control')
  const delivered = active('surviving member', await f.read('carol')).history.some((entry: any) =>
    entry.direction === 'received' && new TextDecoder().decode(entry.body) === 'surviving member control')
  return { refused, unrelatedAccepted: true, removedPhase: active('removed member', await f.read('alice')).phase.type,
    retainedUntilCommit: true, delivered }
}

/** E4 timing: the words are compared after the reply. Registration, Add and
 * Welcome adoption wait for each side's confirmation; a rejection abandons
 * the invitation on that side. Product build only (the gate is always on). */
export async function safetyWordsGate() {
  const f: any = await invitationFixture('InvitationAdmins2', undefined, { safetyWords: 'manual' })
  active('create', await f.create('alice'))
  const issued = active('issue', await f.issue('alice', 'bob')), accepted = active('accept', await f.accept('bob', 'alice', issued.authorization))
  const pending = active('pending join', await f.read('bob'))
  // A press before the words exist on that side records nothing.
  const inviteeEarly = await refused(() => f.words('bob', 'confirmed'), 'safety-words-not-ready')
  const inviterDeriveEarly = await refused(() => f.deriveWords('alice', issued.authorization), 'safety-words-not-ready')
  active('record reply', await f.record('alice', issued.authorization, accepted.response.envelope))
  const inviterEarly = await refused(() => f.words('alice', 'confirmed', issued.invitationId), 'safety-words-not-ready')
  const registrationBlocked = await refused(() => f.registrationRequest('alice', issued.authorization, accepted.response.envelope), 'safety-words-unconfirmed')
  const addBlocked = await refused(() => f.add('alice', issued.authorization, accepted.response.envelope), 'safety-words-unconfirmed')
  const inviterSays = active('inviter derives', await f.deriveWords('alice', issued.authorization))
  const inviteeSays = active('invitee derives', await f.deriveWords('bob', issued.authorization))
  const wordsDiffer = inviterSays.role === 'inviter' && inviteeSays.role === 'invitee' && inviterSays.say !== inviteeSays.say
  active('inviter confirms', await f.words('alice', 'confirmed', issued.invitationId))
  const add = active('add', await f.add('alice', issued.authorization, accepted.response.envelope)), committed = await f.commit('alice', add)
  if (committed.welcomes.length !== 1) throw new Error('Expected one real Welcome')
  const welcomeBlocked = await refused(() => f.process('bob', committed.welcomes[0]), 'safety-words-unconfirmed')
  const stillPending = active('still pending', await f.read('bob')).phase.type
  active('invitee confirms', await f.words('bob', 'confirmed'))
  active('welcome', await f.process('bob', committed.welcomes[0]))
  const joined = active('joined', await f.read('bob')).phase.type

  const second = active('issue carol', await f.issue('alice', 'carol')), carol = active('carol accepts', await f.accept('carol', 'alice', second.authorization))
  active('record carol reply', await f.record('alice', second.authorization, carol.response.envelope))
  active('inviter derives for carol', await f.deriveWords('alice', second.authorization))
  active('carol derives', await f.deriveWords('carol', second.authorization))
  active('inviter rejects', await f.words('alice', 'rejected', second.invitationId))
  const rejectedRegistration = await refused(() => f.registrationRequest('alice', second.authorization, carol.response.envelope), 'safety-words-rejected')
  const rejectedAdd = await refused(() => f.add('alice', second.authorization, carol.response.envelope), 'safety-words-rejected')
  const decisionFinal = await refused(() => f.words('alice', 'confirmed', second.invitationId), 'safety-words-decided')
  active('invitee rejects', await f.words('carol', 'rejected'))
  const carolWords = active('carol read', await f.read('carol')).joinWords
  return { pendingWords: pending.joinWords, inviteeEarly, inviterDeriveEarly, inviterEarly, wordsDiffer, registrationBlocked, addBlocked, welcomeBlocked, stillPending, joined,
    rejectedRegistration, rejectedAdd, decisionFinal, carolWords }
}

export { pairedJourney } from './paired-groups.browser-entry.js'
