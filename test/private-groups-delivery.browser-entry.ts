import { groupScreens } from '../app/src/mls-groups-ui.js'
import { ConversationPane } from '../app/src/private-groups/conversation.js'
import { PrivateGroupsStore } from '../app/src/private-groups/store.js'
import { BrowserMlsDeliveryDriver, type DeliveryPort, type GroupReading } from '../app/src/mls-delivery-driver.js'
import type { Event as DeliveryEvent } from '../app/src/mls-delivery-contract.js'

// A real-browser check of the driver's visibility fence. The port stands in
// for the room owner and logs every call that would reach the home box.
const session = 'a'.repeat(64)
let visible = true
Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visible ? 'visible' : 'hidden' })
Object.defineProperty(document, 'hidden', { configurable: true, get: () => !visible })
export const boxCalls: { at: number; call: string }[] = []
export const events: DeliveryEvent[] = []
const group: GroupReading = { session, name: 'Allotment committee', phase: 'Active', isAdmin: true, isKeeperDevice: true,
  bindingExpiresAt: Math.floor(Date.now() / 1000) + 6 * 86_400, updateRequired: false, compromisedHold: false,
  members: [], history: [], historyLimited: false, outbox: [] }
const port: DeliveryPort = {
  async device() { return { state: 'done', value: { state: 'ready', credentialExpiresAt: Math.floor(Date.now() / 1000) + 20 * 86_400 } } },
  async groups() { return { state: 'done', value: [structuredClone(group)] } },
  async round(s) { boxCalls.push({ at: Date.now(), call: 'round:' + s.slice(0, 4) }); return { state: 'done', value: { state: 'done', complete: true, processed: 0, limited: false, stalled: false, records: {} } } },
  async send() { return { state: 'done', value: { state: 'sent', operation: '1:' + session, records: [] } } },
  async renew() { return { state: 'done', value: { state: 'renewed', bindingExpiresAt: 0 } } },
  async decideWords(_s, decision) { return { state: 'done', value: { state: decision } } },
  async deriveWords() { return { state: 'done', value: { state: 'ready', say: 'end just whip' } } },
  async invalidate() {},
}
export const driver = new BrowserMlsDeliveryDriver(port, {
  visible: () => document.visibilityState === 'visible', switchOn: () => true, signedIn: () => true, quiet: () => false, token: () => 'account:1',
})
export function start() { driver.subscribe(event => events.push(structuredClone(event))); driver.open(session) }
export function setVisible(next: boolean) { visible = next; document.dispatchEvent(new Event('visibilitychange')) }

export async function compose() {
  const ui = groupScreens(driver, {
    routes: async () => ({ state: 'busy' }), create: async () => ({ state: 'busy' }),
  }, { current: () => 'account:1', contact: () => undefined })
  const store = new PrivateGroupsStore(ui)
  await new Promise<void>(resolve => {
    const off = store.subscribe(() => { if (store.group(session)) { off(); resolve() } })
  })
  let sends = 0
  const operation = '42:' + 'c'.repeat(64)
  port.send = async (_session, _text, allocated) => {
    if (++sends === 1) return { state: 'done', value: { state: 'refused', reason: 'update-required' } }
    allocated!(operation)
    return { state: 'interrupted' }
  }
  const unexpected = (): never => { throw Error('Unexpected navigation') }
  const pane = new ConversationPane({
    driver: ui, store, deps: {
      signedIn: () => true, accountKey: () => session, openSignIn: unexpected,
      showSettingsPage: unexpected, confirm: unexpected, matchContact: () => ({ kind: 'none' }),
      repaintList: () => {}, announce: () => {},
    },
    go: { openGroup: unexpected, closeGroup: unexpected, openInfo: unexpected, closeInfo: unexpected,
      openSetup: unexpected, openNewGroup: unexpected, openInvite: unexpected, openJoin: unexpected,
      openSettings: unexpected, openMember: unexpected, reviewConsent: unexpected },
  })
  document.body.append(pane.el)
  pane.open(session)
  return {
    sends: () => sends,
    reopen() { pane.close(false); pane.open(session) },
    see(correct: boolean) {
      group.history = [{ id: 'sent:' + (correct ? operation : '22:' + session), direction: 'sent',
        leaf: session, text: 'Room draft', records: [] }]
      driver.tryNow()
    },
    reset: () => pane.reset(),
  }
}
