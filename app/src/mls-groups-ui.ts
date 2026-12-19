import { decode } from 'nostr-tools/nip19'
import { sanitiseDisplayName } from '../../src/display-name.js'
import type { BrowserMlsDeliveryDriver } from './mls-delivery-driver.js'
import type { BrowserMlsRoomDevelopmentOwner } from './mls-room-development-owner.js'
import { readJoinCode } from './mls-private-transfer.js'
import { looksLikePrivateGroupCode } from './private-groups/composer-guard.js'
import type { PairedGroupsDriver, PersonRef } from './private-groups/contract.js'

type Owner = Pick<BrowserMlsRoomDevelopmentOwner, 'routes' | 'create'>
type Fences = { current(): string | undefined; contact(key: string): string | undefined }

/** One product driver. Only a route identifier crosses into the screen.
 * A paired route proves neither storage authority nor membership. */
export function groupScreens(delivery: BrowserMlsDeliveryDriver, owner: Owner, fences: Fences): PairedGroupsDriver {
  const people = (session: string): PersonRef[] => delivery.currentMembers(session).map((member, index) => {
    const isYou = member.devices.some(d => d.own)
    const name = isYou ? 'You' : sanitiseDisplayName(fences.contact(member.person)) || 'Member ' + (index + 1)
    return { person: member.person, name, isYou, role: member.devices.some(d => d.admin) ? 'admin' : 'member' }
  })
  const sender = (session: string, leaf: string) => {
    const index = delivery.currentMembers(session).findIndex(m => m.devices.some(d => d.leaf === leaf))
    return people(session)[index]?.name ?? 'Former member'
  }
  const snapshot = () => {
    const groups = delivery.currentGroups()
    for (const g of groups) if (g.last) g.last.sender = sender(g.session, g.last.sender)
    return {
      home: delivery.currentHome(), device: delivery.currentDevice(), groups,
      members: Object.fromEntries(groups.map(g => [g.session, delivery.currentMembers(g.session)])),
      invitations: {}, historyLimited: delivery.limitedHistory(), keeperHere: false,
    }
  }
  return {
    paired: true, snapshot, people,
    subscribe: listener => delivery.subscribe(event => {
      if (event.type === 'invitations') {
        // The live dialog owns the spoken phrase. Never cache it in the list.
        listener({ ...event, invitations: event.invitations.filter(i => i.leg !== 'done').map(({ words: _, ...rest }) => rest) })
      } else listener(event)
    }),
    retained: session => delivery.currentMessages(session),
    open: session => delivery.open(session),
    tryNow: () => delivery.tryNow(),
    renewNow: () => delivery.renewNow(),
    markRead: session => delivery.markRead(session),
    retryHistory: () => delivery.tryNow(),
    homeName: () => 'your paired home box',
    send: async (session, text) => looksLikePrivateGroupCode(text) ? { state: 'refused', reason: 'refused' } : delivery.send(session, text),
    async routes() {
      const token = fences.current()
      if (!token) return []
      const result = await owner.routes()
      return result.state === 'done' && fences.current() === token ? result.value.map(r => r.routeId) : []
    },
    parseAccount(text) {
      const key = text.trim()
      if (/^[a-fA-F0-9]{64}$/.test(key)) return key.toLowerCase()
      if (!/^npub1[a-z0-9]{58}$/.test(key)) return
      try {
        const decoded = decode(key)
        if (decoded.type === 'npub') return decoded.data
      } catch { /* Invalid public key. */ }
    },
    joinAccount: code => readJoinCode(code).persona,
    exchange: route => fences.current() ? delivery.pairedInvitation(route) : undefined,
    async createOnRoute(route, name) {
      const token = fences.current()
      const state = delivery.currentDevice()
      if (!token || state.state !== 'ready' && state.state !== 'renewal-due') return
      const result = await owner.create(route, name, 7 * 86_400, false, true)
      if (fences.current() !== token) return
      delivery.tryNow()
      if (result.state === 'done' && result.value.state === 'saved') return result.value.session
    },
    interact: work => delivery.interact(work),
    cancel: () => delivery.cancelInteraction(),
  }
}
