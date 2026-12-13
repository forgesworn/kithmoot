import { Peer, type RTCPeerConnectionLike } from '../src/peer.js'
import type { SignalBody } from '../src/signal.js'

// A healthy call with an unreliable signalling path. Hold back answers
// after the receiver has committed the replacement camera's media section.
export async function cameraAnswer(trigger: 'deadline' | 'watchdog') {
  const sending = new RTCPeerConnection({ iceServers: [] })
  const receiving = new RTCPeerConnection({ iceServers: [] })
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true })
  const [mic] = stream.getAudioTracks(), [camera] = stream.getVideoTracks()
  const errors: string[] = [], sequences: number[] = []
  let drop = false, dropped = 0
  const fail = (error: Error) => { errors.push(error.message) }
  const low = '1'.repeat(64), high = '2'.repeat(64)
  const sender = new Peer({
    localDevice: high, remoteDevice: low, factory: () => sending as unknown as RTCPeerConnectionLike, onTrack() {},
    offerRetry: { intervalMs: 125, maxIntervalMs: 250, jitter: 0, wedgeMs: trigger === 'deadline' ? 1500 : 60_000 },
    onSignal(body) {
      if (body.type === 'offer' && drop) sequences.push(body.seq!)
      void receiver.handleSignal(body).catch(fail)
    },
  })
  const receiver = new Peer({
    localDevice: low, remoteDevice: high, factory: () => receiving as unknown as RTCPeerConnectionLike, onTrack() {},
    onSignal(body) {
      if (drop && body.type === 'answer') { dropped++; return }
      void sender.handleSignal(body).catch(fail)
    },
  })
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
  async function until(label: string, check: () => boolean | Promise<boolean>) {
    const end = performance.now() + 5000
    do {
      if (errors.length) throw new Error(errors[0])
      if (await check()) return
      await wait(50)
    } while (performance.now() < end)
    throw new Error(label)
  }
  async function counts() {
    let frames = 0, packets = 0
    ;(await receiving.getStats()).forEach(row => {
      if (row.type !== 'inbound-rtp') return
      if (row.kind === 'audio') packets += row.packetsReceived
      if (row.kind === 'video') frames += row.framesDecoded
    })
    return { frames, packets }
  }
  try {
    await sender.start([mic!, camera!])
    await until('initial media', async () => {
      const { frames, packets } = await counts()
      return frames > 3 && packets > 5 && sending.signalingState === 'stable'
    })
    await sender.start([mic!])
    await until('camera off', () => sending.getTransceivers().some(t =>
      t.receiver.track.kind === 'video' && t.currentDirection === 'inactive'))
    const before = await counts()
    drop = true
    await sender.start([mic!, camera!])
    await until('replacement camera accepted', () => dropped > 0)
    const pending = sending.getTransceivers().find(t => t.sender.track === camera)!
    const mid = pending.mid
    if (mid === null || pending.currentDirection !== null) throw new Error('Missing pending camera')
    if (trigger === 'watchdog') sender.healStalledNegotiation()
    await wait(trigger === 'deadline' ? 1800 : 500)
    drop = false
    const during = await counts()
    await until('replacement camera never recovered', async () => sending.signalingState === 'stable'
      && (await counts()).frames > during.frames + 3)
    return { sameMid: mid === pending.mid, sameOffer: new Set(sequences).size === 1, dropped,
      audioAdvanced: during.packets > before.packets, errors }
  } finally {
    sender.close()
    receiver.close()
    stream.getTracks().forEach(track => track.stop())
  }
}

// Both callers offer at once. One already has audio, the other enables it
// after the camera. Deliver the second pair of offers in crossing order too.
export async function cameraFirstJoin() {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true })
  const [mic] = stream.getAudioTracks(), [camera] = stream.getVideoTracks()
  const later = stream.clone()
  const pcs = [new RTCPeerConnection({ iceServers: [] }), new RTCPeerConnection({ iceServers: [] })]
  const signals: SignalBody[][] = [[], []]
  const pictures = pcs.map(() => Object.assign(document.createElement('video'), { autoplay: true, muted: true }))
  const errors: string[] = []
  const peers: Peer[] = pcs.map((pc, i) => new Peer({
    localDevice: String(i + 1).repeat(64), remoteDevice: String(2 - i).repeat(64),
    factory: () => pc as unknown as RTCPeerConnectionLike,
    offerRetry: { intervalMs: 60_000, wedgeMs: 60_000 },
    onSignal(body) {
      if (body.type === 'ice') void peers[1 - i].handleSignal(body).catch(e => errors.push(e.message))
      else signals[i].push(body)
    },
    onTrack(track) {
      if (track.kind !== 'video') return
      pictures[i].srcObject = new MediaStream([track])
      document.body.append(pictures[i])
    },
  }))
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
  async function deliver(i: number, type: 'offer' | 'answer') {
    const end = performance.now() + 5000
    while (performance.now() < end) {
      const index = signals[i].findIndex(s => s.type === type)
      if (index >= 0) return peers[1 - i].handleSignal(signals[i].splice(index, 1)[0])
      await wait(25)
    }
    throw new Error('Missing ' + type + ' from caller ' + i)
  }
  async function progress() {
    return Promise.all(pcs.map(async (pc, i) => {
      let audio = 0
      ;(await pc.getStats()).forEach(stat => {
        if (stat.type === 'inbound-rtp' && stat.kind === 'audio') audio += stat.packetsReceived
      })
      return { audio, video: pictures[i].currentTime }
    }))
  }
  try {
    await peers[0].start([mic, camera])
    await peers[1].start(later.getVideoTracks())
    await deliver(0, 'offer')
    await deliver(1, 'offer')
    await deliver(0, 'answer')
    const end = performance.now() + 5000
    while (pictures.some(v => !v.currentTime) && performance.now() < end) await wait(50)
    const initial = await progress()
    const sentEarly = pcs[1].getSenders().some(s => s.track?.kind === 'audio')
    await peers[1].start(later.getTracks())
    // Deliver any displaced microphone offer before the answer.
    const endOffer = performance.now() + 5000
    while (!signals[1].some(s => s.type === 'offer') && performance.now() < endOffer) await wait(25)
    if (signals[0].some(s => s.type === 'offer')) await deliver(0, 'offer')
    await deliver(1, 'offer')
    await deliver(0, 'answer')
    await wait(750)
    const before = await progress()
    await wait(1000)
    const after = await progress()
    return { initial, sentEarly, before, after, errors, stable: pcs.every(pc => pc.signalingState === 'stable') }
  } finally {
    peers.forEach(peer => peer.close())
    for (const track of [...stream.getTracks(), ...later.getTracks()]) track.stop()
  }
}
