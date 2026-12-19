// Generates private-group-safety-words.json from fixed public inputs. It
// assembles every hash by hand with node:crypto and takes only the word
// derivation from spoken-token, without importing app/src/mls-safety-words.ts.
// Run: node vectors/generate-private-group-safety-words.mjs
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { deriveDirectionalPair } from 'spoken-token'

const COMMIT = 'kithmoot:private-group-invite:commit:v1'
const MATERIAL = 'kithmoot:private-group-invite:words-material:v1'
const NAMESPACE = 'kithmoot:private-group-invite:v1'
const ROLES = ['inviter', 'invitee']
const COUNT = 3
// SHA-256 of spoken-token's conformance/en-v1.txt (the words list).
const WORDLIST_SHA256 = '0334930ebdfbc76e81ec914515d7567ca85738a6bf3069249d97df951d44661c'
const sha = text => createHash('sha256').update(text).digest('hex')
const json = fields => sha(JSON.stringify(fields))

function suite(id, inviterPersona, inviteePersona, seed) {
  const nonce = sha('kithmoot e4 public test nonce ' + seed)
  const commitment = json([COMMIT, inviteePersona, nonce])
  const transcript = { inviterPersona, inviteePersona, joinCodeHash: sha('kithmoot e4 public test join code ' + seed),
    invitationHash: sha('kithmoot e4 public test invitation ' + seed), commitment, nonce }
  const materialFields = [MATERIAL, inviterPersona, inviteePersona, transcript.joinCodeHash, transcript.invitationHash, commitment, nonce]
  const secret = json(materialFields)
  const expected = deriveDirectionalPair(secret, NAMESPACE, ROLES, 0, { format: 'words', count: COUNT })
  if (expected.inviter === expected.invitee) throw new Error('Pick another seed: the phrases collide.')
  const cases = [['inviter', 'invitee'], ['invitee', 'inviter']].map(([speaker, listener]) => {
    const reversed = expected[speaker].split(' ').reverse().join(' ')
    if (reversed === expected[speaker]) throw new Error('Pick another seed: a phrase reads the same reversed.')
    return { id: `${id}-${speaker}`, context: NAMESPACE, counter: 0, encoding: { format: 'words', count: COUNT },
      roles: [speaker, listener], speaker, expected: { inviter: expected.inviter, invitee: expected.invitee },
      checks: [
        { counter: 0, input: expected[speaker], tolerance: 0, status: 'valid' },
        { counter: 0, input: expected[listener], tolerance: 0, status: 'invalid' },
        { counter: 0, input: reversed, tolerance: 0, status: 'invalid' },
        { counter: 1, input: expected[speaker], tolerance: 0, status: 'invalid' },
      ] }
  })
  return { id, kithmoot: { transcript, materialFields }, version: 2, secret, sha256: WORDLIST_SHA256, cases }
}

const file = {
  description: 'KithMoot Private group safety words (E4). Public test inputs only; never use them as credentials. Each suite has the spoken-token conformance shape (version 2) plus a kithmoot block with the transcript.',
  commitment: 'sha256(compact JSON [commitDomain, inviteePersona, nonce]) as lowercase hex',
  material: 'sha256(compact JSON materialFields) as lowercase hex; materialFields = [materialDomain, inviterPersona, inviteePersona, joinCodeHash, invitationHash, commitment, nonce]',
  commitDomain: COMMIT, materialDomain: MATERIAL, namespace: NAMESPACE, roles: ROLES, wordCount: COUNT, counter: 0, tolerance: 0,
  suites: [suite('two-people', '11'.repeat(32), '22'.repeat(32), 'a'), suite('own-second-device', '44'.repeat(32), '44'.repeat(32), 'b')],
}
writeFileSync(new URL('./private-group-safety-words.json', import.meta.url), JSON.stringify(file, null, 2) + '\n')
