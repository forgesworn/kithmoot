// Synthetic stage only. Keep raw samples and absolute clocks out of reports.
const stages = ['capture', 'sent', 'entered', 'left', 'received', 'submitted', 'decoded']

// These cross-point durations require a single host.
export function flightSummary(source, operator, listener) {
  const relay = new Map(operator.rows), receiver = new Map(listener.rows)
  const points = stages
  const segments = ['captureToSend', 'sendToOperator', 'inOperator', 'operatorToBrowser', 'browserToDecode', 'inDecoder']
  const values = Object.fromEntries([...segments, 'captureToBrowser', 'captureToDecode'].map(key => [key, []]))
  let invalid = 0, complete = 0
  for (const [sequence, sent] of source.rows) {
    const row = { ...sent, ...relay.get(sequence), ...receiver.get(sequence) }
    // Allow sub-millisecond clock coarsening on the same machine. Reject
    // reversed times rather than attributing an impossible delay to a leg.
    const present = points.map(key => row[key]).filter(Number.isFinite)
    const backwards = present.some((at, i) => i && at < present[i - 1] - 1)
    if (backwards) { invalid++; continue }
    if (present.length === points.length) complete++
    for (const [i, key] of segments.entries()) {
      const duration = row[points[i + 1]] - row[points[i]]
      if (Number.isFinite(duration)) values[key].push(Math.max(0, duration))
    }
    if (Number.isFinite(row.received)) values.captureToBrowser.push(Math.max(0, row.received - row.capture))
    if (Number.isFinite(row.decoded)) values.captureToDecode.push(Math.max(0, row.decoded - row.capture))
  }
  const probes = [source, operator, listener]
  const shifted = probes.some(p => !Number.isFinite(p.clockShiftMs) || p.clockShiftMs > 5)
  return {
    sent: source.rows.length, complete, invalid, shifted, truncated: probes.some(p => p.overflow),
    milliseconds: shifted ? null : Object.fromEntries(Object.entries(values).map(([name, series]) => {
      series.sort((a, b) => a - b)
      const percentile = p => series.length ? Math.round(series[Math.ceil(series.length * p) - 1] * 10) / 10 : null
      return [name, { samples: series.length, median: percentile(.5), p95: percentile(.95), max: percentile(1),
        over200ms: series.filter(ms => ms > 200).length }]
    })),
  }
}

// Match the same two audio frames at each observation point. Each interval
// uses a single clock. Never subtract timestamps from different machines.
export function continuitySummary(source, operator, listener) {
  const probes = [source, source, operator, operator, listener, listener, listener]
  const events = stages.map((name, i) => probes[i].rows
    .filter(([, row]) => Number.isFinite(row[name]))
    .map(([seq, row]) => [seq, row[name]])
    .sort((a, b) => a[1] - b[1] || a[0] - b[0]))
  const intervals = events.map(rows => {
    const pairs = new Map()
    let max = 0, over150 = 0
    const pauses = []
    for (let i = 1; i < rows.length; i++) {
      const [prev, before] = rows[i - 1], [seq, after] = rows[i]
      const gap = after - before
      max = Math.max(max, gap)
      if (gap > 80) pauses.push(after)
      if (gap > 150) over150++
      // A packet reordered or missing at any stage makes attribution
      // ambiguous even if the two endpoint timestamps are available.
      if (seq === prev + 1) pairs.set(seq, gap)
    }
    // Time between the ends of successive pauses, on this clock only.
    const periods = pauses.slice(1).map((at, i) => at - pauses[i]).sort((a, b) => a - b)
    const median = periods.length < 2 ? null : (periods[Math.floor((periods.length - 1) / 2)] + periods[Math.floor(periods.length / 2)]) / 2
    return { pairs, stats: { samples: rows.length, maxMs: rows.length < 2 ? null : Math.round(max * 10) / 10,
      over80: pauses.length, over150, medianRepeatOver80Ms: median === null ? null : Math.round(median * 10) / 10 } }
  })
  const decoded = events.at(-1)
  function interruptions(threshold) {
    const firstObserved = Object.fromEntries(stages.map(name => [name, 0]))
    let unmatched = 0
    for (let i = 1; i < decoded.length; i++) {
      const [seq, at] = decoded[i]
      if (at - decoded[i - 1][1] <= threshold) continue
      if (!intervals.every(({ pairs }) => pairs.has(seq))) { unmatched++; continue }
      // If a pause closes and later reappears, count the start of the
      // uninterrupted sequence of gaps that reached decoder output.
      let start = stages.length - 1
      while (start && intervals[start - 1].pairs.get(seq) > threshold) start--
      firstObserved[stages[start]]++
    }
    return { firstObserved, unmatched }
  }
  return {
    complete: decoded.filter(([seq]) => intervals.every(({ pairs }) => pairs.has(seq))).length,
    truncated: probes.some(probe => probe.overflow),
    intervals: Object.fromEntries(stages.map((name, i) => [name, intervals[i].stats])),
    decodedOver80: interruptions(80), decodedOver150: interruptions(150),
  }
}
