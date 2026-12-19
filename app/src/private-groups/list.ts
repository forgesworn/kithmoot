import { menuItem, wireMenu } from '../menu.js'
import type { GroupSummary } from './contract.js'
import { COPY, copy, extra } from './copy.js'
import type { ScreenCtx, Ctx } from './ctx.js'
import { avatar, button, formatListTime, h, svg } from './dom.js'
import { openDialog } from './dialogs.js'
import { confirmLeave } from './group-info.js'

export const FILTER_KEY = 'private-groups'
const PIN_KEY = 'kithmoot.privateGroups.pins.v1'

function pins(): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(PIN_KEY) ?? '[]') as string[]) } catch { return new Set() }
}
function savePins(set: Set<string>): void { try { localStorage.setItem(PIN_KEY, JSON.stringify([...set])) } catch { /* A pin is a convenience. */ } }

/** What the second line, time and spoken description of a group row say (spec section 6, group list row). */
export function rowState(ctx: ScreenCtx, group: GroupSummary): { line?: string; tone?: 'warn' | 'danger'; time: string; offline: boolean; description: string } {
  const { home } = ctx.store.snapshot
  const unreachable = home.state === 'unreachable'
  const preview = group.last ? `${group.last.mine ? 'You' : group.last.sender}: ${group.last.text}` : undefined
  let line: string | undefined = preview
  let tone: 'warn' | 'danger' | undefined
  if (group.phase === 'fenced') { line = COPY['C-P3-8']; tone = 'danger' }
  else if (group.phase === 'removed' || group.phase === 'ended') { line = COPY['C-P3-9']; tone = 'danger' }
  else if (group.phase === 'joining') line = COPY['C-P3-6']
  else if (group.heldCount > 0) { line = COPY['C-P3-7']; tone = 'warn' }
  const time = group.last ? formatListTime(group.last.at) : ''
  const count = group.memberCount === 1 ? '1 member' : `${group.memberCount} members`
  const description = [group.name, COPY['C-P3-5'], count, preview ?? 'No messages yet', group.unread ? `${group.unread} unread` : '', line && line !== preview ? line : '', unreachable ? COPY['C-P3-10'] : ''].filter(Boolean).join('. ')
  return { line, tone, time, offline: unreachable, description }
}

export class GroupList {
  constructor(private readonly ctx: ScreenCtx) {}

  /** The chip, only while the switch is on. */
  chip(): [string, string] { return [FILTER_KEY, COPY['C-P3-1']] }

  /** Called at the end of every Chats list draw. Takes its own rows out first, then puts them in. */
  paintList(list: HTMLElement, filter: string): void {
    list.querySelectorAll('[data-pg-row], [data-pg-heading], [data-pg-empty]').forEach(el => el.remove())
    const { groups } = this.ctx.store.snapshot
    const pinned = pins()
    const wanted = groups
      .filter(g => filter === 'unread' ? g.unread > 0 : filter === 'mentions' ? false : true)
      .sort((a, b) => Number(pinned.has(b.session)) - Number(pinned.has(a.session)) || (b.last?.at ?? 0) - (a.last?.at ?? 0))
    if (filter === FILTER_KEY) list.replaceChildren()
    const rows: HTMLElement[] = []
    if (filter === FILTER_KEY && !wanted.length) rows.push(this.#empty())
    else if (wanted.length) {
      rows.push(h('li', { class: 'roomSection', 'data-pg-heading': '' }, h('h3', {}, COPY['C-P3-11'])))
      rows.push(...wanted.map(g => this.#row(g, pinned.has(g.session))))
    }
    list.prepend(...rows)
    // The list is one tab stop. Keep exactly one row in the order.
    const opens = Array.from(list.querySelectorAll<HTMLButtonElement>('.roomRow .open'))
    const stop = opens.find(o => o.getAttribute('aria-current') === 'true') ?? opens.find(o => o.tabIndex === 0 && !o.closest('[data-pg-row]')) ?? opens[0]
    for (const open of opens) open.tabIndex = open === stop ? 0 : -1
  }

  #empty(): HTMLElement {
    const { device, keeperHere } = this.ctx.store.snapshot
    const signedIn = this.ctx.deps.signedIn()
    const kids: Node[] = [h('p', { class: 'emptyTitle' }, COPY['C-P3-4'])]
    if (!signedIn) kids.push(h('p', { class: 'note' }, COPY['C-P3-19']), button(COPY['C-P1-20'], () => this.ctx.deps.openSignIn(), 'primary'))
    else if (device.state === 'not-set-up') kids.push(h('p', { class: 'note' }, COPY['C-P3-17']), button(COPY['C-P3-18'], () => this.ctx.go.openSetup(), 'primary', { 'data-pg-setup': '' }))
    else {
      kids.push(h('p', { class: 'note' }, COPY['C-P3-4a']))
      const actions = h('div', { class: 'pgRow' })
      if (keeperHere || this.ctx.driver.paired) actions.append(button(COPY['C-P3-4b'], () => this.ctx.go.openNewGroup(), 'primary', { 'data-pg-new': '' }))
      else kids.push(h('p', { class: 'note', 'data-pg-not-keeper': '' }, COPY['C-P3-4d']))
      actions.append(button(COPY['C-P3-4c'], () => this.ctx.go.openJoin(), keeperHere ? '' : 'primary', { 'data-pg-join': '' }))
      kids.push(actions)
    }
    return h('li', { class: 'pgEmpty', 'data-pg-empty': '' }, ...kids)
  }

  #row(group: GroupSummary, pinned: boolean): HTMLLIElement {
    const state = rowState(this.ctx, group)
    const row = h('li', { class: `roomRow${group.unread ? ' hasUnread' : ''}`, 'data-pg-row': group.session, 'data-room': `pg-${group.session}` })
    const descId = `pgDesc-${group.session}`
    const open = h('button', { type: 'button', class: 'open', 'data-action': 'open', 'aria-label': copy('C-P3-16', { name: group.name }), 'aria-describedby': descId,
      'aria-current': this.ctx.store.snapshot && document.documentElement.dataset.pgOpen === group.session ? 'true' : undefined,
      onClick: () => this.ctx.go.openGroup(group.session) })
    const text = h('span', { class: 'roomText' }, h('span', { class: 'roomName' }, group.name))
    if (state.line) text.append(h('span', { class: `roomPreview${state.tone ? ` pg-${state.tone}` : ''}` }, svg(state.tone === 'warn' ? 'warn' : 'group-lock'), ' ', state.line))
    open.append(avatar(group.session, group.name), text)
    const time = h('span', { class: 'roomTime' })
    if (pinned) time.append(h('span', { class: 'roomPin', 'aria-hidden': 'true' }, svg('pin')))
    time.append(state.offline ? h('span', { class: 'pgOffline', 'aria-hidden': 'true' }, svg('warn')) : state.time)
    const aside = h('div', { class: 'roomAside' }, time)
    if (group.unread) aside.append(h('span', { class: 'unread', 'data-count': group.unread, 'aria-label': `${group.unread} unread` }, String(group.unread)))
    const [menuOpener, menu] = this.#menu(group, pinned)
    row.append(open, aside, menuOpener, menu, h('span', { id: descId, class: 'sr-only' }, state.description))
    row.addEventListener('contextmenu', event => {
      event.preventDefault()
      menuHandles.get(menu)?.openAt(event.clientX || row.getBoundingClientRect().left + 16, event.clientY || row.getBoundingClientRect().bottom)
    })
    return row
  }

  #menu(group: GroupSummary, pinned: boolean): [HTMLButtonElement, HTMLElement] {
    const id = `pgMenu-${group.session}`
    const opener = h('button', { type: 'button', class: 'rowMenu', 'aria-label': copy('C-P3-15', { name: group.name }) }, '⋯')
    const menu = h('div', { id, class: 'rowMenuPopover' })
    menuItem(menu, pinned ? COPY['C-P3-13'] : COPY['C-P3-12'], () => {
      const set = pins(); if (set.has(group.session)) set.delete(group.session); else set.add(group.session)
      savePins(set); this.ctx.deps.repaintList()
    }, { action: 'pin' })
    menuItem(menu, COPY['C-P3-14'], () => this.ctx.driver.markRead(group.session), { action: 'mark-read' })
    menuItem(menu, COPY['C-P6-1'], () => { this.ctx.go.openGroup(group.session); this.ctx.go.openInfo(group.session) }, { action: 'info' })
    if (!this.ctx.driver.paired) menuItem(menu, COPY['C-P6-4'], () => void confirmLeave(this.ctx, group.session), { danger: true, action: 'leave' })
    menuHandles.set(menu, wireMenu(opener, menu))
    return [opener, menu]
  }
}
const menuHandles = new WeakMap<HTMLElement, ReturnType<typeof wireMenu>>()

/** The two New menu items. Returns a function that removes them again. */
export function addNewMenuItems(ctx: ScreenCtx, menu: HTMLElement): () => void {
  const make = (id: string, label: string, run: () => void): HTMLButtonElement => {
    const el = h('button', { id, type: 'button', role: 'menuitem', tabindex: '-1', 'data-private-groups': '' }, svg('group-lock'), h('span', {}, label))
    el.addEventListener('click', run)
    return el
  }
  const create = make('newMenuPrivateGroup', COPY['C-P3-2'], () => ctx.go.openNewGroup())
  const join = make('newMenuJoinPrivateGroup', COPY['C-P3-3'], () => ctx.go.openJoin())
  const anchor = menu.querySelector('#newMenuRoom')
  if (anchor) anchor.after(create, join); else menu.prepend(create, join)
  const sync = (): void => {
    const { device, keeperHere } = ctx.store.snapshot
    const unsupported = device.state === 'unsupported-signer'
    create.hidden = unsupported || (device.state === 'ready' && !keeperHere && !ctx.driver.paired) || !ctx.deps.signedIn()
    join.hidden = unsupported || !ctx.deps.signedIn()
  }
  sync()
  const off = ctx.store.subscribe(sync)
  document.getElementById('newMenuButton')?.addEventListener('click', sync)
  return () => {
    off(); document.getElementById('newMenuButton')?.removeEventListener('click', sync)
    create.remove(); join.remove()
  }
}

/** P4. One field, the home shown as text, and Create group. */
export function openNewGroup(ctx: Ctx): void {
  const { device } = ctx.store.snapshot
  if (device.state !== 'ready') {
    const dialog = openDialog({ title: COPY['C-P4-1'] })
    dialog.body.append(h('p', { 'data-pg-needs-setup': '' }, COPY['C-P4-8']), button(COPY['C-P1-5'], () => { dialog.close(); ctx.go.openSetup() }, 'primary'))
    return
  }
  const nameId = 'pgGroupName'
  const field = h('input', { id: nameId, type: 'text', maxlength: '80', autocomplete: 'off', enterkeyhint: 'done', required: true, 'aria-describedby': 'pgGroupNameError' }) as HTMLInputElement
  const error = h('p', { id: 'pgGroupNameError', class: 'pgDanger', role: 'alert' })
  const create = h('button', { type: 'submit', class: 'primary', 'data-pg-create': '' }, COPY['C-P4-4'])
  const form = h('form', { class: 'pgForm', novalidate: true },
    h('div', { class: 'pgField' }, h('label', { for: nameId }, COPY['C-P4-2']), field, error),
    h('p', { class: 'note' }, copy('C-P4-3', { home: ctx.driver.homeName() })),
    h('div', { class: 'pgRow pgActions' }, create, button(COPY['C-P4-5'], () => ui.close(), 'quiet')))
  const ui = openDialog({ title: COPY['C-P4-1'], className: 'pgNew', focus: () => field })
  ui.body.append(form)
  form.addEventListener('submit', async event => {
    event.preventDefault()
    const name = field.value.trim()
    if (!name) { error.textContent = COPY['C-P4-6']; field.setAttribute('aria-invalid', 'true'); field.focus(); return }
    error.textContent = ''; create.disabled = true; create.textContent = COPY['C-P4-4a']
    const boxes = await ctx.driver.homeBoxes()
    const made = await ctx.driver.create({ name, homeBoxId: boxes.find(b => b.keeperHere)?.id ?? boxes[0]?.id ?? '' })
    if (!made.ok) { create.disabled = false; create.textContent = COPY['C-P4-4']; error.textContent = COPY['C-P4-7']; return }
    ui.close()
    ctx.go.openGroup(made.session)
  })
  void extra
}
