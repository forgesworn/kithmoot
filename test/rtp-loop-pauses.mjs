// Local trial only. Bound the evidence even during a long or overloaded run.
// Record no process names, credentials, network addresses or media.
export function loopPauses(start = performance.now(), now = () => performance.now(), usage = () => process.resourceUsage()) {
  let last = start, previous = usage()
  const gaps = []
  function tick() {
    const at = now(), counters = usage()
    const gap = at - last
    if (gap >= 100) {
      const delta = k => counters[k] - previous[k]
      gaps.push({
        endMs: Math.round(at - start), gapMs: Math.round(gap),
        cpuMs: Math.round((delta('userCPUTime') + delta('systemCPUTime')) / 1000),
        majorFaults: delta('majorPageFault'), preemptions: delta('involuntaryContextSwitches'),
      })
      gaps.sort((a, b) => b.gapMs - a.gapMs)
      if (gaps.length > 12) gaps.pop()
    }
    last = at
    previous = counters
  }
  const timer = setInterval(tick, 25)
  timer.unref()
  let ended = false
  return () => {
    if (ended) return gaps
    ended = true
    clearInterval(timer)
    tick()
    return gaps.sort((a, b) => a.endMs - b.endMs)
  }
}
