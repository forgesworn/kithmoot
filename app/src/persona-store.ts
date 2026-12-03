import type { SignetStorage } from 'signet-login'
import { sanitiseDisplayName } from '../../src/display-name.js'
import { ORDINARY_SIGNET_KEYS as keys, validateOrdinarySignetSnapshot } from './ordinary-signet-snapshot.js'
import { BrowserRendezvousVaultStorage, type RendezvousVaultStorage } from './rendezvous-vault.js'

const SESSION_KEYS: readonly string[] = [keys.pubkey, keys.method, keys.authEvent, keys.bunkerUri, keys.bunkerClientSk, keys.expiresAt, keys.displayName]
const AAD = new TextEncoder().encode('kithmoot.signer-personas.v1')
const MAX_BYTES = 2 * 1024 * 1024

export interface Persona {
  pubkey: string
  label: string
  method: 'bunker' | 'nip07'
}

export interface PersonaConnection extends Persona {
  session: Readonly<Record<string, string>>
  /**
   * This persona's own long-lived NIP-46 client secret (hex), the one
   * signet-login keeps as `signet:login.clientSk` for a single account.
   * Every new pairing for this persona from this browser presents it, so a
   * hardware signer that binds client keys keeps approving it instead of
   * asking again and evicting another binding. One per persona, never
   * shared between them: a shared key would let the signer's relays link
   * one person's personas. Kept only inside the encrypted store, erased with
   * the persona, and never logged or shown.
   */
  clientSk?: string
  /**
   * Set when the signer answered this persona's client key as another
   * persona (`retireClientKey`): its session key is not offered as its
   * client key again, so its next pairing mints a fresh one. Cleared when
   * a pairing saves a new key.
   */
  clientKeyRetired?: true
}

export interface PersonaSelection {
  active: string | null
  personas: Persona[]
}

interface SavedPersonas {
  active: string | null
  connections: PersonaConnection[]
}

/** Pair and restore one signer in private working memory. The SDK may clear
 * its input after a refusal, so it never works directly on a saved persona. */
export class PersonaSessionStorage implements SignetStorage {
  #values: Map<string, string>
  constructor(session: Readonly<Record<string, string>> = {}) { this.#values = new Map(Object.entries(session)) }
  getItem(key: string): string | null { return this.#values.get(key) ?? null }
  setItem(key: string, value: string): void { this.#values.set(key, value) }
  removeItem(key: string): void { this.#values.delete(key) }
}

const CLIENT_SK = /^[0-9a-f]{64}$/

/** Whether a persona holds `clientSk`, or its session reconnects with it. */
function usesClientKey(persona: PersonaConnection | undefined, clientSk: string): boolean {
  return persona?.clientSk === clientSk || persona?.session?.[keys.bunkerClientSk]?.toLowerCase() === clientSk
}

/** `withClientKey: false` for the single-account location in localStorage:
 *  its `signet:login.clientSk` is the browser's, never copied to a persona. */
export function personaConnection(storage: Pick<Storage, 'getItem'>, pubkey: string, label: string, origin: string, withClientKey = true): PersonaConnection | undefined {
  const session: Record<string, string> = {}
  for (const key of SESSION_KEYS) {
    const value = storage.getItem(key)
    if (value !== null) session[key] = value
  }
  const method = session[keys.method]
  if (session[keys.pubkey] !== pubkey || (method !== 'nip07' && method !== 'bunker')) return undefined
  const clientSk = withClientKey ? storage.getItem(keys.clientSk)?.toLowerCase() : undefined
  validateOrdinarySignetSnapshot(new Map(Object.entries({ ...session, ...(clientSk ? { [keys.clientSk]: clientSk } : {}) })),
    { kind: 'browser', origin, appName: 'KithMoot', account: pubkey })
  return { pubkey, method, label: sanitiseDisplayName(label || session[keys.displayName] || '') ?? '', session,
    ...(clientSk && CLIENT_SK.test(clientSk) ? { clientSk } : {}) }
}

/**
 * Working storage for signing in as a persona: its saved session, if any,
 * and its own client key, which signet-login then uses for any new pairing
 * (`loadOrCreatePersistentClientSkFromStorage`). With no saved persona it
 * is empty, and a new pairing mints a fresh key that becomes that persona's.
 */
export function personaSessionStorage(saved?: Pick<PersonaConnection, 'session' | 'clientSk'>, withSession = true): PersonaSessionStorage {
  return new PersonaSessionStorage({ ...(saved && withSession ? saved.session : {}), ...(saved?.clientSk ? { [keys.clientSk]: saved.clientSk } : {}) })
}

/** Whether a sign-in method showed the signer a NIP-46 client key: a
 *  remote-signer pairing, or Signet's redirect, which pairs behind it. An
 *  extension, Amber or a pasted key shows none. */
export function presentsClientKey(method: string): boolean {
  return method === 'bunker' || method === 'redirect'
}

/**
 * What a sign-in started for `expected` (Reconnect on a saved persona, or
 * nothing for a new one) means for client keys, from who answered and how:
 *
 * - `keyless`: no client key was shown, so none is read back for the
 *   persona that answered, whoever it is (signing in another way).
 * - `another`: `expected`'s key was shown and a different persona answered.
 *   The signer has now seen that key as both, so it is never kept for the
 *   one that answered and `expected` gives it up (`retireClientKey`).
 * - `own`: the key read back belongs to the persona that answered.
 */
export function pairingAnswer(expected: Pick<PersonaConnection, 'pubkey' | 'clientSk'> | undefined, pubkey: string, method: string): 'own' | 'keyless' | 'another' {
  if (!presentsClientKey(method)) return 'keyless'
  return expected?.clientSk !== undefined && expected.pubkey !== pubkey ? 'another' : 'own'
}

export function forgetLegacyPersonaConnection(storage: Pick<Storage, 'removeItem'>): void {
  for (const key of Object.values(keys)) storage.removeItem(key)
}

/** The whole selection commits with its connections. A single non-extractable
 * device key protects the credentials and local names. The storage lock
 * serialises changes from multiple tabs, including key creation and erasure. */
export class PersonaStore {
  constructor(private readonly origin: string, private readonly storage: RendezvousVaultStorage =
    new BrowserRendezvousVaultStorage('kithmoot-signer-personas-v1')) {}

  async selection(): Promise<PersonaSelection | undefined> {
    return this.#locked(async () => {
      const saved = await this.#read()
      return saved && this.#summary(saved)
    })
  }

  /** A saved persona. One saved before personas kept a client key of their
   *  own offers its session's reconnect key instead, which is the key it
   *  paired with, unless another persona holds or uses that key. */
  async connection(pubkey: string): Promise<PersonaConnection | undefined> {
    return this.#locked(async () => {
      const saved = await this.#read()
      const persona = saved?.connections.find(found => found.pubkey === pubkey)
      if (!saved || !persona || persona.clientSk || persona.clientKeyRetired) return persona
      const seed = persona.session[keys.bunkerClientSk]?.toLowerCase()
      if (!seed || !CLIENT_SK.test(seed) || saved.connections.some(other => other !== persona && usesClientKey(other, seed))) return persona
      return { ...persona, clientSk: seed }
    })
  }

  /** `pubkey` stops offering `clientSk` to new pairings, after the signer
   *  answered it as somebody else; its next pairing mints a fresh key. The
   *  key may be its own or the one its session was offering. Its saved
   *  session still reconnects with the key it holds: a remote-signer
   *  session cannot be kept without it. */
  async retireClientKey(pubkey: string, clientSk: string): Promise<void> {
    await this.#locked(async () => {
      const saved = await this.#read()
      const persona = saved?.connections.find(found => found.pubkey === pubkey)
      if (!saved || !persona || !usesClientKey(persona, clientSk.toLowerCase())) return
      const { clientSk: _retired, ...kept } = persona
      await this.#write({ ...saved, connections: saved.connections.map(found => found === persona ? { ...kept, clientKeyRetired: true as const } : found) })
    })
  }

  async add(selected: PersonaConnection, previous?: PersonaConnection): Promise<PersonaSelection> {
    return this.#locked(async () => {
      const saved = (await this.#read()) ?? { active: null, connections: [] }
      const connections = saved.connections.filter(persona => persona.pubkey !== selected.pubkey)
      if (previous && previous.pubkey !== selected.pubkey && !connections.some(persona => persona.pubkey === previous.pubkey)) {
        connections.push(previous)
      }
      const earlier = saved.connections.find(persona => persona.pubkey === selected.pubkey)
      // A pairing that minted no key of its own (an extension) keeps the one
      // it had, and a retired key stays retired until a new one is saved.
      const clientSk = selected.clientSk ?? earlier?.clientSk
      const { clientKeyRetired: _flag, ...fresh } = selected
      const retired = !clientSk && (selected.clientKeyRetired || earlier?.clientKeyRetired)
      return this.#write({ active: selected.pubkey, connections: [
        { ...fresh, label: selected.label || earlier?.label || '', ...(clientSk ? { clientSk } : {}), ...(retired ? { clientKeyRetired: true as const } : {}) }, ...connections] })
    })
  }

  async select(expected: PersonaConnection, restored: PersonaConnection): Promise<PersonaSelection> {
    return this.#locked(async () => {
      const saved = await this.#read()
      const current = saved?.connections.find(persona => persona.pubkey === expected.pubkey)
      if (!saved || !current || restored.pubkey !== expected.pubkey ||
          SESSION_KEYS.some(key => current.session[key] !== expected.session[key])) {
        throw new Error('This signer connection changed. Open Personas and choose it again.')
      }
      const clientSk = restored.clientSk ?? current.clientSk
      const { clientKeyRetired: _flag, ...fresh } = restored
      const retired = !clientSk && current.clientKeyRetired
      return this.#write({ active: restored.pubkey, connections: [
        { ...fresh, label: current.label, ...(clientSk ? { clientSk } : {}), ...(retired ? { clientKeyRetired: true as const } : {}) }, ...saved.connections.filter(persona => persona !== current),
      ] })
    })
  }

  async disconnect(pubkey?: string): Promise<PersonaSelection> {
    return this.#locked(async () => {
      const saved = (await this.#read()) ?? { active: null, connections: [] }
      return this.#write({
        active: pubkey && saved.active !== pubkey ? saved.active : null,
        connections: saved.connections.filter(persona => persona.pubkey !== pubkey),
      })
    })
  }

  async erase(): Promise<void> { await this.#locked(() => this.storage.erase!()) }

  #locked<T>(work: () => Promise<T>): Promise<T> {
    if (!this.storage.withLock) throw new Error('This browser cannot keep multiple signer connections securely.')
    return this.storage.withLock(work)
  }

  #summary(saved: SavedPersonas): PersonaSelection {
    return { active: saved.active, personas: saved.connections.map(({ pubkey, label, method }) => ({ pubkey, label, method })) }
  }

  #validate(saved: SavedPersonas): void {
    if (!saved || !Array.isArray(saved.connections)) throw new Error('The saved persona list is unreadable.')
    const found = new Set<string>()
    const clientKeys = new Set<string>()
    for (const persona of saved.connections) {
      // One client key per persona, never shared: see `PersonaConnection.clientSk`.
      if (persona?.clientKeyRetired !== undefined && (persona.clientKeyRetired !== true || persona.clientSk !== undefined)) {
        throw new Error('A saved signer connection is unreadable.')
      }
      if (persona?.clientSk !== undefined) {
        if (typeof persona.clientSk !== 'string' || !CLIENT_SK.test(persona.clientSk)) throw new Error('A saved signer connection is unreadable.')
        if (clientKeys.has(persona.clientSk) ||
            saved.connections.some(other => other !== persona && usesClientKey(other, persona.clientSk!))) {
          throw new Error('Two personas cannot share a signer client key.')
        }
        clientKeys.add(persona.clientSk)
      }
      if (!persona || found.has(persona.pubkey) || typeof persona.label !== 'string' ||
          (sanitiseDisplayName(persona.label) ?? '') !== persona.label || !persona.session ||
          Object.keys(persona.session).some(key => !SESSION_KEYS.includes(key)) ||
          persona.method !== persona.session[keys.method] ||
          !personaConnection(new PersonaSessionStorage(persona.session), persona.pubkey, persona.label, this.origin)) {
        throw new Error('A saved signer connection is unreadable.')
      }
      found.add(persona.pubkey)
    }
    if (saved.active !== null && !found.has(saved.active)) throw new Error('The selected persona is missing.')
  }

  async #read(): Promise<SavedPersonas | undefined> {
    const record = await this.storage.record()
    if (!record) return undefined
    const key = await this.storage.key()
    if (!key || record.version !== 1 || record.nonce.byteLength !== 12 || record.ciphertext.byteLength > MAX_BYTES) {
      throw new Error('The saved persona list is unreadable.')
    }
    const bytes = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: record.nonce, additionalData: AAD }, key, record.ciphertext))
    try {
      const saved = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as SavedPersonas
      this.#validate(saved)
      return saved
    } finally { bytes.fill(0) }
  }

  async #write(saved: SavedPersonas): Promise<PersonaSelection> {
    this.#validate(saved)
    const bytes = new TextEncoder().encode(JSON.stringify(saved))
    try {
      if (bytes.byteLength + 16 > MAX_BYTES) throw new Error('There is not enough space for another saved connection.')
      let key = await this.storage.key()
      if (!key) {
        key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
        await this.storage.saveKey(key)
      }
      const nonce = crypto.getRandomValues(new Uint8Array(12))
      const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: AAD }, key, bytes)
      await this.storage.put({ key: 'active', version: 1, nonce: nonce.buffer, ciphertext })
      return this.#summary(saved)
    } finally { bytes.fill(0) }
  }
}
