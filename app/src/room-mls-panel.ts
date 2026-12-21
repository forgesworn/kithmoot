import { verifyMlsMove } from '../../src/room-mls-move.js'
import type { DeviceStore } from './device-store.js'
import { applyMove, legacyChatHeld, storedMove, type MoveTarget } from './room-mls-move.js'

export type RoomMoveContext = {
  room: string; authority: string; account: string; name: string
  current(): boolean
  pending(): boolean
  allowed(member: string): boolean
  targets(): Promise<MoveTarget[]>
  open(session: string): boolean
  create(): void
  join(): void
  changed(): void
}

/** Keep the keeper code and the roster only while this exact review is open.
 * The clicks that open MLS always go through the normal foreground driver. */
export function showChatMove(store: DeviceStore, c: RoomMoveContext) {
  const dialog = document.createElement('dialog')
  dialog.className = 'profileSettings'
  dialog.setAttribute('aria-labelledby', 'mlsMoveHeading')
  dialog.innerHTML = `<div class="profileSettingsHeader"><h2 id="mlsMoveHeading">Move chat to MLS</h2><button type="button" id="moveClose">Close</button></div>
    <p id="moveIntro"></p>
    <p>Earlier messages and files stay in the original room. Calls and other channels keep their existing protection. New main chat uses the private group’s text composer. Files, polls and replies to earlier messages cannot move across.</p>
    <p>Each person must join the same private group, check the safety words and apply the keeper code on each device. Older devices can still write to the original room.</p>
    <div id="moveSetup"><button type="button" id="moveCreate">Create private group</button> <button type="button" id="moveJoin">Join private group</button></div>
    <p role="status" id="moveStatus">Checking this device and its groups…</p>
    <div id="moveReview" hidden>
      <label>Private group <select id="moveGroup"></select></label>
      <p id="moveMembers" dir="auto" style="overflow-wrap:anywhere"></p>
      <div id="moveCodeFields">
        <p>Check everyone listed. Give the room ID and destination below to the keeper privately. The keeper checks the destination on their own device before signing.</p>
        <label>Room ID <input readonly id="moveRoom" dir="ltr"/></label>
        <label>Destination <input readonly id="moveTarget" dir="ltr"/></label>
        <label>Signed keeper code <input id="moveCode" autocomplete="off" autocapitalize="off" spellcheck="false"/></label>
        <p>This permanently closes the original main chat composer on this device, even when Private groups is off. Keep a copy of the signed code for other devices.</p>
      </div>
      <button type="button" id="moveApply">Move chat on this device</button>
    </div>`
  const el = <T extends HTMLElement = HTMLElement>(name: string) => dialog.querySelector<T>('#move' + name)!
  const selected = el<HTMLSelectElement>('Group'), input = el<HTMLInputElement>('Code')
  const status = el('Status'), action = el<HTMLButtonElement>('Apply')
  const pinned = legacyChatHeld(store, c.room)
  const live = () => dialog.open && c.current() && document.visibilityState === 'visible'
  const hide = () => dialog.close()
  const check = () => { if (!live()) hide() }
  const clear = () => {
    input.value = ''
    document.removeEventListener('visibilitychange', check)
    window.removeEventListener('pagehide', hide)
    window.removeEventListener('hashchange', hide)
    dialog.remove()
  }
  dialog.onclose = clear
  document.addEventListener('visibilitychange', check)
  window.addEventListener('pagehide', hide)
  window.addEventListener('hashchange', hide)
  el('Close').onclick = hide
  el('Intro').textContent = pinned ? 'Chat has moved for ' + c.name + '.' : 'Move the main chat for ' + c.name + ' on this device.'
  el('Create').hidden = pinned
  el('Create').onclick = () => { if (live()) { hide(); c.create() } }
  el('Join').onclick = () => { if (live()) { hide(); c.join() } }
  document.body.append(dialog)
  dialog.showModal()
  const unavailable = 'No matching active membership. Check Private groups, your account and home connection. Then reopen this screen.'
  const fail = (message: string) => { el('Review').hidden = true; status.textContent = message }
  void c.targets().then(targets => {
    if (!live()) return hide()
    const expected = storedMove(store, c.room, c.authority)
    const choices = targets.filter(t => (!pinned || t.target === expected) && t.members.every(c.allowed))
    if (!choices.length) return fail(unavailable)
    for (const t of choices) selected.add(new Option(t.name + ' · ' + t.target.slice(0, 12), t.target))
    const review = () => {
      const t = choices.find(x => x.target === selected.value)
      if (!t) return fail(unavailable)
      input.value = ''
      el<HTMLInputElement>('Room').value = c.room
      el<HTMLInputElement>('Target').value = t.target
      el('Members').textContent = 'Group members (' + t.members.length + ', devices ' + t.leaves.length + ') · ' + t.members.map(m => m === c.account ? 'You' : m).join(', ')
      status.textContent = pinned ? 'The group matches this room’s signed destination.' : 'Check the group and its members before moving.'
      el('CodeFields').hidden = pinned
      action.textContent = pinned ? 'Open MLS chat' : 'Move chat on this device'
      action.disabled = false
      el('Review').hidden = false
    }
    selected.onchange = review
    review()
    action.onclick = async () => {
      if (!live()) return hide()
      const before = choices.find(x => x.target === selected.value)
      if (!before) return fail(unavailable)
      const code = input.value.trim()
      if (!pinned && verifyMlsMove(c.room, c.authority, code) !== before.target) {
        status.textContent = 'The keeper code does not match this room and private group.'
        return
      }
      selected.disabled = input.disabled = action.disabled = true
      try {
        const fresh = (await c.targets()).find(t => t.target === before.target)
        if (!live()) return hide()
        if (!fresh || fresh.session !== before.session || !fresh.members.every(c.allowed) ||
            fresh.leaves.join() !== before.leaves.join() || fresh.members.join() !== before.members.join()) return fail('Membership changed. Review the group again.')
        if (pinned) {
          if (storedMove(store, c.room, c.authority) !== fresh.target) return fail(unavailable)
        } else {
          if (c.pending()) return fail('Finish pending sends and save or clear your draft first.')
          if (!navigator.locks) return fail('This browser cannot safely save the move. Use a browser with Web Locks.')
          await navigator.locks.request('kithmoot-move-' + c.room, { ifAvailable: true }, lock => {
            if (!lock || !live() || c.pending()) throw Error()
            applyMove(store, c.room, c.authority, code, fresh.target)
          })
          c.changed()
        }
        if (!live()) return hide()
        if (!c.open(fresh.session)) return fail(unavailable)
        hide()
      } catch { fail('Could not confirm the move. Check the room and device storage before retrying.') }
    }
  }).catch(() => fail(unavailable))
  return hide
}
