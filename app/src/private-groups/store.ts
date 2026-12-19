import type { DriverEvent, DriverSnapshot, GroupSummary, InvitationState, MemberState, Message, MessageState, MessageView, ScreenDriver } from './contract.js'

/**
 * What the screens read. It follows the driver's events and nothing else:
 * no screen asks the engine for a round, and none keeps its own copy of what
 * the driver already knows. Message lists are kept per group because the
 * conversation needs them in order.
 */
export class PrivateGroupsStore {
  snapshot: DriverSnapshot
  readonly messages = new Map<string, MessageView[]>()
  readonly #listeners = new Set<(event?: DriverEvent) => void>()
  #disposed = false
  readonly #stop: () => void

  constructor(readonly driver: ScreenDriver) {
    this.snapshot = driver.snapshot()
    this.#stop = driver.subscribe(event => this.#apply(event))
  }

  subscribe(listener: (event?: DriverEvent) => void): () => void {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }

  dispose(): void { this.#disposed = true; this.#stop(); this.#listeners.clear(); this.messages.clear() }

  group(session: string | undefined): GroupSummary | undefined {
    return session ? this.snapshot.groups.find(g => g.session === session) : undefined
  }
  members(session: string): MemberState[] { return this.snapshot.members[session] ?? [] }
  invitations(session: string): InvitationState[] { return this.snapshot.invitations[session] ?? [] }
  list(session: string): MessageView[] { return this.messages.get(session) ?? [] }

  async load(session: string): Promise<void> {
    if (this.driver.paired) this.#retained(session)
    else {
      const messages = await this.driver.messages(session)
      if (this.#disposed) return
      this.messages.set(session, messages)
    }
    this.#emit()
  }

  #retained(session: string) {
    if (!this.driver.paired || this.#disposed) return
    const members = this.driver.snapshot().members[session] ?? []
    const byLeaf = new Map(members.flatMap(m => m.devices.map(d => [d.leaf, m.person] as const)))
    const names = new Map(this.driver.people(session).map(p => [p.person, p.name]))
    this.messages.set(session, this.driver.retained(session).map(m => {
      const person = byLeaf.get(m.sender) ?? m.sender
      return { ...m, person, senderName: names.get(person) ?? 'Former member', state: m.state ?? { state: 'deposited' } }
    }))
  }

  #apply(event: DriverEvent): void {
    const s = this.snapshot
    switch (event.type) {
      case 'home': s.home = event.link; break
      case 'device': s.device = event.device; break
      case 'groups': {
        if (this.driver.paired) {
          const snapshot = this.driver.snapshot()
          s.groups = snapshot.groups
          s.members = snapshot.members
          s.historyLimited = snapshot.historyLimited
          const kept = new Set(s.groups.map(group => group.session))
          for (const id of this.messages.keys()) if (!kept.has(id)) this.messages.delete(id)
          for (const id of Object.keys(s.invitations)) if (!kept.has(id)) delete s.invitations[id]
        } else { s.groups = event.groups; s.keeperHere = this.driver.snapshot().keeperHere }
        break
      }
      case 'members': s.members = { ...s.members, [event.session]: event.members }; break
      case 'invitations': s.invitations = { ...s.invitations, [event.session]: event.invitations }; break
      case 'history-limit': s.historyLimited = [...new Set([...s.historyLimited, event.session])]; break
      case 'messages': {
        if (this.driver.paired) { this.#retained(event.session); break }
        const list = [...(this.messages.get(event.session) ?? [])]
        for (const added of event.added) if (!list.some(m => m.id === added.id)) list.push(this.#view(event.session, added))
        for (const change of event.changed) {
          const at = list.findIndex(m => m.id === change.id)
          if (at >= 0) list[at] = { ...list[at], state: change.state as MessageState }
        }
        this.messages.set(event.session, list)
        break
      }
      case 'consent-needed': break
    }
    this.#emit(event)
  }

  /** Resolve the sender leaf to a person and a name. A driver that already did so is left alone. */
  #view(session: string, m: Message | MessageView): MessageView {
    const done = m as Partial<MessageView>
    if (done.person !== undefined && done.senderName !== undefined && done.state) return done as MessageView
    const member = this.members(session).find(x => x.devices.some(d => d.leaf === m.sender))
    const person = member?.person ?? m.sender
    const name = this.driver.people(session).find(x => x.person === person)?.name ?? ''
    return { ...m, person, senderName: done.senderName ?? name, state: m.state ?? { state: 'deposited' } }
  }

  #emit(event?: DriverEvent): void { for (const listener of [...this.#listeners]) listener(event) }
}
