// Run locally. The file is a dedicated browser credential, never a server setting.
import { writeFileSync } from 'node:fs'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
const filename = process.argv[2]
if (!filename) throw Error('Choose an unused private filename outside the project')
const secret = generateSecretKey()
writeFileSync(filename, JSON.stringify({ meetingKey: Buffer.from(secret).toString('hex') }), { flag: 'wx', mode: 0o600 })
console.log(getPublicKey(secret))
secret.fill(0)
