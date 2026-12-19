import { test, expect, type Page } from '@playwright/test'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { npubEncode } from 'nostr-tools/nip19'
import { wrapEvent } from 'nostr-tools/nip59'
import { NostrRelayPool } from '../src/relay-pool.js'
import { encodeRoomLink, parseRoomLink } from '../src/link.js'
import { deriveRoom, generateRoomSecret } from '../src/room.js'
import { deriveInvitationId } from '../src/invitation.js'
import { dmPolicy } from '../src/dm.js'
import { accountDevice, configureAccountTestRelay, signInAccount } from './nostr-account.js'
import { TEST_RELAY_HTTP, TEST_RELAY_WS, switchToRoom, openNewRoomForm, openRoomDetails, openSettings, openProfileSettings, closeProfileSettings } from './browser.js'

/** These Following journeys start with a deliberate public-profile opt-in. */
async function accountWithProfiles(...args: Parameters<typeof accountDevice>) {
  const context = await accountDevice(...args)
  await context.addInitScript(() => localStorage.setItem('kithmoot.profiles.enabled', 'true'))
  return context
}

/** A key as the app shortens it when there is no name. */
const shortNpub = (pubkey: string): string => { const npub = npubEncode(pubkey); return `${npub.slice(0, 10)}…${npub.slice(-4)}` }

/** People, from the rail. */
async function openPeople(page: Page): Promise<void> {
  await page.locator('#railPeople').click()
  await expect(page.locator('#peopleList')).toBeVisible()
}

/** Start (or open) the private chat with the person whose thread is showing. */
async function startPrivateChat(page: Page): Promise<void> {
  await page.locator('#peopleInvite').click()
  await page.getByRole('menuitem', { name: /^A private chat/ }).click()
}

/** Open the Contact info panel for the person whose thread is showing. */
async function openContactInfo(page: Page): Promise<void> {
  await page.locator('#peoplePaneTitle button').click()
  await expect(page.locator('.peopleInfo')).toBeVisible()
}

/** Loading a saved invitation does not decrypt it or join its room. */
async function openPrivateChatCopy(page: Page): Promise<void> {
  await expect(page.locator('#chatInvitations li[data-invitation]')).toHaveCount(0)
  await openSettings(page, 'Account')
  await page.locator('#nostrAccountInboxEntry').click()
  await page.locator('#nostrInboxLoad').click()
  await expect(page.locator('.ordinaryMessageOpen').first()).toBeVisible()
  // A new invitation arrives after its one-line note: open both, the invitation is the one with a review.
  const closed = page.locator('.ordinaryMessageOpen:visible:enabled')
  const review = page.locator('.ordinaryInvitationReview:visible')
  for (let tries = 0; tries < 4 && await review.count() === 0; tries++) {
    if (await closed.count() === 0) { await page.waitForTimeout(500); continue }
    await closed.first().click()
    await page.waitForTimeout(600)
  }
}

/** Invitations share the ordinary inbox's explicit decryption and review. */
async function reviewPrivateChatInvitation(page: Page): Promise<void> {
  await openPrivateChatCopy(page)
  const review = page.locator('.ordinaryInvitationReview:visible')
  await expect(review).toHaveCount(1)
  await expect(page.locator('#roomArea')).toBeHidden()
  await review.click()
}

/** An account's public relay list for private invitations, a follow list
 *  and profiles, all on the test relay the app's public relays lead to. */
async function seed(publisher: NostrRelayPool, baseURL: string, keys: { account: Uint8Array; peers: Uint8Array[] }, follows: string[], names: Map<string, string>) {
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  const now = Math.floor(Date.now() / 1000)
  for (const key of [keys.account, ...keys.peers]) await publisher.publish(finalizeEvent({ kind: 10050, created_at: now, tags: [['relay', relay.href]], content: '' }, key))
  await publisher.publish(finalizeEvent({ kind: 3, created_at: now, tags: follows.map(p => ['p', p]), content: '' }, keys.account))
  for (const key of keys.peers) {
    const name = names.get(getPublicKey(key))
    if (name) await publisher.publish(finalizeEvent({ kind: 0, created_at: now, tags: [], content: JSON.stringify({ name }) }, key))
  }
}

test('People lists the people you follow, and Message starts a private chat with one', async ({ browser, baseURL }) => {
  const aKey = generateSecretKey(), bKey = generateSecretKey(), cKey = generateSecretKey()
  const a = getPublicKey(aKey), b = getPublicKey(bKey), c = getPublicKey(cKey)
  const publisher = new NostrRelayPool([TEST_RELAY_WS])
  const ac = await accountWithProfiles(browser, baseURL!, aKey), bc = await accountWithProfiles(browser, baseURL!, bKey)
  try {
    await seed(publisher, baseURL!, { account: aKey, peers: [bKey, cKey] }, [b, c, a], new Map([[b, 'Bob on Nostr']]))
    const alice = await ac.newPage(); await alice.setViewportSize({ width: 1280, height: 900 })
    await configureAccountTestRelay(alice, baseURL!); await signInAccount(alice, baseURL!)
    await openPeople(alice)
    const rows = alice.locator('#peopleRows')
    await expect(rows.locator('li[data-section="Following"] h3')).toHaveText('Following')
    await expect(rows.getByRole('button', { name: 'Bob on Nostr', exact: true })).toBeVisible()
    // Someone with no profile is named by a shortened key, never in full;
    // the account itself is not listed although its own list names it.
    await expect(rows.locator(`li[data-person="${c}"]`)).toContainText(npubEncode(c).slice(0, 10))
    await expect(rows.locator(`li[data-person="${a}"]`)).toHaveCount(0)
    await alice.locator('#peopleQuery').fill('bob')
    await expect(rows.locator('li[data-person]')).toHaveCount(1)
    await alice.locator('#peopleQuery').fill('')

    await rows.getByRole('button', { name: /^Bob on Nostr/ }).click()
    await expect(alice.locator('#peoplePaneTitle')).toHaveText('Bob on Nostr')
    await expect(alice.locator('#peopleInvite')).toBeEnabled()
    await alice.screenshot({ path: test.info().outputPath('people-following.png') })
    await startPrivateChat(alice)
    await expect(alice.locator('#roomArea')).toBeVisible()
    expect(parseRoomLink(alice.url()).policy?.members?.sort()).toEqual([a, b].sort())
    // Called by the person, not "Private: …" (design-calm-shell 6.2).
    await expect(alice.locator('#roomTitle')).toHaveText('Bob on Nostr')
    await expect(alice.locator('#roomWho')).toHaveText('Private chat')
    await expect(alice.locator('#roomList').getByRole('button', { name: 'Open Bob on Nostr', exact: true })).toBeVisible()
    await alice.locator('#chatInput').fill('Hello Bob, found you through who I follow')
    await alice.locator('#chatInput').press('Enter')
    await expect(alice.locator('#chatLog')).toContainText('Hello Bob, found you through who I follow')

    // Bob sees the request at the top of his chats. Alice is nobody he
    // knows, so she is shown by her key, not by any name she gives herself.
    const bob = await bc.newPage(); await bob.setViewportSize({ width: 1280, height: 900 }); await configureAccountTestRelay(bob, baseURL!); await signInAccount(bob, baseURL!); await reviewPrivateChatInvitation(bob)
    const waiting = bob.locator('#chatInvitations li[data-invitation]')
    await expect(waiting).toHaveCount(1)
    await expect(waiting).toContainText(`Somebody invited you to a private chat`)
    await expect(waiting).toContainText('Sealed for you · ')
    await expect(bob.locator('#railChatsCount')).toHaveText('1')
    await bob.screenshot({ path: test.info().outputPath('invitation.png') })
    await waiting.getByRole('button', { name: `Accept private chat with Somebody` }).click()
    await expect(bob.locator('#roomArea')).toBeVisible()
    await expect(bob.locator('#chatLog')).toContainText('Hello Bob, found you through who I follow')
    await expect(bob.locator('#chatInvitations')).toBeHidden()
  } finally { publisher.close(); await ac.close(); await bc.close() }
})

test('People finds a saved private chat by its local name without a card or follow', async ({ browser, baseURL }) => {
  const key = generateSecretKey(), self = getPublicKey(key), peer = getPublicKey(generateSecretKey())
  const context = await accountWithProfiles(browser, baseURL!, key)
  const secret = generateRoomSecret()
  const { roomId } = deriveRoom(secret)
  const link = encodeRoomLink(baseURL!, { secret, relays: [TEST_RELAY_WS], iceUrls: [], policy: dmPolicy(self, peer) })
  const room = { roomId, link, chatLabel: 'Ellis', openedAt: Math.floor(Date.now() / 1000), readAt: 0 }
  try {
    await context.addInitScript(({ self, room }) => {
      localStorage.setItem(`kithmoot.account.${self}.kithmoot.room.${room.roomId}`, JSON.stringify(room))
    }, { self, room })
    const page = await context.newPage()
    await configureAccountTestRelay(page, baseURL!)
    await signInAccount(page, baseURL!)
    await page.locator('#railChats').click()
    await expect(page.locator('#roomList')).toContainText('Ellis')
    await openPeople(page)
    await page.getByRole('searchbox', { name: 'Find a person' }).fill('ellis')
    await page.locator('#peopleRows').getByRole('button', { name: /^Ellis/ }).click({ timeout: 5_000 })
    await expect(page.locator('#peoplePaneTitle')).toHaveText('Ellis')
    await expect(page.locator('#peopleRows li[data-person]').filter({ hasText: 'Ellis' })).toContainText('Private chat')
    await page.locator('#peopleMore').click()
    await expect(page.getByRole('menuitem', { name: 'Open private chat' })).toBeVisible()
  } finally { await context.close() }
})

test('People searches public names explicitly and prepares a Nostr message to the selected key', async ({ browser, baseURL }) => {
  const key = generateSecretKey(), peerKey = generateSecretKey(), peer = getPublicKey(peerKey)
  const publisher = new NostrRelayPool([TEST_RELAY_WS])
  const context = await accountWithProfiles(browser, baseURL!, key)
  const name = 'Sula Search Fixture'
  try {
    await seed(publisher, baseURL!, { account: key, peers: [peerKey] }, [], new Map([[peer, name]]))
    await publisher.publish(finalizeEvent({ kind: 0, created_at: Math.floor(Date.now() / 1000), tags: [],
      content: JSON.stringify({ name: 'About only', about: name }) }, generateSecretKey()))
    const page = await context.newPage()
    const requests: unknown[] = []
    const activeSearches = new Set<string>()
    page.on('websocket', socket => socket.on('framesent', ({ payload }) => {
      if (typeof payload !== 'string') return
      const [verb, id, filter] = JSON.parse(payload)
      if (verb === 'REQ' && filter?.search !== undefined) {
        requests.push(filter)
        activeSearches.add(id)
      }
      if (verb === 'CLOSE') activeSearches.delete(id)
    }))
    await configureAccountTestRelay(page, baseURL!)
    await signInAccount(page, baseURL!)
    await openPeople(page)
    const search = page.getByRole('searchbox', { name: 'Find a person' })
    await search.fill(name)
    await expect(page.locator('#peopleSearchNostr')).toBeVisible()
    expect(requests).toHaveLength(0)
    await page.locator('#peopleSearchNostr').click()
    const results = page.locator('#peopleRows')
    await expect(results.getByRole('heading', { name: 'On Nostr' })).toBeVisible()
    expect(requests).toEqual([{ kinds: [0], search: name, limit: 16 }])
    await expect.poll(() => activeSearches.size).toBe(0)
    await expect(results.getByRole('button', { name: /About only/ })).toHaveCount(0)
    const recipient = shortNpub(peer)
    await results.getByRole('button', { name: `${name}, ${recipient}`, exact: true }).click()
    await expect(page.locator('#peoplePaneTitle')).toHaveText(name)
    // The thread is ready to write to the selected key, with nothing sent.
    await expect(page.getByRole('textbox', { name: `Message ${name} on Nostr` })).toBeVisible()
  } finally { publisher.close(); await context.close() }
})

test('pasted npub opens a thread, with its signed profile name and no search', async ({ browser, baseURL }) => {
  const key = generateSecretKey(), peerKey = generateSecretKey(), peer = getPublicKey(peerKey)
  const publisher = new NostrRelayPool([TEST_RELAY_WS])
  const context = await accountWithProfiles(browser, baseURL!, key)
  const name = 'Ellis Exact Profile'
  try {
    await seed(publisher, baseURL!, { account: key, peers: [peerKey] }, [peer], new Map())
    const profile = finalizeEvent({ kind: 0, created_at: Math.floor(Date.now() / 1000), tags: [],
      content: JSON.stringify({ display_name: name }) }, peerKey)
    await publisher.publish(profile)
    const page = await context.newPage()
    const requests: unknown[] = []
    page.on('websocket', socket => socket.on('framesent', ({ payload }) => {
      if (typeof payload !== 'string') return
      const [verb, , filter] = JSON.parse(payload)
      if (verb === 'REQ' && filter?.kinds?.[0] === 0 && (filter.limit === 4 || filter.search !== undefined)) requests.push(filter)
    }))
    await configureAccountTestRelay(page, baseURL!)
    await signInAccount(page, baseURL!)
    await openPeople(page)
    const row = page.locator(`#peopleRows li[data-person="${peer}"]`)
    const search = page.getByRole('searchbox', { name: 'Find a person' })
    await search.fill('-' + npubEncode(peer))
    await expect(row).toBeVisible()
    expect(requests).toHaveLength(0)
    // A pasted key needs no search: its row is the only one, and Enter opens the thread.
    await expect(page.locator('#peopleSearchNostr')).toHaveCount(0)
    await expect(page.locator('#peopleRows li[data-person]')).toHaveCount(1)
    // The signed profile can land after the paste on a slow engine, so a paste is repeated until it shows.
    await expect(async () => {
      if (!(await row.textContent())?.includes(name)) { await search.fill(''); await search.fill(npubEncode(peer)) }
      await expect(row).toContainText(name, { timeout: 4000 })
    }).toPass({ timeout: 40000 })
    await search.press('Enter')
    await expect(page.locator('#peopleThread')).toBeVisible()
    expect(requests).toHaveLength(0)
    const back = page.getByRole('button', { name: 'Back to people' })
    if (await back.isVisible()) await back.click()
    await search.fill(name)
    await expect(row).toBeVisible()
  } finally { publisher.close(); await context.close() }
})

for (const searchBy of ['npub', 'Nostr address'] as const) test(`a pasted ${searchBy} opens a stranger’s signed profile details`, async ({ browser, baseURL }) => {
  const peerKey = generateSecretKey(), peer = getPublicKey(peerKey)
  const publisher = new NostrRelayPool([TEST_RELAY_WS])
  const context = await accountWithProfiles(browser, baseURL!)
  const address = '_@ellis.test'
  const name = 'Ellis Studio'
  const about = 'Illustration and printmaking'
  const picture = new URL('ellis.png', baseURL!).href
  try {
    await publisher.publish(finalizeEvent({ kind: 0, created_at: Math.floor(Date.now() / 1000), tags: [],
      content: JSON.stringify({ display_name: name, nip05: address, about, picture }) }, peerKey))
    const page = await context.newPage()
    await page.setViewportSize({ width: 1280, height: 900 })
    let domainQueries = 0
    await page.route('https://ellis.test/.well-known/nostr.json?name=_', async route => {
      domainQueries += 1
      await route.fulfill({ json: { names: { _: peer } } })
    })
    await page.route(picture, route => route.fulfill({ contentType: 'image/png', body: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGOw7Mn8DwAEXgIuYNZitQAAAABJRU5ErkJggg==', 'base64') }))
    await configureAccountTestRelay(page, baseURL!)
    await signInAccount(page, baseURL!)
    await openPeople(page)
    const search = page.getByRole('searchbox', { name: 'Find a person' })
    const row = page.locator(`#peopleRows li[data-person="${peer}"]`)

    await search.fill(searchBy === 'npub' ? npubEncode(peer) : address)
    expect(domainQueries).toBe(0)
    if (searchBy === 'Nostr address') {
      await search.press('Enter')
      await expect(row).toContainText(name)
    }
    await row.getByRole('button').click()
    await expect(page.locator('#peoplePaneTitle')).toHaveText(name)
    await expect(page.locator('#peopleThread')).toContainText(about)
    if (searchBy === 'Nostr address') await expect(page.locator('#peopleThread')).toContainText(address)
    await openContactInfo(page)
    await expect(page.locator('.peopleInfo')).toContainText(about)
    await expect(page.locator('.peopleInfo .contactAvatar img')).toHaveJSProperty('naturalWidth', 1)
    expect(domainQueries).toBe(searchBy === 'Nostr address' ? 1 : 0)
  } finally { publisher.close(); await context.close() }
})

test('a sealed contact introduction labels only the intended message request', async ({ browser, baseURL }) => {
  const account = generateSecretKey(), sponsorKey = generateSecretKey(), senderKey = generateSecretKey(), unrelatedKey = generateSecretKey()
  const self = getPublicKey(account), sponsor = getPublicKey(sponsorKey), sender = getPublicKey(senderKey), unrelated = getPublicKey(unrelatedKey)
  const publisher = new NostrRelayPool([TEST_RELAY_WS])
  const receiver = await accountDevice(browser, baseURL!, account), introducer = await accountDevice(browser, baseURL!, sponsorKey)
  const traffic: string[] = []
  try {
    await seed(publisher, baseURL!, { account, peers: [sponsorKey] }, [], new Map())
    for (const context of [receiver, introducer]) context.on('page', page => {
      const scan = (text: string) => { if (text.includes('kithmoot-message-intro1:') || text.includes('kithmoot-message-intro-v1')) traffic.push(text) }
      page.on('websocket', ws => ws.on('framesent', frame => scan(String(frame.payload))))
      page.on('request', request => scan(request.url() + (request.postData() ?? '')))
    })
    const from = await introducer.newPage(), to = await receiver.newPage()
    for (const page of [from, to]) {
      await page.setViewportSize({ width: 1100, height: 840 })
      await configureAccountTestRelay(page, baseURL!)
      await signInAccount(page, baseURL!)
      await openPeople(page)
    }
    const dialog = async (page: Page) => {
      await page.locator('#peopleAdd').click()
      await page.getByRole('menuitem', { name: 'Private message introductions…' }).click()
      return page.getByRole('dialog', { name: 'Private message introductions' })
    }
    await from.evaluate(key => {
      const now = Math.floor(Date.now() / 1000)
      localStorage.setItem('kithmoot.contact.v1.' + key, JSON.stringify({ p: key, name: 'Maya', rz: key,
        eph: 'fixture', relays: [], boxes: [], issued: now, expires: now + 86400, readAt: now }))
    }, sender)
    const create = await dialog(from)
    await expect(create.getByLabel('Paste an introduction from a contact')).toBeHidden()
    await create.getByRole('combobox', { name: 'Who should receive the introduction?', exact: true }).selectOption('manual')
    await create.getByLabel('Recipient’s account key').fill(npubEncode(self))
    await create.getByRole('combobox', { name: 'Person you’re introducing', exact: true }).selectOption(sender)
    await expect(create.getByRole('combobox', { name: 'Person you’re introducing', exact: true })).toHaveValue(sender)
    await expect(create.getByLabel('Account key of the person you’re introducing')).toBeHidden()
    await create.getByRole('button', { name: 'Create introduction' }).click()
    await expect(create.getByLabel('Sealed introduction', { exact: true })).toBeVisible()
    const sealed = await create.getByLabel('Sealed introduction', { exact: true }).inputValue()
    const accept = await dialog(to)
    await accept.getByRole('button', { name: 'Use an introduction' }).click()
    await expect(accept.getByLabel('Account key of the person you’re introducing')).toBeHidden()
    const incoming = accept.getByLabel('Paste an introduction from a contact')
    await incoming.fill(sealed)
    await accept.getByRole('button', { name: 'Check introduction', exact: true }).click()
    await expect(accept.getByRole('status')).toContainText('Save the sponsor as a contact')
    await to.evaluate(key => {
      const now = Math.floor(Date.now() / 1000)
      localStorage.setItem('kithmoot.contact.v1.' + key, JSON.stringify({ p: key, name: 'Morgs', rz: key,
        eph: 'fixture', relays: [], boxes: [], issued: now, expires: now + 86400, readAt: now }))
    }, sponsor)
    await accept.getByRole('button', { name: 'Check introduction', exact: true }).click()
    await expect(accept.getByRole('status')).toContainText('saved for this session')
    await accept.getByRole('button', { name: 'Done', exact: true }).click()
    for (const key of [senderKey, unrelatedKey]) {
      await publisher.publish(wrapEvent({ kind: 14, created_at: Math.floor(Date.now() / 1000),
        tags: [['p', self]], content: 'May I introduce myself?' }, key, self))
    }
    const row = to.locator(`#peopleRows li[data-person="${sender}"]`)
    await expect(row).toContainText('Message request · Introduced by Morgs')
    await expect(to.locator(`#peopleRows li[data-person="${unrelated}"]`)).toContainText('Message request')
    await expect(to.locator(`#peopleRows li[data-person="${unrelated}"]`)).not.toContainText('Introduced by')
    await to.setViewportSize({ width: 320, height: 740 })
    await row.getByRole('button').click()
    const attribution = to.getByText('Introduced by Morgs', { exact: true })
    await expect(attribution).toBeInViewport({ timeout: 4000 })
    expect(await attribution.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    await to.setViewportSize({ width: 1100, height: 840 })
    const clearing = await dialog(to)
    await clearing.getByRole('button', { name: 'Use an introduction' }).click()
    await clearing.getByRole('button', { name: 'Clear saved introductions' }).click()
    await clearing.getByRole('button', { name: 'Done', exact: true }).click()
    await expect(row).not.toContainText('Introduced by')
    expect(traffic).toEqual([])
  } finally {
    publisher.close()
    await Promise.all([receiver.close(), introducer.close()])
  }
})

test('People looks up a Nostr address when a message arrives during the click', async ({ browser, baseURL }) => {
  const account = generateSecretKey(), self = getPublicKey(account)
  const peerKey = generateSecretKey(), peer = getPublicKey(peerKey)
  const sender = generateSecretKey()
  const publisher = new NostrRelayPool([TEST_RELAY_WS])
  const context = await accountWithProfiles(browser, baseURL!, account)
  const address = '_@ellis.test', name = 'Ellis Studio'
  try {
    await seed(publisher, baseURL!, { account, peers: [] }, [], new Map())
    await publisher.publish(finalizeEvent({ kind: 0, created_at: Math.floor(Date.now() / 1000), tags: [],
      content: JSON.stringify({ display_name: name, nip05: address }) }, peerKey))
    let lookups = 0
    await context.route('https://ellis.test/.well-known/nostr.json?name=_', route => {
      lookups += 1
      return route.fulfill({ json: { names: { _: peer } } })
    })
    const page = await context.newPage()
    await configureAccountTestRelay(page, baseURL!)
    await signInAccount(page, baseURL!)
    await openPeople(page)
    const inboxLine = page.locator('#peopleInboxLine')
    await expect(inboxLine).toBeHidden()
    // Only change what the status line reads. Keep the fixture websocket open.
    await page.evaluate(() => Object.defineProperty(navigator, 'onLine', { configurable: true, value: false }))
    await page.getByRole('searchbox', { name: 'Find a person' }).fill(address)
    await expect(inboxLine).toHaveText('Offline. New messages arrive when you reconnect.')
    const lookup = page.getByRole('button', { name: /Look up _@ellis\.test/ })
    await lookup.click({ trial: true })
    const box = (await lookup.boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.evaluate(() => Reflect.deleteProperty(navigator, 'onLine'))
    await publisher.publish(wrapEvent({ kind: 14, created_at: Math.floor(Date.now() / 1000),
      tags: [['p', self]], content: 'Arrived during address lookup' }, sender, self))
    await expect(page.locator('#railPeopleCount')).toHaveText('1')
    await expect(inboxLine).toBeHidden()
    expect(lookups).toBe(0)
    await page.mouse.up()
    await expect.poll(() => lookups, { timeout: 4000 }).toBe(1)
    const result = page.locator(`#peopleRows li[data-person="${peer}"]`)
    await expect(result.getByRole('button')).toHaveAccessibleName(`${name}, ${address}`)
  } finally { publisher.close(); await context.close() }
})

test('an invitation from somebody you follow carries their name, before People has ever been opened', async ({ browser, baseURL }) => {
  const aKey = generateSecretKey(), bKey = generateSecretKey()
  const a = getPublicKey(aKey), b = getPublicKey(bKey)
  const publisher = new NostrRelayPool([TEST_RELAY_WS])
  const ac = await accountWithProfiles(browser, baseURL!, aKey), bc = await accountWithProfiles(browser, baseURL!, bKey)
  try {
    await seed(publisher, baseURL!, { account: aKey, peers: [bKey] }, [b], new Map([[b, 'Bob on Nostr']]))
    // Bob follows Alice, whose profile names her.
    const now = Math.floor(Date.now() / 1000)
    await publisher.publish(finalizeEvent({ kind: 3, created_at: now, tags: [['p', a]], content: '' }, bKey))
    await publisher.publish(finalizeEvent({ kind: 0, created_at: now, tags: [], content: JSON.stringify({ name: 'Alice on Nostr' }) }, aKey))
    const alice = await ac.newPage(); await alice.setViewportSize({ width: 1280, height: 900 })
    await configureAccountTestRelay(alice, baseURL!); await signInAccount(alice, baseURL!)
    await openPeople(alice)
    await alice.locator('#peopleRows').getByRole('button', { name: /^Bob on Nostr/ }).click()
    await startPrivateChat(alice)
    await expect(alice.locator('#roomArea')).toBeVisible()

    const bob = await bc.newPage(); await bob.setViewportSize({ width: 1280, height: 900 }); await configureAccountTestRelay(bob, baseURL!); await signInAccount(bob, baseURL!); await reviewPrivateChatInvitation(bob)
    const waiting = bob.locator('#chatInvitations li[data-invitation]')
    await expect(waiting).toContainText('Alice on Nostr invited you to a private chat')
    await expect(waiting.getByRole('button', { name: 'Accept private chat with Alice on Nostr' })).toBeVisible()
  } finally { publisher.close(); await ac.close(); await bc.close() }
})

test('Decline clears an invitation on this device and opens nothing', async ({ browser, baseURL }) => {
  const aKey = generateSecretKey(), bKey = generateSecretKey()
  const b = getPublicKey(bKey)
  const publisher = new NostrRelayPool([TEST_RELAY_WS])
  const ac = await accountWithProfiles(browser, baseURL!, aKey), bc = await accountWithProfiles(browser, baseURL!, bKey)
  try {
    await seed(publisher, baseURL!, { account: aKey, peers: [bKey] }, [b], new Map([[b, 'Bob on Nostr']]))
    const alice = await ac.newPage(); await alice.setViewportSize({ width: 1280, height: 900 })
    await configureAccountTestRelay(alice, baseURL!); await signInAccount(alice, baseURL!)
    await openPeople(alice)
    await alice.locator('#peopleRows').getByRole('button', { name: /^Bob on Nostr/ }).click()
    await startPrivateChat(alice)
    await expect(alice.locator('#roomArea')).toBeVisible()

    const bob = await bc.newPage(); await bob.setViewportSize({ width: 1280, height: 900 }); await configureAccountTestRelay(bob, baseURL!); await signInAccount(bob, baseURL!); await reviewPrivateChatInvitation(bob)
    const waiting = bob.locator('#chatInvitations li[data-invitation]')
    await expect(waiting).toHaveCount(1)
    await waiting.locator('button[data-action="decline"]').click()
    await expect(bob.locator('#chatInvitations')).toBeHidden()
    await expect(bob.locator('#railChatsCount')).toBeHidden()
    await expect(bob.locator('#roomArea')).toBeHidden()
    await bob.reload()
    await expect(bob.getByRole('navigation', { name: 'Chats' })).toBeVisible()
    // Explicitly reopening the retained copy cannot resurrect a declined
    // invitation. An empty list before Load alone would not prove it.
    await openPrivateChatCopy(bob)
    await expect(bob.locator('#nostrInboxList')).toContainText('This invitation was already dismissed. It has not been restored.')
    await expect(bob.locator('.ordinaryInvitationReview:visible')).toHaveCount(0)
    await expect(bob.locator('#chatInvitations li[data-invitation]')).toHaveCount(0)
    await expect(bob.locator('#roomArea')).toBeHidden()
  } finally { publisher.close(); await ac.close(); await bc.close() }
})

test('Decline and block clears an invitation, lists the sender under Privacy, and Unblock does not bring it back', async ({ browser, baseURL }) => {
  const aKey = generateSecretKey(), bKey = generateSecretKey()
  const a = getPublicKey(aKey), b = getPublicKey(bKey)
  const publisher = new NostrRelayPool([TEST_RELAY_WS])
  const ac = await accountWithProfiles(browser, baseURL!, aKey), bc = await accountWithProfiles(browser, baseURL!, bKey)
  try {
    await seed(publisher, baseURL!, { account: aKey, peers: [bKey] }, [b], new Map([[b, 'Bob on Nostr']]))
    const alice = await ac.newPage(); await alice.setViewportSize({ width: 1280, height: 900 })
    await configureAccountTestRelay(alice, baseURL!); await signInAccount(alice, baseURL!)
    await openPeople(alice)
    await alice.locator('#peopleRows').getByRole('button', { name: /^Bob on Nostr/ }).click()
    await startPrivateChat(alice)
    await expect(alice.locator('#roomArea')).toBeVisible()

    // Alice is a stranger to Bob: named by her key, and blocked from the row's ⋯.
    const bob = await bc.newPage(); await bob.setViewportSize({ width: 1280, height: 900 }); await configureAccountTestRelay(bob, baseURL!); await signInAccount(bob, baseURL!); await reviewPrivateChatInvitation(bob)
    const waiting = bob.locator('#chatInvitations li[data-invitation]')
    await expect(waiting).toHaveCount(1)
    await bob.setViewportSize({ width: 390, height: 844 })
    await waiting.getByRole('button', { name: `More for the invitation from Somebody` }).click()
    await expect(bob.getByRole('menuitem', { name: `Decline and block Somebody` })).toBeVisible()
    await bob.screenshot({ path: test.info().outputPath('decline-block-menu-phone.png') })
    await bob.getByRole('menuitem', { name: `Decline and block Somebody` }).click()
    await expect(bob.locator('#chatInvitations')).toBeHidden()
    await expect(bob.locator('#roomArea')).toBeHidden()

    // Listed on this device only, by the key the invitation showed, never looked up.
    await openSettings(bob, 'Privacy')
    await bob.locator('#privacyDeviceDetails > summary').click()
    const blocked = bob.locator('#blockedList li')
    await expect(blocked).toHaveCount(1)
    await expect(blocked).toContainText(shortNpub(a))
    await bob.screenshot({ path: test.info().outputPath('blocked-list-phone.png') })
    await blocked.getByRole('button', { name: `Unblock ${shortNpub(a)}` }).click()
    await expect(blocked).toHaveCount(0)
    await expect(bob.locator('#blockedNone')).toBeVisible()

    // The declined invitation stays declined.
    await bob.reload()
    await expect(bob.getByRole('navigation', { name: 'Chats' })).toBeVisible()
    await openPrivateChatCopy(bob)
    await expect(bob.locator('#nostrInboxList')).toContainText('This invitation was already dismissed. It has not been restored.')
    await expect(bob.locator('.ordinaryInvitationReview:visible')).toHaveCount(0)
    await expect(bob.locator('#chatInvitations li[data-invitation]')).toHaveCount(0)
  } finally { publisher.close(); await ac.close(); await bc.close() }
})

test('a person blocked from People leaves it, their invitations are dropped, and Unblock in Privacy brings them back', async ({ browser, baseURL }) => {
  const aKey = generateSecretKey(), bKey = generateSecretKey()
  const a = getPublicKey(aKey), b = getPublicKey(bKey)
  const publisher = new NostrRelayPool([TEST_RELAY_WS])
  const ac = await accountWithProfiles(browser, baseURL!, aKey), bc = await accountWithProfiles(browser, baseURL!, bKey)
  try {
    // Each follows the other, so each is in the other's People.
    await seed(publisher, baseURL!, { account: bKey, peers: [aKey] }, [a], new Map([[a, 'Alice on Nostr']]))
    const now = Math.floor(Date.now() / 1000)
    await publisher.publish(finalizeEvent({ kind: 3, created_at: now, tags: [['p', b]], content: '' }, aKey))
    await publisher.publish(finalizeEvent({ kind: 0, created_at: now, tags: [], content: JSON.stringify({ name: 'Bob on Nostr' }) }, bKey))

    const bob = await bc.newPage(); await bob.setViewportSize({ width: 1280, height: 900 }); await configureAccountTestRelay(bob, baseURL!); await signInAccount(bob, baseURL!)
    await openPeople(bob)
    await bob.locator('#peopleRows').getByRole('button', { name: /^Alice on Nostr/ }).click()
    await openContactInfo(bob)
    await bob.locator('#peopleBlock').scrollIntoViewIfNeeded()
    await bob.screenshot({ path: test.info().outputPath('contact-block.png') })
    await bob.locator('#peopleBlock').click()
    // Gone from People, as a Signet block is, with a line saying where to.
    await expect(bob.locator('#peopleRows').getByRole('button', { name: /^Alice on Nostr/ })).toHaveCount(0)
    await expect(bob.locator('#peopleList')).toContainText('Alice on Nostr is blocked on this device.')

    const alice = await ac.newPage(); await alice.setViewportSize({ width: 1280, height: 900 })
    await configureAccountTestRelay(alice, baseURL!); await signInAccount(alice, baseURL!)
    await openPeople(alice)
    await alice.locator('#peopleRows').getByRole('button', { name: /^Bob on Nostr/ }).click()
    await startPrivateChat(alice)
    await expect(alice.locator('#roomArea')).toBeVisible()

    // Load the actual delivered copy and explicitly request Open. An empty
    // invitation list before reading would not prove the blocked send refused.
    await openPrivateChatCopy(bob)
    await expect(bob.locator('#nostrInboxList')).toContainText('This copy could not be opened or kept.')
    await expect(bob.locator('.ordinaryInvitationReview:visible')).toHaveCount(0)
    await expect(bob.locator('#chatInvitations li[data-invitation]')).toHaveCount(0)
    await bob.locator('#nostrInboxClose').click()
    await openSettings(bob, 'Privacy')
    await bob.locator('#privacyDeviceDetails > summary').click()
    await bob.locator('#blockedList').getByRole('button', { name: 'Unblock Alice on Nostr' }).click()
    await expect(bob.locator('#blockedNone')).toBeVisible()
    // Back in People, with Block offered again.
    await openPeople(bob)
    await bob.locator('#peopleRows').getByRole('button', { name: /^Alice on Nostr/ }).click()
    await openContactInfo(bob)
    await expect(bob.locator('#peopleBlock')).toContainText('Block Alice on Nostr')
  } finally { publisher.close(); await ac.close(); await bc.close() }
})

test('Invite from People opens the private chat and sends the room there, sealed', async ({ browser, baseURL }) => {
  test.setTimeout(180_000)
  const aKey = generateSecretKey(), bKey = generateSecretKey()
  const a = getPublicKey(aKey), b = getPublicKey(bKey)
  const publisher = new NostrRelayPool([TEST_RELAY_WS])
  const ac = await accountWithProfiles(browser, baseURL!, aKey), bc = await accountWithProfiles(browser, baseURL!, bKey)
  try {
    await seed(publisher, baseURL!, { account: aKey, peers: [bKey] }, [b], new Map([[b, 'Bob on Nostr']]))
    const alice = await ac.newPage(); await alice.setViewportSize({ width: 1280, height: 900 })
    await configureAccountTestRelay(alice, baseURL!); await signInAccount(alice, baseURL!)
    await openNewRoomForm(alice)
    await alice.locator('#roomName').fill('Saturday walk')
    if (await alice.locator('#newRoomYourName').isVisible()) await alice.locator('#newRoomYourName').fill('Alice')
    await alice.locator('#create').click()
    await expect(alice.locator('#roomArea')).toBeVisible({ timeout: 60_000 })

    await openPeople(alice)
    await alice.locator('#peopleRows').getByRole('button', { name: /^Bob on Nostr/ }).click()
    await alice.locator('#peopleInvite').click()
    await alice.getByRole('menuitem', { name: /^A room/ }).click()
    await expect(alice.locator('#inviteToRoom')).toBeVisible()
    expect(parseRoomLink(alice.url()).policy?.members).toContain(b)
    await alice.locator('#inviteToRoomList').getByRole('radio', { name: /^Saturday walk/ }).check()
    await alice.locator('#inviteToRoomSend').click()
    await expect(alice.locator('#inviteToRoom')).toBeHidden()
    await expect(alice.locator('#chatLog')).toContainText('You invited Bob on Nostr to Saturday walk.')

    // Bob's page in People says what became of it, worked out on Alice's
    // device: sent and not joined yet, and no room shared so far.
    await openPeople(alice)
    await alice.locator('#peopleRows').getByRole('button', { name: /^Bob on Nostr/ }).click()
    await alice.locator('.peopleHeaderName').click()
    const sent = alice.locator('#peopleSentInvitations')
    await expect(sent.getByRole('button', { name: 'Saturday walk, You invited Bob on Nostr · Sent, not joined yet, Today' })).toBeVisible()
    await expect(alice.locator('#peopleSharedRooms')).toHaveCount(0)
    // The row opens the room, where Alice waits for Bob: the page is then
    // worked out from the room's own session rather than the list's watch.
    await sent.getByRole('button', { name: /^Saturday walk/ }).click()
    await expect(alice.locator('#roomTitle')).toHaveText('Saturday walk')
    await expect(alice.locator('#roomArea')).toBeVisible({ timeout: 30_000 })

    // Bob accepts the private chat, which puts the room in his list, and joins it.
    const bob = await bc.newPage(); await bob.setViewportSize({ width: 1280, height: 900 }); await configureAccountTestRelay(bob, baseURL!); await signInAccount(bob, baseURL!); await reviewPrivateChatInvitation(bob)
    await bob.locator('#chatInvitations li[data-invitation]').getByRole('button', { name: `Accept private chat with Somebody` }).click()
    await expect(bob.locator('#chatLog')).toContainText('invited you to Saturday walk. It is in your rooms.', { timeout: 30_000 })
    await bob.locator('#roomList').getByRole('button', { name: 'Open Saturday walk', exact: true }).click()
    // A room already in the list opens straight in, with no door.
    await expect(bob.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    await bob.locator('#chatInput').fill('Here for the walk')
    await bob.locator('#chatInput').press('Enter')
    await expect(bob.locator('#chatLog')).toContainText('Here for the walk')

    await expect(alice.locator('#chatLog')).toContainText('Here for the walk', { timeout: 30_000 })

    // Bob's page now says he came, and lists the room the two of them share.
    await openPeople(alice)
    await alice.locator('#peopleRows').getByRole('button', { name: /^Bob on Nostr/ }).click()
    await alice.locator('.peopleHeaderName').click()
    await expect(sent.getByRole('button', { name: 'Saturday walk, You invited Bob on Nostr · Joined, Today' })).toBeVisible({ timeout: 30_000 })
    await expect(alice.locator('#peopleSharedRooms').getByRole('button', { name: 'Saturday walk' })).toBeVisible()
    await alice.screenshot({ path: test.info().outputPath('contact-rooms.png') })

    // From the private chat, Saturday walk is a room the list watches, and
    // its history holds Bob's message, so the page says the same.
    await alice.locator('#peoplePane .contactLink').first().click()
    await expect(alice.locator('#roomWho')).toHaveText('Private chat')
    // Opened, not still opening: a room asked for mid-switch is not switched to.
    await expect(alice.locator('#roomArea')).toHaveJSProperty('inert', false, { timeout: 30_000 })
    await openPeople(alice)
    await alice.locator('#peopleRows').getByRole('button', { name: /^Bob on Nostr/ }).click()
    await alice.locator('.peopleHeaderName').click()
    await expect(sent.getByRole('button', { name: 'Saturday walk, You invited Bob on Nostr · Joined, Today' })).toBeVisible({ timeout: 30_000 })
    await expect(alice.locator('#peopleSharedRooms').getByRole('button', { name: 'Saturday walk' })).toBeVisible()
    await alice.locator('#peopleSharedRooms').getByRole('button', { name: 'Saturday walk' }).click()
    await expect(alice.locator('#roomTitle')).toHaveText('Saturday walk')
  } finally { publisher.close(); await ac.close(); await bc.close() }
})

test('Check words together from People compares words in the private chat and marks the person checked', async ({ browser, baseURL }) => {
  test.setTimeout(180_000)
  const aKey = generateSecretKey(), bKey = generateSecretKey()
  const a = getPublicKey(aKey), b = getPublicKey(bKey)
  const publisher = new NostrRelayPool([TEST_RELAY_WS])
  const ac = await accountWithProfiles(browser, baseURL!, aKey), bc = await accountWithProfiles(browser, baseURL!, bKey)
  try {
    await seed(publisher, baseURL!, { account: aKey, peers: [bKey] }, [b], new Map([[b, 'Bob on Nostr']]))
    const alice = await ac.newPage(); await alice.setViewportSize({ width: 1280, height: 900 })
    await configureAccountTestRelay(alice, baseURL!); await signInAccount(alice, baseURL!)
    await openPeople(alice)
    await alice.locator('#peopleRows').getByRole('button', { name: /^Bob on Nostr/ }).click()
    await openContactInfo(alice)
    const check = alice.locator('#peopleCheckWords')
    await expect(check).toHaveAccessibleName('Check words together, Not checked yet')

    // The words come from the private chat, so the check opens there.
    await check.click()
    await expect(alice.locator('#roomWho')).toHaveText('Private chat')
    await expect(alice.locator('#verifyDialog')).toBeVisible({ timeout: 30_000 })
    await expect(alice.locator('#verifyTitle')).toHaveText('Is this really Bob on Nostr?')
    await alice.locator('#verifyStart').click()

    // Bob accepts the private chat, then the check from Alice's row in it.
    const bob = await bc.newPage(); await bob.setViewportSize({ width: 1280, height: 900 }); await configureAccountTestRelay(bob, baseURL!); await signInAccount(bob, baseURL!); await reviewPrivateChatInvitation(bob)
    await bob.locator('#chatInvitations li[data-invitation]').getByRole('button', { name: `Accept private chat with Somebody` }).click()
    await expect(bob.locator('#roomWho')).toHaveText('Private chat', { timeout: 30_000 })
    await openRoomDetails(bob)
    // Only somebody else's row has a check button.
    const aliceRow = bob.locator('#sheetRoster .rosterRow', { has: bob.locator('.verifyChip') })
    await expect(aliceRow).toHaveCount(1, { timeout: 30_000 })
    if (!(await aliceRow.evaluate(el => (el as HTMLDetailsElement).open))) await aliceRow.locator('summary').click()
    await expect(aliceRow.locator('.verifyChip')).toHaveText('check requested', { timeout: 30_000 })
    await aliceRow.locator('.verifyChip').click()
    await bob.locator('#verifyAccept').click()

    await expect(alice.locator('#verifyConfirm')).toBeEnabled({ timeout: 30_000 })
    await expect(bob.locator('#verifyConfirm')).toBeEnabled({ timeout: 30_000 })
    expect((await alice.locator('#verifyMine').textContent())!.trim()).toBe((await bob.locator('#verifyTheirs').textContent())!.trim())
    await alice.locator('#verifyConfirm').click()
    await expect(alice.locator('#verifyDialog')).toBeHidden()

    // People says so: the date on his page, and the mark beside his name.
    await openPeople(alice)
    await alice.locator('#peopleRows').getByRole('button', { name: /^Bob on Nostr/ }).click()
    await openContactInfo(alice)
    await expect(check).toHaveAccessibleName(/^Check words together, Checked on /)
    await expect(alice.locator(`#peopleRows li[data-person="${b}"] .checkedMark`)).toBeVisible()
    await alice.screenshot({ path: test.info().outputPath('contact-checked.png') })
  } finally { publisher.close(); await ac.close(); await bc.close() }
})

test('Voice from People opens the private chat and starts a call in it', async ({ browser, baseURL }) => {
  const aKey = generateSecretKey(), bKey = generateSecretKey()
  const b = getPublicKey(bKey)
  const publisher = new NostrRelayPool([TEST_RELAY_WS])
  const ac = await accountWithProfiles(browser, baseURL!, aKey)
  try {
    await ac.grantPermissions(['camera', 'microphone'], { origin: new URL(baseURL!).origin })
    await seed(publisher, baseURL!, { account: aKey, peers: [bKey] }, [b], new Map([[b, 'Bob on Nostr']]))
    const alice = await ac.newPage(); await alice.setViewportSize({ width: 1280, height: 900 })
    await configureAccountTestRelay(alice, baseURL!); await signInAccount(alice, baseURL!)
    await openPeople(alice)
    await alice.locator('#peopleRows').getByRole('button', { name: /^Bob on Nostr/ }).click()
    await alice.getByRole('button', { name: 'Voice call', exact: true }).click()
    await expect(alice.locator('#roomArea')).toBeVisible()
    await expect(alice.locator('#leaveCall')).toBeVisible({ timeout: 30_000 })
  } finally { publisher.close(); await ac.close() }
})

test('a saved public profile opt-out is offered back inside People, and only there', async ({ browser, baseURL }) => {
  const aKey = generateSecretKey()
  const ac = await accountDevice(browser, baseURL!, aKey)
  try {
    await ac.addInitScript(() => localStorage.setItem('kithmoot.profiles.enabled', 'false'))
    const alice = await ac.newPage(); await alice.setViewportSize({ width: 1280, height: 900 })
    await configureAccountTestRelay(alice, baseURL!); await signInAccount(alice, baseURL!)
    await openPeople(alice)
    // The switch lives in Settings; People only offers the way back (P4).
    await expect(alice.getByRole('switch', { name: 'Public profiles', exact: true })).toHaveCount(0)
    const following = alice.locator('#peopleRows li[data-section="Following"]')
    await expect(following.locator('.note')).toHaveText('Turn on public profiles to see who you follow.')
    await alice.getByRole('searchbox', { name: 'Find a person' }).fill('Ellis')
    await expect(alice.locator('#peopleSearchNostr')).toBeHidden()
    await alice.getByRole('searchbox', { name: 'Find a person' }).fill('')
    await following.getByRole('button', { name: 'Turn on public profiles', exact: true }).click()
    expect(await alice.evaluate(() => localStorage.getItem('kithmoot.profiles.enabled'))).toBe('true')
    await expect(following.getByRole('button', { name: 'Turn on public profiles', exact: true })).toBeHidden()
    await alice.getByRole('searchbox', { name: 'Find a person' }).fill('Ellis')
    await expect(alice.locator('#peopleSearchNostr')).toBeVisible()
  } finally { await ac.close() }
})

test('a long People list scrolls below the search and inbox line, never over their words', async ({ browser, baseURL }) => {
  const aKey = generateSecretKey(), longKey = generateSecretKey(), long = getPublicKey(longKey)
  const follows = [long, ...Array.from({ length: 59 }, () => getPublicKey(generateSecretKey()))]
  const publisher = new NostrRelayPool([TEST_RELAY_WS])
  const ac = await accountWithProfiles(browser, baseURL!, aKey)
  try {
    await seed(publisher, baseURL!, { account: aKey, peers: [longKey] }, follows, new Map([[long, 'Bartholomew Featherstonehaugh-Wrigglesworth of the Long Name Society']]))
    const alice = await ac.newPage()
    await configureAccountTestRelay(alice, baseURL!); await signInAccount(alice, baseURL!)
    // Each part above the rows ends its words before the next part starts:
    // only the rows give way to a long list. Words hidden for screen readers
    // and floating tips are not drawn in the flow, so they do not count.
    const overlaps = () => alice.locator('#peopleList').evaluate(list => {
      const parts = [...list.children].filter((part): part is HTMLElement => part instanceof HTMLElement && part.id !== 'peopleAddMenu' && part.getClientRects().length > 0)
      const floats = (node: Node, part: HTMLElement) => {
        for (let el = node.parentElement; el && el !== part; el = el.parentElement) {
          const style = getComputedStyle(el)
          if (style.position === 'absolute' || style.position === 'fixed' || el.getBoundingClientRect().width <= 1) return true
        }
        return false
      }
      const problems: string[] = []
      parts.forEach((part, index) => {
        const next = parts[index + 1]
        if (!next || part.id === 'peopleRows') return
        let bottom = -Infinity
        const walker = document.createTreeWalker(part, NodeFilter.SHOW_TEXT)
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (!node.textContent?.trim() || floats(node, part)) continue
          const range = document.createRange(); range.selectNodeContents(node)
          for (const line of range.getClientRects()) if (line.width > 1 && line.height > 1) bottom = Math.max(bottom, line.bottom)
        }
        const top = next.getBoundingClientRect().top
        if (bottom > top + 1) problems.push(`${part.id || part.className} runs ${Math.round(bottom - top)}px into ${next.id || next.className}`)
      })
      return problems
    })
    // Rows wholly on screen: inside the window and inside whichever of the
    // column or the rows is the one that scrolls.
    const rowsOnScreen = () => alice.locator('#peopleList').evaluate(list => {
      const rows = list.querySelector('#peopleRows')!, clips = [list.getBoundingClientRect(), rows.getBoundingClientRect()]
      const top = Math.max(0, ...clips.map(box => box.top)), bottom = Math.min(innerHeight, ...clips.map(box => box.bottom))
      return [...rows.querySelectorAll('li[data-person]')].filter(row => { const box = row.getBoundingClientRect(); return box.top >= top - 1 && box.bottom <= bottom + 1 }).length
    })
    // The name is too long for the 300 px column and for a phone held
    // upright; on a phone on its side it fits.
    for (const [size, viewport, nameOverflows] of [['standard', { width: 1280, height: 600 }, true], ['huge', { width: 390, height: 700 }, true], ['huge', { width: 844, height: 390 }, false]] as const) {
      await alice.evaluate(value => localStorage.setItem('kithmoot.textSize', value), size)
      await alice.setViewportSize(viewport)
      await alice.reload()
      await openPeople(alice)
      await expect(alice.locator('#peopleRows li[data-person]')).toHaveCount(follows.length)
      await expect.poll(overlaps).toEqual([])
      // A long name ends in an ellipsis inside its row, not a hard cut.
      const name = alice.locator(`#peopleRows li[data-person="${long}"] .personNameText`)
      await expect(name).toHaveText(/^Bartholomew/)
      await expect(name).toHaveCSS('text-overflow', 'ellipsis')
      expect(await name.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(nameOverflows)
      // Even a phone on its side at Huge shows several people at once.
      await alice.locator('#peopleRows li[data-person]').nth(3).scrollIntoViewIfNeeded()
      expect(await rowsOnScreen()).toBeGreaterThanOrEqual(3)
      await alice.screenshot({ path: test.info().outputPath(`people-long-${size}-${viewport.width}.png`) })
    }
  } finally { publisher.close(); await ac.close() }
})

test('public profiles start on, the Settings switch rules People, and People offers the way back', async ({ browser, baseURL }) => {
  const aKey = generateSecretKey(), bKey = generateSecretKey(), b = getPublicKey(bKey)
  const publisher = new NostrRelayPool([TEST_RELAY_WS])
  const ac = await accountDevice(browser, baseURL!, aKey)
  try {
    await seed(publisher, baseURL!, { account: aKey, peers: [bKey] }, [b], new Map([[b, 'Default profile']]))
    const alice = await ac.newPage()
    await configureAccountTestRelay(alice, baseURL!); await signInAccount(alice, baseURL!)
    await openPeople(alice)
    const row = alice.locator(`#peopleRows li[data-person="${b}"]`)
    const turnOn = alice.getByRole('button', { name: 'Turn on public profiles', exact: true })
    await expect(row).toContainText('Default profile')
    await expect(turnOn).toBeHidden()
    await openProfileSettings(alice)
    await alice.locator('#lookupProfiles').uncheck()
    await closeProfileSettings(alice)
    await openPeople(alice)
    await expect(row).toHaveCount(0)
    await alice.reload(); await openPeople(alice)
    await expect(turnOn).toBeVisible()
    await turnOn.click()
    await expect(row).toContainText('Default profile')
    await alice.screenshot({ path: test.info().outputPath('people-public-profiles-phone.png'), fullPage: true })
    await openProfileSettings(alice)
    await alice.locator('#profileAccountNetwork').click()
    await alice.locator('#choosePrivateInvitations').click()
    await alice.locator('#accountNetworkClose').click()
    await closeProfileSettings(alice)
    await openPeople(alice)
    await expect(alice.locator('#peopleRows li[data-section="Following"] .note')).toHaveText('Public profiles are paused while Nostr networking is off.')
    await expect(turnOn).toBeHidden()
  } finally { publisher.close(); await ac.close() }
})

test('a four-account room checks the roster before starting and seals the invitation to a listed account', async ({ browser, baseURL, request }) => {
  const keys = Array.from({ length: 5 }, () => generateSecretKey())
  const [owner, invited, second, third, outsider] = keys.map(k => getPublicKey(k))
  const roster = [owner, invited, second, third].sort()
  const peers = [invited, second, third].map(k => npubEncode(k))
  const publisher = new NostrRelayPool([TEST_RELAY_WS])
  const a = await accountWithProfiles(browser, baseURL!, keys[0])
  const b = await accountWithProfiles(browser, baseURL!, keys[1])
  try {
    await seed(publisher, baseURL!, { account: keys[0], peers: [keys[1], keys[4]] },
      [invited, outsider], new Map([[invited, 'Listed'], [outsider, 'Unlisted']]))
    const host = await a.newPage()
    await host.setViewportSize({ width: 1280, height: 900 })
    await configureAccountTestRelay(host, baseURL!)
    await signInAccount(host, baseURL!)
    await openNewRoomForm(host)
    await host.locator('#roomName').fill('Committee')
    if (await host.locator('#newRoomYourName').isVisible()) await host.locator('#newRoomYourName').fill('Creator')
    await host.locator('#namedGroup').check()
    await expect(host.locator('#namedOwner')).toHaveValue(npubEncode(owner))
    await expect(host.locator('#roomAsk')).toBeDisabled()
    await expect(host.locator('#roomEnds')).toHaveValue('0')
    await expect(host.locator('#roomCallOpen')).toBeChecked()
    await host.locator('#namedPeers').fill([peers[0], peers[0], peers[2]].join('\n'))
    await host.locator('#create').click()
    await expect(host.locator('#createError')).toContainText('different')
    await host.locator('#namedPeers').fill(peers.join('\n'))
    await host.locator('#create').click()
    await expect(host.locator('#roomArea')).toBeVisible()
    await expect(host.locator('#namedPeers')).toHaveValue('')
    const link = parseRoomLink(host.url())
    expect(link.policy?.members).toEqual(roster)
    expect(link.invitation?.persistent).toBe(true)
    await openRoomDetails(host)
    await expect(host.locator('#infoInvite')).toBeHidden()
    await expect(host.locator('#infoWho')).toContainText('Only members can join')
    await host.locator('#namedRoster summary').click()
    await expect(host.locator('#namedRosterList li')).toHaveText(roster.map(k => npubEncode(k)))
    await expect(host.locator('#inviteAgents')).toBeHidden()
    await expect(host.locator('#shareUrl')).toHaveValue('')
    await host.locator('#roomSheetClose').click()
    await host.getByRole('button', { name: 'More for Committee', exact: true }).click()
    await expect(host.getByRole('menuitem', { name: 'Mark as read' })).toBeVisible()
    await expect(host.getByRole('menuitem', { name: /Copy invite link|Add to a project/ })).toHaveCount(0)
    await host.keyboard.press('Escape')

    for (const name of ['Unlisted', 'Listed']) {
      await openPeople(host)
      await host.locator('#peopleRows').getByRole('button', { name: new RegExp('^' + name) }).click()
      await host.locator('#peopleInvite').click()
      await host.getByRole('menuitem', { name: /^A room/ }).click()
      await expect(host.locator('#inviteToRoom')).toBeVisible()
      const choice = host.locator('#inviteToRoomList').getByRole('radio', { name: /^Committee/ })
      if (name === 'Unlisted') {
        await expect(choice).toHaveCount(0)
        await host.locator('#inviteToRoomClose').click()
      } else {
        await choice.check()
        await host.locator('#inviteToRoomSend').click()
        await expect(host.locator('#inviteToRoom')).toBeHidden()
        await expect(host.locator('#chatLog')).toContainText('You invited Listed to Committee.')
      }
    }
    const member = await b.newPage()
    await member.setViewportSize({ width: 1280, height: 900 })
    await configureAccountTestRelay(member, baseURL!)
    await signInAccount(member, baseURL!)
    await reviewPrivateChatInvitation(member)
    await member.locator('#chatInvitations li[data-invitation]').getByRole('button', { name: /Accept private chat/ }).click()
    await expect(member.locator('#chatLog')).toContainText('invited you to Committee.')
    await member.locator('#roomList').getByRole('button', { name: 'Open Committee', exact: true }).click()
    await expect(member.locator('#roomTitle')).toHaveText('Committee')
    expect(parseRoomLink(member.url()).policy?.members).toEqual(roster)

    // Only this invitation is forgotten. A member with local access can
    // still return before the owner, without relying on relay retention.
    await member.locator('#chatInput').fill('Before closing')
    await member.locator('#chatInput').press('Enter')
    await expect(member.locator('#chatLog')).toContainText('Before closing')
    await Promise.all([host.close(), member.close()])
    const stored = `${TEST_RELAY_HTTP}/__stored?kind=1463&d=${deriveInvitationId(link.invitation!)}`
    expect((await (await request.get(stored)).json()).count).toBeGreaterThan(0)
    expect((await (await request.delete(stored)).json()).count).toBe(0)
    const again = await b.newPage()
    await again.goto(baseURL!)
    await switchToRoom(again, 'Committee')
    await expect(again.locator('#chatLog')).toContainText('Before closing')
    expect(parseRoomLink(again.url()).policy?.members).toEqual(roster)
  } finally { publisher.close(); await a.close(); await b.close() }
})
