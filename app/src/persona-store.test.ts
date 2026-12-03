import { describe, expect, it } from 'vitest'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { ORDINARY_SIGNET_KEYS as keys } from './ordinary-signet-snapshot.js'
import { pairingAnswer, personaConnection, personaSessionStorage, PersonaSessionStorage, PersonaStore, type PersonaConnection } from './persona-store.js'
import { bytesToHex } from '@noble/hashes/utils'
import type { EncryptedRendezvousRecord, RendezvousVaultStorage } from './rendezvous-vault.js'

const origin = 'https://kithmoot.example'

function memoryVault() {
  let key: CryptoKey | undefined
  let record: EncryptedRendezvousRecord | undefined
  return {
    withLock: async <T>(work: () => Promise<T>) => work(),
    key: async () => key,
    saveKey: async (value: CryptoKey) => { key = value },
    record: async () => record,
    put: async (value: EncryptedRendezvousRecord) => { record = value },
    remove: async () => { record = undefined },
    erase: async () => { key = record = undefined },
  } satisfies RendezvousVaultStorage
}

function approvedPersona(label: string) {
  const secret = generateSecretKey()
  const pubkey = getPublicKey(secret)
  const proof = finalizeEvent({ kind: 21236, content: '', created_at: 1024,
    tags: [['origin', origin], ['challenge', 'a'.repeat(64)], ['app', 'KithMoot']] }, secret)
  const storage = new PersonaSessionStorage({
    [keys.pubkey]: pubkey, [keys.authEvent]: JSON.stringify(proof), [keys.method]: 'nip07',
  })
  return personaConnection(storage, pubkey, label, origin)!
}

describe('saved signer personas', () => {
  it('reopens both approved connections with the selected persona after a restart', async () => {
    const work = approvedPersona('Work')
    const personal = approvedPersona('Personal')
    const storage = memoryVault()
    await new PersonaStore(origin, storage).add(personal, work)

    const restarted = new PersonaStore(origin, storage)
    expect(await restarted.selection()).toEqual({ active: personal.pubkey, personas: [
      { pubkey: personal.pubkey, label: 'Personal', method: 'nip07' },
      { pubkey: work.pubkey, label: 'Work', method: 'nip07' },
    ] })
    expect(await restarted.connection(work.pubkey)).toEqual(work)
    expect((await storage.key())?.extractable).toBe(false)
    expect(new TextDecoder().decode((await storage.record())?.ciphertext)).not.toContain(work.pubkey)
    await restarted.erase()
    expect(await storage.key()).toBeUndefined()
    expect(await restarted.selection()).toBeUndefined()
  })

  it('refuses a stale reconnect after a tab disconnects that persona', async () => {
    const work = approvedPersona('Work')
    const personal = approvedPersona('Personal')
    const storage = memoryVault()
    const store = new PersonaStore(origin, storage)
    await store.add(personal, work)
    const otherTab = new PersonaStore(origin, storage)
    await otherTab.disconnect(work.pubkey)
    await expect(store.select(work, work)).rejects.toThrow('signer connection changed')
    expect(await store.connection(work.pubkey)).toBeUndefined()
    expect((await store.selection())?.active).toBe(personal.pubkey)
  })

  it('refuses an approval when the stored proof is for a different identity', async () => {
    const work = approvedPersona('Work')
    const personal = approvedPersona('Personal')
    const store = new PersonaStore(origin, memoryVault())
    await store.add(work)
    await expect(store.add({ ...personal, session: work.session })).rejects.toThrow()
    expect((await store.selection())?.active).toBe(work.pubkey)
  })
})

/** A persona paired over NIP-46: signet-login left the client key it
 *  paired with in the working storage, as `login({ storage })` does. */
function pairedPersona(label: string, clientSk = bytesToHex(generateSecretKey())) {
  const secret = generateSecretKey()
  const pubkey = getPublicKey(secret)
  const proof = finalizeEvent({ kind: 21236, content: '', created_at: 1024,
    tags: [['origin', origin], ['challenge', 'a'.repeat(64)], ['app', 'KithMoot']] }, secret)
  const storage = new PersonaSessionStorage({
    [keys.pubkey]: pubkey, [keys.authEvent]: JSON.stringify(proof), [keys.method]: 'nip07', [keys.clientSk]: clientSk,
  })
  return personaConnection(storage, pubkey, label, origin)!
}

/** A persona with a remote-signer session saved before personas kept a
 *  client key of their own: its session reconnects with `bunkerClientSk`. */
function bunkerPersona(label: string, bunkerClientSk: string) {
  const secret = generateSecretKey()
  const pubkey = getPublicKey(secret)
  const proof = finalizeEvent({ kind: 21236, content: '', created_at: 1024,
    tags: [['origin', origin], ['challenge', 'a'.repeat(64)], ['app', 'KithMoot']] }, secret)
  const storage = new PersonaSessionStorage({
    [keys.pubkey]: pubkey, [keys.authEvent]: JSON.stringify(proof), [keys.method]: 'bunker',
    [keys.bunkerUri]: `bunker://${getPublicKey(generateSecretKey())}?relay=wss%3A%2F%2Frelay.example`, [keys.bunkerClientSk]: bunkerClientSk,
  })
  const connection = personaConnection(storage, pubkey, label, origin)
  if (!connection) throw new Error('fixture')
  return connection
}

/** Everything the store holds, decrypted, as one string. */
async function plaintext(storage: ReturnType<typeof memoryVault>): Promise<string> {
  const record = await storage.record(), key = await storage.key()
  if (!record || !key) return ''
  const bytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: record.nonce, additionalData: new TextEncoder().encode('kithmoot.signer-personas.v1') }, key, record.ciphertext)
  return new TextDecoder().decode(bytes)
}

describe('one signer client key per persona', () => {
  it('keeps each persona\'s own client key beside its connection, encrypted, and a different one for each', async () => {
    const work = pairedPersona('Work')
    const personal = pairedPersona('Personal')
    expect(work.clientSk).toMatch(/^[0-9a-f]{64}$/)
    expect(work.clientSk).not.toBe(personal.clientSk)
    const storage = memoryVault()
    await new PersonaStore(origin, storage).add(personal, work)
    const restarted = new PersonaStore(origin, storage)
    expect((await restarted.connection(work.pubkey))?.clientSk).toBe(work.clientSk)
    expect((await restarted.connection(personal.pubkey))?.clientSk).toBe(personal.clientSk)
    // Not in the summary the app draws from, and not readable at rest.
    expect(JSON.stringify(await restarted.selection())).not.toContain(work.clientSk!)
    expect(new TextDecoder().decode((await storage.record())?.ciphertext)).not.toContain(work.clientSk!)
  })

  it('refuses two personas with one client key', async () => {
    const work = pairedPersona('Work')
    const personal = pairedPersona('Personal', work.clientSk)
    const store = new PersonaStore(origin, memoryVault())
    await store.add(work)
    await expect(store.add(personal)).rejects.toThrow('cannot share a signer client key')
    expect((await store.selection())?.personas.map(p => p.pubkey)).toEqual([work.pubkey])
  })

  it('hands the same key back for that persona\'s next pairing, and nothing for a new persona', async () => {
    const work = pairedPersona('Work')
    const store = new PersonaStore(origin, memoryVault())
    await store.add(work)
    const saved = await store.connection(work.pubkey)
    // Reconnect falling through to the picker: the working storage signet-login
    // pairs from carries this persona's key, and none of its old session.
    const again = personaSessionStorage(saved, false)
    expect(again.getItem(keys.clientSk)).toBe(work.clientSk)
    expect(again.getItem(keys.pubkey)).toBeNull()
    // A restore keeps it too, and so does saving what the restore returned.
    const restoring = personaSessionStorage(saved)
    expect(restoring.getItem(keys.clientSk)).toBe(work.clientSk)
    const restored = personaConnection(restoring, work.pubkey, '', origin)!
    await store.select(saved!, restored)
    expect((await store.connection(work.pubkey))?.clientSk).toBe(work.clientSk)
    // Adding a persona starts empty: its pairing mints its own key.
    expect(personaSessionStorage(undefined, false).getItem(keys.clientSk)).toBeNull()
  })

  it('keeps the key when a pairing with no client key of its own replaces the connection', async () => {
    const work = pairedPersona('Work')
    const store = new PersonaStore(origin, memoryVault())
    await store.add(work)
    const { clientSk: _dropped, ...withoutKey } = work
    await store.add(withoutKey as PersonaConnection)
    expect((await store.connection(work.pubkey))?.clientSk).toBe(work.clientSk)
  })

  it('never keeps one persona\'s key for another who answered instead, and reads none back from a sign-in that showed none', () => {
    const work = pairedPersona('Work')
    const someoneElse = 'f'.repeat(64)
    expect(pairingAnswer(work, work.pubkey, 'bunker')).toBe('own')
    expect(pairingAnswer(work, someoneElse, 'bunker')).toBe('another')
    expect(pairingAnswer(work, someoneElse, 'redirect')).toBe('another')
    // Signing in another way from Reconnect: an extension, Amber or a pasted
    // key shows no client key, so whoever answers is accepted without one.
    for (const method of ['nip07', 'amber', 'nsec']) {
      expect(pairingAnswer(work, someoneElse, method)).toBe('keyless')
      expect(pairingAnswer(work, work.pubkey, method)).toBe('keyless')
    }
    // A new persona, or one with no key yet, keeps what its pairing minted.
    expect(pairingAnswer(undefined, someoneElse, 'bunker')).toBe('own')
    expect(pairingAnswer({ pubkey: work.pubkey }, someoneElse, 'bunker')).toBe('own')
  })

  it('a sign-in another way from Reconnect saves the persona that answered without the reconnecting persona\'s key', async () => {
    const work = pairedPersona('Work')
    const store = new PersonaStore(origin, memoryVault())
    await store.add(work)
    const expected = await store.connection(work.pubkey)
    // The working storage carries Work's key; an extension answers as Personal.
    const storage = personaSessionStorage(expected, false)
    const personal = approvedPersona('Personal')
    for (const [key, value] of Object.entries(personal.session)) storage.setItem(key, value)
    const answer = pairingAnswer(expected, personal.pubkey, 'nip07')
    expect(answer).toBe('keyless')
    const connection = personaConnection(storage, personal.pubkey, 'Personal', origin, answer === 'own')!
    expect(connection.clientSk).toBeUndefined()
    await store.add(connection)
    expect((await store.connection(personal.pubkey))?.clientSk).toBeUndefined()
    expect((await store.connection(work.pubkey))?.clientSk).toBe(work.clientSk)
  })

  it('a reconnect the signer answers as another persona retires the reconnecting persona\'s key', async () => {
    const work = pairedPersona('Work')
    const personal = pairedPersona('Personal')
    const store = new PersonaStore(origin, memoryVault())
    await store.add(personal, work)
    const expected = (await store.connection(work.pubkey))!
    expect(pairingAnswer(expected, personal.pubkey, 'bunker')).toBe('another')
    await store.retireClientKey(expected.pubkey, expected.clientSk!)
    const after = await store.connection(work.pubkey)
    expect(after?.clientSk).toBeUndefined()
    // Its next pairing starts empty and mints a fresh key.
    expect(personaSessionStorage(after, false).getItem(keys.clientSk)).toBeNull()
    expect((await store.connection(personal.pubkey))?.clientSk).toBe(personal.clientSk)
    // A stale retire, for a key the persona no longer holds, changes nothing.
    await store.retireClientKey(personal.pubkey, work.clientSk!)
    expect((await store.connection(personal.pubkey))?.clientSk).toBe(personal.clientSk)
  })

  it('a retired key stays retired: the session it reconnects with is not offered again, through restore and select, until a pairing saves a new key', async () => {
    const key = bytesToHex(generateSecretKey())
    const work = { ...bunkerPersona('Work', key), clientSk: key }
    const store = new PersonaStore(origin, memoryVault())
    await store.add(work)
    expect((await store.connection(work.pubkey))?.clientSk).toBe(key)
    await store.retireClientKey(work.pubkey, key)
    const retired = (await store.connection(work.pubkey))!
    expect(retired.clientSk).toBeUndefined()
    expect(personaSessionStorage(retired, false).getItem(keys.clientSk)).toBeNull()
    // A restore of its saved session, then saving what it returned, does not bring the key back.
    const restored = personaConnection(personaSessionStorage(retired), work.pubkey, '', origin)!
    await store.select(retired, restored)
    expect((await store.connection(work.pubkey))?.clientSk).toBeUndefined()
    // Nor does a sign-in that showed no key.
    const { clientSk: _k, ...keyless } = restored
    await store.add(keyless as PersonaConnection)
    expect((await store.connection(work.pubkey))?.clientSk).toBeUndefined()
    // A pairing that minted a fresh key saves it, and the persona offers that from then on.
    const fresh = bytesToHex(generateSecretKey())
    await store.add({ ...bunkerPersona('Work', fresh), pubkey: work.pubkey, session: { ...work.session, [keys.bunkerClientSk]: fresh }, clientSk: fresh })
    expect((await store.connection(work.pubkey))?.clientSk).toBe(fresh)
  })

  it('retiring a key only offered from an old session stops it being offered', async () => {
    const key = bytesToHex(generateSecretKey())
    const work = bunkerPersona('Work', key)
    const store = new PersonaStore(origin, memoryVault())
    await store.add(work)
    const offered = (await store.connection(work.pubkey))!
    expect(offered.clientSk).toBe(key)
    await store.retireClientKey(offered.pubkey, offered.clientSk!)
    expect((await store.connection(work.pubkey))?.clientSk).toBeUndefined()
  })

  it('a persona saved before it had a key of its own offers the key its session paired with, unless another persona uses it', async () => {
    const shared = bytesToHex(generateSecretKey())
    const work = bunkerPersona('Work', shared)
    const store = new PersonaStore(origin, memoryVault())
    await store.add(work)
    expect(work.clientSk).toBeUndefined()
    const offered = await store.connection(work.pubkey)
    expect(offered?.clientSk).toBe(shared)
    expect(personaSessionStorage(offered, false).getItem(keys.clientSk)).toBe(shared)

    // Two old sessions that paired with one key: neither is offered it.
    const personal = bunkerPersona('Personal', shared)
    await store.add(personal)
    expect((await store.connection(work.pubkey))?.clientSk).toBeUndefined()
    expect((await store.connection(personal.pubkey))?.clientSk).toBeUndefined()
    // And no persona may take as its own a key another's session uses.
    const third = pairedPersona('Third', shared)
    await expect(store.add(third)).rejects.toThrow('cannot share a signer client key')
  })

  it('never copies the browser\'s single-account client key into a persona', () => {
    const work = pairedPersona('Work')
    const local = new PersonaSessionStorage({ ...work.session, [keys.clientSk]: work.clientSk! })
    expect(personaConnection(local, work.pubkey, '', origin, false)?.clientSk).toBeUndefined()
  })

  it('erases the key when the persona is removed', async () => {
    const work = pairedPersona('Work')
    const personal = pairedPersona('Personal')
    const storage = memoryVault()
    const store = new PersonaStore(origin, storage)
    await store.add(personal, work)
    await store.disconnect(work.pubkey)
    expect(await store.connection(work.pubkey)).toBeUndefined()
    const held = await plaintext(storage)
    expect(held).not.toContain(work.clientSk!)
    expect(held).toContain(personal.clientSk!)
  })

  it('erases the signed-in persona\'s key on sign-out, as signOutOfNostr disconnects it', async () => {
    const work = pairedPersona('Work')
    const personal = pairedPersona('Personal')
    const storage = memoryVault()
    const store = new PersonaStore(origin, storage)
    await store.add(personal, work)
    // signOutOfNostr: personaStore().disconnect(account.pubkey) for the active persona.
    const after = await store.disconnect((await store.selection())!.active!)
    expect(after.active).toBeNull()
    expect(await plaintext(storage)).not.toContain(personal.clientSk!)
  })

  it('erases every key on Forget this browser', async () => {
    const work = pairedPersona('Work')
    const storage = memoryVault()
    const store = new PersonaStore(origin, storage)
    await store.add(work)
    await store.erase()
    expect(await storage.record()).toBeUndefined()
    expect(await storage.key()).toBeUndefined()
    expect(await store.connection(work.pubkey)).toBeUndefined()
  })
})
