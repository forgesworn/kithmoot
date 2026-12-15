import { describe, expect, it } from 'vitest'
import { stepSwitchView, type StepSwitch } from './privacy-switch.js'

const base: StepSwitch = { setting: 'askFirst', label: 'Ask before letting people in', on: false, status: 'ready' }

describe('a switch on a privacy dial step shows the facts it is given', () => {
  it('ready: shows on or off and can be turned, with nothing to explain', () => {
    expect(stepSwitchView(base)).toEqual({ checked: false, locked: false, busy: false, note: '', alert: false })
    expect(stepSwitchView({ ...base, on: true }).checked).toBe(true)
  })

  it('pending: shows where it is going, cannot be turned again, and says it is changing', () => {
    const view = stepSwitchView({ ...base, status: 'pending', to: true })
    expect(view).toMatchObject({ checked: true, busy: true, locked: false, alert: false })
    expect(view.note).toBe('Changing…')
    expect(stepSwitchView({ ...base, on: true, status: 'pending', to: false, note: 'Telling the room…' })).toMatchObject({ checked: false, note: 'Telling the room…' })
  })

  it('failed: shows the facts as they stand, can be tried again, and says what to do next', () => {
    const view = stepSwitchView({ ...base, status: 'failed', note: 'Check your connection, then try again.' })
    expect(view).toEqual({ checked: false, locked: false, busy: false, note: 'Check your connection, then try again.', alert: true })
  })

  it('locked: read-only, with one plain line saying who can change it', () => {
    const view = stepSwitchView({ ...base, on: true, status: 'locked', note: 'Only the person who made this room can change this.' })
    expect(view).toEqual({ checked: true, locked: true, busy: false, note: 'Only the person who made this room can change this.', alert: false })
  })

  it('never keeps a flag of its own: the same facts always give the same view', () => {
    const facts: StepSwitch = { ...base, on: true, status: 'pending', to: false }
    expect(stepSwitchView(facts)).toEqual(stepSwitchView({ ...facts }))
    // Pending without a destination falls back to the facts.
    expect(stepSwitchView({ ...base, on: true, status: 'pending' }).checked).toBe(true)
  })
})
