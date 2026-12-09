import { base64urlnopad } from '@scure/base'
import { parseNodeGroups, serialiseNodeGroups, type NodeGroup, type NodeGroupScope } from './node-groups.js'

const FORMAT = 'kithmoot.veil-groups.v1'
const ITERATIONS = 600_000
// Allows the UTF-8, base64url and envelope overhead of the local group store.
export const MAX_NODE_GROUP_BACKUP_BYTES = 4 * 1024 * 1024 + 512
const utf8 = new TextEncoder()

interface Envelope {
  format: typeof FORMAT
  salt: string
  nonce: string
  ciphertext: string
}

function binding(scope: NodeGroupScope): Uint8Array<ArrayBuffer> {
  return utf8.encode(JSON.stringify([FORMAT, scope.owner, scope.serviceKey]))
}

async function backupKey(passphrase: string, salt: Uint8Array<ArrayBuffer>, use: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
  if (passphrase.trim().length < 16 || passphrase.length > 256) throw Error('Use a passphrase of 16 to 256 characters.')
  const bytes = utf8.encode(passphrase)
  try {
    const key = await crypto.subtle.importKey('raw', bytes, 'PBKDF2', false, ['deriveKey'])
    return await crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: ITERATIONS },
      key, { name: 'AES-GCM', length: 256 }, false, [use])
  } finally { bytes.fill(0) }
}

export async function encryptNodeGroupBackup(scope: NodeGroupScope, groups: readonly NodeGroup[], passphrase: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16)), nonce = crypto.getRandomValues(new Uint8Array(12))
  const key = await backupKey(passphrase, salt, 'encrypt')
  const plaintext = utf8.encode(serialiseNodeGroups(groups))
  try {
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: binding(scope) }, key, plaintext)
    return JSON.stringify({
      format: FORMAT,
      salt: base64urlnopad.encode(salt), nonce: base64urlnopad.encode(nonce),
      ciphertext: base64urlnopad.encode(new Uint8Array(ciphertext)),
    } satisfies Envelope)
  } finally { plaintext.fill(0) }
}

function readEnvelope(text: string) {
  if (text.length > MAX_NODE_GROUP_BACKUP_BYTES) throw Error('This group backup is too large to open.')
  try {
    const value = JSON.parse(text) as Partial<Envelope> | null
    if (value?.format !== FORMAT || typeof value.salt !== 'string' || value.salt.length !== 22
      || typeof value.nonce !== 'string' || value.nonce.length !== 16 || typeof value.ciphertext !== 'string'
      || Object.keys(value).length !== 4) throw Error()
    const salt = Uint8Array.from(base64urlnopad.decode(value.salt)), nonce = Uint8Array.from(base64urlnopad.decode(value.nonce))
    const ciphertext = Uint8Array.from(base64urlnopad.decode(value.ciphertext))
    if (salt.length !== 16 || nonce.length !== 12 || ciphertext.length < 18) throw Error()
    return { salt, nonce, ciphertext }
  } catch { throw Error('Choose a KithMoot group backup file.') }
}

export async function decryptNodeGroupBackup(scope: NodeGroupScope, text: string, passphrase: string): Promise<NodeGroup[]> {
  const { salt, nonce, ciphertext } = readEnvelope(text)
  const key = await backupKey(passphrase, salt, 'decrypt')
  let plaintext: Uint8Array<ArrayBuffer>
  try {
    plaintext = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce, additionalData: binding(scope) }, key, ciphertext))
  } catch { throw Error('Could not unlock this backup. Check the passphrase and pair the original account and node.') }
  try { return parseNodeGroups(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)) }
  catch { throw Error('The file does not contain valid room groups.') }
  finally { plaintext.fill(0) }
}
