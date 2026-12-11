import type { AudioFigures } from './call-audio-health.js'
import type { OutgoingFigures } from './outgoing-audio-health.js'

export const symptoms = {
  rooms: 'I can’t see my rooms',
  room: 'I can’t open a room',
  messages: 'Messages aren’t getting through',
  devices: 'My mic, camera or sound isn’t working',
  call: 'The call won’t connect',
} as const
export type Symptom = keyof typeof symptoms
export type MediaCheck = 'microphone' | 'camera' | 'sound'

const stages = {
  account: 'Account connection',
  rooms: 'Room list',
  invitation: 'Invitation',
  access: 'Device access',
  node: 'Room node',
  room: 'Room access',
  route: 'Message route',
  accepted: 'Relay acceptance',
  received: 'Receipt on another device',
  microphone: 'Microphone',
  camera: 'Camera',
  sound: 'Sound',
  signalling: 'Call signalling',
  turn: 'Call relay',
  media: 'Call media',
  audio: 'Call audio',
  outgoing: 'Outgoing audio',
} as const
export type Stage = keyof typeof stages
export type Outcome = 'passed' | 'problem' | 'unknown' | 'ready'
export type Finding = {
  stage: Stage
  outcome: Outcome
  code: string
  happened: string
  next?: string
  /** Numbers only, for the support summary. Never names, rooms or addresses. */
  figures?: AudioFigures | OutgoingFigures
  action?: { label: string; run: (signal?: AbortSignal) => void | Promise<void>; returnFrom?: () => void | Promise<void>; inPlace?: boolean }
}
export type DiagnosticTarget = {
  account?: string
  room?: string
  message?: string
  label?: string
  attempt?: number
  failed?: Finding
  reconnected?: boolean
}
type MediaView = { controls: HTMLElement; signal: AbortSignal; update: (result: Finding) => void }
type Options = {
  target: () => DiagnosticTarget
  check: (symptom: Symptom, target: DiagnosticTarget, signal: AbortSignal) => Promise<Finding[]>
  device: (kind: MediaCheck, view: MediaView) => Promise<void>
  version: string
  platform: string
}
const mediaStages: MediaCheck[] = ['microphone', 'camera', 'sound']
const outcomeWords: Record<Outcome, string> = { passed: 'Confirmed', problem: 'Needs attention', unknown: 'Couldn’t verify', ready: 'Ready to check' }

export function finding(stage: Stage, outcome: Outcome, code: string, happened: string, next?: string): Finding {
  return { stage, outcome, code, happened, next }
}

/** Measured figures as numbers with fixed words; anything else is dropped. */
function figureWords(figures: AudioFigures | OutgoingFigures | undefined): string {
  if (!figures) return ''
  const number = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
  if ('skips' in figures) {
    return number(figures.skips) && number(figures.silentMs)
      ? ` · since the microphone opened: ${figures.skips} skips, ${figures.silentMs} ms silent`
      : ''
  }
  const words = [
    number(figures.filledPercent) ? `filled in ${figures.filledPercent}%` : '',
    number(figures.events) ? `${figures.events} gaps` : '',
    number(figures.lossPercent) ? `packets lost ${figures.lossPercent}%` : '',
    number(figures.jitterBufferMs) ? `jitter buffer ${figures.jitterBufferMs} ms` : '',
  ].filter(Boolean)
  return words.length ? ` · last 10 s: ${words.join(', ')}` : ''
}

/** Build from stage labels, application codes and measured numbers only.
 * Never include the rendered observation, captured errors, room context,
 * names or device names. */
export function supportSummary(version: string, platform: string, results: readonly Finding[]): string {
  return [
    'KithMoot support summary',
    `App version: ${version}`,
    `Platform: ${platform}`,
    ...results.filter(r => r.outcome === 'problem' || r.outcome === 'unknown')
      .map(r => `${stages[r.stage]}: ${outcomeWords[r.outcome]} (${/^[A-Z][A-Z0-9_]{2,48}$/.test(r.code) ? r.code : 'CHECK_UNAVAILABLE'})${figureWords(r.figures)}`),
  ].join('\n')
}

export class Diagnostics {
  private symptom?: Symptom
  private target?: DiagnosticTarget
  private results: Finding[] = []
  private selected = 0
  private run?: AbortController
  private opener?: HTMLElement
  private report = false
  private chosen = false
  private dialog = document.querySelector<HTMLDialogElement>('#diagnostics')!
  private title = this.dialog.querySelector<HTMLElement>('h2')!
  private body = this.dialog.querySelector<HTMLElement>('.diagnosticsBody')!
  private status = this.dialog.querySelector<HTMLElement>('[role="status"]')!

  constructor(private options: Options) {
    this.dialog.querySelector('button')!.addEventListener('click', () => this.close())
    this.dialog.addEventListener('cancel', event => { event.preventDefault(); this.close() })
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && this.symptom === 'devices' && this.run) {
        this.stop()
        this.render(false)
      }
    })
    window.addEventListener('pagehide', () => this.stop())
  }

  /** The last checks run, for "Copy detailed diagnostics". */
  get lastResults(): readonly Finding[] { return this.results }

  open(from: HTMLElement, symptom?: Symptom, target?: DiagnosticTarget): void {
    this.stop()
    const resume = document.querySelector<HTMLButtonElement>('#returnToDiagnostics')
    if (resume) { resume.hidden = true; resume.onclick = null }
    this.opener = from
    this.target = target ?? this.options.target()
    this.symptom = symptom
    this.chosen = !symptom
    this.report = false
    this.results = []
    this.selected = 0
    this.status.textContent = ''
    if (!this.dialog.open) this.dialog.showModal()
    if (symptom) this.choose(symptom)
    else this.render()
  }

  private stop(): void { this.run?.abort(); this.run = undefined }
  private close(): void {
    this.stop()
    this.dialog.close()
    if (this.opener?.isConnected && this.opener.getClientRects().length) this.opener.focus({ preventScroll: true })
    this.opener = this.target = undefined
    this.results = []
  }

  private choose(symptom: Symptom): void {
    this.symptom = symptom
    this.report = false
    this.selected = 0
    if (symptom === 'devices') {
      this.results = mediaStages.map(stage => finding(stage, 'ready', 'DEVICE_NOT_CHECKED',
        stage === 'sound' ? 'Play a short sound and say whether you heard it.' : `Start a local ${stage} check when you’re ready.`))
      this.render()
    } else {
      this.results = []
      void this.check()
    }
  }

  private async check(preserve = false): Promise<void> {
    if (!this.symptom || !this.target) return
    this.stop()
    const controller = this.run = new AbortController()
    this.status.textContent = 'Checking…'
    const oldStage = preserve ? this.results[this.selected]?.stage : undefined
    if (!preserve) this.render()
    let results: Finding[]
    try {
      results = await this.options.check(this.symptom, this.target, controller.signal)
    } catch {
      const stage = this.symptom === 'call' ? 'signalling' : this.symptom === 'messages' ? 'route' : this.symptom === 'rooms' ? 'rooms' : 'room'
      results = [finding(stage, 'unknown', 'CHECK_UNAVAILABLE', 'This check could not finish.', 'Check the connection and try again.')]
    }
    if (controller.signal.aborted) return
    this.run = undefined
    this.results = results
    const problem = results.findIndex(result => result.outcome === 'problem')
    const previous = results.findIndex(result => result.stage === oldStage)
    this.selected = problem >= 0 ? problem : previous >= 0 ? previous : Math.max(0, results.findIndex(result => result.outcome === 'unknown'))
    this.status.textContent = this.results[this.selected] ? `Check complete. ${outcomeWords[this.results[this.selected]!.outcome]}.` : 'Check complete.'
    this.render()
  }

  private button(label: string, run: () => void, primary = false): HTMLButtonElement {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = label
    if (primary) button.className = 'primary'
    button.onclick = run
    return button
  }

  private async recover(action: NonNullable<Finding['action']>, button: HTMLButtonElement): Promise<void> {
    const target = this.target
    button.disabled = true
    if (action.inPlace) {
      this.stop()
      const controller = this.run = new AbortController()
      this.status.textContent = 'Checking…'
      try { await action.run(controller.signal) } catch { /* Recheck from the actual app state. */ }
      if (!controller.signal.aborted) await this.check(true)
      return
    }
    // Signer and admission already have their own dialogs. Close the top layer
    // during that flow and restore the same diagnostic when it finishes.
    this.dialog.close()
    try { await action.run() } catch { /* Recheck from the actual app state. */ }
    const resume = document.querySelector<HTMLButtonElement>('#returnToDiagnostics')
    if (action.returnFrom && resume) {
      resume.hidden = false
      resume.onclick = async () => {
        resume.hidden = true
        resume.onclick = null
        try { await action.returnFrom?.() } finally {
          if (this.target === target && !this.dialog.open) { this.dialog.showModal(); await this.check(true) }
        }
      }
      return
    }
    if (this.target !== target || this.dialog.open || !target) return
    this.dialog.showModal()
    await this.check(true)
  }

  private async checkDevice(kind: MediaCheck, button: HTMLButtonElement, controls: HTMLElement): Promise<void> {
    this.stop()
    const controller = this.run = new AbortController()
    button.disabled = true
    const update = (result: Finding) => {
      if (controller.signal.aborted) return
      const active = this.dialog.contains(document.activeElement) ? document.activeElement as HTMLElement : undefined
      this.results[this.selected] = result
      this.status.textContent = result.outcome === 'ready' ? '' : result.happened
      this.render(false, controls)
      if (active?.isConnected) active.focus({ preventScroll: true })
      else if (!this.dialog.contains(document.activeElement)) {
        (controls.querySelector<HTMLElement>('button.primary') ?? this.title).focus({ preventScroll: true })
      }
    }
    try { await this.options.device(kind, { controls, signal: controller.signal, update }) }
    catch {
      if (!controller.signal.aborted) update(finding(kind, 'unknown', 'DEVICE_CHECK_UNAVAILABLE', 'This device check could not finish.', 'Check that the device is available, then check again.'))
    } finally { button.disabled = false }
  }

  private render(focus = true, keepControls?: HTMLElement): void {
    this.body.replaceChildren()
    if (!this.symptom) {
      this.title.textContent = 'What’s going wrong?'
      const choices = document.createElement('div')
      choices.className = 'diagnosticsChoices'
      for (const symptom of Object.keys(symptoms) as Symptom[]) choices.append(this.button(symptoms[symptom], () => this.choose(symptom)))
      this.body.append(choices)
    } else if (this.report) {
      this.title.textContent = 'Support summary'
      const summary = document.createElement('textarea')
      summary.readOnly = true
      summary.rows = 7
      summary.setAttribute('aria-label', 'Support summary preview')
      summary.value = supportSummary(this.options.version, this.options.platform, this.results)
      const copy = this.button('Copy support summary', () => {
        void navigator.clipboard.writeText(summary.value).then(() => { this.status.textContent = 'Support summary copied.' })
          .catch(() => { summary.select(); this.status.textContent = 'Use your device’s Copy command to copy the selected summary.' })
      }, true)
      this.body.append(summary, this.actions(copy, this.button('Back to results', () => { this.report = false; this.render() })))
    } else {
      const result = this.results[this.selected]
      this.title.textContent = result ? stages[result.stage] : 'Checking the connection'
      if (this.target?.label && this.symptom !== 'devices') this.paragraph(this.target.label, 'diagnosticsRoom')
      if (result) {
        this.paragraph(`Check ${this.selected + 1} of ${this.results.length} · ${outcomeWords[result.outcome]}`, 'note')
        this.paragraph(result.happened)
        if (result.next) this.paragraph(result.next)
        const actions: HTMLButtonElement[] = []
        if (this.symptom === 'devices') {
          const controls = keepControls ?? document.createElement('div')
          const kind = result.stage as MediaCheck
          controls.className = 'diagnosticsDevice'
          this.body.append(controls)
          if (!controls.childElementCount || result.outcome !== 'ready') {
            const label = result.outcome === 'ready'
              ? kind === 'sound' ? 'Play test sound' : kind === 'camera' ? 'Start preview' : 'Start microphone test'
              : 'Check again'
            const button = this.button(label, () => { controls.replaceChildren(); void this.checkDevice(kind, button, controls) }, !result.action && !controls.childElementCount)
            actions.push(button)
          }
          if (result.action) actions.unshift(this.button(result.action.label, () => { void Promise.resolve(result.action?.run()).catch(() => {}) }, true))
        } else if (result.action) {
          const action = result.action
          const button = this.button(action.label, () => { void this.recover(action, button) }, true)
          actions.push(button, this.button('Check again', () => { void this.check(true) }))
        } else actions.push(this.button('Check again', () => { void this.check(true) }, true))
        if (this.results.some(r => r.outcome === 'problem' || r.outcome === 'unknown')) {
          actions.push(this.button('Preview support summary', () => { this.stop(); this.report = true; this.render() }))
        }
        this.body.append(this.actions(...actions))
        if (this.results.length > 1) this.showResults()
        if (result.outcome !== 'ready') {
          const details = document.createElement('details')
          const label = document.createElement('summary')
          label.textContent = 'Show details'
          const code = document.createElement('p')
          code.textContent = result.code
          details.append(label, code)
          this.body.append(details)
        }
      } else this.paragraph(this.symptom === 'rooms' ? 'Checking what this device can load…' : 'Looking at the route this room uses…', 'note')
      if (this.chosen) this.body.append(this.button('Choose another problem', () => { this.stop(); this.symptom = undefined; this.render() }))
    }
    if (focus) this.title.focus({ preventScroll: true })
  }

  private showResults(): void {
    const list = document.createElement('ol')
    list.className = 'diagnosticsResults'
    list.setAttribute('role', 'list')
    list.setAttribute('aria-label', 'Checks')
    this.results.forEach((entry, index) => {
      const item = document.createElement('li')
      const button = this.button(`${stages[entry.stage]} · ${outcomeWords[entry.outcome]}`, () => {
        this.stop()
        this.selected = index
        this.status.textContent = ''
        this.render()
      })
      if (index === this.selected) button.setAttribute('aria-current', 'step')
      item.append(button)
      list.append(item)
    })
    this.body.append(list)
  }

  private paragraph(value: string, className = ''): void {
    const line = document.createElement('p')
    line.className = className
    line.textContent = value
    this.body.append(line)
  }

  private actions(...buttons: HTMLButtonElement[]): HTMLElement {
    const actions = document.createElement('div')
    actions.className = 'diagnosticsActions'
    actions.append(...buttons)
    return actions
  }
}
