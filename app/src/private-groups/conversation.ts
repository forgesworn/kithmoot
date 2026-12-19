import { menuItem, wireMenu } from '../menu.js'
import type { GroupSummary, HomeLink, MessageState, MessageView } from './contract.js'
import { COPY, copy, failureReason, holdReason } from './copy.js'
import { composerRefusal } from './composer-guard.js'
import type { ScreenCtx } from './ctx.js'
import { avatar, button, formatClock, h, iconButton, liveRegion, svg } from './dom.js'
import { openDialog } from './dialogs.js'
import { confirmLeave, GroupInfo } from './group-info.js'

const RUN_SECONDS = 300

type Banner = { text: string; tone: 'info' | 'warn' | 'danger' | 'ok'; action?: { label: string; run: () => void } }

/** The words of one own-message state, as the line under the bubble and the tick's name. */
export function stateWords(state: MessageState): string {
  switch (state.state) {
    case 'sending': return COPY['C-P5-13']
    case 'deposited': return COPY['C-P5-14']
    case 'held': return copy('C-P5-15', { reason: holdReason(state.reason) })
    case 'failed': return copy('C-P5-16', { reason: failureReason(state.reason) })
  }
}

/**
 * P5, P11 and the joining, removed and refused states. It owns the main pane's
 * group view. It reuses the chat log's bubble classes and does not use the room
 * session: nothing here sends or reads anything except through the driver.
 */
export class ConversationPane {
  readonly el: HTMLElement
  #session: string | undefined
  readonly #bar = h('div', { class: 'roomBar pgBar' })
  readonly #banner = liveRegion('pgBanner')
  readonly #notes = h('div', { class: 'pgNotes' })
  readonly #log = h('div', { id: 'pgLog', class: 'pgLog', role: 'log', 'aria-label': COPY['C-P5-33'], 'aria-live': 'off', tabindex: '0' })
  readonly #jump = h('button', { type: 'button', class: 'pgJump', hidden: true }, `${COPY['C-P5-30']} ↓`) as HTMLButtonElement
  readonly #foot = h('div', { class: 'pgFoot' })
  readonly #field = h('textarea', { class: 'pgInput', rows: 1, autocomplete: 'off', enterkeyhint: 'send', 'aria-label': COPY['C-P5-11'], placeholder: COPY['C-P5-11'] }) as HTMLTextAreaElement
  readonly #send = h('button', { type: 'submit', class: 'primary pgSend', 'aria-label': COPY['C-P5-12'], 'data-tip': COPY['C-P5-12'] }, svg('send')) as HTMLButtonElement
  readonly #composer = h('form', { class: 'pgComposer', 'data-pg-composer': '' }, h('div', { class: 'composerField' }, this.#field), this.#send)
  readonly #main = h('div', { class: 'pgMain' })
  #info: GroupInfo | undefined
  #infoOpen = false
  #previousLink: HomeLink | undefined
  #drafts = new Map<string, string>()
  // A symbol holds the field while the owner is running. A message ID
  // holds an uncertain draft until a witnessed read or explicit review.
  #submissions = new Map<string, symbol | string>()
  #signature = ''
  #loading = false
  #stuck = true
  #unsubscribe: (() => void) | undefined
  #skeletonTimer: ReturnType<typeof setTimeout> | undefined
  #showSkeleton = false

  constructor(private readonly ctx: ScreenCtx) {
    this.el = h('section', { id: 'pgPane', class: 'pgPane', 'aria-label': COPY['C-P1-1'], 'data-private-groups': '', hidden: true }, this.#main)
    this.#main.append(this.#bar, this.#banner, this.#notes, h('div', { class: 'pgViewport' }, this.#log, this.#jump), this.#foot)
    this.#field.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); this.#composer.requestSubmit() }
    })
    this.#field.addEventListener('input', () => {
      if (this.#session) {
        if (composerRefusal(this.#field.value)) this.#drafts.delete(this.#session)
        else this.#drafts.set(this.#session, this.#field.value)
      }
      this.#field.style.height = 'auto'
      this.#field.style.height = `${Math.min(this.#field.scrollHeight, 140)}px`
    })
    this.#composer.addEventListener('submit', event => { event.preventDefault(); void this.#submit() })
    this.#log.addEventListener('scroll', () => {
      this.#stuck = this.#log.scrollHeight - this.#log.scrollTop - this.#log.clientHeight < 80
      if (this.#stuck) this.#jump.hidden = true
    }, { passive: true })
    this.#jump.addEventListener('click', () => { this.#scrollEnd(); this.#field.focus() })
    this.#log.addEventListener('keydown', event => this.#logKeys(event))
  }

  get session(): string | undefined { return this.#session }
  get infoOpen(): boolean { return this.#infoOpen }

  open(session: string): void {
    this.close(false)
    this.#session = session
    this.#signature = ''
    this.el.hidden = false
    this.#field.value = this.#drafts.get(session) ?? ''
    this.#previousLink = this.ctx.store.snapshot.home
    this.#unsubscribe = this.ctx.store.subscribe(() => this.render())
    this.ctx.driver.open(session)
    this.#loading = true
    this.#showSkeleton = false
    this.#skeletonTimer = setTimeout(() => { if (this.#loading) { this.#showSkeleton = true; this.render() } }, 300)
    void this.ctx.store.load(session).then(() => { this.#loading = false; clearTimeout(this.#skeletonTimer); this.render(); this.#scrollEnd() })
    this.ctx.driver.markRead(session)
    this.render()
    if (window.matchMedia('(pointer: fine)').matches && !this.#field.disabled && this.#composer.isConnected) this.#field.focus({ preventScroll: true })
  }

  reset(): void {
    this.close(false)
    this.#drafts.clear()
    this.#submissions.clear()
    this.#field.value = ''
    this.#log.replaceChildren()
    this.#bar.replaceChildren()
    this.#notes.replaceChildren()
    this.#foot.replaceChildren()
    this.#banner.replaceChildren()
  }

  close(notify = true): void {
    this.#unsubscribe?.(); this.#unsubscribe = undefined
    clearTimeout(this.#skeletonTimer)
    if (this.#session) this.ctx.driver.open(undefined)
    this.#session = undefined
    this.#info = undefined; this.#infoOpen = false
    this.el.querySelector('.pgInfo')?.remove()
    this.el.classList.remove('pgHasInfo')
    this.el.hidden = true
    if (notify) this.ctx.deps.repaintList()
  }

  showInfo(): void {
    if (!this.#session) return
    this.#infoOpen = true
    this.#info = new GroupInfo(this.ctx, this.#session, () => this.hideInfo())
    this.el.append(this.#info.el)
    this.el.classList.add('pgHasInfo')
    queueMicrotask(() => this.#info?.focusTitle())
  }

  hideInfo(): void {
    this.#info?.el.remove(); this.#info = undefined; this.#infoOpen = false
    this.el.classList.remove('pgHasInfo')
    this.#bar.querySelector<HTMLElement>('.roomIdentity')?.focus({ preventScroll: true })
  }

  // ---------------------------------------------------------------- render

  render(): void {
    const session = this.#session
    const group = this.ctx.store.group(session)
    if (!session || !group) {
      if (session && !group) this.ctx.go.closeGroup()
      return
    }
    this.#renderBar(group)
    this.#renderBanner(group)
    const sig = JSON.stringify([group, this.ctx.store.list(session), this.#loading, this.#showSkeleton, this.ctx.store.snapshot.device.state, this.ctx.store.snapshot.home.state, this.ctx.store.snapshot.historyLimited.includes(session)])
    if (sig !== this.#signature) { this.#signature = sig; this.#renderBody(group) }
    this.#info?.render()
  }

  #renderBar(group: GroupSummary): void {
    const back = iconButton('back', COPY['C-P5-23'], () => this.ctx.go.closeGroup(), { class: 'barBtn pgBack', id: 'pgBack' })
    const members = group.memberCount === 1 ? COPY['C-P5-1a'] : copy('C-P5-1', { n: group.memberCount })
    const identity = h('button', { type: 'button', class: 'roomIdentity', 'aria-label': `${group.name}. ${members}. ${COPY['C-P5-25']}`, 'aria-expanded': String(this.#infoOpen), onClick: () => this.#infoOpen ? this.hideInfo() : this.ctx.go.openInfo(group.session) },
      avatar(group.session, group.name, 'roomAvatar pgBarAvatar'),
      h('span', { class: 'roomIdentityText' }, h('h2', { class: 'roomTitle' }, group.name), h('span', { class: 'roomSubline' }, h('span', { class: 'roomWho' }, members))))
    const menuId = 'pgMoreMenu'
    const more = iconButton('more', COPY['C-P5-24'], () => {}, { id: 'pgMore' })
    const menu = h('div', { id: menuId, class: 'menuPopover' })
    menuItem(menu, COPY['C-P6-1'], () => this.ctx.go.openInfo(group.session), { action: 'info' })
    if (!this.ctx.driver.paired) menuItem(menu, COPY['C-P6-4'], () => void confirmLeave(this.ctx, group.session), { danger: true, action: 'leave' })
    this.#bar.replaceChildren(back, identity, more, menu)
    wireMenu(more, menu)
  }

  #banners(group: GroupSummary): Banner | undefined {
    const { device, home } = this.ctx.store.snapshot
    const homeName = this.ctx.driver.homeName(group.session)
    const previous = this.#previousLink
    this.#previousLink = home
    if (device.state === 'expired') return { text: COPY['C-P5-29'], tone: 'warn', action: { label: COPY['C-P1-7'], run: () => void this.ctx.driver.renewNow() } }
    // The engine pauses quiet rooms and Tor-only contexts as `tor-only`, and app lock, account change and sign-out as `signed-out`.
    if (home.state === 'paused' && home.reason === 'tor-only') return { text: COPY['C-P5-10'], tone: 'warn' }
    if (home.state === 'paused' && home.reason === 'signed-out') return { text: COPY['C-P1-19'], tone: 'warn', action: { label: COPY['C-P1-20'], run: () => this.ctx.deps.openSignIn() } }
    if (home.state === 'refused') return { text: copy('C-P5-8', { home: homeName }), tone: 'danger', action: { label: COPY['C-P5-8a'], run: () => this.ctx.go.openSettings() } }
    if (home.state === 'unreachable') return { text: copy('C-P5-7', { home: homeName }), tone: 'warn', action: { label: COPY['C-P5-7a'], run: () => this.ctx.driver.tryNow() } }
    if (home.state === 'limited') return { text: COPY['C-P5-9'], tone: 'warn' }
    if (previous?.state === 'unreachable' && home.state === 'connected') { this.#okUntil = Date.now() + 4000; setTimeout(() => this.render(), 4100) }
    if (Date.now() < this.#okUntil) return { text: COPY['C-P5-7b'], tone: 'ok' }
    if (group.sync === 'partial') return { text: COPY['C-P5-5'], tone: 'warn', action: { label: COPY['C-P5-5a'], run: () => this.ctx.driver.retryHistory(group.session) } }
    if (group.sync === 'catching-up' && group.phase === 'active') return { text: COPY['C-P5-4'], tone: 'info' }
    return undefined
  }
  #okUntil = 0
  #lastBanner = ''

  #renderBanner(group: GroupSummary): void {
    const banner = this.#banners(group)
    const key = banner ? `${banner.tone}|${banner.text}` : ''
    if (key === this.#lastBanner) return
    this.#lastBanner = key
    this.#banner.className = `pgBanner${banner ? ` pgBanner-${banner.tone}` : ''}`
    if (!banner) { this.#banner.replaceChildren(); return }
    const text = h('span', { class: 'pgBannerText' }, banner.text)
    this.#banner.replaceChildren(h('span', { class: 'pgBannerIcon', 'aria-hidden': 'true' }, svg(banner.tone === 'ok' ? 'check' : 'warn')), text,
      banner.action ? button(banner.action.label, banner.action.run, 'pgBannerAction', { 'data-pg-banner-action': '' }) : '')
  }

  #renderBody(group: GroupSummary): void {
    const session = group.session
    const { home, device } = this.ctx.store.snapshot
    const messages = this.ctx.store.list(session)
    this.#notes.replaceChildren()
    const pending = this.#submissions.get(session)
    if (typeof pending === 'string') {
      if (messages.some(m => m.mine && m.id === pending)) {
        this.#submissions.delete(session)
        this.#drafts.delete(session)
        this.#field.value = ''
        this.#field.style.height = 'auto'
      } else {
        this.#notes.append(h('p', { class: 'note pgNote', role: 'status', 'data-pg-check-send': '' },
          'This message may already have been sent. Check the conversation before sending it again. ',
          button('Check again', () => this.ctx.driver.tryNow(), 'quiet'),
          button('Edit draft', () => {
            if (this.#session !== session || this.#submissions.get(session) !== pending) return
            this.#submissions.delete(session)
            this.#signature = ''
            this.render()
            this.#field.focus()
          }, 'quiet')))
      }
    }
    const compromised = messages.some(m => m.state.state === 'held' && m.state.reason === 'compromised-hold')
    const needsConsent = messages.some(m => m.state.state === 'held' && (m.state.reason === 'update-required' || m.state.reason === 'consent-needed'))
    if (group.renewalDue && group.phase === 'active') this.#notes.append(h('p', { class: 'note pgNote', 'data-pg-renewal': '' }, copy('C-P5-21', { date: new Date(group.bindingExpiresAt * 1000).toLocaleDateString([], { day: 'numeric', month: 'long' }) })))
    if (needsConsent) this.#notes.append(h('p', { class: 'note pgNote' }, COPY['C-P5-20'], ' ', button(COPY['C-P5-20a'], () => this.ctx.go.reviewConsent(), 'quiet')))

    // P11: this device must rejoin.
    if (group.phase === 'fenced' || device.state === 'fenced') { this.#renderRejoin(group); return }
    if (group.phase === 'joining') {
      const inviter = this.ctx.driver.people(session).find(p => p.role === 'admin' && !p.isYou)?.name ?? COPY['C-P5-32']
      this.#log.replaceChildren(h('div', { class: 'pgCentre', 'data-pg-joining': '' }, h('p', {}, copy('C-P5-17', { inviter }))))
      this.#foot.replaceChildren()
      return
    }
    if (this.#loading && this.#showSkeleton) { this.#log.replaceChildren(h('div', { class: 'pgSkeleton', 'aria-hidden': 'true' }, h('span'), h('span'), h('span'))); this.#foot.replaceChildren(); return }
    if (this.#loading) return

    const wasStuck = this.#stuck
    const nodes: Node[] = [h('p', { class: 'pgIntro note' }, svg('group-lock'), ' ', copy('C-P5-2', { home: this.ctx.driver.homeName(session) }))]
    if (this.ctx.store.snapshot.historyLimited.includes(session)) nodes.push(h('p', { class: 'pgHistoryLimit note', 'data-pg-history-limit': '' }, COPY['C-P5-6']))
    if (!messages.length) {
      const checking = group.sync !== 'up-to-date'
      const empty = h('div', { class: 'pgCentre', 'data-pg-empty-log': '' }, h('p', {}, checking ? COPY['C-P5-3'] : COPY['C-P5-2a']))
      if (!checking && group.isAdmin && (group.isKeeperDevice || this.ctx.driver.paired) && group.memberCount === 1) empty.append(button(COPY['C-P5-2b'], () => this.ctx.go.openInvite(session), 'primary', { 'data-pg-invite': '' }))
      nodes.push(empty)
    } else nodes.push(...this.#bubbles(messages))
    this.#log.replaceChildren(...nodes)
    if (wasStuck) this.#scrollEnd()
    else this.#jump.hidden = false

    // The foot: composer, or the sentence that stands in for it.
    this.#foot.replaceChildren()
    if (group.phase === 'removed' || group.phase === 'ended') {
      this.#foot.append(h('div', { class: 'pgStandIn', 'data-pg-removed': '' }, h('p', {}, COPY['C-P5-18']), button(COPY['C-P5-18a'], () => void this.#forget(session), 'primary')))
    } else if (compromised) {
      this.#foot.append(h('p', { class: 'pgStandIn', 'data-pg-compromised': '' }, COPY['C-P5-19']))
    } else {
      const torPaused = home.state === 'paused' && home.reason === 'tor-only'
      const refused = home.state === 'refused'
      this.#field.disabled = torPaused || refused
      this.#field.readOnly = this.#submissions.has(session)
      this.#send.disabled = torPaused || refused || this.#field.readOnly
      this.#field.setAttribute('aria-label', torPaused ? COPY['C-P5-10'] : COPY['C-P5-11'])
      this.#field.placeholder = torPaused ? COPY['C-P5-10'] : COPY['C-P5-11']
      this.#foot.append(this.#composer)
    }
  }

  #renderRejoin(group: GroupSummary): void {
    this.#log.replaceChildren(h('div', { class: 'pgCentre pgRejoin', 'data-pg-rejoin': '' },
      h('h3', {}, copy('C-P11-1', { group: group.name })), h('p', {}, COPY['C-P11-2']),
      h('div', { class: 'pgRow' }, button(COPY['C-P11-3'], () => this.ctx.go.openJoin(), 'primary', { 'data-pg-join': '' }), !this.ctx.driver.paired && button(COPY['C-P11-4'], () => void this.#forget(group.session), 'quiet danger'))))
    this.#foot.replaceChildren()
  }

  async #forget(session: string): Promise<void> {
    if (this.ctx.driver.paired) return
    await this.ctx.driver.forget(session)
    this.ctx.go.closeGroup()
  }

  #bubbles(messages: MessageView[]): Node[] {
    const out: Node[] = []
    const lastOwn = [...messages].reverse().find(m => m.mine)
    let previous: MessageView | undefined
    for (const message of messages) {
      const continuation = !!previous && previous.person === message.person && message.at - previous.at < RUN_SECONDS
      const mine = message.mine
      const state = message.state
      const words = mine ? stateWords(state) : ''
      const meta = h('span', { class: 'messageMeta' }, h('time', { class: 'when' }, formatClock(message.at)))
      if (mine) {
        const tick = h('button', { type: 'button', class: `deliveryTick pgTick ${state.state}`, 'data-state': state.state, 'aria-label': words, title: words },
          svg(state.state === 'sending' ? 'clock' : state.state === 'deposited' ? 'check' : 'warn'))
        tick.addEventListener('click', event => { event.stopPropagation(); this.ctx.deps.announce(words) })
        meta.append(tick)
      }
      const text = h('div', { class: 'text' })
      text.textContent = message.text
      const bubble = h('div', { class: 'bubble' }, text, meta)
      const header = h('div', { class: 'messageHeader' }, h('span', { class: 'sender' }, mine ? 'You' : message.senderName))
      const wrap = h('div', { class: `msg ${mine ? 'mine' : 'theirs'}${continuation ? ' continuation' : ''}`, 'data-message-id': message.id, 'data-state': state.state, tabindex: '-1' }, header, bubble)
      if (mine && (state.state === 'held' || state.state === 'failed')) {
        const line = h('p', { class: 'deliveryLine pgDeliveryLine', 'data-pg-delivery': state.state }, words, ' ',
          state.state === 'held' ? button(COPY['C-P5-15a'], () => this.#details(message), 'quiet linkish', { 'data-pg-details': '' })
            : button(COPY['C-P5-16a'], () => void navigator.clipboard?.writeText(message.text), 'quiet linkish', { 'data-pg-copy-text': '' }))
        wrap.append(line)
      } else if (mine && message === lastOwn) wrap.append(h('p', { class: 'deliveryLine pgDeliveryLine', 'data-pg-delivery': state.state }, words))
      out.push(wrap)
      previous = message
    }
    return out
  }

  #details(message: MessageView): void {
    const state = message.state
    const ui = openDialog({ title: COPY['C-P5-22'], className: 'pgDetails' })
    const reason = state.state === 'held' ? holdReason(state.reason) : state.state === 'failed' ? failureReason(state.reason) : ''
    ui.body.append(
      h('p', {}, state.state === 'held' ? copy('C-P5-22a', { reason }) : copy('C-P5-22b', { reason })),
      h('div', { class: 'pgRow' }, button(COPY['C-P5-16a'], () => void navigator.clipboard?.writeText(message.text), 'primary'), button(COPY['C-P5-22c'], () => ui.close(), 'quiet')))
  }

  async #submit(): Promise<void> {
    const session = this.#session
    const text = this.#field.value.trim()
    if (!session || !text || this.#field.disabled || this.#submissions.has(session)) return
    const warning = composerRefusal(text)
    if (warning) { this.ctx.deps.announce(warning); return }
    const ticket = Symbol()
    this.#submissions.set(session, ticket)
    this.#drafts.set(session, this.#field.value)
    this.#field.readOnly = this.#send.disabled = true
    this.#stuck = true
    const answer = await this.ctx.driver.send(session, text)
    if (this.#submissions.get(session) !== ticket) return
    this.#submissions.delete(session)
    if (answer.state === 'checking') this.#submissions.set(session, answer.id)
    if (answer.state === 'queued') this.#drafts.delete(session)
    if (this.#session !== session) return
    if (answer.state === 'queued') {
      this.#field.value = ''
      this.#field.style.height = 'auto'
    } else if (answer.state === 'refused') {
      this.ctx.deps.announce('Message not sent. Your draft is still here.')
    }
    this.#signature = ''
    this.render()
    this.#field.focus({ preventScroll: true })
  }

  #scrollEnd(): void { requestAnimationFrame(() => { this.#log.scrollTop = this.#log.scrollHeight; this.#stuck = true; this.#jump.hidden = true }) }

  #logKeys(event: KeyboardEvent): void {
    const items = Array.from(this.#log.querySelectorAll<HTMLElement>('.msg'))
    const at = items.indexOf(document.activeElement as HTMLElement)
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault()
      const next = event.key === 'ArrowUp' ? Math.max(0, at < 0 ? items.length - 1 : at - 1) : Math.min(items.length - 1, at + 1)
      items[next]?.focus()
    } else if (event.key === 'Enter' && at >= 0) {
      items[at].querySelector<HTMLElement>('[data-pg-details], [data-pg-copy-text]')?.click()
    } else if (event.key === 'Escape') this.#field.focus()
  }

  /** The text field, for the keyboard check and for focus on open. */
  get field(): HTMLTextAreaElement { return this.#field }
}
