import { accountDevice as device, signInAccount as signIn } from './nostr-account.js'
import { parsePairingRequestV2, buildPairingAckV2, ackEventTemplate, projectionTag, proposalTag, sealVaultPayload, projectionEventTemplate, pairingCode, formatPairingCode, type ContactProjectionV2 } from '@forgesworn/signet-contacts'
import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { npubEncode } from 'nostr-tools/nip19'
import { encrypt, decrypt, getConversationKey } from 'nostr-tools/nip44'
import { RoomAgent } from '../src/agent.js'
import { generateRoomSecret } from '../src/room.js'
import { encodeRoomLink, parseRoomLink } from '../src/link.js'
import { parseNodeRoomLink } from '@forgesworn/fold-kit/node-room'
import { NostrRelayPool } from '../src/relay-pool.js'
import { createDeviceCredential } from '../src/credential.js'
import { localIdentity } from '../src/identity.js'
import { deriveRoom } from '../src/room.js'
import { memoryDeviceStore, deviceKeyFor, storeCredentialFor } from '../app/src/device-store.js'
import WebSocket from 'ws'
import { hexToBytes } from '@noble/hashes/utils'
import type { Event } from 'nostr-tools/pure'
import { openNewRoomForm, openRoomDetails, nameCreator, leaveRoom, TEST_RELAY_WS, leaveToChats, switchToRoom, openProjects, openProfileSettings, openMember, openRoomInfoPage, closeProfileSettings, openSettings, closeSettings } from './browser.js'
import { agentRelaysFor } from './relays.js'

/** Everything the local test relay holds for a filter, read straight off it. */
function relayHolds(filter: Record<string, unknown>): Promise<Event[]> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(TEST_RELAY_WS)
    const events: Event[] = []
    socket.on('open', () => socket.send(JSON.stringify(['REQ', 'held', filter])))
    socket.on('message', raw => {
      const frame = JSON.parse(String(raw))
      if (frame[0] === 'EVENT' && frame[1] === 'held') events.push(frame[2])
      if (frame[0] === 'EOSE' && frame[1] === 'held') { socket.close(); resolve(events) }
    })
    socket.on('error', reject)
  })
}

test('a returning visitor can choose their Nostr profile at the door and the clerk receives that key', async ({ browser, baseURL }) => {
  const secret = generateSecretKey()
  const pubkey = getPublicKey(secret)
  const context = await device(browser, baseURL!, secret)
  await context.addInitScript(() => localStorage.setItem('kithmoot.profiles.enabled', 'true'))
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  const link = encodeRoomLink(baseURL!, { secret: generateRoomSecret(), name: 'Account choice', relays: [relay.href], iceUrls: [] })
  const clerk = await RoomAgent.join({ link, relays: [TEST_RELAY_WS], name: 'Tally' })
  const profiles = new NostrRelayPool([TEST_RELAY_WS])
  try {
    await profiles.publish(finalizeEvent({ kind: 0, tags: [], created_at: Math.floor(Date.now() / 1000), content: JSON.stringify({ name: 'Account Alice', picture: 'https://profile.example/alice.svg', nip05: 'alice@profile.example' }) }, secret))
    let addressRequests = 0
    await context.route('https://profile.example/.well-known/nostr.json?name=alice', route => {
      addressRequests++; return route.fulfill({ json: { names: { alice: pubkey } } })
    })
    await context.route('https://profile.example/alice.svg', route => route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="8" fill="blue"/></svg>' }))
    const visitorSecret = Array.from(generateSecretKey()).map(byte => byte.toString(16).padStart(2, '0')).join('')
    await context.addInitScript(visitorSecret => {
      localStorage.setItem('kithmoot.participant', visitorSecret)
      localStorage.setItem('kithmoot.name', 'Typed Alice')
    }, visitorSecret)
    const page = await context.newPage()
    await page.goto(link)
    // A Nostr extension and nobody signed in: the extension is the one way
    // in, and a name is the other, said as a step down.
    await expect(page.locator('#join')).toHaveText('Continue with your Nostr extension')
    await expect(page.locator('#displayName')).toBeHidden()
    await expect(page.locator('#joinNostr')).toBeHidden()
    await expect(page.locator('#joinVisitor')).toHaveText('Join with just a name instead')
    await page.locator('#join').click()
    await page.getByRole('button', { name: /Browser extension/ }).click()
    await expect(page.locator('#roomArea')).toBeVisible()
    expect(addressRequests).toBe(0)
    // Who you are in the room is Room info's to say, not the door's.
    await openRoomDetails(page)
    await expect(page.locator('#infoSubAppear')).toHaveText('Account Alice · Nostr account')
    await expect(page.locator('#roomSheet')).not.toContainText('alice@profile.example')
    await page.locator('#roomSheetClose').click()
    await openProfileSettings(page)
    await expect(page.locator('#verifyAddresses')).not.toBeChecked()
    await page.locator('#verifyAddresses').check(); await closeProfileSettings(page)
    await expect.poll(() => addressRequests).toBeGreaterThan(0)
    await page.locator('#chatInput').fill('Tally, this is my account')
    await page.locator('#chatInput').press('Enter')
    await expect.poll(() => clerk.chat.messages().find(m => m.text === 'Tally, this is my account')?.participant).toBe(pubkey)
    await page.screenshot({ path: test.info().outputPath('identity-room.png'), fullPage: true })
  } finally { profiles.close(); await context.close(); await clerk.leave() }
})

test('a saved paired credential cannot override a different signed-in Nostr account', async ({ browser, baseURL }) => {
  const secret = generateSecretKey()
  const context = await device(browser, baseURL!, secret)
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  const roomSecret = generateRoomSecret()
  const roomId = deriveRoom(roomSecret).roomId
  const link = encodeRoomLink(baseURL!, { secret: roomSecret, name: 'Paired identity check', relays: [relay.href], iceUrls: [] })
  const clerk = await RoomAgent.join({ link, relays: [TEST_RELAY_WS], name: 'Tally' })
  try {
    const page = await context.newPage()
    await signIn(page, baseURL!)
    const store = memoryDeviceStore()
    const now = Math.floor(Date.now() / 1000)
    const deviceKey = deviceKeyFor(store, roomId, now, generateSecretKey)
    const credential = await createDeviceCredential({ identity: localIdentity(generateSecretKey()), devicePubkey: getPublicKey(deviceKey), roomId, expiresAt: now + 3600 })
    expect(credential.pubkey, 'the retained secondary belongs to another participant').not.toBe(getPublicKey(secret))
    storeCredentialFor(store, roomId, credential)
    await page.evaluate(entries => { for (const [key, value] of entries) localStorage.setItem(key!, value!) }, store.keys().map(key => [key, store.get(key)]))
    await page.goto(link)
    await page.reload()
    // Observe completed startup and the actual door, so an arrival failure
    // is reported here rather than as a later click timeout.
    await expect(page.locator('html[data-ordinary-startup=ready]')).toBeVisible()
    await expect(page.locator('#join')).toBeVisible({ timeout: 10_000 })
    // Signed in: the one primary continues as the account, never as a key.
    await expect(page.locator('#join')).toHaveText(/^Continue with your Nostr account|^Continue as /)
    await page.locator('#join').click()
    await expect(page.locator('#roomArea')).toBeVisible()
    await page.locator('#chatInput').fill('Tally, use the selected account')
    await page.locator('#chatInput').press('Enter')
    await expect.poll(() => clerk.chat.messages().find(m => m.text === 'Tally, use the selected account')?.participant).toBe(getPublicKey(secret))
  } finally { await context.close(); await clerk.leave() }
})

test('joining waits for the saved Nostr identity before sending to a clerk', async ({ browser, baseURL }) => {
  const secret = generateSecretKey()
  let gate = Promise.resolve()
  let release = () => {}
  let restoring = false
  const context = await device(browser, baseURL!, secret, true, async () => { restoring = true; await gate })
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  const link = encodeRoomLink(baseURL!, { secret: generateRoomSecret(), name: 'Clerk identity check', relays: [relay.href], iceUrls: [] })
  const clerk = await RoomAgent.join({ link, relays: [TEST_RELAY_WS], name: 'Tally' })
  try {
    const signedInPage = await context.newPage()
    await signIn(signedInPage, baseURL!)
    restoring = false
    gate = new Promise<void>(resolve => { release = resolve })
    const page = await context.newPage()
    await page.goto(link)
    await expect.poll(() => restoring).toBe(true)
    await page.locator('#displayName').fill('Returning principal')
    await page.locator('#join').click()
    await expect(page.locator('#status')).toContainText('Reconnecting your sign-in')
    await expect(page.locator('#roomArea')).toBeHidden()
    release()
    await expect(page.locator('#roomArea')).toBeVisible()
    await page.locator('#chatInput').fill('Tally, check my signed identity')
    await page.locator('#chatInput').press('Enter')
    await expect.poll(() => clerk.chat.messages().find(m => m.text === 'Tally, check my signed identity')?.participant).toBe(getPublicKey(secret))
    expect(await page.evaluate(() => localStorage.getItem('kithmoot.participant'))).toBeNull()
  } finally { release(); await context.close(); await clerk.leave() }
})

test('a refused node creation stays local and the next group reaches a second owner device on its first save', async ({ browser, baseURL }) => {
  const key = generateSecretKey(), owner = getPublicKey(key)
  const signed: { hosted: boolean; hasAdmission: boolean; hasOwner: boolean }[] = []
  const first = await device(browser, baseURL!, key, true, undefined, undefined, {
    async encrypt(peer, text) { return encrypt(text, getConversationKey(key, peer)) },
    async sign(template) {
      if (template.kind === 30078 && template.tags.some(t => t[0] === 'l' && t[1] === 'kithmoot.rooms.v1')) {
        const record = JSON.parse(decrypt(template.content, getConversationKey(key, owner)))
        signed.push({ hosted: !!parseNodeRoomLink(record.room.link, record.room.openedAt),
          hasAdmission: !!record.admission && deriveRoom(hexToBytes(record.admission.secret)).roomId === record.roomId,
          hasOwner: !!record.owner })
      }
      return finalizeEvent(template, key)
    },
  })
  const second = await device(browser, baseURL!, key)
  try {
    const page = await first.newPage()
    await signIn(page, baseURL!)
    await page.evaluate(pair => localStorage.setItem('kithmoot.node-pair.v1.' + pair.owner, JSON.stringify(pair)), {
      v: 1, owner, origin: 'https://node.example', serviceKey: getPublicKey(generateSecretKey()),
    })
    await page.route('https://node.example/**', route => route.fulfill({
      status: 403, json: { code: 'refused' }, headers: { 'access-control-allow-origin': new URL(baseURL!).origin },
    }))
    await openNewRoomForm(page)
    await page.locator('#roomName').fill('The same name')
    await nameCreator(page, 'Ada')
    await expect(page.locator('#roomOnNode')).toBeChecked()
    await page.locator('#create').click()
    await expect(page.locator('#createError')).toBeVisible()
    const pendingId = await page.evaluate(() => Object.keys(localStorage).find(k => k.startsWith('kithmoot.node-room.v1.'))?.split('.').at(-1))
    expect(pendingId).toBeTruthy()
    await page.locator('#roomOnNode').uncheck()
    await page.locator('#create').click()
    await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    await expect(page.locator('#roomSyncStatus')).toContainText('accepted by a relay')
    expect(signed[0]).toEqual({ hosted: false, hasAdmission: true, hasOwner: true })
    expect(signed).toHaveLength(1)
    await leaveToChats(page)
    await expect(page.locator(`#roomList [data-room="${pendingId}"]`)).toContainText('Finish setup on this device')
    await first.close()
    const phone = await second.newPage()
    await signIn(phone, baseURL!)
    await expect(phone.locator('#roomList .roomName')).toHaveText(['The same name'])
    await expect(phone.locator(`#roomList [data-room="${pendingId}"]`)).toHaveCount(0)
    await phone.locator('#roomList .open').click()
    await expect(phone.locator('#chatInput')).toBeEditable({ timeout: 30_000 })
    await expect(phone.locator('#nodeWaiting')).toBeHidden()
  } finally { await first.close(); await second.close() }
})

test('Nostr rooms follow the identity across browsers; direct-link visitors need no sign-in', async ({ browser, baseURL }) => {
  const secret = generateSecretKey()
  const first = await device(browser, baseURL!, secret)
  const second = await device(browser, baseURL!, secret)
  const visitor = await device(browser, baseURL!)
  try {
    const owner = await first.newPage()
    await signIn(owner, baseURL!)
    await openNewRoomForm(owner)
    await owner.locator('#roomName').fill('Standing town hall')
    await nameCreator(owner, 'Ada')
    await owner.locator('#create').click()
    await expect(owner.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    await expect(owner.locator('#roomSyncStatus')).toContainText('accepted by a relay')
    const link = await owner.locator('#shareUrl').inputValue()
    // Keep the inviter online while the other device opens its bookmark.
    const home = await first.newPage()
    await home.goto(baseURL!)
    await expect(home.locator('#roomList .roomName')).toHaveText('Standing town hall')
    await expect(home.locator('#homeSignIn')).toBeHidden()
    await home.screenshot({ path: '/tmp/kithmoot-nostr-home.png', fullPage: true })

    const returning = await second.newPage()
    await returning.goto(baseURL! + '?signin=nostr')
    await returning.getByRole('button', { name: /Browser extension/ }).click()
    await expect(returning.locator('#roomList .roomName')).toHaveText('Standing town hall')
    await returning.locator('#roomList').getByRole('button', { name: 'Open Standing town hall', exact: true }).click()
    await expect(returning.locator('#roomArea')).toBeVisible()
    await expect(returning.locator('#roomTitle')).toHaveText('Standing town hall')
    await openRoomDetails(returning)
    await expect(returning.locator('#infoSubAppear')).toContainText('Nostr account')
    await returning.locator('#roomSheetClose').click()

    const guest = await visitor.newPage()
    await guest.goto(link)
    await expect(guest.locator('#join')).toBeVisible()
    await expect(guest.locator('#signIn')).toBeHidden() // optional disclosure stays closed
    // The extension is offered first; a name is the step down under it.
    await guest.locator('#joinVisitor').click()
    await guest.locator('#displayName').fill('Visiting Ada')
    await guest.locator('#join').click()
    await expect(guest.locator('#roomArea')).toBeVisible()
    await openRoomDetails(guest)
    await expect(guest.locator('#infoSubAppear')).toHaveText('Visiting Ada · just a name')
    await guest.locator('#roomSheetClose').click()

    await leaveToChats(returning)
    await expect(returning.locator('#roomList .roomName')).toHaveText('Standing town hall')
    await openSettings(returning, 'Account')
    await returning.locator('#signOut').click()
    await expect(returning.locator('#signIn')).toBeVisible()
    await closeSettings(returning)
    await expect(returning.locator('#roomList .roomRow')).toHaveCount(0)
    await expect(returning.locator('#backToRoom')).toBeHidden()
    // Sign in is in the header once there is a list, under it before.
    await expect(returning.locator('#homeSignIn:visible, #headerSignIn:visible')).toBeVisible()
  } finally { await first.close(); await second.close(); await visitor.close() }
})

test('forgetting an account bookmark removes it on the other signed-in device', async ({ browser, baseURL }) => {
  const secret = generateSecretKey()
  const a = await device(browser, baseURL!, secret)
  const b = await device(browser, baseURL!, secret)
  try {
    const creator = await a.newPage()
    await signIn(creator, baseURL!)
    await openNewRoomForm(creator)
    await creator.locator('#roomName').fill('A room to forget')
    await nameCreator(creator, 'Ada')
    await creator.locator('#create').click()
    await expect(creator.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    await expect(creator.locator('#roomSyncStatus')).toContainText('accepted by a relay')
    await leaveToChats(creator)
    const other = await b.newPage()
    await other.goto(baseURL! + '?signin=nostr')
    await other.getByRole('button', { name: /Browser extension/ }).click()
    await expect(other.locator('#roomList .roomRow')).toHaveCount(1)
    const forgetRow = creator.locator('#roomList .roomRow', { has: creator.locator('.roomName', { hasText: 'A room to forget' }) })
    await forgetRow.locator('.rowMenu').click()
    await creator.getByRole('menuitem', { name: 'Forget this room' }).click()
    await creator.locator('#actionConfirm').click()
    await expect(creator.locator('#roomSyncStatus')).toContainText('accepted by a relay')
    await expect(other.locator('#roomList .roomRow')).toHaveCount(0)
    await other.reload()
    await openSettings(other, 'Account')
    await expect(other.locator('#signOut')).toBeVisible()
    await closeSettings(other)
    await expect(other.locator('#roomList .roomRow')).toHaveCount(0)
  } finally { await a.close(); await b.close() }
})

test('a signer without encryption gets honest local-only rooms, and no private-key input', async ({ browser, baseURL }) => {
  const context = await device(browser, baseURL!, generateSecretKey(), false)
  try {
    const page = await context.newPage()
    await page.goto(baseURL!)
    await page.locator('#homeSignIn:visible, #headerSignIn:visible').click()
    await expect(page.getByText('Paste private key', { exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: /Browser extension/ }).click()
    await expect(page.locator('#roomSyncStatus')).toContainText('browser only')
    await openNewRoomForm(page)
    await page.locator('#roomName').fill('Local account room')
    await nameCreator(page, 'Ada')
    await page.locator('#create').click()
    await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    await expect(page.locator('#roomSyncStatus')).toContainText('browser only')
    await leaveToChats(page)
    await expect(page.locator('#roomList .roomName')).toHaveText('Local account room')
  } finally { await context.close() }
})

test('existing browser rooms are imported only after explicit confirmation', async ({ browser, baseURL }) => {
  const secret = generateSecretKey()
  const a = await device(browser, baseURL!, secret)
  const b = await device(browser, baseURL!, secret)
  try {
    const page = await a.newPage()
    await page.goto(baseURL!)
    await openNewRoomForm(page)
    await page.locator('#roomName').fill('A browser shortcut')
    await page.locator('#create').click()
    // An extension is here and nobody is signed in: the creator meets the door,
    // where a name is the step down from the extension.
    await page.locator('#joinVisitor').click()
    await page.locator('#displayName').fill('Ada')
    await page.locator('#join').click()
    await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    await leaveToChats(page)
    await expect(page.locator('#roomList .roomName')).toHaveText('A browser shortcut')
    await page.locator('#homeSignIn:visible, #headerSignIn:visible').click()
    await page.getByRole('button', { name: /Browser extension/ }).click()
    await expect(page.locator('#roomList .roomRow')).toHaveCount(0)
    // Add the rooms already here lives in Settings, with the account.
    await openSettings(page, 'Account')
    await expect(page.locator('#importBrowserRooms')).toHaveText('Add the room already here')
    await page.locator('#importBrowserRooms').click()
    await page.locator('#actionCancel').click()
    await expect(page.locator('#roomList .roomRow')).toHaveCount(0)
    await page.locator('#importBrowserRooms').click()
    await page.locator('#actionConfirm').click()
    await closeSettings(page)
    await expect(page.locator('#roomList .roomName')).toHaveText('A browser shortcut')
    await expect(page.locator('#roomSyncStatus')).toContainText('accepted by a relay')
    const other = await b.newPage()
    await other.goto(baseURL! + '?signin=nostr')
    await other.getByRole('button', { name: /Browser extension/ }).click()
    await expect(other.locator('#roomList .roomName')).toHaveText('A browser shortcut')
  } finally { await a.close(); await b.close() }
})

test('switching conversations restores the same Nostr identity before entering', async ({ browser, baseURL }) => {
  const secret = generateSecretKey()
  const context = await device(browser, baseURL!, secret)
  try {
    const first = await context.newPage()
    await signIn(first, baseURL!)
    await openNewRoomForm(first)
    await first.locator('#roomName').fill('First account room')
    await nameCreator(first, 'Ada')
    await first.locator('#create').click()
    await expect(first.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    await expect(first.locator('#roomSyncStatus')).toContainText('accepted by a relay')
    await expect(first.locator('#roomArea')).toBeVisible()
    const host = await context.newPage()
    await host.goto(baseURL!)
    // Signed in already, in this new tab of the same account: the quiet
    // "Already on Nostr?" line has nothing left to offer.
    await expect(host.locator('#homeSignIn')).toBeHidden()
    await openNewRoomForm(host)
    await host.locator('#roomName').fill('Second account room')
    await nameCreator(host, 'Ada')
    await host.locator('#create').click()
    await expect(host.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    await expect(host.locator('#roomSyncStatus')).toContainText('accepted by a relay')
    await expect(first.locator('#roomArea')).toBeVisible()
    await switchToRoom(first, 'Second account room')
    await expect(first.locator('#roomTitle')).toHaveText('Second account room')
    await expect(first.locator('#roomArea')).toBeVisible()
    await openRoomDetails(first)
    await expect(first.locator('#infoSubAppear')).toContainText('Nostr account')
    await first.locator('#roomSheetClose').click()
  } finally { await context.close() }
})


test('a failed saved signer cannot silently join as the old visitor', async ({ browser, baseURL }) => {
  let unavailable = false
  const secret = generateSecretKey()
  const context = await device(browser, baseURL!, secret, true, async () => { if (unavailable) throw new Error('Signer offline') })
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  const link = encodeRoomLink(baseURL!, { secret: generateRoomSecret(), name: 'Reconnect account', relays: [relay.href], iceUrls: [] })
  const clerk = await RoomAgent.join({ link, relays: [TEST_RELAY_WS], name: 'Tally' })
  try {
    const page = await context.newPage()
    await signIn(page, baseURL!)
    unavailable = true
    await page.goto(link)
    await page.reload()
    // One primary, no key in sight, the way down is a quiet line under it.
    await expect(page.locator('#join')).toHaveText('Continue with your Nostr account')
    await expect(page.locator('#displayName')).toBeHidden()
    await expect(page.locator('#joinNostr')).toBeHidden()
    await expect(page.locator('#joinVisitor')).toHaveText('Join with just a name instead')
    await expect(page.locator('#identity')).not.toContainText('npub1')
    await page.locator('#join').click()
    // Continue goes to the signer, not into the room: the picker, which is put away.
    await expect(page.getByRole('button', { name: /Browser extension/ })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('button', { name: /Browser extension/ })).toBeHidden()
    // The account is not back, so nothing joins and no visitor key is made.
    await expect(page.locator('#roomArea')).toBeHidden()
    expect(await page.evaluate(() => localStorage.getItem('kithmoot.participant'))).toBeNull()
    await page.locator('#joinVisitor').click()
    const confirm = page.getByRole('alertdialog')
    await expect(confirm).toContainText('Join with just a name?')
    await expect(confirm).toContainText('This is not your Nostr account, even with the same name. Agents that know your account may ignore these messages.')
    await expect(confirm.getByRole('button', { name: 'Back', exact: true })).toBeVisible()
    await expect(confirm.getByRole('button', { name: 'Join with just a name', exact: true })).toBeVisible()
    await page.locator('#actionCancel').click()
    await expect(page.locator('#roomArea')).toBeHidden()
    await expect(page.locator('#joinVisitor')).toBeFocused()
    unavailable = false
    await page.locator('#join').click()
    await page.getByRole('button', { name: /Browser extension/ }).click()
    await expect(page.locator('#roomArea')).toBeVisible()
    await openRoomInfoPage(page, 'How you appear')
    await expect(page.locator('#sendingIdentity')).toHaveAttribute('aria-label', /Sending as Nostr account/)
    await expect(page.locator('#sendingIdentity')).not.toContainText('visitor')
    await page.locator('#roomSheetClose').click()
    await page.locator('#chatInput').fill('Tally, reconnected correctly')
    await page.locator('#chatInput').press('Enter')
    await expect.poll(() => clerk.chat.messages().find(m => m.text === 'Tally, reconnected correctly')?.participant).toBe(getPublicKey(secret))
  } finally { await context.close(); await clerk.leave() }
})

test('a room joined as the account opens again as that account while its signer is unreachable, and says so', async ({ browser, baseURL }) => {
  // The bunker's relay was down, restoring the sign-in failed on load, and
  // a conversation entered an hour before asked to reconnect first. The
  // pass this device was given for the room is the account's own signature;
  // the room opens on it.
  let unavailable = false
  let signatures = 0
  const secret = generateSecretKey()
  const context = await device(browser, baseURL!, secret, true, async () => { if (unavailable) throw new Error('Signer offline') })
  await context.exposeFunction('testSignCounted', () => { signatures++ })
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  const link = encodeRoomLink(baseURL!, { secret: generateRoomSecret(), name: 'Back without the signer', relays: [relay.href], iceUrls: [] })
  const clerk = await RoomAgent.join({ link, relays: [TEST_RELAY_WS], name: 'Tally' })
  try {
    const page = await context.newPage()
    await signIn(page, baseURL!)
    await page.goto(link)
    await page.reload()
    await page.locator('#join').click()
    await expect(page.locator('#roomArea')).toBeVisible()
    await leaveRoom(page)
    if (await page.locator('#actionConfirm').isVisible()) await page.locator('#actionConfirm').click()
    await expect(page.locator('#roomArea')).toBeHidden()

    unavailable = true
    await page.addInitScript(() => {
      const nostr = (window as unknown as { nostr: { signEvent(event: unknown): Promise<unknown> } }).nostr
      const sign = nostr.signEvent
      nostr.signEvent = (event: unknown) => { void (window as unknown as { testSignCounted(): void }).testSignCounted(); return sign(event) }
    })
    // Through a blank page, so this is a full load: the page is already at
    // the app after leaving, and a fragment-only goto is a same-document
    // navigation that WebKit can fail on while Playwright waits for a load.
    await page.goto('about:blank')
    await page.goto(link)
    // Left on purpose, so this is a door again: Continue joins on the pass this
    // device holds for the room, as the account, with no signer asked.
    await expect(page.locator('#join')).toHaveText(/^Continue (as|with your Nostr account)/)
    await page.locator('#join').click()
    await expect(page.locator('#roomArea')).toBeVisible()
    await expect(page.locator('#status')).toContainText('signer is not connected')
    await openRoomInfoPage(page, 'How you appear')
    await expect(page.locator('#sendingIdentity')).toHaveAttribute('aria-label', /Sending as Nostr account/)
    await page.locator('#roomSheetClose').click()
    await page.locator('#chatInput').fill('Tally, back on the pass')
    await page.locator('#chatInput').press('Enter')
    await expect.poll(() => clerk.chat.messages().find(m => m.text === 'Tally, back on the pass')?.participant).toBe(getPublicKey(secret))
    expect(signatures).toBe(0)
    expect(await page.evaluate(() => localStorage.getItem('kithmoot.participant'))).toBeNull()
  } finally { await context.close(); await clerk.leave() }
})

test('a private conversation is started on the relays its starter listed for private conversations', async ({ browser, baseURL }) => {
  // The defaults are public relays that keep a room for days and turn away
  // busy accounts. A person names their own in a NIP-17 DM relay list, and
  // a conversation they start goes there.
  const secret = generateSecretKey()
  const ada = await device(browser, baseURL!, secret)
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  const link = encodeRoomLink(baseURL!, { secret: generateRoomSecret(), name: 'Workshop', relays: [relay.href], iceUrls: [] })
  const rowanContext = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 390, height: 844 } })
  await rowanContext.routeWebSocket(url => url.href !== relay.href, ws => ws.close())
  try {
    const page = await ada.newPage()
    await signIn(page, baseURL!)
    await openSettings(page, 'Relays')
    await page.locator('#dmRelaySettingsOpen').click()
    await expect(page.locator('#dmRelayStatus')).toHaveText('Public defaults are ready. Save them to receive Nostr messages and invitations, or edit the list.')
    await expect(page.locator('#dmRelayList')).toHaveValue('wss://relay.primal.net/\nwss://relay.ditto.pub/\nwss://nostr.data.haus/')
    expect(await relayHolds({ kinds: [10050], authors: [getPublicKey(secret)] })).toHaveLength(0)
    await page.locator('#dmRelayList').fill(`wss://dm.example\n${relay.href}`)
    await page.locator('#dmRelaySave').click()
    await expect(page.locator('#dmRelayStatus')).toHaveText('Your Nostr inbox relays were published.')
    const lists = await relayHolds({ kinds: [10050], authors: [getPublicKey(secret)] })
    expect(lists).toHaveLength(1)
    expect(lists[0]!.tags.filter(tag => tag[0] === 'relay').map(tag => tag[1])).toEqual(['wss://dm.example/', relay.href])
    await page.locator('#dmRelaySettingsClose').click()
    await page.locator('#dmRelaySettingsOpen').click()
    await expect(page.locator('#dmRelayList')).toHaveValue(`wss://dm.example/\n${relay.href}`)
    await expect(page.locator('#dmRelaySwapRow')).toBeHidden()

    // A list naming a relay some connections cannot reach is offered another
    // in its place, and nothing is published until the person saves it.
    await page.locator('#dmRelayList').fill(`wss://nos.lol/\n${relay.href}`)
    await page.locator('#dmRelaySave').click()
    await expect.poll(async () => (await relayHolds({ kinds: [10050], authors: [getPublicKey(secret)] })).some(list => list.tags.some(tag => tag[1] === 'wss://nos.lol/'))).toBe(true)
    await page.locator('#dmRelaySettingsClose').click()
    await page.locator('#dmRelaySettingsOpen').click()
    await expect(page.locator('#dmRelaySwapText')).toContainText('nos.lol has stopped answering some internet connections')
    await page.getByRole('button', { name: 'Use relay.primal.net instead', exact: true }).click()
    await expect(page.locator('#dmRelayList')).toHaveValue(`wss://relay.primal.net/\n${relay.href}`)
    await expect(page.locator('#dmRelaySwapRow')).toBeHidden()
    expect((await relayHolds({ kinds: [10050], authors: [getPublicKey(secret)] })).some(list => list.tags.some(tag => tag[1] === 'wss://relay.primal.net/'))).toBe(false)
    await page.locator('#dmRelayList').fill(`wss://dm.example\n${relay.href}`)
    await page.locator('#dmRelaySave').click()
    await expect(page.locator('#dmRelayStatus')).toHaveText('Your Nostr inbox relays were published.')
    await page.locator('#dmRelaySettingsClose').click()

    await page.goto(link)
    await page.reload()
    await page.locator('#join').click()
    await expect(page.locator('#roomArea')).toBeVisible()
    const rowan = await rowanContext.newPage()
    await rowan.goto(link)
    await rowan.locator('#displayName').fill('Rowan')
    await rowan.locator('#join').click()
    await expect(rowan.locator('#roomArea')).toBeVisible()

    await openMember(page, 'Rowan')
    await page.getByRole('button', { name: /^Message Rowan privately/ }).click()
    await expect(page.locator('#status')).toContainText(/Private conversation with Rowan/, { timeout: 30_000 })
    // A signed-in account's rooms are kept under its own prefix.
    const links = await page.evaluate(() => Object.keys(localStorage).filter(key => key.includes('kithmoot.room.'))
      .map(key => { try { return JSON.parse(localStorage.getItem(key)!).link as string } catch { return '' } }))
    const conversation = links.map(candidate => { try { return parseRoomLink(candidate) } catch { return undefined } })
      .find(parsed => parsed?.policy?.members?.length === 2)
    expect(conversation?.relays).toEqual(['wss://dm.example/', relay.href])
    // The invitation went where the link says, so a device that was never in
    // the conversation can fetch it.
    await expect.poll(async () => (await relayHolds({ kinds: [1463] })).length).toBeGreaterThan(0)
  } finally { await ada.close(); await rowanContext.close() }
})

for (const width of [390, 1440]) {
  test(`roster refresh keeps private-chat clicks and volume focus at ${width}px`, async ({ browser, baseURL }) => {
    const secret = generateSecretKey()
    const context = await device(browser, baseURL!, secret)
    const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
    const link = encodeRoomLink(baseURL!, { secret: generateRoomSecret(), name: 'Roster controls', relays: [relay.href], iceUrls: [] })
    let peerClock = Math.floor(Date.now() / 1000)
    // A synthetic human endpoint, publishing real signed room presence.
    const rowan = await RoomAgent.join({ link, relays: [TEST_RELAY_WS], name: 'Rowan', agent: false, now: () => peerClock })
    try {
      const page = await context.newPage()
      await page.setViewportSize({ width, height: 844 })
      await signIn(page, baseURL!)
      await page.goto(link)
      await page.reload()
      await page.locator('#join').click()
      await expect(page.locator('#roomArea')).toBeVisible()
      await openMember(page, 'Rowan')
      const button = page.getByRole('button', { name: 'Message Rowan privately', exact: true })
      await expect(button).toBeVisible()
      await button.scrollIntoViewIfNeeded()
      await page.evaluate(() => {
        const list = document.querySelector('#sheetRoster')!
        list.setAttribute('data-test-refreshes', '0')
        new MutationObserver(() => list.setAttribute('data-test-refreshes', String(Number(list.getAttribute('data-test-refreshes')) + 1)))
          .observe(list, { childList: true, subtree: true })
      })
      const refresh = async () => {
        const before = Number(await page.locator('#sheetRoster').getAttribute('data-test-refreshes'))
        peerClock++
        await rowan.session.announce()
        await expect.poll(async () => Number(await page.locator('#sheetRoster').getAttribute('data-test-refreshes'))).toBeGreaterThan(before)
      }
      const box = await button.boundingBox()
      if (!box) throw new Error('Private-message button has no bounds')
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await page.mouse.down()
      await refresh()
      await page.mouse.up()
      await expect(page.locator('#chatLog')).toContainText('You started a private conversation with Rowan.')
      await expect.poll(async () => page.evaluate(() => Object.keys(localStorage).filter(key => key.includes('kithmoot.room.'))
        .map(key => { try { return JSON.parse(localStorage.getItem(key)!).link as string } catch { return '' } }))
        .then(links => links.map(value => { try { return parseRoomLink(value) } catch { return undefined } })
          .filter(room => room?.policy?.members?.includes(rowan.participant) && room.policy.members.includes(getPublicKey(secret))).length)).toBe(1)

      const slider = page.getByRole('slider', { name: 'Volume for Rowan', exact: true })
      await slider.focus()
      await page.keyboard.press('Home')
      await expect(slider).toHaveValue('0')
      await refresh()
      await expect(slider).toBeFocused()
      await expect(slider).toHaveValue('0')
      await page.keyboard.press('End')
      await expect.poll(async () => Number(await slider.inputValue())).toBeGreaterThan(0)
      await slider.scrollIntoViewIfNeeded()
      const range = await slider.boundingBox()
      if (!range) throw new Error('Volume slider has no bounds')
      const maximum = Number(await slider.getAttribute('max'))
      await page.mouse.move(range.x + range.width / 4, range.y + range.height / 2)
      await page.mouse.down()
      await expect.poll(async () => Number(await slider.inputValue())).toBeLessThan(maximum / 2)
      await refresh()
      await page.mouse.move(range.x + range.width * 3 / 4, range.y + range.height / 2, { steps: 5 })
      await page.mouse.up()
      await expect.poll(async () => Number(await slider.inputValue())).toBeGreaterThan(maximum / 2)
      const check = page.locator('#sheetRoster .rosterRow', { has: button }).locator('.verifyChip')
      await check.focus()
      await refresh()
      await expect(check).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(page.locator('#verifyDialog')).toBeVisible()
      await expect(page.locator('#verifyConfirm')).toBeDisabled()
      await page.keyboard.press('Escape')
      await expect(page.locator('#verifyDialog')).toBeHidden()
      peerClock++
      await rowan.leave()
      await expect(button).toHaveCount(0)
      await expect(slider).toHaveCount(0)
    } finally { await context.close().catch(() => {}); await rowan.leave() }
  })
}

test('a disconnected signer offers Reconnect before forgetting an account room, and names the signer', async ({ browser, baseURL }) => {
  let unavailable = false
  const secret = generateSecretKey()
  const context = await device(browser, baseURL!, secret, true, async () => { if (unavailable) throw new Error('Signer offline') })
  try {
    const page = await context.newPage()
    await signIn(page, baseURL!)
    await openNewRoomForm(page)
    await page.locator('#roomName').fill('Kept on the account')
    await nameCreator(page, 'Ada')
    await page.locator('#create').click()
    await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    await expect(page.locator('#roomSyncStatus')).toContainText('accepted by a relay')

    unavailable = true
    await page.goto(baseURL!)
    await page.reload()
    const notice = page.locator('#accountReconnect')
    await expect(notice).toBeVisible()
    // Named, never keyed; one Reconnect whatever the signer.
    await expect(page.locator('#accountReconnectText')).toHaveText(/^Reconnect (your Nostr account|.+) to see its rooms\.$/)
    await expect(notice).not.toContainText('npub1')
    await expect(page.locator('#accountReconnectButton')).toHaveText('Reconnect')
    await expect(page.locator('#roomList .roomRow')).toHaveCount(0)

    // The same room in this browser's own list, as a visit in a tab without
    // the signer leaves it: the case where a local Forget used to look done.
    await page.evaluate(pubkey => {
      const prefix = `kithmoot.account.${pubkey}.`
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith(prefix + 'kithmoot.room.')) localStorage.setItem(key.slice(prefix.length), localStorage.getItem(key)!)
      }
    }, getPublicKey(secret))
    await page.reload()
    await expect(page.locator('#roomList .roomRow')).toHaveCount(1)
    await expect(notice).toContainText('to see its rooms')

    const forgetRow = page.locator('#roomList .roomRow', { has: page.locator('.roomName', { hasText: 'Kept on the account' }) })
    await forgetRow.locator('.rowMenu').click()
    await page.getByRole('menuitem', { name: 'Forget this room' }).click()
    const dialog = page.getByRole('alertdialog')
    await expect(dialog).toContainText('Reconnect before forgetting')
    await expect(dialog).toContainText('your Nostr browser extension is not connected in this tab')
    await expect(page.locator('#actionAlternative')).toHaveText('Forget in this browser only')
    await page.locator('#actionCancel').click()
    await expect(page.locator('#roomList .roomRow')).toHaveCount(1)

    unavailable = false
    await forgetRow.locator('.rowMenu').click()
    await page.getByRole('menuitem', { name: 'Forget this room' }).click()
    await page.locator('#actionConfirm').click()
    await page.getByRole('button', { name: /Browser extension/ }).click()
    await expect(page.getByRole('alertdialog')).toContainText('from your Nostr room bookmarks on all devices')
    await page.locator('#actionConfirm').click()
    await expect(page.locator('#roomSyncStatus')).toContainText('accepted by a relay')
    await expect(notice).toBeHidden()
    await expect(page.locator('#roomList .roomRow')).toHaveCount(0)
    expect(await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('kithmoot.room.')))).toEqual([])
    await page.reload()
    await expect(page.locator('#homeSignIn')).toBeHidden()
    await expect(page.locator('#roomList .roomRow')).toHaveCount(0)
  } finally { await context.close() }
})

test('leave and tidy up deletes in order while the keys exist, takes a second tab out, and leaves nothing of the person for the room', async ({ browser, baseURL }) => {
  const secret = generateSecretKey()
  const account = getPublicKey(secret)
  const context = await device(browser, baseURL!, secret)
  try {
    const page = await context.newPage()
    await signIn(page, baseURL!)
    await openNewRoomForm(page)
    await page.locator('#roomName').fill('Tidy me')
    await nameCreator(page, 'Ada')
    await page.locator('#create').click()
    await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    await expect(page.locator('#roomSyncStatus')).toContainText('accepted by a relay')
    const link = await page.locator('#shareUrl').inputValue()
    await expect(page.locator('#roomArea')).toBeVisible()
    await page.locator('#chatInput').fill('Something to tidy')
    await page.locator('#chatInput').press('Enter')
    await expect(page.locator('#chatLog')).toContainText('Something to tidy')

    const second = await context.newPage()
    await second.goto(link)
    // Another tab of the same device and account: the room opens itself.
    await expect(second.locator('#roomArea')).toBeVisible()

    const held = await page.evaluate(() => {
      const device = Object.keys(localStorage).find(key => key.startsWith('kithmoot.device.'))!
      const owner = Object.keys(localStorage).find(key => key.startsWith('kithmoot.invitation-owner.v1.'))!
      return { roomId: device.slice('kithmoot.device.'.length), deviceSk: JSON.parse(localStorage.getItem(device)!).sk as string,
        invitationId: owner.slice('kithmoot.invitation-owner.v1.'.length), inviterSk: JSON.parse(localStorage.getItem(owner)!).inviterSk as string }
    })
    const devicePub = getPublicKey(hexToBytes(held.deviceSk)), inviterPub = getPublicKey(hexToBytes(held.inviterSk))
    expect((await relayHolds({ authors: [devicePub] })).length).toBeGreaterThan(0)
    // The invitation is signed again while the room is open, to keep it alive
    // on relays that forget, so there may be several copies; tidying deletes them all.
    expect((await relayHolds({ authors: [inviterPub], kinds: [1463] })).length).toBeGreaterThanOrEqual(1)

    await leaveRoom(page, { tidy: true })
    const dialog = page.locator('#tidyUpDialog')
    await expect(dialog).toBeVisible()
    await expect(page.locator('#tidyUpSteps li')).toHaveCount(9)
    await expect(page.locator('#tidyUpSteps li[data-step="files"]')).toBeVisible()
    await expect(page.locator('#tidyUpLimits')).toContainText('Other members’ messages')
    await page.locator('#tidyUpTombstone').check()
    await expect(page.locator('#tidyUpSteps')).toContainText('and the tombstone')
    await page.locator('#tidyUpRun').click()
    await expect(page.locator('#tidyUpDone')).toBeVisible({ timeout: 60_000 })
    await expect(page.locator('#tidyUpResults')).toContainText('Tidied up')
    await expect(page.locator('#roomArea')).toBeHidden()

    await expect(second.locator('#roomArea')).toBeHidden()
    await expect(second.locator('#status')).toContainText('tidied this room up in another tab')
    // A read position is published a few seconds after the chat was read, so
    // the one this room earned is due about now. Wait past it: without the
    // wait, a fast machine asks the relay before the record was ever due and
    // a slow one fails instead, which is how this was a CI-only bug.
    await page.waitForTimeout(6_000)

    const deletions = (await relayHolds({ kinds: [5], authors: [inviterPub, devicePub, account] }))
    // The room was never retired, so there is no retirement notice to delete.
    await expect(page.locator('#tidyUpSteps li[data-step="retirement"]')).toContainText('Nothing found to delete')
    expect(deletions.map(event => event.pubkey)).toEqual([inviterPub, devicePub, account])
    expect(deletions.map(event => event.tags.filter(t => t[0] === 'k').map(t => t[1]))).toEqual([['1463'], expect.arrayContaining(['1460']), ['30078']])
    for (const event of deletions) expect(event.tags.some(t => t[0] === 'e')).toBe(true)
    expect(deletions[2]!.tags.filter(t => t[0] === 'a').map(t => t[1])).toEqual(expect.arrayContaining([expect.stringMatching(new RegExp(`^30078:${account}:kithmoot\\.rooms\\.v1\\.`))]))
    expect((await relayHolds({ authors: [devicePub] })).filter(event => event.kind !== 5)).toEqual([])
    expect((await relayHolds({ authors: [inviterPub] })).filter(event => event.kind !== 5)).toEqual([])
    expect((await relayHolds({ authors: [account], kinds: [30078] }))).toEqual([])

    for (const who of [page, second]) {
      const keys = await who.evaluate(() => [...Object.keys(localStorage), ...Object.keys(sessionStorage)])
      expect(keys.filter(key => key.includes(held.roomId) || key.includes(held.invitationId))).toEqual([])
    }
    await page.locator('#tidyUpDone').click()
    await expect(page.locator('#roomList .roomRow')).toHaveCount(0)
  } finally { await context.close() }
})

test('choosing a visitor after sign-out requires an explicit decision and labels the composer', async ({ browser, baseURL }) => {
  const context = await device(browser, baseURL!)
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  const link = encodeRoomLink(baseURL!, { secret: generateRoomSecret(), name: 'Visitor choice', relays: [relay.href], iceUrls: [] })
  const clerk = await RoomAgent.join({ link, relays: [TEST_RELAY_WS], name: 'Tally' })
  try {
    const page = await context.newPage()
    await signIn(page, baseURL!)
    await openSettings(page, 'Account')
    await page.locator('#signOut').click()
    // Wait until signet-login has cleared its storage. Navigating before then
    // can leave the account to be restored on the next load.
    await expect(page.locator('#status')).toContainText('Signed out')
    await page.goto(link)
    await page.reload()
    // The account was used here, so the way down to a name is confirmed once.
    await page.locator('#joinVisitor').click()
    await page.locator('#actionConfirm').click()
    await expect(page.locator('#displayNameHint')).toHaveText('Just a name, not your Nostr account.')
    await page.locator('#displayName').fill('Same familiar name')
    await page.locator('#join').click()
    await expect(page.locator('#roomArea')).toBeVisible()
    await openRoomInfoPage(page, 'How you appear')
    await expect(page.locator('#sendingIdentity')).toHaveAttribute('aria-label', /Sending as visitor/)
    await expect(page.locator('#sendingIdentity')).toContainText('Same familiar name')
    await page.locator('#sendingIdentity button').click()
    await expect(page.getByRole('alertdialog')).toContainText('Agents may not recognise you')
    await expect(page.getByRole('button', { name: 'Leave to sign in', exact: true })).toBeVisible()
    await page.locator('#actionCancel').click()
    await page.locator('#roomSheetClose').click()
    await page.locator('#chatInput').fill('Deliberate visitor message')
    await page.locator('#chatInput').press('Enter')
    await expect.poll(() => clerk.chat.messages().find(m => m.text === 'Deliberate visitor message')).toBeTruthy()
    for (const width of [320, 390, 1440]) {
      await page.setViewportSize({ width, height: 844 })
      expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false)
    }
  } finally { await context.close(); await clerk.leave() }
})

test('shared projects keep three scopes separate and carry a reviewed invitation from desktop to another phone session', async ({ browser, baseURL }, testInfo) => {
  test.setTimeout(120_000)
  const aliceSk = generateSecretKey(), bobSk = generateSecretKey(), carolSk = generateSecretKey(), agentSk = generateSecretKey()
  const aliceKey = getPublicKey(aliceSk), bobKey = getPublicKey(bobSk), carolKey = getPublicKey(carolSk), agentKey = getPublicKey(agentSk)
  const relay = new URL('/__test-relay', baseURL!); relay.protocol = 'wss:'
  const keepers = await Promise.all(['Kithmoot room', 'Bothy room', 'Research room'].map(name => RoomAgent.create({ base: baseURL!, name: 'Keeper', roomName: name, ...agentRelaysFor(baseURL!) })))
  // The first room's link carries no name, as a link made on Android does:
  // the name a member sees for it comes from the project alone.
  const roomLinks = keepers.map((k, i) => ({ roomId: k.roomId, name: k.link.name!, link: encodeRoomLink(baseURL!, { ...k.link, relays: [relay.href], ...(i === 0 ? { name: undefined } : {}) }), openedAt: 1, readAt: 0 }))
  const aContext = await device(browser, baseURL!, aliceSk), bContext = await device(browser, baseURL!, bobSk), cContext = await device(browser, baseURL!, carolSk)
  const contexts = [aContext, bContext, cContext]
  await aContext.addInitScript(({ rooms, pubkey }) => {
    if (localStorage.getItem('shared-project-fixture')) return
    for (const room of rooms) localStorage.setItem(`kithmoot.account.${pubkey}.kithmoot.room.${room.roomId}`, JSON.stringify(room))
    localStorage.setItem('shared-project-fixture', 'true')
  }, { rooms: roomLinks, pubkey: aliceKey })
  const a = await aContext.newPage(), b = await bContext.newPage(), c = await cContext.newPage()
  const errors: string[] = []
  for (const p of [a, b, c]) p.on('pageerror', e => errors.push(e.message))
  async function loginAccount(page: Page) {
    await page.goto(baseURL! + '?signin=nostr')
    await page.getByRole('button', { name: /Browser extension/ }).click()
    await openSettings(page, 'Account')
    await expect(page.locator('#signOut')).toBeVisible()
    await closeSettings(page)
    // History restores the home heading and room list. Wait for that state
    // before clicking: its layout can move this button during a pointer tap.
    await expect(page.locator('#sharedProjectNew')).toBeEnabled()
    await openProjects(page)
    await expect(page.locator('#sharedProjects')).toBeVisible()
  }
  async function createProject(name: string, room: string, members: [string, 'person' | 'agent'][]) {
    await a.locator('#sharedProjectNew').click()
    await a.locator('#sharedProjectName').fill(name)
    for (const [pubkey, kind] of members) {
      await a.locator('#sharedProjectNpub').fill(npubEncode(pubkey))
      await a.locator('#sharedProjectContactKind').selectOption(kind)
      await a.locator('#sharedProjectAddPerson').click()
    }
    await a.locator('#sharedProjectRooms').getByRole('checkbox', { name: room, exact: true }).check()
    await a.locator('#sharedProjectSave').click()
    await expect(a.locator('#sharedProjectEditor')).not.toBeVisible()
    await expect(a.locator('#sharedProjectsList h3', { hasText: name })).toHaveCount(1)
  }
  try {
    await a.setViewportSize({ width: 1440, height: 900 })
    await loginAccount(a); await loginAccount(b); await loginAccount(c)
    await createProject('Kithmoot', 'Kithmoot room', [[bobKey, 'person'], [agentKey, 'agent']])
    await createProject('Bothy', 'Bothy room', [[carolKey, 'person'], [agentKey, 'agent']])
    await createProject('Research', 'Research room', [[carolKey, 'person']])
    await expect(b.locator('#sharedProjectsList h3')).toHaveText(['Kithmoot'])
    await expect(c.locator('#sharedProjectsList h3')).toHaveText(['Bothy', 'Research'])
    await expect(b.locator('#sharedProjectsList')).not.toContainText('Bothy')
    await b.getByRole('button', { name: 'Review and join', exact: true }).click()
    await expect(b.locator('#sharedProjectPeople input:checked')).toHaveCount(3)
    await expect(b.locator('#sharedProjectRooms')).toContainText('Kithmoot room')
    const ownerCard = a.locator('.sharedProjectCard').filter({ has: a.getByRole('heading', { name: 'Kithmoot', exact: true }) })
    async function renameKithmoot(name: string) {
      await a.locator('.sharedProjectCard').filter({ has: a.getByRole('button', { name: 'Kithmoot room', exact: true }) }).getByRole('button', { name: 'Edit project', exact: true }).click()
      await a.locator('#sharedProjectName').fill(name)
      await a.locator('#sharedProjectSave').click()
      await expect(a.locator('#sharedProjectEditor')).not.toBeVisible()
      await expect(b.locator('#sharedProjectsList h3')).toHaveText([name])
    }
    await expect(ownerCard).toBeVisible()
    await renameKithmoot('Kithmoot updated')
    await b.locator('#sharedProjectSave').click()
    await expect(b.locator('#sharedProjectError')).toContainText('invitation changed')
    await expect(b.locator('#sharedProjectEditor')).toBeVisible()
    await b.locator('#sharedProjectCancel').click()
    await renameKithmoot('Kithmoot')
    await b.getByRole('button', { name: 'Review and join', exact: true }).click()
    await b.locator('#sharedProjectSave').click()
    await expect(b.locator('#sharedProjectEditor')).not.toBeVisible()
    await expect(b.locator('#sharedProjectsList').getByRole('button', { name: 'Kithmoot room', exact: true })).toBeVisible()
    await expect(b.locator('#sharedProjectsStatus')).not.toContainText('awaiting relay confirmation')
    const roomButton = b.locator('#sharedProjectsList').getByRole('button', { name: 'Kithmoot room', exact: true })
    await roomButton.focus()
    await renameKithmoot('Kithmoot updated')
    await expect(roomButton).toBeFocused()
    await expect(b.locator('#chatFilters .chip[data-filter^="shared:"]')).toHaveText(['Kithmoot updated'])
    await renameKithmoot('Kithmoot')
    await expect(roomButton).toBeFocused()
    await b.screenshot({ path: testInfo.outputPath('shared-project-phone.png') })
    expect(await b.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false)
    const privateCache = await b.evaluate(pubkey => localStorage.getItem(`kithmoot.shared-projects.v1.${pubkey}`), bobKey)
    expect(privateCache).toBeTruthy(); expect(privateCache).not.toContain('Kithmoot'); expect(privateCache).not.toContain(carolKey)

    const phoneContext = await device(browser, baseURL!, bobSk); contexts.push(phoneContext)
    const phone = await phoneContext.newPage(); phone.on('pageerror', e => errors.push(e.message))
    await loginAccount(phone)
    await expect(phone.locator('#sharedProjectsList h3')).toHaveText(['Kithmoot'])
    await expect(phone.locator('#sharedProjectsList').getByRole('button', { name: 'Review and join' })).toHaveCount(0)
    await phone.locator('#sharedProjectsList').getByRole('button', { name: 'Kithmoot room', exact: true }).click()
    await expect(phone.locator('#roomArea')).toBeVisible()
    await expect(phone.locator('#roomTitle')).toHaveText('Kithmoot room')
    await phone.locator('#chatInput').fill('Hello from the shared project on my phone')
    await phone.locator('#chatInput').press('Enter')
    await expect.poll(() => keepers[0]!.chat.messages().some(m => m.text === 'Hello from the shared project on my phone')).toBe(true)

    await a.locator('#sharedProjectsList').getByRole('button', { name: 'Kithmoot room', exact: true }).click()
    await expect(a.locator('#roomArea')).toBeVisible()
    await expect(a.locator('#chatFilters .chip').filter({ hasNotText: /^(All|Unread|Mentions)$/ })).toHaveText(['Bothy', 'Kithmoot', 'Research'])
    await a.locator('#chatInput').fill('Keep this draft in Kithmoot')
    await a.locator('#roomList').getByRole('button', { name: 'Open Bothy room', exact: true }).click()
    await expect(a.locator('#roomTitle')).toHaveText('Bothy room')
    await expect(a.locator('#chatInput')).toHaveValue('')
    await a.locator('#roomList').getByRole('button', { name: 'Open Kithmoot room', exact: true }).click()
    await expect(a.locator('#chatInput')).toHaveValue('Keep this draft in Kithmoot')
    await a.screenshot({ path: testInfo.outputPath('shared-project-desktop.png') })
    expect(await a.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false)
    expect(errors).toEqual([])
  } finally { for (const keeper of keepers) keeper.leave(); await Promise.all(contexts.map(context => context.close())) }
})


test('granted contacts pair with explicit fields and a confirmed code, persist and disappear on revocation', async ({ browser, baseURL }) => {
  const secret = generateSecretKey(), account = getPublicKey(secret)
  const context = await device(browser, baseURL!, secret)
  await context.addInitScript(() => localStorage.setItem('kithmoot.profiles.enabled', 'true'))
  const peerSecret = generateSecretKey(), peer = getPublicKey(peerSecret)
  const peerContext = await device(browser, baseURL!, peerSecret)
  const publisher = new NostrRelayPool([TEST_RELAY_WS])
  try {
    const page = await context.newPage()
    await signIn(page, baseURL!)
    await openNewRoomForm(page)
    await page.locator('#roomName').fill('Granted contacts acceptance')
    await nameCreator(page, 'Ada')
    await page.locator('#create').click()
    await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    await publisher.publish(finalizeEvent({ kind: 0, created_at: Math.floor(Date.now() / 1000), tags: [],
      content: JSON.stringify({ name: 'Granted Ada' }) }, peerSecret))
    const peerPage = await peerContext.newPage()
    await signIn(peerPage, baseURL!)
    await peerPage.goto(page.url())
    await peerPage.reload()
    await expect(peerPage.locator('#join')).toBeVisible()
    await peerPage.locator('#join').click()
    await expect(peerPage.locator('#roomArea')).toBeVisible()
    const peerTile = page.locator('#room .participant', { hasText: 'Granted Ada' })
    // A tile shows a check chip only when something needs attention, so the
    // check's words are read in the room's list of people.
    const expectCheck = async (words: string) => {
      // The contacts panel is modal, so it is closed while the room's people are read, and put back after.
      const contactsOpen = await page.locator('#contactsClose').isVisible()
      if (contactsOpen) await page.locator('#contactsClose').click()
      await expect((await openMember(page, 'Granted Ada')).locator('.verifyChip')).toHaveText(words)
      await page.locator('#roomSheetClose').click()
      await expect(page.locator('#roomSheet')).toHaveJSProperty('open', false)
      if (contactsOpen) {
        await page.locator('#roomContacts').evaluate(button => (button as HTMLButtonElement).click())
        await page.locator('#signetContactsAccess').evaluate(el => { (el as HTMLDetailsElement).open = true })
      }
    }
    await expect(peerTile).toHaveCount(1, { timeout: 30000 })
    await page.locator('#roomContacts').evaluate(button => (button as HTMLButtonElement).click())
    await page.locator('#signetContactsAccess').evaluate(el => { (el as HTMLDetailsElement).open = true })
    await expect(page.locator('#signetContactsTiers')).not.toBeChecked()
    await expect(page.locator('#signetContactsChecks')).not.toBeChecked()
    await page.locator('#signetContactsTiers').check()
    await page.locator('#signetContactsChecks').check()
    await page.locator('#signetContactsConnect').click()
    await expect(page.locator('#signetContactsUri')).not.toHaveValue('')
    const request = parsePairingRequestV2(await page.locator('#signetContactsUri').inputValue()).request!
    expect(request.capabilities).toContain('signet.contacts.read:tier')
    expect(request.capabilities).toContain('signet.contacts.read:checks')
    const railKey = generateSecretKey(), rail = getPublicKey(railKey), ephemeral = generateSecretKey()
    const grantId = 'a'.repeat(32), now = Math.floor(Date.now() / 1000)
    const ack = buildPairingAckV2({ v: 2, grantId, railPubkey: rail, projectionTag: projectionTag(grantId), proposalTag: proposalTag(grantId, account),
      relay: request.rendezvousRelay, grantedCapabilities: request.capabilities, maxStalenessSeconds: 21600, challenge: request.challenge })
    await publisher.publish(finalizeEvent(ackEventTemplate(getPublicKey(ephemeral), account, now,
      encrypt(ack, getConversationKey(ephemeral, account))), ephemeral))
    const projection: ContactProjectionV2 = { v: 2, grantId, scopes: request.capabilities, issuedAt: now, expiresAt: now + 600,
      frontier: { maxClock: 1, opCount: 0, publishedAt: now, deviceId: 'b'.repeat(32) },
      contacts: [{ contactId: 'c'.repeat(32), displayName: 'Granted Ada', identities: [{ pubkey: peer }], effectiveTier: 'kith',
        checks: [{ pubkey: peer, method: 'words', checkedAt: now * 1000 }] }] }
    const publish = async (value: ContactProjectionV2, at: number) => {
      await expect.poll(() => Math.floor(Date.now() / 1000)).toBeGreaterThanOrEqual(at)
      const content = await sealVaultPayload(JSON.stringify(value), { nip44Encrypt: async (to, text) => encrypt(text, getConversationKey(railKey, to)) }, account)
      await publisher.publish(finalizeEvent(projectionEventTemplate(rail, grantId, at, content!), railKey))
    }
    await publish(projection, now)
    // Signet's half of the code: worked out from its own copy of the four
    // values, and compared with what the person reads off this screen.
    await expect(page.locator('#signetContactsCode')).toHaveText(
      formatPairingCode(pairingCode({ appPubkey: account, challenge: request.challenge, grantId, railPubkey: rail })), { timeout: 30000 })
    // An approval alone links nothing.
    await expect(page.locator('#signetContactsQr')).toBeHidden()
    await expect(page.locator('#signetGrantedContacts li')).toHaveCount(0)
    await page.locator('#signetContactsMatched').click()
    await expect(page.locator('#signetContactsConfirm')).toBeHidden({ timeout: 30000 })
    await expect(page.locator('#signetContactsPairing')).toBeHidden({ timeout: 30000 })
    await page.locator('#signetContactsRefresh').click()
    await expect(page.locator('#signetGrantedContacts')).toContainText('Granted Ada')
    await expect(page.locator('#signetGrantedContacts')).toContainText('kith')
    await expectCheck('Signet check')
    await page.reload()
    await expect(page.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    await page.locator('#roomContacts').evaluate(button => (button as HTMLButtonElement).click())
    await page.locator('#signetContactsAccess').evaluate(el => { (el as HTMLDetailsElement).open = true })
    await expect(page.locator('#signetGrantedContacts')).toContainText('Granted Ada', { timeout: 30000 })
    await expectCheck('Signet check')
    const noChecks = { ...projection, scopes: projection.scopes.filter(scope => !scope.includes('read:check')),
      frontier: { ...projection.frontier, maxClock: 2 }, contacts: projection.contacts.map(({ checks, ...contact }) => contact) }
    await publish(noChecks, now + 1)
    await page.locator('#signetContactsRefresh').click()
    await expectCheck('Not checked')
    const blocked = { ...projection, frontier: { ...projection.frontier, maxClock: 3 },
      contacts: [{ ...projection.contacts[0], blocked: true }] }
    await publish(blocked, now + 2)
    await page.locator('#signetContactsRefresh').click()
    await expect(page.locator('#signetGrantedContacts li')).toHaveCount(0)
    await page.locator('#contactsClose').click()
    await expect(peerTile).toHaveCount(0)
    await page.locator('#roomContacts').evaluate(button => (button as HTMLButtonElement).click())
    await page.locator('#signetContactsAccess').evaluate(el => { (el as HTMLDetailsElement).open = true })
    await publish({ ...blocked, revoked: true, contacts: [] }, now + 3)
    await page.locator('#signetContactsRefresh').click()
    await expect(page.locator('#signetContactsState')).toContainText('revoked')
    await expect(page.locator('#signetGrantedContacts li')).toHaveCount(0)
    await page.locator('#contactsClose').click()
    await expect(peerTile).toHaveCount(0)
  } finally { await context.close(); await peerContext.close(); publisher.close() }
})
