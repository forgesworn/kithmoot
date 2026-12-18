// Applying a ready web update without being asked, only when nothing can be
// lost. The decisions live here, away from the page, so each blocker can be
// tested: `automaticBlockReason` says whether anything is in the way,
// `createAutoApply` runs the countdown, the snooze, the soak and the one
// attempt per release. updates.ts does the page work; main.ts supplies the
// facts.
//
// What this never does: run a blocker's own action (leave a call, discard a
// draft), reload a tab other than the one that counted down, or apply a
// release the build did not mark `applyWhenIdle` and that is not yet a day old.

export const COUNTDOWN_SECONDS = 20
/** Cancel holds the countdown off for this long, in every tab. */
export const SNOOZE_MS = 60 * 60_000
/** Nothing typed, clicked, touched or scrolled for this long. */
export const QUIET_MS = 60_000
/** A release this young is offered with the notice only. */
export const SOAK_MS = 24 * 60 * 60_000
/** After another tab turns the offer down, ask again no sooner than this. */
export const RETRY_AFTER_REFUSAL_MS = 60_000

/** What the page knows, as plain facts. */
export interface AutomaticFacts {
  /** The reason the manual gate gives, if it gives one (unsent work, board edits, a call, an action under way, a room being deleted). */
  manualBlock: string | undefined
  /** A call recording running, or one finished and not yet saved. */
  recording: boolean
  /** A voice note being recorded or waiting to be sent. */
  voiceNote: boolean
  /** A call ringing, in this room or a saved one. */
  ringing: boolean
  /** Any modal dialog open. */
  modalOpen: boolean
  /** A sign-in under way. */
  signInBusy: boolean
  /** A room or call join under way. */
  joinBusy: boolean
  /** The focus is in something a person types into. */
  editableFocused: boolean
  /** Milliseconds since the last key, click, touch or scroll. */
  msSinceInput: number
  /** A non-empty draft in any room, saved to the device or not. */
  draftAnywhere: boolean
  /** Whether a reload brings the account back with no input: false for a pasted key, whose secret is gone on reload. */
  identityRestores: boolean
  /** A remote signer is in use and has not answered lately. */
  signerSilent: boolean
  /** A room is open, and whether reopening it after a reload is automatic. */
  roomOpen: boolean
  roomReopens: boolean
}

/** Why an automatic update must wait, or undefined when nothing is in the way. */
export function automaticBlockReason(f: AutomaticFacts): string | undefined {
  if (f.manualBlock) return f.manualBlock
  if (f.recording) return 'a recording is running or not yet saved'
  if (f.voiceNote) return 'a voice note is being made'
  if (f.ringing) return 'a call is ringing'
  if (f.modalOpen) return 'a dialog is open'
  if (f.signInBusy) return 'a sign-in is under way'
  if (f.joinBusy) return 'a join is under way'
  if (f.editableFocused) return 'a text field has the focus'
  if (!(f.msSinceInput >= QUIET_MS)) return 'there was input in the last minute'
  if (f.draftAnywhere) return 'a draft is not empty'
  if (!f.identityRestores) return 'a reload would sign this account out'
  if (f.signerSilent) return 'the remote signer has not answered lately'
  if (f.roomOpen && !f.roomReopens) return 'this room would not reopen by itself'
  return undefined
}

/** While counting, what stops it outright: everything except input, which only pauses it. */
export function countdownBlockReason(f: AutomaticFacts): string | undefined {
  return automaticBlockReason({ ...f, msSinceInput: Number.POSITIVE_INFINITY, editableFocused: false })
}

/** The person is at the keyboard or the pointer right now: the countdown holds, with Cancel still there. */
export const INPUT_PAUSE_MS = 2_000
export function inputActive(f: AutomaticFacts): boolean {
  return f.editableFocused || !(f.msSinceInput >= INPUT_PAUSE_MS)
}

const BUILD_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?Z$/

/** A build time as a full UTC timestamp, in milliseconds; anything else is undefined. */
export function parseBuildTime(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const parts = BUILD_TIME.exec(value)
  if (!parts) return undefined
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) return undefined
  const date = new Date(ms)
  const [year, month, day, hour, minute, second] = parts.slice(1).map(Number)
  return date.getUTCFullYear() === year && date.getUTCMonth() + 1 === month && date.getUTCDate() === day
    && date.getUTCHours() === hour && date.getUTCMinutes() === minute && date.getUTCSeconds() === second ? ms : undefined
}

/** What the waiting worker says about itself. Only `applyWhenIdle === true` counts as on. */
export interface UpdatePolicy { applyWhenIdle: boolean; builtAtMs: number | undefined }

export function readPolicy(value: unknown): UpdatePolicy | undefined {
  if (!value || typeof value !== 'object') return undefined
  const { applyWhenIdle, builtAt } = value as { applyWhenIdle?: unknown; builtAt?: unknown }
  return { applyWhenIdle: applyWhenIdle === true, builtAtMs: parseBuildTime(builtAt) }
}

/** Whether this release may be applied without being asked, now. */
export function mayApplyAutomatically(policy: UpdatePolicy | undefined, now: number, soakMs = SOAK_MS): boolean {
  return !!policy && policy.applyWhenIdle && policy.builtAtMs !== undefined && policy.builtAtMs <= now && now - policy.builtAtMs >= soakMs
}

export type CountdownView =
  | { kind: 'off' }
  | { kind: 'counting'; seconds: number; paused: boolean }
  | { kind: 'applying' }

export interface AutoApplyOptions {
  /** What the waiting worker says; asked once per waiting worker. */
  policy: () => Promise<UpdatePolicy | undefined>
  /** `automaticBlockReason` over the facts as they are now: needed to start, and again just before activating. */
  block: () => string | undefined
  /** `countdownBlockReason`: what stops a countdown that is under way. */
  blockWhileCounting: () => string | undefined
  /** `inputActive`: input holds a countdown, it does not end it. */
  inputPause: () => boolean
  /** Asked before a countdown starts, where something outside the page can already say no. 'later' tries again in a minute; 'never' leaves this release on the notice. */
  preflight?: () => Promise<'ok' | 'later' | 'never'>
  /** Whether a remote signer, if one is in use, answers right now. True when none is. */
  signerAnswers: () => Promise<boolean>
  /** Asks every window to confirm it is idle and not snoozed; activates the waiting worker only if all do. True once activated. */
  activateIfAllIdle: () => Promise<boolean>
  /** Reloads this page into the new release (the same path as "Update now"). */
  reload: () => void | Promise<void>
  render: (view: CountdownView) => void
  visible: () => boolean
  /** Origin-wide: the same value in every tab. */
  snooze: { get(): number; set(until: number): void }
  now?: () => number
  setTimeoutFn?: (callback: () => void, ms: number) => unknown
  clearTimeoutFn?: (handle: unknown) => void
}

export interface AutoApply {
  /** An update is waiting. `key` names it, so one release gets one attempt per launch. */
  ready(key: string): void
  /** Look again: call on a timer and when the page's state changes. */
  consider(): void
  /** The person pressed Cancel: hold off for an hour, in every tab. */
  cancel(): void
  /** The person pressed Update now: stop counting, snooze nothing. */
  halt(): void
  /** Whether this tab's own idle answer is a yes for another tab's probe. */
  idleForProbe(): { idle: boolean; snoozed: boolean }
  /** The countdown or the attempt is under way. */
  readonly busy: boolean
}

export function createAutoApply(options: AutoApplyOptions): AutoApply {
  const now = options.now ?? Date.now
  const setTimer = options.setTimeoutFn ?? ((callback, ms) => setTimeout(callback, ms))
  const clearTimer = options.clearTimeoutFn ?? (handle => clearTimeout(handle as ReturnType<typeof setTimeout>))
  let key: string | undefined
  let attempted: string | undefined
  let policy: UpdatePolicy | undefined
  let policyFor: string | undefined
  let policyAsked = false
  let preflighting = false
  let notBefore = 0
  let state: 'waiting' | 'counting' | 'applying' = 'waiting'
  let seconds = 0
  let timer: unknown
  let generation = 0

  const stop = (view: CountdownView = { kind: 'off' }) => {
    generation++
    if (timer !== undefined) clearTimer(timer)
    timer = undefined
    if (state !== 'waiting') { state = 'waiting'; options.render(view) }
  }

  const finish = async (mine: number) => {
    state = 'applying'
    options.render({ kind: 'applying' })
    const abandon = (retryMs = 0) => { if (mine === generation) { notBefore = now() + retryMs; stop() } }
    // Idle is looked at again right before activation, not only when the countdown began.
    if (options.block()) return abandon()
    let answered = false
    try { answered = await options.signerAnswers() } catch { /* silent signer */ }
    if (mine !== generation) return
    if (!answered || options.block()) return abandon(RETRY_AFTER_REFUSAL_MS)
    // A refusal by another tab is not an attempt: it is asked again later.
    // An activation or reload that fails is: that release gets the notice
    // only for the rest of this launch.
    let activated = false
    try { activated = await options.activateIfAllIdle() } catch { attempted = key; return abandon() }
    if (mine !== generation) return
    if (!activated) return abandon(RETRY_AFTER_REFUSAL_MS)
    attempted = key
    try { await options.reload() } catch { abandon() }
  }

  const tick = (mine: number) => {
    timer = undefined
    if (mine !== generation || state !== 'counting') return
    if (options.blockWhileCounting()) return stop()
    // Input holds the count where it is. Cancel stays on screen.
    const paused = options.inputPause()
    if (!paused) seconds -= 1
    if (seconds <= 0) { void finish(mine); return }
    options.render({ kind: 'counting', seconds, paused })
    timer = setTimer(() => tick(mine), 1000)
  }

  const begin = () => {
    state = 'counting'
    seconds = COUNTDOWN_SECONDS
    const mine = ++generation
    options.render({ kind: 'counting', seconds, paused: false })
    timer = setTimer(() => tick(mine), 1000)
  }

  const consider = () => {
    if (key === undefined || state !== 'waiting' || attempted === key) return
    if (now() < notBefore || now() < options.snooze.get() || !options.visible()) return
    if (policyFor !== key) {
      if (policyAsked) return
      policyAsked = true
      const asking = key
      void options.policy().then(value => {
        if (key !== asking) return
        policy = value; policyFor = asking; policyAsked = false
        consider()
      }, () => { policyAsked = false; notBefore = now() + RETRY_AFTER_REFUSAL_MS })
      return
    }
    if (!mayApplyAutomatically(policy, now())) return
    if (options.block()) return
    if (!options.preflight) { begin(); return }
    if (preflighting) return
    preflighting = true
    const asking = key
    void options.preflight().then(answer => {
      preflighting = false
      if (key !== asking || state !== 'waiting' || attempted === asking) return
      if (answer === 'never') { attempted = asking; return }
      if (answer === 'ok' && !options.block()) begin()
      else notBefore = now() + RETRY_AFTER_REFUSAL_MS
    }, () => { preflighting = false; notBefore = now() + RETRY_AFTER_REFUSAL_MS })
  }

  return {
    ready(next) {
      if (key === next) return
      stop()
      key = next
      policy = undefined; policyFor = undefined; policyAsked = false
      notBefore = 0
    },
    consider,
    cancel() {
      options.snooze.set(now() + SNOOZE_MS)
      stop()
    },
    halt() { stop() },
    idleForProbe() {
      return { idle: options.block() === undefined, snoozed: now() < options.snooze.get() }
    },
    get busy() { return state !== 'waiting' },
  }
}

/** The one-hour snooze, shared by every tab of the origin through storage;
 *  without storage it lasts for this tab only. */
export function snoozeStore(storage: Pick<Storage, 'getItem' | 'setItem'> | undefined, key = 'kithmoot.update-snooze'): { get(): number; set(until: number): void } {
  let local = 0
  return {
    get() {
      let stored = 0
      try { stored = Number(storage?.getItem(key)) } catch { /* no storage */ }
      return Math.max(local, Number.isFinite(stored) ? stored : 0)
    },
    set(until) {
      local = until
      try { storage?.setItem(key, String(until)) } catch { /* this tab still holds it */ }
    },
  }
}
