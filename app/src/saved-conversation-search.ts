import type { ChatLog, ChatMessage, SavedChatCursor, SavedChatMessage, SavedNodeReader } from '../../src/chat.js'
import { refKey, refOf, resolveConversation } from '../../src/messages.js'

const PAGE = 48
const MAX_PAGES_PER_ACTION = 4
const MAX_RESULTS = 100
const MAX_CHANGES = 1200

export interface SavedSource {
  channel?: string
  label: string
  log?: ChatLog
  node?: SavedNodeReader
  nodeAllowed?: () => boolean
}
interface Reader {
  source: SavedSource
  cursor?: SavedChatCursor
  done: boolean
  changes: Map<string, SavedChatMessage>
  contexts: Map<string, SavedChatMessage[]>
}

const key = (m: ChatMessage) => refKey(refOf(m))
function unique(messages: ChatMessage[]): ChatMessage[] {
  return [...new Map(messages.map(m => [key(m), m])).values()]
}

/** A query holds a small neighbourhood around each match and the verified
 * mutations needed to interpret older pages. Unmatched text is released
 * between pages. Nothing is appended to the live log. */
export class SavedConversationSearch {
  readonly readers: Reader[]
  scanned = 0
  unreadable = 0
  issue = ''
  busy = false
  #turn = 0
  constructor(sources: SavedSource[], readonly source: 'device' | 'node' = 'device') {
    this.readers = sources.map(source => ({ source, done: !source.log || this.source === 'node' && !source.node, contexts: new Map(), changes: new Map() }))
  }
  get more(): boolean { return this.readers.some(r => !r.done) }
  get unavailable(): boolean { return this.readers.some(r => !r.source.log || this.source === 'node' && !r.source.node) }
  get full(): boolean { return this.readers.reduce((n, r) => n + r.contexts.size, 0) >= MAX_RESULTS }
  async step(current: () => boolean, loaded: (channel?: string) => ChatMessage[], matches: (m: ChatMessage) => boolean): Promise<void> {
    if (this.busy) return
    this.issue = ''
    this.busy = true
    try {
      for (let n = 0; n < MAX_PAGES_PER_ACTION && current() && !this.full; n++) {
        const active = this.readers.filter(r => !r.done)
        if (!active.length) break
        const reader = active[this.#turn++ % active.length]!
        const log = reader.source.log!
        const page = await log.readSavedPage(reader.cursor, PAGE, this.source === 'node' ? reader.source.node : undefined)
        if (!current() || log.closed) return
        const live = loaded(reader.source.channel)
        const pageMessages = page.items.map(item => item.message)
        const liveKeys = new Set(live.map(key))
        for (const item of page.items) {
          if (item.message.replaces !== undefined || item.message.retracts !== undefined) reader.changes.set(key(item.message), item)
        }
        if (reader.changes.size > MAX_CHANGES) {
          this.issue = 'This conversation has too many changes to check older messages safely in one search.'
          reader.done = true
          break
        }
        const resolved = resolveConversation(unique([...live, ...this.#changes(reader), ...pageMessages]))
        for (let i = 0; i < page.items.length && !this.full; i++) {
          const item = page.items[i]!
          const id = key(item.message)
          if (liveKeys.has(id)) continue
          const m = resolved.byKey.get(id)
          if (!m || m.retracted || !matches(m.shown)) continue
          const context = page.items.slice(Math.max(0, i - 2), i + 3)
          // A thread root in the same page belongs in the result's context,
          // even when messages in other threads have arrived in between.
          const parent = m.thread && page.items.find(row => key(row.message) === refKey(m.thread!))
          if (parent && !context.includes(parent)) context.push(parent)
          reader.contexts.set(id, context)
        }
        this.scanned += page.items.length
        this.unreadable += page.unreadable
        reader.cursor = page.next
        reader.done = !page.next
      }
    } catch (error) { this.issue = error instanceof Error ? error.message : 'The encrypted room archive could not be read.' }
    finally { this.busy = false }
  }

  #changes(reader: Reader): ChatMessage[] {
    return [...reader.changes.values()].filter(item => reader.source.log!.canShowSaved(item)).map(item => item.message)
  }

  hasMatch(channel: string | undefined, message: ChatMessage): boolean {
    return this.readers.some(r => r.source.channel === channel && r.contexts.has(key(message)))
  }

  messages(channel: string | undefined, log: ChatLog | undefined): ChatMessage[] {
    const reader = this.readers.find(r => r.source.channel === channel && r.source.log === log)
    if (!reader || !log || log.closed || this.source === 'node' && !reader.source.nodeAllowed?.()) return []
    const matches: ChatMessage[] = []
    for (const [id, context] of reader.contexts) {
      const item = context.find(item => key(item.message) === id)
      if (item && log.canShowSaved(item)) matches.push(item.message)
    }
    return unique([...matches, ...this.#changes(reader)])
  }

  context(channel: string | undefined, log: ChatLog | undefined, message: ChatMessage, live: ChatMessage[]): ChatMessage[] | undefined {
    const reader = this.readers.find(r => r.source.channel === channel && r.source.log === log)
    const group = reader?.contexts.get(key(message))
    if (!reader || !group || !log || log.closed || this.source === 'node' && !reader.source.nodeAllowed?.()) return
    const rows = group.filter(item => log.canShowSaved(item)).map(item => item.message)
    const refs = new Set(rows.map(key))
    const changes = [...this.#changes(reader), ...live.filter(m => m.replaces !== undefined || m.retracts !== undefined)]
    // Include chained edits only for messages in this neighbourhood.
    const selected = new Map<string, ChatMessage>()
    for (let depth = 0; depth < 8; depth++) {
      const previous = selected.size
      for (const m of changes) {
        const id = m.replaces ?? m.retracts
        if (id !== undefined && refs.has(refKey({ participant: m.participant, messageId: id }))) {
          selected.set(key(m), m)
          refs.add(key(m))
        }
      }
      if (selected.size === previous) break
    }
    return unique([...rows, ...selected.values()])
  }
}
