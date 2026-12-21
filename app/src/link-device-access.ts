import type { LinkConfig, LinkEngine, StartLink } from './browser-link-types.js'
import { BrowserRendezvousVaultStorage, type RendezvousVaultStorage } from './rendezvous-vault.js'
import { hexToBytes } from '@noble/hashes/utils'

const name = 'kithmoot.link-device-access.v1'
const additionalData = new TextEncoder().encode(name)
const invalid = () => new Error('Cannot read the private Link grant. Check device access before reconnecting.')
function checkRelay(relay: string): void {
  const [host, ...path] = relay.slice(6).split('/')
  if (relay.length > 2048 || !/^wss:\/\/[a-z0-9.-]+\/[a-zA-Z0-9._~/-]*$/.test(relay) ||
    host.length > 253 || !/[a-z]$/.test(host) || host.split('.').some(label => !label || label.length > 63 || label.startsWith('-') || label.endsWith('-')) ||
    path.some(segment => segment === '.' || segment === '..') || new URL(relay).href !== relay) {
    throw new Error('Enter one WSS address such as wss://home.example/link without a port, credentials, query or fragment.')
  }
}

interface LinkBinding {
  start: StartLink
  startAdmitted?: (config: LinkConfig, relay: string, grant: Uint8Array) => Promise<LinkEngine>
}
export function checkLinkAdmission(binding: LinkBinding): void {
  if (typeof binding.startAdmitted !== 'function') throw new Error('Update KithMoot to a build with Link device access before using a grant.')
}

/** One device policy, separate from saved routes, pairing bundles and persona exports. */
export class LinkDeviceAccess {
  constructor(private readonly storage: RendezvousVaultStorage = new BrowserRendezvousVaultStorage(name)) {}

  private locked<T>(work: () => Promise<T>): Promise<T> {
    if (!this.storage.withLock) throw invalid()
    return this.storage.withLock(work)
  }

  async install(relay: string, code: string): Promise<void> {
    checkRelay(relay)
    if (!/^[0-9a-f]{64}$/.test(code)) throw new Error('Use the 64 lowercase hexadecimal characters issued for this device.')
    await this.locked(async () => {
      let key = await this.storage.key()
      if (!key) {
        if (await this.storage.record()) throw invalid()
        key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
        await this.storage.saveKey(key)
      }
      const nonce = crypto.getRandomValues(new Uint8Array(12))
      const address = new TextEncoder().encode(relay)
      const bytes = new Uint8Array(32 + address.length)
      const secret = hexToBytes(code)
      try {
        bytes.set(secret); bytes.set(address, 32)
        const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData }, key, bytes)
        await this.storage.put({ key: 'active', version: 1, nonce: nonce.buffer, ciphertext })
      } finally { bytes.fill(0); secret.fill(0) }
    })
  }

  async remove(): Promise<void> {
    await this.locked(async () => {
      if (!this.storage.erase) throw invalid()
      await this.storage.erase()
    })
  }

  private async read(): Promise<{ relay: string; key: Uint8Array } | undefined> {
    return this.locked(async () => {
      const record = await this.storage.record()
      const key = await this.storage.key()
      if (!record && !key) return
      if (!record || !key || record.version !== 1 || record.nonce.byteLength !== 12 || record.ciphertext.byteLength > 2096) throw invalid()
      const bytes = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: record.nonce, additionalData }, key, record.ciphertext))
      try {
        const relay = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(32))
        checkRelay(relay)
        return { relay, key: bytes.slice(0, 32) }
      } finally { bytes.fill(0) }
    }).catch(() => { throw invalid() })
  }

  async address(): Promise<string | undefined> {
    const grant = await this.read()
    grant?.key.fill(0)
    return grant?.relay
  }

  async start(binding: LinkBinding, config: LinkConfig): Promise<LinkEngine> {
    const grant = await this.read()
    if (!grant) return binding.start(config)
    try {
      checkLinkAdmission(binding)
      if (config.relayUrls.length !== 1 || config.relayUrls[0] !== grant.relay) {
        throw new Error('This connection must use only the approved private Link relay.')
      }
      return await binding.startAdmitted!(config, grant.relay, grant.key)
    } finally { grant.key.fill(0) }
  }
}
