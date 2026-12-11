import { privacyAgentPrompt, privacyLevel, type PrivacyJourneyAction, type PrivacyMilestone } from './privacy-journey.js'

interface DialView {
  scope: 'device' | 'room'
  key: string
  milestones: readonly PrivacyMilestone[]
  canOpen: (action: PrivacyJourneyAction) => boolean
  open: (action: PrivacyJourneyAction, from: HTMLElement) => void
}

const START_ANGLE = -142
const SWEEP = 284
const panels = new WeakMap<HTMLElement, (view: DialView) => void>()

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
  const scale = field('marks')
  const count = Number(range.max)
  const angleAt = (level: number) => START_ANGLE + SWEEP * (level - 1) / (count - 1)
  const marks = Array.from({ length: count }, (_, index) => {
    const mark = document.createElement('span')
    const level = index + 1
    const angle = angleAt(level)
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
  let prompt = ''
  let renderedGuidance = ''
  let renderedRequirements = ''
  const setText = (name: string, value: string) => {
    const element = field(name)
    if (element.textContent !== value) element.textContent = value
  }

  function draw(): void {
    const level = preview ?? earned
    const guidanceLevel = preview ?? Math.min(earned + 1, count)
    const milestone = view.milestones[guidanceLevel - 1]!
    const shown = view.milestones[level - 1]!
    root.style.setProperty('--dial-rotation', `${angleAt(level)}deg`)
    root.style.setProperty('--dial-progress', `${SWEEP * (earned - 1) / (count - 1)}deg`)
    range.value = String(level)
    range.setAttribute('aria-valuetext', `Level ${level} of ${count}, ${shown.title}${shown.achieved ? ', configured' : shown.future ? ', in development' : ''}`)
    setText('current', `${earned} / ${count}`)
    for (const [index, mark] of marks.entries()) {
      mark.classList.toggle('configured', view.milestones[index]!.achieved)
      mark.classList.toggle('selected', index + 1 === level)
    }
    const status = preview === undefined && earned < count ? 'Next step'
      : milestone.achieved ? 'Configured'
      : milestone.future ? 'In development' : 'Plan ahead'
    setText('status', `${status} · Level ${guidanceLevel}${guidanceLevel === count ? ' · 100/100 goal' : ''}`)
    setText('heading', milestone.title)
    setText('why', milestone.why)
    setText('how', milestone.achieved
      ? (guidanceLevel === 1 ? milestone.step : 'This step is set up.')
      : milestone.step)
    const requirementList = milestone.requirements ?? []
    const requirementKey = JSON.stringify(requirementList)
    if (renderedRequirements !== requirementKey) {
      renderedRequirements = requirementKey
      requirements.replaceChildren(...requirementList.map(requirement => {
        const item = document.createElement('li')
        item.classList.toggle('ready', requirement.ready)
        const indicator = document.createElement('span')
        indicator.setAttribute('aria-label', requirement.ready ? 'Configured' : 'To do')
        indicator.textContent = requirement.ready ? '✓' : '○'
        item.append(indicator, requirement.label)
        return item
      }))
      requirements.hidden = !requirementList.length
    }
    currentAction = milestone.action && view.canOpen(milestone.action) ? milestone.action : undefined
    action.hidden = !currentAction
    setText('action', currentAction ? milestone.actionLabel ?? '' : '')
    reset.hidden = preview === undefined

    const guidanceKey = `${view.key}:${guidanceLevel}`
    if (renderedGuidance !== guidanceKey) {
      agent.open = false
      clipboard.textContent = ''
      renderedGuidance = guidanceKey
    }
    prompt = milestone.agent && !milestone.achieved ? privacyAgentPrompt(milestone, view.scope) : ''
    setText('prompt', prompt)
    agent.hidden = !prompt
  }

  range.addEventListener('input', () => {
    preview = Number(range.value)
    draw()
  })
  scale.addEventListener('click', event => {
    const mark = (event.target as HTMLElement).closest<HTMLElement>('[data-level]')
    if (!mark) return
    preview = Number(mark.dataset.level)
    draw()
    range.focus({ preventScroll: true })
  })
  reset.addEventListener('click', () => {
    preview = undefined
    draw()
    range.focus({ preventScroll: true })
  })
  action.addEventListener('click', () => {
    if (currentAction && view.canOpen(currentAction)) view.open(currentAction, action)
  })
  field<HTMLButtonElement>('copy').addEventListener('click', async () => {
    const content = prompt
    let copied = false
    try {
      await navigator.clipboard.writeText(content)
      copied = true
    } catch { /* The open disclosure keeps the prompt available for selection. */ }
    if (prompt === content) clipboard.textContent = copied ? 'Prompt copied.' : 'Select the prompt to copy it manually.'
  })
  return next => {
    if (view?.key !== next.key) preview = undefined
    view = next
    earned = privacyLevel(view.milestones)
    if (preview === earned) preview = undefined
    setText('title', view.scope === 'device' ? 'Privacy dial' : 'Room privacy dial')
    draw()
  }
}
