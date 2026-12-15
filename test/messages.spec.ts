import { test, expect, type BrowserContext } from '@playwright/test'
import { generateRoomSecret } from '../src/room.js'
import { encodeRoomLink } from '../src/link.js'
import { RoomAgent } from '../src/agent.js'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { localIdentity } from '../src/identity.js'
import { openRoomDetails, TEST_RELAY_WS, showChats, openRoomMenu, openMember } from './browser.js'

/**
 * The message layer, as a person meets it: a reply in time order with a
 * quote of the message it answers, an edit that changes the words and says so, a
 * retraction that leaves a marked gap, a mention that lights up for the
 * one it names, and a private conversation started from a person's row.
 * See docs/messages.md.
 */

async function device(context: BrowserContext) {
  await context.route('**/turn', route => route.fulfill({ status: 503, body: '' }))
}

test('replies sit in time order with a quote, edits show the latest, retractions leave a marked gap, and a mention on the wire lights up', async ({ browser, baseURL }) => {
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 390, height: 844 } })
  await context.routeWebSocket(url => url.href !== relay.href, ws => ws.close())
  await device(context)
  const link = encodeRoomLink(baseURL!, { secret: generateRoomSecret(), name: 'Workshop', relays: [relay.href], iceUrls: [] })
  const rowan = await RoomAgent.join({ link, identity: localIdentity(generateSecretKey()), relays: [TEST_RELAY_WS], name: 'Rowan' })
  try {
    const page = await context.newPage(); await page.goto(link)
    await page.locator('#displayName').fill('Ada'); await page.locator('#join').click()

    // Rowan asks; Ada answers it.
    await rowan.chat.send('Shall we ship on Friday?')
    const root = page.locator('#chatLog .msg').filter({ hasText: 'Shall we ship on Friday?' })
    await expect(root).toBeVisible()
    await root.locator('.messageMore').click()
    await page.locator('#messageActionPanel').getByRole('button', { name: /^Reply to/ }).click()
    await expect(page.locator('#composerContext')).toContainText('Replying to Rowan')
    await page.locator('#chatInput').fill('Yes, if the vectors are green')
    await page.locator('#chatInput').press('Enter')
    // The reply is an ordinary message at the bottom, in time order, with a
    // quote of the message it answers inside its bubble.
    const answer = page.locator('#chatLog .msg:has(.replyQuote)')
    await expect(answer).toHaveCount(1)
    await expect(answer).toContainText('Yes, if the vectors are green')
    await expect(answer.locator('.replyQuote')).toContainText('Rowan')
    await expect(answer.locator('.replyQuote')).toContainText('Shall we ship on Friday?')
    await expect(page.locator('#chatLog .msg').last()).toContainText('Yes, if the vectors are green')
    await expect(page.locator('#chatLog .thread')).toHaveCount(0)
    // Saying your own name is not being addressed: no row of yours lights.
    await page.locator('#chatInput').fill('Ada here, by the way')
    await page.locator('#chatInput').press('Enter')
    const own = page.locator('#chatLog .msg').filter({ hasText: 'Ada here, by the way' })
    await expect(own).toBeVisible()
    await expect(own).not.toHaveClass(/mentionsMe/)
    await expect(own.locator('.mention.me')).toHaveCount(0)
    await expect(page.locator('#composerContext')).toBeHidden()
    // On the wire, the reply names its parent and its root by id and author.
    await expect.poll(() => rowan.chat.messages().find(m => m.text === 'Yes, if the vectors are green')?.thread?.messageId)
      .toBe(rowan.chat.messages().find(m => m.text === 'Shall we ship on Friday?')!.id)

    // Ada corrects herself. The bubble changes; the message keeps its place.
    await answer.locator('.messageMore').click()
    await page.locator('#messageActionPanel').getByRole('button', { name: 'Edit this message' }).click()
    await expect(page.locator('#composerContext')).toContainText('Editing your message')
    await expect(page.locator('#chatInput')).toHaveValue('Yes, if the vectors are green')
    await page.locator('#chatInput').fill('Yes, once the vectors are green')
    await page.locator('#chatInput').press('Enter')
    await expect(answer).toHaveCount(1)
    await expect(answer.locator('.bubble')).toContainText('Yes, once the vectors are green')
    await expect(answer.locator('.chip.edited')).toBeVisible()
    await expect.poll(() => rowan.chat.messages().filter(m => m.replaces !== undefined).length).toBe(1)

    // And thinks better of it. What is left says so.
    await answer.locator('.messageMore').click()
    await page.locator('#messageActionPanel').getByRole('button', { name: 'Retract this message' }).click()
    await page.locator('#actionConfirm').click()
    const retracted = page.locator('#chatLog .msg.retracted')
    await expect(retracted).toHaveCount(1)
    await expect(retracted.locator('.bubble')).toContainText('Message retracted')
    await expect(retracted.locator('.messageMore')).toHaveCount(0)
    await expect.poll(() => rowan.chat.messages().filter(m => m.retracts !== undefined).length).toBe(1)

    // Rowan names Ada on the wire. Her row lights; the picker offered the name.
    const ada = rowan.chat.messages().find(m => m.text === 'Yes, if the vectors are green')!.participant
    await rowan.chat.send('@Ada please look', { mentions: [ada] })
    const named = page.locator('#chatLog .msg').filter({ hasText: '@Ada please look' })
    await expect(named).toHaveClass(/mentionsMe/)
    await rowan.chat.send('everyone: standup moved', { mentions: ['everyone'] })
    await expect(page.locator('#chatLog .msg').filter({ hasText: 'standup moved' })).toHaveClass(/mentionsMe/)
    await rowan.chat.send('Tally, are you there', { mentions: ['b'.repeat(64)] })
    await expect(page.locator('#chatLog .msg').filter({ hasText: 'Tally, are you there' })).not.toHaveClass(/mentionsMe/)
    await page.locator('#chatInput').fill('@Row')
    await expect(page.locator('#mentions [role="option"]').first()).toContainText('Rowan')
    await page.locator('#chatInput').fill('@Rowan thanks')
    await page.locator('#chatInput').press('Enter')
    await expect.poll(() => rowan.chat.messages().find(m => m.text === '@Rowan thanks')?.mentions).toEqual([rowan.participant])
  } finally {
    await rowan.leave()
    await context.close()
  }
})

test('a late agent roster keeps the message action under the pointer on a narrow screen', async ({ browser, baseURL }) => {
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 390, height: 844 } })
  await context.routeWebSocket(url => url.href !== relay.href, ws => ws.close())
  await device(context)
  const link = encodeRoomLink(baseURL!, { secret: generateRoomSecret(), name: 'Workshop', relays: [relay.href], iceUrls: [] })
  const rowan = await RoomAgent.join({ link, relays: [TEST_RELAY_WS], name: 'Rowan', agent: false })
  let reviewer: RoomAgent | undefined
  try {
    const page = await context.newPage()
    // Hold the room in the initial roster replay window. The agent presence
    // just reveals the tabs, without the separate arrival announcement.
    await page.clock.setFixedTime(new Date())
    await page.goto(link)
    await page.locator('#displayName').fill('Ada')
    await page.locator('#join').click()
    await rowan.chat.send('Keep this message in reach')
    const more = page.locator('#chatLog .msg').filter({ hasText: 'Keep this message in reach' }).locator('.messageMore')
    const nav = page.getByRole('navigation', { name: 'Room conversations' })
    const viewport = page.locator('#chatViewport')
    const navRow = page.locator('#conversationNav')
    expect(await navRow.boundingBox()).toBeNull()
    await more.hover()
    const chatBounds = (await viewport.boundingBox())!
    await page.mouse.down()
    try {
      // Measure the button from the press. Before it, the log may still be
      // redrawn as the room settles, which replaces the row, and a box asked
      // for while that happens comes back null. From pointer-down the app
      // holds the row in place (MessageActions.deferRedraw).
      const bounds = (await more.boundingBox())!
      reviewer = await RoomAgent.join({ link, relays: [TEST_RELAY_WS], name: 'Reviewer' })
      await expect(page.locator('#roomWho')).toContainText('1 agent')
      await expect(page.locator('#presenceNotice')).toBeHidden()
      expect(await navRow.boundingBox()).toBeNull()
      const moved = (await more.boundingBox())!
      expect(Math.abs(moved.y - bounds.y)).toBeLessThan(1)
    } finally { await page.mouse.up() }
    await expect(nav.getByRole('button', { name: 'Agents', exact: true })).toBeVisible()
    expect((await viewport.boundingBox())!.height).toBeLessThan(chatBounds.height)
    const reply = page.getByRole('dialog', { name: 'Message actions' }).getByRole('button', { name: 'Reply to Rowan' })
    await reply.click()
    await expect(page.locator('#composerContext')).toContainText('Replying to Rowan')
  } finally {
    await reviewer?.leave()
    await rowan.leave()
    await context.close()
  }
})

test('Up in an empty composer edits your latest message, and only from a clean composer', async ({ browser, baseURL }) => {
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 1280, height: 800 } })
  await context.routeWebSocket(url => url.href !== relay.href, ws => ws.close())
  await device(context)
  const link = encodeRoomLink(baseURL!, { secret: generateRoomSecret(), name: 'Workshop', relays: [relay.href], iceUrls: [] })
  const rowan = await RoomAgent.join({ link, identity: localIdentity(generateSecretKey()), relays: [TEST_RELAY_WS], name: 'Rowan' })
  try {
    const page = await context.newPage(); await page.goto(link)
    await page.locator('#displayName').fill('Ada'); await page.locator('#join').click()
    const input = page.locator('#chatInput')
    const context_ = page.locator('#composerContext')
    const rows = page.locator('#chatLog [data-message-id]')

    // Nothing of Ada's to edit: Up keeps its older job and moves into the messages.
    await rowan.chat.send('Morning, all')
    await expect(rows).toHaveCount(1)
    await input.focus()
    await page.keyboard.press('ArrowUp')
    await expect(rows.last()).toBeFocused()
    await expect(context_).toBeHidden()
    await page.keyboard.press('Escape')
    await expect(input).toBeFocused()

    // Ada writes, then Rowan writes after her. Up loads Ada's, not Rowan's.
    await input.fill('Frist draft of the plan')
    await input.press('Enter')
    const mine = page.locator('#chatLog .msg.mine').filter({ hasText: 'Frist draft of the plan' })
    await expect(mine).toBeVisible()
    await rowan.chat.send('Looks good to me')
    await expect(rows).toHaveCount(3)
    await expect(input).toHaveValue('')
    await page.keyboard.press('ArrowUp')
    await expect(context_).toContainText('Editing your message')
    await expect(input).toBeFocused()
    await expect(input).toHaveValue('Frist draft of the plan')
    expect(await input.evaluate(el => [(el as HTMLTextAreaElement).selectionStart, (el as HTMLTextAreaElement).selectionEnd])).toEqual([23, 23])
    await expect(page.locator('#composerAnnounce')).toHaveText('Editing your latest message. Escape stops editing.')

    // Escape stops editing and empties the box, as Cancel does.
    await page.keyboard.press('Escape')
    await expect(context_).toBeHidden()
    await expect(input).toHaveValue('')
    await expect(input).toBeFocused()

    // Something typed stays: Up moves the caret as ever and loads nothing.
    await input.fill('half a thought')
    await page.keyboard.press('ArrowUp')
    await expect(context_).toBeHidden()
    await expect(input).toHaveValue('half a thought')
    await input.fill('')

    // A reply in progress stays a reply.
    await page.locator('#chatLog .msg').filter({ hasText: 'Looks good to me' }).locator('.messageMore').click()
    await page.locator('#messageActionPanel').getByRole('button', { name: /^Reply to/ }).click()
    await expect(context_).toContainText('Replying to Rowan')
    await input.focus()
    await page.keyboard.press('ArrowUp')
    await expect(context_).toContainText('Replying to Rowan')
    await expect(input).toHaveValue('')
    await context_.getByRole('button', { name: 'Stop replying' }).click()
    await expect(context_).toBeHidden()

    // Up then Enter with nothing changed sends no edit.
    await input.focus()
    await page.keyboard.press('ArrowUp')
    await expect(input).toHaveValue('Frist draft of the plan')
    await page.keyboard.press('Enter')
    await expect(context_).toBeHidden()
    await expect(input).toHaveValue('')
    await expect(mine.locator('.chip.edited')).toHaveCount(0)

    // A real correction goes out as an edit of the original.
    await page.keyboard.press('ArrowUp')
    await input.fill('First draft of the plan')
    await page.keyboard.press('Enter')
    await expect(mine).toHaveCount(0)
    const fixed = page.locator('#chatLog .msg.mine').filter({ hasText: 'First draft of the plan' })
    await expect(fixed.locator('.chip.edited')).toBeVisible()
    await expect.poll(() => rowan.chat.messages().find(m => m.text === 'First draft of the plan')?.replaces)
      .toBe(rowan.chat.messages().find(m => m.text === 'Frist draft of the plan')!.id)
    // The unchanged Enter before it sent nothing.
    expect(rowan.chat.messages().filter(m => m.replaces !== undefined)).toHaveLength(1)
    await expect(context_).toBeHidden()

    // A staged file stays: Up does not replace it with the message's files.
    await page.locator('#attachFile').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Workshop notes') })
    await expect(page.locator('#attachStaged')).toContainText('notes.txt')
    await input.focus()
    await page.keyboard.press('ArrowUp')
    await expect(context_).toBeHidden()
    await expect(page.locator('#attachStaged')).toContainText('notes.txt')
  } finally {
    await rowan.leave()
    await context.close()
  }
})

test('a bare word that only echoes an announced name does not light up, and a real mention of the shown name does', async ({ browser, baseURL }) => {
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 390, height: 844 } })
  await context.routeWebSocket(url => url.href !== relay.href, ws => ws.close())
  await device(context)
  const link = encodeRoomLink(baseURL!, { secret: generateRoomSecret(), name: 'Workshop', relays: [relay.href], iceUrls: [] })

  // Bob joins as "Buzz", then shares his signed profile with the room.
  const bobSecret = generateSecretKey()
  const bobPubkey = getPublicKey(bobSecret)
  const bob = await RoomAgent.join({ link, identity: localIdentity(bobSecret), relays: [TEST_RELAY_WS], name: 'Buzz' })
  try {
    const page = await context.newPage(); await page.goto(link)
    await page.locator('#displayName').fill('Ada'); await page.locator('#join').click()
    await expect(page.locator('#roomArea')).toBeVisible()
    await bob.session.setRoomProfile({ event: finalizeEvent(
      { kind: 0, tags: [], created_at: Math.floor(Date.now() / 1000), content: JSON.stringify({ name: 'Bob' }) },
      bobSecret,
    ) })

    // Wait for the profile to actually land: the roster shows Bob by his
    // profile name, not the one he announced joining under.
    await openRoomDetails(page)
    await expect(page.locator('#sheetRoster .rosterRow', { hasText: 'Bob' })).toBeVisible({ timeout: 30_000 })
    await expect(page.locator('#sheetRoster .rosterRow', { hasText: 'Buzz' })).toHaveCount(0)
    await page.locator('#roomSheetClose').click()

    // Ada types the plain word "Buzz" - Bob's announced name, and nothing
    // she means as an address - and it is not addressed to anybody.
    await page.locator('#chatInput').fill('a buzz went round the room')
    await page.locator('#chatInput').press('Enter')
    const bare = page.locator('#chatLog .msg').filter({ hasText: 'a buzz went round the room' })
    await expect(bare).toBeVisible()
    await expect(bare.locator('.mention')).toHaveCount(0)

    // Bob genuinely names himself on the wire, by the name Ada is actually
    // shown for him - "Bob", not "Buzz" - and that word lights up.
    await bob.chat.send('Bob will chair the meeting', { mentions: [bobPubkey] })
    const named = page.locator('#chatLog .msg').filter({ hasText: 'Bob will chair the meeting' })
    await expect(named).toBeVisible()
    await expect(named.locator('.mention')).toHaveCount(1)
    await expect(named.locator('.mention')).toHaveText('Bob')

    // Ada's own `@` picker offers and inserts the same shown name, "Bob" -
    // not the announced "Buzz" underneath it - and the message she sends
    // through it carries Bob's participant key on the wire, exactly as if
    // she had typed the hex herself.
    await page.locator('#chatInput').fill('@Bo')
    await expect(page.locator('#mentions [role="option"]').first()).toContainText('Bob')
    await expect(page.locator('#mentions [role="option"]').first()).not.toContainText('Buzz')
    await page.locator('#mentions [role="option"]').first().dispatchEvent('pointerdown')
    await expect(page.locator('#chatInput')).toHaveValue('@Bob ')
    await page.locator('#chatInput').press('Enter')
    await expect.poll(() => bob.chat.messages().find((m) => m.text === '@Bob')?.mentions).toEqual([bobPubkey])
    const picked = page.locator('#chatLog .msg').filter({ hasText: '@Bob' }).last()
    await expect(picked.locator('.mention')).toHaveCount(1)
  } finally {
    await bob.leave()
    await context.close()
  }
})

test('a private conversation is started from a person and reaches them inside the room', async ({ browser, baseURL }) => {
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  const contexts: BrowserContext[] = []
  const open = async () => {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 390, height: 844 } })
    await context.routeWebSocket(url => url.href !== relay.href, ws => ws.close())
    await device(context)
    contexts.push(context)
    return context.newPage()
  }
  try {
    const link = encodeRoomLink(baseURL!, { secret: generateRoomSecret(), name: 'Workshop', relays: [relay.href], iceUrls: [] })
    const ada = await open(); await ada.goto(link)
    await ada.locator('#displayName').fill('Ada'); await ada.locator('#join').click()
    const rowan = await open(); await rowan.goto(link)
    await rowan.locator('#displayName').fill('Rowan'); await rowan.locator('#join').click()
    await expect(rowan.locator('#roomArea')).toBeVisible()

    await openMember(rowan, 'Ada')
    await rowan.getByRole('button', { name: /^Message Ada privately/ }).click()
    await expect(rowan.locator('#status')).toContainText(/Private conversation with Ada/, { timeout: 30_000 })
    // Ada is told, in the room, and the room is on her list, named for Rowan.
    await expect(ada.locator('#chatLog')).toContainText('started a private conversation with you', { timeout: 30_000 })
    // An invitation is a statement, not a message: no bubble for it anywhere.
    await expect(rowan.locator('#chatLog .msg')).toHaveCount(0)
    await expect(ada.locator('#chatLog .msg')).toHaveCount(0)
    // The room is on both lists, called by the other person's name alone
    // (design-calm-shell 6.2).
    await showChats(ada)
    await expect(ada.locator('#roomList').getByRole('button', { name: 'Open Rowan', exact: true })).toBeVisible({ timeout: 30_000 })
    await rowan.locator('#roomSheetClose').click()
    await showChats(rowan)
    await expect(rowan.locator('#roomList').getByRole('button', { name: 'Open Ada', exact: true })).toBeVisible({ timeout: 30_000 })
    await rowan.locator('#roomList .open[aria-current="true"]').click()
    // Started again from the same person, it is the same room, not a second
    // one - and it opens. Done while Ada is still on Rowan's roster: once
    // either of them leaves the workshop for the private room, the other's
    // "Message ..." button goes with them.
    await openMember(rowan, 'Ada')
    await rowan.getByRole('button', { name: /^Message Ada privately/ }).click()
    await expect(rowan.locator('#roomTitle')).toHaveText('Ada', { timeout: 30_000 })
    await expect(rowan.locator('#roomWho')).toHaveText('Private chat')
    await showChats(rowan)
    await expect(rowan.locator('#roomList').getByRole('button', { name: 'Open Ada', exact: true })).toHaveCount(1)
    // "It is in your rooms" comes with the way there. Inside, the room is
    // titled for the other person and says who can read it.
    await ada.locator('#roomList .open[aria-current="true"]').click()
    await ada.locator('#chatLog .system').getByRole('button', { name: 'Open Rowan' }).click()
    await expect(ada.locator('#roomTitle')).toHaveText('Rowan', { timeout: 30_000 })
    await expect(ada.locator('#chatLog')).toContainText('Only you and Rowan can read this.')
    // A private chat has no link to hand out, so its menu offers no invitation
    // and says what leaving it is.
    await openRoomMenu(ada)
    const menu = ada.locator('#roomMoreMenu')
    await expect(menu.getByRole('menuitem', { name: 'Invite people…', exact: true })).toHaveCount(0)
    await expect(menu.getByRole('menuitem', { name: 'Leave private chat…', exact: true })).toBeVisible()
    await ada.keyboard.press('Escape')
  } finally {
    for (const context of contexts) await context.close()
  }
})

test('a reply is the last message in the log with a quote that jumps to the original, and a deleted original says so', async ({ browser, baseURL }) => {
  const relay = new URL('/__test-relay', baseURL); relay.protocol = 'wss:'
  // Short enough that the first message is above the fold once the reply arrives.
  const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block', viewport: { width: 390, height: 560 } })
  await context.routeWebSocket(url => url.href !== relay.href, ws => ws.close())
  await device(context)
  const link = encodeRoomLink(baseURL!, { secret: generateRoomSecret(), name: 'Workshop', relays: [relay.href], iceUrls: [] })
  const join = (name: string) => RoomAgent.join({ link, identity: localIdentity(generateSecretKey()), relays: [TEST_RELAY_WS], name })
  const ada = await join('Ada'), bo = await join('Bo')
  try {
    const page = await context.newPage(); await page.goto(link)
    await page.locator('#displayName').fill('Cy'); await page.locator('#join').click()
    const log = page.locator('#chatLog')
    // Messages stamped in the same second sort by id, so each waits a second.
    const say = async (text: string) => { await ada.chat.send(text); await expect(log).toContainText(text); await page.waitForTimeout(1100) }
    await say('First: the venue is booked.')
    await say('Second: the budget is agreed.')
    await say('Third: the poster is printed.')
    const first = ada.chat.messages().find(m => m.text === 'First: the venue is booked.')!
    await bo.chat.send('Great news about the venue.', { replyTo: first })

    // The reply is last, in time order, with a quote naming Ada and her words.
    const reply = log.locator('.msg').last()
    await expect(reply).toContainText('Great news about the venue.')
    await expect(log.locator('.thread')).toHaveCount(0)
    const quote = reply.locator('button.replyQuote')
    await expect(quote).toContainText('Ada')
    await expect(quote).toContainText('First: the venue is booked.')
    await expect(quote).toHaveAttribute('aria-label', "Go to Ada's message: First: the venue is booked.")

    // Pressing the quote goes to the original: focused, marked, and the way back is offered.
    await quote.focus()
    await quote.press('Enter')
    const original = log.locator('.msg').filter({ hasText: 'First: the venue is booked.' }).first()
    await expect(original).toBeFocused()
    await expect(original).toHaveClass(/jumpTarget/)
    // Only the log moved, and only up: nothing on the page scrolled sideways.
    expect(await page.evaluate(() => [document.scrollingElement!, ...document.querySelectorAll('*')].filter(element => element.scrollLeft !== 0).map(element => element.id || element.className))).toEqual([])
    await expect(page.locator('#newMessages')).toBeVisible()
    await expect(page.locator('#newMessages')).toHaveText(/Jump to latest/)
    await expect(original).not.toHaveClass(/jumpTarget/, { timeout: 5000 })
    await page.locator('#newMessages').click()
    await expect(page.locator('#newMessages')).toBeHidden()

    // A reply to a message that is then retracted quotes nothing of it.
    await page.waitForTimeout(1100)
    const third = ada.chat.messages().find(m => m.text === 'Third: the poster is printed.')!
    await bo.chat.send('Nice poster.', { replyTo: third })
    await expect(log.locator('.msg').last()).toContainText('Nice poster.')
    await ada.chat.send('Retracted a message', { retracts: third.id })
    const gone = log.locator('.msg').last().locator('.replyQuote')
    await expect(gone).toContainText('Message deleted')
    await expect(gone).not.toContainText('poster is printed')
    await expect(log.locator('.msg').last().locator('button.replyQuote')).toHaveCount(0)
  } finally {
    await ada.leave(); await bo.leave()
    await context.close()
  }
})
