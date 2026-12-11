const get = id => document.getElementById(id)
const entry = get('entry')
const room = get('room')
const leave = get('leave')
const messages = get('messages')
const invite = get('invite')
const relays = get('relays')
const open = get('open')
const cancel = get('cancel')
const error = get('error')
const status = get('status')
let opening = 0

function updateField(field, enabled) {
  field.hidden = !enabled
  field.disabled = !enabled
  field.labels[0].hidden = !enabled
}

entry.addEventListener('change', event => {
  if (event.target.name !== 'mode') return
  const starting = entry.elements.mode.value === 'start'
  updateField(invite, !starting)
  updateField(relays, starting)
  open.textContent = starting ? 'Start room' : 'Open room'
})

function report(where, message) {
  where.hidden = !message
  where.textContent = message
}

function pending(value) {
  for (const item of entry.elements) {
    if (item !== cancel && item !== invite && item !== relays) item.disabled = value
  }
  cancel.hidden = !value
  cancel.disabled = false
  invite.disabled = value || invite.hidden
  relays.disabled = value || relays.hidden
  if (value) cancel.focus()
}

function showEntry() {
  get('share').value = ''
  get('message').value = ''
  messages.replaceChildren()
  room.hidden = true
  leave.hidden = true
  entry.hidden = false
  pending(false)
  open.focus()
}

entry.addEventListener('submit', async event => {
  event.preventDefault()
  const attempt = ++opening
  const input = { mode: entry.elements.mode.value, invite: invite.value, relays: relays.value,
    name: get('name').value, port: get('port')?.valueAsNumber }
  report(error, '')
  report(status, 'Connecting through Tor…')
  pending(true)
  try {
    const result = await window.torRoom.open(input)
    if (attempt !== opening) return
    if (result.error) { report(error, result.error); return }
    get('share').value = result.invite
    invite.value = ''
    entry.hidden = true
    room.hidden = false
    leave.hidden = false
    get('message').focus()
  } catch {
    if (attempt === opening) report(error, 'Could not open the Tor-only room.')
  } finally {
    if (attempt === opening) {
      report(status, '')
      pending(false)
    }
  }
})

async function leaveRoom() {
  ++opening
  leave.disabled = true
  cancel.disabled = true
  report(status, 'Leaving room…')
  try {
    await window.torRoom.leave()
    report(status, '')
  } catch {
    report(status, 'The relay did not confirm that you left.')
  } finally {
    leave.disabled = false
    showEntry()
  }
}
leave.addEventListener('click', leaveRoom)
cancel.addEventListener('click', leaveRoom)

get('share').addEventListener('focus', event => event.target.select())
get('send').addEventListener('submit', async event => {
  event.preventDefault()
  const field = get('message')
  const text = field.value
  const button = event.currentTarget.querySelector('button')
  const attempt = opening
  button.disabled = true
  try {
    const delivered = await window.torRoom.send(text)
    if (attempt !== opening) return
    if (delivered && field.value === text) field.value = ''
    report(status, delivered ? '' : 'Delivery is unconfirmed. Check the Tor connection.')
  } catch {
    if (attempt === opening) report(status, 'Delivery is unconfirmed. Check the Tor connection.')
  } finally {
    button.disabled = false
  }
})

window.torRoom?.onUpdate(update => {
  if (update.type === 'closed') {
    ++opening
    report(status, 'The room has closed.')
    showEntry()
    return
  }
  const atEnd = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 20
  messages.replaceChildren(...update.messages.map(message => {
    const row = document.createElement('li')
    const name = document.createElement('strong')
    const text = document.createElement('span')
    name.textContent = message.name || 'Participant'
    text.textContent = message.text
    row.append(name, text)
    return row
  }))
  if (atEnd) messages.scrollTop = messages.scrollHeight
})
