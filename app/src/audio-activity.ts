import './audio-activity.css'

export type AudioSignal = number | 'Muted' | 'Off' | 'Listen only' | 'Not played' | null

export interface ParticipantSignal {
  id: string
  label: string
  self?: boolean
  localMic?: boolean
  avatar?: { key: string; create: () => HTMLElement | undefined }
  signal: AudioSignal
  speaking: boolean
  away?: boolean
  waveformSource?: string
}

const FLAT_TRACE = 'M0 12H128'
const TRACE_VISIBLE_FRACTION = 0.01

interface SignalView {
  card: HTMLElement
  label: HTMLElement
  avatar: HTMLElement
  avatarKey?: string
  state: HTMLElement
  trace: SVGSVGElement
  envelope: SVGPathElement
  level: HTMLElement
}

function createSignal(person: ParticipantSignal, openMicrophone?: (opener: HTMLElement) => void): SignalView {
  const card = document.createElement('div')
  card.className = 'audioSignal'
  card.dataset.audioSignal = person.self ? 'mic' : 'participant'
  card.dataset.participant = person.id
  card.innerHTML = '<span class="audioSignalAvatar" aria-hidden="true"></span><span class="audioSignalLabel"></span><span class="audioSignalState"></span>'
    + `<svg class="audioTrace" viewBox="0 0 128 24" preserveAspectRatio="none" aria-hidden="true"><path d="${FLAT_TRACE}" class="audioBaseline"/><path d="${FLAT_TRACE}" class="audioEnvelope"/></svg>`
    + '<span class="audioLevel" aria-hidden="true"><span></span></span>'
  let avatar = card.querySelector<HTMLElement>('.audioSignalAvatar')!
  if (person.self && openMicrophone) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = avatar.className
    button.setAttribute('aria-label', 'Microphone settings for this call')
    button.setAttribute('aria-haspopup', 'dialog')
    button.onclick = () => openMicrophone(button)
    avatar.replaceWith(button)
    avatar = button
  }
  return {
    card,
    label: card.querySelector('.audioSignalLabel')!,
    avatar,
    state: card.querySelector('.audioSignalState')!,
    trace: card.querySelector('.audioTrace')!,
    envelope: card.querySelector('.audioEnvelope')!,
    level: card.querySelector('.audioLevel > span')!,
  }
}

function waveformPath(waveform: readonly number[] | undefined): string {
  const peaks = waveform?.slice(0, 256) ?? []
  if (peaks.length < 2) return FLAT_TRACE
  return peaks.map((peak, i) => {
    const value = Number.isFinite(peak) ? Math.max(-1, Math.min(1, peak * 4)) : 0
    return `${i === 0 ? 'M' : 'L'}${(i * 128 / (peaks.length - 1)).toFixed(1)},${(12 - value * 11).toFixed(1)}`
  }).join('')
}

function setTracePath(envelope: SVGPathElement, path: string): void {
  if (envelope.getAttribute('d') !== path) envelope.setAttribute('d', path)
}

/** A stable strip of named PCM traces. No room repaint or live announcements. */
export class AudioActivity {
  readonly #hosts: { element: HTMLElement; views: Map<string, SignalView> }[]
  readonly #visibleTraces = new WeakSet<Element>()
  readonly #traceObserver?: IntersectionObserver
  #scope = ''
  #last = -Infinity

  constructor(
    hosts: Iterable<HTMLElement>,
    private readonly readWaveform: (source: string) => readonly number[] | undefined,
    private readonly openMicrophone?: (opener: HTMLElement) => void,
    private readonly tileFor?: (id: string) => HTMLElement | undefined,
  ) {
    this.#hosts = Array.from(hosts, element => {
      element.classList.add('audioActivity')
      element.setAttribute('role', 'region')
      element.setAttribute('aria-label', 'Participant microphones')
      element.tabIndex = 0
      return { element, views: new Map() }
    })
    if (typeof IntersectionObserver === 'function') {
      this.#traceObserver = new IntersectionObserver(entries => {
        for (const entry of entries) {
          if (entry.isIntersecting && entry.intersectionRatio >= TRACE_VISIBLE_FRACTION) {
            this.#visibleTraces.add(entry.target)
          } else {
            this.#visibleTraces.delete(entry.target)
            const envelope = entry.target.querySelector<SVGPathElement>('.audioEnvelope')!
            setTracePath(envelope, FLAT_TRACE)
          }
        }
      }, { threshold: TRACE_VISIBLE_FRACTION })
    }
  }

  update(scope: string, signals: readonly ParticipantSignal[], force = false, now = performance.now()): void {
    if (scope !== this.#scope) {
      this.#scope = scope
      this.#last = -Infinity
      this.#traceObserver?.disconnect()
      for (const { element, views } of this.#hosts) {
        for (const view of views.values()) view.card.remove()
        element.scrollLeft = 0
        views.clear()
      }
    }
    for (const { element } of this.#hosts) element.hidden = !scope
    if (!scope || (!force && now - this.#last < 40)) return
    this.#last = now

    const present = new Set(signals.map(person => person.id))
    for (const { views } of this.#hosts) {
      for (const [id, view] of views) {
        if (present.has(id)) continue
        this.#traceObserver?.unobserve(view.trace)
        view.card.remove()
        views.delete(id)
      }
    }

    let stripIndex = 0
    signals.forEach((person, index) => {
      const { signal, waveformSource } = person
      const value = typeof signal === 'number' && Number.isFinite(signal) ? Math.max(0, Math.min(1, signal)) : 0
      const state = typeof signal === 'string' ? signal : signal === null ? 'Waiting' : person.speaking ? 'Speaking' : 'Quiet'
      const status = person.away ? state === 'Quiet' || state === 'Waiting' ? 'Away' : `Away · ${state}` : state
      const width = `${Math.min(1, Math.sqrt(value) * 2) * 100}%`
      let path: string | undefined

      for (const { element, views } of this.#hosts) {
        let view = views.get(person.id)
        if (!view) {
          view = createSignal(person, this.openMicrophone)
          views.set(person.id, view)
          this.#traceObserver?.observe(view.trace)
        }
        const tile = element.id === 'callAudioActivity' ? this.tileFor?.(person.id) : undefined
        view.card.classList.toggle('audioSignalInTile', !!tile)
        if (tile) {
          if (view.card.parentElement !== tile) tile.append(view.card)
        } else {
          const at = element.children[element.id === 'callAudioActivity' ? stripIndex++ : index] ?? null
          if (at !== view.card) element.insertBefore(view.card, at)
        }
        if (view.label.textContent !== person.label) {
          view.label.textContent = person.label
        }
        if (view.avatarKey !== person.avatar?.key) {
          view.avatarKey = person.avatar?.key
          const picture = person.avatar?.create()
          view.avatar.replaceChildren(...(picture ? [picture] : []))
        }
        const source = person.localMic ? 'Microphone input on this device' : null
        if (view.state.getAttribute('aria-description') !== source) {
          if (source) view.state.setAttribute('aria-description', source)
          else view.state.removeAttribute('aria-description')
        }
        const title = person.localMic ? `${person.label} · Microphone input on this device` : person.label
        if (view.label.title !== title) view.label.title = title
        if (view.state.textContent !== status) view.state.textContent = status
        view.card.toggleAttribute('data-speaking', state === 'Speaking')
        if (!this.#traceObserver || this.#visibleTraces.has(view.trace)) {
          path ??= waveformPath(value > 0 && waveformSource ? this.readWaveform(waveformSource) : undefined)
          setTracePath(view.envelope, path)
        }
        if (view.level.style.width !== width) view.level.style.width = width
      }
    })
  }
}
