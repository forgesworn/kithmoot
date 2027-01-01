import type { observedCallConnection } from './call-connection.js'

export interface CallConnectionsSnapshot {
  room: string[]
  people: { name: string; devices: { label: string; connection: ReturnType<typeof observedCallConnection>; playing: string[] }[] }[]
}

const line = (parent: Node, text: string, tag = 'p'): void => {
  const el = document.createElement(tag); el.textContent = text; parent.appendChild(el)
}

/** Poll only while open. No storage, clipboard export or network lookups. */
export class CallConnectionsPanel {
  #generation = 0
  #timer?: ReturnType<typeof setInterval>
  /** The opening whose read is still going. A slow read left over from an
   *  earlier opening must not hold up this one. */
  #reading?: number
  #signed = document.createElement('section')
  #connections = document.createElement('div')
  /** `signed` is read at once, apart from the connection statistics, which a
   *  browser can take over a second to answer. Empty: nothing is shown. */
  constructor(private host: HTMLElement, private read: () => Promise<CallConnectionsSnapshot>, private signed: () => string[] = () => []) {}

  setOpen(open: boolean): void {
    clearInterval(this.#timer)
    this.#timer = undefined
    this.#generation++
    this.#signed.replaceChildren()
    this.#connections.replaceChildren()
    this.host.replaceChildren()
    if (!open) return
    this.host.append(this.#signed, this.#connections)
    this.#timer = setInterval(() => void this.refresh(), 2000)
    void this.refresh()
  }

  /** The call changed: say so now instead of at the next poll. */
  signedChanged(): void {
    if (this.#timer === undefined) return
    const lines = this.signed()
    const shown = [...this.#signed.querySelectorAll('p')].map(p => p.textContent)
    if (lines.length === shown.length && lines.every((text, i) => text === shown[i])) return
    this.#signed.replaceChildren()
    if (!lines.length) return
    line(this.#signed, 'Signed media', 'h3')
    for (const text of lines) line(this.#signed, text)
  }

  private async refresh(): Promise<void> {
    this.signedChanged()
    const generation = this.#generation
    if (this.#reading === generation) return
    this.#reading = generation
    try {
      const snapshot = await this.read()
      if (generation !== this.#generation) return
      const content = document.createDocumentFragment()
      line(content, 'Room messages and signalling', 'h3')
      for (const text of snapshot.room) line(content, text)
      line(content, 'Media from this device', 'h3')
      if (!snapshot.people.length) line(content, 'No other devices on this call yet.')
      for (const person of snapshot.people) {
        const section = document.createElement('section')
        line(section, person.name, 'h4')
        for (const { label, connection, playing } of person.devices) {
          line(section, `${label} · ${connection.state}`)
          line(section, connection.route)
          line(section, connection.traffic)
          line(section, connection.audio)
          line(section, playing.length ? `Playback feeds · ${playing.join(' + ')}` : 'Playback feeds · None')
          line(section, connection.video)
        }
        content.append(section)
      }
      line(content, 'Updates every two seconds while open. These are this device’s observations; another person may use a different route. Direct connections may run over a VPN. A server name does not verify its operator. STUN helps find addresses; it does not carry call media.')
      this.#connections.replaceChildren(content)
    } catch {
      if (generation === this.#generation) this.#connections.textContent = 'Connection details unavailable. Retrying…'
    } finally { if (this.#reading === generation) this.#reading = undefined }
  }
}
