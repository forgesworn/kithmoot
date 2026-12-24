import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { ENVELOPE_MEDIA_TYPE, buildUploadAuthorisation, encodeBlossomAuthorisation, normaliseBlossomServer } from '../../src/attachment.js'

/**
 * Settings › Privacy › Where files go › My own server: the key a person's own
 * server knows this device by, and the check that says whether it will take
 * a file.
 *
 * Wildbloom Node takes files only from keys its owner has let in. KithMoot
 * signs an ordinary upload with a key made for each room, which no node has
 * seen, so a node refused every one. A server the person runs is given one
 * key for the whole device instead: the file key. It signs uploads to that
 * server and their deletes, and nothing else. A public server, or one that
 * takes files from any key, never sees it, so none can link one device's rooms.
 */
export const FILE_KEY = 'kithmoot.file-key.v1'
type Store = Pick<Storage, 'getItem' | 'setItem'>

/** What one device asks its owner's server to let it store, and for how long. */
export const FILE_GRANT_BYTES = 5 * 1024 ** 3
export const FILE_GRANT_SECONDS = 365 * 86_400

/** This device's file key, if it has made one. */
export function savedFileKey(store: Store): Uint8Array | undefined {
  try {
    const hex = store.getItem(FILE_KEY)
    return hex && /^[0-9a-f]{64}$/.test(hex) ? hexToBytes(hex) : undefined
  } catch { return undefined }
}

/** This device's file key, made on first need. Throws if it cannot be kept:
 * a line naming a key that is gone after a reload would let nobody in. */
export function fileKey(store: Store): Uint8Array {
  const saved = savedFileKey(store)
  if (saved) return saved
  const made = generateSecretKey()
  store.setItem(FILE_KEY, bytesToHex(made))
  return made
}

/** The line Wildbloom Node takes under Friend grants, and `wildbloomd` takes
 * after `--friend-grant`: public key, bytes, when it ends. */
export function fileGrantLine(key: Uint8Array, nowSeconds: number): string {
  return `${getPublicKey(key)}:${FILE_GRANT_BYTES}:${nowSeconds + FILE_GRANT_SECONDS}`
}

/** What is wrong with an address that is not one, for the two that Wildbloom
 * Node itself shows before it has an HTTPS address: Tor and this computer. */
export function fileAddressProblem(value: string): string {
  let url: URL | undefined
  try { url = new URL(value.trim()) } catch { /* Not an address at all. */ }
  if (url?.hostname.endsWith('.onion')) return 'That’s a Tor address, which browsers can’t open. In Wildbloom Node, choose Direct and give it an HTTPS address.'
  if (url?.protocol === 'http:' && /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname)) {
    return 'That address only works on this computer. To let other people open your files, give your server an HTTPS address.'
  }
  return 'Type an address that starts with https://.'
}

/**
 * - `any-key`: takes files from anybody, so uploads keep the room's own key;
 * - `file-key`: takes files from this device's file key and refused a stranger's;
 * - `not-let-in`: it answered, and refuses this device;
 * - `wrong-type`: it will not store KithMoot's encrypted files, whoever asks;
 * - `unchecked`: it is there, but does not say in advance what it takes;
 * - `trouble`: it answered with an error of its own;
 * - `unreachable`: no answer a browser may read.
 */
export type FileServerCheck = 'any-key' | 'file-key' | 'not-let-in' | 'wrong-type' | 'unchecked' | 'trouble' | 'unreachable'

export interface CheckFileServerOptions {
  /** The device's file key, if it has one. Asked with only after a stranger's key is refused. */
  fileKey?: Uint8Array
  now: () => number
  fetch?: typeof fetch
  signal?: AbortSignal
}

/** Ask a server whether it would take a file from this device (BUD-06, `HEAD
 * /upload`). Nothing is stored. A fresh throwaway key asks first. */
export async function checkFileServer(server: string, options: CheckFileServerOptions): Promise<FileServerCheck> {
  const origin = normaliseBlossomServer(server)
  const request = options.fetch ?? fetch
  const quiet: RequestInit = { method: 'HEAD', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', redirect: 'error', ...(options.signal ? { signal: options.signal } : {}) }
  const ask = async (key: Uint8Array): Promise<number> => {
    const hash = bytesToHex(randomBytes(32))
    const response = await request(`${origin}/upload`, { ...quiet, headers: {
      Authorization: encodeBlossomAuthorisation(finalizeEvent(buildUploadAuthorisation(hash, origin, options.now()), key)),
      'X-SHA-256': hash, 'X-Content-Length': '4096', 'X-Content-Type': ENVELOPE_MEDIA_TYPE,
    } })
    return response.status
  }
  const refused = (status: number): boolean => status === 401 || status === 403
  try {
    let status = await ask(generateSecretKey())
    let accepted: FileServerCheck = 'any-key'
    if (refused(status)) {
      if (!options.fileKey) return 'not-let-in'
      status = await ask(options.fileKey)
      accepted = 'file-key'
    }
    if (status >= 200 && status < 300) return accepted
    if (refused(status)) return 'not-let-in'
    if (status === 415) return 'wrong-type'
    return status >= 500 && status !== 501 ? 'trouble' : 'unchecked'
  } catch (error) {
    if (options.signal?.aborted) throw error
    // A server may allow uploads from this app and still refuse the check's
    // own headers across origins, which a browser reports as no answer at
    // all. A plain read tells that server from one that is not there.
    try {
      await request(`${origin}/${'0'.repeat(64)}`, quiet)
      return 'unchecked'
    } catch (again) {
      if (options.signal?.aborted) throw again
      return 'unreachable'
    }
  }
}
