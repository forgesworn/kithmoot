import { describe, expect, it } from 'vitest'
import { RelayHandoverError } from '../../src/relay-pool.js'
import { NOBODY_TOLD, tellRoom } from './room-relay-handover.js'

const shared = 'wss://room.example/', silent = 'wss://silent.example/', mine = 'wss://mine.example/', added = 'wss://added.example/'

/** A send whose relays answer when the test says so. */
function send() {
  let confirm!: (url: string) => void, finish!: () => void, fail!: (error: unknown) => void
  const post = (onConfirmed: (url: string) => void) => {
    confirm = onConfirmed
    return new Promise<void>((resolve, reject) => { finish = resolve; fail = reject })
  }
  const handover = tellRoom(post, { shared: [shared, silent], before: [shared, silent, mine] })
  let told: string | undefined
  handover.told.then(() => { told = 'yes' }, (error: Error) => { told = error.message })
  return { ...handover, confirm: (url: string) => confirm(url), finish: () => finish(), fail: (error: unknown) => fail(error),
    state: async () => { await new Promise(resolve => setTimeout(resolve, 0)); return told } }
}

describe('telling a room about its new relays', () => {
  it('is done as soon as a relay every member reads has it, while a silent one is still being asked', async () => {
    const s = send()
    s.confirm(shared)
    expect(await s.state()).toBe('yes')
    s.fail(new RelayHandoverError([silent], [shared, added]))
    expect(await s.finished).toEqual([silent])
  })

  it('is not done when only the new relay, or one of this device’s own, has it', async () => {
    const s = send()
    s.confirm(added); s.confirm(mine)
    expect(await s.state()).toBeUndefined()
    s.confirm(shared)
    expect(await s.state()).toBe('yes')
    s.finish()
    expect(await s.finished).toEqual([])
  })

  it('says nobody was told when only the new relay ever confirmed', async () => {
    const s = send()
    s.confirm(added)
    s.fail(new RelayHandoverError([shared, silent, mine], [added]))
    expect(await s.state()).toBe(NOBODY_TOLD)
  })

  it('still counts a relay this room was using when none of the room’s own relays answers', async () => {
    const s = send()
    s.confirm(mine)
    expect(await s.state()).toBeUndefined()
    s.fail(new RelayHandoverError([shared, silent], [mine, added]))
    expect(await s.state()).toBe('yes')
    expect(await s.finished).toEqual([shared, silent])
  })

  it('passes on any other failure, and leaves none unhandled once the room has been told', async () => {
    const refused = send()
    refused.fail(new Error('no relay could be reached in time'))
    expect(await refused.state()).toBe('no relay could be reached in time')
    const left = send()
    left.confirm(shared)
    left.fail(new Error('Publication is no longer authorised.'))
    expect(await left.state()).toBe('yes')
  })
})
