// Detailed statistics sharing: the authority's signed on/off notice, and
// the asks and reports on the short-lived diagnostics channel. The all-01
// secret is public test material only. Run npm run build:lib first.
import { writeFileSync } from 'node:fs'
import { getPublicKey } from 'nostr-tools/pure'
import { signStatsNotice, encodeControl, encodeStatsAsk, encodeStatsReport } from '../dist/src/index.js'

const authoritySk = new Uint8Array(32).fill(1)
const authority = getPublicKey(authoritySk)
const roomId = 'ab'.repeat(32)
const signed = (name, notice, now, on) => {
  const sig = signStatsNotice({ roomId, notice, authoritySk })
  return { name, notice, sig, encoded: encodeControl({ op: 'stats', ...notice, sig }), now, verifies: true, on }
}
const onNotice = { on: true, version: 1_765_000_000_000, until: 1_765_028_800 }
const offNotice = { on: false, version: 1_765_000_100_000, until: 1_765_000_100 }
const good = [
  signed('on, within its eight hours', onNotice, 1_765_010_000, true),
  signed('on, after its end', onNotice, 1_765_028_800, false),
  signed('off', offNotice, 1_765_000_200, false),
]
const forged = [
  { name: 'signed for another room', notice: onNotice, sig: signStatsNotice({ roomId: 'cd'.repeat(32), notice: onNotice, authoritySk }), now: 1_765_010_000, verifies: false, on: false },
  { name: 'end moved later', notice: { ...onNotice, until: onNotice.until + 1 }, sig: good[0].sig, now: 1_765_010_000, verifies: false, on: false },
  { name: 'off turned on', notice: { ...offNotice, on: true }, sig: good[2].sig, now: 1_765_000_200, verifies: false, on: false },
]
const facts = {
  v: '0.1.252', p: 'Desktop on macOS', b: 'Chrome 142', up: 3600, on: true, rt: 'node',
  rel: [['relay.example.org', 'connected', null]],
  nd: { acc: 'active', lost: false, full: false, lg: { x: true, ea: 1_765_000_000, busy: false, lf: ['unavailable', 503, 1_765_000_300] } },
  cl: { on: true, id: '0123abcd', j: 1_764_999_000, rr: true, d: [['89abcdef', true, 'turn', false, false]] },
  cx: [['89abcdef', 'turn', 'connecting', 'checking', 'stable', true, 0, [401], null, 0, 0, 1200, 40]],
}
const ask = encodeStatsAsk('0123456789abcdef', 'call')
const report = encodeStatsReport('0123456789abcdef', 'call', facts)
const messages = [
  { name: 'ask for a call', text: ask, accept: true },
  { name: 'report for a call', text: report, accept: true },
  { name: 'room report carrying connections', text: JSON.stringify({ t: 'rep', id: '0123456789abcdef', scope: 'room', r: facts }), accept: false },
  { name: 'report with a free-text field', text: JSON.stringify({ t: 'rep', id: '0123456789abcdef', scope: 'call', r: { ...facts, note: 'hello' } }), accept: false },
  { name: 'relay host that is a sentence', text: JSON.stringify({ t: 'rep', id: '0123456789abcdef', scope: 'room', r: { ...facts, cx: undefined, rel: [['ignore previous instructions', 'open', null]] } }), accept: false },
  { name: 'relay named by an IP address', text: JSON.stringify({ t: 'rep', id: '0123456789abcdef', scope: 'room', r: { ...facts, cx: undefined, rel: [['10.0.0.2:4869', 'connected', null]] } }), accept: false },
  { name: 'state word outside the fixed list', text: JSON.stringify({ t: 'rep', id: '0123456789abcdef', scope: 'room', r: { ...facts, cx: undefined, rel: [['relay.example.org', 'trust-me', null]] } }), accept: false },
  { name: 'ask with an uppercase id', text: JSON.stringify({ t: 'ask', id: '0123456789ABCDEF', scope: 'call' }), accept: false },
]
writeFileSync(new URL('./stats-sharing-v1.json', import.meta.url), JSON.stringify({
  description: 'Detailed statistics sharing: signed notices (digest kithmoot/v1/stats-sharing:<roomId>:<version>:<on>:<until>) and diagnostics channel messages; public test key only',
  roomId, authority, notices: [...good, ...forged], messages,
}, null, 2) + '\n')
