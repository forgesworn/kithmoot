import { test, expect } from '@playwright/test'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { localIdentity } from '../src/identity.js'
import { newDeviceContext, openNewRoomForm, nameCreator, openSettings } from './browser.js'
import { testRelaysFor, TEST_RELAY_WS } from './relays.js'
import { accountDevice, configureAccountTestRelay, signInAccount } from './nostr-account.js'
import { shareContacts } from './contacts-grant.js'
import { NostrRelayPool } from '../src/relay-pool.js'
import { parseRoomLink } from '../src/link.js'
import {
  decodeRoomAdmissionGrant,
  deriveInvitationId,
  encodeInvitationAccountProof,
  encodeInvitationRequest,
} from '../src/invitation.js'

const ACCUSATORY = /\b(impostor|imposter|fake|scammer|attacker|fraud|spoof)\b/i

test('pre-decision knock card separates name, key proof and check, warns on lookalikes and makes zero third-party requests', async ({ browser, baseURL }) => {
  test.setTimeout(120_000)
  const context = await newDeviceContext(browser, baseURL!, { viewport: { width: 1200, height: 860 } })
  const thirdPartyRequests: string[] = []
  await context.route('**/*', route => {
    const url = new URL(route.request().url())
    if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return route.continue()
    thirdPartyRequests.push(route.request().url())
    return route.abort()
  })
  await context.routeWebSocket('**', ws => {
    const host = new URL(ws.url()).hostname
    if (['localhost', '127.0.0.1', '[::1]'].includes(host)) ws.connectToServer()
    else { thirdPartyRequests.push(ws.url()); ws.close() }
  })

  const pool = new NostrRelayPool([TEST_RELAY_WS])
  let stop = () => {}
  try {
    const host = await context.newPage()
    const relays = testRelaysFor(baseURL!)!
    await host.addInitScript(urls => {
      localStorage.setItem('kithmoot.relays.v1', JSON.stringify({ default: urls.map(url => ({ url, read: true, write: true })) }))
    }, relays)
    await host.goto(baseURL!)
    await openNewRoomForm(host)
    await host.locator('#roomName').fill('Identity safety check')
    await host.locator('#roomAsk').check()
    await nameCreator(host, 'Host')
    await host.locator('#create').click()
    await expect.poll(() => host.locator('#shareUrl').inputValue()).not.toBe('')
    const link = await host.locator('#shareUrl').inputValue()
    await expect(host.locator('#roomArea')).toBeVisible({ timeout: 60_000 })

    // Seed a locally verified contact "Alice" under observer's scoped verification store.
    const verifiedAliceSk = generateSecretKey()
    const verifiedAlice = getPublicKey(verifiedAliceSk)
    await host.evaluate(({ pk }) => {
      const credKey = Object.keys(localStorage).find(k => k.startsWith('kithmoot.credential.'))
      let selfPubkey: string | undefined
      if (credKey) {
        try { selfPubkey = JSON.parse(localStorage.getItem(credKey) ?? '{}').participant } catch {}
      }
      selfPubkey ??= document.querySelector<HTMLElement>('[data-participant]')?.dataset.participant
      if (!selfPubkey) throw new Error('Could not resolve observer participant key')
      const storeKey = `kithmoot.checks.v2.${selfPubkey}.kithmoot.verified.${pk}`
      localStorage.setItem(storeKey, JSON.stringify({
        participant: pk,
        name: 'Alice',
        verifiedAt: Math.floor(Date.now() / 1000) - 3600,
      }))
    }, { pk: verifiedAlice })

    const invitation = parseRoomLink(link).invitation!
    const now = Math.floor(Date.now() / 1000)

    // 1. New key using Cyrillic "А" (U+0410) in "Аlice" with signed account proof.
    const lookalikeAccountSk = generateSecretKey()
    const lookalikeDeviceSk = generateSecretKey()
    const lookalikeProof = await encodeInvitationAccountProof({
      invitation,
      device: getPublicKey(lookalikeDeviceSk),
      identity: localIdentity(lookalikeAccountSk),
      now,
    })
    const lookalikeReq = encodeInvitationRequest({
      invitation,
      requesterSk: lookalikeDeviceSk,
      now,
      name: '\u0410lice',
      participant: getPublicKey(lookalikeAccountSk),
      accountProof: lookalikeProof,
    })

    let lookalikeGranted = false
    stop = pool.subscribe([{ kinds: [20467], '#d': [deriveInvitationId(invitation)], '#p': [getPublicKey(lookalikeDeviceSk)] }], event => {
      lookalikeGranted ||= decodeRoomAdmissionGrant(event, {
        invitation,
        requesterSk: lookalikeDeviceSk,
        request: lookalikeReq.id,
        now: Math.floor(Date.now() / 1000),
      }) !== null
    })

    await pool.publish(lookalikeReq)
    const card = host.locator(`#approvals .approvalCard.knock[data-request="${lookalikeReq.id}"]`)
    await expect(card).toBeVisible({ timeout: 20_000 })

    // Separated chosen name, key proof, previous check and lookalike difference.
    await expect(card.locator('.knockChosenName')).toContainText('Chosen name:')
    await expect(card.locator('.knockEvidence')).toContainText('Account verified by a signature for this request.')
    await expect(card.locator('.knockIdentityCheck')).toContainText('Previous identity check: Not checked before')
    await expect(card.locator('.knockLookalike')).toContainText('U+0410')
    const cardText = (await card.textContent()) ?? ''
    expect(cardText).not.toMatch(ACCUSATORY)

    // Clicking "Let in" on a lookalike warning MUST NOT immediately admit — it opens the review dialog first!
    await card.getByRole('button', { name: 'Let in', exact: true }).click()
    const inspectDialog = host.locator('#identityInspectDialog')
    await expect(inspectDialog).toBeVisible()
    await expect(inspectDialog).toContainText('U+0410')
    await expect(inspectDialog).toContainText('npub1')
    expect((await inspectDialog.textContent()) ?? '').not.toMatch(ACCUSATORY)
    expect(lookalikeGranted, 'Clicking Let in must wait for explicit confirmation after lookalike warning').toBe(false)

    // Closing the dialog without confirming leaves the guest unadmitted.
    await inspectDialog.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(inspectDialog).toBeHidden()
    expect(lookalikeGranted).toBe(false)

    // Pre-decision "Check identity" button opens inspection directly.
    await card.getByRole('button', { name: 'Check identity', exact: true }).click()
    await expect(inspectDialog).toBeVisible()
    await expect(inspectDialog.locator('[data-action="mark-checked"]')).toBeVisible()
    await inspectDialog.getByRole('button', { name: 'Close', exact: true }).click()

    // 2. Unverified account claim claiming verifiedAlice's pubkey must NOT show as checked,
    // and must NOT allow marking checked locally.
    const unprovedDeviceSk = generateSecretKey()
    const unprovedReq = encodeInvitationRequest({
      invitation,
      requesterSk: unprovedDeviceSk,
      now: now + 1,
      name: 'Alice',
      participant: verifiedAlice,
    })
    await pool.publish(unprovedReq)
    const unprovedCard = host.locator(`#approvals .approvalCard.knock[data-request="${unprovedReq.id}"]`)
    await expect(unprovedCard).toBeVisible({ timeout: 20_000 })
    await expect(unprovedCard.locator('.knockEvidence')).toContainText('not verified for this request')
    await expect(unprovedCard.locator('.knockIdentityCheck')).toContainText('no proved key')
    await expect(unprovedCard.locator('.knockLookalike')).toContainText('no verified account key')
    await unprovedCard.getByRole('button', { name: 'Check identity', exact: true }).click()
    await expect(inspectDialog).toBeVisible()
    await expect(inspectDialog.locator('[data-action="mark-checked"]')).toHaveCount(0)
    await inspectDialog.getByRole('button', { name: 'Close', exact: true }).click()

    // 3. Known verified key arriving with a new name shows as checked here and renamed calmly.
    const renamedDeviceSk = generateSecretKey()
    const renamedProof = await encodeInvitationAccountProof({
      invitation,
      device: getPublicKey(renamedDeviceSk),
      identity: localIdentity(verifiedAliceSk),
      now: now + 2,
    })
    const renamedReq = encodeInvitationRequest({
      invitation,
      requesterSk: renamedDeviceSk,
      now: now + 2,
      name: 'Alice Lovelace',
      participant: verifiedAlice,
      accountProof: renamedProof,
    })
    await pool.publish(renamedReq)
    const renamedCard = host.locator(`#approvals .approvalCard.knock[data-request="${renamedReq.id}"]`)
    await expect(renamedCard).toBeVisible({ timeout: 20_000 })
    await expect(renamedCard.locator('.knockIdentityCheck')).toContainText('Checked on this device')
    await expect(renamedCard.locator('.knockLookalike')).toContainText('Same key you know as')
    await expect(renamedCard.locator('.knockLookalike')).toContainText('Alice Lovelace')

    // Zero third-party requests occurred during all knock arrivals and identity inspections.
    expect(thirdPartyRequests).toEqual([])
  } finally {
    stop()
    pool.close()
    await context.close()
  }
})

test('two genuine namesakes stay distinct without false warnings and lookalike confirmation admits after review', async ({ browser, baseURL }) => {
  test.setTimeout(120_000)
  const context = await newDeviceContext(browser, baseURL!, { viewport: { width: 1200, height: 860 } })
  const pool = new NostrRelayPool([TEST_RELAY_WS])
  const stops: Array<() => void> = []
  try {
    const host = await context.newPage()
    const relays = testRelaysFor(baseURL!)!
    await host.addInitScript(urls => {
      localStorage.setItem('kithmoot.relays.v1', JSON.stringify({ default: urls.map(url => ({ url, read: true, write: true })) }))
    }, relays)
    await host.goto(baseURL!)
    await openNewRoomForm(host)
    await host.locator('#roomName').fill('Namesakes and expiry')
    await host.locator('#roomAsk').check()
    await nameCreator(host, 'Host')
    await host.locator('#create').click()
    await expect.poll(() => host.locator('#shareUrl').inputValue()).not.toBe('')
    const link = await host.locator('#shareUrl').inputValue()
    await expect(host.locator('#roomArea')).toBeVisible({ timeout: 60_000 })

    // Seed TWO distinct verified keys both named "Sam" (genuine namesakes).
    const sam1Sk = generateSecretKey(), sam1 = getPublicKey(sam1Sk)
    const sam2Sk = generateSecretKey(), sam2 = getPublicKey(sam2Sk)
    await host.evaluate(({ p1, p2 }) => {
      const credKey = Object.keys(localStorage).find(k => k.startsWith('kithmoot.credential.'))
      let selfPubkey: string | undefined
      if (credKey) {
        try { selfPubkey = JSON.parse(localStorage.getItem(credKey) ?? '{}').participant } catch {}
      }
      selfPubkey ??= document.querySelector<HTMLElement>('[data-participant]')?.dataset.participant
      if (!selfPubkey) throw new Error('Could not resolve observer participant key')
      const base = Math.floor(Date.now() / 1000) - 7200
      localStorage.setItem(`kithmoot.checks.v2.${selfPubkey}.kithmoot.verified.${p1}`, JSON.stringify({ participant: p1, name: 'Sam', verifiedAt: base }))
      localStorage.setItem(`kithmoot.checks.v2.${selfPubkey}.kithmoot.verified.${p2}`, JSON.stringify({ participant: p2, name: 'Sam', verifiedAt: base + 60 }))
    }, { p1: sam1, p2: sam2 })

    const invitation = parseRoomLink(link).invitation!
    const now = Math.floor(Date.now() / 1000)

    // 1. Genuine namesake Sam #2 arrives with signed proof: checked, NO lookalike warning, admits directly.
    const sam2DevSk = generateSecretKey()
    const sam2Proof = await encodeInvitationAccountProof({ invitation, device: getPublicKey(sam2DevSk), identity: localIdentity(sam2Sk), now })
    const sam2Req = encodeInvitationRequest({ invitation, requesterSk: sam2DevSk, now, name: 'Sam', participant: sam2, accountProof: sam2Proof })
    let sam2Granted = false
    stops.push(pool.subscribe([{ kinds: [20467], '#d': [deriveInvitationId(invitation)], '#p': [getPublicKey(sam2DevSk)] }], event => {
      sam2Granted ||= decodeRoomAdmissionGrant(event, { invitation, requesterSk: sam2DevSk, request: sam2Req.id, now: Math.floor(Date.now() / 1000) }) !== null
    }))
    await pool.publish(sam2Req)
    const sam2Card = host.locator(`#approvals .approvalCard.knock[data-request="${sam2Req.id}"]`)
    await expect(sam2Card).toBeVisible({ timeout: 20_000 })
    await expect(sam2Card.locator('.knockIdentityCheck')).toContainText('Checked on this device')
    await expect(sam2Card.locator('.knockLookalike')).toBeHidden()
    await sam2Card.getByRole('button', { name: 'Let in', exact: true }).click()
    await expect(host.locator('#identityInspectDialog')).toBeHidden()
    await expect.poll(() => sam2Granted, { timeout: 20_000 }).toBe(true)

    // 2. A third brand-new key named "Sam" triggers a warning mentioning both saved contacts and requires confirmation, then admits on confirm.
    const sam3Sk = generateSecretKey(), sam3DevSk = generateSecretKey()
    const sam3Proof = await encodeInvitationAccountProof({ invitation, device: getPublicKey(sam3DevSk), identity: localIdentity(sam3Sk), now: now + 1 })
    const sam3Req = encodeInvitationRequest({ invitation, requesterSk: sam3DevSk, now: now + 1, name: 'Sam', participant: getPublicKey(sam3Sk), accountProof: sam3Proof })
    let sam3Granted = false
    stops.push(pool.subscribe([{ kinds: [20467], '#d': [deriveInvitationId(invitation)], '#p': [getPublicKey(sam3DevSk)] }], event => {
      sam3Granted ||= decodeRoomAdmissionGrant(event, { invitation, requesterSk: sam3DevSk, request: sam3Req.id, now: Math.floor(Date.now() / 1000) }) !== null
    }))
    await pool.publish(sam3Req)
    const sam3Card = host.locator(`#approvals .approvalCard.knock[data-request="${sam3Req.id}"]`)
    await expect(sam3Card).toBeVisible({ timeout: 20_000 })
    await expect(sam3Card.locator('.knockLookalike')).toContainText('Different key')
    await sam3Card.getByRole('button', { name: 'Let in', exact: true }).click()
    const dialog = host.locator('#identityInspectDialog')
    await expect(dialog).toBeVisible()
    expect(sam3Granted).toBe(false)
    await dialog.getByRole('button', { name: 'Let in anyway', exact: true }).click()
    await expect(dialog).toBeHidden()
    await expect.poll(() => sam3Granted, { timeout: 20_000 }).toBe(true)
  } finally {
    for (const stop of stops) stop()
    pool.close()
    await context.close()
  }
})

test('private-chat invitation shows pre-decision identity context and new-key DM warns before first send', async ({ browser, baseURL }) => {
  test.setTimeout(150_000)
  const aliceKey = generateSecretKey(), alicePub = getPublicKey(aliceKey)
  const bobVerifiedKey = generateSecretKey(), bobVerifiedPub = getPublicKey(bobVerifiedKey)
  const bobLookalikeKey = generateSecretKey(), bobLookalikePub = getPublicKey(bobLookalikeKey)
  const aliceCtx = await accountDevice(browser, baseURL!, aliceKey)
  const lookalikeCtx = await accountDevice(browser, baseURL!, bobLookalikeKey)
  const publisher = new NostrRelayPool([TEST_RELAY_WS])
  try {
    const relay = new URL('/__test-relay', baseURL!); relay.protocol = 'wss:'
    const now = Math.floor(Date.now() / 1000)
    for (const key of [aliceKey, bobLookalikeKey]) {
      await publisher.publish(finalizeEvent({ kind: 10050, created_at: now, tags: [['relay', relay.href]], content: '' }, key))
    }
    await publisher.publish(finalizeEvent({ kind: 0, created_at: now, tags: [], content: JSON.stringify({ name: 'Alice' }) }, aliceKey))
    await publisher.publish(finalizeEvent({ kind: 0, created_at: now, tags: [], content: JSON.stringify({ name: '\u0412ob' }) }, bobLookalikeKey))

    // Lookalike account starts a private chat with Alice via Signet contacts grant.
    const sender = await lookalikeCtx.newPage()
    await sender.setViewportSize({ width: 1280, height: 900 })
    await configureAccountTestRelay(sender, baseURL!)
    await signInAccount(sender, baseURL!)
    await shareContacts(sender, bobLookalikePub, [{ pubkey: alicePub, name: 'Alice' }], publisher)
    await sender.getByRole('button', { name: 'Message Alice', exact: true }).click()
    await expect(sender.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    await sender.locator('#chatInput').fill('Hello Alice from a new key')
    await sender.locator('#chatInput').press('Enter')
    await expect(sender.locator('#chatLog')).toContainText('Hello Alice from a new key')

    // Alice signs in with a locally verified contact "Bob" (bobVerifiedPub) and reviews the invitation.
    const alice = await aliceCtx.newPage()
    await alice.setViewportSize({ width: 1280, height: 900 })
    await configureAccountTestRelay(alice, baseURL!)
    await signInAccount(alice, baseURL!)
    await alice.evaluate(({ selfPk, bobPk }) => {
      localStorage.setItem(`kithmoot.checks.v2.${selfPk}.kithmoot.verified.${bobPk}`, JSON.stringify({
        participant: bobPk,
        name: 'Bob',
        verifiedAt: Math.floor(Date.now() / 1000) - 3600,
      }))
    }, { selfPk: alicePub, bobPk: bobVerifiedPub })

    await openSettings(alice, 'Account')
    await alice.locator('#nostrAccountInboxEntry').click()
    await alice.locator('#nostrInboxLoad').click()
    await alice.locator('.ordinaryMessageOpen').click()
    await expect(alice.locator('.ordinaryInvitationReview')).toBeVisible()
    await alice.locator('.ordinaryInvitationReview').click()

    const inviteRow = alice.getByRole('navigation', { name: 'Chats' }).locator('li[data-invitation]').first()
    await expect(inviteRow).toBeVisible({ timeout: 20_000 })
    await expect(inviteRow.locator('.invitationProof')).toContainText('Sealed and signed by npub1')
    await expect(inviteRow.locator('.invitationCheck')).toContainText('Not checked before')
    // Stranger's self-reported name is not shown on the invitation row before inspection.
    await expect(inviteRow.locator('.invitationTitle')).toContainText('Somebody invited you')

    // Inspect identity before deciding.
    await inviteRow.locator('button[data-action="inspect"]').click()
    const inspectDialog = alice.locator('#identityInspectDialog')
    await expect(inspectDialog).toBeVisible()
    await expect(inspectDialog).toContainText('Sealed and signed by npub1')
    await inspectDialog.getByRole('button', { name: 'Close', exact: true }).click()

    // Accept the invitation to open the private chat.
    await inviteRow.locator('button[data-action="accept"]').click()
    await expect(alice.locator('#roomArea')).toBeVisible({ timeout: 60_000 })
    await expect(alice.locator('#chatLog')).toContainText('Hello Alice from a new key')

    // Because the sender is present in the room under Cyrillic "Вob" (U+0412) and Alice has not yet sent a message,
    // the pre-send lookalike banner appears and first send requires explicit confirmation.
    await expect(alice.locator('#dmLookalikeBanner')).toBeVisible({ timeout: 20_000 })
    await expect(alice.locator('#dmLookalikeBanner')).toContainText('U+0412')
    expect((await alice.locator('#dmLookalikeBanner').textContent()) ?? '').not.toMatch(ACCUSATORY)

    await alice.locator('#chatInput').fill('Checking before replying')
    await alice.locator('#chatInput').press('Enter')
    await expect(inspectDialog).toBeVisible()
    await expect(inspectDialog).toContainText('U+0412')
    await expect(alice.locator('#chatLog')).not.toContainText('Checking before replying')
    await inspectDialog.getByRole('button', { name: 'Send anyway', exact: true }).click()
    await expect(inspectDialog).toBeHidden()
    await expect(alice.locator('#chatLog')).toContainText('Checking before replying')
  } finally {
    publisher.close()
    await aliceCtx.close()
    await lookalikeCtx.close()
  }
})
