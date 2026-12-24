// One bounded pre-gallery interval. All values are from generated media.
// Pair by approved slot order only. No SDP, identifiers, audio or ICE addresses.
import { strict as assert } from 'node:assert'

function distribution(values) {
  assert(values.length && values.every(Number.isFinite), 'Missing audio observation')
  const sorted = [...values].sort((a, b) => a - b)
  const pick = p => Math.round(sorted[Math.ceil(p * sorted.length) - 1] * 10) / 10
  return { min: Math.round(sorted[0] * 10) / 10, median: pick(.5), p95: pick(.95), max: pick(1) }
}

function counter(n) {
  assert(Number.isSafeInteger(n) && n >= 0, 'Missing or regressed audio counter')
  return n
}

export function audioWindow(slots, clients, operator) {
  const { states, elapsedMs, workers } = operator
  const count = clients.length
  assert(count >= 3 && count <= 32 && states.length === slots.length && Number.isFinite(elapsedMs) && elapsedMs > 0)
  for (const c of clients) {
    assert(Number.isFinite(c.workerMs) && c.workerMs > 0 && c.tracks.length === slots.length)
    for (const key of ['sealMs', 'openMs', 'videoMs']) counter(c[key])
  }
  const sources = [], paths = []
  let hidden = 0
  for (const [i, { owner, video, screen }] of slots.entries()) {
    assert(Number.isInteger(owner) && owner >= 0 && owner < count)
    const state = states[i]
    assert.equal(state.copies.length, count)
    if (video) {
      if (!screen) for (const copies of state.copies) hidden += counter(copies)
      continue
    }
    const sender = clients[owner].tracks[i]
    assert(sender.local === true && Number.isFinite(sender.ms) && sender.ms > 0 && counter(sender.rejected) === 0)
    const sent = counter(sender.packets) * 1000 / sender.ms
    const entered = counter(state.input) * 1000 / elapsedMs
    sources.push({ sent, entered, signed: counter(sender.frames) * 1000 / sender.ms })
    for (const [client, info] of clients.entries()) {
      const forwarded = counter(state.copies[client])
      if (owner === client) { assert.equal(forwarded, 0); continue }
      const row = info.tracks[i]
      assert(row && row.local === false && Number.isFinite(row.ms) && row.ms > 0 && typeof row.audible === 'boolean')
      assert(Number.isSafeInteger(row.lost))
      assert(counter(row.concealed) <= counter(row.samples))
      assert(counter(row.quiet) <= counter(row.rendered))
      const perSecond = n => counter(n) * 1000 / row.ms
      paths.push({
        screen, client, forwarded: forwarded * 1000 / elapsedMs,
        received: perSecond(row.packets), accepted: perSecond(row.frames),
        lost: row.lost, discarded: counter(row.discarded), rejected: counter(row.rejected),
        concealed: row.samples ? 100 * row.concealed / row.samples : null,
        rendered: row.rendered / 48, signal: (row.rendered - row.quiet) / 48,
        silentMs: counter(row.longestMs), gapMs: counter(row.gapMs), marker: row.audible,
        emitted: perSecond(row.emitted), jitterMs: row.jitterMs,
      })
    }
  }
  assert.equal(hidden, 0, 'Unrequested camera packet')
  assert.equal(sources.length, count + 2)
  assert.equal(paths.length, (count + 2) * (count - 1))
  assert.equal(paths.filter(row => row.screen).length, 2 * (count - 1))
  const rates = (rows, names) => Object.fromEntries(names.split(' ').map(k => [k, distribution(rows.map(row => row[k]))]))
  const misses = paths.filter(p => !p.marker)
  const receivers = clients.map((_, i) => paths.filter(p => p.client === i))
  const field = rows => ({
    paths: rows.length,
    noLoss: rows.filter(p => p.lost === 0).length,
    discarded: rows.filter(p => p.discarded > 0).length,
    rejected: rows.reduce((n, p) => n + p.rejected, 0),
    noPlayout: rows.filter(p => p.concealed === null || !p.emitted || !p.signal).length,
    silent: rows.filter(p => !p.signal).length,
    noFrames: rows.filter(p => !p.accepted).length,
    noPackets: rows.filter(p => !p.received).length,
    noForward: rows.filter(p => !p.forwarded).length,
    concealed: rows.every(p => p.concealed === null) ? null :
      distribution(rows.map(p => p.concealed).filter(n => n !== null)),
    over150: rows.filter(p => p.silentMs > 150).length,
    ...rates(rows, 'forwarded received accepted emitted jitterMs gapMs silentMs rendered signal'),
  })
  const missing = rows => rows.filter(p => !p.marker).length
  return {
    clients: count, elapsedMs, hidden, workers: workers.length,
    transport: rates(workers, 'maxToRouterMs maxToWorkerMs maxAgeMs loopMs cpuMs'),
    input: rates(sources, 'signed sent entered'), output: field(paths),
    microphoneMisses: missing(paths.filter(p => !p.screen)), shareMisses: missing(paths.filter(p => p.screen)),
    missing: misses.length ? field(misses) : null, readyListeners: receivers.filter(r => !missing(r)).length,
    byListener: distribution(receivers.map(missing)),
    browser: rates(clients, 'workerMs sealMs openMs videoMs'),
    maxOpenPercent: Math.round(Math.max(...clients.map(c => 100 * c.openMs / c.workerMs))),
  }
}

// Route decisions, enqueue calls and signed relay counters have different
// boundaries. The relay includes both legs, presentation video and control.
export function audioTransport({ states, workers, elapsedMs }, start, end, count) {
  assert(start.stage === 'sound-start' && end.stage === 'sound-end')
  assert(start.allocations === count * 2 && end.allocations === count * 2)
  const ms = counter(end.ms - start.ms)
  assert(ms && counter(elapsedMs))
  const delta = key => counter(counter(end[key]) - counter(start[key]))
  const sum = values => values.reduce((a, b) => a + counter(b), 0)
  const entries = sum(states.map(s => s.input))
  const copies = sum(states.flatMap(s => s.copies))
  const writes = sum(workers.map(w => w.writes))
  const skipped = sum(workers.map(w => w.skipped))
  return { entries, copies, writes, skipped, operatorMs: elapsedMs, relayMs: ms,
    relayPackets: delta('forwardedPackets'), relayDrops: delta('droppedPackets'),
    relayUdpBytes: delta('udpForwardedBytes'), relayStreamBytes: delta('streamForwardedBytes'),
    queueMs: distribution(workers.map(w => w.maxAgeMs)), gcMs: distribution(workers.map(w => w.gcTotalMs)),
    longestGcMs: Math.max(...workers.map(w => counter(w.gcMaxMs))) }
}
