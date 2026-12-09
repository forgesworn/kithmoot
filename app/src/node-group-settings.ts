import type { PairedKithmootNode } from '../../src/kithmoot-node.js'
import { confirmAction } from './confirm-action.js'
import type { DeviceStore } from './device-store.js'
import { openNodeGroupBackup } from './node-group-backup-ui.js'
import { loadNodeGroups, removeNodeGroup, resolveNodeGroup, saveNodeGroup, type NodeGroup } from './node-groups.js'
import { MAX_VEIL_MEMBERS, MIN_VEIL_MEMBERS } from './node-veil-admission.js'

const element = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T
const scope = (pair: PairedKithmootNode | undefined): string | undefined =>
  pair && pair.owner + ':' + pair.serviceKey

export class NodeGroupSettings {
  private currentScope?: string

  constructor(private readonly store: DeviceStore, private readonly paired: () => PairedKithmootNode | undefined) {
    element<HTMLSelectElement>('nodeGroupSelect').addEventListener('change', () => this.render())
    element<HTMLFormElement>('nodeGroupForm').addEventListener('submit', event => {
      event.preventDefault()
      this.save()
    })
    element<HTMLButtonElement>('nodeGroupDelete').addEventListener('click', () => void this.remove())
    element('nodeGroupBackup').addEventListener('click', () => this.backup('backup'))
    element('nodeGroupRestore').addEventListener('click', () => this.backup('restore'))
  }

  render(selected?: string): void {
    const pair = this.paired()
    if (this.currentScope !== scope(pair)) element<HTMLDialogElement>('nodeGroupBackupDialog').close()
    element('nodeGroups').hidden = !pair
    if (!pair) {
      this.currentScope = undefined
      this.clear()
      this.message('')
      return
    }
    const select = element<HTMLSelectElement>('nodeGroupSelect'), previousScope = this.currentScope
    this.currentScope = scope(pair)
    const id = selected ?? (previousScope === this.currentScope ? select.value : '')
    try {
      const groups = loadNodeGroups(this.store, pair), group = groups.find(item => item.id === id)
      select.replaceChildren(new Option('New group', ''), ...groups.map(item => new Option(item.name, item.id)))
      select.value = group?.id ?? ''
      element<HTMLInputElement>('nodeGroupName').value = group?.name ?? ''
      element<HTMLTextAreaElement>('nodeGroupMembers').value = group?.members.join('\n') ?? ''
      element<HTMLButtonElement>('nodeGroupSave').disabled = false
      element<HTMLButtonElement>('nodeGroupDelete').hidden = !group
      element<HTMLButtonElement>('nodeGroupBackup').disabled = groups.length === 0
      const children = element('nodeGroupChildren')
      children.replaceChildren(...groups.filter(item => item.id !== group?.id).map(item => {
        const label = document.createElement('label')
        label.className = 'checkboxRow'
        const box = document.createElement('input')
        box.type = 'checkbox'
        box.value = item.id
        box.checked = !!group?.groups.includes(item.id)
        label.append(box, ' ' + item.name)
        return label
      }))
      element('nodeGroupInclude').hidden = children.childElementCount === 0
      const members = element('nodeGroupPreview')
      const resolved = group ? resolveNodeGroup(groups, group.id) : []
      element('nodeGroupCount').textContent = group ? `${resolved.length} distinct enrolment keys` : ''
      members.replaceChildren(...resolved.map(member => {
        const row = document.createElement('li')
        row.textContent = `${member.key.slice(0, 8)}…${member.key.slice(-6)} · ${member.via.join(', ')}`
        return row
      }))
      this.message('')
    } catch {
      this.clear()
      this.message('KithMoot could not read the groups saved on this device.')
    }
  }

  private clear(): void {
    element<HTMLFormElement>('nodeGroupForm').reset()
    element('nodeGroupSelect').replaceChildren()
    element('nodeGroupChildren').replaceChildren()
    element('nodeGroupInclude').hidden = true
    element('nodeGroupPreview').replaceChildren()
    element('nodeGroupCount').textContent = ''
    element<HTMLButtonElement>('nodeGroupSave').disabled = true
    element('nodeGroupDelete').hidden = true
    element<HTMLButtonElement>('nodeGroupBackup').disabled = true
  }

  private message(text: string): void { element('nodeGroupStatus').textContent = text }

  private backup(mode: 'backup' | 'restore'): void {
    const pair = this.paired()
    if (!pair || scope(pair) !== this.currentScope) return
    openNodeGroupBackup(mode, this.store, pair, () => scope(this.paired()) === scope(pair), message => {
      this.render()
      this.message(message)
      element(mode === 'backup' ? 'nodeGroupBackup' : 'nodeGroupRestore').focus()
    })
  }

  private save(): void {
    const pair = this.paired()
    if (!pair || scope(pair) !== this.currentScope) { this.render(); return }
    const group: NodeGroup = {
      id: element<HTMLSelectElement>('nodeGroupSelect').value || crypto.randomUUID(),
      name: element<HTMLInputElement>('nodeGroupName').value,
      members: element<HTMLTextAreaElement>('nodeGroupMembers').value.split(/\s+/).filter(Boolean),
      groups: Array.from(element('nodeGroupChildren').querySelectorAll<HTMLInputElement>('input:checked'), item => item.value),
    }
    try {
      saveNodeGroup(this.store, pair, group)
      this.render(group.id)
      this.message('Group saved on this device.')
    } catch (error) {
      this.message(error instanceof Error && (error.message.startsWith('Circular membership')
        || error.message.startsWith('Enter a public') || error.message.startsWith('Give this group'))
        ? error.message : 'KithMoot could not save this group.')
    }
  }

  private async remove(): Promise<void> {
    const pair = this.paired(), id = element<HTMLSelectElement>('nodeGroupSelect').value
    if (!pair || !id || scope(pair) !== this.currentScope) return
    const current = () => scope(this.paired()) === scope(pair) && this.currentScope === scope(pair)
      && element<HTMLSelectElement>('nodeGroupSelect').value === id
    if (!await confirmAction({ title: 'Delete this group?', message: 'This removes it from groups that include it. Existing rooms use the roster issued for that room.',
      confirmLabel: 'Delete group', danger: true, isCurrent: current }) || !current()) return
    try {
      removeNodeGroup(this.store, pair, id)
      this.render('')
      this.message('Group deleted.')
    } catch { this.message('KithMoot could not delete this group.') }
  }
}

export class NodeRoomGroupPicker {
  private preview?: { scope: string | undefined; id: string; members: string[] }

  constructor(private readonly store: DeviceStore, private readonly paired: () => PairedKithmootNode | undefined) {
    element<HTMLSelectElement>('nodeRoomGroup').addEventListener('change', () => {
      this.update()
      const ends = element<HTMLSelectElement>('roomEnds')
      if (this.preview && ends.value === '0') {
        ends.value = '1'
        ends.dispatchEvent(new Event('change'))
      }
    })
  }

  render(hosted: boolean): void {
    const select = element<HTMLSelectElement>('nodeRoomGroup'), pair = hosted && this.paired()
    select.replaceChildren(new Option('Anyone can ask to join', ''))
    let groups: NodeGroup[] = []
    try { if (pair) groups = loadNodeGroups(this.store, pair) } catch { /* Groups are managed in node settings. */ }
    select.append(...groups.map(group => new Option(group.name, group.id)))
    element('nodeRoomGroupRow').hidden = groups.length === 0
    this.update()
  }

  members(pair: PairedKithmootNode): string[] | undefined {
    const id = element<HTMLSelectElement>('nodeRoomGroup').value
    if (!id) return undefined
    const members = this.selectedMembers(pair, id)
    if (members.length < MIN_VEIL_MEMBERS || members.length > MAX_VEIL_MEMBERS) {
      throw Error('Choose a group with 2 to 64 distinct enrolment keys.')
    }
    if (this.preview?.id !== id || this.preview.scope !== scope(pair)
      || this.preview.members.join() !== members.join()) {
      this.update()
      throw Error('This group changed. Check its roster and try again.')
    }
    return members
  }

  private selectedMembers(pair: PairedKithmootNode, id: string): string[] {
    return resolveNodeGroup(loadNodeGroups(this.store, pair), id).map(member => member.key)
  }

  private update(): void {
    const id = element<HTMLSelectElement>('nodeRoomGroup').value, pair = this.paired()
    const hint = element('nodeRoomGroupHint')
    this.preview = undefined
    hint.textContent = ''
    if (!id || !pair) return
    try {
      const members = this.selectedMembers(pair, id)
      this.preview = { scope: scope(pair), id, members }
      hint.textContent = members.length < MIN_VEIL_MEMBERS || members.length > MAX_VEIL_MEMBERS
        ? 'A Veil room needs 2 to 64 distinct enrolment keys.'
        : `This room will use ${members.length} enrolment keys. Share its roster privately with members.`
    } catch { hint.textContent = 'This group could not be read. Check it in your node settings.' }
  }
}
