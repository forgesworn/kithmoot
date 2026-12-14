import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import { encrypt, decrypt, getConversationKey } from 'nostr-tools/nip44'
import type { SignetSigner } from 'signet-login'
import type { RelayTransport } from '../../src/relay-pool.js'
import { encodeJoinUrl, generateRoomSecret, deriveRoom } from '../../src/room.js'
import { memoryDeviceStore } from './device-store.js'
import { RoomBookmarks } from './room-bookmarks.js'

// Appearance is a choice about this device. It is not published to relays,
// not part of synced bookmarks and not sent to anyone (legal point 1).

const NAMES = ['kithmoot.appearance', 'kithmoot.palette']
const VALUES = ['contrast-light', 'blue-yellow']

afterEach(() => { vi.unstubAllGlobals() })

describe('appearance stays on the device', () => {
  it('is not in a published room bookmark', async () => {
    const memory = new Map([[NAMES[0], VALUES[0]], [NAMES[1], VALUES[1]]])
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => { memory.set(k, v) },
      removeItem: (k: string) => { memory.delete(k) }, key: (i: number) => [...memory.keys()][i] ?? null, get length() { return memory.size },
    })
    const sk = generateSecretKey()
    const pubkey = getPublicKey(sk)
    const signer: SignetSigner = { pubkey, method: 'nip07', capabilities: { canSignEvents: true, hasNip44: true },
      signEvent: vi.fn(async template => finalizeEvent(template, sk)), close: async () => {},
      nip44: {
        encrypt: async (peer, plaintext) => encrypt(plaintext, getConversationKey(sk, peer)),
        decrypt: async (peer, ciphertext) => decrypt(ciphertext, getConversationKey(sk, peer)),
      } }
    const events: Event[] = []
    const relay: RelayTransport = {
      publish: vi.fn(async event => { events.push(event) }),
      subscribe: () => () => {}, close: vi.fn(),
    }
    const library = new RoomBookmarks(memoryDeviceStore(), signer, relay, vi.fn(), vi.fn())
    library.start()
    const secret = generateRoomSecret()
    library.save({ roomId: deriveRoom(secret).roomId, name: 'Room', link: encodeJoinUrl('https://example.test/j/', secret, ['wss://relay.example']), openedAt: 1, readAt: 0, keep: true })
    await vi.waitFor(() => expect(events.length).toBeGreaterThan(0))
    const plain = await signer.nip44!.decrypt(pubkey, events[0].content)
    for (const text of [JSON.stringify(events[0]), plain]) for (const needle of [...NAMES, ...VALUES]) expect(text).not.toContain(needle)
    library.close()
  })

  it('is not read by the modules that build sync and bookmark payloads', () => {
    for (const file of ['room-bookmarks.ts', 'account-sync.ts', 'ordinary-bookmark-snapshot.ts', 'read-positions.ts', 'spry-account-sync.ts', 'chat-groups.ts']) {
      const source = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8')
      for (const needle of [...NAMES, 'appearance.js', 'data-theme', 'data-palette']) expect(source, `${file} mentions ${needle}`).not.toContain(needle)
    }
  })
})
