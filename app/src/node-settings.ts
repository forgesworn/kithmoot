import { claimKithmootNode, parseKithmootNodePairingLink, queryKithmootNodeStatus, queryNodeCloseOperation, type PairedKithmootNode } from '../../src/kithmoot-node.js'
import type { ParticipantIdentity } from '../../src/identity.js'
import type { DeviceStore } from './device-store.js'
import { confirmAction } from './confirm-action.js'
import { loadNodePairings, storePairedNode, setDefaultPairedNode, unpairNode, nodeCloseReferences, forgetNodeCloseReference } from './node-rooms.js'

/** Owner actions are always explicit. Opening a pairing link only fills the
 * private form; no request is made until Pair and the target confirmation. */
export class NodeSettings {
  private revision = 0
  private controller?: AbortController
  private readonly checks = new Set<AbortController>()
  private busy = false
  constructor(private readonly options: {
    store: DeviceStore
    owner: () => ParticipantIdentity | undefined
    changed: () => void
  }) {
    this.element<HTMLButtonElement>('nodePair').addEventListener('click', () => void this.pair())
  }
  private element<T extends HTMLElement = HTMLElement>(id: string): T { return document.getElementById(id) as T }
  cancel(): void {
    this.revision++
    this.controller?.abort()
    this.controller = undefined
    for (const controller of this.checks) controller.abort()
    this.checks.clear()
    this.busy = false
  }
  private current(owner: ParticipantIdentity): () => boolean {
    const revision = this.revision
    return () => this.revision === revision && this.options.owner()?.pubkey === owner.pubkey
  }
  private async save(owner: ParticipantIdentity, current: () => boolean, update: () => void): Promise<boolean> {
    const write = () => {
      if (!current()) return false
      update()
      return true
    }
    // Serialise the account's list updates across tabs that share its store.
    return navigator.locks ? navigator.locks.request('kithmoot.node-pairing.' + owner.pubkey, write) : write()
  }
  arrival(fragment: string): void {
    this.element<HTMLInputElement>('nodePairingInput').value = fragment
    this.render()
    this.message('Check the node address before pairing. A pairing link lasts six minutes.')
  }
  summary(): string {
    const { nodes, defaultOrigin } = loadNodePairings(this.options.store, this.options.owner()?.pubkey ?? '')
    if (!defaultOrigin) return 'Host rooms and calls on your node'
    const host = new URL(defaultOrigin).hostname
    return nodes.length > 1 ? `${nodes.length} paired nodes · Default ${host}` : host
  }
  render(): void {
    this.cancel()
    const owner = this.options.owner()
    const { nodes, defaultOrigin } = loadNodePairings(this.options.store, owner?.pubkey ?? '')
    const list = this.element('nodePaired')
    list.replaceChildren(...nodes.map(pair => this.nodeRow(pair, pair.origin === defaultOrigin)))
    list.hidden = nodes.length === 0
    this.element<HTMLButtonElement>('nodePair').disabled = !owner
    this.element<HTMLInputElement>('nodePairingInput').disabled = !owner
    this.element('nodeAccountNote').textContent = owner ? 'Paired nodes are saved for this account on this device.' : 'Sign in to your account to pair a node. Guests can ask to join its rooms without an account.'
    this.message('')
    this.renderOperations()
  }
  private nodeRow(pair: PairedKithmootNode, isDefault: boolean): HTMLLIElement {
    const host = new URL(pair.origin).hostname
    const row = document.createElement('li')
    row.className = 'relayFacts'
    const label = document.createElement('p')
    label.id = 'node-host-' + host
    label.className = 'relayHead'
    label.textContent = host
    row.append(label)
    if (isDefault) {
      const note = document.createElement('p')
      note.className = 'relayFact'
      note.textContent = 'Default host'
      row.append(note)
    }
    const status = document.createElement('p')
    status.className = 'relayFact'
    status.setAttribute('role', 'status')
    const actions = document.createElement('div')
    actions.className = 'relayActions'
    const action = (text: string, run: (button: HTMLButtonElement) => void) => {
      const button = document.createElement('button')
      button.type = 'button'
      button.textContent = text
      button.setAttribute('aria-describedby', label.id)
      button.addEventListener('click', () => run(button))
      actions.append(button)
      return button
    }
    action('Check status', button => void this.check(pair, status, button)).id = 'node-check-' + host
    if (!isDefault) action('Make default', () => void this.change(pair, 'default'))
    action('Unpair…', () => void this.change(pair, 'remove'))
    row.append(status, actions)
    return row
  }
  private message(text: string): void { this.element('nodePairingStatus').textContent = text }
  private async pair(): Promise<void> {
    if (this.busy) return
    const owner = this.options.owner(); if (!owner) { this.render(); return }
    const current = this.current(owner)
    const input = this.element<HTMLInputElement>('nodePairingInput')
    this.busy = true; this.element<HTMLButtonElement>('nodePair').disabled = true
    try {
      const value = input.value.trim(), fragment = value.startsWith('#') ? value : new URL(value).hash
      const link = parseKithmootNodePairingLink(fragment)
      if (!await confirmAction({ title: 'Pair your KithMoot node?', message: `Pair this account with ${new URL(link.origin).hostname}? It will host rooms you choose to create there and see connecting devices’ IP addresses.`, confirmLabel: 'Pair node', isCurrent: current })) return
      if (!current()) return
      this.controller = new AbortController(); this.message('Pairing…')
      const pair = await claimKithmootNode(link, owner, { allowed: current, signal: this.controller.signal })
      if (!await this.save(owner, current, () => storePairedNode(this.options.store, owner.pubkey, pair)) || !current()) return
      input.value = ''
      this.render(); this.options.changed(); this.message('Node paired. Existing rooms keep their current host.')
    } catch { if (current()) this.message('Pairing failed. Check your connection and copy a fresh pairing link from your node.') }
    finally { if (current()) { this.busy = false; this.element<HTMLButtonElement>('nodePair').disabled = false } }
  }
  private async check(pair: PairedKithmootNode, facts: HTMLElement, button: HTMLButtonElement): Promise<void> {
    if (button.hasAttribute('aria-disabled')) return
    const owner = this.options.owner()
    if (owner?.pubkey !== pair.owner) return
    const current = this.current(owner)
    const controller = new AbortController()
    this.checks.add(controller)
    button.setAttribute('aria-disabled', 'true')
    facts.textContent = 'Checking status…'
    try {
      const status = await queryKithmootNodeStatus(pair, owner, { signal: controller.signal, allowed: current })
      if (!current()) return
      const usage = status.storeBytes === undefined ? 'Storage usage unknown' : `${(status.storeBytes / 1048576).toFixed(1)} MB stored`
      facts.textContent = `${status.ready ? 'Ready' : 'Needs attention'} · Version ${status.version} · ${status.rooms} rooms · ${status.devices} devices · ${usage}. Calls ${status.turnReady ? 'ready' : 'unavailable'}. Messages ${status.relayReady ? 'ready' : 'unavailable'}.`
    } catch { if (current()) facts.textContent = 'Couldn’t check this node. Check that it’s online and still paired to this account.' }
    finally {
      this.checks.delete(controller)
      if (current()) button.removeAttribute('aria-disabled')
    }
  }
  private async change(pair: PairedKithmootNode, action: 'default' | 'remove'): Promise<void> {
    if (this.busy) return
    const owner = this.options.owner()
    if (owner?.pubkey !== pair.owner) return
    const host = new URL(pair.origin).hostname, current = this.current(owner)
    const removing = action === 'remove'
    this.busy = true
    try {
      if (removing && !await confirmAction({ title: `Unpair ${host}?`, message: 'Rooms already hosted there keep running. Use a fresh pairing link to add the node to this device again.', confirmLabel: 'Unpair', danger: true, isCurrent: current })) return
      let changed = false
      if (!await this.save(owner, current, () => {
        const update = removing ? unpairNode : setDefaultPairedNode
        changed = update(this.options.store, owner.pubkey, pair)
      }) || !current()) return
      this.render()
      this.options.changed()
      if (changed) this.message(removing ? `${host} unpaired on this device.` : `${host} is the default for new hosted rooms and chats.`)
      else this.message('The saved pairing changed. Check the paired nodes and try again.')
      const focus = document.getElementById('node-check-' + host) ?? this.element('nodePaired').querySelector('button') ?? this.element('nodePairingInput')
      focus.focus()
    } catch { if (current()) this.message('Couldn’t save the change. Try again.') }
    finally { if (current()) this.busy = false }
  }
  private renderOperations(): void {
    const list = this.element('nodeOperations'); list.replaceChildren()
    const owner = this.options.owner(); if (!owner) return
    for (const reference of nodeCloseReferences(this.options.store, owner.pubkey)) {
      const row = document.createElement('div'); row.className = 'relayFacts'
      const text = document.createElement('p'); text.className = 'relayFact'; text.textContent = `Room closure on ${new URL(reference.node.origin).hostname}: completion not yet checked.`
      const check = document.createElement('button'); check.type = 'button'; check.textContent = 'Check closure'
      check.addEventListener('click', async () => {
        check.disabled = true
        const revision = this.revision, current = () => revision === this.revision && this.options.owner()?.pubkey === owner.pubkey
        try {
          const result = await queryNodeCloseOperation(reference.node, reference.operation, owner, { allowed: current })
          if (!current()) return
          text.textContent = result.phase === 'done' ? 'Node confirmed: room access revoked and stored messages purged.' : 'Closure is still in progress. Check again shortly.'
          if (result.phase === 'done') { forgetNodeCloseReference(this.options.store, owner.pubkey, reference.operation); check.remove() }
        } catch { if (current()) text.textContent = 'Completion unknown. The node could not be reached or no longer holds a completion receipt.' }
        finally { if (current()) check.disabled = false }
      })
      row.append(text, check); list.append(row)
    }
  }
}
