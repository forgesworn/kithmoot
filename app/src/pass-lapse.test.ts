import { expect, test } from 'vitest'
import { PASS_CONFIRM, PASS_LAPSED, PASS_LAPSED_PAIRED, passLapseNotice } from './pass-lapse.js'

test('a lapsed pass says so and offers the signer', () => {
  expect(passLapseNotice({ renewsHere: true, asking: false })).toEqual({ text: PASS_LAPSED, button: PASS_CONFIRM, busy: false })
})

test('while the signer is asked, the button waits', () => {
  expect(passLapseNotice({ renewsHere: true, asking: true })).toMatchObject({ button: PASS_CONFIRM, busy: true })
})

test('a refusal says what to do next and keeps the button', () => {
  const notice = passLapseNotice({ renewsHere: true, asking: false, failure: 'signer' })
  expect(notice.text).toMatch(/did not confirm/)
  expect(notice).toMatchObject({ button: PASS_CONFIRM, busy: false })
})

test('a paired device cannot renew its own pass, so it gets other words and no button', () => {
  expect(passLapseNotice({ renewsHere: false, asking: false })).toEqual({ text: PASS_LAPSED_PAIRED, busy: false })
  expect(passLapseNotice({ renewsHere: true, asking: false, failure: 'cannot-renew' })).toEqual({ text: PASS_LAPSED_PAIRED, busy: false })
})
