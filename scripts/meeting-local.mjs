// Disposable loopback rehearsal. Real deployments generate keys off the server.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { meetingServer } from '../server/meeting.mjs'

const dir = mkdtempSync(join(tmpdir(), 'kithmoot-preview-'))
process.on('exit', () => rmSync(dir, { recursive: true, force: true }))
function makeKey(name) {
  const secret = generateSecretKey()
  const path = join(dir, name + '.json')
  writeFileSync(path, JSON.stringify({ meetingKey: Buffer.from(secret).toString('hex') }), { mode: 0o600 })
  const pub = getPublicKey(secret)
  secret.fill(0)
  console.log(name, path)
  return pub
}
const pair = process.argv.includes('--pair')
const origin = 'http://127.0.0.1:' + (pair ? 8782 : 8781)
const owner = makeKey('Host'), paired = pair ? makeKey('Guest') : undefined
const app = meetingServer({ origin, owner, paired })
app.server.listen(Number(new URL(origin).port), '127.0.0.1', () => {
  console.log(origin + '/#' + owner + (paired ? '.' + paired : ''))
  console.log('Use separate browser windows on this Mac. Ctrl+C removes the rehearsal files.')
})
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => app.close())
