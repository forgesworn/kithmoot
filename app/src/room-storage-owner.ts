/** The device that configured a room keeps its grant journal locally. The
 * shared policy contains only the signed node list. Never sync this journal
 * as an account preference or start a second issuer on another tab. */
import { isInvitationStorage } from '@forgesworn/fold-kit'
import { GroupGrantKeeper, type GroupGrantHost, type GroupGrantsConfig } from '../../src/group-grants-keeper.js'
import { groupNodeFromBase } from '../../src/group-grants.js'
import { signRoomStorage, verifyRoomStorage } from '../../src/room-storage.js'
import { loadRoomStorageRecord, usableGroupBase, type RoomStorageRecord } from './room-storage-record.js'
import { grantedContactMeetsTier, type GrantedContactsView } from './granted-contacts.js'

export type StorageAudience = 'room' | { owner: string; guest: string; until: number }
export type GuestCheck = 'allow' | 'wait' | 'deny'

/** Only a current mutual Signet identity can take a new Kith invitation.
 * A stale directory pauses issuing. A block or a confirmed downgrade revokes. */
export function kithAccess(view: GrantedContactsView | undefined, key: string, now: number): GuestCheck {
  if (view?.blocked.has(key) || view?.status === 'revoked') return 'deny'
  if (view?.status !== 'ready' || !view.expiresAt || now >= view.expiresAt) return 'wait'
  const contact = view.contacts.find(c => c.pubkey === key)
  if (!contact && view.truncated) return 'wait'
  if (contact && (!contact.tier || !contact.verification)) return 'wait'
  return contact?.verification === 'mutual' && grantedContactMeetsTier(view, key, 'kith') ? 'allow' : 'deny'
}

/** The node receives device grants with a bounded lifetime, never the owner’s contacts. */
export function storageGrantEnd(audience: StorageAudience, participant: string, now: number,
  active: boolean, check?: (guest: string) => GuestCheck): number | undefined {
  if (audience === 'room' || participant === audience.owner) return Infinity
  if (participant !== audience.guest || !active || now >= audience.until) return 0
  const permission = check?.(participant)
  return permission === 'allow' ? audience.until : permission === 'deny' ? 0 : undefined
}

const prefix = 'kithmoot.storage-issuer.v1.'
export function forgetStorageOwner(store: Storage, room: string): void {
  store.removeItem(prefix + room)
}
export interface StorageOwner {
  policy: RoomStorageRecord & { sig: string }
  bytes: string
  audience: StorageAudience
  journal?: string
}

export function storageBase(value: string): string {
  const { base } = groupNodeFromBase(value.trim())
  if (!usableGroupBase(base) || !isInvitationStorage([base])) throw Error('Enter a secure storage address.')
  return base
}

export function storageOwner(store: Storage, roomId: string, authority: string): StorageOwner | undefined {
  const raw = store.getItem(prefix + roomId)
  if (!raw) return
  const saved = JSON.parse(raw) as StorageOwner
  const { nodes, version, sig } = saved.policy
  const { audience } = saved
  if (audience !== 'room' && (!audience || !/^[a-f0-9]{64}$/.test(audience.owner) ||
      !/^[a-f0-9]{64}$/.test(audience.guest) || audience.owner === audience.guest || !Number.isSafeInteger(audience.until))) {
    throw Error('Cannot verify who was given access.')
  }
  if (typeof saved.bytes !== 'string' || !verifyRoomStorage({ nodes, version, sig, roomId, authority })) {
    throw Error('This device cannot verify its storage settings.')
  }
  return saved
}

export async function checkClosedStorage(base: string, signal: AbortSignal): Promise<void> {
  const response = await fetch(storageBase(base) + '/' + '0'.repeat(64), {
    method: 'HEAD', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
    cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  })
  if (response.status !== 401) throw Error('This server did not require private access. Check group mode.')
}

export function signStorageChoice(host: GroupGrantHost, nodes: string[], bytes: string, audience: StorageAudience, previous?: StorageOwner): StorageOwner {
  const held = loadRoomStorageRecord(localStorage, host.roomId)
  if (held && (!previous || JSON.stringify(held.nodes) !== JSON.stringify(previous.policy.nodes))) {
    throw Error('Manage storage on the device that set it up.')
  }
  const version = Math.max(host.now(), (held?.version ?? 0) + 1, (previous?.policy.version ?? 0) + 1)
  const sig = signRoomStorage({ nodes, version, roomId: host.roomId, authoritySk: host.authoritySk })
  return { policy: { nodes, version, sig }, bytes, audience, journal: previous?.journal }
}

/** Keep the lock through startup, withdrawal and all writes. A second tab
 * can still receive and use its own grants while the first is open. */
export async function claimStorageOwner(roomId: string, signal: AbortSignal): Promise<void> {
  if (!navigator.locks) throw Error('Use a browser that supports Web Locks to manage room storage.')
  await new Promise<void>((resolve, reject) => {
    void navigator.locks.request(prefix + roomId, { ifAvailable: true }, async lock => {
      if (!lock) { reject(Error('Manage this room in the other window.')); return }
      signal.throwIfAborted()
      resolve()
      await new Promise<void>(release => signal.addEventListener('abort', () => release(), { once: true }))
    }).catch(reject)
  })
}

export async function openStorageOwner(host: GroupGrantHost, saved: StorageOwner, signal: AbortSignal, installing: boolean, check?: (guest: string) => GuestCheck): Promise<GroupGrantKeeper> {
  const key = prefix + host.roomId
  const { nodes } = saved.policy
  const live = () => {
    signal.throwIfAborted()
    const current = loadRoomStorageRecord(localStorage, host.roomId)
    if (current && current.version >= saved.policy.version && JSON.stringify(current.nodes) !== JSON.stringify(nodes)) {
      throw Error('The room storage setting changed.')
    }
  }
  const config: GroupGrantsConfig = {
    nodes, bytes: saved.bytes, ...(nodes.length ? {} : { withdrawn: true }),
    fetch: (input, init) => {
      live()
      return fetch(input, { ...init, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
        signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal })
    },
    store: {
      async load() { return saved.journal },
      async save(json) {
        live()
        localStorage.setItem(key, JSON.stringify({ ...saved, journal: json }))
        saved.journal = json
      },
      async moveAside() { throw Error('Cannot replace an unreadable storage journal.') },
    },
  }
  if (!installing && !saved.journal && nodes.length) throw Error('The storage journal is missing.')
  const audience = saved.audience
  if (audience !== 'room' && audience.owner !== host.keeperParticipant) throw Error('Manage storage with the original owner identity.')
  const keeper = await GroupGrantKeeper.open(config, {
    ...host,
    grantUntil: participant => storageGrantEnd(audience, participant, host.now(), nodes.length > 0, check),
  })
  live()
  if (installing) localStorage.setItem(key, JSON.stringify(saved))
  signal.addEventListener('abort', () => keeper.close(), { once: true })
  return keeper
}
