import { connectDialInput, dialAngle } from './privacy-dial-input.js'
import { privacyAgentPrompt, privacyLevel, type PrivacyJourneyAction, type PrivacyMilestone } from './privacy-journey.js'
import { stepSwitchView, type StepSwitch } from './privacy-switch.js'

/** Settings the dial changes in place, on this device. */
export type QuickPrivacyAction = 'profiles' | 'delivery'
const QUICK: readonly PrivacyJourneyAction[] = ['profiles', 'delivery'] satisfies QuickPrivacyAction[]

interface DialView {
  scope: 'device' | 'room'
  key: string
  milestones: readonly PrivacyMilestone[]
  apply: (action: QuickPrivacyAction) => boolean
  canOpen: (action: PrivacyJourneyAction) => boolean
  open: (action: PrivacyJourneyAction, from: HTMLElement) => void
  /** A step's switch was turned towards `to`. The caller changes the setting
   *  and renders again with the facts: pending, then on, off or failed. */
  toggle?: (setting: StepSwitch['setting'], to: boolean) => void
}

const panels = new WeakMap<HTMLElement, (view: DialView) => void>()
let dials = 0

export function renderPrivacyDial(root: HTMLElement, view: DialView): void {
  let update = panels.get(root)
  if (!update) {
    update = connectDial(root)
    panels.set(root, update)
  }
  update(view)
}

function connectDial(root: HTMLElement): (view: DialView) => void {
  const template = document.querySelector<HTMLTemplateElement>('#privacyDialTemplate')!
  root.append(template.content.cloneNode(true))
  const field = <T extends HTMLElement = HTMLElement>(name: string) => root.querySelector<T>(`[data-dial-${name}]`)!
  const range = field<HTMLInputElement>('range')
  const agent = field<HTMLDetailsElement>('agent')
  const clipboard = field('clipboard')
  const action = field<HTMLButtonElement>('action')
  const reset = field<HTMLButtonElement>('reset')
  const requirements = field('requirements')
  const toggleRow = field('switch')
  const toggleInput = field<HTMLInputElement>('switch-input')
  const toggleNote = field('switch-note')
  toggleNote.id = `privacyDialSwitchNote-${++dials}`
  toggleInput.setAttribute('aria-describedby', toggleNote.id)
  const scale = field('marks')
  const count = Number(range.max)
  const copy = field<HTMLButtonElement>('copy')
  const down = field<HTMLButtonElement>('down')
  const up = field<HTMLButtonElement>('up')
  const marks = Array.from({ length: count }, (_, index) => {
    const mark = document.createElement('span')
    const level = index + 1
    const angle = dialAngle(level)
    const radians = angle * Math.PI / 180
    mark.className = 'privacyDialMark'
    mark.dataset.level = String(level)
    mark.textContent = String(level)
    mark.style.setProperty('--mark-x', `${50 + 43 * Math.sin(radians)}%`)
    mark.style.setProperty('--mark-y', `${50 - 43 * Math.cos(radians)}%`)
    return mark
  })
  scale.append(...marks)

  let view: DialView
  let earned = 1
  let preview: number | undefined
  let currentAction: PrivacyJourneyAction | undefined
  let quick: QuickPrivacyAction | undefined
  let currentToggle: StepSwitch | undefined
  let prompt = ''
  let renderedGuidance = ''
  let renderedRequirements = ''
  const setText = (name: string, value: string) => {
    const element = field(name)
    if (element.textContent !== value) element.textContent = value
  }

  function draw(): void {
    const next = Math.min(earned + 1, count)
    const level = preview ?? next
    const milestone = view.milestones[level - 1]!
    setText('number', String(level))
    down.disabled = level === 1
    up.disabled = level === count
    root.style.setProperty('--dial-rotation', `${dialAngle(level)}deg`)
    root.style.setProperty('--dial-progress', `${dialAngle(earned) - dialAngle(1)}deg`)
    range.value = String(level)
    range.setAttribute('aria-valuetext', `Level ${level} of ${count}, ${milestone.title}${milestone.achieved ? ', configured' : milestone.future ? ', in development' : ''}`)
    setText('current', `${earned} / ${count}`)
    for (const [index, mark] of marks.entries()) {
      mark.classList.toggle('configured', view.milestones[index]!.achieved)
      mark.classList.toggle('selected', index + 1 === level)
    }
    const status = milestone.failedRelayTest ? 'Check relay' : milestone.future ? 'In development' : milestone.achieved ? 'Configured'
      : level === next ? 'Next step' : 'Plan ahead'
    setText('status', `${status} · Level ${level}${level === count ? ' · 100/100 goal' : ''}`)
    setText('heading', milestone.title)
    setText('why', milestone.why)
    const how = milestone.achieved && level > 1
      ? level > earned ? `Ready ahead of time. Complete level ${next} to keep moving.` : ''
      : milestone.step
    setText('how', how)
    field('how').hidden = !how
    setText('evidence', milestone.evidence ?? '')
    field('evidence').hidden = !milestone.evidence
    field('evidence').classList.toggle('ready', milestone.achieved)
    const requirementList = milestone.requirements ?? []
    // A requirement's button belongs to the room it was made for.
    const requirementKey = JSON.stringify([view.key, requirementList])
    if (renderedRequirements !== requirementKey) {
      renderedRequirements = requirementKey
      requirements.replaceChildren(...requirementList.map(requirement => {
        const item = document.createElement('li')
        item.classList.toggle('ready', requirement.ready)
        const indicator = document.createElement('span')
        indicator.setAttribute('aria-label', requirement.ready ? 'Configured' : 'To do')
        indicator.textContent = requirement.ready ? '✓' : '○'
        item.append(indicator)
        const target = requirement.action
        if (target && view.canOpen(target)) {
          const link = document.createElement('button')
          link.type = 'button'
          link.className = 'quiet'
          link.textContent = requirement.label
          link.addEventListener('click', () => open(target, link))
          item.append(link)
        } else item.append(requirement.label)
        return item
      }))
      requirements.hidden = !requirementList.length
    }
    // The switch: shown whether the step is met or not, as the facts say.
    currentToggle = milestone.toggle
    toggleRow.hidden = !currentToggle
    if (currentToggle) {
      const shown = stepSwitchView(currentToggle)
      setText('switch-label', currentToggle.label)
      toggleInput.checked = shown.checked
      toggleInput.disabled = shown.locked
      toggleInput.setAttribute('aria-disabled', String(shown.locked || shown.busy))
      toggleInput.setAttribute('aria-busy', String(shown.busy))
      toggleRow.dataset.state = currentToggle.status
      setText('switch-note', shown.note)
      toggleNote.hidden = !shown.note
      toggleNote.setAttribute('role', shown.alert ? 'alert' : 'status')
    }
    currentAction = milestone.action && view.canOpen(milestone.action) ? milestone.action : undefined
    action.hidden = !currentAction
    quick = !milestone.achieved && currentAction && QUICK.includes(currentAction) ? currentAction as QuickPrivacyAction : undefined
    setText('action', quick === 'profiles' ? 'Turn off public lookups'
      : quick === 'delivery' ? 'Turn off confirmations on this device' : milestone.actionLabel ?? '')
    reset.hidden = level === next
    setText('reset', `Back to my next step · ${next}`)

    prompt = milestone.agent ? privacyAgentPrompt(milestone, view.scope, level, import.meta.env.VITE_DESKTOP === 'true' || Boolean(window.kithmootDesktop)) : ''
    const guidanceKey = `${view.key}:${level}:${prompt}`
    if (renderedGuidance !== guidanceKey) {
      agent.open = false
      clipboard.textContent = ''
      renderedGuidance = guidanceKey
    }
    copy.hidden = !prompt
    setText('prompt', prompt)
    agent.hidden = !prompt
  }

  function select(value: number): void {
    const level = Math.min(count, Math.max(1, value))
    if (level === preview) return
    preview = level
    draw()
  }

  function open(target: PrivacyJourneyAction, from: HTMLElement): void {
    if (!view.canOpen(target)) return
    // Keep the same step on return so a saved setting has visible feedback.
    preview = Number(range.value)
    view.open(target, from)
  }

  // A pending or read-only switch does not move: what it shows is the facts.
  toggleInput.addEventListener('click', event => {
    const toggle = currentToggle
    if (!toggle || toggle.status === 'pending' || toggle.status === 'locked' || !view.toggle) event.preventDefault()
  })
  toggleInput.addEventListener('change', () => {
    const toggle = currentToggle
    if (!toggle || toggle.status === 'pending' || toggle.status === 'locked' || !view.toggle) return
    const to = toggleInput.checked
    // Back to the facts until the caller says otherwise.
    toggleInput.checked = toggle.on
    // Keep the same step on screen so the change has visible feedback.
    preview = Number(range.value)
    view.toggle(toggle.setting, to)
  })
  connectDialInput(field('face'), range, select)
  down.addEventListener('click', () => select(Number(range.value) - 1))
  up.addEventListener('click', () => select(Number(range.value) + 1))
  reset.addEventListener('click', () => {
    preview = undefined
    draw()
    range.focus({ preventScroll: true })
  })
  action.addEventListener('click', () => {
    if (quick) {
      preview = Number(range.value)
      const setting = quick
      const saved = view.apply(setting)
      clipboard.textContent = saved ? 'Saved on this device.' : setting === 'profiles'
        ? 'Lookups are off for this visit. The browser could not save the change.'
        : 'The change could not be saved. Check browser storage.'
    } else if (currentAction) open(currentAction, action)
  })
  copy.addEventListener('click', async () => {
    const content = prompt
    const key = renderedGuidance
    if (!content) return
    clipboard.textContent = ''
    try {
      await navigator.clipboard.writeText(content)
      if (key === renderedGuidance) clipboard.textContent = 'Copied. Paste into your AI assistant. Your settings haven’t changed.'
    } catch {
      if (key !== renderedGuidance) return
      agent.open = true
      const text = field('prompt')
      text.focus()
      window.getSelection()?.selectAllChildren(text)
      clipboard.textContent = 'Automatic copy was unavailable. Copy the selected prompt below.'
    }
  })
  return next => {
    if (view?.key !== next.key) preview = undefined
    view = next
    earned = privacyLevel(view.milestones)
    setText('title', view.scope === 'device' ? 'Privacy dial' : 'Room privacy dial')
    draw()
  }
}
