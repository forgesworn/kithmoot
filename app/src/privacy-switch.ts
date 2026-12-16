/**
 * A setting a privacy dial step changes in place: a switch on the step
 * itself, never a button that opens another page.
 *
 * The contract is small on purpose. The caller owns every fact: on each
 * render it says whether the setting is on, as the caller knows it (a room's
 * signed state, a keeper's signed state), and where any change of it stands.
 * The dial keeps no flag of its own. Turning the switch calls the view's
 * `toggle(setting, to)`; the caller then renders `pending` until the fact
 * changes, after which `on` follows the new fact, or `failed` says what to do
 * next. Whoever cannot change it sees it `locked`, with one line saying who can.
 *
 * For a keeper room: `pending` from the admin's request until the keeper's
 * signed `ask-first-state` with a higher version arrives; `on` from that
 * state; `locked` for non-admins, and for an admin whose keeper cannot ask
 * first (`can` false), each with its own line.
 */
export interface StepSwitch {
  /** Which setting this is, handed back to `toggle`. */
  setting: 'askFirst'
  /** What the switch turns on, as its label. */
  label: string
  /** On, by the facts the caller holds now. */
  on: boolean
  /**
   * `ready`: this person can turn it. `pending`: a change is under way; the
   * switch shows where it is going (`to`) and cannot be turned meanwhile.
   * `failed`: the last change did not happen; `on` is still the facts, and it
   * can be tried again. `locked`: this person cannot change it.
   */
  status: 'ready' | 'pending' | 'failed' | 'locked'
  /** Where a pending change is going. */
  to?: boolean
  /** One plain line under the switch: what is happening (pending), what to
   *  do next (failed), or who can change it (locked). */
  note?: string
}

/** What the switch shows, from the facts alone. */
export interface StepSwitchView {
  checked: boolean
  /** This person cannot change it. */
  locked: boolean
  /** A change is under way: shown, and refused until it settles. */
  busy: boolean
  note: string
  /** The note reports a failure. */
  alert: boolean
}

export function stepSwitchView(toggle: StepSwitch): StepSwitchView {
  const busy = toggle.status === 'pending'
  return {
    checked: busy ? toggle.to ?? toggle.on : toggle.on,
    locked: toggle.status === 'locked',
    busy,
    note: toggle.note ?? (busy ? 'Changing…' : ''),
    alert: toggle.status === 'failed',
  }
}
