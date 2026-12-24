import { describe, expect, it, vi } from 'vitest'
import { generateSecretKey, getPublicKey, verifyEvent, type Event } from 'nostr-tools/pure'
import { npubEncode } from 'nostr-tools/nip19'
import { unwrapEvent } from 'nostr-tools/nip17'
import type { AgentDiagnosticsInput } from './agent-diagnostics.js'
import { prepareSupportReport, SUPPORT_RECIPIENT, SUPPORT_RELAYS } from './support-report.js'

// Keep the real NIP-17 implementation. Substitute a local receiver at
// its boundary so the test can inspect the decrypted DM without a relay.
const local = vi.hoisted(() => ({ recipient: '', key: undefined as Uint8Array | undefined }))
vi.mock('nostr-tools/nip17', async original => {
  const real = await original<typeof import('nostr-tools/nip17')>()
  return { ...real, wrapEvent(key: Uint8Array, to: { publicKey: string }, text: string) {
    local.recipient = to.publicKey
    local.key = generateSecretKey()
    return real.wrapEvent(key, { publicKey: getPublicKey(local.key) }, text)
  } }
})

const privateValue = 'Alice private.example 192.0.2.1 https://example.invalid/?token=secret'
const input = (): AgentDiagnosticsInput => ({
  scope: 'call', app: { version: '0.1.285', platform: 'Desktop on macOS', uptimeSeconds: 123456, now: 1, online: true },
  account: { signedIn: true, pubkey: 'ab'.repeat(32) },
  room: { id: 'cd'.repeat(32), route: 'node', open: true, relays: [] },
  node: { host: privateValue, login: { stopped: true } },
  connections: [{
    remote: 'ef'.repeat(32), tier: privateValue, current: true, madeAt: 100, connection: 'connected', signalling: 'stable',
    ice: privateValue, gathering: 'complete', timeline: [privateValue], gathered: { relay: 1 }, errors: [], servers: [],
    stats: { inbound: [{ kind: 'video', recent: { framesReceived: 12, framesDecoded: 9, tileFrames: 0 } }], outbound: [] },
  }],
  recentProblems: [{ at: privateValue, message: privateValue }], checks: [{ stage: 'signalling', outcome: 'problem', code: privateValue }],
  callRelay: { spryHost: privateValue }, unavailable: [privateValue],
} as unknown as AgentDiagnosticsInput)

describe('support DM', () => {
  it('sends only the frozen preview to the pinned inbox using a fresh sender and no self copy', async () => {
    const source = input(), report = prepareSupportReport(source)
    source.connections.length = 0
    const sent: Event[] = []
    const open = vi.fn(() => ({ publishGuarded: async (event: Event) => { sent.push(event) }, close() {} }))
    expect(open).not.toHaveBeenCalled()
    await report.send(() => true, open)
    expect(local.recipient).toBe(SUPPORT_RECIPIENT)
    expect(npubEncode(SUPPORT_RECIPIENT)).toBe('npub1mgvlrnf5hm9yf0n5mf9nqmvarhvxkc6remu5ec3vf8r0txqkuk7su0e7q2')
    expect(open.mock.calls.map(args => (args as unknown as [string])[0])).toEqual(SUPPORT_RELAYS)
    expect(new Set(sent.map(e => e.id)).size).toBe(1)
    const event = sent[0]!
    expect(verifyEvent(event)).toBe(true)
    expect(event.kind).toBe(1059)
    expect(JSON.stringify(event)).not.toContain(report.reference)
    const dm = unwrapEvent(event, local.key!)
    expect(dm.kind).toBe(14)
    expect(dm.content).toBe(report.text)
    expect(dm.content).toContain('12/9/0')
    expect(dm.content).toContain('stopped=yes')
    expect(dm.content.split('\n').slice(1).join('\n')).not.toMatch(/Alice|example|secret|192\.0|abababab|cdcdcdcd|efefefef|123456/)
    await report.send(() => true, open)
    expect(new Set(sent.map(e => e.id)).size).toBe(1)
    await prepareSupportReport(input()).send(() => true, open)
    expect(unwrapEvent(sent.at(-1)!, local.key!).pubkey).not.toBe(dm.pubkey)
  })

  it('does not accept raw fields or leak call details into a device report', () => {
    const source = input()
    source.scope = 'device'
    source.app.version = source.app.platform = privateValue
    source.checks[0]!.stage = privateValue
    expect(prepareSupportReport(source).text).not.toMatch(/Alice|private|example|192\.0|Peer|stopped|relay=|12\/9/)
  })

  it('includes only the installed PWA release ID on the web', () => {
    const source = input()
    const id = '2026-12-20-release'
    vi.stubGlobal('__DIAGNOSTICS_VERSION__', id)
    try {
      for (const platform of ['Web', 'Web on Android']) {
        source.app.platform = platform
        source.app.version = id
        expect(prepareSupportReport(source).text).toContain(`${platform} ${id} · call`)
        source.app.version = '2026-12-20-secret-room'
        expect(prepareSupportReport(source).text).not.toContain('secret-room')
      }
    } finally { vi.unstubAllGlobals() }
  })

  it('retains call symptoms and active track counts without free-form codes or track labels', () => {
    const source = input()
    source.app.now = 141100
    source.checks.push({ stage: 'media', outcome: 'unknown', code: 'CALL_MEDIA_UNCONFIRMED' })
    source.checks.push({ stage: 'audio', outcome: 'unknown', code: 'CALL_PRIVATE_INFORMATION' })
    source.media = { localTracks: [
      { kind: 'video', readyState: 'live', enabled: true, muted: false },
      { kind: 'audio', readyState: 'live', enabled: false, muted: false },
      { kind: privateValue, readyState: 'live', enabled: true, muted: false },
    ] }
    const { text } = prepareSupportReport(source)
    expect(text).toContain('media unknown CALL_MEDIA_UNCONFIRMED')
    expect(text).toContain('age=141s')
    expect(text).toContain('Active local tracks audio=0 video=1')
    expect(text).not.toMatch(/Alice|PRIVATE_INFORMATION/)
  })

  it('says how a forwarded call stands, in fixed words and counts', () => {
    const source = input()
    source.call = { onCall: true, relayReady: true, forwarded: { phase: 'connected', trouble: privateValue, people: 6, unheard: 1, audiences: 3, failures: 0, keeping: true } } as unknown as AgentDiagnosticsInput['call']
    expect(prepareSupportReport(source).text).toContain('Forwarded call connected people=6 unheard=1 trouble=? joined=3 failed=0 keeping=yes')
    expect(prepareSupportReport(input()).text).not.toContain('Forwarded call')
  })

  it('does not offer a report after cancellation or claim success on refusal', async () => {
    const report = prepareSupportReport(input())
    const open = vi.fn(() => ({ publishGuarded: async () => { throw Error('blocked: refused') }, close() {} }))
    await expect(report.send(() => false, open)).rejects.toThrow()
    expect(open).not.toHaveBeenCalled()
    await expect(report.send(() => true, open)).rejects.toThrow()
  })
})
