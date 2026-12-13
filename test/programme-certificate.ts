import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

export async function disposableCertificate(): Promise<{ cert: Buffer; key: Buffer }> {
  const scratch = await mkdtemp(join(tmpdir(), 'kithmoot-programme-tls-'))
  try {
    const config = join(scratch, 'cert.conf')
    const cert = join(scratch, 'cert.pem')
    const key = join(scratch, 'key.pem')
    await writeFile(config, '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=DNS:localhost\n')
    await promisify(execFile)('openssl', ['req', '-config', config, '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-out', cert, '-keyout', key])
    return { cert: await readFile(cert), key: await readFile(key) }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
