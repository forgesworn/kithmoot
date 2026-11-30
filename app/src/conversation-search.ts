import type { ChatLog, ChatMessage, SavedNodeReader } from '../../src/chat.js'
import { refKey, refOf, resolveConversation, type ResolvedMessage } from '../../src/messages.js'
import { plainMessageText } from './message-tables.js'

import { SavedConversationSearch } from './saved-conversation-search.js'

export interface SearchConversation {
  log?: ChatLog
  node?: SavedNodeReader
  nodeAllowed?: () => boolean
  channel: string | undefined
  label: string
  messages: ChatMessage[]
}

interface SearchResult {
  channel: string | undefined
  label: string
  message: ResolvedMessage
}

const resultKey = (result: SearchResult): string =>
  JSON.stringify([result.channel ?? '', result.message.original.participant, result.message.original.id])

/** Searches the room's already decrypted history. Queries and results stay
 * in this tab; searching never subscribes to another room or fetches files. */
export class ConversationSearch {
  readonly #dialog: HTMLDialogElement
  readonly #query: HTMLInputElement
  readonly #files: HTMLInputElement
  readonly #conversation: HTMLSelectElement
  readonly #results: HTMLElement
  readonly #status: HTMLElement
  readonly #back: HTMLButtonElement
  readonly #more: HTMLButtonElement
  readonly #log: HTMLElement
  readonly #select: (channel: string | undefined) => void
  #returnFocus: HTMLElement
  #conversations: SearchConversation[] = []
  #active: string | undefined
  #jump: SearchResult | undefined
  #lastResult: string | undefined
  readonly #source: HTMLSelectElement
  readonly #savedButton: HTMLButtonElement
  readonly #savedStatus: HTMLElement
  readonly #latest: HTMLButtonElement
  readonly #repaint: () => void
  #saved?: SavedConversationSearch
  #view?: { search: SavedConversationSearch; channel?: string; message: ChatMessage }
  #limit = 100
  #name: (message: ChatMessage) => string = message => message.name ?? message.participant.slice(0, 8)

  constructor(root: Document, select: (channel: string | undefined) => void, repaint: () => void) {
    this.#source = root.getElementById('savedSearchSource') as HTMLSelectElement
    this.#select = select
    this.#repaint = repaint
    this.#savedButton = root.getElementById('searchSavedHistory') as HTMLButtonElement
    this.#savedStatus = root.getElementById('savedSearchCoverage')!
    this.#latest = root.getElementById('returnToLatest') as HTMLButtonElement
    this.#latest.addEventListener('click', () => { this.clearContext(); this.#repaint(); this.#log.scrollTop = this.#log.scrollHeight })
    this.#savedButton.addEventListener('click', () => void this.#searchSaved())
    this.#dialog = root.getElementById('conversationSearch') as HTMLDialogElement
    this.#query = root.getElementById('messageSearchQuery') as HTMLInputElement
    this.#files = root.getElementById('messageSearchFiles') as HTMLInputElement
    this.#conversation = root.getElementById('messageSearchConversation') as HTMLSelectElement
    this.#results = root.getElementById('messageSearchResults')!
    this.#status = root.getElementById('messageSearchStatus')!
    this.#back = root.getElementById('backToSearch') as HTMLButtonElement
    this.#more = root.getElementById('messageSearchMore') as HTMLButtonElement
    this.#returnFocus = root.getElementById('roomMenu')!
    this.#log = root.getElementById('chatLog')!
    const refine = () => { this.#saved = undefined; this.#limit = 100; this.#render() }
    this.#query.addEventListener('input', refine)
    this.#source.addEventListener('change', refine)
    this.#files.addEventListener('change', refine)
    this.#conversation.addEventListener('change', refine)
    this.#more.addEventListener('click', () => {
      const firstNew = this.#limit
      this.#limit += 100
      this.#render()
      this.#results.querySelectorAll<HTMLButtonElement>('button')[firstNew]?.focus()
    })
    this.#back.addEventListener('click', () => {
      this.#returnFocus = this.#back
      this.#render()
      this.#dialog.showModal()
      const result = Array.from(this.#results.querySelectorAll<HTMLButtonElement>('button'))
        .find(button => button.dataset.resultKey === this.#lastResult)
      ;(result ?? this.#query).focus({ preventScroll: true })
    })
    // Search inputs consume Escape to clear their value in some browsers.
    this.#dialog.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.isComposing) return
      event.preventDefault()
      this.#dialog.close()
    }, { capture: true })
    root.getElementById('messageSearchClose')!.addEventListener('click', () => this.#dialog.close())
    this.#dialog.addEventListener('close', () => {
      const jump = this.#jump
      this.#jump = undefined
      if (jump) {
        // The selected message receives focus after dialog restoration.
        const target = Array.from(this.#log.querySelectorAll<HTMLElement>('[data-message-id]'))
          .find(element => element.dataset.messageId === jump.message.original.id && element.dataset.messageAuthor === jump.message.original.participant)
        if (target) {
          this.#log.querySelector('.searchTarget')?.classList.remove('searchTarget')
          target.classList.add('searchTarget')
          target.tabIndex = -1
          target.focus({ preventScroll: true })
          target.scrollIntoView({ block: 'center' })
        } else this.#log.focus({ preventScroll: true })
        return
      }
      this.#saved = undefined
      this.clearContext(true)
      this.#query.value = ''
      this.#files.checked = false
      this.#results.replaceChildren()
      this.#status.textContent = ''
      this.#back.hidden = true
      this.#lastResult = undefined
      // Back to results is a way into the search, so focus returns to where a
      // search starts: the header's icon, or the menu where the header has none.
      const search = root.getElementById('chatSearch')!
      const opener = this.#returnFocus === this.#back ? (search.getClientRects().length ? search : root.getElementById('roomMenu')!) : this.#returnFocus
      opener.focus({ preventScroll: true })
    })
  }

  get readingSaved(): boolean { return !!this.#view }
  clearContext(repaint = false): void {
    const wasShowing = this.readingSaved
    this.#view = undefined
    this.#latest.hidden = true
    if (wasShowing && repaint) this.#repaint()
  }

  visibleContext(channel: string | undefined, live: ChatMessage[]): ChatMessage[] | undefined {
    if (!this.#view || this.#view.channel !== channel) return
    const log = this.#conversations.find(c => c.channel === channel)?.log
    return this.#view.search.context(channel, log, this.#view.message, live)
  }

  reset(): void {
    this.clearContext()
    this.#saved = undefined
    this.#jump = undefined
    this.#lastResult = undefined
    this.#conversations = []
    this.#active = undefined
    this.#query.value = ''
    this.#files.checked = false
    this.#results.replaceChildren()
    this.#status.textContent = ''
    this.#back.hidden = true
    this.#dialog.close()
  }

  update(conversations: SearchConversation[], active: string | undefined, name: (message: ChatMessage) => string): void {
    this.#conversations = conversations
    this.#active = active
    this.#name = name
    if (this.#dialog.open) this.#render()
  }

  open(returnFocus?: HTMLElement, scope: 'room' | 'conversation' = 'room'): void {
    if (this.#dialog.open) return
    this.clearContext(true)
    this.#source.value = 'device'
    this.#saved = undefined
    this.#returnFocus = returnFocus ?? this.#dialog.ownerDocument.getElementById('roomMenu')!
    this.#query.value = ''
    this.#files.checked = false
    this.#back.hidden = true
    this.#lastResult = undefined
    this.#limit = 100
    this.#options(scope === 'room' ? '*' : this.#active ?? '')
    this.#render()
    this.#dialog.showModal()
    this.#query.focus()
  }

  #options(selected: string): void {
    const options = [['*', 'All conversations'], ...this.#conversations.map(conversation => [conversation.channel ?? '', conversation.label])]
    // Leave a focused select in place when only messages, not channels, change.
    if (JSON.stringify(Array.from(this.#conversation.options, option => [option.value, option.text])) !== JSON.stringify(options)) {
      this.#conversation.replaceChildren(...options.map(([value, label]) => new Option(label, value)))
    }
    this.#conversation.value = options.some(([value]) => value === selected) ? selected : '*'
  }

  #matches(message: ChatMessage): boolean {
    if (this.#files.checked && !message.attachments?.length) return false
    return [message.text, this.#name(message), message.name ?? '',
      ...(message.attachments ?? []).map(file => file.name ?? 'Encrypted file')]
      .join('\n').toLocaleLowerCase().includes(this.#query.value.trim().toLocaleLowerCase())
  }

  async #searchSaved(): Promise<void> {
    const scope = this.#conversation.value
    const saved = this.#saved ??= new SavedConversationSearch(this.#conversations.filter(c => scope === '*' || scope === (c.channel ?? '')), this.#source.value === 'node' ? 'node' : 'device')
    const more = saved.step(() => this.#saved === saved && this.#dialog.open,
      channel => this.#conversations.find(c => c.channel === channel)?.messages ?? [], m => this.#matches(m))
    this.#render()
    await more
    if (this.#saved === saved && this.#dialog.open) this.#render()
  }

  #render(): void {
    this.#options(this.#conversation.value)
    const query = this.#query.value.trim().toLocaleLowerCase()
    const filesOnly = this.#files.checked
    const scope = this.#conversation.value
    const focusedKey = (this.#results.ownerDocument.activeElement as HTMLElement | null)?.dataset.resultKey
    const entries: SearchResult[] = []
    let count = 0
    for (const conversation of this.#conversations) {
      if (scope !== '*' && scope !== (conversation.channel ?? '')) continue
      const recent = resolveConversation(conversation.messages)
      count += [...recent.byKey.values()].filter(m => !m.retracted).length
      const extra = this.#saved?.messages(conversation.channel, conversation.log) ?? []
      const combined = extra.length
        ? resolveConversation([...new Map([...extra, ...conversation.messages].map(m => [refKey(refOf(m)), m])).values()])
        : recent
      const walk = (message: ResolvedMessage): void => {
        if (!message.retracted && (recent.byKey.has(refKey(refOf(message.original))) || this.#saved?.hasMatch(conversation.channel, message.original))) entries.push({ channel: conversation.channel, label: conversation.label, message })
        for (const reply of message.replies) walk(reply)
      }
      for (const message of combined.stream) walk(message)
    }
    const label = scope === '*' ? 'All conversations' : this.#conversations.find(conversation => (conversation.channel ?? '') === scope)?.label ?? 'Conversation'
    this.#dialog.querySelector('#messageSearchScope')!.textContent =
      `${label} · ${count} loaded message${count === 1 ? '' : 's'}. Search stays on this device.`
    const saved = this.#saved
    const nodeAvailable = this.#conversations.some(c => c.node)
    if (this.#conversations.some(c => (scope === '*' || (c.channel ?? '') === scope) && c.log?.recentArchiveIncomplete))
      this.#dialog.querySelector('#messageSearchScope')!.append(' Some saved messages are still being indexed or could not be read.')
    this.#source.parentElement!.hidden = !nodeAvailable || (!query && !filesOnly)
    if (!nodeAvailable) this.#source.value = 'device'
    this.#savedButton.hidden = !query && !filesOnly
    this.#savedButton.disabled = !!saved && (saved.busy || !saved.more || saved.full)
    this.#savedButton.textContent = saved?.busy ? 'Searching saved messages…' : saved ? 'Search further back' : this.#source.value === 'node' ? 'Search room node' : 'Search saved messages'
    if (!saved) {
      this.#savedStatus.textContent = nodeAvailable ? 'This device and the room node can each be searched for older messages.'
        : 'Older messages on this device have not been searched. No remote room archive is available here.'
    } else {
      let coverage = saved.source === 'node' ? 'Reached the end of the results returned by this node. Its copy may be incomplete.'
        : 'Reached the end of the accessible saved history.'
      if (saved.unavailable || saved.unreadable || saved.issue) coverage = 'Coverage is incomplete.'
      if (saved.more) coverage = 'More saved history may be available.'
      if (saved.full) coverage = 'Result limit reached. Narrow your search.'
      if (saved.busy) coverage = 'Searching…'
      const where = saved.source === 'node' ? 'the room node' : 'this device'
      this.#savedStatus.textContent = [`Checked ${saved.scanned} saved record${saved.scanned === 1 ? '' : 's'} on ${where}.`,
        saved.issue, coverage, saved.unavailable ? 'Some conversations have no available saved source.' : '',
        saved.unreadable ? 'Some records could not be opened with the current room access.' : ''].filter(Boolean).join(' ')
    }
    this.#more.hidden = true
    if (!query && !filesOnly) {
      this.#results.replaceChildren()
      this.#status.textContent = 'Find a message, a person or a file name across this room. Choose Files only to browse shared files.'
      return
    }
    const matches = entries.filter(({ message }) => this.#matches(message.shown)).sort((a, b) => b.message.original.sentAt - a.message.original.sentAt || resultKey(b).localeCompare(resultKey(a)))
    this.#status.textContent = matches.length
      ? `${matches.length} matching message${matches.length === 1 ? '' : 's'}. Newest first.${matches.length > this.#limit ? ` Showing ${this.#limit}.` : ''}`
      : saved ? 'No matches in the messages checked.' : 'No matching messages in the loaded history. Try another word or conversation.'
    this.#more.hidden = matches.length <= this.#limit
    this.#more.textContent = `Show ${Math.min(100, Math.max(0, matches.length - this.#limit))} more results`

    // Relay replay, edits and profile updates can arrive between pointerdown
    // and pointerup. Keep a surviving result and its contents attached so
    // the browser delivers the click to the button the reader pressed.
    const visible = matches.slice(0, this.#limit)
    const keys = new Set(visible.map(resultKey))
    const buttons = new Map<string, HTMLButtonElement>()
    for (const button of this.#results.querySelectorAll<HTMLButtonElement>('button')) {
      const key = button.dataset.resultKey!
      if (keys.has(key)) buttons.set(key, button)
      else button.parentElement!.remove()
    }
    for (const [index, result] of visible.entries()) {
      const { shown: message, original } = result.message
      const key = resultKey(result)
      let button = buttons.get(key)
      if (!button) {
        button = document.createElement('button')
        button.type = 'button'
        button.dataset.resultId = original.id
        button.dataset.resultKey = key
        button.innerHTML = '<span class="searchConversation"></span><span class="searchSender"></span><time></time><span class="searchExcerpt"></span><span class="searchFiles"></span>'
        const item = document.createElement('li')
        item.append(button)
      }
      const item = button.parentElement!
      const position = this.#results.children[index] ?? null
      if (item !== position) this.#results.insertBefore(item, position)
      const setText = (selector: string, value: string): void => {
        const element = button.querySelector<HTMLElement>(selector)!
        if (element.textContent !== value) element.textContent = value
      }
      setText('.searchConversation', result.label)
      setText('.searchSender', `${this.#name(message)} · ${message.participant.slice(0, 8)}`)
      const time = button.querySelector('time')!
      const date = new Date(original.sentAt * 1000)
      time.dateTime = date.toISOString()
      setText('time', new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date))
      // A pasted table reads as rows here, as in the other previews.
      const words = plainMessageText(message.text)
      const at = words.toLocaleLowerCase().indexOf(query)
      const start = Math.max(0, at - 60)
      const excerpt = words.slice(start, start + 240)
      setText('.searchExcerpt', `${start ? '…' : ''}${excerpt}${start + excerpt.length < words.length ? '…' : ''}`)
      const files = message.attachments?.map(file => file.name ?? 'Encrypted file').join(' · ') ?? ''
      setText('.searchFiles', files)
      button.querySelector<HTMLElement>('.searchFiles')!.hidden = !files
      button.onclick = () => {
        this.#jump = result
        this.#lastResult = resultKey(result)
        this.#back.hidden = false
        // Keep the sheet open during the switch so landing at the bottom
        // cannot mark an unseen conversation read before the result is shown.
        if (result.channel !== this.#active) this.#select(result.channel)
        const source = this.#conversations.find(c => c.channel === result.channel)
        const oldView = this.readingSaved
        this.clearContext()
        if (source && !source.messages.some(m => m.id === original.id && m.participant === original.participant) &&
            this.#saved?.hasMatch(result.channel, original)) {
          this.#view = { search: this.#saved, channel: result.channel, message: original }
          this.#latest.hidden = false
        }
        if (oldView || this.readingSaved) this.#repaint()
        this.#dialog.close()
      }
      if (focusedKey === key) button.focus({ preventScroll: true })
    }
    // If a focused result is retracted, do not leave keyboard focus on body.
    if (focusedKey && !this.#results.querySelector('button:focus')) this.#query.focus({ preventScroll: true })
  }
}
