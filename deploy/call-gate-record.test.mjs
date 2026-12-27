import { describe, expect, it } from 'vitest'
import { RECORD_FORMAT, SCENARIOS, buildRecord, checkRecord, cutDevices, onlyTestFaults, relayedDevices, scenarioResult, skipRecord, workloadResult } from './call-gate-record.mjs'

const commit = 'a'.repeat(40)
const report = (kind, gate = { pass: true, expectedPairs: 42, failures: [] }, extra = {}) => ({
  workload: { kind }, failure: null, gate, offLoopback: { requests: 0, sockets: 0, iceServers: 0, probes: 7, clients: 7, url: 'https://example.invalid/' }, measurementElapsedMs: 30_000,
  host: { loadAverageAtStart: [3.21, 2, 1], hostname: 'example-host' }, loadAverageAtEnd: [4, 3, 2],
  source: commit, samples: [{ secret: 'raw' }], joins: [{ stage: 'call' }], ...extra,
})
const passing = () => SCENARIOS.map(scenario => scenarioResult(scenario, 0, scenario.workloads.map(kind => report(kind))))
const record = (scenarios = passing()) => buildRecord({
  commit, tree: 'b'.repeat(40), startedAt: '2026-12-15T14:00:00.000Z', endedAt: '2026-12-15T14:12:00.000Z',
  host: { platform: 'darwin', release: '23.6.0', architecture: 'arm64', cpus: 16, loadAverageAtStart: [1, 2, 3], loadAverageAtEnd: [2, 3, 4], hostname: 'example-host', home: '/Users/someone' },
  browser: '149.0.7827.2', scenarios,
})

describe('call gate record', () => {
  it('passes a commit only when every fixed scenario passed', () => {
    expect(checkRecord(record(), commit)).toEqual({ ok: true, reason: 'passed at 2026-12-15T14:12:00.000Z' })
    const scenarios = passing()
    scenarios[1] = scenarioResult(SCENARIOS[1], 1, SCENARIOS[1].workloads.map(kind => report(kind, kind === 'video'
      ? { pass: false, expectedPairs: 42, failures: [{ sender: 2, receiver: 4, kind: 'loss', detail: '9.1% lost' }] } : undefined)))
    expect(checkRecord(record(scenarios), commit)).toEqual({ ok: false, reason: 'the call gate did not pass: constrained' })
    expect(checkRecord(record(passing().slice(0, 3)), commit)).toEqual({ ok: false, reason: 'the call gate did not pass: moderated' })
    expect(checkRecord({ ...record(), pass: true, scenarios: passing().slice(0, 3) }, commit).ok).toBe(false)
  })

  it('refuses a record for another commit, another format or none', () => {
    expect(checkRecord(record(), 'c'.repeat(40))).toEqual({ ok: false, reason: 'the record is for a different commit' })
    expect(checkRecord({ ...record(), format: 'other' }, commit).ok).toBe(false)
    expect(checkRecord(undefined, commit)).toEqual({ ok: false, reason: 'no call gate record for this commit' })
  })

  it('fails a scenario whose collector failed, or that left no verdict for a workload', () => {
    const [direct] = SCENARIOS
    expect(scenarioResult(direct, 1, direct.workloads.map(kind => report(kind))).pass).toBe(false)
    const missing = scenarioResult(direct, 0, [report('audio'), report('video')])
    expect(missing.pass).toBe(false)
    expect(missing.workloads[2]).toMatchObject({ kind: 'share', pass: false, failure: 'NoReport' })
    expect(workloadResult('audio', report('audio', null, { failure: 'Error' }))).toMatchObject({ pass: false, failure: 'Error' })
  })

  it('keeps only the fixed fields: no samples, host names, paths or extra text', () => {
    const scenarios = passing()
    const text = JSON.stringify(record(scenarios))
    for (const leak of ['example-host', '/Users/someone', '"raw"', '"joins"', '"samples"', '"source"', 'example.invalid']) expect(text).not.toContain(leak)
    expect(Object.keys(record())).toEqual(['format', 'commit', 'tree', 'startedAt', 'endedAt', 'host', 'browser', 'evidence', 'pass', 'scenarios'])
    const long = workloadResult('audio', report('audio', {
      pass: false, expectedPairs: 42,
      failures: Array.from({ length: 60 }, (_, i) => ({ sender: 1, receiver: 2, kind: 'loss', detail: `${i} ${'x'.repeat(500)}`, room: 'secret' })),
    }))
    expect(long.failures).toHaveLength(50)
    expect(long.moreFailures).toBe(10)
    expect(long.failures[0].detail.length).toBeLessThanOrEqual(120)
    expect(JSON.stringify(long)).not.toContain('secret')
  })

  it('lets only the devices whose uplink is cut settle, and records what they lost', () => {
    expect(SCENARIOS.map(scenario => [scenario.name, cutDevices(scenario)])).toEqual([
      ['direct', []], ['constrained', [2, 3]], ['relayed', [2, 3]], ['moderated', []],
    ])
    const settled = report('share', undefined, {
      settling: { seconds: 8, devices: [2, 3] },
      listening: { receivers: [{ sources: [{ settlingMissing: 1 }, { settlingMissing: 0 }] }, { sources: [{ settlingMissing: null }, { settlingMissing: 1 }] }] },
    })
    expect(workloadResult('share', settled).settling).toEqual({ seconds: 8, missing: 2 })
    expect(workloadResult('share', report('share')).settling).toBeNull()
  })

  it('says when only the test failed, and still refuses to ship', () => {
    const [, constrained] = SCENARIOS
    const at = '2026-12-15T14:05:00.000Z'
    const lost = report('video', { pass: false, expectedPairs: 42, failures: [{ sender: 3, receiver: 1, kind: 'missing', detail: '1 of 19 markers missing' }] }, {
      failure: 'Error', measurementStartedAt: at, listening: { receivers: [{ device: 1, presentation: 'call', sources: [{ source: 3, missedAtMs: [20_775] }] }] },
    })
    const run = (video, stats) => {
      const scenarios = passing()
      scenarios[1] = scenarioResult(constrained, 1, [report('audio'), video, report('share')], stats)
      return { video: scenarios[1].workloads[1], only: onlyTestFaults(scenarios), ships: checkRecord(record(scenarios), commit).ok }
    }
    const paused = { pauses: [{ at: Date.parse(at) + 20_800, ms: 300 }] }
    expect(run(lost, paused)).toMatchObject({ video: { pass: false, fault: 'test-relay', relayPauses: { count: 1, longestMs: 300 } }, only: true, ships: false })
    expect(run(lost)).toMatchObject({ video: { fault: 'unexplained', relayPauses: { count: 0, longestMs: 0 } }, only: false, ships: false })
    expect(run(report('video', null, { failure: 'RecorderFault' }))).toMatchObject({ video: { fault: 'recorder' }, only: true, ships: false })
    expect(run(undefined)).toMatchObject({ video: { failure: 'NoReport', fault: 'unexplained' }, only: false, ships: false })
    expect(onlyTestFaults(passing())).toBe(false)
    expect(onlyTestFaults([scenarioResult(constrained, 1, constrained.workloads.map(kind => report(kind)))])).toBe(false)
    expect(SCENARIOS.map(relayedDevices)).toEqual([[], [2, 3], 'all', []])
  })

  it('records a deploy without the gate by category only', () => {
    expect(skipRecord(commit, 'unavailable', '2026-12-15T14:00:00.000Z')).toEqual({
      format: RECORD_FORMAT, commit, pass: false, skipped: 'unavailable',
      reason: 'no suitable host could run the gate', at: '2026-12-15T14:00:00.000Z',
    })
    expect(() => skipRecord(commit, 'in a hurry', 'now')).toThrow('--without-call-gate takes unavailable or defect')
  })
})
