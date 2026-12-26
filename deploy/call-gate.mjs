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
//                                        writes release/call-gates/<commit>.json
//   node deploy/call-gate.mjs --check    exit 0 only if that record passed and the
//                                        checkout is unchanged (deploy.sh runs this)
//   node deploy/call-gate.mjs --skip-record unavailable|defect
//                                        print the record of a deploy without it
//
// Run it on a quiet machine with room for 14 Chromium renderers; a busy host
// can fail a pair on its own. A red gate means rerun when the host is quiet or
// fix the call, never deploy anyway: see SKIP_CATEGORIES for the only exceptions.
//
// Env: CALL_GATE_PORT (4380; the test relay takes the port 100 above it),
//      CALL_GATE_TURN_PORT (34790), CALL_GATE_SECONDS (30).

import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, openSync, closeSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SCENARIOS, SETTLE_SECONDS, buildRecord, checkRecord, cutDevices, scenarioResult, skipRecord } from './call-gate-record.mjs'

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

const runs = path.join('release', 'call-gates', 'runs', commit)
mkdirSync(runs, { recursive: true, mode: 0o700 })
const startedAt = new Date().toISOString()
const loadAverageAtStart = os.loadavg()
if (loadAverageAtStart[0] > os.cpus().length) {
  console.warn(`call gate: load ${loadAverageAtStart[0].toFixed(1)} on ${os.cpus().length} CPUs; a busy host can fail a pair by itself`)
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
  const result = scenarioResult(scenario, exitCode, reports)
  results.push(result)
  const failures = result.workloads.flatMap(w => w.failures.map(f => `${w.kind} ${f.sender ?? '-'}->${f.receiver ?? '-'} ${f.kind} ${f.detail ?? ''}`.trim()))
  const notes = result.workloads.filter(w => !w.pass && !w.failures.length).map(w => `${w.kind}: ${w.failure ?? 'no verdict'}`)
  const settling = result.workloads.filter(w => w.settling?.missing).map(w => `${w.kind}: ${w.settling.missing} markers lost in the ${w.settling.seconds} s after the cut (one allowed per pair)`)
  console.log(`call gate: ${scenario.name} ${result.pass ? 'passed' : 'FAILED'}${[...failures, ...notes, ...settling].map(line => `\n    ${line}`).join('')}`)
}

const record = buildRecord({
  commit, tree: git('rev-parse', 'HEAD^{tree}'), startedAt, endedAt: new Date().toISOString(),
  host: {
    platform: os.platform(), release: os.release(), architecture: os.arch(), cpus: os.cpus().length,
    loadAverageAtStart, loadAverageAtEnd: os.loadavg(),
  },
  browser, scenarios: results,
})
writeFileSync(recordPath, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 })
console.log(`call gate: ${record.pass ? 'PASSED' : 'FAILED'}; record in ${recordPath}, run logs in ${runs}`)
process.exit(record.pass ? 0 : 1)
