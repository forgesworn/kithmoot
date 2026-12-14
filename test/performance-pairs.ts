/**
 * Per ordered pair (sender -> receiver) audio and video counters for a mesh call.
 *
 * Input is two `mediaFailureSnapshot` reads, one at the start and one at the end
 * of the measured window. A connection is matched across the two reads by device
 * and connection index, and only when it names the same peer in both. Nothing
 * here holds addresses, candidates or room identity: peers are device numbers.
 */

type Stat = Record<string, unknown>
interface Connection { connection: number; peer: number | null; state?: string; streams: Stat[]; paths: Stat[] }
export interface PairSnapshot { device: number; atMs: number | null; connections: Connection[] | null }

export interface AudioPair {
  sender: number; receiver: number; seconds: number
  received: number; lost: number; lossPct: number | null
  concealedPct: number | null; jitterBufferMs: number | null; jitterMs: number | null
  sentPackets: number | null
  bad: boolean; reasons: string[]
}
export interface VideoPair {
  sender: number; receiver: number; fps: number | null; kbps: number | null; freezes: number | null; lossPct: number | null
}
export interface DeviceUplink {
  device: number; videoOutKbps: number | null; audioOutKbps: number | null; availableOutKbpsEnd: number | null
  qualityLimitation: string[]; rttMsMax: number | null
}
export interface PairReport {
  thresholds: { concealedPct: number; lossPct: number }
  audio: AudioPair[]; video: VideoPair[]; uplink: DeviceUplink[]
  unmatched: Array<{ device: number; connection: number; reason: string }>
}

const num = (stat: Stat | undefined, key: string): number | undefined => typeof stat?.[key] === 'number' ? stat[key] as number : undefined
const delta = (a: Stat | undefined, b: Stat | undefined, key: string): number | undefined => {
  const x = num(a, key), y = num(b, key)
  return x === undefined || y === undefined ? undefined : y - x
}
const key = (stat: Stat) => `${stat.direction}:${stat.kind}:${String(stat.series).split(':').slice(2).join(':')}`
const round = (value: number | null | undefined, places = 2) => value === null || value === undefined || !Number.isFinite(value) ? null : Math.round(value * 10 ** places) / 10 ** places

export function pairReport(start: PairSnapshot[], end: PairSnapshot[], thresholds = { concealedPct: 5, lossPct: 3 }): PairReport {
  const report: PairReport = { thresholds, audio: [], video: [], uplink: [], unmatched: [] }
  const outboundBy = new Map<string, { a?: Stat; b?: Stat; seconds: number }>()
  for (const after of end) {
    const before = start.find(snapshot => snapshot.device === after.device)
    const seconds = before?.atMs != null && after.atMs != null ? (after.atMs - before.atMs) / 1000 : 0
    const uplink: DeviceUplink = { device: after.device, videoOutKbps: null, audioOutKbps: null, availableOutKbpsEnd: null, qualityLimitation: [], rttMsMax: null }
    let videoBytes = 0, audioBytes = 0, haveVideo = false, haveAudio = false
    const available: number[] = []
    for (const connection of after.connections ?? []) {
      const earlier = before?.connections?.find(candidate => candidate.connection === connection.connection)
      if (!earlier || earlier.peer !== connection.peer || connection.peer === null) {
        report.unmatched.push({ device: after.device, connection: connection.connection, reason: !earlier ? 'absent at start' : connection.peer === null ? 'peer unknown' : 'peer changed' })
        continue
      }
      for (const path of connection.paths) {
        const bitrate = num(path, 'availableOutgoingBitrate')
        if (bitrate !== undefined && path.state === 'succeeded') available.push(bitrate)
        const rtt = num(path, 'roundTripSeconds')
        if (rtt !== undefined) uplink.rttMsMax = Math.max(uplink.rttMsMax ?? 0, rtt * 1000)
      }
      for (const stream of connection.streams) {
        const first = earlier.streams.find(candidate => key(candidate) === key(stream))
        if (!first || seconds <= 0) continue
        if (stream.direction === 'outbound-rtp') {
          const bytes = delta(first, stream, 'bytesSent')
          if (bytes !== undefined && bytes >= 0) {
            if (stream.kind === 'video') { videoBytes += bytes; haveVideo = true } else { audioBytes += bytes; haveAudio = true }
          }
          if (stream.kind === 'video' && typeof stream.qualityLimitationReason === 'string' && stream.qualityLimitationReason !== 'none' && !uplink.qualityLimitation.includes(stream.qualityLimitationReason)) {
            uplink.qualityLimitation.push(stream.qualityLimitationReason)
          }
          outboundBy.set(`${after.device}>${connection.peer}:${stream.kind}`, { a: first, b: stream, seconds })
          continue
        }
        const sender = connection.peer, receiver = after.device
        if (stream.kind === 'audio') {
          const received = delta(first, stream, 'packetsReceived') ?? 0
          const lost = Math.max(0, delta(first, stream, 'packetsLost') ?? 0)
          const total = delta(first, stream, 'totalSamplesReceived')
          const concealed = delta(first, stream, 'concealedSamples')
          const emitted = delta(first, stream, 'jitterBufferEmittedCount')
          const bufferDelay = delta(first, stream, 'jitterBufferDelay')
          const lossPct = received + lost > 0 ? lost / (received + lost) * 100 : null
          const concealedPct = total && total > 0 && concealed !== undefined ? concealed / total * 100 : null
          const reasons: string[] = []
          if (received <= 0) reasons.push('no packets')
          if (concealedPct !== null && concealedPct > thresholds.concealedPct) reasons.push(`concealed ${round(concealedPct, 1)}%`)
          if (lossPct !== null && lossPct > thresholds.lossPct) reasons.push(`loss ${round(lossPct, 1)}%`)
          report.audio.push({
            sender, receiver, seconds: round(seconds, 1)!, received, lost, lossPct: round(lossPct), concealedPct: round(concealedPct),
            jitterBufferMs: emitted && emitted > 0 && bufferDelay !== undefined ? round(bufferDelay / emitted * 1000, 1) : null,
            jitterMs: round((num(stream, 'jitter') ?? NaN) * 1000, 1), sentPackets: null, bad: reasons.length > 0, reasons,
          })
        } else if (stream.kind === 'video') {
          const frames = delta(first, stream, 'framesDecoded'), bytes = delta(first, stream, 'bytesReceived')
          const received = delta(first, stream, 'packetsReceived') ?? 0, lost = Math.max(0, delta(first, stream, 'packetsLost') ?? 0)
          report.video.push({
            sender, receiver, fps: frames === undefined ? null : round(frames / seconds, 1),
            kbps: bytes === undefined ? null : round(bytes * 8 / seconds / 1000, 0),
            freezes: delta(first, stream, 'freezeCount') ?? null, lossPct: received + lost > 0 ? round(lost / (received + lost) * 100) : null,
          })
        }
      }
    }
    uplink.videoOutKbps = haveVideo && seconds > 0 ? round(videoBytes * 8 / seconds / 1000, 0) : null
    uplink.audioOutKbps = haveAudio && seconds > 0 ? round(audioBytes * 8 / seconds / 1000, 0) : null
    uplink.availableOutKbpsEnd = available.length ? round(Math.min(...available) / 1000, 0) : null
    report.uplink.push(uplink)
  }
  for (const pair of report.audio) {
    const out = outboundBy.get(`${pair.sender}>${pair.receiver}:audio`)
    const sent = out ? delta(out.a, out.b, 'packetsSent') : undefined
    if (sent !== undefined) pair.sentPackets = sent
  }
  return report
}

/** A device-by-device matrix, rows are senders, columns are receivers. */
export function matrix(report: PairReport, devices: number, cell: (pair: AudioPair) => string): string {
  const header = ['S\\R', ...Array.from({ length: devices }, (_, i) => String(i + 1))]
  const rows = Array.from({ length: devices }, (_, s) => [String(s + 1), ...Array.from({ length: devices }, (_, r) => {
    if (s === r) return '-'
    const pair = report.audio.find(candidate => candidate.sender === s + 1 && candidate.receiver === r + 1)
    return pair ? cell(pair) : '?'
  })])
  return [header, ...rows].map(row => `| ${row.join(' | ')} |`).join('\n')
}
