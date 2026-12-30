import { expect, test } from '@playwright/test'
import { newDeviceContext } from './browser.js'
import { callAndroid } from './call-android.js'
import { LOCAL_TEST_RELAY, testRelays } from './relays.js'

const serial = process.env.E2E_FLEETWING_EMULATOR
test.describe.configure({ mode: 'serial' })
test.skip(!serial, 'Opt in with E2E_FLEETWING_EMULATOR=emulator-<port>')

for (const required of ['browser', 'android'] as const) test(`only ${required} requires signed media across Chromium and Android`, async ({ browser, browserName, baseURL }) => {
  test.skip(browserName !== 'chromium', 'needs encoded transforms')
  test.setTimeout(130_000)
  expect(testRelays()).toEqual([LOCAL_TEST_RELAY])
  expect(new URL(baseURL!).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/)
  const context = await newDeviceContext(browser, baseURL!)
  try {
    await callAndroid(await context.newPage(), baseURL!, required, serial!, new URL(LOCAL_TEST_RELAY).port, [LOCAL_TEST_RELAY])
  } finally { await context.close() }
})
