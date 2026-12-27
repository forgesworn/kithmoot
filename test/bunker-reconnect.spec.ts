import { test, expect, type Browser, type BrowserContext } from '@playwright/test'
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent, type NostrEvent } from 'nostr-tools/pure'
import { getConversationKey, encrypt, decrypt } from 'nostr-tools/nip44'
import { Relay } from 'nostr-tools/relay'
import { unwrapEvent, wrapEvent } from 'nostr-tools/nip59'
import { bytesToHex } from 'nostr-tools/utils'
import { TEST_RELAY_WS } from './relays.js'

/**
 * A bunker that was asleep when KithMoot opened, and wakes up later.
 *
 * On 5 October 2026 a signer went quiet overnight. KithMoot asked for the
 * account to be reconnected, but Reconnect opened the sign-in picker, which
 * pairs a new signer rather than asking the stored one again: rebooting the
 * signer changed nothing, and only restarting KithMoot (which restores the
 * stored bunker on load) brought the account back. Reconnect, and coming
 * back online, now ask the stored bunker again in place.
 */

/** A NIP-46 bunker on the test relay that answers only while awake. */
async function fakeBunker(user: Uint8Array) {
  const secret = generateSecretKey()
  const pubkey = getPublicKey(secret)
  const relay = await Relay.connect(TEST_RELAY_WS)
  const state = { awake: false, requests: 0, decryptedPeers: new Set<string>(), encryptions: 0, seals: 0, refuseSeal: 0 }
  relay.subscribe([{ kinds: [24133], '#p': [pubkey], since: Math.floor(Date.now() / 1000) - 5 }], {
    onevent: async (event: NostrEvent) => {
      state.requests++
      if (!state.awake) return
      const key = getConversationKey(secret, event.pubkey)
      const request = JSON.parse(decrypt(event.content, key)) as { id: string; method: string; params: string[] }
      const answer = (result: string) => ({ id: request.id, result })
      const template = request.method === 'sign_event' ? JSON.parse(request.params[0]!) : undefined
      if (request.method === 'nip44_encrypt') state.encryptions++
      const refused = template?.kind === 13 && ++state.seals === state.refuseSeal
      const reply = refused ? { id: request.id, result: '', error: 'permission not granted' }
        : request.method === 'connect' ? answer('ack')
        : request.method === 'get_public_key' ? answer(getPublicKey(user))
        : request.method === 'sign_event' ? answer(JSON.stringify(finalizeEvent(template, user)))
        : request.method === 'nip44_encrypt' ? answer(encrypt(request.params[1]!, getConversationKey(user, request.params[0]!)))
        : request.method === 'nip44_decrypt' ? answer(decrypt(request.params[1]!, getConversationKey(user, request.params[0]!)))
        : request.method === 'ping' ? answer('pong')
        : { id: request.id, result: '', error: `${request.method} is not supported here` }
      if (request.method === 'nip44_decrypt') state.decryptedPeers.add(request.params[0]!)
      await relay.publish(finalizeEvent({
        kind: 24133, created_at: Math.floor(Date.now() / 1000), tags: [['p', event.pubkey]],
        content: encrypt(JSON.stringify(reply), key),
      }, secret))
    },
  })
  return { pubkey, state, close: () => relay.close() }
}

/** A browser that signed in with that bunker on an earlier visit. */
async function device(browser: Browser, baseURL: string, user: Uint8Array, bunker: string, inbox?: string): Promise<BrowserContext> {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block' })
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  const pubkey = getPublicKey(user)
  const authEvent = finalizeEvent({ kind: 21236, created_at: Math.floor(Date.now() / 1000), tags: [], content: '' }, user)
  await context.addInitScript(({ relay, pubkey, bunker, client, authEvent, inbox }) => {
    const NativeWebSocket = window.WebSocket
    const opened = (window as unknown as { __testSocketUrls?: string[] }).__testSocketUrls ??= []
    window.WebSocket = class extends NativeWebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        const raw = String(url).replace(/\/$/, '')
        opened.push(raw)
        const defaults = ['wss://nostr.mom', 'wss://nos.lol', 'wss://relay.primal.net', 'wss://purplepag.es', 'wss://relay.damus.io', 'wss://nostr.oxtr.dev', 'wss://relay.ditto.pub', 'wss://nostr.data.haus', 'wss://offchain.pub']
        if (!defaults.includes(raw) && String(url) !== relay && String(url) !== inbox) throw new Error('External relay blocked by acceptance test')
        super(defaults.includes(raw) ? relay : url, protocols)
      }
    }
    // signet-login's stored session (its STORAGE_KEYS), as a bunker sign-in
    // leaves it: seeded once, so what the page does to it afterwards stands.
    if (localStorage.getItem('test.seeded')) return
    localStorage.setItem('test.seeded', '1')
    localStorage.setItem('signet:login.pubkey', pubkey)
    localStorage.setItem('signet:login.method', 'bunker')
    localStorage.setItem('signet:login.authEvent', authEvent)
    localStorage.setItem('signet:login.bunkerUri', `bunker://${bunker}?relay=${encodeURIComponent(relay)}`)
    localStorage.setItem('signet:login.bunkerClientSk', client)
    localStorage.setItem('kithmoot.last-nostr-account', pubkey)
    localStorage.setItem('kithmoot.last-nostr-method', 'bunker')
  }, { relay: relay.href, pubkey, bunker, client: bytesToHex(generateSecretKey()), authEvent: JSON.stringify(authEvent), inbox })
  await context.route('**/turn', route => route.fulfill({ status: 503, body: '' }))
  return context
}

test('Reconnect asks the stored bunker again rather than pairing a new signer', async ({ browser, baseURL }) => {
  test.setTimeout(120_000)
  const user = generateSecretKey()
  const bunker = await fakeBunker(user)
  const context = await device(browser, baseURL!, user, bunker.pubkey)
  try {
    const page = await context.newPage()
    await page.goto(baseURL!)
    // The restore on load times out against a sleeping bunker.
    await expect(page.locator('#accountReconnect')).toBeVisible({ timeout: 45_000 })
    expect(bunker.state.requests).toBeGreaterThan(0)
    // Signet serves on its own relay after pairing, so public Nostr restore
    // asks there too without mutating the person's saved link (app/src/signet-relays.ts).
    expect(await page.evaluate(() => (window as unknown as { __testSocketUrls?: string[] }).__testSocketUrls ?? [])).toContain('wss://relay.primal.net')
    expect(new URL(await page.evaluate(() => localStorage.getItem('signet:login.bunkerUri') ?? '')).searchParams.getAll('relay')).not.toContain('wss://relay.primal.net')

    await page.locator('#signerDiagnostics').click()
    const diagnostic = page.locator('#diagnostics')
    await expect(diagnostic).toContainText('Your signer didn’t provide access')
    bunker.state.awake = true
    await diagnostic.getByRole('button', { name: 'Reconnect account' }).click()
    await expect(diagnostic.getByRole('heading')).toHaveText('Room list')
    await diagnostic.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(page.locator('#accountReconnect')).toBeHidden({ timeout: 30_000 })
    await expect(page.getByRole('button', { name: /Browser extension/ })).toHaveCount(0)
    await expect(page.locator('#status')).toContainText('Reconnected to your signer')
  } finally {
    await context.close()
    bunker.close()
  }
})

test('People receives from an authenticated Nostr inbox and retries a refused remote signer reply', async ({ browser, baseURL }) => {
  test.setTimeout(90_000)
  const user = generateSecretKey(), peer = generateSecretKey(), account = getPublicKey(user), sender = getPublicKey(peer)
  const bunker = await fakeBunker(user), relay = await Relay.connect(TEST_RELAY_WS)
  const inbox = 'wss://people-inbox.example.invalid/'
  const context = await device(browser, baseURL!, user, bunker.pubkey, inbox)
  try {
    bunker.state.awake = true
    bunker.state.refuseSeal = 2
    const peerInbox = new URL('/__test-relay', baseURL); peerInbox.protocol = 'wss:'
    const now = Math.floor(Date.now() / 1000)
    await relay.publish(finalizeEvent({ kind: 10050, created_at: now, tags: [['relay', inbox]], content: '' }, user))
    await relay.publish(finalizeEvent({ kind: 10050, created_at: now, tags: [['relay', peerInbox.href]], content: '' }, peer))
    const incoming = wrapEvent({ kind: 14, created_at: now, tags: [['p', account]], content: 'Opened with the remote signer' }, peer, account)
    const challenge = 'people-inbox-acceptance'
    let anonymousReads = 0, authenticatedReads = 0
    await context.routeWebSocket(inbox, socket => {
      let authenticated = false
      const send = (frame: unknown[]) => socket.send(JSON.stringify(frame))
      send(['AUTH', challenge])
      socket.onMessage(data => {
        const [command, value, filter] = JSON.parse(String(data))
        if (command === 'AUTH') {
          const auth: NostrEvent = value
          authenticated = verifyEvent(auth) && auth.pubkey === account && auth.kind === 22242 &&
            auth.tags.some(([name, value]) => name === 'relay' && value === inbox) &&
            auth.tags.some(([name, value]) => name === 'challenge' && value === challenge)
          send(['OK', auth.id, authenticated, authenticated ? '' : 'restricted: incorrect account or challenge'])
        } else if (command === 'REQ') {
          expect(filter).toMatchObject({ kinds: [1059], '#p': [account], limit: 128 })
          if (!authenticated) { anonymousReads++; send(['CLOSED', value, 'auth-required: inbox owner required']); return }
          authenticatedReads++
          send(['EVENT', value, incoming]); send(['EOSE', value])
        } else if (command === 'EVENT') {
          send(['OK', value.id, value.kind === 1059 && verifyEvent(value), ''])
        }
      })
    })
    const replies: NostrEvent[] = []
    relay.subscribe([{ kinds: [1059], '#p': [sender] }], { onevent: event => { replies.push(event) } })
    const page = await context.newPage()
    await page.goto(baseURL!)
    await page.locator('#railPeople').click()
    await expect(page.locator('#railPeopleCount')).toHaveText('1', { timeout: 30_000 })
    expect(anonymousReads).toBe(1)
    expect(authenticatedReads).toBe(1)
    expect(bunker.state.decryptedPeers.has(sender)).toBe(true)
    await page.locator(`#peopleRows li[data-person="${sender}"] button`).first().click()
    const thread = page.locator('#peopleThread')
    await expect(thread.getByText('Opened with the remote signer', { exact: true })).toBeVisible()
    await expect(page.locator('#railPeopleCount')).toBeHidden()
    const box = thread.getByRole('textbox')
    await box.fill('Reply from the remote signer'); await box.press('Enter')
    await expect(thread).toContainText('refused to sign your inbox copy')
    await expect(thread).toContainText('Not sent')
    expect(replies).toEqual([])
    const encryptions = bunker.state.encryptions
    await thread.getByRole('button', { name: 'Retry', exact: true }).click()
    await expect(thread).toContainText('Sent to their inbox relay')
    await expect.poll(() => replies.length).toBe(1)
    expect(bunker.state.encryptions).toBe(encryptions)
    expect(bunker.state.seals).toBe(3)
    expect(unwrapEvent(replies[0]!, peer)).toMatchObject({ kind: 14, pubkey: account, content: 'Reply from the remote signer' })
  } finally {
    await context.close(); relay.close(); bunker.close(); user.fill(0); peer.fill(0)
  }
})

test('coming back online reconnects a stored bunker without being asked', async ({ browser, baseURL }) => {
  test.setTimeout(120_000)
  const user = generateSecretKey()
  const bunker = await fakeBunker(user)
  const context = await device(browser, baseURL!, user, bunker.pubkey)
  try {
    const page = await context.newPage()
    await page.goto(baseURL!)
    await expect(page.locator('#accountReconnect')).toBeVisible({ timeout: 45_000 })

    bunker.state.awake = true
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await expect(page.locator('#accountReconnect')).toBeHidden({ timeout: 30_000 })
    await expect(page.getByRole('button', { name: /Browser extension/ })).toHaveCount(0)
  } finally {
    await context.close()
    bunker.close()
  }
})

test('fresh sign-in clears the old signer timeout after reconnect fails', async ({ browser, baseURL }) => {
  test.setTimeout(120_000)
  const user = generateSecretKey()
  const bunker = await fakeBunker(user)
  const context = await device(browser, baseURL!, user, bunker.pubkey)
  try {
    const page = await context.newPage()
    await page.goto(baseURL!)
    await expect(page.locator('#accountReconnect')).toBeVisible({ timeout: 45_000 })

    // The same account can approve afresh while its saved endpoint is offline.
    // Keep the synthetic signing key in Node, as a real provider would.
    await context.exposeFunction('freshSignerPubkey', () => getPublicKey(user))
    await context.exposeFunction('freshSignerSign', (event: Parameters<typeof finalizeEvent>[0]) => finalizeEvent(event, user))
    await context.exposeFunction('freshSignerEncrypt', (peer: string, plaintext: string) => encrypt(plaintext, getConversationKey(user, peer)))
    await context.exposeFunction('freshSignerDecrypt', (peer: string, ciphertext: string) => decrypt(ciphertext, getConversationKey(user, peer)))
    await page.evaluate(() => {
      const provider = window as typeof window & {
        freshSignerPubkey(): Promise<string>
        freshSignerSign(event: unknown): Promise<unknown>
        freshSignerEncrypt(peer: string, plaintext: string): Promise<string>
        freshSignerDecrypt(peer: string, ciphertext: string): Promise<string>
      }
      Object.defineProperty(window, 'nostr', { configurable: true, value: {
        getPublicKey: () => provider.freshSignerPubkey(),
        signEvent: (event: unknown) => provider.freshSignerSign(event),
        nip44: {
          encrypt: (peer: string, plaintext: string) => provider.freshSignerEncrypt(peer, plaintext),
          decrypt: (peer: string, ciphertext: string) => provider.freshSignerDecrypt(peer, ciphertext),
        },
      } })
    })
    await page.locator('#accountReconnectButton').click()
    await expect(page.locator('#signet-login-dialog')).toBeVisible({ timeout: 30_000 })
    await expect(page.locator('#status')).toContainText('Your signer did not answer')
    await page.getByRole('button', { name: /Browser extension/ }).click()
    await expect(page.locator('#accountReconnect')).toBeHidden({ timeout: 15_000 })
    await expect(page.locator('#signet-login-dialog')).toBeHidden()
    await expect(page.locator('#status')).toHaveText('Signed in.')
  } finally {
    await context.close()
    bunker.close()
  }
})
