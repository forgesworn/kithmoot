import { menuItem, wireMenu } from '../menu.js'
import type { MemberState, PersonRef } from './contract.js'
import { COPY, copy } from './copy.js'
import { paired, type ScreenCtx } from './ctx.js'
import { avatar, button, h, iconButton } from './dom.js'
import { openDialog } from './dialogs.js'

/** C-P6-4 and C-P6-5: leave, or explain why the last admin cannot yet. */
export async function confirmLeave(ctx: ScreenCtx, session: string): Promise<void> {
  const group = ctx.store.group(session)
  if (!group || paired(ctx)) return
  const admins = ctx.driver.people(session).filter(p => p.role === 'admin')
  if (group.isAdmin && admins.length <= 1 && group.memberCount > 1) {
    const ui = openDialog({ title: copy('C-P6-4a', { group: group.name }) })
    ui.body.append(h('p', { 'data-pg-last-admin': '' }, COPY['C-P6-5']),
      button(COPY['C-P6-5a'], () => { ui.close(); ctx.go.openGroup(session); ctx.go.openInfo(session) }, 'primary'))
    return
  }
  const ok = await ctx.deps.confirm({ title: copy('C-P6-4a', { group: group.name }), message: COPY['C-P6-4b'], confirmLabel: COPY['C-P6-4c'], cancelLabel: COPY['C-P6-4d'], danger: true })
  if (!ok) return
  await ctx.driver.leave(session)
  ctx.go.closeGroup()
}

function memberLine(member: MemberState, person: PersonRef | undefined): { admin: boolean; adding: boolean; removing: boolean; label: string } {
  const admin = member.devices.some(d => d.admin)
  return { admin, adding: member.devices.some(d => d.pending), removing: member.devices.some(d => d.removing), label: person?.name ?? COPY['C-P10-7'] }
}

/** P6. Rendered into a container the conversation owns, so it is a column, a sheet or a page by width. */
export class GroupInfo {
  readonly el: HTMLElement
  readonly #content = h('div', { class: 'pgInfoBody' })
  #editing = false
  constructor(private readonly ctx: ScreenCtx, private readonly session: string, private readonly close: () => void) {
    const heading = h('h2', { id: 'pgInfoTitle', tabindex: '-1' }, COPY['C-P6-1'])
    this.el = h('aside', { class: 'pgInfo', 'aria-labelledby': 'pgInfoTitle', 'data-pg-info': '', 'data-private-groups': '' },
      h('header', { class: 'pgInfoHead' }, iconButton('back', COPY['C-P6-11'], close, { class: 'barBtn pgInfoBack' }), heading), this.#content)
    this.render()
  }

  focusTitle(): void { this.el.querySelector<HTMLElement>('#pgInfoTitle')?.focus({ preventScroll: true }) }

  render(): void {
    const { ctx, session } = this
    const group = ctx.store.group(session)
    if (!group) return
    const people = ctx.driver.people(session)
    const members = ctx.store.members(session)
    const kids: Node[] = []
    // Name, with Edit for admins.
    if (this.#editing && !paired(ctx)) {
      const field = h('input', { type: 'text', maxlength: '80', value: group.name, 'aria-label': COPY['C-P6-8'], enterkeyhint: 'done', autocomplete: 'off' }) as HTMLInputElement
      const form = h('form', { class: 'pgRow' }, field, h('button', { type: 'submit', class: 'primary' }, COPY['C-P6-7']))
      form.addEventListener('submit', async event => { event.preventDefault(); const name = field.value.trim(); if (name) await ctx.driver.rename(session, name); this.#editing = false; this.render() })
      kids.push(form)
    } else {
      kids.push(h('div', { class: 'pgNameRow' }, h('h3', { class: 'pgGroupName' }, group.name), group.isAdmin && !paired(ctx) ? button(COPY['C-P6-1b'], () => { this.#editing = true; this.render() }, 'quiet', { 'aria-label': `${COPY['C-P6-1b']}: ${group.name}` }) : false))
    }
    kids.push(h('p', { class: 'note' }, copy('C-P6-1a', { home: ctx.driver.homeName(session) })))
    if (group.renewalDue) kids.push(h('p', { class: 'note pgWarn' }, copy('C-P5-21', { date: new Date(group.bindingExpiresAt * 1000).toLocaleDateString([], { day: 'numeric', month: 'long' }) })))
    // The paired flow separately checks storage authority on this device
    // before proposing Add. Never infer storage rights from the admin role.
    if (group.phase === 'active') {
      if (group.isAdmin && (group.isKeeperDevice || paired(ctx))) kids.push(button(COPY['C-P6-2'], () => ctx.go.openInvite(session), 'primary', { 'data-pg-invite': '' }))
      else kids.push(h('p', { class: 'note', 'data-pg-keeper-only': '' }, paired(ctx) ? 'A group admin can invite someone from an authorised device.' : COPY['C-P6-2a']))
    }
    // Members and pending invitations.
    const list = h('ul', { class: 'pgList', 'aria-label': copy('C-P6-3', { n: group.memberCount }) })
    for (const member of members) {
      const person = people.find(p => p.person === member.person)
      const line = memberLine(member, person)
      const you = person?.isYou
      const state = line.removing ? COPY['C-P6-3d'] : line.adding ? COPY['C-P6-3c'] : undefined
      const sub = [line.admin ? COPY['C-P6-3a'] : '', you ? COPY['C-P6-3b'] : '', state ?? ''].filter(Boolean).join(' · ')
      const open = h('button', { type: 'button', class: 'pgMember', 'data-pg-member': member.person, 'aria-label': `${line.label}${sub ? `, ${sub}` : ''}`, onClick: () => ctx.go.openMember(session, member.person) },
        avatar(member.person, line.label, 'pgAvatar'), h('span', { class: 'pgMemberText' }, h('span', { class: 'pgMemberName' }, line.label), sub ? h('span', { class: 'note' }, sub) : false))
      list.append(h('li', { class: 'pgItem' }, open))
    }
    if (!paired(ctx)) for (const invitation of ctx.store.invitations(session)) {
      const hours = Math.max(1, Math.ceil((invitation.expiresAt - Date.now() / 1000) / 3600))
      const id = `pgInvMenu-${invitation.id}`
      const opener = h('button', { type: 'button', class: 'barBtn', 'aria-label': `${COPY['C-P6-3f']}: ${invitation.label}`, 'data-tip': COPY['C-P6-3f'] }, '⋯')
      const menu = h('div', { id, class: 'rowMenuPopover' })
      menuItem(menu, COPY['C-P6-3f'], () => void ctx.driver.cancelInvitation(invitation.id), { action: 'cancel-invitation' })
      wireMenu(opener, menu)
      const resume = h('button', { type: 'button', class: 'pgMember', 'data-pg-invitation': invitation.id, onClick: () => ctx.go.openInvite(session, invitation.id) },
        avatar(invitation.id, invitation.label, 'pgAvatar'),
        h('span', { class: 'pgMemberText' }, h('span', { class: 'pgMemberName' }, invitation.label), h('span', { class: 'note' }, copy('C-P6-3e', { hours }))))
      list.append(h('li', { class: 'pgItem' }, resume, opener, menu))
    }
    kids.push(h('h3', { class: 'pgSub' }, copy('C-P6-3', { n: group.memberCount })), list)
    if (!paired(ctx) && (group.phase === 'active' || group.phase === 'joining')) {
      kids.push(button(COPY['C-P6-4'], () => void confirmLeave(ctx, session), 'quiet danger pgLeave', { 'data-pg-leave': '' }))
    }
    this.#content.replaceChildren(...kids)
  }
}

/** P10, member detail. Remove, make admin, and the engine's claim shown verbatim. */
export function openMember(ctx: ScreenCtx, session: string, person: string): void {
  const group = ctx.store.group(session)
  const member = ctx.store.members(session).find(m => m.person === person)
  const ref = ctx.driver.people(session).find(p => p.person === person)
  if (!group || !member || !ref) return
  const ui = openDialog({ title: ref.name, className: 'pgMemberDialog' })
  const render = (): void => {
    const current = ctx.store.members(session).find(m => m.person === person)
    if (!current) { ui.close(); return }
    const adminDevices = current.devices.filter(d => d.admin).length
    const kids: Node[] = []
    const line = memberLine(current, ref)
    kids.push(h('p', { class: 'note' }, [line.admin ? COPY['C-P6-3a'] : COPY['C-P10-7'], ref.isYou ? COPY['C-P6-3b'] : '', line.removing ? COPY['C-P6-3d'] : line.adding ? COPY['C-P6-3c'] : ''].filter(Boolean).join(' · ')))
    if (adminDevices > 0 && adminDevices < current.devices.length) kids.push(h('p', { class: 'note' }, copy('C-P10-4a', { k: adminDevices, n: current.devices.length })))
    if (current.claimCopy) {
      // The engine's words, exactly as given.
      const claim = h('p', { class: 'pgClaim', 'data-pg-claim': '' })
      claim.textContent = current.claimCopy
      kids.push(h('h3', { class: 'pgSub' }, COPY['C-P10-3']), claim)
    }
    if (!paired(ctx) && current.canContinueRemoval) kids.push(button(COPY['C-P10-3b'], () => void ctx.driver.continueRemoval(session, person), '', { 'data-pg-continue': '' }))
    if (!paired(ctx) && group.isAdmin && !ref.isYou && !line.removing) {
      const onlyAdmin = line.admin && ctx.driver.people(session).filter(p => p.role === 'admin').length <= 1
      const toggle = button(line.admin ? COPY['C-P10-4f'] : COPY['C-P10-4e'], async () => { await ctx.driver.setAdmin(session, person, !line.admin); render() }, '', { disabled: onlyAdmin, 'data-pg-admin': '' })
      kids.push(toggle)
      if (onlyAdmin) kids.push(h('p', { class: 'note' }, COPY['C-P10-4b']))
      kids.push(button(COPY['C-P10-1'], async () => {
        const ok = await ctx.deps.confirm({ title: copy('C-P10-2a', { name: ref.name }), message: copy('C-P10-2b', { name: ref.name }), confirmLabel: COPY['C-P10-2c'], cancelLabel: COPY['C-P10-2d'], danger: true })
        if (ok) { await ctx.driver.removeMember(session, person); render() }
      }, 'danger pgRemove', { 'data-pg-remove': '' }))
    }
    ui.body.replaceChildren(...kids)
  }
  render()
  const off = ctx.store.subscribe(render)
  ui.dialog.addEventListener('close', off)
  ui.dialog.addEventListener('cancel', off)
}
