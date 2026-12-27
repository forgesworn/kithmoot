// Why a workload failed the call gate: the call, or the test around it.
//
// Every relayed call in a run goes through one process on this machine, and every device
// scores what it hears with a recorder in its own page. If either is held up, sounds go
// missing that no call lost. Neither makes the workload pass. They need a rerun on a
// quieter machine, where a sound the call lost needs a fix, so the gate says which it was.
//
// Only a pause the relay timed itself counts as its fault, and only for the sounds due
// during it, on links that use it. Everything else stays 'unexplained': the call is
// suspect until somebody shows otherwise.

/** The shortest pause that can lose or split a marker: the jitter buffer hides less. */
export const PAUSE_MS = 100
/** How long after a marker is due a listener may still be hearing it: its 300 ms and the
 * slowest onset measured on relayed links, 356 ms. */
const HEARD_FOR_MS = 700
/** How long a relay takes to clear what queued behind a pause. */
const CATCH_UP_MS = 500
/** Fewer links than this going quiet together is not the machine. */
const MIN_LINKS = 6

/** The relay's own pauses that fall in a workload, timed from its start. */
export function pausesDuring(relayStats, report) {
  const from = Date.parse(report?.measurementStartedAt ?? ''), length = report?.measurementElapsedMs
  if (!Number.isFinite(from) || !Number.isFinite(length)) return []
  return (relayStats?.pauses ?? []).filter(p => p.ms >= PAUSE_MS && p.at + p.ms >= from && p.at <= from + length)
    .map(p => ({ atMs: p.at - from, ms: p.ms }))
}

const usesRelay = (relayed, ...devices) => relayed === 'all' || devices.some(device => relayed.includes(device))

/** Whether every sound this failure counts was due while the relay was paused. */
function duringPause(failure, report, relayed, pauses) {
  if (!pauses.length || !failure.sender || !failure.receiver || !usesRelay(relayed, failure.sender, failure.receiver)) return false
  const source = (report.listening?.receivers ?? []).find(r => r.device === failure.receiver && r.presentation !== 'share-popout')
    ?.sources.find(s => s.source === failure.sender)
  const times = failure.kind === 'missing' ? source?.missedAtMs : failure.kind === 'duplicated' ? source?.repeatedAtMs : null
  return !!times?.length && times.every(at => pauses.some(p => at <= p.atMs + p.ms + CATCH_UP_MS && at + HEARD_FOR_MS >= p.atMs))
}

/** null for a workload that passed, else 'recorder', 'test-relay' or 'unexplained'. */
export function faultOf(report, relayed, pauses) {
  const failures = report?.gate?.failures ?? []
  if (report?.gate?.pass === true && report.failure === null) return null
  if (report?.failure === 'RecorderFault') return 'recorder'
  return failures.length && failures.every(f => duringPause(f, report, relayed, pauses)) ? 'test-relay' : 'unexplained'
}

const audioIn = client => new Map((client?.media?.connections ?? []).flatMap(connection => connection.streams
  .filter(s => s.direction === 'inbound-rtp' && s.kind === 'audio')
  .map(s => [`${connection.connection}/${s.series}`, { connection: connection.connection, concealed: s.concealedSamples ?? 0, lost: s.packetsLost ?? 0 }])))

/** Moments when every uncut link on one route went quiet at once and lost nothing, read
 * from the browsers' own counters. A clue, not a verdict: an app fault could do it too. */
export function quietTogether(report, relayed, cut) {
  const peers = new Map((report?.peerMap ?? []).map(p => [`${p.device}/${p.connection}`, p.peer]))
  const samples = report?.samples ?? [], moments = []
  for (let i = 1; i < samples.length; i++) {
    const routes = { relay: [], direct: [] }
    for (const client of samples[i].clients ?? []) {
      const before = audioIn(samples[i - 1].clients?.find(c => c.device === client.device)), receiver = client.device + 1
      for (const [key, now] of audioIn(client)) {
        const sender = peers.get(`${receiver}/${now.connection}`), then = before.get(key)
        if (!sender || !then || cut.includes(sender)) continue
        routes[usesRelay(relayed, sender, receiver) ? 'relay' : 'direct'].push({ ms: (now.concealed - then.concealed) / 48, lost: now.lost - then.lost })
      }
    }
    for (const [route, links] of Object.entries(routes)) {
      const shortest = Math.min(...links.map(l => l.ms))
      if (links.length < MIN_LINKS || shortest < PAUSE_MS || links.some(l => l.lost > 0)) continue
      moments.push({ route, links: links.length, fromMs: samples[i - 1].elapsedMs, toMs: samples[i].elapsedMs,
        shortestMs: Math.round(shortest), longestMs: Math.round(Math.max(...links.map(l => l.ms))) })
    }
  }
  return moments
}

/** `ps -Ao pcpu=,comm=` as the busiest programs, added up by name. Names only, never arguments. */
export function busiest(ps, count = 6) {
  const totals = new Map()
  for (const line of ps.split('\n')) {
    const match = /^\s*([\d.]+)\s+(.+?)\s*$/.exec(line)
    if (match) { const name = match[2].split('/').at(-1); totals.set(name, (totals.get(name) ?? 0) + Number(match[1])) }
  }
  return [...totals].map(([name, cpu]) => ({ name, cpu: Math.round(cpu) })).filter(p => p.cpu >= 20).sort((a, b) => b.cpu - a.cpu).slice(0, count)
}
