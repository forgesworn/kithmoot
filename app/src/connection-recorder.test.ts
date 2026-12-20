import { expect, it } from 'vitest'
import { diagnosticConnections, recordConnection } from './connection-recorder.js'

it('keeps live peers beyond the ring and limits history to this session and three per device', () => {
  const session = new Set<string>()
  const make = (remote: string, owner = session) => {
    const pc = new EventTarget() as RTCPeerConnection
    recordConnection(pc, { remote, session: owner })
    return pc
  }
  const video = make('camera')
  for (let i = 0; i < 26; i++) make('retry')
  const latest = make('retry')
  make('other')
  const foreign = make('another room', new Set())
  const selected = diagnosticConnections(new Set([video, latest, foreign]), session)
  expect(selected.map(record => record.remote)).toEqual(['camera', 'retry', 'retry', 'retry', 'retry', 'other'])
  expect(selected.some(record => record.pc.deref() === latest)).toBe(true)
  const many = new Set(Array.from({ length: 15 }, (_, i) => make(String(i))))
  expect(diagnosticConnections(many, session)).toHaveLength(15)
})
