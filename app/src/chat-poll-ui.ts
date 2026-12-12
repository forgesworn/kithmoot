import {
  chatPollResultText, MAX_POLL_OPTIONS, MAX_POLL_OPTION, MAX_POLL_QUESTION,
  normaliseChatPoll, type ChatPollResult, type OpenChatPoll,
} from '../../src/chat-polls.js'
import { icon } from './icons.js'
import './chat-poll-ui.css'

function button(label: string): HTMLButtonElement {
  const element = document.createElement('button')
  element.type = 'button'
  element.textContent = label
  return element
}

export function createPoll(post: (poll: OpenChatPoll) => Promise<void>, signal?: AbortSignal): void {
  if (signal?.aborted) return
  const dialog = document.createElement('dialog')
  dialog.className = 'chatPollDialog'
  dialog.setAttribute('aria-labelledby', 'chatPollTitle')
  const form = document.createElement('form')
  const title = document.createElement('h2')
  title.id = 'chatPollTitle'
  title.textContent = 'Create a poll'
  const privacy = document.createElement('p')
  privacy.textContent = 'Votes are visible to room members and are linked to your room identity.'
  const input = (name: string, limit: number): HTMLInputElement => {
    const field = document.createElement('input')
    field.type = 'text'
    field.required = true
    field.maxLength = limit
    field.placeholder = name
    field.setAttribute('aria-label', name)
    return field
  }
  const question = input('Question', MAX_POLL_QUESTION)
  question.autofocus = true
  const options = document.createElement('div')
  const fields = [
    input('Option 1', MAX_POLL_OPTION),
    input('Option 2', MAX_POLL_OPTION),
  ]
  options.className = 'chatPollFields'
  options.append(...fields)
  const add = button('Add option')
  add.onclick = () => {
    if (fields.length >= MAX_POLL_OPTIONS) return
    const field = input('Option ' + (fields.length + 1), MAX_POLL_OPTION)
    field.required = false
    fields.push(field)
    options.append(field)
    field.focus()
    add.disabled = fields.length === MAX_POLL_OPTIONS
  }
  const binary = button('Use Yes and No')
  binary.onclick = () => {
    fields[0]!.value = 'Yes'
    fields[1]!.value = 'No'
  }
  const status = document.createElement('p')
  status.setAttribute('role', 'status')
  const cancel = button('Cancel')
  cancel.onclick = () => dialog.close()
  const submit = button('Post poll')
  submit.type = 'submit'
  submit.className = 'primary'
  const actions = document.createElement('div')
  actions.className = 'chatPollActions'
  actions.append(cancel, submit)
  const editor = document.createElement('div')
  editor.className = 'chatPollEditor'
  editor.append(title, privacy, question, options, add, binary, status)
  form.append(editor, actions)
  form.onsubmit = event => {
    event.preventDefault()
    const poll = normaliseChatPoll({ kind: 'open', question: question.value,
      options: fields.map(field => field.value.trim()).filter(Boolean) })
    if (poll?.kind !== 'open') {
      status.textContent = 'Enter a question and at least two different options.'
      return
    }
    const controls = [question, ...fields, add, binary, submit, cancel]
    for (const control of controls) control.disabled = true
    status.textContent = ''
    void post(poll).then(() => dialog.close(), () => {
      for (const control of controls) control.disabled = false
      add.disabled = fields.length === MAX_POLL_OPTIONS
      status.textContent = 'The poll could not be queued. Try again.'
      submit.focus()
    })
  }
  dialog.addEventListener('cancel', event => { if (submit.disabled) event.preventDefault() })
  const viewport = window.visualViewport
  const viewportListeners = new AbortController()
  const keepFocusedFieldVisible = () => {
    const field = document.activeElement
    if (!(field instanceof HTMLInputElement) || !editor.contains(field)) return
    const fieldBounds = field.getBoundingClientRect()
    const editorBounds = editor.getBoundingClientRect()
    const top = editorBounds.top + 8
    const bottom = editorBounds.bottom - 8
    if (fieldBounds.top < top) editor.scrollTop += fieldBounds.top - top
    else if (fieldBounds.bottom > bottom) editor.scrollTop += fieldBounds.bottom - bottom
  }
  const fitViewport = () => {
    if (!viewport) return
    dialog.style.setProperty('--poll-viewport-height', `${viewport.height}px`)
    dialog.style.setProperty('--poll-viewport-top', `${viewport.offsetTop}px`)
    keepFocusedFieldVisible()
  }
  editor.addEventListener('focusin', keepFocusedFieldVisible)
  viewport?.addEventListener('resize', fitViewport, { signal: viewportListeners.signal })
  viewport?.addEventListener('scroll', fitViewport, { signal: viewportListeners.signal })
  const close = () => dialog.close()
  signal?.addEventListener('abort', close, { once: true })
  dialog.addEventListener('close', () => {
    signal?.removeEventListener('abort', close)
    viewportListeners.abort()
    dialog.remove()
  }, { once: true })
  fitViewport()
  dialog.append(form)
  document.body.append(dialog)
  dialog.showModal()
}

export function pollCard(result: ChatPollResult, vote: ((option: number) => Promise<void | string>) | undefined,
  copy: (text: string) => Promise<boolean>, pendingOption?: number): HTMLElement {
  const card = document.createElement('section')
  card.className = 'chatPollCard'
  card.setAttribute('aria-label', 'Poll: ' + result.poll.question)
  const question = document.createElement('strong')
  question.className = 'chatPollQuestion'
  question.textContent = result.poll.question
  const options = document.createElement('ul')
  options.className = 'chatPollOptions'
  const status = document.createElement('span')
  status.setAttribute('role', 'status')
  const total = result.counts.reduce((sum, count) => sum + count, 0)
  const controls: HTMLButtonElement[] = []
  result.poll.options.forEach((option, index) => {
    const row = document.createElement('li')
    const choice = vote ? button('') : document.createElement('div')
    const selected = (pendingOption ?? result.selected) === index
    choice.className = 'chatPollOption'
    choice.classList.toggle('chatPollOptionSelected', selected)
    if (vote || selected) {
      const marker = document.createElement('span')
      marker.className = 'chatPollMarker'
      marker.setAttribute('aria-hidden', 'true')
      if (selected) marker.append(icon(pendingOption === undefined ? 'check' : 'clock'))
      choice.append(marker)
    }
    const label = document.createElement('span')
    label.className = 'chatPollOptionLabel'
    label.textContent = option
    const count = document.createElement('span')
    count.className = 'chatPollCount'
    const votes = result.counts[index] ?? 0
    count.textContent = votes + (votes === 1 ? ' vote' : ' votes')
    const meter = document.createElement('span')
    meter.className = 'chatPollMeter'
    meter.setAttribute('aria-hidden', 'true')
    meter.style.setProperty('--vote-share', (total ? votes / total * 100 : 0) + '%')
    choice.append(label, count, meter)
    if (choice instanceof HTMLButtonElement && vote) {
      choice.setAttribute('aria-pressed', String(selected))
      controls.push(choice)
      choice.onclick = event => {
        event.stopPropagation()
        if (selected) return
        controls.forEach(control => { control.disabled = true })
        void vote(index).then(feedback => {
          status.textContent = feedback ?? 'Vote queued.'
        }, () => {
          status.textContent = 'The vote could not be queued. Try again.'
        }).finally(() => controls.forEach(control => { control.disabled = false }))
      }
    }
    row.append(choice)
    options.append(row)
  })
  const footer = document.createElement('div')
  footer.className = 'chatPollFooter'
  const summary = document.createElement('span')
  summary.textContent = total + (total === 1 ? ' vote total' : ' votes total')
  const share = button('Share results')
  share.prepend(icon('share'))
  share.onclick = async event => {
    event.stopPropagation()
    const text = chatPollResultText(result)
    if (navigator.canShare?.({ text })) {
      try { await navigator.share({ text }); return } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return
      }
    }
    status.textContent = await copy(text) ? 'Results copied.' : 'Could not copy the results.'
  }
  card.append(question, options)
  if (vote) {
    const privacy = document.createElement('small')
    privacy.className = 'chatPollPrivacy'
    privacy.textContent = 'Room members can see how you vote.'
    card.append(privacy)
  }
  if (pendingOption !== undefined) {
    const pending = document.createElement('small')
    pending.className = 'chatPollPrivacy'
    pending.textContent = 'Vote for ' + result.poll.options[pendingOption] + ' awaiting confirmation.'
    card.append(pending)
  }
  footer.append(summary, share)
  card.append(footer, status)
  return card
}
