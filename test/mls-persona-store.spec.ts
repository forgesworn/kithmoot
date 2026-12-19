import { test, expect, type BrowserContext } from '@playwright/test'
import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
const origin = 'https://browser-mls-store.kithmoot.test'
let bundle: string
test.beforeAll(async () => {
  bundle = (await build({ entryPoints: ['test/mls-persona-store.browser-entry.ts'], bundle: true, write: false, format: 'iife', globalName: 'M', define: { 'import.meta.env.BASE_URL': '"/"' } })).outputFiles[0].text
})
async function fixture(context: BrowserContext, old?: 1 | 2 | 3 | 'incomplete') {
  await context.route(origin + '/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/vmls-wasm/vmls_wasm.js' || path === '/vmls-wasm/vmls_wasm_bg.wasm') return route.fulfill({ contentType: path.endsWith('.wasm') ? 'application/wasm' : 'text/javascript', body: readFileSync('app/public' + path) })
    return route.fulfill(path === '/' ? { contentType: 'text/html', body: '<script src="/fixture.js"></script>' } : { contentType: 'text/javascript', body: bundle })
  })
  const page = await context.newPage()
  await page.goto(origin)
  if (old) await page.evaluate(({ incomplete, version }) => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('mls-persona-store-test', version)
    open.onupgradeneeded = () => {
      for (const name of ['keys', 'personas', 'markers']) {
        if (incomplete && name === 'markers') continue
        open.result.createObjectStore(name)
      }
    }
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      db.onversionchange = () => { db.close(); (window as any).closedOldReader = true }
      resolve()
    }
  }), { incomplete: old === 'incomplete', version: old === 'incomplete' ? 1 : old })
  if (old === 'incomplete') return page
  expect(await page.evaluate('M.prepare()')).toEqual({ active: '1', staged: '2', mismatch: 'seal-lost' })
  return page
}
test('sealed staged objects survive reload; promotion is atomic and revision CAS refuses stale writes', async ({ context }) => {
  const page = await fixture(context)
  expect(await page.evaluate('M.metadata()')).toEqual({ nonextractable: true, noPersona: true, sealedOnly: ['revision', 'sealed'] })
  await page.reload()
  expect(await page.evaluate('M.reopenAndPromote()')).toEqual({ read: [6, 7], active: '2', staged: null, conflict: 'conflict', unchangedVault: true, escaped: 'closed' })
  expect(await page.evaluate('M.raceAndAbort()')).toEqual({ winners: 1, losers: ['conflict'], injected: true, failure: 'unavailable', identical: true })
})
test('a changed sealed readback aborts the transaction and preserves both generations', async ({ context }) => {
  const page = await fixture(context)
  expect(await page.evaluate('M.failedReadback()')).toEqual({ injected: true, failure: 'unavailable', identical: true })
  await page.reload()
  expect(await page.evaluate('M.reopenAndPromote()')).toMatchObject({ active: '2', staged: null, unchangedVault: true })
})
for (const kind of ['record', 'keys', 'names', 'tamper'] as const) test(`lost or altered ${kind} cannot create a fresh persona over retained state`, async ({ context }) => {
  const page = await fixture(context)
  const result = await page.evaluate(kind => (window as any).M.loss(kind), kind)
  expect(result.reading).toBe(kind === 'record' ? 'missing-record' : 'seal-lost')
  expect(result.replacing).not.toBe('unexpected-success')
})
test('one tab retains the persona lock across an awaited witness trip', async ({ context }) => {
  const a = await fixture(context), b = await context.newPage()
  await b.goto(origin)
  const held = a.evaluate('M.hold()')
  await expect.poll(() => a.evaluate('M.held')).toBe(true)
  await b.evaluate('window.readFinished = false; window.reading = M.readState().then(state => { window.readFinished = true; return state }); void 0')
  // Query the real lock manager instead of inferring ownership from a delay.
  await expect.poll(() => b.evaluate(async () => (await navigator.locks.query()).pending?.some(x => x.name?.includes(':persona:')))).toBe(true)
  expect(await b.evaluate('window.readFinished')).toBe(false)
  await a.evaluate('M.unlock()'); await held
  expect(await b.evaluate('window.reading')).toBe('09')
})
test('the shared coordinator detects changed sealed objects from a freshly computed manifest', async ({ context }) => {
  const page = await fixture(context)
  expect(await page.evaluate('M.manifestIntegrity()')).toEqual({ initial: null, altered: 'local-state-mismatch' })
})

for (const version of [1, 2, 3] as const) test(`a stale reader closes before the upgraded persona can be written and cannot reopen (v${version})`, async ({context}) => {
  const page = await fixture(context, version)
  expect(await page.evaluate(() => (window as any).closedOldReader)).toBe(true)
  expect(await page.evaluate(version => new Promise<string>((resolve, reject) => {
    const open = indexedDB.open('mls-persona-store-test', version)
    open.onerror = () => resolve(open.error!.name)
    open.onsuccess = () => { open.result.close(); reject(new Error('Old reader opened the upgraded persona')) }
  }), version)).toBe('VersionError')
  expect(await page.evaluate('M.metadata()')).toMatchObject({ nonextractable: true, noPersona: true })
})

test('a blocked upgrade leaves version one usable until a deliberate retry', async ({context}) => {
  const page = await fixture(context)
  await page.evaluate(async () => {
    // The preparation helper closes its connection. Reset only this
    // isolated test origin to model a different client holding version one.
    const name = 'mls-persona-store-test'
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(name)
      request.onsuccess = () => resolve()
      request.onerror = () => reject(request.error)
      request.onblocked = () => reject(new Error('Fixture connection still open'))
    })
    const held = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open(name, 1)
      open.onupgradeneeded = () => {
        for (const key of ['keys', 'personas', 'markers']) open.result.createObjectStore(key)
      }
      open.onsuccess = () => resolve(open.result)
      open.onerror = () => reject(open.error)
    })
    try {
      for (let i = 0; i < 2; ++i) {
        try {
          await (window as any).M.prepare()
          throw new Error('Upgrade should have waited for the open connection')
        } catch (error) {
          if ((error as any)?.code !== 'unavailable') throw error
        }
      }
    } finally { held.close() }
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open(name, 1)
      open.onsuccess = () => { open.result.close(); resolve() }
      open.onerror = () => reject(open.error)
    })
  })
  expect(await page.evaluate('M.prepare()')).toMatchObject({ active: '1', staged: '2' })
})

test('an incomplete version one store is refused without creating replacements', async ({context}) => {
  const page = await fixture(context, 'incomplete')
  expect(await page.evaluate('M.prepare().catch(e => e.code)')).toBe('invalid')
  expect(await page.evaluate(() => new Promise<string[]>((resolve, reject) => {
    const open = indexedDB.open('mls-persona-store-test', 1)
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      resolve(Array.from(open.result.objectStoreNames))
      open.result.close()
    }
  }))).toEqual(['keys', 'personas'])
})
