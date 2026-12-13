import { prepareCredential, readPoll, readTally } from './protocol.mjs'

const byId = id => document.getElementById(id)
const params = new URLSearchParams(location.hash.slice(1))
const host = params.get('host') ?? sessionStorage.getItem('kithmoot-audience-host')
if (params.has('host')) sessionStorage.setItem('kithmoot-audience-host', host)
const moderator = params.get('moderator')
byId('voting-pass').value = params.get('vote') ?? ''
byId('chat-pass').value = params.get('chat') ?? ''
if (location.hash) history.replaceState(null, '', location.pathname)
if (byId('chat-pass').value) byId('posting').open = true

async function request(path, payload) {
  const requestOptions = { credentials: 'omit', signal: AbortSignal.timeout(10_000) }
  if (payload) Object.assign(requestOptions, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
  })
  const result = await fetch(path, requestOptions)
  const value = await result.json()
  if (!result.ok) throw new Error(value.error || 'Request failed')
  return value
}

const messages = byId('chat')
const seen = new Map()
function showMessage(message) {
  if (seen.has(message.id)) return
  const nearEnd = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 60
  const item = document.createElement('li')
  const author = document.createElement('strong')
  author.textContent = message.name + ' '
  item.append(author, document.createTextNode(message.text))
  if (moderator) {
    for (const [label, action, id] of [['Hide message', 'hide', message.id], ['Mute writer', 'mute', message.writer]]) {
      const button = document.createElement('button')
      button.type = 'button'
      button.textContent = label
      button.addEventListener('click', async () => {
        try {
          await request('/moderate', { pass: moderator, action, id })
          byId('post-status').textContent = action === 'hide' ? 'Message hidden.' : 'Writer muted.'
          if (action === 'mute') button.disabled = true
        } catch (error) { byId('post-status').textContent = error.message }
      })
      item.append(button)
    }
  }
  seen.set(message.id, item)
  messages.append(item)
  if (seen.size > 80) hideMessage(seen.keys().next().value)
  if (nearEnd) messages.scrollTop = messages.scrollHeight
}

function hideMessage(id) {
  seen.get(id)?.remove()
  seen.delete(id)
}

const stream = new EventSource('/events')
stream.onopen = () => { byId('chat-status').textContent = 'Connected' }
function programmeState(state) {
  const panel = byId('programme')
  if (!panel || panel.dataset.state === 'ended') return
  panel.dataset.state = state
  panel.dispatchEvent(new Event('programme-state'))
}
stream.onerror = () => {
  byId('chat-status').textContent = 'Reconnecting…'
  programmeState('disconnected')
}
stream.addEventListener('programme-available', () => programmeState('available'))
stream.addEventListener('programme-ended', () => programmeState('ended'))
stream.addEventListener('snapshot', event => {
  seen.clear()
  messages.replaceChildren()
  for (const message of JSON.parse(event.data)) showMessage(message)
})
stream.addEventListener('chat', event => showMessage(JSON.parse(event.data)))
stream.addEventListener('hide', event => hideMessage(JSON.parse(event.data).id))
byId('chat-form').addEventListener('submit', async event => {
  event.preventDefault()
  const button = event.currentTarget.querySelector('button')
  const message = byId('message')
  button.disabled = true
  try {
    await request('/chat', { pass: byId('chat-pass').value, text: message.value })
    message.value = ''
    byId('post-status').textContent = 'Message sent.'
    message.focus()
  } catch (error) { byId('post-status').textContent = error.message }
  finally { button.disabled = false }
})

async function openPoll() {
  const status = byId('poll-status')
  if (!host) {
    status.textContent = 'Open the host’s audience link to verify the poll.'
    return
  }
  const { manifest, now, closed } = await request('/poll')
  const poll = readPoll(manifest, host)
  const storageKey = 'kithmoot-audience-ballot:' + poll.id
  const saved = JSON.parse(sessionStorage.getItem(storageKey) ?? '{}')
  const ballot = byId('ballot')
  const cast = byId('cast')
  const results = byId('results')
  const pass = byId('voting-pass')
  let pending
  let credential = saved.credential
  let submission = saved.submission
  const selected = () => new FormData(ballot).get('choice')
  const displayReceipt = receipt => {
    status.textContent = 'Vote accepted.'
    byId('receipt').textContent = 'Receipt ' + receipt
    byId('receipt').hidden = false
    ballot.hidden = true
  }
  byId('poll-heading').textContent = poll.question
  for (const { id, label } of poll.answers) {
    const entry = document.createElement('label')
    const input = document.createElement('input')
    input.type = 'radio'
    input.name = 'choice'
    input.value = id
    input.required = true
    input.checked = submission?.choice === id
    input.disabled = !!submission
    entry.append(input, document.createTextNode(label))
    byId('answers').append(entry)
  }
  async function showResults() {
    try {
      const tally = readTally(await request('/tally'), host, poll)
      byId('counts').replaceChildren(...tally.counts.map((row, index) => {
        const item = document.createElement('li')
        item.textContent = poll.answers[index].label + ' · ' + row.votes
        return item
      }))
      byId('counts').hidden = false
      ballot.hidden = true
      status.textContent = tally.turnout + (tally.turnout === 1 ? ' vote' : ' votes') + ' · Host signature verified'
      results.hidden = true
    } catch (error) { status.textContent = error.message }
  }
  results.addEventListener('click', showResults)
  async function claimCredential() {
    if (credential) return credential
    if (!pass.value.trim()) throw new Error('Enter your voting pass.')
    pending ??= await prepareCredential(poll, saved.request)
    sessionStorage.setItem(storageKey, JSON.stringify({ request: pending.state }))
    const response = await request('/issue', { pass: pass.value.trim(), blinded: pending.blinded })
    credential = await pending.finish(response.signature)
    sessionStorage.setItem(storageKey, JSON.stringify({ credential }))
    pass.value = ''
    pass.hidden = true
    byId('voting-pass-label').hidden = true
    return credential
  }
  const finish = () => { results.hidden = false; if (!submission) ballot.hidden = true }
  if (closed) finish()
  else {
    setTimeout(finish, Math.min(poll.closes - now, 2_147_483_647))
    status.textContent = 'Choose one answer.'
    ballot.hidden = false
  }
  if (saved.receipt) displayReceipt(saved.receipt)
  else if (submission) {
    ballot.hidden = false
    cast.textContent = 'Retry vote'
    pass.disabled = true
  } else if (!closed && (credential || pass.value)) {
    cast.disabled = true
    status.textContent = 'Preparing your ballot…'
    try {
      await claimCredential()
      pass.hidden = true
      byId('voting-pass-label').hidden = true
      status.textContent = 'Choose one answer.'
    } catch (error) { status.textContent = error.message }
    finally { cast.disabled = false }
  }
  ballot.addEventListener('submit', async event => {
    event.preventDefault()
    cast.disabled = true
    try {
      if (!submission) {
        const choice = selected()
        if (!choice) throw new Error('Choose an answer.')
        submission = { ...await claimCredential(), choice }
        sessionStorage.setItem(storageKey, JSON.stringify({ submission }))
        pass.value = ''
        pass.disabled = true
        byId('answers').querySelectorAll('input').forEach(input => { input.disabled = true })
        cast.textContent = 'Retry vote'
      }
      const { receipt } = await request('/vote', submission)
      sessionStorage.setItem(storageKey, JSON.stringify({ receipt }))
      displayReceipt(receipt)
    } catch (error) { status.textContent = error.message }
    finally { cast.disabled = false }
  })
}
void openPoll().catch(error => { byId('poll-status').textContent = error.message })
