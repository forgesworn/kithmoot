import { npubEncode } from 'nostr-tools/nip19'
import { bindTrustContactPicker, type TrustContact } from './trust-contact-picker.js'
import type { ParticipantIdentity } from '../../src/identity.js'
import { createMessageIntroduction, openMessageIntroduction, type MessageIntroduction, type MessageIntroductionRecipient } from './message-introductions.js'

const element = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T

export function installMessageIntroductions(options: {
  account: () => (ParticipantIdentity & MessageIntroductionRecipient) | undefined
  approved: (key: string) => boolean
  contacts: () => TrustContact[]
  now: () => number
  changed: () => void
}) {
  const dialog = element<HTMLDialogElement>('messageIntroductions')
  const make = element<HTMLFormElement>('messageIntroCreate'), receive = element<HTMLFormElement>('messageIntroReceive')
  const status = element('messageIntroStatus'), output = element<HTMLTextAreaElement>('messageIntroOutput')
  const sender = element<HTMLInputElement>('messageIntroSender')
  const recipient = element<HTMLInputElement>('messageIntroRecipient')
  const incoming = element<HTMLTextAreaElement>('messageIntroIncoming')
  const clear = element<HTMLButtonElement>('messageIntroClear')
  const makeMode = element<HTMLButtonElement>('messageIntroMakeMode')
  const checkMode = element<HTMLButtonElement>('messageIntroCheckMode')
  const senderSelect = element<HTMLSelectElement>('messageIntroSenderContact')
  function pickAccount(select: HTMLSelectElement, field: HTMLInputElement) {
    const manual = field.parentElement!
    function showKey(value: boolean): void {
      field.required = value
      manual.hidden = !value
    }
    const populate = bindTrustContactPicker(select, key => {
      field.value = npubEncode(key)
      showKey(false)
    }, () => {
      field.value = ''
      showKey(true)
      field.focus()
    })
    select.addEventListener('change', () => {
      if (select.value) return
      field.value = ''
      showKey(false)
    })
    return (contacts: readonly TrustContact[]) => {
      populate(contacts)
      showKey(select.disabled)
    }
  }
  const pickSender = pickAccount(senderSelect, sender)
  const pickRecipient = pickAccount(element('messageIntroRecipientContact'), recipient)
  function show(mode: 'create' | 'receive'): void {
    make.hidden = mode !== 'create'
    receive.hidden = mode !== 'receive'
    makeMode.setAttribute('aria-pressed', String(!make.hidden))
    checkMode.setAttribute('aria-pressed', String(!receive.hidden))
    status.textContent = ''
    if (dialog.open) {
      dialog.scrollTop = 0
      ;(mode === 'receive' ? incoming : senderSelect.disabled ? sender : senderSelect).focus()
    }
  }
  makeMode.addEventListener('click', () => show('create'))
  checkMode.addEventListener('click', () => show('receive'))
  const saved = new Map<string, MessageIntroduction>()
  let owner: string | undefined, opener: HTMLElement | undefined, generation = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  function clean(): void {
    const key = options.account()?.pubkey
    if (owner !== key) {
      owner = key
      saved.clear()
      if (dialog.open) dialog.close()
    }
    for (const [sender, introduction] of saved) if (introduction.expiresAt <= options.now()) saved.delete(sender)
  }
  function update(): void {
    clearTimeout(timer)
    clean()
    const earliest = Math.min(...[...saved.values()].map(entry => entry.expiresAt))
    if (earliest !== Infinity) timer = setTimeout(update, (earliest - options.now()) * 1000 + 25)
    clear.hidden = saved.size === 0
    options.changed()
  }
  function busy(form: HTMLFormElement, run: () => Promise<void>): void {
    form.addEventListener('submit', async event => {
      event.preventDefault()
      const account = options.account(), attempt = generation
      const buttons = dialog.querySelectorAll<HTMLButtonElement>('button[data-intro-task]')
      if (!account || [...buttons].some(button => button.disabled)) return
      buttons.forEach(button => { button.disabled = true })
      makeMode.disabled = checkMode.disabled = true
      status.textContent = 'Waiting for your signer…'
      try { await run() }
      catch (error) {
        if (dialog.open && attempt === generation) status.textContent = error instanceof Error ? error.message : 'The introduction could not be checked.'
      } finally {
        if (attempt === generation) {
          buttons.forEach(button => { button.disabled = false })
          makeMode.disabled = checkMode.disabled = false
        }
      }
    })
  }
  const current = (attempt: number, account: string) => dialog.open && generation === attempt && options.account()?.pubkey === account
  busy(make, async () => {
    const account = options.account()!, attempt = generation
    element('messageIntroShare').hidden = true
    output.value = ''
    const envelope = await createMessageIntroduction(account, recipient.value, sender.value, options.now())
    if (!current(attempt, account.pubkey)) return
    output.value = envelope
    element('messageIntroShare').hidden = false
    output.select()
    output.focus()
    status.textContent = 'Send the sealed introduction privately to the recipient.'
  })
  busy(receive, async () => {
    const account = options.account()!, attempt = generation
    const introduction = await openMessageIntroduction(account, incoming.value, options.now)
    if (!current(attempt, account.pubkey)) return
    if (!options.approved(introduction.sponsor)) throw Error('Save the sponsor as a contact before accepting their introduction.')
    clean()
    if (saved.size >= 24 && !saved.has(introduction.sender)) throw Error('Clear your earlier introductions before adding more.')
    saved.set(introduction.sender, introduction)
    receive.reset()
    status.textContent = 'Introduction saved for this session. It will appear on the sender’s message request.'
    update()
  })
  element('messageIntroCopy').addEventListener('click', async () => {
    const value = output.value, attempt = generation
    if (!value || !dialog.open) return
    try {
      await navigator.clipboard.writeText(value)
      if (dialog.open && generation === attempt && output.value === value) status.textContent = 'Sealed introduction copied.'
    } catch {
      if (dialog.open && generation === attempt && output.value === value) {
        output.focus(); output.select()
        status.textContent = 'Introduction selected. Copy it manually to share privately.'
      }
    }
  })
  clear.addEventListener('click', () => {
    saved.clear()
    status.textContent = 'Message introductions cleared.'
    update()
    incoming.focus()
  })
  dialog.addEventListener('close', () => {
    if (dialog.open) return
    generation++
    make.reset(); receive.reset()
    output.value = ''
    element('messageIntroShare').hidden = true
    status.textContent = ''
    makeMode.disabled = checkMode.disabled = false
    pickSender([])
    pickRecipient([])
    for (const button of dialog.querySelectorAll<HTMLButtonElement>('button[data-intro-task]')) button.disabled = false
    const target = opener
    opener = undefined
    if (target?.isConnected) target.focus()
  })
  return {
    open(from: HTMLElement) {
      if (dialog.open || !options.account()) return
      generation++
      opener = from
      clean()
      clear.hidden = saved.size === 0
      const contacts = options.contacts()
      pickSender(contacts)
      pickRecipient(contacts)
      dialog.showModal()
      show('create')
    },
    reconcile: clean,
    sponsor(sender: string): string | undefined {
      clean()
      const introduction = saved.get(sender)
      if (introduction && options.approved(introduction.sponsor)) return introduction.sponsor
    },
  }
}
