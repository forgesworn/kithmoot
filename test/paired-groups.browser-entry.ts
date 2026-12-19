import { bytesToHex } from '@noble/hashes/utils.js'
import { npubEncode } from 'nostr-tools/nip19'
import { readAdminInvitationContext } from '../src/vmls/admin-invitation.js'
import { loadAdminInvitationEngine } from '../app/src/mls-admin-invitation-engine.js'
import { BrowserMlsDeliveryDriver, type DeliveryPort } from '../app/src/mls-delivery-driver.js'
import { groupReading } from '../app/src/mls-delivery-port.js'
import { groupScreens } from '../app/src/mls-groups-ui.js'
import { PrivateGroupsStore } from '../app/src/private-groups/store.js'
import { openPaired } from '../app/src/private-groups/paired.js'
import { invitationFixture } from './mls-invitation-fixture.js'

// Synthetic transport, root approvals, clipboard and time between delivery
// rounds. Both devices use the product room, vault and transfer operations.
const active = (result: any) => {
  if (result?.state !== 'active') throw Error('Room operation refused: ' + (result?.reason ?? result?.state))
  return result.value
}
const done = <T>(value: T) => ({ state: 'done' as const, value })
export async function pairedJourney(inviting: boolean, refuseReceipt = false, switchOff = false) {
  const f = await invitationFixture('InvitationAdmins2', undefined, { safetyWords: 'manual' })
  const wasm = await loadAdminInvitationEngine()
  const a = 'alice', b = 'bob', now = () => Math.floor(Date.now() / 1000)
  active(await f.create(a))
  const session = f.metadata(a).session
  let saved = '', adds = 0, registrations = 0, decisions = 0
  let release: (() => void) | undefined
  let welcome: any, pending: any[] = []
  const failures: string[] = []
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (s: string) => { saved = s } } })
  if (refuseReceipt) f.setNodeRegistrationReceipt(false)
  async function client(name: 'alice' | 'bob') {
    const key = f.metadata(name).persona
    let tick: (() => void) | undefined
    const port: DeliveryPort = {
      device: async () => done({ state: 'ready', credentialExpiresAt: now() + 30 * 86400 }),
      groups: async () => done(f.metadata(name).session ? [groupReading(active(await f.read(name)))!] : []),
      round: async () => done({ state: 'done', complete: true, processed: 0, limited: false, stalled: false, records: {} }),
      renew: async () => ({ state: 'busy' }), invalidate: async () => {},
      async send(id, text) {
        if (id !== f.metadata(name).session) throw Error('Wrong send target')
        const sent = active(await f.send(name, text))
        pending = sent.outbound
        return done({ state: 'sent', operation: sent.operation, records: pending.map(slot => bytesToHex(slot.recordId)) })
      },
      deriveWords: async (_s, t, id) => {
        const reading = active(await f.deriveTransferredWords(name, t, id))
        return done({ state: 'ready', say: reading.say })
      },
      decideWords: async (_s, decision, id) => {
        const value = active(await f.words(name, decision, id))
        decisions++
        return done({ state: value.state })
      },
      invitation: async (route, op) => {
        if (route !== 'home') throw Error('Unknown route')
        try {
          switch (op.type) {
            case 'join-target': return done({ state: 'active', value: { target: { ...f.metadata(name), leafHome: f.box } } })
            case 'issue': return done(await f.issue(a, b, op.target))
            case 'accept': {
              const signedContext = readAdminInvitationContext(wasm.inspectAdminInvitation(BigInt(now()), op.authorization).contextBytes)
              const result = active(await f.accept(b, a, op.authorization, { name: op.name, expectedInviterPersona: op.expectedInviterPersona }))
              return done({ state: 'active', value: { ...result, signedContext } })
            }
            case 'record': return done(await f.record(a, op.authorization, op.envelope))
            case 'registration-request': return done(await f.registrationRequest(a, op.authorization, op.envelope))
            case 'register-package': {
              registrations++
              const registered = await f.keeperRegister(op.request)
              if (switchOff) await new Promise<void>(resolve => { release = resolve })
              return done(registered.state === 'ok' ? { state: 'active', value: registered.value } : { state: 'refused' })
            }
            case 'add': {
              adds++
              const result = await f.addReceipt(a, op.authorization, op.envelope, op.receipt)
              const commit = await f.commit(a, active(result))
              if (commit.welcomes.length !== 1) throw Error('No Welcome')
              welcome = commit.welcomes[0]
              return done(result)
            }
            default: throw Error('Unexpected action')
          }
        } catch (error) { failures.push(op.type); throw error }
      },
    }
    let enabled = true
    const driver = new BrowserMlsDeliveryDriver(port, {
      visible: () => true, signedIn: () => true, switchOn: () => enabled, token: () => key, quiet: () => false,
    }, { now: Date.now, setTimeout(run) { tick = run; return 1 }, clearTimeout() { tick = undefined } })
    const ui = groupScreens(driver, {
      routes: async () => done([{ routeId: 'home', eventUrl: 'unused' }]),
      create: async () => ({ state: 'interrupted' }),
    }, { current: () => key, contact: () => undefined })
    const store = new PrivateGroupsStore(ui)
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error('No witnessed groups event')), 5000)
      const off = store.subscribe(event => {
        if (event?.type === 'groups' && store.snapshot.device.state === 'ready') { clearTimeout(timeout); off(); resolve() }
      })
      tick?.()
    })
    return { driver: ui, store, key, disable() { enabled = false; driver.recheck() } }
  }
  const alice = await client(a), bob = await client(b)
  const local = inviting ? alice : bob, peer = inviting ? bob : alice
  const exchange = peer.driver.exchange('home')!
  const code = inviting ? await exchange.joinCode() : undefined
  const unexpected = () => { throw Error('Unexpected setup') }
  openPaired({ driver: local.driver, store: local.store, go: { openSetup: unexpected }, deps: {
    openSignIn: unexpected,
    signedIn: () => true, accountKey: () => local.key, announce: () => {},
    matchContact: (key: string) => key === peer.key ? { kind: 'exact', name: 'Friend' } : { kind: 'none' },
  } }, inviting ? { kind: 'invite', session } : { kind: 'join' }, () => {})
  const get = () => {
    const leg = exchange.checkPaste(saved, inviting ? 'invitation' : saved.includes('PG1:join-code:') ? 'join-code' : 'reply')
    if (!leg.ok) throw Error('Invalid clipboard transfer')
    saved = ''
    return leg.text
  }
  const paste = (text: string) => {
    const el = document.querySelector<HTMLTextAreaElement>('[data-pg-sheet="receive"] textarea')!
    el.value = text; el.dispatchEvent(new Event('input'))
  }
  let incoming = ''
  return {
    fillKey() {
      const inputs = document.querySelectorAll<HTMLInputElement>('.pgFlow input')
      const input = inputs[inputs.length - 1]
      input.value = npubEncode(peer.key); input.dispatchEvent(new Event('input'))
    },
    pasteJoin() { paste(code!.text) },
    async prepareOther() {
      const leg = inviting ? await exchange.accept(get(), alice.key, 'Group') : await exchange.issue(session, get(), now() + 21600)
      incoming = leg.text
    },
    pasteOther() { paste(incoming); incoming = '' },
    async reply() { await exchange.record(get()) },
    async hear() {
      const own = document.querySelector('[data-pg-say]')!.textContent!
      const other = await exchange.compare()
      if (other.say === own) throw Error('Identical phrases')
      await exchange.decide(own)
      const input = document.querySelector<HTMLInputElement>('.pgFlow input')!
      input.value = other.say; input.dispatchEvent(new Event('input'))
    },
    held: () => !!release,
    async disable() {
      local.disable()
      release!()
      await new Promise(resolve => setTimeout(resolve, 0))
    },
    counts: () => ({ adds, registrations, decisions, failures }),
    async finish() {
      if (!inviting) await exchange.registerAndAdd()
      active(await f.process(b, welcome))
      await f.commit(b, active(await f.update(b)), [a])
      let delivered = 0
      for (const [from, to] of [[a, b], [b, a]] as const) {
        const client = from === a ? alice : bob
        const generation = active(await f.read(from)).generation
        const sent = await client.driver.send(f.metadata(from).session, 'Hello ' + to)
        if (sent.state !== 'queued' || !sent.id.startsWith('sent:' + generation + ':') || !pending.length) throw Error('Missing witnessed send')
        f.restart(from)
        const saved = groupReading(active(await f.read(from)))!
        const entry = saved.history.find(item => item.id === sent.id)
        const prefixes = pending.map(slot => bytesToHex(slot.recordId).slice(0, 16))
        if (!entry || JSON.stringify(entry.records) !== JSON.stringify(prefixes)) throw Error('Lost delivery records on restart')
        for (const slot of pending) active(await f.process(to, slot))
        pending = []
        if (active(await f.read(to)).history.some((m: any) => m.direction === 'received' && new TextDecoder().decode(m.body) === 'Hello ' + to)) delivered++
      }
      return { delivered, adds, registrations, decisions, failures }
    },
  }
}
