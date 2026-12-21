import { describe, it, expect, vi, afterEach } from 'vitest'
import { mkdtemp, writeFile, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bytesToHex } from '@noble/hashes/utils'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { RoomAgent } from '../agent.js'
import type { KeeperState } from '../agent.js'
import { serialiseKeeperState } from '../keeper-state.js'
import { deriveRoom } from '../room.js'
import { main } from './cli.js'
import { SimRelay, SimTransport } from '../../test/sim-relay.js'
import { localIdentity } from '../identity.js'

const BASE = 'https://example.test/j/'

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

/** The CLI with exit, stdout and stderr captured. */
async function run(argv: string[]): Promise<{ outcome: string; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { out.push(String(s)); return true }) as never)
  vi.spyOn(process.stderr, 'write').mockImplementation(((s: string) => { err.push(String(s)); return true }) as never)
  vi.spyOn(process, 'exit').mockImplementation(((code: number) => { throw new Error(`exit ${code}`) }) as never)
  const outcome = await main(argv).then(() => 'done', (e: Error) => e.message)
  return { outcome, out: out.join(''), err: err.join('') }
}

async function stateFile(state: KeeperState | string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kithmoot-cli-ask-first-'))
  const path = join(dir, 'room.json')
  await writeFile(path, typeof state === 'string' ? state : serialiseKeeperState(state), { mode: 0o600 })
  return path
}

/** A room that asks first, as its keeper wrote it. */
async function askFirstState(): Promise<KeeperState> {
  const relay = new SimRelay({ replay: true })
  const keeper = await RoomAgent.create({
    base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: () => new SimTransport(relay), announceJitterMs: 0,
    askFirst: true, admins: [localIdentity(generateSecretKey()).pubkey],
  })
  const state = keeper.keeperState!
  await keeper.leave()
  return state
}

describe('keeper-mls', () => {
  it('binds one room without replacing keeper state or accepting a second target', async () => {
    const state = await askFirstState(), path = await stateFile(state)
    const before = await readFile(path, 'utf8'), room = deriveRoom(state.secret).roomId
    const move = (id: string, target: string) => run(['keeper-mls', '--state', path, '--room-id', id, '--mls-target', target])
    const target = '13'.repeat(32)
    expect((await move('22'.repeat(32), target)).out).toBe('')
    expect(existsSync(path + '.mls-move')).toBe(false)
    const signed = await move(room, target)
    expect(signed.out).toMatch(/^KMM1:[a-f0-9]{64}:[a-f0-9]{128}\n$/)
    expect((await move(room, target)).out).toBe(signed.out)
    expect((await move(room, '17'.repeat(32))).out).toBe('')
    expect(await readFile(path, 'utf8')).toBe(before)
    expect(await readFile(path + '.mls-move', 'utf8')).toBe(signed.out.trim())
  })
})

describe('keeper-info', () => {
  it('prints the authority key and the room id, and nothing else: no secret, no link, no log', async () => {
    const state = await askFirstState()
    const path = await stateFile(state)
    const { outcome, out, err } = await run(['keeper-info', '--state', path])
    expect(outcome).toBe('done')
    expect(out).toBe(`authority ${getPublicKey(state.inviterSk)}\nroom ${deriveRoom(state.secret).roomId}\n`)
    expect(err).toBe('')
    const file = await readFile(path, 'utf8')
    for (const secret of [bytesToHex(state.secret), bytesToHex(state.inviterSk), bytesToHex(state.epochSecret!), bytesToHex(state.bearer)]) {
      expect(file).toContain(secret)
      expect(out).not.toContain(secret)
    }
    expect(out).not.toMatch(/https?:|#/)
  })

  it('reads a room that lets in anyone with its link the same way', async () => {
    const relay = new SimRelay({ replay: true })
    const keeper = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: () => new SimTransport(relay), announceJitterMs: 0 })
    const state = keeper.keeperState!
    await keeper.leave()
    const { out } = await run(['keeper-info', '--state', await stateFile(state)])
    expect(out).toBe(`authority ${getPublicKey(state.inviterSk)}\nroom ${keeper.roomId}\n`)
  })

  it('a state that is not JSON is refused without quoting the file, which holds the keys', async () => {
    const secret = bytesToHex(generateSecretKey())
    const path = await stateFile(`{"v":2,"secret":"${secret}",`)
    const { outcome, out, err } = await run(['keeper-info', '--state', path])
    expect(outcome).toBe('exit 2')
    expect(out).toBe('')
    expect(err).toContain('not valid JSON')
    expect(err).not.toContain(secret.slice(0, 8))
  })

  it('needs --state, and says so', async () => {
    const { outcome, err } = await run(['keeper-info'])
    expect(outcome).toBe('exit 2')
    expect(err).toContain('keeper-info needs --state')
  })
})

describe('create --ask-first', () => {
  const create = (...extra: string[]) => ['create', '--base', BASE, '--name', 'Keeper', '--nsec', bytesToHex(generateSecretKey()), '--relay', 'wss://never.invalid', ...extra]

  it('refuses with no admin, before a lock is taken or a key read', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kithmoot-cli-ask-first-'))
    const path = join(dir, 'room.json')
    const { outcome, err } = await run(create('--ask-first', '--state', path))
    expect(outcome).toBe('exit 2')
    expect(err).toContain('An ask-first room needs at least one --admin to let people in.')
    expect(existsSync(`${path}.lock`)).toBe(false)
    vi.restoreAllMocks()
    vi.stubEnv('KITHMOOT_ASK_FIRST', '1')
    const env = await run(create('--state', path))
    expect(env.outcome).toBe('exit 2')
    expect(env.err).toContain('at least one --admin')
  })

  it('refuses a room that already lets in anyone with its link', async () => {
    const relay = new SimRelay({ replay: true })
    const keeper = await RoomAgent.create({ base: BASE, name: 'Keeper', relays: ['wss://sim'], transport: () => new SimTransport(relay), announceJitterMs: 0 })
    const path = await stateFile(keeper.keeperState!)
    await keeper.leave()
    const { outcome, err } = await run(create('--ask-first', '--admin', localIdentity(generateSecretKey()).pubkey, '--state', path))
    expect(outcome).toBe('exit 2')
    expect(err).toContain('This room lets in anyone with its link. Recreate it, or wait for the switch (P7).')
  })

  it('refuses a stored ask-first room with no admin, flag or no flag', async () => {
    const path = await stateFile(await askFirstState())
    const { outcome, err } = await run(create('--state', path))
    expect(outcome).toBe('exit 2')
    expect(err).toContain('at least one --admin')
  })

  it('is for create only, and not with an end time', async () => {
    expect((await run(['join', 'https://example.test/j/#x', '--name', 'Bot', '--ask-first'])).err).toContain('--ask-first is for create')
    vi.restoreAllMocks()
    expect((await run(create('--ask-first', '--admin', localIdentity(generateSecretKey()).pubkey, '--ends', '2099-01-01'))).err).toContain('conference room')
  })

  it('join --wait takes minutes, above 0', async () => {
    for (const bad of ['0', '-1', 'soon']) {
      vi.restoreAllMocks()
      const { outcome, err } = await run(['join', 'https://example.test/j/#x', '--name', 'Bot', `--wait=${bad}`])
      expect(outcome).toBe('exit 2')
      expect(err).toContain('--wait must be a number of minutes')
    }
  })
})
