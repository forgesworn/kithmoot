import { randomBytes } from '@noble/hashes/utils'
import { generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import { signNodeRoom, readNodeRoom, type NodeRoomRecord, type NodeJoinRequest } from '@forgesworn/fold-kit/node-room'
import { deriveRoom } from '../../src/room.js'
import { localIdentity, type ParticipantIdentity } from '../../src/identity.js'
import { createDeviceCredential, verifyDeviceCredential } from '../../src/credential.js'
import { nodeEpochTiming } from '../../src/node-event-expiry.js'
import { hostRoomEpoch } from '../../src/epoch.js'
import type { RoomSession } from '../../src/session.js'
import type { PeerContext } from '../../src/peer.js'
import { CONTROL_CHANNEL, encodeControl } from '../../src/control.js'
import { buildGrant, newGrantId, type GroupEvent } from '../../src/group-grants.js'
import { nodeCallIdentity } from '../../src/node-calls.js'
import { KithmootNodeError, enrolNodeRoom, nodeForwardsCalls, postNodeGrant, nodeRoomTransport, nodeKeeperInbox, nodeCallFactory, type NodeClientOptions, type PairedKithmootNode, type NodeDeviceAccess } from '../../src/kithmoot-node.js'
import { openNodeDeviceAccess, type NodeDeviceAccessController } from '../../src/node-device-access.js'
import { beginNodeJoin, openNodeKeeperAdmissions, type NodeKeeperAdmissions, type NodeKeeperSnapshot } from '../../src/node-admission.js'
import { prepareNodeRoomClose, pendingNodeRoomClose, submitPendingNodeRoomClose } from '../../src/node-room-close.js'
import { rtpRoomTransport } from './forwarded-rtp-node.js'
import { readForwarderGrant, nodeDeviceKeyFor, adoptExistingNodeDeviceKey, loadNodeRoom, storeNodeRoom, nodeKeeperStore, nodeAccessStore, nodeCloseStore, loadPendingNodeClose, seedNodeKeeper, type BrowserNodeRoom } from './node-rooms.js'
import type { DeviceStore } from './device-store.js'
import { watchNodeNetwork } from './node-network-recovery.js'
import { claimNodeKeeper } from './node-room-keepers.js'
import { loadSharedOwner } from './room-owner-share.js'
import type { RoomPolicy } from '../../src/types.js'
import { readNodeVeilPolicy, type AuthoriseBrowserVeil } from './node-veil-admission.js'

type BrowserNodeClientOptions = NodeClientOptions & { authoriseVeil?: AuthoriseBrowserVeil }

const now = () => Math.floor(Date.now() / 1000)
export async function createBrowserNodeRoom(store: DeviceStore, pair: PairedKithmootNode, owner: ParticipantIdentity,
  options: BrowserNodeClientOptions & { endsAt?: number; name?: string; membersPolicy?: RoomPolicy; pendingModerationAt?: number;
    /** Have the node forward this room's calls, if it offers to and the room can have it. */
    forwardCalls?: boolean
    veilMembers?: readonly string[]; prepared?: (state: BrowserNodeRoom) => void } = {}): Promise<BrowserNodeRoom> {
  const at = (options.now ?? now)()
  const veil = options.veilMembers === undefined ? undefined : readNodeVeilPolicy({ startsAt: at, members: options.veilMembers }, options.endsAt)
  if (veil && !options.authoriseVeil) throw Error('Complete the Veil membership check to create this room.')
  const secret = generateSecretKey(), authoritySk = generateSecretKey()
  const room = deriveRoom(secret).roomId, deviceSk = nodeDeviceKeyFor(store, owner.pubkey, room)
  const node = readNodeRoom(signNodeRoom({ authoritySk, room, serviceKey: pair.serviceKey, origin: pair.origin, turnPorts: pair.turnPorts, now: at,
    endsAt: options.endsAt, ...(options.membersPolicy ? { existing: { destruct: false, policy: options.membersPolicy } } : {}) }), at)!
  const state: BrowserNodeRoom = { node, participant: owner.pubkey, secret, deviceSk, authoritySk, phase: 'creating', epochHint: 0, startsAt: at, name: options.name,
    ...(veil ? { veil } : {}), pendingModerationAt: options.pendingModerationAt }
  if (options.forwardCalls && node.endsAt !== undefined && !node.existing && !veil && !pair.hosted && await nodeForwardsCalls(node, options)) {
    const { relayDevice } = await nodeCallIdentity(node, owner, options)
    state.callForwarding = true
    state.forwarderGrant = buildGrant({ authoritySk, roomId: room, device: relayDevice, server: new URL(node.origin).hostname, scopes: ['turn'],
      grantId: newGrantId(randomBytes), createdAt: at, expiration: node.endsAt })
  }
  // Persist root custody BEFORE anything can enrol the room remotely.
  storeNodeRoom(store, state, at)
  options.prepared?.(state)
  await resumeBrowserNodeCreation(store, state, pair, owner, options)
  return state
}
export async function resumeBrowserNodeCreation(store: DeviceStore, state: BrowserNodeRoom, pair: PairedKithmootNode,
  owner: ParticipantIdentity, options: BrowserNodeClientOptions = {}): Promise<void> {
  if (!state.authoritySk || state.participant !== owner.pubkey) throw Error('Reconnect the account that created this room.')
  const at = (options.now ?? now)()
  if (state.veil && !options.authoriseVeil) throw Error('Complete the Veil membership check to create this room.')
  // The same reservation and grant each time, or a retry would be refused.
  const forwarder = state.forwarderGrant && readForwarderGrant(state.forwarderGrant, state.node)
  if (state.callForwarding && !forwarder) throw Error('This room cannot reserve its call forwarder.')
  await enrolNodeRoom(pair, state.node, owner, { ...options, veil: state.veil, ...(forwarder && { forwarderDevice: forwarder.device }) })
  if (state.forwarderGrant) await postNodeGrant(state.node, state.forwarderGrant as GroupEvent, localIdentity(state.authoritySk), options)
  if (state.veil) await options.authoriseVeil!(state.node, state.deviceSk, options, state.veil)
  const keeper = await openNodeKeeperAdmissions({ ...options, node: state.node, authoritySk: state.authoritySk, roomSecret: state.secret,
    keeperParticipant: state.participant, epochHint: () => state.epochHint, store: nodeKeeperStore(store, state.participant, state.node.room) })
  try {
    const credential = await createDeviceCredential({ identity: owner, devicePubkey: getPublicKey(state.deviceSk), roomId: state.node.room,
      expiresAt: Math.min(at + 86400, state.node.endsAt ?? Infinity) })
    state.grant = await keeper.authoriseKeeperDevice(credential); state.phase = 'active'; delete state.forwarderGrant; storeNodeRoom(store, state, at)
  } finally { keeper.close() }
}
export async function askBrowserNodeRoom(store: DeviceStore, node: NodeRoomRecord, participant: ParticipantIdentity,
  options: BrowserNodeClientOptions & { name?: string; existing?: { deviceSk: Uint8Array; credential: Event };
    beforeAsk?: () => void;
    onRequestAccepted?: () => void } = {}): Promise<BrowserNodeRoom> {
  if (options.signal?.aborted || options.allowed?.() === false) throw Error('The room changed before asking to join.')
  const at = (options.now ?? now)()
  let deviceSk: Uint8Array, credential: Event
  if (options.existing) {
    // Moving a live room does not create a new person or device. Its current
    // participant-signed pass already binds that account and device without
    // another trip to an external signer. The keeper still decides access.
    const held = options.existing, proof = verifyDeviceCredential(held.credential, { roomId: node.room, now: at })
    if (!node.existing || !proof.ok || proof.participant !== participant.pubkey || proof.device !== getPublicKey(held.deviceSk)) {
      throw Error('This room pass does not authorise the existing node device.')
    }
    adoptExistingNodeDeviceKey(store, node, participant.pubkey, held.deviceSk)
    deviceSk = held.deviceSk.slice(); credential = held.credential
  } else {
    deviceSk = nodeDeviceKeyFor(store, participant.pubkey, node.room)
    credential = await createDeviceCredential({ identity: participant, devicePubkey: getPublicKey(deviceSk), roomId: node.room,
      expiresAt: Math.min(at + 86400, node.endsAt ?? Infinity) })
  }
  const admittedCircle = options.authoriseVeil ? await options.authoriseVeil(node, deviceSk, options) : undefined
  if (options.signal?.aborted || options.allowed?.() === false) throw Error('The room changed before asking to join.')
  options.beforeAsk?.()
  const attempt = beginNodeJoin({ node, deviceSk, credential, name: options.name, now: options.now, allowed: options.allowed,
    signal: options.signal, onRequestAccepted: options.onRequestAccepted })
  const answer = await attempt.result
  if (answer === 'denied') throw Error('This room could not be joined.')
  if (options.signal?.aborted || options.allowed?.() === false) { answer.secret.fill(0); throw Error('The room changed before admission.') }
  const state: BrowserNodeRoom = { node, participant: participant.pubkey, deviceSk, secret: answer.secret, grant: answer.grant,
    phase: 'active', epochHint: answer.epochHint, startsAt: at, ...(admittedCircle ? { admittedCircle } : {}) }
  storeNodeRoom(store, state, (options.now ?? now)()); return state
}

/** A device of the account that made a room on its node lets itself in
 * with the owner key and room secret the account's other devices shared, as
 * the device that made the room did, so none of them need be online. Only a
 * room made on the node that nobody has been removed from: a removal moves
 * the room to an epoch whose secret only its members' devices were given.
 * Anything else is left to the room's keeper. */
export async function admitOwnBrowserNodeDevice(store: DeviceStore, node: NodeRoomRecord, participant: ParticipantIdentity,
  owner: { authoritySk: Uint8Array; secret: Uint8Array; members: readonly string[]; removed: readonly string[] }, options: BrowserNodeClientOptions = {}): Promise<BrowserNodeRoom> {
  if (node.existing || owner.removed.length || getPublicKey(owner.authoritySk) !== node.authority || deriveRoom(owner.secret).roomId !== node.room) {
    throw Error('This device cannot let itself into this room.')
  }
  const stopped = () => options.signal?.aborted === true || options.allowed?.() === false
  if (stopped()) throw Error('The room changed before opening.')
  const at = (options.now ?? now)(), deviceSk = nodeDeviceKeyFor(store, participant.pubkey, node.room)
  const credential = await createDeviceCredential({ identity: participant, devicePubkey: getPublicKey(deviceSk), roomId: node.room,
    now: options.now, expiresAt: Math.min(at + 86400, node.endsAt ?? Infinity) })
  if (options.authoriseVeil) await options.authoriseVeil(node, deviceSk, options)
  if (stopped()) throw Error('The room changed before opening.')
  // No other keeper here may save this room's journal meanwhile.
  const release = claimNodeKeeper(node.room)
  try {
    seedNodeKeeper(store, participant.pubkey, node, owner.members, owner.removed)
    const keeper = await openNodeKeeperAdmissions({ ...options, node, authoritySk: owner.authoritySk, roomSecret: owner.secret,
      keeperParticipant: participant.pubkey, epochHint: () => 0, store: nodeKeeperStore(store, participant.pubkey, node.room) })
    try {
      const grant = await keeper.authoriseKeeperDevice(credential)
      if (stopped()) throw Error('The room changed before opening.')
      const state: BrowserNodeRoom = { node, participant: participant.pubkey, deviceSk, secret: owner.secret.slice(), grant,
        authoritySk: owner.authoritySk.slice(), phase: 'active', epochHint: 0, startsAt: at }
      storeNodeRoom(store, state, (options.now ?? now)())
      return state
    } finally { keeper.close() }
  } finally { release() }
}

/** All node-only resources belong to one session, including a docked call.
 * None uses account relay pools, public ICE resolution or peer forwarding. */
export async function openBrowserNodeRoom(store: DeviceStore, state: BrowserNodeRoom, options: NodeClientOptions & {
  /** Used only if this device must take over renewing its own admission. */
  owner?: ParticipantIdentity
  ownerPass?: () => Event | undefined
  /** The signal aborts when this room's runtime closes, docked call and all. */
  ask: (request: NodeJoinRequest, signal: AbortSignal) => Promise<boolean>
  settled: (request: NodeJoinRequest, sent: boolean) => void
  blocked: (participant: string) => boolean
  withdrawn: (reason: 'removed' | 'closed' | 'ended' | 'reset') => void
  unavailable: () => void
  available?: () => void
  onPeer?: (peer: RTCPeerConnection, context?: PeerContext) => void
  /** The node said its calls are full or no longer full, or the call relay
   *  turned one of this device's connections away for capacity. */
  callsChanged?: () => void
  bellPolicy?: (secondBellWatch: boolean) => void
}) {
  if (state.phase !== 'active' || !state.grant) throw Error('Finish creating this room before entering.')
  const device = localIdentity(state.deviceSk), controller = new AbortController()
  let stopped = false, s: RoomSession | undefined, keeper: NodeKeeperAdmissions | undefined, journal: NodeKeeperSnapshot | undefined
  let access: NodeDeviceAccessController | undefined, timer: ReturnType<typeof setInterval> | undefined
  let inbox: ReturnType<typeof nodeKeeperInbox> | undefined, desk: ReturnType<typeof hostRoomEpoch> | undefined
  let calls: Awaited<ReturnType<typeof nodeCallFactory>> | undefined, refreshing = false
  let connectionLost = false, releaseKeeper: (() => void) | undefined
  // In memory only: what the node last said about its calls, and when the
  // call relay last refused this device for capacity.
  let callsFull: boolean | undefined, callRefusal: { code: 486 | 508; at: number } | undefined
  const callsChanged = () => { try { options.callsChanged?.() } catch { /* An observer cannot stop the room. */ } }
  const unavailable = () => { connectionLost = true; options.unavailable() }
  let reconnecting: Promise<void> | undefined
  const network = typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { connection?: EventTarget & { type?: string } }).connection
  const connectivity = typeof window === 'undefined' ? undefined : window
  let unwatchNetwork: (() => void) | undefined
  const live = () => !stopped && !options.signal?.aborted && (options.allowed?.() ?? true)
  const requestOptions = { ...options, signal: options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal, allowed: live }
  // Joining has no periodic recovery yet. A temporary timeout must not strand
  // a saved admission on the invite screen. Each retry signs a fresh request;
  // refusal, invalid data and a cancelled navigation remain terminal.
  const startup = async <T>(run: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      if (!live()) throw new KithmootNodeError(403, 'refused')
      try { return await run() } catch (error) {
        if (!live()) throw new KithmootNodeError(403, 'refused')
        if (!(error instanceof KithmootNodeError) || error.reason !== 'unavailable' || attempt >= 2) throw error
        unavailable()
        await new Promise<void>((resolve, reject) => {
          const signal = requestOptions.signal
          const abort = () => { clearTimeout(pause); signal.removeEventListener('abort', abort); reject(new KithmootNodeError(403, 'refused')) }
          const pause = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, 500 * 2 ** attempt)
          signal.addEventListener('abort', abort, { once: true })
          if (signal.aborted) abort()
        })
      }
    }
  }
  const clock = options.now ?? now
  const canKeep = () => live() && !loadPendingNodeClose(store, state.participant, state.node.room, clock())
  // A lapsed admission can need the keeper before the first successful
  // access check. Do not run its inbox or renew anybody else until then.
  const openKeeper = async () => {
    if (keeper || !state.authoritySk || !canKeep()) return
    // This open room keeps its own room; a closed-room keeper must not save the same journal.
    releaseKeeper ??= claimNodeKeeper(state.node.room)
    const backing = nodeKeeperStore(store, state.participant, state.node.room)
    keeper = await openNodeKeeperAdmissions({ ...requestOptions, node: state.node, authoritySk: state.authoritySk, roomSecret: state.secret,
      keeperParticipant: state.participant, keeperGrant: state.veil ? undefined : state.grant,
      allowed: canKeep, epochHint: () => s?.epoch ?? state.epochHint, removed: participant => s?.removed.has(participant) === true || loadSharedOwner(store, state.participant, state.node.room)?.removed.includes(participant) === true,
      store: { async load() { journal = await backing.load(); return journal }, async save(value) { await backing.save(value); journal = value } },
      onGrant: async event => { if (s) await s.channel(CONTROL_CHANNEL).send(encodeControl({ op: 'node-grant', event })) } })
  }
  const renewOwnGrant = async (previous: Event) => {
    if (!state.authoritySk || state.veil || !canKeep() || options.owner && options.owner.pubkey !== state.participant) return false
    await openKeeper()
    if (!keeper || !canKeep()) return false
    return keeper.maintainKeeperDevice(previous, 'renew', async expired => {
      const pass = s?.credential ?? options.ownerPass?.()
      // A live device can wait for its normal room session to supply a
      // pass. Only a lapsed device needs a signature before it can join.
      if (pass || !expired) return pass
      const identity = options.owner
      if (!identity || identity.pubkey !== state.participant || !canKeep()) return undefined
      return createDeviceCredential({ identity, devicePubkey: device.pubkey, roomId: state.node.room, now: clock,
        expiresAt: Math.min(clock() + 86400, state.node.endsAt ?? Infinity) })
    })
  }
  const notify = (value: NodeDeviceAccess) => {
    if (value.state === 'closed' || value.state === 'removed' || value.state === 'ended' || value.state === 'reset') options.withdrawn(value.state)
    return value
  }
  // In memory only, for diagnostics: the node's last answer about this
  // device's access, and the last coded failure to get one.
  let confirmedGrant: Event | undefined
  let lastAccess: { state: NodeDeviceAccess['state']; at: number } | undefined
  let lastAccessFailure: { reason: string; status: number; at: number } | undefined
  const refresh = async () => {
    let next: NodeDeviceAccess
    try { next = notify(await access!.refresh(renewOwnGrant)) } catch (error) {
      // The access controller has discarded its permission. Stop using the
      // old login now, even if no peer happens to request a repair this tick.
      if (error instanceof KithmootNodeError && error.reason === 'invalid') calls?.suspendForAccess()
      if (error instanceof KithmootNodeError && (error.reason === 'refused' || error.reason === 'expired')) calls?.close()
      lastAccessFailure = error instanceof KithmootNodeError ? { reason: error.reason, status: error.status, at: Math.floor(Date.now() / 1000) }
        : { reason: 'error', status: 0, at: Math.floor(Date.now() / 1000) }
      throw error
    }
    confirmedGrant = next.state === 'active' ? next.grant.event : undefined
    lastAccess = { state: next.state, at: Math.floor(Date.now() / 1000) }
    if (next.state === 'active' && live()) {
      try { options.bellPolicy?.(next.secondBellWatch === true) } catch { /* A bell hint must not interrupt room access. */ }
    }
    if (next.state === 'active' && connectionLost) { connectionLost = false; options.available?.() }
    const full = next.state === 'active' ? next.callsFull : undefined
    if (full !== callsFull) { callsFull = full; callsChanged() }
    return next
  }
  const initial = state.grant
  const openTransport = async () => {
    // Stop any closed-room check before either side can save the access
    // journal. The keeper itself is opened only when it is needed.
    if (state.authoritySk) releaseKeeper = claimNodeKeeper(state.node.room)
    access = await openNodeDeviceAccess(state.node, device, initial, nodeAccessStore(store, state.participant, state.node.room), requestOptions)
    const first = await startup(refresh)
    if (first.state !== 'active') throw Error('This device no longer has access to the room.')
    if (first.callForwarding && !state.callForwarding) {
      state.callForwarding = true
      storeNodeRoom(store, state, clock())
    }
    // Its socket sends no call message but this room's own forwarded ones.
    const relayOptions = { allowed: () => live() && access!.allowed() }
    return state.callForwarding ? rtpRoomTransport(state.node, device, relayOptions) : nodeRoomTransport(state.node, device, 'room', relayOptions)
  }
  const pool = await openTransport().catch(error => {
    controller.abort(); access?.close(); keeper?.close(); releaseKeeper?.()
    throw error
  })
  const root = deriveRoom(state.secret)
  const close = () => {
    if (stopped) return
    stopped = true; controller.abort(); clearInterval(timer)
    unwatchNetwork?.()
    desk?.close(); inbox?.close(); keeper?.close(); releaseKeeper?.(); calls?.close(); access?.close(); pool.close(); root.roomKey.fill(0)
  }
  // Keep the account's signed binding while the room is open, so a
  // background renewal need not depend on a short-lived session pass.
  const rememberOwnGrant = async () => {
    const grant = confirmedGrant
    if (!keeper || state.veil || !grant || !access?.allowed()
      || journal?.grants.some(r => r.posted && r.event.id === grant.id)) return
    await keeper.maintainKeeperDevice(grant, 'remember', async () => s?.credential ?? options.ownerPass?.())
  }
  // Whoever this room already counts as a member stays known to its keeper
  // journal, so a device of theirs that missed a move is let in by any of
  // the owner's devices, even with this room closed.
  const learnMembers = async () => {
    if (!keeper || !s || !live()) return
    // Everyone the room shows has spoken in it, as well as its roster and rekey lists.
    const removed = s.removed, shared = loadSharedOwner(store, state.participant, state.node.room)
    // A removal made on another of the owner's devices ends this device's own passes for that person too.
    for (const person of new Set([...removed, ...shared?.removed ?? []])) {
      if (person !== state.participant && journal?.members.includes(person) && !journal.removed.includes(person)) await keeper.remove(person)
    }
    await rememberOwnGrant()
    await keeper.learnMembers([...s.memberList(), ...s.chat.messages().map(message => message.participant), ...shared?.members ?? []]
      .filter(participant => /^[0-9a-f]{64}$/.test(participant) && !removed.has(participant) && !shared?.removed.includes(participant)))
  }
  // Starts once the room's owner key is here: at open, or when another of
  // the account's devices shares it while the room is open.
  const startKeeper = async () => {
    if (!state.authoritySk || inbox || !live()) return
    await openKeeper()
    if (!keeper || !live()) return
    await keeper.retry(); await rememberOwnGrant(); await keeper.renew()
    inbox = nodeKeeperInbox(state.node, localIdentity(state.authoritySk), { allowed: live })
    const seen = new Set<string>()
    inbox.subscribe([{ kinds: [1059], '#p': [state.node.authority] }], event => {
      if (!live() || seen.has(event.id)) return
      const inspected = keeper!.inspect(event); if (!inspected || options.blocked(inspected.request.participant)) return
      seen.add(event.id); if (seen.size > 4096) seen.delete(seen.values().next().value!)
      void (async () => {
        const approved = inspected.known || await options.ask(inspected.request, controller.signal)
        // Decline is deliberately silent. No signed denial or room key
        // leaves the keeper for someone it has not admitted.
        if (!approved || !live() || options.blocked(inspected.request.participant)) return
        try {
          const answer = await keeper!.admit(event, true)
          s?.letIn(inspected.request.participant); await inbox!.publish(answer); options.settled(inspected.request, true)
        } catch (error) { options.settled(inspected.request, false); throw error }
      })().catch(unavailable)
    })
  }
  const reconnect = () => {
    if (!live() || reconnecting) return
    reconnecting = (async () => {
      await refresh()
      if (!live() || !access!.allowed()) return
      await keeper?.retry(); await keeper?.renew()
      await calls?.reconnect()
    })().catch(unavailable).finally(() => { reconnecting = undefined })
  }
  let probing = false
  const probeSignalling = () => {
    if (probing) return
    probing = true
    void Promise.all([pool.probe(), inbox?.probe()]).catch(() => { if (live()) unavailable() })
      .finally(() => { probing = false })
  }
  try {
    if (!state.callForwarding) calls = await startup(() => nodeCallFactory(state.node, device, refresh, { ...requestOptions, allowed: () => live() && access!.allowed(), onUnavailable: unavailable,
      onRecovering: signalling => {
        if (signalling === 'probe') probeSignalling()
        else { pool.reconnect(); inbox?.reconnect() }
      },
      rebuildPeers: (context, recovery, keep) => (keep ? s?.refreshNodeCallConnections(context?.remoteDevice, recovery, keep)
        : s?.refreshNodeCallConnections(context?.remoteDevice, recovery)) ?? false, onPeer: options.onPeer,
      onCallRefused: code => { callRefusal = { code, at: Date.now() }; callsChanged() } }))
    await startKeeper()
    timer = setInterval(() => {
      if (!live()) { close(); return }
      // A stalled HTTP request must not postpone the socket's own liveness
      // check. The pool replaces a silent socket and restores subscriptions.
      probeSignalling()
      if (refreshing) return
      refreshing = true
      void refresh().then(async access => {
        if (access.state === 'active') await calls?.recoverAfterAccess()
        await keeper?.renew()
        await learnMembers()
      }).catch(unavailable).finally(() => { refreshing = false })
    }, 5000)
    unwatchNetwork = watchNodeNetwork(connectivity, network, reconnect)
    const startDesk = (session: RoomSession) => {
      if (!state.authoritySk || desk) return
      // A removal made on another of the owner's devices counts here too.
      const removed = () => new Set([...journal?.removed ?? [], ...session.removed, ...loadSharedOwner(store, state.participant, state.node.room)?.removed ?? []])
      desk = hostRoomEpoch({ transport: pool, roomId: state.node.room, authoritySk: state.authoritySk, roomKey: root.roomKey,
        current: () => session.currentEpoch(), removed,
        credentialFor: device => s?.credentialFor(device),
        pqSealFor: device => s?.pqSealFor(device),
        known: person => journal?.members.includes(person) === true && !removed().has(person),
        members: () => journal?.members ?? [state.participant], closed: () => stopped,
        ...nodeEpochTiming(clock, state.node.endsAt) })
      session.rememberMembers(journal?.members ?? [state.participant]); session.forgetParticipants(journal?.removed ?? [])
      void learnMembers().catch(() => {})
    }
    return {
      state, pool,
      /** Absent when the node forwards this room's calls. */
      factory: calls?.factory,
      /** For the calls that the node forwards, if it does. */
      forwarding: state.callForwarding && {
        node: state.node, relay: pool, secret: state.deviceSk, access: refresh, signal: requestOptions.signal,
        /** Present once this device can keep the room's calls. */
        authority: () => state.authoritySk,
      },
      allowed: () => live() && access!.allowed(), close,
      currentIceServers: () => calls?.currentIceServers() ?? [],
      /** In memory only: access, keeper and call relay login state. */
      diagnostics: () => ({ access: lastAccess, accessFailure: lastAccessFailure, connectionLost, callsFull, callRefusal,
        keeper: !!keeper, calls: calls?.diagnostics() }),
      observe: (event: unknown) => access!.observe(event),
      /** What is known about this node's calls, without asking it again. */
      callCapacity: (): { full?: boolean; refusal?: { code: 486 | 508; at: number } } => ({ full: callsFull, refusal: callRefusal }),
      /** Asks the node now. A failed request answers with what was last
       *  known, so a slow node never blocks a call it might carry. */
      async checkCallsFull(): Promise<boolean | undefined> {
        if (!live()) return callsFull
        try { await refresh() } catch { /* The periodic refresh reports a lost node. */ }
        return callsFull
      },
      /** A call this device left: its refusals no longer describe a call it is on. */
      forgetCallRefusal() { callRefusal = undefined },
      attach(session: RoomSession) {
        s = session
        startDesk(session)
      },
      /** Take up the room's owner key another of the account's devices has
       *  just shared, without reopening the room. */
      async adoptAuthority() {
        if (state.authoritySk || !live()) return
        const held = loadNodeRoom(store, state.participant, state.node.room, now())
        try {
          if (!held?.authoritySk || held.node.event.id !== state.node.event.id) return
          state.authoritySk = held.authoritySk.slice()
        } finally { held?.secret.fill(0); held?.deviceSk.fill(0); held?.authoritySk?.fill(0) }
        await startKeeper()
        if (s) startDesk(s)
      },
      async remove(participant: string) {
        if (!keeper || !s || !state.authoritySk) throw Error('Only the person managing this room can remove people.')
        await keeper.remove(participant)
        await s.rekey({ authoritySk: state.authoritySk, removed: [participant], by: state.participant })
      },
      async end(pair: PairedKithmootNode) {
        if (!keeper || !s || !state.authoritySk) throw Error('Only the person managing this room can close it.')
        const held = loadPendingNodeClose(store, state.participant, state.node.room)
        const current = s.currentEpoch()
        try {
          const pending = held ?? pendingNodeRoomClose(pair, state.node, prepareNodeRoomClose({ node: state.node, authoritySk: state.authoritySk,
            roomSecret: state.secret, current, now: now(), resetFloor: keeper.close() }), now())
          return await submitPendingNodeRoomClose(pending, localIdentity(state.authoritySk), nodeCloseStore(store), requestOptions)
        } finally { current.secret.fill(0) }
      },
    }
  } catch (error) { close(); throw error }
}
export type BrowserNodeRuntime = Awaited<ReturnType<typeof openBrowserNodeRoom>>
