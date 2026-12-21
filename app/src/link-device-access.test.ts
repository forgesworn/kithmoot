import { describe, expect, it, vi } from 'vitest'
import { LinkDeviceAccess } from './link-device-access.js'
import type { LinkEngine } from './browser-link-types.js'
import type { EncryptedRendezvousRecord } from './rendezvous-vault.js'

const relay = 'wss://home.example/link'
const code = '0a'.repeat(32)
const config = { transportSeed: new Uint8Array(32), routes: [], relayUrls: [relay] }
function setup() {
  let key: CryptoKey | undefined, record: EncryptedRendezvousRecord | undefined
  const storage = {
    withLock: async <T>(run: () => Promise<T>) => run(),
    key: async () => key, saveKey: async (k: CryptoKey) => { key = k }, record: async () => record,
    put: async (r: EncryptedRendezvousRecord) => { record = r }, remove: async () => { record = undefined },
    erase: async () => { record = undefined; key = undefined },
  }
  const start = vi.fn(async () => ({} as LinkEngine))
  return { storage, start, access: new LinkDeviceAccess(storage) }
}

describe('device grant custody', () => {
  it('seals a grant across restarts, wipes temporary bytes and allows explicit removal', async () => {
    const { access, storage, start } = setup()
    await access.install(relay, code)
    expect((await storage.key())!.extractable).toBe(false)
    expect(new TextDecoder().decode((await storage.record())!.ciphertext)).not.toContain(relay)
    const next = new LinkDeviceAccess(storage)
    expect(await next.address()).toBe(relay)
    let borrowed: Uint8Array | undefined
    await next.start({ start, async startAdmitted(cfg, address, grant) {
      expect(cfg).toBe(config); expect(address).toBe(relay)
      expect(grant).toEqual(new Uint8Array(32).fill(10))
      borrowed = grant
      return {} as LinkEngine
    } }, config)
    expect(borrowed).toEqual(new Uint8Array(32))
    expect(start).not.toHaveBeenCalled()
    await next.remove()
    await next.start({ start }, config)
    expect(start).toHaveBeenCalledTimes(1)
  })

  it('never downgrades on a missing binding, relay change, rejection or broken storage', async () => {
    const { access, storage, start } = setup()
    await access.install(relay, code)
    const startAdmitted = vi.fn(async () => { throw new Error('refused') })
    await expect(access.start({ start }, config)).rejects.toThrow('Update')
    for (const relayUrls of [[], ['wss://other.example/link'], [relay, 'wss://other.example/link']]) {
      await expect(access.start({ start, startAdmitted }, { ...config, relayUrls })).rejects.toThrow('approved')
    }
    await expect(access.start({ start, startAdmitted }, config)).rejects.toThrow('refused')
    new Uint8Array((await storage.record())!.ciphertext)[0] ^= 1
    await expect(access.start({ start, startAdmitted }, config)).rejects.toThrow('Cannot read')
    await storage.remove()
    await expect(access.start({ start, startAdmitted }, config)).rejects.toThrow('Cannot read')
    expect(startAdmitted).toHaveBeenCalledTimes(1)
    expect(start).not.toHaveBeenCalled()
  })

  it('rejects unsafe addresses and malformed keys without replacing an existing grant', async () => {
    const { access } = setup()
    await access.install(relay, code)
    for (const address of ['ws://host/link', 'wss://user@host/link', relay + '?x', relay + '#x', relay + '/../other', 'wss://host:443/link']) {
      await expect(access.install(address, code)).rejects.toThrow('WSS')
    }
    await expect(access.install(relay, code.slice(1))).rejects.toThrow('64')
    expect(await access.address()).toBe(relay)
  })
})
