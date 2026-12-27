#!/usr/bin/env node
// call-gate.mjs - the multi-device call test every web deploy waits for (#1283).
//
// Runs the fixed scenarios in deploy/call-gate-record.mjs against this
// checkout's exact commit: seven synthetic browser clients on a direct call,
// then with two capped, lossy uplinks and a slowed device, then all relayed,
// then a moderated call with two shares and a late arrival. Each runs audio,
// video and screen sharing through the collector in
// test/performance-baseline.spec.ts with PERF_GATE=1, which fails when any pair
// that should hear each other cannot (test/performance-gate.ts).
//
// Everything stays on this machine: the app, the Nostr test relay, STUN and the
// TURN relay all listen on loopback, and the clients' other requests are refused.
//
// Usage:
//   node deploy/call-gate.mjs            run every scenario (about 12 minutes);
//                                        writes release/call-gates/<commit>.json, and keeps
//                                        everything it measured in runs/<commit>/<time>/
//                                        Exits 1 when a call failed, 3 when only the test did.
//   node deploy/call-gate.mjs --check    exit 0 only if that record passed and the
//                                        checkout is unchanged (deploy.sh runs this)
//   node deploy/call-gate.mjs --skip-record unavailable|defect
//                                        print the record of a deploy without it
//
// Run it on a quiet machine with room for 14 Chromium renderers; a busy host
// can fail a pair on its own. A red gate says what failed: the relay or the recorder
// this test runs on (rerun when the host is quiet), or something unexplained (find out
// why before another run). Never deploy anyway: see SKIP_CATEGORIES for the only exceptions.
//
// Env: CALL_GATE_PORT (4380; the test relay takes the port 100 above it),
//      CALL_GATE_TURN_PORT (34790), CALL_GATE_SECONDS (30).

import { execFile, execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, mkdirSync, openSync, closeSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { busiest, pausesDuring, quietTogether } from './call-gate-fault.mjs'
import { SCENARIOS, SETTLE_SECONDS, buildRecord, checkRecord, cutDevices, onlyTestFaults, relayedDevices, scenarioResult, skipRecord } from './call-gate-record.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
process.chdir(root)
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const commit = git('rev-parse', 'HEAD')
const changed = git('status', '--porcelain', '--untracked-files=normal').length > 0
const recordPath = path.join('release', 'call-gates', `${commit}.json`)

const [mode, argument] = process.argv.slice(2)
if (mode === '--check') {
  if (changed) {
    console.log('call gate: the checkout has changes; a record describes a commit, not a working tree')
    process.exit(1)
  }
  let record
  try { record = JSON.parse(readFileSync(recordPath, 'utf8')) } catch { record = undefined }
  const { ok, reason } = checkRecord(record, commit)
  console.log(`call gate: ${reason} (${commit.slice(0, 12)})`)
  process.exit(ok ? 0 : 1)
} else if (mode === '--skip-record') {
  try {
    console.log(JSON.stringify(skipRecord(commit, argument, new Date().toISOString())))
  } catch (error) {
    console.error(`call gate: ${error.message}`)
    process.exit(2)
  }
  process.exit(0)
} else if (mode !== undefined) {
  console.error('Usage: node deploy/call-gate.mjs [--check | --skip-record unavailable|defect]')
  process.exit(2)
}

if (changed) {
  console.error('call gate: commit or stash your changes first; the record must describe exactly one commit')
  process.exit(1)
}
const port = Number(process.env.CALL_GATE_PORT ?? 4380)
const turnPort = Number(process.env.CALL_GATE_TURN_PORT ?? 34790)
const seconds = Number(process.env.CALL_GATE_SECONDS ?? 30)
if (![port, port + 100, turnPort].every(p => Number.isInteger(p) && p > 1023 && p < 65536) || !(seconds >= 30 && seconds <= 600)) {
  console.error('call gate: ports must be 1024-65535 and CALL_GATE_SECONDS 30-600')
  process.exit(2)
}

const startedAt = new Date().toISOString()
// A folder for each run: a rerun must never overwrite what a failed one measured.
const runs = path.join('release', 'call-gates', 'runs', commit, startedAt.replaceAll(':', '').replace(/\.\d+/, ''))
mkdirSync(runs, { recursive: true, mode: 0o700 })
const loadAverageAtStart = os.loadavg()
if (loadAverageAtStart[0] > os.cpus().length) {
  console.warn(`call gate: load ${loadAverageAtStart[0].toFixed(1)} on ${os.cpus().length} CPUs; a busy host can fail a pair by itself`)
}

// What else this machine was doing, every four seconds: program names and their CPU, kept
// beside the run and never in the record.
const machine = []
const watch = setInterval(() => execFile('ps', ['-Ao', 'pcpu=,comm='], { maxBuffer: 8 << 20 }, (error, stdout) => {
  if (error) return
  const row = { at: Date.now(), load: os.loadavg()[0], programs: busiest(stdout) }
  machine.push(row)
  appendFileSync(path.join(runs, 'machine.log'), `${new Date(row.at).toISOString().slice(11, 19)} load ${row.load.toFixed(1)} ${row.programs.map(p => `${p.name} ${p.cpu}%`).join(', ')}\n`, { mode: 0o600 })
}), 4_000)
watch.unref()

/** The lines that say why a workload failed, from what this run measured. */
function reasons(result, report, relayed, cut, stats) {
  if (!report || result.pass) return []
  const from = Date.parse(report.measurementStartedAt ?? ''), clock = ms => new Date(from + ms).toISOString().slice(11, 19)
  const pauses = pausesDuring(stats, report), together = quietTogether(report, relayed, cut)
  const lines = {
    'test-relay': ['the test\'s own relay was held up when every one of these was due, so this is not evidence against the call'],
    recorder: ['the test\'s own recorder lost its clock, so this run measured nothing here'],
    unexplained: ['not explained by the test: treat it as a call fault until shown otherwise'],
  }[result.fault]
  for (const p of pauses) lines.push(`the relay paused for ${p.ms} ms at ${clock(p.atMs)}`)
  for (const t of together) lines.push(`all ${t.links} uncut ${t.route === 'relay' ? 'relayed' : 'direct'} links went quiet together for ${t.shortestMs} to ${t.longestMs} ms between ${clock(t.fromMs)} and ${clock(t.toMs)}, with no packets lost`)
  const moment = pauses.length ? from + pauses[0].atMs : together.length ? from + together[0].toMs : NaN
  const near = machine.filter(row => Math.abs(row.at - moment) <= 6_000).sort((a, b) => b.load - a.load)[0]
  if (near?.programs.length) lines.push(`busiest then, at load ${near.load.toFixed(1)}: ${near.programs.map(p => `${p.name} ${p.cpu}%`).join(', ')}`)
  return lines.map(line => `${result.kind}: ${line}`)
}
console.log(`call gate: ${commit.slice(0, 12)}, ${SCENARIOS.length} scenarios, ${seconds} s each workload`)

/** The collector's own environment, with nothing inherited that could change a scenario. */
function scenarioEnv(scenario, relayUrl, gateFile) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(PERF_|E2E_)/.test(key)))
  return {
    ...env,
    E2E_PORT: String(port), E2E_RELAYS: 'local',
    PERF_GATE: '1', PERF_PAIRS: '1', PERF_LISTENING: '1',
    PERF_DEVICES: '7', PERF_LOCAL_BROWSER_PROCESSES: '2', PERF_SECONDS: String(seconds),
    PERF_WORKLOADS: scenario.workloads.join(','), PERF_IMPAIRED_DEVICES: scenario.impaired.join(','),
    ...(relayUrl ? { PERF_TURN_URL: relayUrl, PERF_RELAY_DEVICES: scenario.relay.devices, PERF_SHAPE_GATE: gateFile,
      PERF_SETTLE_DEVICES: cutDevices(scenario).join(','), PERF_SETTLE_SECONDS: String(SETTLE_SECONDS) } : {}),
    ...scenario.env,
  }
}

async function startRelay(scenario, gateFile) {
  writeFileSync(gateFile, '0')
  const relay = spawn(process.execPath, ['test/perf-turn-relay.mjs', '--port', String(turnPort),
    '--stats', path.join(runs, `${scenario.name}.turn.json`), '--gate', gateFile, '--shape', scenario.relay.shape],
  { stdio: ['ignore', 'pipe', 'inherit'] })
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the loopback relay did not start')), 10_000)
    relay.stdout.on('data', chunk => { if (String(chunk).includes('perf turn relay on')) { clearTimeout(timer); resolve() } })
    relay.once('exit', code => { clearTimeout(timer); reject(new Error(`the loopback relay exited (${code})`)) })
  })
  await ready
  return relay
}

function reportsUnder(directory) {
  if (!existsSync(directory)) return []
  return readdirSync(directory, { recursive: true })
    .filter(file => path.basename(file) === 'baseline.json' && path.basename(path.dirname(file)) === 'performance')
    .map(file => { try { return JSON.parse(readFileSync(path.join(directory, file), 'utf8')) } catch { return null } })
}

const results = []
let browser = null
for (const scenario of SCENARIOS) {
  const output = path.join(runs, scenario.name)
  const gateFile = path.join(runs, `${scenario.name}.gate`)
  const log = openSync(path.join(runs, `${scenario.name}.log`), 'w', 0o600)
  let relay
  let exitCode = null
  try {
    relay = scenario.relay ? await startRelay(scenario, gateFile) : undefined
    const collector = spawn('npx', ['playwright', 'test', '-c', 'playwright.performance.config.ts', '--output', output, '--reporter', 'line'], {
      env: scenarioEnv(scenario, relay ? `turn:127.0.0.1:${turnPort}?transport=udp` : undefined, gateFile),
      stdio: ['ignore', log, log],
    })
    ;[exitCode] = await once(collector, 'exit')
  } catch (error) {
    console.error(`call gate: ${scenario.name}: ${error.message}`)
  } finally {
    if (relay && relay.exitCode === null) {
      relay.kill('SIGTERM')
      await once(relay, 'exit')
    }
    closeSync(log)
  }
  const reports = reportsUnder(output)
  browser ??= reports.find(r => r?.browser)?.browser ?? null
  let relayStats
  try { if (scenario.relay) relayStats = JSON.parse(readFileSync(path.join(runs, `${scenario.name}.turn.json`), 'utf8')) } catch { /* No stats, so nothing is excused. */ }
  const result = scenarioResult(scenario, exitCode, reports, relayStats)
  results.push(result)
  const failures = result.workloads.flatMap(w => w.failures.map(f => `${w.kind} ${f.sender ?? '-'}->${f.receiver ?? '-'} ${f.kind} ${f.detail ?? ''}`.trim()))
  const notes = result.workloads.filter(w => !w.pass && !w.failures.length).map(w => `${w.kind}: ${w.failure ?? 'no verdict'}`)
  const settling = result.workloads.filter(w => w.settling?.missing).map(w => `${w.kind}: ${w.settling.missing} markers lost in the ${w.settling.seconds} s after the cut (one allowed per pair)`)
  const why = result.workloads.flatMap(w => reasons(w, reports.find(r => r?.workload?.kind === w.kind), relayedDevices(scenario), cutDevices(scenario), relayStats))
  console.log(`call gate: ${scenario.name} ${result.pass ? 'passed' : 'FAILED'}${[...failures, ...notes, ...settling, ...why].map(line => `\n    ${line}`).join('')}`)
}

const record = buildRecord({
  commit, tree: git('rev-parse', 'HEAD^{tree}'), startedAt, endedAt: new Date().toISOString(),
  host: {
    platform: os.platform(), release: os.release(), architecture: os.arch(), cpus: os.cpus().length,
    loadAverageAtStart, loadAverageAtEnd: os.loadavg(),
  },
  browser, scenarios: results,
})
clearInterval(watch)
for (const file of [recordPath, path.join(runs, 'record.json')]) writeFileSync(file, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 })
const testOnly = onlyTestFaults(results)
console.log(`call gate: ${record.pass ? 'PASSED' : testOnly ? 'FAILED, by the test and not by a call; run it again on a quieter machine' : 'FAILED'}; record in ${recordPath}, run logs in ${runs}`)
process.exit(record.pass ? 0 : testOnly ? 3 : 1)
