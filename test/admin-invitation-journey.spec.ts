import { test, expect, type BrowserContext } from '@playwright/test'
import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
// @ts-expect-error The build verifier is a Node-only module.
import { candidateDirectory, verifyCandidateDirectory } from '../scripts/admin2-product-candidate.mjs'
const origin = 'https://admin-invitation-journey.kithmoot.test'
let bundle: string, productBundle: string, vaultBundle: string, consentBundle: string
test.beforeAll(async () => {
  const options = { bundle: true, write: false, format: 'iife' as const, globalName: 'J',
    define: { 'import.meta.env.BASE_URL': '"/"', 'import.meta.env.DEV': 'true', 'import.meta.env.VITE_BROWSER_MLS_INVITATION_PREVIEW': '"false"',
      'import.meta.env.VITE_BROWSER_MLS_ADMIN_INVITATION_PREVIEW': '"true"', 'import.meta.env.VITE_MIXED_INVITATION_LAB': '"false"' } }
  bundle = (await build({ entryPoints: ['test/admin-invitation-journey.browser-entry.ts'], ...options })).outputFiles![0]!.text
  vaultBundle = (await build({ entryPoints: ['test/admin-invitation-journey.browser-entry.ts'], ...options,
    define: { ...options.define, 'import.meta.env.VITE_MIXED_INVITATION_LAB': '"true"', 'import.meta.env.VITE_MIXED_VAULT_ENGINE': '"true"' } })).outputFiles![0]!.text
  productBundle = (await build({ entryPoints: ['test/admin-invitation-journey.browser-entry.ts'], ...options,
    define: { 'import.meta.env': JSON.stringify({ BASE_URL: '/', DEV: false, VITE_MLS_INVITATION_PROFILE: 'admin2' }) } })).outputFiles![0]!.text
  consentBundle = (await build({ entryPoints: ['test/admin-invitation-consent.browser-entry.ts'], ...options })).outputFiles![0]!.text
})
async function fixture(context: BrowserContext, engine: 'legacy' | 'vault' | 'product' = 'legacy', inboxPort?: number) {
  const base = inboxPort ? 'http://127.0.0.1:' + inboxPort : origin
  const socket = inboxPort ? ' ws://127.0.0.1:' + inboxPort : ''
  const external: string[] = [], sockets: string[] = []
  await context.route(base + '/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/') return route.fulfill({ contentType: 'text/html', headers: { 'Content-Security-Policy': "default-src 'self'; script-src 'self' blob: 'wasm-unsafe-eval'; connect-src 'self'" + socket }, body: '<script src="/fixture.js"></script>' })
    if (path === '/fixture.js') return route.fulfill({ contentType: 'text/javascript', body: engine === 'product' ? productBundle : engine === 'vault' ? vaultBundle : bundle })
    if (path === '/consent.js') return route.fulfill({ contentType: 'text/javascript', body: consentBundle })
    if (engine === 'product') {
      const match = /^\/vmls-wasm-admin2-candidate\/(manifest\.json|vmls_wasm\.js|vmls_wasm_bg\.wasm)$/.exec(path)
      if (!match) return route.abort()
      const bytes = process.env.VMLS_ADMIN2_DISTRIBUTION === '1'
        ? readFileSync('app/dist' + path) : verifyCandidateDirectory().get(match[1])
      return route.fulfill({ body: bytes })
    }
    const asset = /^\/vmls-wasm-admin-invitation\/(manifest\.json|vmls_wasm\.js|vmls_wasm_bg\.wasm)$/.exec(path)
    if (asset) return route.fulfill({
      contentType: path.endsWith('.wasm') ? 'application/wasm' : path.endsWith('.json') ? 'application/json' : 'text/javascript',
      body: readFileSync((engine === 'vault' ? candidateDirectory : 'app/admin2-native') + '/' + asset[1]),
    })
    return route.abort()
  })
  const page = await context.newPage()
  page.on('request', request => { if (!request.url().startsWith(base + '/') && !request.url().startsWith('blob:')) external.push(request.url()) })
  page.on('websocket', socket => sockets.push(socket.url()))
  await page.goto(base); return { page, external, sockets }
}
test('actual protected Admin2 journey uses native device roles, typed policy consent and snapshot5 restart', async ({ context }) => {
  const f = await fixture(context), result = await f.page.evaluate('J.lifecycle()') as Awaited<ReturnType<typeof import('./admin-invitation-journey.browser-entry.js').lifecycle>>
  expect(result).toMatchObject({ memberInviteRefused: true, memberRemoveRefused: true, lastRemoveRefused: true, lastDemoteRefused: true, staleRefused: true,
    demotedInviteRefused: true, snapshotVersion: 5, removedPhase: 'Removed', removedRecord: 'WrongPhase', ordinaryDelivered: true, typedPolicyConsents: 2 })
  expect(result.keeperActors.every((actor: string) => actor === 'alice')).toBe(true)
  expect(f.external).toEqual([]); expect(f.sockets).toEqual([])
})
test('Admin2 panel explains per-device authority and requires a reviewed policy for role controls', async ({ context }) => {
  const f = await fixture(context); await f.page.evaluate('J.openPanel()')
  await expect(f.page.locator('[data-admin-invitation-toggle]')).toBeVisible()
  await expect(f.page.locator('[data-invitation-toggle]')).toBeHidden()
  await expect(f.page.locator('[data-admin-explanation]')).toContainText('one current device leaf')
  await f.page.locator('[data-promote-admin]').click()
  await expect(f.page.locator('[data-status]')).toContainText('Read this room’s current device roles')
  expect(f.external).toEqual([]); expect(f.sockets).toEqual([])
})

async function openAdminConsent(context: BrowserContext) {
  const f = await fixture(context)
  await f.page.setViewportSize({ width: 390, height: 844 })
  await f.page.addScriptTag({ url: `${origin}/consent.js` })
  await f.page.evaluate('J.startAdminConsent()')
  const dialog = f.page.locator('#mlsRoomConsent')
  await expect(dialog).toBeVisible()
  expect(await f.page.evaluate('window.adminConsentPending')).toBe(true)
  expect(await f.page.evaluate('window.adminConsentDecision === undefined')).toBe(true)
  const contextJson = await f.page.evaluate('JSON.stringify(window.adminConsentContext, null, 2)') as string
  await expect(dialog.locator('p')).toContainText(contextJson)
  await expect(dialog.locator('p')).toContainText('Only designated admin devices can invite, remove members or change roles. Each role applies to one device leaf. This invitation pins the complete admin policy shown above.')
  const box = await dialog.boundingBox()
  expect(box).not.toBeNull()
  expect(box!.y).toBeGreaterThanOrEqual(0)
  expect(box!.y + box!.height).toBeLessThanOrEqual(844)
  return { f, dialog }
}

test('real Admin2 consent displays complete scope and stays pending until explicit Deny', async ({ context }) => {
  const { f, dialog } = await openAdminConsent(context)
  await dialog.getByRole('button', { name: 'Deny', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect(await f.page.evaluate('window.adminConsentDecision')).toBe('deny')
  expect(await f.page.evaluate('window.adminConsentPending')).toBe(false)
  expect(f.external).toEqual([]); expect(f.sockets).toEqual([])
})

test('real Admin2 consent displays complete scope and approves only after explicit Allow', async ({ context }) => {
  const { f, dialog } = await openAdminConsent(context)
  await dialog.getByRole('button', { name: 'Allow', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect(await f.page.evaluate('window.adminConsentDecision')).toBe('approve')
  expect(await f.page.evaluate('window.adminConsentPending')).toBe(false)
  expect(f.external).toEqual([]); expect(f.sockets).toEqual([])
})

test('selected non-DEV Admin2 refuses the witnessed inviter before consent after restart', async ({ context }) => {
  const f = await fixture(context, 'product')
  expect(await f.page.evaluate('J.revokedInviter()')).toEqual({ code: 'CredentialRevoked', leafPrompts: 0 })
  expect(f.external).toEqual([]); expect(f.sockets).toEqual([])
})
test('selected non-DEV Admin2 permits a valid invitation after an unrelated revocation and restart', async ({ context }) => {
  const f = await fixture(context, 'product')
  expect(await f.page.evaluate('J.unrelatedRevocation()')).toEqual({ unrelatedAccepted: true })
  expect(f.external).toEqual([]); expect(f.sockets).toEqual([])
})
test('selected non-DEV Admin2 waits for the safety words before registration, Add and Welcome', async ({ context }) => {
  const f = await fixture(context, 'product')
  expect(await f.page.evaluate('J.safetyWordsGate()')).toEqual({ pendingWords: 'pending', inviteeEarly: true, inviterDeriveEarly: true, inviterEarly: true, wordsDiffer: true, registrationBlocked: true, addBlocked: true, welcomeBlocked: true,
    stillPending: 'PendingJoin', joined: 'Active', rejectedRegistration: true, rejectedAdd: true, decisionFinal: true, carolWords: 'rejected' })
  expect(f.external).toEqual([]); expect(f.sockets).toEqual([])
})
test('selected non-DEV Admin2 applies membership, messages, restart and removal', async ({ context }) => {
  const f = await fixture(context, 'product')
  expect(await f.page.evaluate('J.lifecycle()')).toMatchObject({
    memberInviteRefused: true, demotedInviteRefused: true, snapshotVersion: 5, removedPhase: 'Removed', removedRecord: 'WrongPhase', ordinaryDelivered: true,
  })
  expect(f.external).toEqual([]); expect(f.sockets).toEqual([])
})

test('vault-aware Admin2 lab refuses an already issued invitation after witnessed revocation and restart', async ({ context }) => {
  const f = await fixture(context, 'vault')
  expect(await f.page.evaluate('J.revokedInviter()')).toEqual({ code: 'CredentialRevoked', leafPrompts: 0 })
  expect(f.external).toEqual([])
  expect(f.sockets).toEqual([])
})
test('vault-aware Admin2 lab still completes membership, messages, restart and removal', async ({ context }) => {
  const f = await fixture(context, 'vault')
  expect(await f.page.evaluate('J.lifecycle()')).toMatchObject({
    memberInviteRefused: true, demotedInviteRefused: true, removedPhase: 'Removed', removedRecord: 'WrongPhase', ordinaryDelivered: true,
  })
  expect(f.external).toEqual([])
  expect(f.sockets).toEqual([])
})

if (process.env.VMLS_INBOX_LINK === '1') test('private Link inbox drives witnessed Admin2 decisions', async ({ context }) => {
  const node = process.env.VMLS_INBOX_NODE, port = Number(process.env.VMLS_INBOX_PORT)
  if (!node || !/^[0-9a-f]{64}$/.test(node) || !Number.isInteger(port) || port < 1024 || port > 65535)
    throw Error('Expected the paired local Link fixture')
  // The routed fixture page needs Chromium's explicit loopback access.
  // This context and origin exist only for this one disposable test.
  await context.grantPermissions(['local-network-access'], { origin: 'http://127.0.0.1:' + port })
  const f = await fixture(context, process.env.VMLS_ADMIN2_DISTRIBUTION === '1' ? 'product' : 'vault', port)
  const result = await f.page.evaluate(value => (window as any).J.linkedDecisions(value), node)
  expect(result).toEqual({ refused: { code: 'CredentialRevoked', leafPrompts: 0 }, unrelatedAccepted: true,
    retainedUntilCommit: true, removedPhase: 'Removed', delivered: true })
  expect(f.external).toEqual([])
  expect(f.sockets).toHaveLength(12)
  expect(f.sockets.every(socket => socket === 'ws://127.0.0.1:' + port + '/events')).toBe(true)
})

for (const role of ['invite', 'join', 'missing receipt', 'switch off', 'reject'] as const) {
  test('paired product screens · ' + role, async ({ context }) => {
    const { page, external, sockets } = await fixture(context, 'product')
    const inviting = role !== 'join'
    const errors: string[] = []
    page.on('pageerror', e => errors.push(e.name))
    await page.evaluate(`J.pairedJourney(${inviting}, ${role === 'missing receipt'}, ${role === 'switch off'}).then(x => { window.journey = x })`)
    const screen = page.locator('.pgFlow')
    const run = (method: string) => page.evaluate('journey.' + method + '()')
    const click = (name: string) => screen.locator('[data-pg-' + name + ']').click({ timeout: 6000 })
    if (!inviting) await screen.getByLabel('Group name').fill('Garden')
    await screen.getByLabel('Their name').fill('Friend')
    await run('fillKey')
    await screen.getByRole('button', { name: 'Use text codes' }).click()
    if (inviting) {
      await run('pasteJoin')
      await click('issue')
    }
    await click('copy')
    await run('prepareOther')
    await click('next')
    await run('pasteOther')
    if (!inviting) {
      await click('accept')
      await click('copy')
      await run('reply')
      await expect(screen.locator('[data-pg-say]')).toHaveCount(0)
      await click('next')
    } else await click('compare')
    await expect(screen.locator('[data-pg-say]')).toBeVisible()
    await expect(screen.locator('[data-pg-add]')).toHaveCount(0)
    await screen.locator('input').fill('wrong words here')
    await click('confirm')
    await expect(screen.getByRole('alert')).toContainText('Could not confirm')
    expect(await run('counts')).toEqual({ adds: 0, registrations: 0, decisions: 0, failures: [] })
    if (role === 'reject') {
      await click('reject')
      await expect(screen).toContainText('Invitation stopped')
      expect(await run('counts')).toEqual({ adds: 0, registrations: 0, decisions: 1, failures: [] })
    } else {
      await run('hear')
      await click('confirm')
      if (inviting) await click('add')
      if (role === 'switch off') {
        await expect.poll(() => run('held')).toBe(true)
        await run('disable')
        await expect(screen).toHaveCount(0)
        await expect(page.locator('[data-pg-say]')).toHaveCount(0)
        expect(await run('counts')).toEqual({ adds: 0, registrations: 1, decisions: 2, failures: [] })
      } else if (role === 'missing receipt') {
        await expect(screen).toContainText('Could not confirm this step')
        expect(await run('counts')).toEqual({ adds: 0, registrations: 1, decisions: 2, failures: [] })
      } else {
        await expect(screen.getByRole('button', { name: 'Done' })).toBeVisible()
        expect(await run('finish')).toEqual({ adds: 1, registrations: 1, decisions: 2, delivered: 2, failures: [] })
      }
    }
    expect({ errors, external, sockets }).toEqual({ errors: [], external: [], sockets: [] })
  })
}
