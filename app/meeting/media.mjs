import init, { FrameReceiver, FrameSender } from 'fleetwing'
import { createRealtimeEncoder, createRealtimeDecoder, probeRealtimeCodecs } from '../../src/realtime/codec.ts'
import { bytesToHex, hexToBytes, key, packFrame, packet, publication, random, sources, unpackFrame } from './protocol.mjs'

const config = source => ({
  width: source === 'screen' ? 1280 : 640, height: source === 'screen' ? 720 : 360,
  framerate: 15, videoBitrate: source === 'screen' ? 1400000 : 450000, audioBitrate: 32000,
})
const metadata = source => new TextEncoder().encode('kithmoot/meeting/v1/' + source)
const args = (room, id, base) => [4, BigInt('0x' + id.slice(0, 16)), base,
  hexToBytes(room.room), BigInt(room.revision), hexToBytes(id)]

export async function supported() {
  await init({ module_or_path: '/fleetwing.wasm' })
  return (await probeRealtimeCodecs(config('screen'))).supported
}

export function meetingMedia({ control, transmit, changed, report, label }) {
  const local = new Map(), remote = new Map()
  const gallery = document.querySelector('#media'), sound = document.querySelector('#sound')
  let roster, speaker = false
  function display(stream, source, who) {
    const audio = source === 'mic'
    const element = document.createElement(audio ? 'audio' : 'video')
    element.autoplay = true
    element.muted = !audio
    element.playsInline = true
    element.srcObject = stream
    const tile = document.createElement('figure')
    tile.className = source
    if (audio) tile.hidden = true
    const caption = document.createElement('figcaption')
    caption.textContent = who + ' · ' + source
    tile.append(element, caption)
    gallery.append(tile)
    void element.play().catch(() => { if (audio && tile.isConnected) sound.hidden = false })
    return () => { element.pause(); element.srcObject = null; tile.remove() }
  }
  sound.onclick = () => {
    sound.hidden = true
    for (const audio of gallery.querySelectorAll('audio')) void audio.play().catch(() => { sound.hidden = false })
  }
  function retire(track) {
    track.cipher?.free()
    track.cipher = undefined
  }
  function stop(source, notify = true) {
    const track = local.get(source)
    if (!track) return
    local.delete(source)
    track.stream?.getTracks().forEach(t => t.stop())
    track.encoder?.close()
    track.hide?.()
    retire(track)
    if (notify && track.id) control('stop', null, { source, id: track.id })
    changed()
  }
  function grant(track) {
    retire(track)
    // Encoder callbacks can arrive after the audience changes. Only send
    // chunks captured under the new grant, starting video from a keyframe.
    track.since = Math.ceil(performance.now() * 1000)
    track.needsKey = track.source !== 'mic'
    const base = random(32), seed = random(32)
    const id = bytesToHex(random(16))
    try {
      track.id = id
      track.cipher = FrameSender.signed(...args(roster, id, base), seed)
      control('start', { base: bytesToHex(base), verify: bytesToHex(track.cipher.public_key()) }, { id, source: track.source })
      track.encoder.requestKeyFrame()
    } finally { base.fill(0); seed.fill(0) }
  }
  async function toggle(source) {
    if (local.has(source)) return stop(source)
    if (!speaker || !sources.includes(source)) return
    const track = { source, metadata: metadata(source) }
    local.set(source, track)
    changed()
    const active = () => speaker && local.get(source) === track
    const fail = () => {
      if (active()) { stop(source); report('Stopped ' + source + '. Check capture and codec support.') }
    }
    try {
      const stream = source === 'screen'
        ? await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })
        : await navigator.mediaDevices.getUserMedia(source === 'mic'
          ? { audio: { echoCancellation: true, noiseSuppression: true }, video: false }
          : { audio: false, video: { width: 640, height: 360 } })
      if (!active()) return stream.getTracks().forEach(t => t.stop())
      track.stream = stream
      stream.getTracks().forEach(t => t.onended = () => { if (active()) stop(source) })
      if (source !== 'mic') track.hide = display(stream, source, 'You')
      const encoder = await createRealtimeEncoder(stream, frame => {
        if (!active() || !track.cipher || frame.timestampUs < track.since) return
        if (track.needsKey && frame.type !== 'key') return
        track.needsKey = false
        try {
          if (track.cipher.blocks_left() < 65536n) { grant(track); return }
          const wire = track.cipher.seal(packFrame(frame), track.metadata)
          if (!transmit(packet(track.id, wire), source) && source !== 'mic') track.encoder.requestKeyFrame()
        } catch { fail() }
      }, { config: config(source), onError: fail })
      if (!active()) return encoder.close()
      track.encoder = encoder
      grant(track)
    } catch { fail() }
  }
  function drop(id) {
    const track = remote.get(id)
    if (!track) return
    remote.delete(id)
    track.hide?.()
    track.decoder?.close()
    retire(track)
  }
  function receiveGrant(sender, msg, box) {
    const { source, id } = msg
    if (!roster?.seats.some(s => s.id === sender && s.speaker) || !sources.includes(source) || !publication(id)) return
    for (const [other, track] of remote) {
      if (track.sender === sender && track.source === source && (msg.op === 'start' || other === id)) drop(other)
    }
    if (msg.op !== 'start' || remote.has(id) || !key(box?.base) || !key(box?.verify)) return
    const base = hexToBytes(box.base)
    let cipher
    try { cipher = FrameReceiver.signed(...args(roster, id, base), hexToBytes(box.verify)) }
    finally { base.fill(0) }
    const track = { sender, source, cipher, metadata: metadata(source), failures: 0 }
    remote.set(id, track)
    const fail = () => {
      if (remote.get(id) === track) { drop(id); report('Could not play a protected track.') }
    }
    void createRealtimeDecoder({ config: config(source), video: source !== 'mic', audio: source === 'mic', onError: fail })
      .then(decoder => {
        if (remote.get(id) !== track) return decoder.close()
        track.decoder = decoder
        track.hide = display(decoder.stream, source, label(sender))
      }).catch(fail)
  }
  function receive(bytes) {
    if (bytes.length < 32 || bytes.length > 525000) return
    const id = bytesToHex(bytes.subarray(0, 16)), track = remote.get(id)
    if (!track?.decoder) return
    try {
      const frame = unpackFrame(track.cipher.open(bytes.subarray(16), track.metadata), track.source)
      track.decoder.push(frame)
    } catch {
      if (++track.failures >= 32) { drop(id); report('Stopped a track after authentication failures.') }
    }
  }
  function reset(next, canSpeak = false) {
    roster = next
    speaker = canSpeak
    for (const id of remote.keys()) drop(id)
    for (const [source, track] of local) {
      if (!speaker) stop(source, false)
      else if (track.encoder) grant(track)
    }
    changed()
  }
  return { toggle, receive, receiveGrant, reset, active: source => local.has(source) }
}
