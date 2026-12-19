import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { meetingMedia, supported } from './media.mjs'
import { bytesToHex, decrypt, encrypt, hexToBytes, key, lease, now, random, read, sign, sources, validRoster } from './protocol.mjs'

const $ = id => document.getElementById(id)
const report = text => { $('error').textContent = text }
const [owner, paired, first] = location.hash.slice(1).split('.')
const pin = paired || undefined
const secret = generateSecretKey(), device = getPublicKey(secret)
const waiting = new Map(), names = new Map(), hands = new Set(), seen = new Map()
const label = id => (names.get(id) || 'Guest') + ' · ' + id.slice(0, 10)
const title = text => { $('status').textContent = text }
const show = (id, yes) => { $(id).hidden = !yes }
const clean = name => typeof name === 'string' ? name.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 36) : ''
let roster, myName, credential, isHost, ws, activeRoom, lastBeat, revision = 0, seq = 0
let ended = false, frozen = false, resuming = false, available = false, connecting = false
let timer, knockTimer, reconnectTimer, endTimer
const media = meetingMedia({ control, transmit, changed: controls, report, label })
const live = () => !ended && !frozen && roster && now() < roster.end && now() < lastBeat + lease
const seats = () => roster?.seats ?? []
const me = () => seats().find(s => s.id === device)
const link = location.origin.replace(/^http/, 'ws') + '/call'

function send(sk, data) {
  if (ws?.readyState !== WebSocket.OPEN || ended || ws.bufferedAmount > 1024 * 1024) return finish('Connection lost')
  ws.send(JSON.stringify(sign(sk, data)))
}
function transmit(packet, source) {
  if (!live() || !me()?.speaker || ws.readyState !== WebSocket.OPEN ||
      ws.bufferedAmount > (source === 'mic' ? 256000 : 96000)) return false
  ws.send(packet)
  return true
}
function control(op, payload, extra = {}) {
  if (!live()) return
  const boxes = {}
  for (const { id } of seats()) if (id !== device) boxes[id] = encrypt(secret, id, payload)
  send(secret, { op, room: activeRoom, revision: roster.revision, seq: ++seq, boxes, ...extra })
}
function controls() {
  for (const source of sources) {
    const on = media.active(source)
    show(source, me()?.speaker === true)
    $(source).disabled = !available || !live() || (source === 'screen' && !navigator.mediaDevices?.getDisplayMedia)
    $(source).setAttribute('aria-pressed', String(on))
    $(source).textContent = ({
      mic: on ? 'Mute' : 'Unmute', camera: on ? 'Stop camera' : 'Start camera', screen: on ? 'Stop sharing' : 'Share screen',
    })[source]
  }
  $('hand').textContent = hands.has(device) ? 'Lower hand' : 'Raise hand'
  show('hand', !me()?.speaker)
  show('end', isHost)
  $('message').disabled = !live()
}
function action(row, text, fn) {
  const button = document.createElement('button')
  button.textContent = text
  button.onclick = fn
  row.append(button)
}
function change(next) {
  if (!isHost || !roster || ended || ws.readyState !== WebSocket.OPEN) return
  const msg = { op: 'roster', room: activeRoom, end: roster.end, revision: ++revision, seats: next }
  if (!validRoster(msg, roster, pin)) return report('At most five speakers and twelve people can join.')
  send(credential, msg)
}
function people() {
  $('people').replaceChildren()
  $('waiting').replaceChildren()
  for (const s of seats()) {
    const row = document.createElement('div')
    row.textContent = (s.id === device ? 'You' : label(s.id)) + (s.speaker ? ' · Speaker' : ' · Listener') +
      (hands.has(s.id) ? ' · Hand raised' : '') + ' '
    if (isHost && s.id !== device) {
      if (!pin) action(row, s.speaker ? 'Move to audience' : 'Make speaker',
        () => change(seats().map(item => item.id === s.id ? { ...s, speaker: !s.speaker } : item)))
      action(row, 'Remove', () => change(seats().filter(item => item.id !== s.id)))
    }
    $('people').append(row)
  }
  for (const [id, name] of waiting) {
    const row = document.createElement('div')
    row.textContent = 'Waiting · ' + name + ' · ' + id.slice(0, 10) + ' '
    action(row, 'Let in', () => change([...seats(), { id, speaker: !!pin }]))
    action(row, 'Decline', () => {
      waiting.delete(id)
      send(credential, { op: 'decline', room: activeRoom, id })
      people()
    })
    $('waiting').append(row)
  }
}
function chat(who, text) {
  if (typeof text !== 'string' || !text.trim() || text.length > 1000) return
  const row = document.createElement('li')
  row.textContent = who + ' — ' + text
  const log = $('messages')
  log.append(row)
  if (log.childElementCount > 200) log.firstChild.remove()
  log.scrollTop = log.scrollHeight
}
function finish(reason = 'Meeting ended') {
  if (ended) return
  ended = true
  clearInterval(timer); clearTimeout(knockTimer); clearTimeout(reconnectTimer); clearTimeout(endTimer)
  ws?.close()
  roster = undefined
  media.reset()
  credential?.fill(0); secret.fill(0)
  names.clear(); hands.clear(); waiting.clear(); seen.clear()
  $('file').value = $('message').value = $('name').value = ''
  for (const id of ['messages', 'waiting', 'people', 'media']) $(id).replaceChildren()
  for (const id of ['lobby', 'inside', 'leave']) show(id, false)
  title(reason)
  $('hint').textContent = 'Access stopped on this device. Reload the bookmark for the next meeting.'
}
function freeze() {
  if (frozen) return
  frozen = true
  media.reset()
  waiting.clear()
  title('Waiting for the host')
  show('inside', false)
}
function install(msg, timestamp) {
  if (msg.room !== activeRoom || !validRoster(msg, roster, pin) || !msg.seats.some(s => s.id === device) ||
      (isHost && msg.seats[0].id !== device)) return
  clearTimeout(knockTimer)
  roster = msg
  revision = Math.max(revision, msg.revision)
  lastBeat = timestamp
  resuming = frozen = false
  for (const id of names.keys()) if (!seats().some(s => s.id === id)) names.delete(id)
  for (const s of seats()) waiting.delete(s.id)
  hands.clear()
  seen.clear()
  names.set(device, myName)
  title(me().speaker ? 'On stage' : 'Listening')
  $('hint').textContent = 'Ends by ' + new Date(msg.end * 1000).toLocaleTimeString() + ' · ' + (pin ? 'Paired call' : 'Moderated call')
  show('lobby', false); show('inside', true); show('leave', !isHost)
  control('name', myName)
  media.reset(roster, me().speaker)
  people()
}
function handle(event) {
  const msg = read(event)
  if (msg.room !== activeRoom) return
  const from = event.pubkey
  if (from === owner) {
    if (['open', 'roster', 'resume'].includes(msg.op)) install(msg, event.created_at)
    if (msg.op === 'beat' && msg.revision === roster?.revision) lastBeat = Math.max(lastBeat, event.created_at)
    return
  }
  if (msg.op === 'knock' && isHost && live() && !seats().some(s => s.id === from)) {
    if (pin) {
      const proof = read(msg.proof)
      if (msg.proof.pubkey !== pin || proof.op !== 'pair' || proof.room !== activeRoom ||
        proof.device !== from || proof.challenge !== msg.challenge) return
    }
    if (waiting.size >= 24) return
    const name = clean(decrypt(credential, from, msg.box))
    if (name) { waiting.set(from, name); people() }
    return
  }
  if (!live() || msg.revision !== roster.revision || !seats().some(s => s.id === from) ||
      from === device || !Number.isSafeInteger(msg.seq) || msg.seq <= (seen.get(from) ?? 0)) return
  const box = decrypt(secret, from, msg.boxes[device])
  seen.set(from, msg.seq)
  if (msg.op === 'chat') chat(label(from), box)
  if (msg.op === 'name') { names.set(from, clean(box)); people() }
  if (msg.op === 'hand') { if (box === true) hands.add(from); else hands.delete(from); people() }
  if (available && ['start', 'stop'].includes(msg.op)) media.receiveGrant(from, msg, box)
}
function hello({ owner: hostKey, paired: pairKey, room, challenge }) {
  if (hostKey !== owner || pairKey !== pin || !key(challenge)) return finish('Invitation does not match this server')
  if (isHost) {
    if (resuming && room === activeRoom && roster && now() < roster.end) {
      send(credential, { op: 'resume', room, challenge, revision: ++revision, end: roster.end, seats: seats() })
    } else if (!room && !resuming) {
      const minutes = Number($('minutes').value)
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 240) return finish('Choose 1–240 minutes')
      activeRoom = bytesToHex(random(32))
      send(credential, { op: 'open', room: activeRoom, challenge, revision: ++revision,
        end: now() + minutes * 60, seats: [{ id: device, speaker: true }] })
    } else finish('Cannot open this meeting')
  } else {
    if (!key(room)) return finish('Meeting closed')
    activeRoom = room
    const proof = pin ? sign(credential, { op: 'pair', room, device, challenge }) : undefined
    send(secret, { op: 'knock', room, challenge, proof, box: encrypt(secret, owner, myName) })
    title('Waiting for admission')
    $('hint').textContent = 'Verify your device code with the host · ' + device.slice(0, 10)
  }
}
function connect() {
  let greeted = false
  const socket = ws = new WebSocket(link)
  socket.binaryType = 'arraybuffer'
  socket.onmessage = ({ data }) => {
    if (ended || socket !== ws) return
    try {
      if (data instanceof ArrayBuffer) {
        if (live()) media.receive(new Uint8Array(data))
        return
      }
      if (data.length > 65536) return
      const event = JSON.parse(data)
      if (!greeted) { greeted = true; hello(event); return }
      if (event.ended) return finish()
      if (endTimer) return
      if (event.frozen && roster) return freeze()
      if (isHost && roster) {
        if (event.departed) return change(seats().filter(s => s.id !== event.departed))
        if (event.cancelled) { waiting.delete(event.cancelled); people(); return }
        if (Array.isArray(event.present)) return change(seats().filter(s => event.present.includes(s.id)))
      }
      handle(event)
    } catch { report('A meeting update could not be verified.') }
  }
  socket.onclose = () => {
    if (ended || socket !== ws) return
    if (endTimer) return finish('Access stopped here. Server closure unconfirmed.')
    if (isHost && roster && !resuming && now() < roster.end) {
      freeze(); resuming = true
      reconnectTimer = setTimeout(connect, 1000)
    } else finish('Meeting closed or connection lost')
  }
}
async function join() {
  if (ended || connecting) return
  myName = clean($('name').value)
  if (!myName) return report('Enter your name.')
  connecting = true
  try {
    const file = $('file').files[0]
    if (file) {
      if (file.size > 256) throw Error()
      credential = hexToBytes(JSON.parse(await file.text()).meetingKey)
      const pubkey = getPublicKey(credential)
      isHost = pubkey === owner
      if (!isHost && pubkey !== pin) throw Error()
    } else if (pin) throw Error()
  } catch { connecting = false; return report('Choose the dedicated meeting key for this invitation.') }
  show('lobby', false); show('leave', true)
  $('leave').textContent = 'Cancel or leave'
  title('Connecting…')
  report(available ? '' : 'Media unavailable. Only encrypted chat can be used on this browser.')
  connect()
  knockTimer = setTimeout(() => finish('Request expired'), 120000)
  let nextBeat = now() + 10
  timer = setInterval(() => {
    if (!roster) return
    if (now() >= roster.end || now() >= lastBeat + lease) return finish()
    if (isHost && live() && now() >= nextBeat) {
      send(credential, { op: 'beat', room: activeRoom, revision: roster.revision })
      nextBeat = now() + 10
    }
  }, 500)
}
async function lobby() {
  if (!key(owner) || (pin && !key(pin))) return finish('Use the full invitation from your host')
  try { available = await supported() } catch { available = false }
  show('lobby', true)
  const probe = new WebSocket(link)
  probe.onmessage = ({ data }) => {
    const info = JSON.parse(data)
    probe.close()
    if (connecting || ended) return
    if (info.owner !== owner || pin !== info.paired) return finish('Invitation does not match this server')
    title(info.room ? 'Request to join' : 'Meeting closed')
    $('hint').textContent = info.room ? 'You choose when to share your microphone and camera.' : 'Only the host can open a meeting.'
    if (!info.room && /^\d{10}$/.test(first)) {
      const start = Number(first), week = 604800
      const next = start + Math.max(0, Math.ceil((now() - start) / week)) * week
      $('hint').textContent += ' Next scheduled meeting ' + new Date(next * 1000).toLocaleString() + '.'
    }
    $('join').textContent = info.room ? 'Request to join' : 'Open meeting'
    $('settings').open = !!pin || !info.room
    show('duration', !info.room)
    show('refresh', !info.room)
  }
  probe.onerror = () => { if (!connecting) title('Meeting server unavailable') }
}
$('join').onclick = join
$('refresh').onclick = () => location.reload()
$('end').onclick = () => {
  if (!isHost || !window.confirm('End this meeting and close access for everyone?')) return
  send(credential, { op: 'end', room: activeRoom })
  freeze()
  title('Closing the meeting…')
  endTimer = setTimeout(() => finish('Access stopped here. Server closure unconfirmed.'), 3000)
}
$('leave').onclick = () => finish('You left')
$('hand').onclick = () => {
  if (!live()) return
  if (hands.has(device)) hands.delete(device); else hands.add(device)
  control('hand', hands.has(device))
  people(); controls()
}
$('chat').onsubmit = event => {
  event.preventDefault()
  const text = $('message').value.trim()
  if (!live() || !text) return
  control('chat', text); chat('You', text); $('message').value = ''
}
for (const source of sources) $(source).onclick = () => { if (live()) void media.toggle(source) }
window.addEventListener('pagehide', () => finish())
void lobby()
