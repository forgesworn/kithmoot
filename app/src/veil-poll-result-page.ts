import './style.css'
import './veil-poll-page.css'
import './veil-poll-result-page.css'
import { npubEncode } from 'nostr-tools/nip19'
import type { WindowNostr } from 'nostr-tools/nip07'
import type { Event } from 'nostr-tools/pure'
import { pollHex } from '../../src/veil-room-poll.js'
import { pollResultAltText, pollResultCaption, readPollResult } from './veil-poll-result.js'
import { renderPollResultPng } from './veil-poll-result-card.js'
import { pollPostRelay, publishPollPost, signPollPost } from './veil-poll-post.js'

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const status = element('shareResultStatus')
const result = readPollResult(location.hash)
window.addEventListener('hashchange', () => location.reload())

if (!result) {
  status.textContent = 'Open a results-only link from the poll keeper.'
} else {
  const caption = element<HTMLTextAreaElement>('shareResultCaption')
  const alt = pollResultAltText(result)
  const link = element<HTMLInputElement>('shareResultLink')
  const text = pollResultCaption(result)
  caption.value = text
  link.value = location.origin + location.pathname + location.hash
  element('shareResult').hidden = false

  async function copy(value: string, label: string, field: HTMLInputElement | HTMLTextAreaElement): Promise<void> {
    try {
      await navigator.clipboard.writeText(value)
      status.textContent = label + ' copied.'
    } catch {
      field.hidden = false
      field.focus()
      field.select()
      status.textContent = label + ' selected. Copy it to share.'
    }
  }

  const altField = element<HTMLTextAreaElement>('shareResultAlt')
  altField.value = alt
  element('shareResultCopyCaption').addEventListener('click', () => { void copy(text, 'Caption', caption) })
  element('shareResultCopyAlt').addEventListener('click', () => { void copy(alt, 'Alt text', altField) })
  element('shareResultCopyLink').addEventListener('click', () => { void copy(link.value, 'Results link', link) })
  const x = new URL('https://x.com/intent/tweet')
  x.searchParams.set('text', pollResultCaption(result, true))
  element<HTMLAnchorElement>('shareResultX').href = x.href

  void renderPollResultPng(result).then(blob => {
    const image = element<HTMLImageElement>('shareResultImage'), download = element<HTMLAnchorElement>('shareResultDownload')
    const url = URL.createObjectURL(blob)
    image.src = url
    image.alt = alt
    image.hidden = false
    download.href = url
    download.hidden = false
    window.addEventListener('pagehide', event => { if (!event.persisted) URL.revokeObjectURL(url) })
    const data = { files: [new File([blob], download.download, { type: 'image/png' })] }
    if (!navigator.canShare?.(data)) return
    const share = element<HTMLButtonElement>('shareResultImageButton')
    share.hidden = false
    share.addEventListener('click', async () => {
      try { await navigator.share(data) } catch (error) {
        if (!(error instanceof DOMException && error.name === 'AbortError')) status.textContent = 'Download the PNG to share it from your device.'
      }
    })
  }).catch(() => { status.textContent = 'The image could not be rendered. The caption is ready to copy.' })

  openNostrDraft(text)
}

function openNostrDraft(caption: string): void {
  const disclosure = element<HTMLDetailsElement>('shareResultNostr')
  const form = element<HTMLFormElement>('shareResultNostrForm')
  const text = element<HTMLTextAreaElement>('shareResultNostrText')
  const relay = element<HTMLInputElement>('shareResultNostrRelay')
  const connect = element<HTMLButtonElement>('shareResultNostrConnect')
  const publish = element<HTMLButtonElement>('shareResultNostrPublish')
  const cancel = element<HTMLButtonElement>('shareResultNostrCancel')
  const account = element('shareResultNostrAccount')
  const status = element('shareResultNostrStatus')
  let identity: { signer: WindowNostr; pubkey: string } | undefined
  let pending: Event | undefined
  let request: AbortController | undefined
  let published = false
  text.value = caption

  connect.addEventListener('click', async () => {
    if (connect.disabled) return
    identity = undefined
    account.textContent = ''
    status.textContent = ''
    connect.disabled = publish.disabled = true
    try {
      const signer = (window as Window & { nostr?: WindowNostr }).nostr
      if (!signer || typeof signer.getPublicKey !== 'function' || typeof signer.signEvent !== 'function') {
        throw Error('Connect a Nostr browser signer, or copy the caption into a Nostr client.')
      }
      const pubkey = await signer.getPublicKey()
      if (!pollHex(pubkey)) throw Error('The browser signer did not provide an account.')
      identity = { signer, pubkey }
      if (pending?.pubkey !== pubkey) pending = undefined
      account.textContent = 'Posting as ' + npubEncode(pubkey)
    } catch (error) { status.textContent = describe(error) }
    finally { connect.disabled = false; publish.disabled = !identity || published }
  })

  cancel.addEventListener('click', () => request?.abort())
  disclosure.addEventListener('toggle', () => { if (!disclosure.open) request?.abort() })
  window.addEventListener('pagehide', () => request?.abort())
  form.addEventListener('submit', async event => {
    event.preventDefault()
    const posting = identity, content = text.value.trim()
    if (!posting || !content || request || published) return

    let address: string
    try { address = pollPostRelay(relay.value) } catch (error) { status.textContent = describe(error); return }
    relay.value = address
    const controller = new AbortController(), { signal } = controller
    request = controller
    connect.disabled = publish.disabled = text.disabled = relay.disabled = true
    cancel.hidden = false
    try {
      if (pending?.content !== content || pending.pubkey !== posting.pubkey) {
        status.textContent = 'Waiting for your signer…'
        const signed = await signPollPost(posting.signer, posting.pubkey, content)
        signal.throwIfAborted()
        pending = signed
      }
      status.textContent = 'Sending to ' + new URL(address).host + '…'
      await publishPollPost(address, pending, signal)
      published = true
      status.textContent = 'The relay accepted your post.'
    } catch (error) {
      status.textContent = signal.aborted ? 'Publication interrupted. Check the relay if the post was already sent.' : describe(error)
    } finally {
      request = undefined
      connect.disabled = text.disabled = relay.disabled = published
      publish.disabled = published
      cancel.hidden = true
    }
  })
}

function describe(error: unknown): string {
  return error instanceof Error && error.message ? error.message : 'KithMoot could not complete this action.'
}
