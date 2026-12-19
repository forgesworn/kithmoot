import { CodeSheet } from './code-sheet.js'
import { COPY, copy } from './copy.js'
import type { Ctx } from './ctx.js'
import type { PairedExchange, PairedGroupsDriver, Payload } from './contract.js'
import { openDialog } from './dialogs.js'
import { button, h } from './dom.js'

type Host = Ctx<PairedGroupsDriver>
type PairedCtx = Pick<Host, 'driver' | 'store'> & {
  deps: Pick<Host['deps'], 'accountKey' | 'signedIn' | 'openSignIn' | 'matchContact' | 'announce'>
  go: Pick<Host['go'], 'openSetup'>
}
type Flow = { kind: 'create' | 'join' } | { kind: 'invite'; session: string }

/** Keep the initial home selection, both people and every code in this
 * dialog. The delivery owner checks the actual device and signed context. */
export function openPaired(ctx: PairedCtx, flow: Flow, waiting: (session: string) => void) {
  const { driver, deps, store } = ctx
  if (!deps.signedIn()) { deps.openSignIn(); return }
  if (!['ready', 'renewal-due'].includes(store.snapshot.device.state)) { ctx.go.openSetup(); return }
  const account = deps.accountKey()
  const group = flow.kind === 'invite' ? store.group(flow.session) : undefined
  if (flow.kind === 'invite' && (!group?.isAdmin || group.phase !== 'active')) return
  const title = flow.kind === 'invite' ? COPY['C-P7-0'] : flow.kind === 'join' ? COPY['C-P8-1'] : COPY['C-P4-1']
  let sheet: CodeSheet | undefined, exchange: PairedExchange | undefined
  let busy = false, done = false, together = false
  let other = '', name = '', roomName = ''
  const ui = openDialog({ title, className: 'pgFlow', onClose() {
    sheet?.destroy(); exchange?.close(); off()
    document.removeEventListener('visibilitychange', check)
    if (!done) driver.cancel()
    ui.body.replaceChildren()
  } })
  const check = () => {
    const link = store.snapshot.home
    if (!account || account !== deps.accountKey() || !['ready', 'renewal-due'].includes(store.snapshot.device.state) || !deps.signedIn() || document.visibilityState !== 'visible' ||
        link.state === 'paused' || link.state === 'refused' ||
        (flow.kind === 'invite' && !store.group(flow.session)?.isAdmin)) ui.close()
    return ui.dialog.open
  }
  const off = store.subscribe(check)
  document.addEventListener('visibilitychange', check)
  function render(heading: string, ...nodes: (Node | false)[]) {
    sheet?.destroy(); sheet = undefined
    const sub = h('h3', { class: 'pgSub', tabindex: '-1' }, heading)
    ui.body.replaceChildren(sub, ...nodes.filter((n): n is Node => !!n))
    sub.focus({ preventScroll: true })
  }
  const note = (text: string) => h('p', { class: 'note' }, text)
  function stop(message: string) {
    exchange?.close()
    render(message, button('Close', ui.close, 'primary'))
  }
  async function work(task: () => Promise<void>) {
    if (busy || !check()) return
    busy = true
    render('Checking this device…', h('p', { role: 'status' }, 'Keep this window open.'))
    try { await driver.interact(task) }
    catch { if (check()) stop('Could not confirm this step. Check your home box and start again with a new code.') }
    finally { busy = false }
  }
  function send(payload: Payload, heading: string, next: () => void) {
    if (!check()) return
    render(heading)
    sheet = new CodeSheet({ codec: exchange!.codec(), payload, kind: payload.kind, name, together,
      onShown: next, announce: deps.announce })
    ui.body.append(sheet.el)
  }
  function receive(kind: Payload['kind'], heading: string, next: (text: string) => void) {
    if (!check()) return
    render(heading)
    sheet = new CodeSheet({ codec: exchange!.codec(), kind, name, together, pasteLabel: heading,
      check: text => exchange!.checkPaste(text, kind), onPayload: next, announce: deps.announce })
    ui.body.append(sheet.el)
  }
  function finish(session: string, message: string) {
    if (!check()) return
    done = true
    exchange?.close()
    if (flow.kind !== 'invite') waiting(session)
    driver.tryNow()
    render(message, button('Done', ui.close, 'primary'))
  }
  function compare() {
    void work(async () => {
      const { say, session } = await exchange!.compare()
      if (!check()) return
      const heard = field('Words you hear from ' + name, 512)
      const status = h('p', { class: 'pgDanger', role: 'alert' })
      const yes = button('Check and confirm', () => void decide(heard.input.value), 'primary', { 'data-pg-confirm': '' })
      const no = button(COPY['C-P8-16b'], () => void decide(null), 'quiet danger', { 'data-pg-reject': '' })
      async function decide(value: string | null) {
        if (!check() || busy) return
        busy = true; yes.disabled = no.disabled = heard.input.disabled = true
        try {
          const decision = await driver.interact(() => exchange!.decide(value))
          if (!check()) return
          heard.input.value = ''
          if (decision === 'rejected') {
            driver.tryNow()
            stop('Invitation stopped. Check with the other person before starting again.')
          } else if (flow.kind === 'invite') {
            render('Confirm with your home box',
              note('Adding a member needs separate permission on this device. Review the home box request before approving.'),
              button('Review and add', () => void work(async () => {
                await exchange!.registerAndAdd()
                finish(session, 'Request saved. Check the member list for confirmation.')
              }), 'primary', { 'data-pg-add': '' }))
          } else finish(session, 'Words confirmed. Waiting for the group to add this device.')
        } catch {
          if (!check()) return
          if (value === null) { stop('Could not confirm rejection. Leave this invitation and start again.'); return }
          status.textContent = 'Could not confirm these words. If they differ, stop the invitation.'
          yes.disabled = no.disabled = heard.input.disabled = false
          heard.input.focus()
        } finally { busy = false }
      }
      render('Compare safety words', note('Speak in person or on a call where you recognise their voice. Read these three words to ' + name + '.'),
        h('p', { class: 'pgWords', 'data-pg-say': '' }, say), heard.el, status, h('div', { class: 'pgRow' }, yes, no))
    })
  }
  function start(route: string) {
    if (!check()) return
    exchange = driver.exchange(route)
    if (!exchange) { stop('This device is unavailable. Check your connection and try again.'); return }
    if (flow.kind === 'join') {
      void work(async () => send(await exchange!.joinCode(), COPY['C-P8-3'], () => {
        receive('invitation', COPY['C-P8-4'], text => {
          render('Review the invitation from ' + name, note('Check the account and device in the next step. Your reply goes back privately.'),
            button('Review invitation', () => void work(async () => send(await exchange!.accept(text, other, roomName), COPY['C-P8-10'], compare)), 'primary', { 'data-pg-accept': '' }))
        })
      }))
    } else if (flow.kind === 'invite') {
      receive('join-code', copy('C-P7-3', { name }), code => {
        if (driver.joinAccount(code) !== other) { stop(copy('C-P7-8', { name })); return }
        render('Invite ' + name + ' to ' + group!.name, note('Check the exact device with them before approving.'),
          button('Review and invite', () => void work(async () => {
            const expires = Math.min(group!.bindingExpiresAt, Math.floor(Date.now() / 1000) + 6 * 3600)
            if (expires <= Date.now() / 1000 + 3600) { stop('Renew the group before inviting another person.'); return }
            send(await exchange!.issue(flow.session, code, expires), copy('C-P7-4', { name }), () => {
              receive('reply', copy('C-P7-5', { name }), reply => void work(async () => {
                await exchange!.record(reply)
                if (check()) render('Reply received', button('Compare safety words', compare, 'primary', { 'data-pg-compare': '' }))
              }))
            })
          }), 'primary', { 'data-pg-issue': '' }))
      })
    }
  }
  function field(label: string, maxlength: number) {
    const input = h('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'off', maxlength })
    return { input, el: h('label', { class: 'pgField' }, label, input) }
  }
  void work(async () => {
    const routes = await driver.routes()
    if (!check()) return
    if (!routes.length) { stop('No paired home found. Pair this device with the group’s home box first.'); return }
    const route = h('select', { 'data-pg-home': '' }, ...routes.map(id => h('option', { value: id }, id)))
    if (routes.length > 1) route.selectedIndex = -1
    const room = field(COPY['C-P4-2'], 80)
    const label = field('Their name', 64)
    const key = field('Their public key (npub or hex)', 70)
    const status = h('p', { role: 'alert', class: 'pgWarn' })
    const review = () => {
      other = driver.parseAccount(key.input.value) ?? ''
      name = label.input.value.trim()
      const match = other && deps.matchContact(other, name)
      status.textContent = !match ? '' : match.kind === 'lookalike' ? copy('C-P8-6', { contact: match.name })
        : match.kind === 'exact' ? 'Saved contact · ' + match.name : COPY['C-P8-5a']
      if (match && match.kind === 'exact' && match.name) name = match.name
    }
    key.input.addEventListener('input', review); label.input.addEventListener('input', review)
    const proceed = (near: boolean) => {
      if (!check()) return
      const selected = route.value
      roomName = room.input.value.trim()
      review()
      if (!selected) { status.textContent = 'Choose the paired home for this group.'; return }
      if (flow.kind !== 'invite' && !roomName) { status.textContent = COPY['C-P4-6']; return }
      if (flow.kind === 'create') {
        void work(async () => {
          const session = await driver.createOnRoute(selected, roomName)
          if (!check()) return
          if (!session) { stop('Could not confirm creation. Check your groups before trying again.'); return }
          finish(session, 'Group created.')
        })
        return
      }
      if (!other || !name) { status.textContent = 'Check their name and public key using a separate trusted source.'; return }
      together = near
      start(selected)
    }
    const creating = flow.kind === 'create'
    render(creating ? 'Choose a home' : 'Check who you are speaking to',
      h('label', { class: 'pgField' }, COPY['C-P1-9'], route), flow.kind !== 'invite' && room.el,
      !creating && note('Get their public key from a separate trusted source. Both devices must use the same home box. Keep this window open.'),
      !creating && label.el, !creating && key.el, status,
      creating ? button(COPY['C-P4-4'], () => proceed(false), 'primary', { 'data-pg-create': '' })
        : h('div', { class: 'pgRow' }, button('Use QR codes', () => proceed(true), 'primary'), button('Use text codes', () => proceed(false))))
  })
}
