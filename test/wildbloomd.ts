import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs'
import { createServer as createTcpServer, connect, type AddressInfo, type Server } from 'node:net'
import { createServer as createTlsServer } from 'node:tls'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** A built `wildbloomd` to test against. Without one, the specs that need it are skipped. */
export const WILDBLOOMD = process.env.E2E_WILDBLOOMD_BINARY

const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const s = createTcpServer().once('error', reject).listen(0, '127.0.0.1', () => {
    const { port } = s.address() as AddressInfo
    s.close(() => resolve(port))
  })
})

/** A real `wildbloomd`, reachable as `https://<host>:<port>` through a byte-for-byte TLS terminator. */
export class RealNode {
  readonly dir = mkdtempSync(join(tmpdir(), 'kithmoot-wildbloomd-'))
  #daemon?: ChildProcess
  #tls?: Server
  constructor(readonly host: string, readonly port: number, readonly daemonPort: number) {}

  get origin(): string { return `https://${this.host}:${this.port}` }
  get cert(): string { return join(this.dir, 'cert.pem') }
  get log(): string { try { return readFileSync(join(this.dir, 'wildbloomd.log'), 'utf8') } catch { return '' } }

  static async prepare(host: string): Promise<RealNode> {
    const node = new RealNode(host, await freePort(), await freePort())
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
      '-subj', `/CN=${host}`, '-addext', `subjectAltName=DNS:${host}`, '-keyout', join(node.dir, 'key.pem'), '-out', join(node.dir, 'cert.pem')], { stdio: 'ignore' })
    node.#tls = createTlsServer({ key: readFileSync(join(node.dir, 'key.pem')), cert: readFileSync(join(node.dir, 'cert.pem')) }, (socket) => {
      const upstream = connect(node.daemonPort, '127.0.0.1')
      socket.pipe(upstream).pipe(socket)
      const end = () => { socket.destroy(); upstream.destroy() }
      socket.on('error', end); upstream.on('error', end)
    })
    await new Promise<void>((resolve) => node.#tls!.listen(node.port, '127.0.0.1', resolve))
    return node
  }

  /** The keeper's HTTP client: it speaks to the daemon directly, as a keeper on the node's own network would. */
  readonly fetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    if (url.origin !== this.origin) throw new TypeError('fetch failed')
    return fetch(`http://127.0.0.1:${this.daemonPort}${url.pathname}${url.search}`, init)
  }) as typeof fetch

  /** Start the daemon with whatever says who may use it, such as `--friend-grant <line>`. */
  async start(...access: string[]): Promise<void> {
    const log = openSync(join(this.dir, 'wildbloomd.log'), 'a')
    this.#daemon = spawn(WILDBLOOMD!, [
      '--no-tor', '--repair-interval', '0',
      '--bind', `127.0.0.1:${this.daemonPort}`,
      '--public-url', `${this.origin}/`,
      '--server-name', this.host,
      ...access,
      '--data-dir', join(this.dir, 'data'),
    ], { env: { ...process.env, RUST_LOG: 'info' }, stdio: ['ignore', log, log] })
    const deadline = Date.now() + 30_000
    for (;;) {
      if (this.#daemon.exitCode !== null) throw new Error(`wildbloomd exited ${this.#daemon.exitCode}:\n${this.log}`)
      const up = await new Promise<boolean>((resolve) => {
        const s = connect(this.daemonPort, '127.0.0.1', () => { s.destroy(); resolve(true) })
        s.on('error', () => resolve(false))
      })
      if (up) return
      if (Date.now() > deadline) throw new Error(`wildbloomd did not listen:\n${this.log}`)
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }

  /** Stop the daemon, keeping its data and its address. */
  async halt(): Promise<void> {
    const daemon = this.#daemon
    if (!daemon || daemon.exitCode !== null) return
    const ended = new Promise<void>((resolve) => daemon.once('exit', () => resolve()))
    daemon.kill('SIGTERM')
    await ended
  }

  async stop(): Promise<void> {
    await this.halt()
    await new Promise<void>((resolve) => this.#tls ? this.#tls.close(() => resolve()) : resolve())
    rmSync(this.dir, { recursive: true, force: true })
  }
}
