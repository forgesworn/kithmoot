// The call gate's record: what deploy/call-gate.mjs writes after a run and what
// deploy/deploy.sh checks before it ships a commit (#1283).
//
// A record holds a fixed list of fields and nothing else: the commit, the
// verdict per scenario and workload, anonymous device numbers, counts, the host's
// platform, CPU count and load, the browser version and times. Never room links,
// keys, chat, addresses, candidates, host or user names, paths or raw samples:
// the full per-sample reports stay in the local, ignored run directory.

import { faultOf, pausesDuring } from './call-gate-fault.mjs'

export const RECORD_FORMAT = 'kithmoot.call-gate.v1'

/** Why a deploy went out without a passing gate. Categories, not free text,
 * because the reason is copied to the server with the release. */
export const SKIP_CATEGORIES = Object.freeze({
  unavailable: 'no suitable host could run the gate',
  defect: 'the gate failed for a fault in the gate itself, tracked in an issue',
})

const MAX_FAILURES = 50

/** How long a call has to adapt after the relay cuts a device's uplink. Over 80 runs with
 * video on the M4, listeners lost 6% to 14% of that device's audio in the first two seconds
 * and were back near the injected 1% by eight. The scored window starts after it, for those devices only. */
export const SETTLE_SECONDS = 8

/** The fixed scenarios. Every one must pass for a commit to ship. */
export const SCENARIOS = Object.freeze([
  {
    name: 'direct',
    description: '7 devices on a direct call',
    workloads: ['audio', 'video', 'share'], impaired: [], relay: null, env: {},
  },
  {
    name: 'constrained',
    description: 'devices 2 and 3 relayed at 1000 kbit/s with 1% loss; device 5 main thread slowed 6x',
    workloads: ['audio', 'video', 'share'], impaired: [2, 3, 5],
    relay: { devices: '2,3', shape: 'd2=1000:50:1,d3=1000:50:1' },
    env: { PERF_STARVE_DEVICES: '5', PERF_STARVE_MODE: 'cdp' },
  },
  {
    name: 'relayed',
    description: 'every device relayed; devices 2 and 3 at 1000 kbit/s with 1% loss; device 5 main thread slowed 6x',
    workloads: ['audio', 'video', 'share'], impaired: [2, 3, 5],
    relay: { devices: 'all', shape: 'd2=1000:50:1,d3=1000:50:1' },
    env: { PERF_STARVE_DEVICES: '5', PERF_STARVE_MODE: 'cdp' },
  },
  {
    name: 'moderated',
    description: '2 speakers and 5 listeners; both speakers share; the last listener joins late',
    workloads: ['share'], impaired: [], relay: null,
    env: { PERF_SPEAKERS: '2', PERF_SHARES: '2', PERF_LATE_JOIN: '1' },
  },
])

/** The devices whose uplink a scenario cuts, read from the shape it gives the relay. */
export const cutDevices = scenario => (scenario.relay?.shape ?? '').split(',').filter(Boolean).map(rule => Number(/^d(\d+)=/.exec(rule)[1]))

/** The devices whose calls a scenario sends through the relay: 'all', or a list. */
export const relayedDevices = scenario => scenario.relay?.devices === 'all' ? 'all' : (scenario.relay?.devices ?? '').split(',').filter(Boolean).map(Number)

const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null
const device = value => Number.isSafeInteger(value) && value > 0 && value <= 64 ? value : null
const text = (value, length = 120) => typeof value === 'string' ? value.slice(0, length) : null
const loads = value => Array.isArray(value) ? value.slice(0, 3).map(n => Math.round(Number(n) * 100) / 100) : null

/** One workload's verdict from its collector report, copied field by field. `relay` is
 * the relay's own stats, and which devices used it. */
export function workloadResult(kind, report, relay = { stats: undefined, devices: [] }) {
  const gate = report?.gate
  const pauses = pausesDuring(relay.stats, report)
  const failures = Array.isArray(gate?.failures) ? gate.failures : []
  return {
    kind,
    pass: gate?.pass === true && report?.failure === null,
    failure: report ? text(report.failure, 60) : 'NoReport',
    // Why it failed: 'test-relay' or 'recorder' for the test's own fault, else 'unexplained'. None of them is a pass.
    fault: faultOf(report, relay.devices, pauses),
    relayPauses: { count: pauses.length, longestMs: count(Math.max(0, ...pauses.map(p => p.ms))) },
    expectedPairs: count(gate?.expectedPairs),
    failures: failures.slice(0, MAX_FAILURES).map(f => ({
      sender: device(f.sender), receiver: device(f.receiver), kind: text(f.kind, 20), detail: text(f.detail),
    })),
    moreFailures: Math.max(0, failures.length - MAX_FAILURES),
    measuredMs: count(report?.measurementElapsedMs),
    // Markers lost while cut links settled. They pass, one per pair, so the record says how many there were.
    settling: report?.settling ? {
      seconds: count(report.settling.seconds),
      missing: count((report.listening?.receivers ?? []).flatMap(r => r.sources).reduce((sum, s) => sum + (s.settlingMissing ?? 0), 0)),
    } : null,
    offLoopback: report?.offLoopback ? {
      requests: count(report.offLoopback.requests), sockets: count(report.offLoopback.sockets),
      iceServers: count(report.offLoopback.iceServers), probes: count(report.offLoopback.probes), clients: count(report.offLoopback.clients),
    } : null,
    loadAverageAtStart: loads(report?.host?.loadAverageAtStart),
    loadAverageAtEnd: loads(report?.loadAverageAtEnd),
  }
}

export function scenarioResult(scenario, exitCode, reports, relayStats) {
  const relay = { stats: relayStats, devices: relayedDevices(scenario) }
  const workloads = scenario.workloads.map(kind => workloadResult(kind, reports.find(r => r?.workload?.kind === kind), relay))
  return {
    name: scenario.name, description: scenario.description, impaired: [...scenario.impaired],
    exitCode: Number.isInteger(exitCode) ? exitCode : null,
    pass: exitCode === 0 && workloads.every(w => w.pass),
    workloads,
  }
}

export function buildRecord({ commit, tree, startedAt, endedAt, host, browser, scenarios }) {
  return {
    format: RECORD_FORMAT,
    commit, tree, startedAt, endedAt,
    host: {
      platform: text(host.platform, 20), release: text(host.release, 40), architecture: text(host.architecture, 20),
      cpus: count(host.cpus), loadAverageAtStart: loads(host.loadAverageAtStart), loadAverageAtEnd: loads(host.loadAverageAtEnd),
    },
    browser: text(browser, 40),
    evidence: 'synthetic browser clients on one host; not physical devices',
    pass: scenarios.length === SCENARIOS.length && scenarios.every(s => s.pass),
    scenarios,
  }
}

/** Whether every failure in a run was the test's own: worth a rerun on a quieter machine, never a pass. */
export const onlyTestFaults = scenarios => scenarios.some(s => !s.pass) && scenarios.filter(s => !s.pass).every(s =>
  s.workloads.some(w => !w.pass) && s.workloads.every(w => w.pass || w.fault === 'test-relay' || w.fault === 'recorder'))

/** Whether `record` lets `commit` ship. Every fixed scenario must be present and pass. */
export function checkRecord(record, commit) {
  if (!record || typeof record !== 'object') return { ok: false, reason: 'no call gate record for this commit' }
  if (record.format !== RECORD_FORMAT) return { ok: false, reason: `unknown record format ${String(record.format)}` }
  if (record.commit !== commit) return { ok: false, reason: 'the record is for a different commit' }
  const names = new Set((record.scenarios ?? []).filter(s => s?.pass === true).map(s => s.name))
  const missing = SCENARIOS.filter(s => !names.has(s.name)).map(s => s.name)
  if (record.pass !== true || missing.length) {
    return { ok: false, reason: `the call gate did not pass${missing.length ? `: ${missing.join(', ')}` : ''}` }
  }
  return { ok: true, reason: `passed at ${record.endedAt}` }
}

export function skipRecord(commit, category, at) {
  if (!Object.hasOwn(SKIP_CATEGORIES, category)) {
    throw new Error(`--without-call-gate takes ${Object.keys(SKIP_CATEGORIES).join(' or ')}`)
  }
  return { format: RECORD_FORMAT, commit, pass: false, skipped: category, reason: SKIP_CATEGORIES[category], at }
}
