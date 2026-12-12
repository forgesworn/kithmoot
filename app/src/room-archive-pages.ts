import type { ArchiveQuery } from '../../src/archive.js'
import type { ArchivedRecord } from './room-archive.js'

/** Only the directory and the pages touched by the requested interval are
 * opened. Their names, event IDs, ordering and quiet provenance stay sealed. */
interface Envelope { key: string; stream: string; nonce: Uint8Array<ArrayBuffer>; bytes: ArrayBuffer; revision: string }
// Optional trailing fields keep existing v2 pages readable. Expiry times
// stay inside the same encrypted envelopes as event IDs and timestamps.
export type ArchiveEntry = [at: number, id: string, quiet: boolean, deadline?: number]
type Entry = ArchiveEntry
type Page = [key: string, oldestAt: number, oldestId: string, count: number, earliest?: number]
interface Directory { revision?: string; pages: Page[]; indexed: boolean; after?: string; unreadable?: boolean }
const PAGE = 128
export const nextArchiveExpiry = (dir: Directory): number =>
  dir.pages.reduce((next, page) => Math.min(next, page[4] ?? Infinity), Infinity)
const order = (a: Entry, b: Entry) => b[0] - a[0] || (a[1] < b[1] ? 1 : a[1] > b[1] ? -1 : 0)
const end = (p: Page): Entry => [p[1], p[2], false]
const keyRange = (stream: string, after = '') => IDBKeyRange.bound([stream, after], [stream, []], true)

function get<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error) })
}
function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onabort = tx.onerror = () => reject(tx.error ?? Error('The archive transaction was interrupted.'))
  })
}

export class ArchivePageChanged extends Error {
  constructor() { super('Saved history changed while reading. Try again.') }
}

export class BrowserArchivePages {
  constructor(private database: () => Promise<IDBDatabase>) {}

  async hasSavedRecords(): Promise<boolean> {
    return !!await get((await this.database()).transaction('events').objectStore('events').openKeyCursor())
  }

  async #get(key: string): Promise<Envelope | undefined> {
    return get((await this.database()).transaction('pages').objectStore('pages').get(key))
  }

  async #open<T>(record: Envelope, key: string, stream: string, seal: CryptoKey): Promise<T> {
    if (record.key !== key || record.stream !== stream) throw Error('The saved history index is unreadable.')
    const aad = new TextEncoder().encode('kithmoot.room-archive.page.v1:' + stream + ':' + key)
    const bytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: record.nonce, additionalData: aad }, seal, record.bytes)
    return JSON.parse(new TextDecoder().decode(bytes)) as T
  }

  async #seal(value: unknown, key: string, stream: string, seal: CryptoKey): Promise<Envelope> {
    const nonce = crypto.getRandomValues(new Uint8Array(12))
    const aad = new TextEncoder().encode('kithmoot.room-archive.page.v1:' + stream + ':' + key)
    const bytes = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad }, seal, new TextEncoder().encode(JSON.stringify(value)))
    return { key, stream, nonce, bytes, revision: crypto.randomUUID() }
  }

  async #entries(page: Page, stream: string, seal: CryptoKey): Promise<Entry[]> {
    const value = await this.#get(page[0])
    if (!value) throw new ArchivePageChanged()
    return this.#open(value, page[0], stream, seal)
  }

  /** One opaque handle per conversation. Do not open event bodies or scan
   * every history page just because the app has resumed. */
  async streams(): Promise<string[]> {
    const store = (await this.database()).transaction('pages').objectStore('pages')
    const index = store.index('stream')
    // WebKit can reject a nextunique cursor on an empty index, including
    // during a v1 upgrade. Probe one key in this same read transaction so
    // an empty directory is distinguished from an actual storage failure.
    if (!(await get(index.getAllKeys(undefined, 1))).length) return []
    const request = index.openKeyCursor(null, 'nextunique')
    const streams: string[] = []
    return new Promise((resolve, reject) => {
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        if (!request.result) return resolve(streams)
        streams.push(String(request.result.key))
        request.result.continue()
      }
    })
  }

  /** Install new entries and advance the legacy cursor in the same transaction
   * as their ciphertext and directory. A concurrent writer retries from the
   * winning directory revision. A browser with only v1 records upgrades one
   * bounded batch at a time; older search can resume after closing the tab. */
  async update(stream: string, seal: CryptoKey, incoming: { entry: Entry; record: ArchivedRecord }[],
    inspect: ((r: ArchivedRecord) => Promise<Entry | undefined>) | undefined, handle: (id: string) => Promise<string>, cap: number,
    now: number, observed: readonly Entry[] = []): Promise<Directory> {
    const db = await this.database()
    const tryUpdate = async (): Promise<Directory | undefined> => {
      const header = await this.#get(stream)
      const dir: Directory = header ? await this.#open(header, stream, stream, seal) : { pages: [], indexed: false }
      // Without an inspector this is a sweep, never a legacy import. A
      // concurrent forget must not be undone by a stale observation.
      if ((dir.indexed || !inspect) && !incoming.length && !observed.length && nextArchiveExpiry(dir) > now) return { ...dir, revision: header?.revision }
      const legacy = dir.indexed || !inspect ? [] : await get(db.transaction('events').objectStore('events').index('streamKey').getAll(keyRange(stream, dir.after), PAGE)) as ArchivedRecord[]
      const additions: { entry: Entry; record?: ArchivedRecord }[] = []
      for (const record of legacy) {
        const entry = await inspect!(record)
        if (entry) additions.push({ entry })
        else dir.unreadable = true
      }
      if (legacy.length) dir.after = legacy[legacy.length - 1]!.key
      if (inspect && legacy.length < PAGE) { dir.indexed = true; delete dir.after }
      const opened = new Map<string, Entry[]>()
      const changed = new Map<string, Entry[]>()
      const records = new Map<string, ArchivedRecord>()
      const removed: string[] = [], deletedPages: string[] = []
      const entries = async (page: Page): Promise<Entry[]> => {
        const current = changed.get(page[0]) ?? opened.get(page[0]) ?? await this.#entries(page, stream, seal)
        opened.set(page[0], current)
        return current
      }
      const describe = (key: string, rows: Entry[]): Page => {
        const last = rows[rows.length - 1]!
        changed.set(key, rows)
        const earliest = rows.reduce((at, row) => Math.min(at, row[3] ?? Infinity), Infinity)
        return Number.isFinite(earliest) ? [key, last[0], last[1], rows.length, earliest] : [key, last[0], last[1], rows.length]
      }
      for (const { entry, record } of [...additions, ...incoming]) {
        let index = dir.pages.findIndex(page => order(entry, end(page)) <= 0)
        if (index < 0) index = Math.max(0, dir.pages.length - 1)
        const page = dir.pages[index]
        const rows = page ? await entries(page) : []
        const existing = rows.find(row => row[1] === entry[1])
        // A quiet observation upgrades an ordinary copy. Later ordinary
        // duplicates never overwrite the quiet ciphertext.
        if (existing && (existing[2] || !entry[2])) {
          if (entry[3] !== undefined && (existing[3] === undefined || (page![4] ?? Infinity) > entry[3])) {
            existing[3] = entry[3]
            dir.pages[index] = describe(page![0], rows)
          }
          continue
        }
        if (existing) {
          existing[2] = true
          if (entry[3] !== undefined) existing[3] = entry[3]
        }
        else { rows.push(entry); rows.sort(order) }
        if (record) records.set(record.key, record)
        const split = rows.length > PAGE ? rows.splice(PAGE / 2) : []
        dir.pages.splice(index, page ? 1 : 0, describe(page?.[0] ?? crypto.randomUUID(), rows),
          ...(split.length ? [describe(crypto.randomUUID(), split)] : []))
      }
      // Older v2 indexes have no deadlines. Learn these only from opened,
      // authenticated records. Never recreate a row that another tab removed.
      for (const entry of observed) {
        const index = dir.pages.findIndex(page => order(entry, end(page)) <= 0)
        const page = dir.pages[index]
        const rows = page && await entries(page)
        const existing = rows?.find(row => row[1] === entry[1])
        if (existing && entry[3] !== undefined && (existing[3] !== entry[3] || (page![4] ?? Infinity) > entry[3])) {
          existing[3] = entry[3]
          dir.pages[index] = describe(page![0], rows!)
        } else if (!existing && entry[3] !== undefined && entry[3] <= now) {
          // Migration can also reach a legacy record before it is indexed.
          removed.push(await handle(entry[1]))
        }
      }
      for (let i = dir.pages.length - 1; i >= 0; i--) {
        const page = dir.pages[i]!
        if ((page[4] ?? Infinity) > now) continue
        const rows = await entries(page)
        const live: Entry[] = []
        for (const row of rows) {
          if ((row[3] ?? Infinity) > now) live.push(row)
          else {
            const key = await handle(row[1])
            records.delete(key)
            removed.push(key)
          }
        }
        if (live.length) dir.pages[i] = describe(page[0], live)
        else {
          dir.pages.splice(i, 1)
          changed.delete(page[0])
          deletedPages.push(page[0])
        }
      }
      if (!inspect && !changed.size && !deletedPages.length && !removed.length) return { ...dir, revision: header?.revision }
      let excess = dir.pages.reduce((sum, p) => sum + p[3], 0) - cap
      while (excess > 0) {
        const page = dir.pages.pop()!
        const rows = await entries(page)
        const dropped = rows.splice(Math.max(0, rows.length - excess))
        for (const row of dropped) { const key = await handle(row[1]); records.delete(key); removed.push(key) }
        excess -= dropped.length
        if (rows.length) dir.pages.push(describe(page[0], rows))
        else { changed.delete(page[0]); deletedPages.push(page[0]) }
      }
      const sealed = await Promise.all([...changed].map(([key, rows]) => this.#seal(rows, key, stream, seal)))
      const directory = header || inspect ? await this.#seal(dir, stream, stream, seal) : undefined
      if (directory) sealed.push(directory)
      const tx = db.transaction(['pages', 'events'], 'readwrite')
      const pages = tx.objectStore('pages'), events = tx.objectStore('events')
      const current: Envelope | undefined = await get(pages.get(stream))
      if (current?.revision !== header?.revision) { await done(tx); return }
      for (const value of sealed) pages.put(value)
      for (const value of records.values()) events.put(value)
      for (const key of removed) events.delete(key)
      for (const key of deletedPages) pages.delete(key)
      await done(tx)
      return { ...dir, revision: directory?.revision }
    }
    for (let attempt = 0; attempt < 12; attempt++) {
      try {
        const result = await tryUpdate()
        if (result) return result
      } catch (error) {
        // A competing expiry or forget can remove a page even before we
        // reach the revision check. Retry the complete write in that case.
        if (!(error instanceof ArchivePageChanged)) throw error
      }
    }
    throw Error('Saved history is changing in another window. Try again.')
  }

  async read(dir: Directory, stream: string, seal: CryptoKey, query: ArchiveQuery, handle: (id: string) => Promise<string>, untracked: Set<string>): Promise<ArchivedRecord[]> {
    if (!dir.indexed && query.checked) throw Error('Preparing older saved messages. Search again to continue.')
    if (!dir.indexed || dir.unreadable) query.onIncomplete?.()
    const ids: string[] = []
    const before = query.before && [query.before.at, query.before.id, false] as Entry
    for (const page of dir.pages) {
      if (before && order(end(page), before) <= 0) continue
      for (const entry of await this.#entries(page, stream, seal)) {
        if ((query.since !== undefined && entry[0] < query.since) || (before && order(entry, before) <= 0) || (query.reseedable && entry[2])) continue
        if (entry[3] === undefined || (page[4] ?? Infinity) > entry[3]) untracked.add(entry[1])
        ids.push(entry[1])
        if (ids.length >= query.limit) break
      }
      if (ids.length >= query.limit || (query.since !== undefined && page[1] < query.since)) break
    }
    if (!ids.length) {
      if ((await this.#get(stream))?.revision !== dir.revision) throw new ArchivePageChanged()
      return []
    }
    const keys = await Promise.all(ids.map(handle))
    const tx = (await this.database()).transaction(['events', 'pages'])
    const revision = get<Envelope | undefined>(tx.objectStore('pages').get(stream))
    const rows = await Promise.all(keys.map(key => get(tx.objectStore('events').get(key)) as Promise<ArchivedRecord | undefined>))
    if ((await revision)?.revision !== dir.revision) throw new ArchivePageChanged()
    if (query.checked && rows.some(row => !row)) throw Error('Some saved messages are missing from this device.')
    return rows.filter((row): row is ArchivedRecord => !!row)
  }

  async forget(stream: string): Promise<void> {
    const tx = (await this.database()).transaction(['pages', 'events'], 'readwrite')
    const completion = done(tx)
    for (const store of ['pages', 'events']) {
      const cursor = tx.objectStore(store).index('stream').openKeyCursor(IDBKeyRange.only(stream))
      cursor.onsuccess = () => {
        if (!cursor.result) return
        tx.objectStore(store).delete(cursor.result.primaryKey)
        cursor.result.continue()
      }
    }
    await completion
  }
}
