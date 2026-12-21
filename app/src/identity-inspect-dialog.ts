/**
 * Pre-decision identity inspection and verification dialog (Web & Desktop).
 *
 * Shown directly from any join-request card (in-room or away knocks),
 * private-chat invitation or new-key lookalike warning before deciding.
 * Performs zero network requests and clearly separates chosen name, proof of
 * control of a key, previous identity check, exact lookalike differences,
 * authorised prior interactions/mutual rooms/introductions, and verification
 * actions (copy full npub, compare room words when available, or record/clear
 * a local key check once verified out of band).
 */
import { npubEncode } from 'nostr-tools/nip19'
import type { PreDecisionContext } from './pre-decision-context.js'

export interface IdentityInspectOptions {
  context: PreDecisionContext
  /** Optional title override, e.g. for an incoming private chat invitation. */
  heading?: string
  /** Optional callback to open an in-room word check when in a shared room. */
  onCompareWords?: () => void
  /** Persist a local check on this device for the proved key. */
  onMarkChecked?: (pubkey: string, name: string) => void
  /** Clear a local check on this device for the proved key. */
  onForgetCheck?: (pubkey: string) => void
  /** Optional primary decision action when opened as a pre-action review gate. */
  proceedLabel?: string
  onProceed?: () => void
}

function shortNpubOf(pubkey: string): string {
  try {
    const npub = npubEncode(pubkey)
    return `${npub.slice(0, 12)}…${npub.slice(-6)}`
  } catch {
    return `${pubkey.slice(0, 8)}…${pubkey.slice(-6)}`
  }
}

function addFactRow(list: HTMLElement, label: string, value: string, tone?: 'warn' | 'good'): void {
  const row = document.createElement('div')
  row.className = `identityInspectRow${tone ? ` tone-${tone}` : ''}`
  const term = document.createElement('span')
  term.className = 'identityInspectTerm'
  term.textContent = label
  const desc = document.createElement('span')
  desc.className = 'identityInspectValue'
  desc.textContent = value
  row.append(term, desc)
  list.append(row)
}

export function showIdentityInspectDialog(options: IdentityInspectOptions): void {
  let dialog = document.getElementById('identityInspectDialog') as HTMLDialogElement | null
  if (!dialog) {
    dialog = document.createElement('dialog')
    dialog.id = 'identityInspectDialog'
    dialog.className = 'identityInspectDialog'
    document.body.append(dialog)
  }
  if (dialog.open) dialog.close()

  const { context } = options
  const body = document.createElement('div')
  body.className = 'identityInspectBody'

  const heading = document.createElement('h3')
  heading.id = 'identityInspectTitle'
  heading.textContent = options.heading ?? 'Check identity before deciding'
  body.append(heading)

  if (context.expired) {
    const note = document.createElement('p')
    note.className = 'identityInspectNotice tone-warn'
    note.textContent = 'This request has expired.'
    body.append(note)
  }

  // 1. Core separated facts: chosen name, key-control proof, previous identity check
  const facts = document.createElement('div')
  facts.className = 'identityInspectFacts'
  addFactRow(facts, 'Chosen name', context.chosenNameLine.replace(/^Chosen name:\s*/i, ''))
  if (context.authorisedContactName) {
    addFactRow(facts, 'Saved contact name', context.authorisedContactName, 'good')
  }
  addFactRow(
    facts,
    'Proof of key control',
    context.keyProofLine.replace(/^Key proof:\s*/i, ''),
    context.provedPubkey ? 'good' : 'warn',
  )
  addFactRow(
    facts,
    'Previous identity check',
    context.previousCheckLine.replace(/^Previous identity check:\s*/i, ''),
    context.previousCheckStatus === 'signet-checked' || context.previousCheckStatus === 'local-checked'
      ? 'good'
      : undefined,
  )
  if (context.fullNpub) {
    addFactRow(facts, 'Full account key', context.fullNpub)
  }
  if (context.deviceKey) {
    addFactRow(facts, 'Request device', `${context.deviceKey.slice(0, 8)}…${context.deviceKey.slice(-8)}`)
  }
  if (context.priorInteractionLine) {
    addFactRow(facts, 'Prior interactions', context.priorInteractionLine.replace(/^Prior interactions:\s*/i, ''))
  }
  if (context.mutualRoomsLine) {
    addFactRow(facts, 'Mutual rooms', context.mutualRoomsLine.replace(/^Mutual rooms:\s*/i, ''))
  }
  if (context.introductionLine) {
    addFactRow(facts, 'Introduction', context.introductionLine.replace(/^Introduction:\s*/i, ''))
  }
  body.append(facts)

  // 2. Lookalike / renamed-key comparison panel
  if (context.lookalike.status === 'warning' || context.lookalike.status === 'known-renamed') {
    const panel = document.createElement('section')
    panel.className = `identityInspectLookalike ${context.lookalike.status === 'warning' ? 'tone-warn' : 'tone-info'}`
    panel.setAttribute('aria-label', 'Local contact comparison')

    const headline = document.createElement('p')
    headline.className = 'identityInspectLookalikeHeadline'
    headline.textContent = context.lookalike.summary ?? 'Check this key against your saved contacts.'
    panel.append(headline)

    if (context.lookalike.matches.length > 0) {
      const list = document.createElement('ul')
      list.className = 'identityInspectMatches'
      for (const match of context.lookalike.matches) {
        const item = document.createElement('li')
        const diff = document.createElement('p')
        diff.className = 'identityInspectDiff'
        diff.textContent = match.difference
        const meta = document.createElement('p')
        meta.className = 'note'
        const sourceLabel = match.contactSource === 'verified' ? 'Checked on this device'
          : match.contactSource === 'signet' ? (match.contactChecked ? 'Signet checked contact' : 'Signet contact')
          : match.contactSource === 'card' ? 'Saved contact card'
          : 'Followed account'
        meta.textContent = `${sourceLabel} · ${match.contactName ?? match.contactNip05 ?? shortNpubOf(match.contactPubkey)} (${shortNpubOf(match.contactPubkey)})`
        item.append(diff, meta)
        list.append(item)
      }
      panel.append(list)
    }

    if (context.lookalike.verifyHint) {
      const hint = document.createElement('p')
      hint.className = 'note'
      hint.textContent = context.lookalike.verifyHint
      panel.append(hint)
    }
    body.append(panel)
  }

  // 3. Action row: Copy npub, compare words / mark checked locally, proceed / close
  const status = document.createElement('p')
  status.className = 'note'
  status.setAttribute('role', 'status')
  body.append(status)

  const actions = document.createElement('div')
  actions.className = 'identityInspectActions'

  if (context.fullNpub) {
    const copy = document.createElement('button')
    copy.type = 'button'
    copy.className = 'tonal'
    copy.textContent = 'Copy npub'
    copy.addEventListener('click', () => {
      void navigator.clipboard?.writeText(context.fullNpub!).then(
        () => { status.textContent = 'Copied full npub to clipboard.' },
        () => { status.textContent = 'Could not copy automatically. Select the full key above.' },
      )
    })
    actions.append(copy)
  }

  if (options.onCompareWords) {
    const compare = document.createElement('button')
    compare.type = 'button'
    compare.className = 'tonal'
    compare.textContent = 'Compare safety words'
    compare.addEventListener('click', () => {
      dialog!.close()
      options.onCompareWords!()
    })
    actions.append(compare)
  }

  if (context.canMarkCheckedLocally && context.provedPubkey && options.onMarkChecked) {
    if (context.locallyChecked && options.onForgetCheck) {
      const forget = document.createElement('button')
      forget.type = 'button'
      forget.className = 'tonal'
      forget.textContent = 'Remove local check'
      forget.addEventListener('click', () => {
        options.onForgetCheck!(context.provedPubkey!)
        dialog!.close('forgot')
      })
      actions.append(forget)
    } else {
      const mark = document.createElement('button')
      mark.type = 'button'
      mark.className = 'tonal'
      mark.dataset.action = 'mark-checked'
      mark.textContent = 'Mark key checked here'
      mark.addEventListener('click', () => {
        options.onMarkChecked!(context.provedPubkey!, context.authorisedContactName ?? context.chosenName ?? '')
        dialog!.close('checked')
      })
      actions.append(mark)
    }
  }

  if (options.proceedLabel && options.onProceed && !context.expired && !context.blocked) {
    const proceed = document.createElement('button')
    proceed.type = 'button'
    proceed.className = 'primary'
    proceed.dataset.action = 'proceed'
    proceed.textContent = options.proceedLabel
    proceed.addEventListener('click', () => {
      dialog!.close('proceed')
      options.onProceed!()
    })
    actions.append(proceed)
  }

  const close = document.createElement('button')
  close.type = 'button'
  close.textContent = 'Close'
  close.addEventListener('click', () => dialog!.close('cancel'))
  actions.append(close)

  body.append(actions)
  dialog.replaceChildren(body)
  dialog.showModal()
}
