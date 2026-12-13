import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { npubEncode, nsecEncode } from 'nostr-tools/nip19'
import { KithmootNodeError } from '../../src/kithmoot-node.js'
import { authoriseBrowserVeil, type AuthoriseBrowserVeil, type BrowserVeilPrompt, type NodeVeilRoster } from './node-veil-admission.js'

const element = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T

export class BrowserVeilCancelled extends Error {
  constructor() { super('The Veil membership check was cancelled.') }
}

function membershipError(error: unknown): string {
  if (error instanceof KithmootNodeError && error.code === 'veil-admission-unavailable') {
    return 'This enrolment is in use on another device or has been withdrawn.'
  }
  return error instanceof Error ? error.message : 'KithMoot could not verify membership.'
}

function membershipPrompt(input: BrowserVeilPrompt): Promise<void> {
  const dialog = element<HTMLDialogElement>('nodeVeilDialog')
  if (dialog.open || input.signal?.aborted) return Promise.reject(new BrowserVeilCancelled())
  const form = element<HTMLFormElement>('nodeVeilForm'), status = element('nodeVeilStatus')
  const roster = element<HTMLTextAreaElement>('nodeVeilRoster'), file = element<HTMLInputElement>('nodeVeilKey')
  const submit = element<HTMLButtonElement>('nodeVeilCheck'), cancel = element<HTMLButtonElement>('nodeVeilCancel')
  form.reset()
  const isKeeper = input.roster !== undefined
  element('nodeVeilRosterRow').hidden = isKeeper
  roster.required = !isKeeper
  submit.disabled = false
  status.textContent = ''
  element('nodeVeilHost').textContent = `Hosted on ${new URL(input.node.origin).hostname}.`
  return new Promise((resolve, reject) => {
    const controller = new AbortController(), signal = controller.signal
    function finish(ok: boolean) {
      if (signal.aborted) return
      input.signal?.removeEventListener('abort', onAbort)
      controller.abort()
      form.reset()
      if (dialog.open) dialog.close()
      if (ok) resolve()
      else reject(new BrowserVeilCancelled())
    }
    const onAbort = () => finish(false)
    input.signal?.addEventListener('abort', onAbort, { once: true })
    dialog.addEventListener('close', onAbort, { signal })
    dialog.addEventListener('cancel', event => { event.preventDefault(); onAbort() }, { signal })
    cancel.addEventListener('click', onAbort, { signal })
    form.addEventListener('submit', async event => {
      event.preventDefault()
      const key = file.files?.[0]
      if (submit.disabled || !key) return
      submit.disabled = true
      status.textContent = 'Checking membership…'
      try {
        await input.prove(roster.value, key, signal)
        finish(true)
      } catch (error) {
        if (!signal.aborted) {
          status.textContent = membershipError(error)
          submit.disabled = false
        }
      }
    }, { signal })
    dialog.showModal()
    ;(isKeeper ? file : roster).focus()
  })
}

declare const __RECAP_PILOT__: boolean
export const confirmBrowserVeil: AuthoriseBrowserVeil =
  (node, deviceSk, options, policy) => authoriseBrowserVeil(node, deviceSk, options, policy, membershipPrompt, __RECAP_PILOT__)

export function bindVeilEnrolmentKey(): void {
  const publicKey = element<HTMLInputElement>('nodeVeilPublicKey'), status = element('nodeVeilKeyStatus')
  element<HTMLButtonElement>('nodeVeilCopyKey').addEventListener('click', async () => {
    const key = publicKey.value
    try {
      await navigator.clipboard.writeText(key)
      if (publicKey.value === key) status.textContent = 'Public enrolment key copied.'
    } catch {
      if (publicKey.value !== key) return
      publicKey.focus()
      publicKey.select()
      status.textContent = 'Public enrolment key selected. Copy it to share privately.'
    }
  })
  element<HTMLButtonElement>('nodeMakeVeilKey').addEventListener('click', () => {
    const key = generateSecretKey()
    try {
      const pubkey = npubEncode(getPublicKey(key))
      const url = URL.createObjectURL(new Blob([nsecEncode(key) + '\n'], { type: 'text/plain' }))
      const download = document.createElement('a')
      download.href = url
      download.download = `veil-key-${pubkey.slice(-8)}.txt`
      document.body.append(download)
      download.click()
      download.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      element('nodeVeilPublicKeyRow').hidden = false
      publicKey.value = pubkey
      status.textContent = 'Keep the downloaded private key file. Share only the public key with the organiser.'
      publicKey.focus()
      publicKey.select()
    } finally { key.fill(0) }
  })
}

export function showPrivateVeilRoster(roster: NodeVeilRoster): void {
  const dialog = element<HTMLDialogElement>('nodeVeilShare')
  const field = element<HTMLTextAreaElement>('nodeVeilShareText')
  field.value = JSON.stringify(roster, null, 2)
  if (!dialog.open) dialog.showModal()
  field.focus()
  field.select()
}
