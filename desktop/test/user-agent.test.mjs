import test from 'node:test'
import assert from 'node:assert/strict'
import { applyReducedUserAgent, leaksVersion, reduceUserAgent } from '../user-agent.mjs'

const electron = platform => `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) KithMoot/0.1.279 Chrome/152.0.7977.78 Electron/44.9.3 Safari/537.36`

test('Electron\'s default string is reduced to Chrome\'s own reduced form, per platform', () => {
  assert.equal(reduceUserAgent(electron('Macintosh; Intel Mac OS X 10_15_7'), 'darwin'),
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36')
  assert.equal(reduceUserAgent(electron('Windows NT 10.0; Win64; x64'), 'win32'),
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36')
  // Chrome reports x86_64 on every Linux architecture.
  assert.equal(reduceUserAgent(electron('X11; Linux aarch64'), 'linux'),
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36')
})

test('nothing but the allowlisted parts survives, whatever else Electron adds', () => {
  const noisy = 'Mozilla/5.0 (X11; Linux x86_64; Ubuntu 24.04) AppleWebKit/537.36 (KHTML, like Gecko) KithMoot/0.1.279 NewToken/9.9.9 Chrome/152.0.7977.78 Electron/44.9.3 Safari/537.36'
  const reduced = reduceUserAgent(noisy, 'linux')
  assert.ok(!/KithMoot|Electron|NewToken|0\.1\.279|44\.9\.3|7977|Ubuntu/.test(reduced), reduced)
  assert.equal(leaksVersion(reduced, '0.1.279', '44.9.3'), false)
  assert.equal(leaksVersion(noisy, '0.1.279', '44.9.3'), true)
})

test('a string with no Chrome major, or a platform with no reduced form, is left alone', () => {
  assert.equal(reduceUserAgent('Mozilla/5.0 (X11) Gecko/1', 'linux'), undefined)
  assert.equal(reduceUserAgent(electron('X'), 'freebsd'), undefined)
  assert.equal(reduceUserAgent(undefined, 'linux'), undefined)
})

test('applyReducedUserAgent sets the fallback once and reports what is in force', () => {
  const app = { userAgentFallback: electron('Macintosh; Intel Mac OS X 10_15_7') }
  const applied = applyReducedUserAgent(app, 'darwin')
  assert.equal(applied, app.userAgentFallback)
  assert.match(applied, /Chrome\/152\.0\.0\.0 Safari\/537\.36$/)
  assert.equal(applyReducedUserAgent(app, 'darwin'), applied)
  const odd = { userAgentFallback: 'unrecognised' }
  assert.equal(applyReducedUserAgent(odd, 'darwin'), 'unrecognised')
})
