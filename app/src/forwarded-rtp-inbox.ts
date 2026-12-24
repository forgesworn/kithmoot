import { getPublicKey, type Event } from 'nostr-tools/pure'
import { readNodeRoom, type NodeRoomRecord } from '@forgesworn/fold-kit/node-room'
import { KINDS } from '../../src/kinds.js'
import { unwrapForwardedSignal } from '../../src/signal.js'
import type { RoomSession } from '../../src/session.js'
import type { RelayPoolClient, MonitoredSubscription } from '../../src/relay-pool.js'
import { readRtpDecision, sealRtpDecisions } from '../../src/realtime/rtp-decision.js'
import { SLOT_ORDER } from '../../src/peer-slots.js'
import { signRtpPlan, type RtpEndpoint } from '../../src/realtime/rtp-admission.js'
import { readRtpChallenge, requestRtpSlots } from '../../src/realtime/rtp-readiness.js'
import type { RtpAnnounce } from '../../src/realtime/rtp-routing.js'
import type { TrackRole } from '../../src/types.js'
import { removalRound, type RtpRecoveryPolicy } from './forwarded-rtp-recovery.js'
import { keeperRtpPublisher, publishRoomSignal, publishRtpBatch } from './forwarded-rtp-node.js'
import { SignedRtpCall } from './forwarded-rtp-call.js'

type Active = ReturnType<SignedRtpCall['open']>
type Counters = { accepted: number; rejected: number; renewals: number; stale: number }
const empty = (): Counters => ({ accepted: 0, rejected: 0, renewals: 0, stale: 0 })

// Retain the serial across resubscription, even after the prior owner
// closed. A new room object has its own independent device join.
const joins = new WeakMap<RoomSession, { join: string; serial: number; active: boolean }>()

/** A monitored listener on the session's own authenticated node socket.
 * The operator pin and abort signal come from the trusted room controller.
 * A keeper decision can retire the previous audience immediately. The caller
 * has to finish draining its old media before explicitly arming another. */
export async function watchNodeRtp(room: RoomSession, record: NodeRoomRecord, relay: RelayPoolClient,
  secret: Uint8Array, options: {
    operator: string
    websocketImplementation?: typeof WebSocket
    signal: AbortSignal
    onOpen: (group: Active) => void
  }) {
  const { signal, operator, onOpen } = options
  signal.throwIfAborted()
  const node = readNodeRoom(structuredClone(record.event), Math.floor(Date.now() / 1000), record.authority)
  const join = room.callJoin, call = room.call?.id
  if (!node || !join || !call || relay.closed || !/^[a-f0-9]{64}$/.test(operator) ||
      getPublicKey(secret) !== room.device) throw Error('Inactive node join')
  room.assertNodeRtpTrial(node, relay)
  const last = joins.get(room)
  if (last?.active) throw Error('Already monitoring a node call')
  const admission = new SignedRtpCall(room, node)
  const state = last?.join === join ? last : { join, serial: 0, active: false }
  state.active = true
  joins.set(room, state)

  const lifetime = new AbortController()
  let subscription: MonitoredSubscription | undefined, off: (() => void) | undefined
  let current: Active | undefined, counters = empty()
  let publisher: ReturnType<typeof keeperRtpPublisher> | undefined
  let initialPermission: (() => boolean) | undefined
  const writer = () => keeperRtpPublisher(room, node!, secret, lifetime.signal,
    { websocketImplementation: options.websocketImplementation, allowed: initialPermission })
  let queued: { serial: number; expires: number; event: Event } | undefined
  let invitation: ReturnType<typeof readRtpChallenge> = null
  let requested: { serial: number; nonce: string; epoch: number; tracks: RtpEndpoint['tracks']; until: number } | undefined
  let approved: (NonNullable<ReturnType<typeof readRtpDecision>> & { deadline: number }) | undefined
  let recovery: ReturnType<typeof removalRound> | undefined, recoveryTimer: ReturnType<typeof setTimeout> | undefined
  let publishRecovery = false
  let publication: { group: Active; sent: Promise<void>; automatic: boolean } | undefined
  let delivered: Active | undefined
  const remember = (decision: NonNullable<ReturnType<typeof readRtpDecision>>) => ({
    ...decision, deadline: performance.now() + Math.min(300_000, decision.permit.expires * 1000 - Date.now()),
  })
  let starting = false, renewing = false
  let connected = false
  let requestEpoch = room.epoch
  // No more than one encrypted envelope per current remote device.
  // Opening the envelope early identifies its signer only. Installation
  // always rechecks its audience, publication set, binding and expiry.
  const early = new Map<string, { at: number; event: Event }>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let refuse: ((err: Error) => void) | undefined
  const close = () => {
    if (lifetime.signal.aborted) return
    lifetime.abort()
    admission.close()
    publication = delivered = undefined
    clearTimeout(recoveryTimer)
    approved = recovery = initialPermission = undefined
    clearTimeout(timer)
    early.clear()
    // A newer decision that interrupted an older owner must not be
    // rolled back by reconnecting before the handover finishes.
    if (queued) state.serial = Math.max(state.serial, queued.serial)
    queued = undefined
    invitation = null
    requested = undefined
    state.active = false
    signal.removeEventListener('abort', close)
    off?.()
    subscription?.unsubscribe()
    refuse?.(Error('Room subscription ended'))
  }
  function live() {
    if (lifetime.signal.aborted) return false
    try {
      room.assertNodeRtpTrial(node!, relay)
      if (room.callJoin === join && room.call?.id === call && !relay.closed && !signal.aborted) {
        if (room.epoch !== requestEpoch) {
          // Removal can overtake any stage of admission. A previous approval
          // cannot become active, block the next request or lower its serial.
          if (room.epoch < requestEpoch) throw Error('Stale room epoch')
          publisher?.stop()
          requestEpoch = room.epoch
          state.serial = Math.max(state.serial, invitation?.serial ?? 0, requested?.serial ?? 0, queued?.serial ?? 0)
          clearTimeout(recoveryTimer)
          recovery = undefined
          invitation = null
          requested = queued = undefined
          early.clear()
          // Keep the retired reference until next() confirms playout drained.
          current?.close()
        }
        return !lifetime.signal.aborted
      }
    } catch { /* No fallback to a different signalling carrier. */ }
    close()
    return false
  }
  async function request(tracks: RtpEndpoint['tracks']) {
    const snapshot = { ...tracks }
    if (!live() || !connected || requested || queued || !invitation || invitation.serial <= state.serial ||
        invitation.epoch !== room.epoch || Math.abs(Math.floor(Date.now() / 1000) - invitation.createdAt) > 20 ||
        Object.keys(snapshot).some(role => !invitation!.roles.includes(role as keyof typeof snapshot)))
      throw Error('Unavailable RTP request')
    const { serial, nonce, epoch } = invitation
    const event = requestRtpSlots(node!, { room: room.roomId, call: call!, operator, serial, nonce, epoch },
      { device: room.device, participant: room.participant, sid: room.sid, join: join!,
        profile: 'signed-rtp-v1', tracks: snapshot }, secret)
    invitation = null
    requested = { serial, nonce, epoch, tracks: snapshot, until: performance.now() + 20_000 }
    try {
      await publishRoomSignal(relay, event, () => live() && room.epoch === epoch)
      if (!live() || room.epoch !== epoch) throw Error('RTP request interrupted')
    } catch (error) {
      // A late acknowledgement for a retired request cannot close a
      // new generation that has already started on this same socket.
      if (requestEpoch !== epoch) throw Error('RTP request interrupted')
      close()
      throw error
    }
  }
  function respond() {
    if (!recovery || !invitation) return
    const round = recovery
    try {
      round.check()
      if (invitation.serial !== round.serial) return close()
      void request(round.tracks).catch(() => { if (recovery === round) close() })
    } catch { close() }
  }
  function grant(group: Active, event: Event) {
    if (group.receive(event, secret)) counters.accepted++
    else counters.rejected++
  }
  // Start at most one grant batch for a decision. A caller waiting on an
  // automatic publication must observe its original receipt or refusal.
  // Receiving all other grants does not prove our own writes completed.
  function publish(group: Active, round?: ReturnType<typeof removalRound>) {
    if (publication?.group === group) return publication.sent
    const allowed = () => live() && current === group && group.verify()
    const sent = Promise.resolve().then(async () => {
      if (!allowed()) throw Error('Inactive RTP publication')
      round?.check()
      if (publisher) await publisher.publish(group)
      else {
        // Ordinary participants reuse the monitored device login.
        const grants = group.publish(secret)
        await publishRtpBatch(grants, event => publishRoomSignal(relay, event, allowed))
      }
      if (!allowed()) throw Error('Retired RTP publication')
      round?.check()
      delivered = group
    }).catch(error => {
      group.close()
      throw error
    })
    publication = { group, sent, automatic: !!round }
    return sent
  }
  function activate() {
    if (!queued || !connected || current || !live()) return
    const pending = queued
    queued = undefined
    const decision = readRtpDecision(node!, pending.event, secret)
    if (!decision || decision.plan.epoch !== room.epoch) return
    const { plan, permit } = decision
    if (plan.serial !== pending.serial || plan.serial <= state.serial) return
    state.serial = plan.serial
    const wanted = requested
    requested = undefined
    const me = plan.members.find(m => m.device === room.device)
    if (!wanted || wanted.serial !== plan.serial || wanted.nonce !== plan.nonce || wanted.epoch !== plan.epoch ||
        performance.now() >= wanted.until || !me || SLOT_ORDER.some(role => wanted.tracks[role] !== me.tracks[role]))
      return close()
    try {
      const round = recovery
      round?.validate(plan, permit.expires)
      clearTimeout(recoveryTimer)
      recovery = undefined
      const group = current = admission.open(plan, permit, { operator, policy: 'relay', signal: lifetime.signal })
      publisher?.bind(group)
      for (const row of early.values()) grant(group, row.event)
      early.clear()
      if (!group.verify()) throw Error('Room admission withdrawn')
      approved = remember(decision)
      // Arm only a locally requested replacement. The new generation
      // still needs every distinct sender and a completed local batch.
      if (round && publishRecovery) void publish(group, round).catch(() => { /* Awaited by publish(). */ })
      onOpen(group)
    } catch { close() }
  }
  // The keeper can also participate on this very device. Its own sealed
  // invitation or decision can go straight to the same verified reader.
  // No other device (even another join on the same account) is local.
  // Requests and encrypted media grants always use their normal routes.
  async function sendKeeperEnvelope(event: Event) {
    if (!live() || !connected) throw Error('Inactive keeper subscription')
    const recipients = event.tags.filter(t => t[0] === 'p')
    if (event.kind !== KINDS.SIGNAL_WRAP || recipients.length !== 1 || !recipients[0][1])
      throw Error('Expected one addressed keeper envelope')
    if (recipients[0][1] !== room.device) {
      // Only existing, fully delivered generations use the regular room
      // path for lease renewals. Never retry a failed writer elsewhere.
      if (publisher?.complete && current?.verify()) {
        const group = current
        if (!group.members.some(m => m.device === recipients[0][1])) throw Error('Unknown lease recipient')
        return publishRoomSignal(relay, event, () => live() && group.verify())
      }
      if (!publisher && !current) publisher = writer()
      if (!publisher) throw Error('Unavailable keeper writer')
      return publisher.send(event)
    }
    const copy = structuredClone(event)
    if (!readRtpDecision(node!, copy, secret) && !readRtpChallenge(node!, copy, secret, {
      call: call!, operator, epoch: room.epoch, device: room.device, participant: room.participant,
      sid: room.sid, join: join!,
    }, Math.max(state.serial, invitation?.serial ?? 0))) throw Error('Invalid local keeper envelope')
    receive(copy)
    if (!live()) throw Error('Keeper subscription retired')
  }
  function receive(event: Event) {
    if (!live()) return
    // There are N*(N-1) addressed grants and only N decisions. After
    // admission let the normal, fully verified grant reader go first.
    // A grant cannot also be a decision or invitation. Continue to the
    // control readers on a miss, keeping the rejection count separate.
    if (current && !current.signal.aborted && current.receive(event, secret)) {
      counters.accepted++
      return
    }
    const decision = readRtpDecision(node!, event, secret)
    if (decision) {
      const { plan, permit, digest } = decision
      if (plan.call !== call || plan.epoch !== room.epoch ||
        !plan.members.some(m => m.device === room.device && m.join === join && m.sid === room.sid)) return
      if (current && !current.signal.aborted && digest === current.digest) {
        if (current.renew(permit)) { counters.renewals++; approved = remember(decision) }
        else counters.stale++
        return
      }
      if (plan.serial <= state.serial || (queued && (plan.serial < queued.serial ||
        (plan.serial === queued.serial && permit.expires <= queued.expires)))) return
      // A superseding approval can arrive while the keeper is still
      // collecting responses. Stop its collection as well as local playout.
      if (recovery && (!requested || plan.serial !== recovery.serial)) {
        state.serial = plan.serial
        return close()
      }
      // Even an unsolicited newer decision retires the old senders. It
      // cannot authorise tracks the local user did not ask to publish.
      if (!requested || plan.serial !== requested.serial) {
        if (requested && plan.serial < requested.serial) {
          state.serial = plan.serial
          current?.close()
          return
        }
        state.serial = plan.serial
        queued = requested = undefined
        early.clear()
        current?.close()
        return
      }
      queued = { serial: plan.serial, expires: permit.expires, event: structuredClone(event) }
      current?.close()
      activate()
      return
    }
    if (!requested && !queued) {
      const next = readRtpChallenge(node!, event, secret, { call: call!, operator, epoch: room.epoch, device: room.device,
        participant: room.participant, sid: room.sid, join: join! }, Math.max(state.serial, invitation?.serial ?? 0))
      if (next) { invitation = next; respond(); return }
    }
    if (current && !current.signal.aborted) {
      counters.rejected++
      return
    }
    const opened = unwrapForwardedSignal(event, { recipientSk: secret, roomId: room.roomId })
    if (!opened || opened.from === room.device || !room.participants().some(v =>
      !v.agent && v.call && v.call.id === call && v.call.devices.includes(opened.from) &&
      v.callJoins?.[opened.from] && v.callProfiles?.[opened.from] === 2 && v.fleetwingDevices?.includes(opened.from))) return
    const previous = early.get(opened.from)
    if (previous ? previous.at >= opened.createdAt : early.size >= 31) return
    early.set(opened.from, { at: opened.createdAt, event: structuredClone(event) })
  }

  try {
    signal.addEventListener('abort', close, { once: true })
    off = room.onChange(live)
    await new Promise<void>((resolve, reject) => {
      refuse = reject
      timer = setTimeout(close, 10_000)
      subscription = relay.subscribeMonitored([{ kinds: [KINDS.SIGNAL_WRAP], '#p': [room.device] }],
        event => { try { receive(event) } catch { close() } }, {
          onRelay({ phase }) {
            if (phase === 'checking' && !connected) return
            if (phase !== 'complete' || !live()) return close()
            connected = true
            clearTimeout(timer)
            activate()
            resolve()
          },
        })
      if (lifetime.signal.aborted) subscription.unsubscribe()
    })
    refuse = undefined
    if (!live()) throw Error('Inactive node subscription')
    return {
      signal: lifetime.signal, close, sendKeeperEnvelope,
      // The first round belongs to this exact room subscription. A failed
      // round cannot be reissued against a different join on the same socket.
      keeperStart(session: RoomSession, target: NodeRoomRecord, carrier: RelayPoolClient, allowed: () => boolean) {
        if (session !== room || carrier !== relay || target.event.id !== node.event.id ||
            !live() || !connected || starting || current || requested || invitation || queued ||
            approved || publisher || recovery || state.serial !== 0)
          throw Error('Unavailable initial approval')
        starting = true
        // The generation writer uses the same live role check at final
        // socket dispatch, including a queued send after authentication.
        initialPermission = allowed
        return { operator, serial: 1, call, epoch: room.epoch, join,
          accepted: (digest: string) => live() && current?.digest === digest && current.verify() &&
            approved?.digest === digest && state.serial === 1 }
      },
      // A renewal can extend only the exact live, fully granted audience.
      // Keep the signed decision private even from the operator.
      async renewMeeting(authority: Uint8Array, policy: RtpRecoveryPolicy, announce?: (digest: string, expires: number) => Promise<void>) {
        const group = current, previous = approved
        if (renewing || !group || !previous || !live() || delivered !== group ||
            group.grantedDigest() !== previous.digest || !publisher?.complete)
          throw Error('Unavailable keeper renewal')
        const { plan, permit } = previous
        const issued = Math.floor(Date.now() / 1000)
        const expires = Math.min(issued + 270, node.endsAt ?? Infinity)
        if (expires <= permit.expires) throw Error('No later meeting deadline')
        const allowed = () => live() && current === group && group.verify() && approved === previous &&
          performance.now() < previous.deadline && Date.now() < permit.expires * 1000 &&
          plan.members.every(m => !room.removed.has(m.participant) && SLOT_ORDER.every(role =>
            !m.tracks[role] || policy(m.device, m.participant, role) === true))
        renewing = true
        try {
          if (!allowed()) throw Error('Renewal permission withdrawn')
          const next = signRtpPlan(node, plan, authority, issued, expires)
          const envelopes = sealRtpDecisions(node, plan, next, authority)
          const me = plan.members.findIndex(m => m.device === room.device)
          if (me < 0 || !allowed()) throw Error('Stale keeper renewal')
          await announce?.(group.digest, expires)
          if (!allowed()) throw Error('Renewal permission withdrawn')
          // The local reader is last so that a missing relay receipt
          // cannot be mistaken for a successfully extended meeting.
          await Promise.all(envelopes.map((event, i) =>
            i === me ? undefined : publishRoomSignal(relay, event, allowed)))
          if (!allowed()) throw Error('Renewal interrupted')
          await sendKeeperEnvelope(envelopes[me])
          if (!live() || current !== group || !group.verify() || approved?.permit.expires !== expires)
            throw Error('Unconfirmed keeper renewal')
          return { digest: group.digest, operator, expires }
        } catch (error) {
          if (current === group) close()
          throw error
        } finally { renewing = false }
      },
      async publish() {
        if (!live() || !current?.verify()) throw Error('Missing RTP approval')
        await publish(current)
      },
      grantedDigest: () => current && delivered === current && live() ? current.grantedDigest() : undefined,
      status: () => ({ ...counters, serial: state.serial, invited: invitation?.serial, buffered: early.size,
        automatic: !!publication?.automatic && publication.group === current }),
      request,
      // Called only after the old media has been torn down. Recheck the
      // user's live track choices when invited and again at authorisation.
      afterRemoval(consent: () => readonly TrackRole[], options?: { publishOnApproval: boolean }) {
        if (!live() || !current?.signal.aborted || !approved || approved.digest !== current.digest ||
            state.serial !== approved.plan.serial || requested || queued || recovery)
          throw Error('Unavailable removal recovery')
        publisher?.stop()
        publisher = initialPermission = undefined
        const round = removalRound(room, node, relay, lifetime.signal, approved, consent, sendKeeperEnvelope)
        current = approved = undefined
        counters = empty()
        recovery = round
        publication = delivered = undefined
        publishRecovery = options?.publishOnApproval === true
        recoveryTimer = setTimeout(close, 20_000)
        if (invitation) respond()
        return async (authority: Uint8Array, policy: RtpRecoveryPolicy, announce?: RtpAnnounce) => {
          if (!live() || recovery !== round || invitation || requested || queued)
            throw Error('Stale keeper recovery')
          try {
            return await round.approve(authority, (device, participant, role) =>
              state.serial <= round.serial && policy(device, participant, role), announce)
          } catch (e) {
            if (room.epoch === round.epoch && state.serial <= round.serial) close()
            throw e
          }
        }
      },
      next() {
        if (!live() || !current?.signal.aborted) throw Error('Previous generation has not retired')
        publisher?.stop()
        publisher = initialPermission = undefined
        current = approved = undefined
        counters = empty()
        publication = delivered = undefined
        activate()
        lifetime.signal.throwIfAborted()
      },
    }
  } catch (error) { close(); throw error }
}
