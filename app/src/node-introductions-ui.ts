import { npubEncode } from 'nostr-tools/nip19'
import type { ParticipantIdentity } from '../../src/identity.js'
import type { DeviceStore } from './device-store.js'
import type { BrowserNodeRoom } from './node-rooms.js'
import {
  createNodeIntroduction, importNodeIntroduction, listNodeIntroductions, listNodeSponsors,
  removeNodeIntroduction, saveNodeSponsors, NODE_INTRODUCTIONS_PREFIX, type NodeIntroductionKeeper,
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
  function renderPending(owner: NodeIntroductionKeeper): void {
    pending.replaceChildren()
    for (const entry of listNodeIntroductions(store, owner, now())) {
      const row = document.createElement('li')
      const summary = document.createElement('p')
      const sponsor = npubEncode(entry.sponsor), applicant = npubEncode(entry.applicant)
      summary.textContent = options.label(entry.sponsor) + ' introduced ' + options.label(entry.applicant)
        + '. Expires ' + new Date(entry.expiresAt * 1000).toLocaleString() + '.'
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
    importForm.reset()
    element('nodeIntroductionOutput').hidden = true
    manage.hidden = !opened.authoritySk
    make.disabled = false
    status.textContent = ''
    dialog.showModal()
    guest.focus()
    if (!manage.hidden) {
      try {
        const owner = keeper()
        sponsors.value = sponsorSnapshot = listNodeSponsors(store, owner).map(npubEncode).join('\n')
        renderPending(owner)
      } catch (error) { fail(error) }
    }
  })
  dialog.addEventListener('close', () => {
    if (dialog.open) return
    generation++
    opened = undefined
    sponsorSnapshot = ''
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
      const envelope = await createNodeIntroduction(room.node, identity, guest.value, now())
      if (attempt !== generation || !current()) return
      output.value = envelope
      element('nodeIntroductionOutput').hidden = false
      status.textContent = 'Introduction sealed for the room keeper. Send it to them privately.'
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
      const latest = listNodeSponsors(store, owner).map(npubEncode).join('\n')
      if (latest !== sponsorSnapshot) {
        sponsors.value = sponsorSnapshot = latest
        renderPending(owner)
        throw Error('The sponsor list changed in another tab. Review the current list before saving.')
      }
      saveNodeSponsors(store, owner, sponsors.value, now())
      sponsors.value = sponsorSnapshot = listNodeSponsors(store, owner).map(npubEncode).join('\n')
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
    if (event.key?.startsWith(NODE_INTRODUCTIONS_PREFIX)) options.onChange()
  })
}
