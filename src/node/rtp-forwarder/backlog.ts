/** How long a packet may have waited, unread, in this process's own socket.
 *
 * The system keeps several seconds of unread packets for each connection. A
 * forwarder that is held up, and then only just keeps pace, would pass every
 * packet on that much late for the rest of the call. A sender's timestamps
 * cannot show this: they also run late on a slow network, where the sound
 * should still go through. An emptied socket can. Everything read since then
 * is at most that old. */
const now = () => performance.now()
/** Libuv takes at most 32 packets from one socket before it serves the
 * others. Fewer than that and the socket is empty. Some of the packets are
 * not media and are not counted, so allow for those. */
export const FULL_READ = 24
const BEAT_MS = 20

export class Backlog {
  #count = 0
  #emptied: number
  constructor(private readonly clock = now) { this.#emptied = clock() }
  read(): void { this.#count++ }
  /** The process has read what it could from every socket, once. */
  turned(): void {
    if (this.#count < FULL_READ) this.#emptied = this.clock()
    this.#count = 0
  }
  /** Never less than a packet being read now has waited. */
  get waitedMs(): number { return this.clock() - this.#emptied }
}

/** Marks the end of each turn of the event loop in which something was read,
 * and goes on turning when nothing is, so that silence is not a backlog. */
export function watchTurns(turned: () => void): { read(): void; close(): void } {
  let marked = false, closed = false
  const mark = () => {
    if (marked || closed) return
    marked = true
    // Runs directly after the sockets have been read.
    setImmediate(() => { marked = false; if (!closed) turned() })
  }
  const beat = setInterval(mark, BEAT_MS)
  beat.unref()
  return { read: mark, close() { closed = true; clearInterval(beat) } }
}
