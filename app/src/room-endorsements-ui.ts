import { bytesToHex } from '@noble/hashes/utils.js'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { npubEncode } from 'nostr-tools/nip19'
import type { DeviceStore } from './device-store.js'
import type { BrowserNodeRoom } from './node-rooms.js'
import { readEnrolmentKey } from './node-veil-admission.js'
import {
  endorseModerator, importModeratorEndorsement, moderatorEndorsers, moderatorProgress, reviewModeratorRequest,
  sealModeratorRequest, setModeratorEndorsers, startModeratorRequest, type RoleCall,
} from './room-endorsements.js'

const element = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T

export function bindRoomEndorsements(options: {
  store: DeviceStore
  room: () => BrowserNodeRoom | undefined
  call: () => RoleCall | undefined
  candidates: () => { key: string; label: string }[]
  assign: (candidate: string) => Promise<void>
  now: () => number
}): void {
  const { store, now } = options
  const trigger = element<HTMLButtonElement>('openRoomEndorsements')
  const dialog = element<HTMLDialogElement>('roomEndorsements')
  const policyForm = element<HTMLFormElement>('moderatorPolicyForm')
  const requestForm = element<HTMLFormElement>('moderatorRequestForm')
  const importForm = element<HTMLFormElement>('moderatorImportForm')
  const endorseForm = element<HTMLFormElement>('moderatorEndorseForm')
  const inputs = element<HTMLTextAreaElement>('moderatorEndorserKeys')
  const members = element<HTMLSelectElement>('moderatorRequestMember')
  const candidate = element<HTMLSelectElement>('moderatorCandidate')
  const request = element<HTMLTextAreaElement>('moderatorPrivateRequest')
  const reply = element<HTMLTextAreaElement>('moderatorPrivateReply')
  const file = element<HTMLInputElement>('moderatorKeyFile')
  const grant = element<HTMLButtonElement>('moderatorAssign')
  const endorse = element<HTMLButtonElement>('moderatorEndorse')
  const review = element<HTMLButtonElement>('moderatorReview')
  const status = element('moderatorEndorsementStatus')
  let opened: BrowserNodeRoom | undefined, generation = 0, snapshot = ''
  let reviewed = '', timer: ReturnType<typeof setTimeout> | undefined
  const current = () => dialog.open && options.room() === opened && opened?.phase === 'active'
    && now() < (opened.node.endsAt ?? Infinity)
  const message = (text: string) => { status.textContent = text }
  const fail = (error: unknown) => message(error instanceof Error ? error.message : 'The endorsement could not be checked.')
  const owner = () => {
    if (!current() || !opened?.authoritySk) throw Error('Open the hosted room you manage.')
    return { node: opened.node, participant: opened.participant, authoritySk: opened.authoritySk }
  }
  const active = () => {
    const call = options.call()
    if (!call) throw Error('Start or return to the moderated call first.')
    return call
  }
  const sync = () => {
    clearTimeout(timer)
    const held = owner(), call = options.call(), people = options.candidates()
    const key = candidate.value
    candidate.replaceChildren(new Option('Choose a member in this call', ''), ...people.map(person => new Option(person.label, person.key)))
    candidate.value = people.some(person => person.key === key) ? key : ''
    const group = moderatorEndorsers(store, held)
    const progress = call && moderatorProgress(store, held, call, now())
    requestForm.hidden = !group.length || !call
    element('moderatorNoCall').hidden = !group.length || !!call
    element('moderatorPending').hidden = !progress
    element('moderatorRequestOutput').hidden = true
    element<HTMLTextAreaElement>('moderatorSealedRequest').value = ''
    grant.disabled = !progress || progress.count < 2 || !people.some(person => person.key === progress.candidate)
    if (!progress) return
    const person = people.find(item => item.key === progress.candidate)
    element('moderatorProgress').textContent = (person?.label ?? npubEncode(progress.candidate)) + ' · '
      + progress.count + ' of 2 endorsements needed. Request expires at ' + new Date(progress.expiry * 1000).toLocaleTimeString() + '.'
    const previous = members.value
    members.replaceChildren(new Option('Choose a recipient key', ''), ...progress.members.map(key => new Option(npubEncode(key), key)))
    members.value = progress.members.includes(previous) ? previous : ''
    timer = setTimeout(() => { if (current()) try { sync() } catch (error) { fail(error) } }, (progress.expiry - now()) * 1000 + 25)
  }
  const resetReview = () => {
    reviewed = ''
    endorse.disabled = true
    reply.value = ''
    element('moderatorReplyOutput').hidden = true
    element('moderatorReviewDetails').textContent = ''
  }
  trigger.addEventListener('click', () => {
    if (dialog.open) return
    opened = options.room()
    if (!opened || opened.phase !== 'active' || now() >= (opened.node.endsAt ?? Infinity)) return
    generation++
    for (const form of [policyForm, requestForm, importForm, endorseForm]) form.reset()
    review.disabled = false
    resetReview()
    element<HTMLTextAreaElement>('moderatorFreshKey').value = ''
    element('moderatorFreshKeyOutput').hidden = true
    element('moderatorKeeper').hidden = !opened.authoritySk
    message('')
    dialog.showModal()
    if (opened.authoritySk) {
      try {
        snapshot = moderatorEndorsers(store, owner()).map(npubEncode).join('\n')
        inputs.value = snapshot
        sync()
      } catch (error) { fail(error) }
      inputs.focus()
    } else request.focus()
  })
  dialog.addEventListener('close', () => {
    if (dialog.open) return
    generation++
    clearTimeout(timer)
    opened = undefined
    snapshot = ''
    for (const form of [policyForm, requestForm, importForm, endorseForm]) form.reset()
    members.replaceChildren()
    candidate.replaceChildren()
    element<HTMLTextAreaElement>('moderatorSealedRequest').value = ''
    element<HTMLTextAreaElement>('moderatorFreshKey').value = ''
    resetReview()
    if (!trigger.hidden) trigger.focus()
  })
  policyForm.addEventListener('submit', event => {
    event.preventDefault()
    try {
      const held = owner(), latest = moderatorEndorsers(store, held).map(npubEncode).join('\n')
      if (latest !== snapshot) {
        inputs.value = snapshot = latest
        sync()
        throw Error('The endorsement keys changed in another tab. Review the current keys before saving.')
      }
      setModeratorEndorsers(store, held, inputs.value)
      inputs.value = snapshot = moderatorEndorsers(store, held).map(npubEncode).join('\n')
      sync()
      message(snapshot ? 'Two endorsements are required for new moderator assignments from this device.' : 'The endorsement requirement is off on this device.')
    } catch (error) { fail(error) }
  })
  requestForm.addEventListener('submit', event => {
    event.preventDefault()
    try {
      if (!options.candidates().some(person => person.key === candidate.value)) throw Error('Choose a current member in the call.')
      startModeratorRequest(store, owner(), active(), candidate.value, now())
      sync()
      members.focus()
      message('Share a sealed request privately with each approver.')
    } catch (error) { fail(error) }
  })
  members.addEventListener('change', () => {
    element('moderatorRequestOutput').hidden = true
    element<HTMLTextAreaElement>('moderatorSealedRequest').value = ''
  })
  element('moderatorSealRequest').addEventListener('click', () => {
    try {
      const output = element<HTMLTextAreaElement>('moderatorSealedRequest')
      output.value = sealModeratorRequest(store, owner(), active(), members.value, now())
      element('moderatorRequestOutput').hidden = false
      output.focus(); output.select()
    } catch (error) { fail(error) }
  })
  importForm.addEventListener('submit', event => {
    event.preventDefault()
    try {
      const added = importModeratorEndorsement(store, owner(), active(), element<HTMLTextAreaElement>('moderatorEndorsementIncoming').value, now())
      importForm.reset()
      sync()
      message(added ? 'Anonymous endorsement checked.' : 'This endorsement was already counted.')
    } catch (error) { fail(error) }
  })
  grant.addEventListener('click', async () => {
    const attempt = generation
    try {
      const progress = moderatorProgress(store, owner(), active(), now())
      if (!progress || progress.count < 2 || grant.disabled) return
      grant.disabled = true
      await options.assign(progress.candidate)
      if (attempt !== generation || !current()) return
      sync()
      message('Moderator role assigned.')
    } catch (error) {
      if (attempt === generation && current()) {
        try { sync() } catch { /* The original grant error explains the failure. */ }
        fail(error)
      }
    }
  })
  element('moderatorNewKey').addEventListener('click', () => {
    if (!current()) return
    const secret = generateSecretKey()
    try {
      const key = getPublicKey(secret)
      const url = URL.createObjectURL(new Blob([bytesToHex(secret) + '\n'], { type: 'text/plain' }))
      const link = document.createElement('a')
      link.href = url
      link.download = 'kithmoot-endorsement-' + key.slice(0, 8) + '.key'
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      const control = element<HTMLTextAreaElement>('moderatorFreshKey')
      control.value = npubEncode(key)
      element('moderatorFreshKeyOutput').hidden = false
      control.focus(); control.select()
      message('Keep the downloaded key file private. Give only the public key to the keeper.')
    } finally { secret.fill(0) }
  })
  request.addEventListener('input', resetReview)
  file.addEventListener('change', resetReview)
  async function withRequest(run: (room: BrowserNodeRoom, text: string, key: Uint8Array) => void): Promise<void> {
    const attempt = generation, room = opened, input = request.value, keyFile = file.files?.[0]
    review.disabled = endorse.disabled = true
    try {
      if (!room || !current()) throw Error('Reopen the current hosted room.')
      if (!keyFile || keyFile.size > 128) throw Error('Choose your private endorsement key file.')
      const key = readEnrolmentKey(await keyFile.text())
      try {
        if (attempt !== generation || !current() || input !== request.value || keyFile !== file.files?.[0]) return
        run(room, input, key)
      } finally { key.fill(0) }
    } catch (error) { if (attempt === generation && current()) fail(error) }
    finally {
      if (attempt === generation) {
        review.disabled = false
        endorse.disabled = !reviewed
      }
    }
  }
  endorseForm.addEventListener('submit', event => {
    event.preventDefault()
    if (review.disabled) return
    resetReview()
    void withRequest((room, text, key) => {
      const details = reviewModeratorRequest(room.node, text, key, now())
      reviewed = details.id
      element('moderatorReviewDetails').textContent = 'Moderator candidate: ' + npubEncode(details.candidate)
        + '. Eligible keys: ' + details.members.length + '. Confirm the person and the current meeting before endorsing.'
      endorse.focus()
      message('Request signature checked against this room’s keeper.')
    })
  })
  endorse.addEventListener('click', () => {
    if (!reviewed || endorse.disabled) return
    void withRequest((room, text, key) => {
      const details = reviewModeratorRequest(room.node, text, key, now())
      if (details.id !== reviewed) throw Error('Check the request again before endorsing.')
      reply.value = endorseModerator(room.node, text, key, now())
      element('moderatorReplyOutput').hidden = false
      reply.focus(); reply.select()
      message('Share the sealed endorsement privately. Your key is hidden within the eligible group.')
    })
  })
  for (const [button, field] of [['moderatorCopyRequest', 'moderatorSealedRequest'], ['moderatorCopyReply', 'moderatorPrivateReply'], ['moderatorCopyKey', 'moderatorFreshKey']]) {
    element(button!).addEventListener('click', async () => {
      const output = element<HTMLTextAreaElement>(field!), text = output.value, attempt = generation
      if (!current() || !text) return
      try {
        await navigator.clipboard.writeText(text)
        if (current() && attempt === generation && output.value === text) message('Copied.')
      } catch {
        if (current() && attempt === generation && output.value === text) {
          output.focus(); output.select()
          message('Text selected. Copy it manually to share privately.')
        }
      }
    })
  }
}
