/** Loaded into a disposable forwarder process before anything else. When a
 * person comes back to a camera after two seconds, it looks to the forwarder
 * as if many minutes had passed: 20,000 packets, then 45,536 more, in turn.
 * The first takes the numbers past 65,535 and round again. Every such return
 * is written to the file named in this module's address. */
import { appendFileSync } from 'node:fs'
import { Numbers } from '../dist/src/node/rtp-forwarder/numbers.js'

const AWAY_MS = 2000, START = 55_000, UNSEEN = [20_000, 45_536]
const file = new URL(import.meta.url).searchParams.get('file')
const seen = new WeakMap(), { next } = Numbers.prototype
Numbers.prototype.next = function (sequence) {
  const now = performance.now(), one = seen.get(this) ?? { shift: START - sequence, at: now, times: 0 }
  seen.set(this, one)
  if (now - one.at > AWAY_MS) {
    const unseen = UNSEEN[one.times++ % UNSEEN.length]
    one.shift += unseen
    appendFileSync(file, JSON.stringify({ unseen, to: (sequence + one.shift) & 0xffff }) + '\n')
  }
  one.at = now
  return next.call(this, (sequence + one.shift) & 0xffff)
}
