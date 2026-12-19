import { appendFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'

type Media = { peer: number; frames: number; energy: number; sinkTime: number }
type Step = 'create' | 'join' | 'reload' | 'gallery' | 'ready' | 'advancing' | 'logins' | 'chat' | 'issuer' | 'close'

// Write before potentially blocking operations. A test timeout can close all
// three pages before the catch block can read any of their state.
export function guestProgress(file: string) {
  const start = performance.now()
  return (step: Step, cycle: number, guest: number, rows?: Media[], passing?: number) => {
    const count = (matches: (row: Media) => boolean) => new Set(rows?.filter(matches).map(row => row.peer)).size
    // Never serialise the rows themselves. In particular the stream epochs,
    // browser errors, names, addresses and login details do not belong in CI.
    const entry = { ms: Math.round(performance.now() - start), step, cycle, guest,
      ...(rows && { connected: count(() => true), video: count(row => row.frames > 5),
        audio: count(row => row.energy > 0), playing: count(row => row.sinkTime > 0), passing }) }
    appendFileSync(file, JSON.stringify(entry) + '\n')
  }
}
