import { CodeSheet } from './code-sheet.js'
import type { InvitationReview, InvitationState, InviteProblem, Payload } from './contract.js'
import { COPY, copy } from './copy.js'
import type { Ctx } from './ctx.js'
import { avatar, button, h, liveRegion } from './dom.js'
import { openDialog, type PgDialog } from './dialogs.js'

type Mode = 'together' | 'apart'
const modes = new Map<string, Mode>()

/** Two large choices: Together or Not together. */
function howChoice(onPick: (mode: Mode) => void): HTMLElement {
  const choice = (mode: Mode, title: string, text: string): HTMLButtonElement =>
    h('button', { type: 'button', class: 'pgBig', 'data-pg-how': mode, onClick: () => onPick(mode) }, h('strong', {}, title), h('span', { class: 'note' }, text))
  return h('div', { class: 'pgHow', role: 'group', 'aria-label': COPY['C-P7-1'] },
    choice('together', COPY['C-P7-1a'], COPY['C-P7-1b']), choice('apart', COPY['C-P7-1c'], COPY['C-P7-1d']))
}

/** The vertical progress list, collapsed to one line in landscape (CSS). */
function steps(titles: string[], current: number): HTMLElement {
  const line = h('button', { type: 'button', class: 'pgStepLine', 'aria-expanded': 'false', onClick: () => {
    const open = list.classList.toggle('pgOpen'); line.setAttribute('aria-expanded', String(open))
  } }, copy('C-P7-17', { i: current + 1, n: titles.length, step: titles[current] }))
  const list = h('ol', { class: 'pgSteps pgLegs', 'aria-label': COPY['C-P7-0'] },
    ...titles.map((title, i) => h('li', { class: 'pgStepItem', 'data-state': i < current ? 'done' : i === current ? 'progress' : 'waiting', 'aria-current': i === current ? 'step' : undefined },
      h('span', { class: 'pgStepNo', 'aria-hidden': 'true' }, String(i + 1)), h('span', {}, title))))
  return h('div', { class: 'pgProgressBlock' }, line, list)
}

const INVITE_ERRORS: Record<InviteProblem, (name: string) => string> = {
  'wrong-join-code': name => copy('C-P7-8', { name }),
  'wrong-reply': name => copy('C-P7-9', { name }),
  expired: () => COPY['C-P7-10'],
  'add-failed': name => copy('C-P7-11', { name }),
}

/** P7. The inviter's four legs. Leaving keeps the invitation pending. */
export function openInvite(ctx: Ctx, session: string, resumeId?: string): void {
  const group = ctx.store.group(session)
  if (!group || !(group.isAdmin && group.isKeeperDevice)) return
  let id = resumeId
  let name = resumeId ? ctx.store.invitations(session).find(i => i.id === resumeId)?.label ?? '' : ''
  let mode: Mode | undefined = resumeId ? modes.get(resumeId) : undefined
  let phase: 'name' | 'legs' | 'done' = resumeId && mode ? 'legs' : 'name'
  let skipHome = false
  let local = 0
  let sheet: CodeSheet | undefined
  let payload: Payload | undefined
  let issuing = false
  let error: string | undefined
  let expired = false
  let ui: PgDialog
  const live = liveRegion()

  const legs = () => (skipHome ? ['join-code', 'invitation', 'reply'] as const : ['home-pass', 'join-code', 'invitation', 'reply'] as const)
  const legTitle = (leg: string): string => ({ 'home-pass': copy('C-P7-2', { name }), 'join-code': copy('C-P7-3', { name }), invitation: copy('C-P7-4', { name }), reply: copy('C-P7-5', { name }) } as Record<string, string>)[leg]
  const driverLeg = (): InvitationState | undefined => id ? ctx.store.invitations(session).find(i => i.id === id) : undefined
  const currentIndex = (): number => {
    const inv = driverLeg()
    const fromDriver = typeof inv?.leg === 'number' ? inv.leg - 1 - (skipHome ? 1 : 0) : 0
    return Math.max(local, fromDriver, 0)
  }

  function render(): void {
    sheet?.destroy(); sheet = undefined
    const inv = driverLeg()
    if (phase === 'name') return renderName()
    if (id && !inv && phase === 'legs' && currentIndex() >= legs().length - 1 && local >= legs().length) phase = 'done'
    if (phase === 'done' || (id && !inv && local >= legs().length)) {
      ui.body.replaceChildren(h('p', { 'data-pg-added': '' }, copy('C-P7-7', { name })), button(COPY['C-P9-12'], () => ui.close(), 'primary'))
      return
    }
    if (expired || inv?.error === 'expired') {
      ui.body.replaceChildren(h('p', { class: 'pgDanger', role: 'alert' }, COPY['C-P7-10']), button(COPY['C-P7-10a'], () => { void cancel().then(() => { id = undefined; local = 0; expired = false; phase = 'name'; render() }) }, 'primary'))
      return
    }
    if (inv?.leg === 'adding') {
      ui.body.replaceChildren(h('p', { 'data-pg-adding': '' }, copy('C-P7-6', { name })), h('p', { class: 'note', role: 'status' }, copy('C-P7-12', { name })))
      return
    }
    const index = Math.min(currentIndex(), legs().length - 1)
    const leg = legs()[index]
    const body = h('div', { class: 'pgLeg', 'data-pg-leg': leg })
    ui.setTitle(copy('C-P7-16', { name }))
    ui.body.replaceChildren(steps(legs().map(legTitle), index), body, live)
    if (error || inv?.error) body.append(h('p', { class: 'pgDanger', role: 'alert', 'data-pg-error': '' }, error ?? INVITE_ERRORS[inv!.error === 'mismatch' ? 'wrong-reply' : inv!.error === 'refused' ? 'add-failed' : inv!.error!]?.(name) ?? ''))
    const together = mode === 'together'
    if (leg === 'home-pass' || leg === 'invitation') {
      if (!payload) { void issue(leg); body.append(h('p', { class: 'note', role: 'status' }, COPY['C-P7-20'])); return }
      sheet = new CodeSheet({ codec: ctx.driver.codec(), kind: payload.kind, name, payload, together, announce: say, onShown: () => { payload = undefined; local = index + 1; render() } })
    } else {
      const kind = leg === 'join-code' ? 'join-code' : 'reply'
      sheet = new CodeSheet({ codec: ctx.driver.codec(), kind, name, together, pasteLabel: copy(leg === 'join-code' ? 'C-P7-15a' : 'C-P7-15b', { name }), announce: say,
        check: text => ctx.driver.checkPaste(text, kind, { invitationId: id }), onPayload: text => void submit(leg, text) })
    }
    body.append(sheet.el)
    queueMicrotask(() => sheet?.focus())
  }

  const say = (text: string): void => { live.textContent = text }

  async function issue(leg: 'home-pass' | 'invitation'): Promise<void> {
    if (issuing || !id) return
    issuing = true
    const made = await ctx.driver.invitationPayload(id, leg)
    issuing = false
    if (!made) { error = COPY['C-P7-21']; payload = undefined; render(); return }
    error = undefined; payload = made; render()
  }

  async function submit(leg: 'join-code' | 'reply', text: string): Promise<void> {
    if (!id) return
    const result = await ctx.driver.submitInvitationPayload(id, leg, text)
    if (result.ok) { error = undefined; payload = undefined; local = leg === 'join-code' ? Math.max(local, legs().indexOf('invitation')) : legs().length; render(); return }
    if (result.problem === 'expired') expired = true
    error = INVITE_ERRORS[result.problem](name); render()
  }

  async function cancel(): Promise<void> { if (id) await ctx.driver.cancelInvitation(id) }

  function renderName(): void {
    ui.setTitle(COPY['C-P7-0'])
    const nameId = 'pgInviteName'
    const field = h('input', { id: nameId, type: 'text', maxlength: '60', autocomplete: 'off', enterkeyhint: 'done', value: name, 'aria-describedby': 'pgInviteHelp pgInviteNameError' }) as HTMLInputElement
    const err = h('p', { id: 'pgInviteNameError', class: 'pgDanger', role: 'alert' })
    const help = h('p', { id: 'pgInviteHelp', class: 'note' }, copy('C-P7-0c', { name: name || COPY['C-P5-32'] }))
    field.addEventListener('input', () => { name = field.value.trim(); help.textContent = copy('C-P7-0c', { name: name || COPY['C-P5-32'] }) })
    const how = howChoice(pick => {
      name = field.value.trim()
      if (!name) { err.textContent = COPY['C-P4-6']; field.focus(); return }
      mode = pick
      if (!id) {
        const started = ctx.driver.startInvitation(session, name)
        if (!started) return
        id = started.id; skipHome = started.skipHomePass
      }
      modes.set(id, pick)
      phase = 'legs'; render()
    })
    ui.body.replaceChildren(h('div', { class: 'pgField' }, h('label', { for: nameId }, COPY['C-P7-0a']), h('span', { class: 'note' }, COPY['C-P7-0b']), field, err), help, h('h3', { class: 'pgSub' }, COPY['C-P7-1']), how)
    field.focus()
  }

  ui = openDialog({ title: COPY['C-P7-0'], className: 'pgFlow', onClose: () => { sheet?.destroy(); off() } })
  const off = ctx.store.subscribe(() => { if (ui.dialog.isConnected && phase !== 'name') render() })
  render()
  void ctx.deps.announce
}

/** P8. The invitee's flow. The inviter is checked against saved contacts first, then by the words. */
export function openJoin(ctx: Ctx, onWaiting?: () => void): void {
  type Step = 'how' | 'setup' | 'pass' | 'code' | 'invite' | 'review' | 'reply' | 'waiting' | 'declined'
  let step: Step = ctx.store.snapshot.device.state === 'ready' ? 'how' : 'setup'
  let mode: Mode = 'apart'
  let sheet: CodeSheet | undefined
  let payload: Payload | undefined
  let review: InvitationReview | undefined
  let reply: Payload | undefined
  let confirmedWords = false
  let error: string | undefined
  let needsPass = false
  const live = liveRegion()
  const say = (text: string): void => { live.textContent = text }
  const ui = openDialog({ title: COPY['C-P8-1'], className: 'pgFlow', onClose: () => { sheet?.destroy(); off() } })
  const off = ctx.store.subscribe(() => { if (step === 'setup' && ctx.store.snapshot.device.state === 'ready') { step = 'how'; render() } })

  const titles = (): string[] => [...(needsPass ? [COPY['C-P8-2']] : []), COPY['C-P8-3'], COPY['C-P8-4'], COPY['C-P8-10']]
  const index = (): number => ({ pass: 0, code: needsPass ? 1 : 0, invite: needsPass ? 2 : 1, review: needsPass ? 2 : 1, reply: needsPass ? 3 : 2 } as Record<string, number>)[step] ?? 0

  function render(): void {
    sheet?.destroy(); sheet = undefined
    const kids: Node[] = []
    if (step === 'setup') {
      ui.body.replaceChildren(h('p', { 'data-pg-needs-setup': '' }, COPY['C-P4-8']), button(COPY['C-P1-5'], () => { ui.close(); ctx.go.openSetup() }, 'primary'))
      return
    }
    if (step === 'how') { ui.body.replaceChildren(h('h3', { class: 'pgSub' }, COPY['C-P7-1']), howChoice(pick => { mode = pick; needsPass = ctx.driver.needsHomePass(); step = needsPass ? 'pass' : 'code'; render() })); return }
    if (step === 'waiting') {
      const inviter = review?.inviterName ?? COPY['C-P5-32']
      ui.body.replaceChildren(h('p', { 'data-pg-waiting': '' }, copy('C-P8-11', { inviter })), button(COPY['C-P2-8a'], () => ui.close(), 'primary'))
      return
    }
    if (step === 'declined') {
      ui.body.replaceChildren(h('p', { class: 'pgDanger', role: 'alert', 'data-pg-declined': '' }, copy('C-P8-17', { inviter: review?.inviterName ?? COPY['C-P5-32'] })), button(COPY['C-P9-12'], () => ui.close(), 'primary'))
      return
    }
    if (step === 'review' && review) return renderReview(review)
    kids.push(steps(titles(), index()))
    if (error) kids.push(h('p', { class: 'pgDanger', role: 'alert', 'data-pg-error': '' }, error))
    const together = mode === 'together'
    if (step === 'pass') {
      sheet = new CodeSheet({ codec: ctx.driver.codec(), kind: 'home-pass', name: '', together, pasteLabel: COPY['C-P2-18'], announce: say,
        check: text => ctx.driver.checkPaste(text, 'home-pass'), onPayload: text => void usePass(text) })
    } else if (step === 'code') {
      if (!payload) { void ctx.driver.joinCode().then(p => { payload = p; render() }); kids.push(h('p', { class: 'note', role: 'status' }, COPY['C-P7-20'])); ui.body.replaceChildren(...kids, live); return }
      kids.push(h('p', { class: 'note' }, COPY['C-P8-3a']))
      sheet = new CodeSheet({ codec: ctx.driver.codec(), kind: 'join-code', name: COPY['C-P8-18'], payload, together, announce: say, onShown: () => { step = 'invite'; render() } })
    } else if (step === 'invite') {
      sheet = new CodeSheet({ codec: ctx.driver.codec(), kind: 'invitation', name: COPY['C-P8-18'], together, pasteLabel: COPY['C-P8-20'], announce: say,
        check: text => ctx.driver.checkPaste(text, 'invitation'), onPayload: text => void receive(text) })
    } else if (step === 'reply' && reply) {
      sheet = new CodeSheet({ codec: ctx.driver.codec(), kind: 'reply', name: review?.inviterName ?? COPY['C-P8-18'], payload: reply, together, announce: say, onShown: () => { step = 'waiting'; render(); onWaiting?.() } })
    }
    if (sheet) kids.push(sheet.el)
    ui.body.replaceChildren(...kids, live)
    queueMicrotask(() => sheet?.focus())
  }

  async function usePass(text: string): Promise<void> {
    const result = await ctx.driver.joinHomePass(text)
    if (result.ok) { error = undefined; needsPass = true; step = 'code'; render(); return }
    error = result.problem === 'box-silent' ? COPY['C-P2-12'] : COPY['C-P2-11']; render()
  }

  async function receive(text: string): Promise<void> {
    const result = await ctx.driver.receiveInvitation(text)
    if (!result.ok) {
      const inviter = review?.inviterName ?? COPY['C-P5-32']
      error = result.problem === 'wrong-device' ? copy('C-P8-12', { inviter }) : result.problem === 'expired' ? copy('C-P8-13', { inviter }) : result.problem === 'changed' ? copy('C-P8-14', { inviter }) : COPY['C-P8-15']
      render(); return
    }
    review = result.review; confirmedWords = false; error = undefined; step = 'review'; render()
  }

  function renderReview(r: InvitationReview): void {
    const match = ctx.deps.matchContact(r.inviter, r.inviterName)
    const trusted = match.kind === 'exact' || confirmedWords
    const who = match.kind === 'exact' ? match.name : r.inviterName
    const card = h('div', { class: 'pgReview', 'data-pg-review': '' },
      h('div', { class: 'pgFrom' }, avatar(r.inviter, who, 'pgAvatar'), h('div', {}, h('strong', {}, copy('C-P8-5', { inviter: who })), match.kind === 'none' ? h('p', { class: 'note', 'data-pg-not-contact': '' }, COPY['C-P8-5a']) : false)),
      match.kind === 'lookalike' ? h('p', { class: 'pgWarn', role: 'alert', 'data-pg-lookalike': '' }, copy('C-P8-6', { contact: match.name })) : false,
      h('p', {}, copy('C-P8-7', { group: r.group, n: r.memberCount })),
      h('section', { class: 'pgWords', 'aria-label': COPY['C-P8-8'] }, h('h3', { class: 'pgSub' }, COPY['C-P8-8']),
        h('p', { 'data-pg-you-say': '' }, copy('C-P8-8b', { inviter: who, phrase: r.safety.youSay })),
        h('p', { 'data-pg-they-say': '' }, copy('C-P8-8c', { inviter: who, phrase: r.safety.theySay })),
        h('p', { class: 'note' }, copy('C-P8-8d', { inviter: who }))))
    const actions = h('div', { class: 'pgRow pgActions' })
    // TODO(owner decision): the engine can compare safety words only after the invitee's reply (leg 4), but the spec
    // gates Join on the words here at leg 3. Until the owner decides, the gate stays at this step.
    if (match.kind !== 'exact') {
      if (!confirmedWords) {
        actions.append(button(COPY['C-P8-16a'], () => { confirmedWords = true; render() }, '', { 'data-pg-words-match': '' }),
          button(COPY['C-P8-16b'], () => { ctx.driver.declineInvitation(r.digest); step = 'declined'; render() }, 'quiet danger', { 'data-pg-words-differ': '' }))
      }
    }
    const join = button(COPY['C-P8-9'], () => void accept(r), 'primary', { 'data-pg-join-group': '', disabled: !trusted })
    actions.append(join, button(COPY['C-P8-9a'], () => { ctx.driver.declineInvitation(r.digest); ui.close() }, 'quiet'))
    ui.body.replaceChildren(card, actions, live)
    function renderFocus(): void { (confirmedWords || match.kind === 'exact' ? join : actions.querySelector<HTMLElement>('button'))?.focus() }
    queueMicrotask(renderFocus)
  }

  async function accept(r: InvitationReview): Promise<void> {
    const result = await ctx.driver.acceptInvitation(r.digest)
    if (!result.ok) { error = COPY['C-P7-21']; step = 'invite'; render(); return }
    reply = result.reply; step = 'reply'; render()
  }

  render()
}
