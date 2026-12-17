/// <reference types="vite/client" />
// Only the generated stage fixture imports this producer. It exercises the
// live graph with simulated lease messages, never an account or real room.
import { WhipProgramme } from './realtime-whip.browser.js'
import { LiveProgramme } from '../app/src/live-programme.js'
import { RecordingVideo } from '../app/src/recording-video.js'
import { fitRect, gridRects } from '../app/src/call-layout.js'
import { BroadcastPermission, broadcastLive, BROADCAST_RENEW_MS } from '../src/broadcast-live.js'
import type { LocalSource, SourceBinding, RealtimeProgrammeMixer } from '../src/realtime/index.js'

interface Inputs {
  local: LocalSource[]
  received: { source: SourceBinding; video?: HTMLVideoElement }[]
  mixer: RealtimeProgrammeMixer
}

interface Output { whip?: boolean; low?: boolean; saveDataFps?: 15; fullKbps?: 1000; url: string; destination: string; ticket: string; clients: string[] }

function leases(clients: string[], destination: string, producerIndex: number) {
  const endpoints = clients.map((key, i) => ({ device: key, participant: key, join: (i + 1).toString(16).padStart(32, '0') }))
  const producer = endpoints[producerIndex]
  const scope = { call: '1'.repeat(32), epoch: 1 }
  const common = { ...scope, offer: '2'.repeat(32), run: '3'.repeat(32) }
  const expected = { ...common, join: producer.join, youtubeChannel: destination, op: 'live' as const, roleRevision: 1, meetingVersion: 1 }
  let last = Date.now(), withdrawn = false
  function read() {
    const stamp = { sentAtMs: last, sentAt: Math.floor(last / 1000) }
    const messages = endpoints.map((e, i) => ({ ...e, ...stamp, id: String(i),
      text: JSON.stringify({ ...common, join: e.join, op: withdrawn && i === clients.length - 1 ? 'withdraw' : 'renew' }) }))
    messages.push({ ...producer, ...stamp, id: 'live', text: JSON.stringify(expected) })
    return broadcastLive({ scope, messages, endpoints, nowMs: Date.now(), roleRevision: 1, meetingVersion: 1,
      role: p => p === producer.participant ? 'host' : undefined })
  }
  const permission = new BroadcastPermission({ expected, producer, admitted: endpoints, read })
  const renew = setInterval(() => { last = Date.now(); permission.refresh() }, BROADCAST_RENEW_MS)
  permission.signal.addEventListener('abort', () => clearInterval(renew), { once: true })
  return { permission, withdraw() { withdrawn = true; permission.refresh() } }
}

export async function produce({ local, received, mixer }: Inputs, { clients, ...output }: Output) {
  const self = local[0]
  const index = clients.indexOf(self.sender)
  if (index < 1 || index >= clients.length - 1) throw new Error('The producer must receive both shares')
  const { permission, withdraw } = leases(clients, output.destination, index)
  const signal = permission.signal
  const fail = (reason: string) => permission.stop(new Error(reason))
  const programme = output.whip ? new WhipProgramme(fail) : new LiveProgramme(fail)
  let video: RecordingVideo | undefined, sending: Promise<void> | undefined
  let selected = -1
  const close = async () => {
    permission.stop()
    try { await sending } finally {
      programme.close()
      video?.close()
    }
  }
  try {
    permission.assert()
    const source = (sender: string, role: 'camera' | 'screen') => {
      if (sender === self.sender) return { picture: self.stream.getVideoTracks()[0], sound: self.stream.getAudioTracks()[0] }
      const entry = received.find(v => v.source.sender === sender && v.source.role === role)
      const picture = (entry?.video?.srcObject as MediaStream | undefined)?.getVideoTracks()[0]
      if (!entry?.source.audio || !picture) throw new Error('Missing programme input')
      return { picture, sound: mixer.programmeTrack(entry.source.audio.id, signal) }
    }
    const callers = clients.map(sender => source(sender, 'camera'))
    const people = callers.map(({ picture }, i) => ({
      id: String(i), label: 'Camera ' + (i + 1), camera: picture, speaking: false, muted: false, fallback: 'Off',
    }))
    const screens = [0, clients.length - 1].map(i => ({ ...source(clients[i], 'screen'), camera: people[i].camera }))
    const select = (screen: number) => {
      permission.assert()
      if (![-1, 0, 1].includes(screen)) throw new Error('Unknown scene')
      const tracks = callers.map(c => c.sound)
      if (screen >= 0) tracks.push(screens[screen].sound)
      programme.setTracks(new Map(tracks.map(track => [track, undefined])))
      selected = screen
    }
    select(-1)
    video = new RecordingVideo({ layout: 'gallery', production: true, onFailure: fail, snapshot: () => {
      permission.assert()
      const screen = screens[selected]
      return { origin: 'Generated stage', people, layout: screen ? 'screen-camera' : 'gallery',
        share: screen && { label: 'Screen ' + (selected + 1), track: screen.picture, camera: screen.camera, fallback: 'Off' } }
    } })
    await new Promise<void>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      sending = programme.send({ ...output, video: video!.track, permission, signal, onSending: resolve })
        .catch(error => { reject(error); permission.stop(error) })
    })
    const points = gridRects({ x: 16, y: 52, width: 1248, height: 648 }, people.length)
      .map(r => fitRect({ ...r, height: r.height - 34 }, 16 / 9))
    return { points, select, close, async withdraw() {
      permission.assert()
      withdraw()
      if (!signal.aborted) throw new Error('Withdrawal failed')
      await close()
    } }
  } catch (error) { await close(); throw error }
}
