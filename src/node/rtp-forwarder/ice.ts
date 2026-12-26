/** Werift 0.24.4 only. Its ICE agent drops the selected pair as soon as a
 * restart begins, so it cannot send again until the other side has applied
 * the answer and new checks finish. A relay login lasts five minutes, so
 * each person would lose sound every few minutes. RFC 8445 section 9 lets
 * data continue on the pair already in use.
 *
 * It also lets a check that still uses the previous credentials nominate a
 * pair in the new generation. That pair stops working 30 seconds later.
 *
 * And it stops asking about a pair after a second and a half. If the other
 * side picks that pair just before then, werift notes it, gives up, and asks
 * again only at the other side's next keepalive, seconds later.
 *
 * And it answers anybody who knows its password. During a renewal the member's
 * browser asks about the forwarder's old address from its new one, before the
 * offer is even here. An answer makes the browser stop looking for new routes.
 * If the network it prefers was slower to get one, it then stays on the old
 * route there, whose login is about to end, and the renewal fails.
 *
 * All four are corrected here on one connection, without changing the library.
 * [assertWerift] refuses any other version. */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const VERSION = '0.24.4'
/** A restart completes in a round trip or two, but the member may get its
 * answer late and sends on the pair in use until then. Inside the 30 seconds
 * of consent that the pair still has: its last check was up to 6 before. */
const HOLD_MS = 20_000
/** Werift's own numbers for a pair being asked about, and one that failed. */
const ASKING = 2, FAILED = 4

export interface IceCandidate { type: string; port: number; ufrag?: string }
export interface IceProtocol {
  turn?: unknown
  localCandidate?: IceCandidate
  sendData(data: Buffer, address: unknown): Promise<void>
  close(): Promise<void>
}
interface IcePair {
  protocol: IceProtocol; localCandidate: IceCandidate; remoteCandidate: IceCandidate; remoteAddr: unknown
  state?: number
  handle?: { awaitable: Promise<unknown> }
}
/** The parts of werift's agent that this file replaces or reads. */
export interface IceConnection {
  nominated?: IcePair
  state: string
  localUsername: string
  remoteUsername: string
  localCandidates: IceCandidate[]
  protocols: IceProtocol[]
  checkList: IcePair[]
  options: { forceTurn?: boolean; turnTransport?: string; turnUsername?: string; turnPassword?: string
    filterStunResponse?(message: { getAttributeValue(name: string): unknown }, address: unknown, protocol: unknown): boolean }
  turnServer?: readonly [string, number]
  restart(): Promise<void>
  resetNominatedPair(): void
  send(data: Buffer): Promise<void>
  checkIncoming(message: { getAttributeValue(name: string): unknown }, address: unknown, protocol: unknown): void
  checkStart(pair: IcePair): NonNullable<IcePair['handle']>
  canSendApplicationData(): boolean
  onData: { subscribe(run: () => void): unknown }
}

let checked = false
export function assertWerift(): void {
  if (checked) return
  // The package does not export its manifest. Walk up from its entry point.
  let directory = dirname(createRequire(import.meta.url).resolve('werift')), manifest: { name?: string; version?: string } = {}
  for (let i = 0; i < 6 && manifest.name !== 'werift'; i++, directory = dirname(directory)) {
    try { manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) } catch { /* keep looking */ }
  }
  if (manifest.name !== 'werift' || manifest.version !== VERSION) throw Error('The call forwarder needs werift ' + VERSION)
  checked = true
}

export interface KeptRoute {
  /** Close a superseded relay allocation once the held pair is released. */
  closeAfter(protocol: IceProtocol): boolean
  release(): void
  readonly holding: boolean
  /** Packets sent on a held pair, old-credential checks ignored, pairs asked
   * about again, and checks left unanswered because nobody agreed to them. */
  readonly counts: Readonly<{ held: number; stale: number; again: number; early: number }>
}

/** Call once, before the connection has a selected pair. Nothing is sent on
 * a pair until both ends are seen to be relays. `refuse` must close it. */
export function keepRoute(connection: IceConnection, refuse: () => void): KeptRoute {
  assertWerift()
  const { restart, resetNominatedPair, send, checkIncoming, canSendApplicationData } = connection
  if (![restart, resetNominatedPair, send, checkIncoming, canSendApplicationData, connection.checkStart].every(f => typeof f === 'function') || connection.nominated)
    throw Error('Unexpected ICE connection')
  let held: { pair: IcePair; timer: ReturnType<typeof setTimeout>; close?: () => Promise<void> } | undefined
  let proven: IcePair | undefined, refused = false
  const counts = { held: 0, stale: 0, again: 0, early: 0 }, waiting = new Set<IcePair>()
  // Both names of each description that was exchanged, ours first. Old ones
  // stay: the route in use is still asked about by them.
  const agreed = new Set<string>(), agree = () => { if (connection.remoteUsername) agreed.add(connection.localUsername + ':' + connection.remoteUsername) }
  const filter = connection.options.filterStunResponse
  connection.options.filterStunResponse = (message, address, protocol) => {
    agree()
    if (agreed.has(String(message.getAttributeValue('USERNAME')))) return filter?.(message, address, protocol) ?? true
    counts.early++
    return false
  }
  function release(): void {
    if (!held) return
    clearTimeout(held.timer)
    const { close } = held
    held = undefined
    void close?.().catch(() => {})
  }
  function hold(): void {
    const pair = connection.nominated
    // Only a pair that already carried traffic between two relays.
    if (!pair || pair !== proven || !connection.canSendApplicationData()) return
    release()
    held = { pair, timer: setTimeout(release, HOLD_MS) }
    held.timer.unref()
  }
  connection.restart = function () { agree(); hold(); return restart.call(this) }
  connection.resetNominatedPair = function () { hold(); return resetNominatedPair.call(this) }
  // Werift has already answered the check. Do not select a route from it.
  connection.checkIncoming = function (message, address, protocol) {
    if (String(message.getAttributeValue('USERNAME')).split(':')[0] !== this.localUsername) { counts.stale++; return }
    checkIncoming.call(this, message, address, protocol)
    // The other side can use this pair. If our own question about it is about
    // to run out, ask once more then instead of at its next keepalive.
    const name = this.localUsername, [host, port] = address as [string, number]
    const pair = this.checkList.find(p => p.protocol === protocol && String(p.remoteAddr) === `${host},${port}`)
    if (pair?.state !== ASKING || !pair.handle || waiting.has(pair)) return
    waiting.add(pair)
    void pair.handle.awaitable.catch(() => {}).then(() => {
      waiting.delete(pair)
      if (pair.state !== FAILED || this.nominated || this.localUsername !== name || this.state === 'closed' || !this.checkList.includes(pair)) return
      counts.again++
      pair.handle = this.checkStart(pair)
    })
  }
  connection.send = async data => {
    if (refused) return
    if (connection.canSendApplicationData()) {
      const pair = connection.nominated!
      if (pair !== proven) {
        if (pair.localCandidate.type !== 'relay' || pair.remoteCandidate.type !== 'relay') { refused = true; release(); return refuse() }
        proven = pair
      }
      release()
      return send(data)
    }
    if (!held) return
    if (connection.state === 'closed' || connection.state === 'failed') return release()
    counts.held++
    await held.pair.protocol.sendData(data, held.pair.remoteAddr)
  }
  return {
    release, counts, get holding() { return !!held },
    closeAfter(protocol) {
      if (held?.pair.protocol !== protocol) return false
      held.close = () => protocol.close()
      return true
    },
  }
}

/** Give the next restart a new relay login. Werift offers its earlier TURN
 * clients again, so take the old one out and let it gather afresh. Returns a
 * check that the new allocation, and only that, is on offer. */
export async function replaceLogin(restart: () => void, connection: IceConnection, kept: KeptRoute,
  login: { username: string; credential: string }): Promise<() => void> {
  const { options, protocols } = connection, [old] = protocols
  const expires = (user: string) => Number(user.split(':')[0])
  if (!options.forceTurn || !options.turnUsername || protocols.length !== 1 || !old?.turn || old.localCandidate?.type !== 'relay'
    || login.username === options.turnUsername || !(expires(login.username) >= expires(options.turnUsername))) throw Error('Unexpected relay login')
  const port = old.localCandidate.port
  restart()
  protocols.shift()
  if (!kept.closeAfter(old)) await old.close()
  options.turnUsername = login.username
  options.turnPassword = login.credential
  return () => {
    const [candidate] = connection.localCandidates
    if (connection.localCandidates.length !== 1 || protocols.length !== 1 || candidate !== protocols[0]!.localCandidate
      || candidate!.type !== 'relay' || candidate!.port === port || candidate!.ufrag !== connection.localUsername) throw Error('Missing replacement relay')
  }
}
