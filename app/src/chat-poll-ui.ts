import {
  chatPollResultText, MAX_POLL_OPTIONS, MAX_POLL_OPTION, MAX_POLL_QUESTION,
  normaliseChatPoll, type ChatPollResult, type OpenChatPoll,
} from '../../src/chat-polls.js'
import './chat-poll-ui.css'

function button(label: string): HTMLButtonElement {
  const element = document.createElement('button')
  element.type = 'button'
  element.textContent = label
  return element
}

export function createPoll(post: (poll: OpenChatPoll) => Promise<void>, signal?: AbortSignal): void {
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
  const actions = document.createElement('div')
  actions.className = 'chatPollActions'
  actions.append(cancel, submit)
  form.append(title, privacy, question, options, add, binary, status, actions)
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
  const close = () => dialog.close()
  signal?.addEventListener('abort', close, { once: true })
  dialog.addEventListener('close', () => {
    signal?.removeEventListener('abort', close)
    dialog.remove()
  })
  dialog.append(form)
  document.body.append(dialog)
  dialog.showModal()
}

export function pollCard(result: ChatPollResult, vote: ((option: number) => Promise<void | string>) | undefined,
  copy: (text: string) => Promise<boolean>): HTMLElement {
  const card = document.createElement('section')
  card.className = 'chatPollCard'
  card.setAttribute('aria-label', 'Poll: ' + result.poll.question)
  const question = document.createElement('strong')
  question.textContent = result.poll.question
  const options = document.createElement('ul')
  const status = document.createElement('span')
  status.setAttribute('role', 'status')
  const controls: HTMLButtonElement[] = []
  result.poll.options.forEach((option, index) => {
    const row = document.createElement('li')
    const label = document.createElement('span')
    label.textContent = option
    const count = document.createElement('span')
    const votes = result.counts[index]
    count.textContent = votes + (votes === 1 ? ' vote' : ' votes')
    if (vote) {
      const choose = button('')
      choose.append(label, count)
      choose.setAttribute('aria-pressed', String(result.selected === index))
      controls.push(choose)
      choose.onclick = event => {
        event.stopPropagation()
        if (result.selected === index) return
        controls.forEach(control => { control.disabled = true })
        void vote(index).then(feedback => {
          status.textContent = feedback ?? 'Vote queued.'
        }, () => {
          status.textContent = 'The vote could not be queued. Try again.'
        }).finally(() => controls.forEach(control => { control.disabled = false }))
      }
      row.append(choose)
    } else {
      row.append(label, count)
    }
    options.append(row)
  })
  const share = button('Share results')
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
    privacy.textContent = 'Room members can see how you vote.'
    card.append(privacy)
  }
  card.append(share, status)
  return card
}
