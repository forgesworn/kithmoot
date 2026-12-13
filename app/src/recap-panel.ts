import type { RecapClient, RecapView } from './recap-client.js'
import { RECAP_STATEMENT, requestActions, type RequestAction } from '../../src/veil-requests.js'
import './recap-panel.css'

const labels: Record<RequestAction, string> = {
  recap: 'Written recap', break: 'Five-minute break', ballot: 'Secret ballot', 'follow-up': 'Follow-up meeting',
}

type EndAction = 'close' | 'write' | 'decline'

const REFRESH_SECONDS = 6
const RENEW_SECONDS = 20

interface RecapDock {
  banner: Pick<HTMLElement, 'hidden'>
  status: Pick<HTMLElement, 'textContent'>
  resume: Pick<HTMLElement, 'onclick' | 'focus'>
  closeDetails(): void
  onDispose(): void
}

export function openRecapPanel(client: RecapClient, dock: RecapDock): (() => void) | undefined {
  if (!client.current() || document.getElementById('recapDialog')) return

  const multiple = client.collective === true
  const title = multiple ? 'Collective requests' : 'Request a written recap'
  const request = multiple ? 'request window' : 'recap request'
  const checking = multiple ? 'Checking for open requests…' : 'Checking for a recap request…'
  const trigger = document.activeElement as HTMLElement | null
  const dialog = document.createElement('dialog')
  dialog.id = 'recapDialog'
  dialog.className = 'profileSettings recapPanel'
  dialog.setAttribute('aria-labelledby', 'recapTitle')
  dialog.setAttribute('aria-describedby', 'recapPilot recapQuestion recapPrivacy')
  dialog.innerHTML = `
    <h2 id="recapTitle"${multiple ? ' tabindex="-1" autofocus' : ''}>${title}</h2>
    <p id="recapPilot" class="recapNote"><strong>Rehearsal.</strong> Use test keys only.</p>
    ${multiple ? `
    <p class="recapNote">Five keys for a secret ballot request, three for each other request. You can support more than one or ask directly.</p>
    <div class="requestChoices" role="group" aria-label="Choose a request">
      ${requestActions.map(({ id }) => `<button id="recapPick${id}" type="button" aria-controls="recapQuestion"></button>`).join('')}
    </div>` : ''}
    <p id="recapQuestion" class="recapQuestion" aria-live="polite"></p>
    <p id="recapStatus" class="recapStatus" role="status" aria-atomic="true">${checking}</p>
    <p id="recapResult" class="recapResult" role="status" hidden></p>
    <p id="recapDeadline" class="recapNote" hidden></p>
    <p id="recapHostNote" class="recapNote" hidden>Tell members to look in Room details. Choose Back to call to keep the ${request} open for up to five minutes. Leaving the call or pressing Escape here ends the ${request}.</p>
    <p id="recapPrivacy" class="recapNote">The room operator sees each request at <bdi id="recapNode"></bdi>, even if you are the only person to ask. This panel checks for updates even when minimised. Guests can stop checks with Close or Escape. Timing or connection details may identify you. You can’t withdraw a request.</p>
    <p id="recapAudience" class="recapNote">Anyone with the call ticket can see all eight public keys from the start. ${multiple ? 'Once a request reaches its threshold' : 'When three distinct keys ask'}, anyone with the ticket can save the proof. The keeper can ask and may run the node. There’s no running total.</p>
    <p class="recapNote">${multiple ? 'The host decides how to respond. A request never starts a ballot, sends a message or changes the call. Ticket holders can see which prompts were handled. ' : ''}This gives no permission to record or transcribe.</p>
    <div id="recapInputs" class="recapInputs" hidden>
      <div id="recapRosterField" class="recapField">
        <label for="recapRoster">Private Veil roster</label>
        <textarea id="recapRoster" rows="3" spellcheck="false" autocomplete="off" autocapitalize="off" aria-describedby="recapRosterHelp"></textarea>
        <p id="recapRosterHelp" class="recapNote">Paste the original roster shared privately with this room.</p>
      </div>
      <div id="recapKeyField" class="recapField">
        <label for="recapKey">Enrolment key file</label>
        <input id="recapKey" type="file" aria-describedby="recapKeyHelp recapPrivacy" />
        <p id="recapKeyHelp" class="recapNote">Your browser signs on this device. Keep your key file private. With a copy, someone in the call can ask as you. Anyone with the file and a saved proof can check whether your key was counted.</p>
      </div>
    </div>
    <div class="actionDialogButtons recapActions">
      <button id="recapClose" type="button"${multiple ? '' : ' autofocus'}>Close</button>
      <button id="recapMinimise" type="button" hidden>Back to call</button>
      <button id="recapOpen" type="button" class="primary" aria-describedby="recapAudience recapPrivacy" hidden>${multiple ? 'Open all four requests' : 'Open recap request'}</button>
      <button id="recapOffer" type="button" class="primary" aria-describedby="recapPrivacy recapAudience" hidden>Count me in</button>
      <button id="recapCheckRoster" type="button" class="primary" hidden>Check roster</button>
      <button id="recapRetry" type="button" class="primary" hidden>Retry request</button>
      <button id="recapDecline" type="button" hidden>Decline</button>
      <button id="recapWrite" type="button" class="primary" hidden>Write recap</button>
      <button id="recapRetryClose" type="button" class="primary" hidden>Retry closing</button>
    </div>`

  const part = <T extends HTMLElement>(name: string) => dialog.querySelector<T>(`#recap${name}`)!
  part('Question').textContent = RECAP_STATEMENT
  part('Node').textContent = client.nodeHost
  const status = part('Status')
  const result = part('Result')
  const hostNote = part('HostNote')
  const deadline = part('Deadline')
  const inputs = part('Inputs')
  const roster = part<HTMLTextAreaElement>('Roster')
  const key = part<HTMLInputElement>('Key')
  const openButton = part<HTMLButtonElement>('Open')
  const offerButton = part<HTMLButtonElement>('Offer')
  const checkRosterButton = part<HTMLButtonElement>('CheckRoster')
  const retryButton = part<HTMLButtonElement>('Retry')
  const closeButton = part<HTMLButtonElement>('Close')
  const minimiseButton = part<HTMLButtonElement>('Minimise')
  const retryCloseButton = part<HTMLButtonElement>('RetryClose')
  const writeButton = part<HTMLButtonElement>('Write')
  const declineButton = part<HTMLButtonElement>('Decline')
  part('RosterField').hidden = !client.needsRoster

  let round: RecapView | null = null
  let checked = false
  let received = false
  let ended = ''
  let message = ''
  let refreshFailed = false
  let disposed = false
  let minimised = false
  let editing: AbortController | undefined
  let progress = ''
  let maintenance: AbortController | undefined
  let ending: EndAction | undefined
  let closing = false
  let nextRefresh = 0
  let nextRenew = 0

  function clearInputs(): void {
    key.value = ''
    roster.value = ''
  }

  function renderChoices(busy: boolean): void {
    const selected = round?.choice
    for (const { id, target } of requestActions) {
      const button = part<HTMLButtonElement>('Pick' + id)
      const state = round?.handled?.includes(id) ? 'Handled' : round?.ready?.includes(id) ? client.host ? 'Ready' : 'Verified' : ''
      const label = labels[id] + ' · ' + target + ' keys' + (state ? ' · ' + state : '')
      if (button.textContent !== label) button.textContent = label
      button.setAttribute('aria-pressed', String(selected === id))
      button.disabled = !round || busy || !!ending || refreshFailed
    }
    const chosen = requestActions.find(item => item.id === selected)
    const question = chosen ? chosen.statement : round ? 'Choose a request to read what you would sign.'
      : client.host ? 'Open all four choices together for up to five minutes.' : 'Choose a request when the host opens the window.'
    if (part('Question').textContent !== question) part('Question').textContent = question
    if (selected) {
      offerButton.textContent = 'Count me in · ' + labels[selected]
      offerButton.setAttribute('aria-describedby', 'recapQuestion recapPrivacy recapAudience')
    }
    writeButton.textContent = selected === 'recap' ? 'Write recap' : 'Draft a reply'
  }

  function render(): void {
    const offering = round?.phase === 'open' && !received && !ending
    const retry = round !== null && offering && client.canRetry(round.id)
    const comparing = round?.phase === 'check-roster'
    const verified = round?.phase === 'verified'
    const acknowledgement = received && (!client.host || !verified)
    const handled = !!round?.choice && round.handled?.includes(round.choice)
    const verifiedCopy = !multiple ? 'Three verified requests for a recap.'
      : handled ? 'The host has handled this request.'
        : labels[round?.choice ?? 'recap'] + ' reached the required number of signatures.'
    const ready = round?.ready?.map(id => labels[id]).join(', ')
    const busy = editing !== undefined || closing
    if (multiple) renderChoices(busy)
    const copy = closing ? 'Closing ' + request + '. You can close this panel while it finishes.'
      : progress || message || ended || (refreshFailed ? 'The ' + request + ' couldn’t be checked. This panel will try again.'
        : acknowledgement ? 'Your request was received.'
          : verified ? verifiedCopy
            : comparing ? 'A result is available. Check the original roster on this device to verify it. No key file is needed.'
              : round ? 'The request is open.'
                : checked ? multiple ? 'No requests are open.' : 'No recap request is open.' : checking)
    if (status.textContent !== copy) status.textContent = copy
    result.hidden = !verified || !acknowledgement || !!ending || refreshFailed
    if (multiple && client.host && ready && !ending && !refreshFailed) result.hidden = false
    const resultCopy = result.hidden ? '' : multiple && client.host && ready ? 'Ready to review: ' + ready : verifiedCopy
    if (result.textContent !== resultCopy) result.textContent = resultCopy
    hostNote.hidden = !client.host || !!ended || !!ending
    const until = round ? new Date(round.expires * 1000).toLocaleTimeString() : ''
    deadline.hidden = !round || !!ending
    deadline.textContent = until ? 'Closes at ' + until : ''
    closeButton.textContent = client.host && round && !ending ? multiple ? 'End all requests' : 'End request' : 'Close'
    minimiseButton.hidden = !client.host || !round || !!ending
    minimiseButton.disabled = busy
    const summary = !minimised ? '' : ended || (refreshFailed ? 'Requests couldn’t be checked. Retrying…'
      : multiple ? ready ? 'Ready to review: ' + ready : 'Requests open until ' + until
        : verified ? verifiedCopy : 'Recap request open until ' + until)
    if (dock.status.textContent !== summary) dock.status.textContent = summary
    dock.banner.hidden = !minimised
    inputs.hidden = !comparing && (!offering || retry)
    part('KeyField').hidden = comparing
    checkRosterButton.hidden = !comparing
    checkRosterButton.disabled = busy || refreshFailed || !roster.value.trim()
    openButton.hidden = !client.host || !checked || round !== null || !!ended
    offerButton.hidden = !offering || retry
    retryButton.hidden = !offering || !retry
    retryCloseButton.hidden = !ending || closing
    writeButton.hidden = declineButton.hidden = !client.host || !verified || !!ending || !!handled
    for (const button of [openButton, retryButton, writeButton]) button.disabled = busy || refreshFailed
    declineButton.disabled = busy || multiple && refreshFailed
    offerButton.disabled = busy || refreshFailed || !key.files?.[0] || (client.needsRoster && !roster.value.trim())
    key.disabled = roster.disabled = busy
  }

  function haltMaintenance(): void {
    maintenance?.abort()
    maintenance = undefined
  }

  function dispose(restoreFocus = true): void {
    if (disposed) return
    disposed = true
    dock.banner.hidden = true
    dock.status.textContent = ''
    dock.resume.onclick = null
    dock.onDispose()
    clearInterval(timer)
    window.removeEventListener('pagehide', leaveContext)
    haltMaintenance()
    editing?.abort()
    editing = undefined
    clearInputs()
    client.clear()
    if (dialog.open) dialog.close()
    dialog.remove()
    if (restoreFocus && trigger?.isConnected) trigger.focus()
  }

  function leaveContext(): void {
    if (disposed) return
    const id = round?.id
    if (client.host && id && !closing) void client.close(id).catch(() => {
      // The renewer stops below. The operator closes the round when the lease lapses.
    })
    dispose(false)
  }

  function completeEnd(action: EndAction): void {
    const compose = action === 'write' && client.current()
    dispose(!compose)
    if (compose) client.compose()
  }

  function endLocally(copy: string): void {
    round = null
    ended = copy
    message = ''
    ending = undefined
    closing = false
    editing?.abort()
    editing = undefined
    progress = ''
    clearInputs()
    client.clear()
  }

  function closedCopy(view: RecapView): string {
    if (multiple) return 'The request window has closed.'
    return view.phase === 'verified' ? 'The recap request has closed.' : 'Closed without a verified request.'
  }

  function observe(next: RecapView | null): void {
    checked = true
    refreshFailed = false
    if (round && next?.id !== round.id) {
      if (!next && ending) { completeEnd(ending); return }
      endLocally(next ? 'The ' + request + ' has changed. Close and reopen this panel to see the current request.'
        : closedCopy(round))
      return
    }
    if (next && next.expires <= client.now()) {
      endLocally(closedCopy(next))
      return
    }
    if (multiple && next) {
      if (next.choice !== round?.choice) {
        clearInputs()
        message = ''
      }
      if (next.choice && next.handled?.includes(next.choice)) message = ''
      received = next.received === true || next.included === true
    }
    if (next && !round) nextRenew = client.now() + RENEW_SECONDS
    if (next?.phase === 'check-roster' && round?.phase !== 'check-roster') {
      key.value = ''
      message = ''
    }
    if (next?.phase === 'verified' && (round?.phase !== 'verified' || next.choice !== round.choice) && !ending) {
      clearInputs()
      message = ''
      if (next.included !== undefined) received = next.included
      if (next.included === false) message = multiple ? 'The proof is complete. Your request was outside it.' : 'Three other requests were verified. Yours was outside those three.'
    }
    round = next
  }

  async function maintain(now: number): Promise<void> {
    const controller = new AbortController()
    maintenance = controller
    try {
      if (round && client.host && !ending && now >= nextRenew) {
        nextRenew = now + RENEW_SECONDS
        await client.renew(round.id, controller.signal)
      }
      if (controller.signal.aborted || now < nextRefresh) return
      nextRefresh = now + REFRESH_SECONDS
      const next = await client.view(controller.signal)
      if (controller.signal.aborted) return
      if (!client.current()) { leaveContext(); return }
      if (next === 'unsupported') endLocally(multiple ? 'Collective requests are unavailable on this node.' : 'Recap requests are unavailable on this node.')
      else if (next === 'too-late' && !round) endLocally('This room has less than five minutes left for a ' + request + '.')
      else observe(next === 'too-late' ? null : next)
    } catch {
      if (!controller.signal.aborted) refreshFailed = true
    } finally {
      if (maintenance === controller) maintenance = undefined
      if (!disposed && !controller.signal.aborted) render()
    }
  }

  function tick(): void {
    if (disposed) return
    if (!client.current()) { leaveContext(); return }
    if (ended) return
    const now = client.now()
    if (round && now >= round.expires) {
      haltMaintenance()
      endLocally(closedCopy(round))
      render()
      return
    }
    if (!closing && !editing && !maintenance && (now >= nextRefresh || (client.host && round && !ending && now >= nextRenew))) void maintain(now)
  }

  async function edit(pendingCopy: string, operation: (signal: AbortSignal) => Promise<void>, failed: () => string): Promise<void> {
    if (editing || disposed || ending || ended || !client.current()) return
    haltMaintenance()
    const controller = new AbortController()
    editing = controller
    progress = pendingCopy
    message = ''
    render()
    try { await operation(controller.signal) }
    catch { if (!controller.signal.aborted) message = failed() }
    finally {
      if (editing === controller) {
        editing = undefined
        progress = ''
        nextRefresh = 0
        render()
        tick()
      }
    }
  }

  async function requestEnd(action: EndAction): Promise<void> {
    if (disposed || closing || (action === 'write' && !ending && (refreshFailed || round?.phase !== 'verified' || client.now() >= round.expires))) return
    if (!client.host || !round || !client.current()) { leaveContext(); return }
    ending = action
    closing = true
    message = ''
    haltMaintenance()
    editing?.abort()
    editing = undefined
    progress = ''
    clearInputs()
    client.clear()
    const id = round.id
    render()
    try {
      await client.close(id)
      if (!disposed && round?.id === id) completeEnd(action)
    } catch {
      if (!disposed && round?.id === id) {
        closing = false
        message = 'No confirmation yet. The request may already be closed while the node finishes cleanup. Retry closing, or wait for the request to expire.'
        nextRefresh = 0
        render()
        tick()
      }
    }
  }

  function submit(retry: boolean): void {
    const id = round?.id
    const file = key.files?.[0]
    const rosterText = roster.value.trim()
    if (!id || round?.phase !== 'open' || received || (retry
      ? !client.canRetry(id) : !file || (client.needsRoster && !rosterText))) return
    void edit('Sending your request…', async signal => {
      clearInputs()
      if (retry) await client.retry(id, signal)
      else if (file) await client.offer(id, rosterText, file, signal)
      if (!signal.aborted) received = true
    }, () => client.canRetry(id) ? 'Your request is unconfirmed. Retry to send the same request.'
      : 'Your request couldn’t be sent. Check your enrolment details and try again.')
  }

  openButton.onclick = () => {
    if (!client.host || !checked || round) return
    void edit('Opening ' + request + '…', async signal => {
      const opened = await client.open(signal)
      if (signal.aborted) { void client.close(opened.id).catch(() => {}); return }
      observe(opened)
    }, () => 'The ' + request + ' couldn’t be opened. This panel will check again.')
  }
  key.addEventListener('input', render)
  key.addEventListener('change', render)
  roster.addEventListener('input', render)
  offerButton.onclick = () => submit(false)
  checkRosterButton.onclick = () => {
    if (round?.phase !== 'check-roster' || refreshFailed || disposed) return
    if (!client.current() || client.now() >= round.expires) { tick(); return }
    try { observe(client.checkRoster(round.id, roster.value.trim())) }
    catch { message = 'The roster couldn’t be matched. Use the original roster for this room.' }
    clearInputs()
    render()
  }
  retryButton.onclick = () => submit(true)
  function dismiss(): void {
    if (client.host && round && !closing) void requestEnd('close')
    else dispose()
  }
  closeButton.onclick = dismiss
  function minimise(): void {
    minimised = true
    clearInputs()
    dialog.close()
    dock.closeDetails()
    render()
    dock.resume.focus()
  }
  minimiseButton.onclick = () => {
    if (!client.host || !round || editing || ending || disposed) return
    if (!client.current()) { leaveContext(); return }
    minimise()
  }
  dock.resume.onclick = () => {
    if (!minimised || disposed) return
    if (!client.current()) { leaveContext(); return }
    minimised = false
    tick()
    render()
    dialog.showModal()
  }
  retryCloseButton.onclick = () => { if (ending) void requestEnd(ending) }
  if (multiple) for (const { id } of requestActions) {
    part('Pick' + id).onclick = () => {
      if (!round || editing || ending || disposed || refreshFailed) return
      if (!client.current() || client.now() >= round.expires) { tick(); return }
      // Switching choices is local. Even the first request needs an explicit
      // key selection and Count me in for this exact statement.
      try { observe(client.choose(round.id, id)) }
      catch { refreshFailed = true }
      render()
    }
  }

  function respond(action: 'write' | 'decline'): void {
    if (round?.phase !== 'verified') return
    if (!multiple) { void requestEnd(action); return }
    const { id, choice } = round
    if (!client.host || !choice || !round.ready?.includes(choice) || refreshFailed) return
    void edit('Checking the prompt…', async signal => {
      await client.handle(id, choice, signal)
      if (signal.aborted || disposed || !client.current() || round?.id !== id || client.now() >= round.expires) return
      observe(client.choose(id, choice))
      if (action === 'write') {
        minimise()
        client.compose(choice)
      }
    }, () => 'No confirmation yet. Check whether this request was handled before replying.')
  }
  writeButton.onclick = () => respond('write')
  declineButton.onclick = () => respond('decline')
  dialog.addEventListener('cancel', event => { event.preventDefault(); dismiss() })
  // Native close events can arrive after the keeper has already returned.
  dialog.addEventListener('close', () => { if (!minimised && !dialog.open) leaveContext() })
  window.addEventListener('pagehide', leaveContext)

  const timer = setInterval(tick, 1_000)
  document.body.append(dialog)
  render()
  dialog.showModal()
  tick()
  return leaveContext
}
