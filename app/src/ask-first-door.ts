import type { StepSwitch } from './privacy-switch.js'

/**
 * Whether a room made in a browser asks before letting people in, and the
 * switch its privacy dial shows for it, from facts the app holds.
 *
 * A room "knocks" once its link is the version 8 kind, which carries no key
 * and hands out no delegation: only the device holding the room's own key
 * answers it. The first turn of the switch changes the room to that, for
 * good. After that the switch only decides whether that device asks its
 * owner before letting somebody in, and the room's signed `ask-first-state`
 * says which, so every member's app shows the same. A room that knocks and
 * whose state has not been heard asks: that is what every such room did
 * before the switch existed.
 */

export const ASK_FIRST_LABEL = 'Ask before letting people in'
export const ONLY_MAKER_CAN = 'Only the person who made this room can change this.'

export interface AskFirstFacts {
  /** The room's link knocks (version 8). */
  knocks: boolean
  /** The newest signed state heard for the room, if any. */
  state?: { on: boolean }
}

export interface AskFirstSwitchFacts extends AskFirstFacts {
  /** This device holds the room's own key. */
  maker: boolean
  /** A room whose link lets people in can be changed here, now. */
  convertible: boolean
  /** A change this device started for the room on screen, and how it ended. */
  change?: { to: boolean; failed?: string }
}

export function askFirstOn({ knocks, state }: AskFirstFacts): boolean {
  return knocks && (state?.on ?? true)
}

/** The version of the next signed state: the time, or one past the last. */
export function nextAskFirstVersion(previous: number | undefined, now: number): number {
  return previous === undefined ? now : Math.max(now, previous + 1)
}

/** The switch, or undefined for a maker whose room cannot change here (it
 *  keeps the way that can, such as moving the room to a node). */
export function askFirstSwitch(facts: AskFirstSwitchFacts): StepSwitch | undefined {
  const on = askFirstOn(facts)
  const base = { setting: 'askFirst' as const, label: ASK_FIRST_LABEL, on }
  if (!facts.maker) return { ...base, status: 'locked', note: ONLY_MAKER_CAN }
  if (!facts.knocks && !facts.convertible) return undefined
  const change = facts.change
  if (change?.failed !== undefined) return { ...base, status: 'failed', note: change.failed }
  if (change) return { ...base, status: 'pending', to: change.to }
  return { ...base, status: 'ready' }
}
