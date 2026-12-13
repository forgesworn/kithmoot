// Synthetic packets from a single same-host stage only. Reduce in memory,
// never copy raw samples or absolute clocks into the results file.
export function flightSummary(source, operator, listener) {
  const relay = new Map(operator.rows), receiver = new Map(listener.rows)
  const points = ['capture', 'sent', 'entered', 'left', 'received', 'submitted', 'decoded']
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
