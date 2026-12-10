import { npubEncode } from 'nostr-tools/nip19'
import type { ParticipantIdentity } from '../../src/identity.js'
import { confirmAction } from './confirm-action.js'
import { loadNodeGroups, saveNodeGroup, removeNodeGroup, NODE_GROUPS_PREFIX } from './node-groups.js'
import type { DeviceStore } from './device-store.js'
import type { BrowserNodeRoom } from './node-rooms.js'
import {
  createNodeIntroduction, importNodeIntroduction, listNodeIntroductions, listNodeSponsors,
  removeNodeIntroduction, saveNodeSponsors, savedRoomSponsorGroup, sponsorGroupScope, previewRoomSponsorGroup, introductionAccountKey,
  NODE_INTRODUCTIONS_PREFIX, type NodeIntroductionKeeper, type RoomSponsorGroup,
} from './node-introductions.js'

const element = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T

export function bindNodeIntroductions(options: {
  store: DeviceStore
  room: () => BrowserNodeRoom | undefined
  identity: () => ParticipantIdentity
  label: (key: string) => string
  now: () => number
  onChange: () => void
}): void {
  const { store, now } = options
  const trigger = element<HTMLButtonElement>('openNodeIntroductions')
  const dialog = element<HTMLDialogElement>('nodeIntroductions')
  const create = element<HTMLFormElement>('nodeIntroductionCreate')
  const guest = element<HTMLInputElement>('nodeIntroductionGuest')
  const make = element<HTMLButtonElement>('nodeIntroductionMake')
  const output = element<HTMLTextAreaElement>('nodeIntroductionEnvelope')
  const status = element('nodeIntroductionStatus')
  const manage = element('nodeIntroductionManage')
  const sponsorsForm = element<HTMLFormElement>('nodeSponsorForm')
  const sponsors = element<HTMLTextAreaElement>('nodeSponsorKeys')
  const importForm = element<HTMLFormElement>('nodeIntroductionImport')
  const incoming = element<HTMLTextAreaElement>('nodeIntroductionIncoming')
  const pending = element('nodeIntroductionPending')
  const bot = element<HTMLInputElement>('nodeIntroductionBot')
  const groupSelect = element<HTMLSelectElement>('nodeSponsorGroup')
  const groupEdit = element<HTMLSelectElement>('nodeSponsorGroupEdit')
  const groupName = element<HTMLInputElement>('nodeSponsorGroupName')
  const groupKeys = element<HTMLTextAreaElement>('nodeSponsorGroupKeys')
  const groupChildren = element('nodeSponsorGroupChildren')
  let preview: RoomSponsorGroup | undefined
  let opened: BrowserNodeRoom | undefined, generation = 0, sponsorSnapshot = ''
  const current = () => !!opened && dialog.open && options.room() === opened
    && opened.phase === 'active' && (opened.node.endsAt ?? Infinity) > now()
  function keeper(): NodeIntroductionKeeper {
    if (!current() || !opened?.authoritySk) throw Error('Open the room you manage to change its introductions.')
    return { node: opened.node, authoritySk: opened.authoritySk, participant: opened.participant }
  }
  const fail = (error: unknown) => {
    status.textContent = error instanceof Error ? error.message : 'Could not update room introductions.'
  }
  function showGroupPreview(owner: NodeIntroductionKeeper): void {
    const list = element('nodeSponsorGroupPreview')
    const count = element('nodeSponsorGroupCount')
    preview = undefined
    list.replaceChildren()
    count.textContent = ''
    if (!groupSelect.value) return
    preview = previewRoomSponsorGroup(store, owner, groupSelect.value)
    count.textContent = preview.members.length + ' distinct accounts in this group, including its subgroups.'
    for (const key of preview.members) {
      const row = document.createElement('li')
      row.textContent = npubEncode(key)
      list.append(row)
    }
  }
  function groups(owner: NodeIntroductionKeeper, selected = groupSelect.value, editing = groupEdit.value): void {
    const all = loadNodeGroups(store, sponsorGroupScope(owner))
    groupSelect.replaceChildren(new Option('No group', ''), ...all.map(group => new Option(group.name, group.id)))
    groupEdit.replaceChildren(new Option('New group', ''), ...all.map(group => new Option(group.name, group.id)))
    groupSelect.value = all.some(group => group.id === selected) ? selected : ''
    const group = all.find(group => group.id === editing)
    groupEdit.value = group?.id ?? ''
    groupName.value = group?.name ?? ''
    groupKeys.value = group?.members.map(npubEncode).join('\n') ?? ''
    element('nodeSponsorGroupDelete').hidden = !group
    groupChildren.replaceChildren(...all.filter(item => item.id !== group?.id).map(item => {
      const label = document.createElement('label')
      label.className = 'checkboxRow'
      const input = document.createElement('input')
      input.type = 'checkbox'
      input.value = item.id
      input.checked = group?.groups.includes(item.id) ?? false
      label.append(input, ' ' + item.name)
      return label
    }))
    element('nodeSponsorGroupIncludes').hidden = groupChildren.childElementCount === 0
    showGroupPreview(owner)
  }
  const savedGroup = (owner: NodeIntroductionKeeper) => savedRoomSponsorGroup(store, owner)
  const snapshot = (owner: NodeIntroductionKeeper) => JSON.stringify([listNodeSponsors(store, owner), savedGroup(owner)])
  groupSelect.addEventListener('change', () => {
    try { showGroupPreview(keeper()) } catch (error) { fail(error) }
  })
  groupEdit.addEventListener('change', () => {
    try { groups(keeper()) } catch (error) { fail(error) }
  })
  element<HTMLFormElement>('nodeSponsorGroupForm').addEventListener('submit', event => {
    event.preventDefault()
    try {
      const owner = keeper(), id = groupEdit.value || crypto.randomUUID()
      const members = groupKeys.value.split(/\s+/).filter(Boolean).map(introductionAccountKey)
      if (new Set(members).size > 64) throw Error('Choose up to 64 accounts per sponsor group.')
      saveNodeGroup(store, sponsorGroupScope(owner), { id, name: groupName.value, members,
        groups: Array.from(groupChildren.querySelectorAll<HTMLInputElement>('input:checked'), input => input.value) })
      groups(owner, groupSelect.value, id)
      renderPending(owner)
      status.textContent = 'Group saved. Review the accounts before granting sponsorship in this room.'
      options.onChange()
    } catch (error) { fail(error) }
  })
  element('nodeSponsorGroupDelete').addEventListener('click', async () => {
    const id = groupEdit.value, attempt = generation
    if (!id || !current()) return
    const stillCurrent = () => current() && generation === attempt && groupEdit.value === id
    if (!await confirmAction({ title: 'Delete this sponsor group?', message: 'This also removes the group from other sponsor groups on this device.',
      confirmLabel: 'Delete group', danger: true, isCurrent: stillCurrent }) || !stillCurrent()) return
    try {
      const owner = keeper()
      removeNodeGroup(store, sponsorGroupScope(owner), id)
      groups(owner, groupSelect.value, '')
      renderPending(owner)
      status.textContent = 'Sponsor group deleted.'
      options.onChange()
    } catch (error) { fail(error) }
  })
  function renderPending(owner: NodeIntroductionKeeper): void {
    pending.replaceChildren()
    for (const entry of listNodeIntroductions(store, owner, now())) {
      const row = document.createElement('li')
      const summary = document.createElement('p')
      const sponsor = npubEncode(entry.sponsor), applicant = npubEncode(entry.applicant)
      summary.textContent = options.label(entry.sponsor) + ' introduced ' + options.label(entry.applicant)
        + (entry.bot ? ' as a bot' : '') + '. Expires ' + new Date(entry.expiresAt * 1000).toLocaleString() + '.'
      summary.title = sponsor + ' → ' + applicant
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.textContent = 'Discard'
      remove.setAttribute('aria-label', 'Discard introduction for ' + options.label(entry.applicant))
      remove.addEventListener('click', () => {
        try {
          const latest = keeper()
          removeNodeIntroduction(store, latest, entry.id, now())
          renderPending(latest)
          incoming.focus()
          status.textContent = 'Introduction discarded.'
          options.onChange()
        } catch (error) { fail(error) }
      })
      row.append(summary, remove)
      pending.append(row)
    }
  }
  trigger.addEventListener('click', () => {
    if (dialog.open) return
    opened = options.room()
    if (!opened || opened.phase !== 'active' || (opened.node.endsAt ?? Infinity) <= now()) return
    generation++
    create.reset()
    sponsorsForm.reset()
    element<HTMLDetailsElement>('nodeSponsorEditor').open = false
    importForm.reset()
    element('nodeIntroductionOutput').hidden = true
    manage.hidden = !opened.authoritySk
    element('nodeIntroductionBotRow').hidden = (opened.node.endsAt ?? Infinity) > now() + 86400
    make.disabled = false
    status.textContent = ''
    dialog.showModal()
    guest.focus()
    if (!manage.hidden) {
      try {
        const owner = keeper()
        sponsorSnapshot = snapshot(owner)
        sponsors.value = listNodeSponsors(store, owner).map(npubEncode).join('\n')
        groups(owner, savedGroup(owner)?.id ?? '', '')
        renderPending(owner)
      } catch (error) { fail(error) }
    }
  })
  dialog.addEventListener('close', () => {
    if (dialog.open) return
    generation++
    opened = undefined
    sponsorSnapshot = ''
    preview = undefined
    groupChildren.replaceChildren()
    groupEdit.replaceChildren()
    groupSelect.replaceChildren()
    groupName.value = groupKeys.value = ''
    element('nodeSponsorGroupPreview').replaceChildren()
    create.reset()
    sponsorsForm.reset()
    importForm.reset()
    pending.replaceChildren()
    status.textContent = ''
    if (trigger.isConnected && !trigger.hidden) trigger.focus()
  })
  create.addEventListener('submit', async event => {
    event.preventDefault()
    if (!current() || !opened || make.disabled) return
    const attempt = generation, room = opened
    make.disabled = true
    element('nodeIntroductionOutput').hidden = true
    output.value = ''
    status.textContent = 'Waiting for your signature…'
    try {
      const identity = options.identity()
      if (identity.pubkey !== room.participant) throw Error('Switch to the account you joined this room with.')
      const envelope = await createNodeIntroduction(room.node, identity, guest.value, now(), bot.checked)
      if (attempt !== generation || !current()) return
      output.value = envelope
      element('nodeIntroductionOutput').hidden = false
      status.textContent = bot.checked ? 'Bot sponsorship sealed for the keeper. They still decide whether to let the bot join.'
        : 'Introduction sealed for the room keeper. Send it to them privately.'
      output.focus()
      output.select()
    } catch (error) {
      if (attempt === generation && current()) fail(error)
    } finally { if (attempt === generation) make.disabled = false }
  })
  element('nodeIntroductionCopy').addEventListener('click', async () => {
    if (!current() || !output.value) return
    const envelope = output.value, attempt = generation
    try {
      await navigator.clipboard.writeText(envelope)
      if (current() && generation === attempt && output.value === envelope) status.textContent = 'Sealed introduction copied.'
    } catch {
      if (current() && generation === attempt && output.value === envelope) {
        output.focus()
        output.select()
        status.textContent = 'Introduction selected. Copy it manually to share privately.'
      }
    }
  })
  sponsorsForm.addEventListener('submit', event => {
    event.preventDefault()
    try {
      const owner = keeper()
      const latest = snapshot(owner)
      if (latest !== sponsorSnapshot) {
        sponsorSnapshot = latest
        sponsors.value = listNodeSponsors(store, owner).map(npubEncode).join('\n')
        groups(owner, savedGroup(owner)?.id ?? '')
        renderPending(owner)
        throw Error('The sponsor list changed in another tab. Review the current list before saving.')
      }
      if (groupSelect.value && !preview) throw Error('Review the sponsor group before saving.')
      try { saveNodeSponsors(store, owner, sponsors.value, now(), preview) }
      catch (error) { showGroupPreview(owner); throw error }
      sponsorSnapshot = snapshot(owner)
      sponsors.value = listNodeSponsors(store, owner).map(npubEncode).join('\n')
      renderPending(owner)
      status.textContent = 'Sponsors saved for this room on this device.'
      options.onChange()
    } catch (error) { fail(error) }
  })
  importForm.addEventListener('submit', event => {
    event.preventDefault()
    try {
      const owner = keeper()
      const added = importNodeIntroduction(store, owner, incoming.value, now())
      importForm.reset()
      renderPending(owner)
      status.textContent = added ? 'Introduction ready to match a verified join request.' : 'This introduction is already saved.'
      options.onChange()
    } catch (error) { fail(error) }
  })
  window.addEventListener('storage', event => {
    if (event.key?.startsWith(NODE_INTRODUCTIONS_PREFIX) || event.key?.startsWith(NODE_GROUPS_PREFIX + 'sponsors.')) options.onChange()
  })
}
