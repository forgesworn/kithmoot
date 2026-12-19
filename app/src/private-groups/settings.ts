import { mlsOptedIn, mlsPreferenceKey, saveMlsOptIn } from '../mls-device-preference.js'
import { CodeSheet } from './code-sheet.js'
import type { DeviceState, HomeBox } from './contract.js'
import { COPY, copy, extra } from './copy.js'
import { paired, type ScreenCtx, type Ctx } from './ctx.js'
import { button, h, svg, formatDate } from './dom.js'
import { openDialog } from './dialogs.js'

/**
 * P0, the switch and the row that opens P1, and P1 itself. The switch is the
 * only thing here that exists while Private groups is off. Everything else is
 * built when it goes on and removed when it goes off.
 */
export class SettingsSwitch {
  readonly row: HTMLElement
  readonly input: HTMLInputElement
  readonly #error = h('p', { class: 'note', role: 'alert', hidden: true }, COPY['C-P0-3'])

  constructor(private readonly onChange: (enabled: boolean) => void) {
    const sub = h('span', { id: 'pgSwitchNote', class: 'infoRowSub' }, COPY['C-P0-2'])
    const title = h('span', { id: 'pgSwitchTitle', class: 'infoRowTitle' }, COPY['C-P0-1'])
    this.input = h('input', { id: 'pgSwitch', type: 'checkbox', role: 'switch', class: 'pgSwitch', 'aria-labelledby': 'pgSwitchTitle', 'aria-describedby': 'pgSwitchNote' }) as HTMLInputElement
    this.input.checked = mlsOptedIn()
    this.row = h('label', { class: 'infoRow pgSwitchRow', 'data-private-groups-switch': '' }, h('span', { class: 'infoRowText' }, title, sub), this.input)
    this.input.addEventListener('change', () => {
      const enabled = this.input.checked
      const saved = saveMlsOptIn(enabled)
      this.#error.hidden = saved
      if (!saved) { this.input.checked = !enabled; return }
      onChange(enabled)
    })
    window.addEventListener('storage', event => {
      if (event.key !== mlsPreferenceKey && event.key !== null) return
      const on = mlsOptedIn()
      if (on !== this.input.checked) { this.input.checked = on; onChange(on) }
    })
  }

  mount(after: Element): void { after.after(this.row, this.#error) }
  get enabled(): boolean { return this.input.checked }
}

export type SettingsParts = { row: HTMLElement; page: HTMLElement; destroy(): void; refresh(): void }

export function homeLabelFor(ctx: ScreenCtx, session?: string): string {
  return ctx.driver.homeName(session)
}

function deviceNeedsAttention(device: DeviceState, renewalDue: boolean): boolean {
  return device.state === 'expired' || device.state === 'fenced' || device.state === 'renewal-due' || renewalDue
}

/** Builds the settings row (P0, below the switch) and the P1 page. Returns what to remove again. */
export function buildSettings(ctx: ScreenCtx, switchRow: HTMLElement, settingsPane: HTMLElement): SettingsParts {
  const sub = h('span', { class: 'infoRowSub', 'data-pg-row-sub': '' })
  const row = h('button', { type: 'button', class: 'infoRow', id: 'pgSettingsRow', 'data-private-groups': '', 'data-settings-open': 'privateGroups', 'aria-haspopup': 'false' },
    h('span', { class: 'infoRowText' }, h('span', { class: 'infoRowTitle' }, COPY['C-P0-4']), sub),
    svg('chevron'))
  row.querySelector('svg')!.classList.add('infoChevron')
  row.addEventListener('click', () => ctx.deps.showSettingsPage('privateGroups', row))
  switchRow.after(row)

  const content = h('div', { class: 'pgSettings' })
  const page = h('section', { class: 'settingsPage', 'data-settings-page': 'privateGroups', 'data-settings-title': COPY['C-P1-1'], 'data-private-groups': '', hidden: true }, content)
  settingsPane.append(page)

  const refresh = (): void => {
    const { device, home, groups } = ctx.store.snapshot
    const signedIn = ctx.deps.signedIn()
    const due = groups.some(g => g.renewalDue)
    // P0 row subtitle.
    sub.textContent = !signedIn ? COPY['C-P1-19']
      : deviceNeedsAttention(device, due) || home.state === 'refused' ? COPY['C-P0-7']
      : device.state === 'ready' ? copy('C-P0-6', { home: homeLabelFor(ctx) })
      : COPY['C-P0-5']
    renderPage()
  }

  function section(title: string, ...children: (Node | false)[]): HTMLElement {
    return h('section', { class: 'pgSection', 'aria-label': title }, h('h3', {}, title), ...children)
  }

  function renderPage(): void {
    const { device, home, groups } = ctx.store.snapshot
    const parts: Node[] = []
    if (!ctx.deps.signedIn()) {
      parts.push(h('p', { class: 'note' }, COPY['C-P1-19']), button(COPY['C-P1-20'], () => ctx.deps.openSignIn(), 'primary', { 'data-pg-signin': '' }))
      content.replaceChildren(...parts)
      return
    }
    // This device.
    const status = h('p', { class: 'pgStatus', 'data-pg-device-state': device.state })
    const actions = h('div', { class: 'pgRow' })
    switch (device.state) {
      case 'ready': {
        const due = groups.some(g => g.renewalDue)
        status.textContent = COPY['C-P1-3']
        if (due) { status.textContent = copy('C-P1-6', { date: formatDate(Math.min(...groups.filter(g => g.renewalDue).map(g => g.bindingExpiresAt))) }); actions.append(button(COPY['C-P1-7'], () => void ctx.driver.renewNow(), 'primary')) }
        break
      }
      case 'renewal-due':
        status.textContent = copy('C-P1-6', { date: formatDate(device.at) })
        actions.append(button(COPY['C-P1-7'], () => void ctx.driver.renewNow(), 'primary'))
        break
      case 'expired':
        status.textContent = COPY['C-P1-8']; status.classList.add('pgDanger')
        actions.append(button(COPY['C-P1-7'], () => void ctx.driver.renewNow(), 'primary'))
        break
      case 'fenced':
        status.textContent = COPY['C-P1-18']; status.classList.add('pgDanger')
        break
      case 'unsupported-signer':
        status.textContent = COPY['C-P2-6']
        break
      case 'setting-up':
        status.textContent = COPY['C-P2-7a']
        break
      default:
        status.textContent = COPY['C-P1-4']
        actions.append(button(COPY['C-P1-5'], () => ctx.go.openSetup(), 'primary', { 'data-pg-setup': '' }))
    }
    parts.push(section(COPY['C-P1-2'], status, actions.childElementCount ? actions : false))
    if (home.state === 'paused' && home.reason === 'tor-only') parts.push(h('p', { class: 'note', 'data-pg-tor': '' }, COPY['C-P1-21']))
    if (home.state === 'refused') parts.push(h('p', { class: 'note pgDanger' }, copy('C-P5-8', { home: homeLabelFor(ctx) })))
    if (device.state === 'ready' || device.state === 'renewal-due' || device.state === 'expired') {
      const linkStatus = home.state === 'connected' ? COPY['C-P1-10'] : home.state === 'connecting' ? 'Checking…'
        : home.state === 'paused' ? 'Paused' : home.state === 'limited' ? 'Waiting to retry' : COPY['C-P1-11']
      parts.push(section(COPY['C-P1-9'], h('p', { class: 'pgStatus' }, h('span', {}, homeLabelFor(ctx).replace(/^./, c => c.toLocaleUpperCase())), h('span', { class: 'note' }, linkStatus))))
      if (paired(ctx)) {
        parts.push(section(COPY['C-P1-1'],
          button(COPY['C-P3-2'], ctx.go.openNewGroup, 'primary', { 'data-pg-new': '' }),
          button(COPY['C-P3-3'], ctx.go.openJoin, '', { 'data-pg-join': '' })))
      } else {
        const devices = h('ul', { class: 'pgList' })
        void ctx.driver.devices().then(list => {
          devices.replaceChildren(...list.map(d => h('li', { class: 'pgItem' },
            h('span', {}, d.own ? COPY['C-P1-13'] : COPY['C-P1-14']),
            button(d.own ? COPY['C-P1-15'] : extra('C-P1-15a'), () => void removeDevice(d.own), 'quiet danger', { 'aria-label': d.own ? COPY['C-P1-15'] : `${extra('C-P1-15a')} ${COPY['C-P1-14'].toLowerCase()}` }))))
        })
        parts.push(section(COPY['C-P1-12'], devices))
      }
    }
    parts.push(section(COPY['C-P1-16'], h('p', { class: 'note' }, COPY['C-P1-17'])))
    content.replaceChildren(...parts)
  }

  async function removeDevice(own: boolean): Promise<void> {
    if (paired(ctx)) return
    const n = ctx.driver.groupCountOnThisHome()
    const lost = h('input', { type: 'checkbox', id: 'pgLost' }) as HTMLInputElement
    const box = h('div', { class: 'pgLost' }, h('label', { for: 'pgLost' }, lost, h('span', {}, COPY['C-P10-5'])), h('p', { class: 'note' }, COPY['C-P10-5a']))
    const ok = await ctx.deps.confirm({ title: COPY['C-P10-6a'], message: copy('C-P10-6b', { n }), confirmLabel: COPY['C-P10-2c'], cancelLabel: COPY['C-P10-2d'], danger: true, content: box })
    if (ok) await ctx.driver.removeThisDevice({ compromised: lost.checked && own })
  }

  refresh()
  const unsubscribe = ctx.store.subscribe(refresh)
  return { row, page, refresh, destroy() { unsubscribe(); row.remove(); page.remove() } }
}

/** P2. One screen, one button. Steps already confirmed stay saved if it is cancelled. */
export function openSetup(ctx: Ctx, onDone?: () => void): void {
  let boxes: HomeBox[] = []
  let choice: 'box' | 'pass' = 'box'
  let pass: string | undefined
  let sheet: CodeSheet | undefined
  let running = false
  let result: 'idle' | 'ok' | 'stopped' | 'pass-used' | 'box-silent' = 'idle'
  const ui = openDialog({ title: COPY['C-P2-1'], className: 'pgSetup', onClose: () => { sheet?.destroy(); unsubscribe(); onDone?.() } })
  const unsubscribe = ctx.store.subscribe(render)
  const keeperWaiting = () => { const d = ctx.store.snapshot.device; return d.state === 'setting-up' && d.waiting === 'keeper' }

  void ctx.driver.homeBoxes().then(list => { boxes = list.filter(b => b.supportsPrivateGroups); if (!boxes.length) choice = 'pass'; render() })

  function stepState(step: 'home' | 'restore' | 'device'): 'done' | 'progress' | 'waiting' {
    const d = ctx.store.snapshot.device
    if (result === 'ok' || d.state === 'ready') return 'done'
    if (d.state !== 'setting-up') return 'waiting'
    const order = ['home', 'restore', 'device']
    const at = order.indexOf(d.step), me = order.indexOf(step)
    return me < at ? 'done' : me === at ? 'progress' : 'waiting'
  }
  const stateText = (s: 'done' | 'progress' | 'waiting') => s === 'done' ? extra('C-P2-16') : s === 'progress' ? extra('C-P2-14') : extra('C-P2-15')

  function render(): void {
    const device = ctx.store.snapshot.device
    const kids: Node[] = []
    if (device.state === 'unsupported-signer') {
      ui.body.replaceChildren(h('p', { 'data-pg-unsupported': '' }, COPY['C-P2-6']), button(COPY['C-P2-8a'], () => ui.close(), 'primary'))
      return
    }
    if (result === 'ok' || device.state === 'ready') {
      ui.body.replaceChildren(h('p', { 'data-pg-ready': '' }, COPY['C-P2-8']), button(COPY['C-P2-8a'], () => ui.close(), 'primary', { 'data-pg-done': '' }))
      return
    }
    kids.push(h('p', {}, COPY['C-P2-2']))
    const working = running || device.state === 'setting-up'
    // Step 1 is the only one that needs a choice.
    const homeChoice = h('fieldset', { class: 'pgChoices', disabled: working }, h('legend', {}, COPY['C-P2-3']))
    for (const box of boxes) {
      homeChoice.append(h('label', { class: 'pgChoice' }, h('input', { type: 'radio', name: 'pgHome', checked: choice === 'box', onChange: () => { choice = 'box'; render() } }), h('span', {}, copy('C-P2-3a', { home: box.ownerIsYou ? COPY['home:own'] : box.ownerName ? copy('home:owner', { owner: box.ownerName }) : COPY['home:own'] }))))
    }
    homeChoice.append(h('label', { class: 'pgChoice' }, h('input', { type: 'radio', name: 'pgHome', checked: choice === 'pass', onChange: () => { choice = 'pass'; render() } }), h('span', {}, COPY['C-P2-3b'])))
    kids.push(homeChoice)
    if (choice === 'pass') {
      if (!sheet) sheet = new CodeSheet({ codec: ctx.driver.codec(), kind: 'home-pass', name: '', together: false, pasteLabel: extra('C-P2-18'),
        check: text => ctx.driver.checkPaste(text, 'home-pass'), onPayload: text => { pass = text; render() }, announce: ctx.deps.announce })
      kids.push(h('p', { class: 'note' }, COPY['C-P2-3c']), pass ? h('p', { class: 'pgStatus', 'data-pg-pass-ok': '' }, extra('C-P2-16')) : sheet.el)
    }
    kids.push(h('ol', { class: 'pgSteps', 'aria-label': COPY['C-P2-1'] },
      ...(['home', 'restore', 'device'] as const).map((step, i) => {
        const state = stepState(step)
        const title = step === 'home' ? COPY['C-P2-3'] : step === 'restore' ? COPY['C-P2-4'] : COPY['C-P2-5']
        const consent = step === 'device' && device.state === 'setting-up' && device.waiting === 'consent'
        return h('li', { class: 'pgStepItem', 'data-state': state, 'aria-label': `${title}, ${consent ? extra('C-P2-13') : stateText(state)}` },
          h('span', { class: 'pgStepNo', 'aria-hidden': 'true' }, String(i + 1)),
          h('span', {}, h('strong', {}, title), step === 'device' ? h('span', { class: 'note' }, COPY['C-P2-5a']) : false),
          h('span', { class: 'note pgStepState' }, consent ? extra('C-P2-13') : stateText(state)))
      })))
    if (keeperWaiting()) kids.push(h('p', { class: 'note', 'data-pg-keeper': '' }, COPY['C-P2-9']), button(COPY['C-P2-9a'], () => void navigator.clipboard?.writeText(`${COPY['C-P9-13']}\n\nPGFAKE-request`), 'quiet'))
    if (result === 'stopped') kids.push(h('p', { class: 'pgDanger', role: 'alert' }, COPY['C-P2-10']))
    if (result === 'pass-used') kids.push(h('p', { class: 'pgDanger', role: 'alert' }, COPY['C-P2-11']))
    if (result === 'box-silent') kids.push(h('p', { class: 'pgDanger', role: 'alert' }, COPY['C-P2-12']))
    const ready = choice === 'box' ? boxes.length > 0 : !!pass
    const label = working ? COPY['C-P2-7a'] : result === 'idle' ? COPY['C-P2-7'] : COPY['C-P2-10a']
    kids.push(button(label, () => void run(), 'primary', { 'data-pg-setup-run': '', disabled: working || !ready }))
    ui.body.replaceChildren(...kids)
  }

  async function run(): Promise<void> {
    if (running) return
    running = true; result = 'idle'; render()
    const outcome = await ctx.driver.setUp(choice === 'pass' ? { homePass: pass! } : { homeBoxId: boxes[0].id })
    running = false
    if (outcome.ok) result = 'ok'
    else { result = outcome.problem; if (outcome.problem === 'pass-used') pass = undefined }
    render()
  }
  render()
}
