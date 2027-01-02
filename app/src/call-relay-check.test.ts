import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CALL_RELAY_CHECK_FAILED, checkCallRelay } from './call-relay-check.js'

class Channel {
  onopen?: () => void
  onmessage?: (event: { data: string }) => void
  other?: Channel
  send(data: string) { this.other?.onmessage?.({ data }) }
  close() {}
}

function selectedRelayStats(pair: Record<string, unknown> = {}, selectedCandidatePairId = 'pair') {
  return new Map<string, Record<string, unknown>>([
    ['transport', { type: 'transport', selectedCandidatePairId }],
    ['pair', { id: 'pair', type: 'candidate-pair', state: 'succeeded', nominated: true, bytesReceived: 64,
      localCandidateId: 'local', remoteCandidateId: 'remote', ...pair }],
    ['local', { candidateType: 'relay' }],
    ['remote', { candidateType: 'relay' }],
  ])
}

class Connection {
  static instances: Connection[] = []
  static reports: ReturnType<typeof selectedRelayStats>[] = []
  static relayed = true
  static connect = true
  static rejectCandidate = false
  // Candidate gathering deliberately never completes. The successful pair
  // must be usable while an unrelated interface is still probing.
  iceGatheringState = 'gathering'
  signalingState = 'stable'
  remoteDescription?: { type: string }
  localDescription?: { type: string }
  onicecandidate: ((event: { candidate: object }) => void) | null = null
  ondatachannel?: (event: { channel: Channel }) => void
  channel?: Channel
  candidates = 0
  closed = false
  constructor() { Connection.instances.push(this) }
  addEventListener() {}
  removeEventListener() {}
  createDataChannel() { return this.channel = new Channel() }
  async createOffer() { return { type: 'offer' } }
  async createAnswer() { return { type: 'answer' } }
  async setLocalDescription(description: { type: string }) {
    this.localDescription = description
    this.onicecandidate?.({ candidate: {} })
  }
  async setRemoteDescription(description: { type: string }) {
    this.remoteDescription = description
    if (description.type === 'answer' && Connection.connect) {
      const [a, b] = Connection.instances
      const remote = new Channel()
      a.channel!.other = remote; remote.other = a.channel
      b.ondatachannel?.({ channel: remote })
      queueMicrotask(() => a.channel!.onopen?.())
    }
  }
  async addIceCandidate() {
    if (Connection.rejectCandidate) throw new Error('private provider diagnostic')
    this.candidates++
  }
  async getStats() {
    const report = Connection.reports[Connection.instances.indexOf(this)]
    if (report) return report
    const fallback = selectedRelayStats()
    fallback.delete('transport')
    fallback.set('local', { candidateType: Connection.relayed ? 'relay' : 'host' })
    return fallback
  }
  close() { this.closed = true }
}

const relay = { urls: ['turn:relay.example:3478?transport=udp'], username: 'fixture', credential: 'fixture-password' }
beforeEach(() => {
  Connection.instances = []; Connection.relayed = true; Connection.connect = true; Connection.rejectCandidate = false
  Connection.reports = []
  vi.stubGlobal('RTCPeerConnection', Connection)
})
afterEach(() => vi.unstubAllGlobals())

describe('call relay path check', () => {
  it('exchanges queued candidates and proves data before gathering completes', async () => {
    await expect(checkCallRelay(relay, new AbortController().signal, 1000)).resolves.toBeUndefined()
    expect(Connection.instances.map(pc => pc.candidates)).toEqual([1, 1])
    expect(Connection.instances.every(pc => pc.closed && pc.onicecandidate === null)).toBe(true)
  })
  it('sends another echo when ICE selected a fresh pair during the first exchange', async () => {
    const fresh = selectedRelayStats({ bytesReceived: 0 })
    fresh.set('old', { ...fresh.get('pair'), id: 'old', bytesReceived: 2048, nominated: false, state: 'waiting' })
    Connection.reports = [fresh, selectedRelayStats()]
    const send = Channel.prototype.send
    let exchanges = 0
    const spy = vi.spyOn(Channel.prototype, 'send').mockImplementation(function (this: Channel, data: string) {
      if (Connection.instances[0]?.channel === this && ++exchanges === 2) fresh.get('pair')!.bytesReceived = 64
      send.call(this, data)
    })
    try {
      await expect(checkCallRelay(relay, new AbortController().signal, 2000)).resolves.toBeUndefined()
      expect(exchanges).toBe(2)
      expect(Connection.instances.every(pc => pc.closed)).toBe(true)
    } finally { spy.mockRestore() }
  })
  it('rejects a working data channel if the selected path is direct', async () => {
    Connection.relayed = false
    await expect(checkCallRelay(relay, new AbortController().signal, 1000)).rejects.toThrow(CALL_RELAY_CHECK_FAILED)
    expect(Connection.instances.every(pc => pc.closed)).toBe(true)
  })
  it.each([{ nominated: false }, { state: 'in-progress' }])('accepts the selected relay after an echo with %j', async pair => {
    Connection.reports = [selectedRelayStats(pair), selectedRelayStats()]
    await expect(checkCallRelay(relay, new AbortController().signal, 1000)).resolves.toBeUndefined()
  })
  it('accepts an explicit selection in a legacy report', async () => {
    const report = selectedRelayStats({ selected: true, nominated: false })
    report.delete('transport')
    Connection.reports = [report, selectedRelayStats()]
    await expect(checkCallRelay(relay, new AbortController().signal, 1000)).resolves.toBeUndefined()
  })
  it('checks the selected path even when a nominated backup uses a relay', async () => {
    const report = selectedRelayStats({ remoteCandidateId: 'host' })
    report.set('host', { candidateType: 'host' })
    report.set('backup', { ...report.get('pair'), id: 'backup', remoteCandidateId: 'remote' })
    Connection.reports = [selectedRelayStats(), report]
    await expect(checkCallRelay(relay, new AbortController().signal, 1000)).rejects.toThrow(CALL_RELAY_CHECK_FAILED)
  })
  it.each([
    ['missing', selectedRelayStats({}, 'absent')],
    ['failed', selectedRelayStats({ state: 'failed' })],
    ['missing received traffic', selectedRelayStats({ bytesReceived: 0 })],
  ] as const)('rejects an answering peer whose selected path is %s', async (_name, report) => {
    Connection.reports = [selectedRelayStats(), report]
    await expect(checkCallRelay(relay, new AbortController().signal, 1000)).rejects.toThrow(CALL_RELAY_CHECK_FAILED)
  })
  it('cancels an unfinished attempt and closes both temporary peers', async () => {
    Connection.connect = false
    const controller = new AbortController()
    const check = checkCallRelay(relay, controller.signal, 1000)
    controller.abort()
    await expect(check).rejects.toThrow(CALL_RELAY_CHECK_FAILED)
    expect(Connection.instances).toHaveLength(2)
    expect(Connection.instances.every(pc => pc.closed && pc.onicecandidate === null)).toBe(true)
  })
  it('bounds candidate failures without disclosing the provider error', async () => {
    Connection.rejectCandidate = true
    await expect(checkCallRelay(relay, new AbortController().signal, 1000)).rejects.toThrow(CALL_RELAY_CHECK_FAILED)
    expect(Connection.instances.every(pc => pc.closed)).toBe(true)
  })
})
