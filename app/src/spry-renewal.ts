import { localUfrag, movedToNewLogin, ROTATION_POLL_MS, ROTATION_PROOF_MAX_MS, selectedLocal } from '../../src/node-call-rotation.js'
import type { PeerFactory } from '../../src/peer.js'

/** A slot peer ignores negotiationneeded. A new relay login needs its signed
 * restart offer and a selected relay candidate from the new ICE generation.
 * Leave the normal network-loss repair armed after an in-place renewal.
 * An ordinary peer offers by itself when its ICE is restarted, so it is never
 * registered here. */
export class SpryRenewals {
  readonly #peers = new WeakMap<RTCPeerConnection, {
    restart: () => void
    settled: () => void
    rebuild: () => void
    cancel?: () => void
  }>()

  readonly register: NonNullable<PeerFactory['onIceRestartReady']> = (peer, restart, settled, rebuild, fixedSlots) => {
    if (fixedSlots && settled && rebuild) this.#peers.set(peer as unknown as RTCPeerConnection, { restart, settled, rebuild })
  }

  /** Called after installing the login. Stagger by device order so a batch
   * of simultaneous renewals usually needs only one offer per pair.
   * Unless the call is `relayOnly`, it may be going direct. Such a call does
   * not depend on the login, so it is neither restarted nor replaced. */
  renew(pc: RTCPeerConnection, defer: boolean, relayOnly: boolean): boolean {
    const owner = this.#peers.get(pc)
    if (!owner) return false
    owner.cancel?.()
    const old = localUfrag(pc)
    const generations = new Set<string>()
    let restarted = false
    let relayed = relayOnly
    let timer: ReturnType<typeof setTimeout>
    const stop = () => {
      clearTimeout(timer)
      clearTimeout(deadline)
      pc.removeEventListener('signalingstatechange', note)
      owner.cancel = undefined
    }
    const note = () => {
      if (pc.signalingState === 'closed') { stop(); return }
      const next = localUfrag(pc)
      if (next && next !== old) generations.add(next)
    }
    const check = async () => {
      if (owner.cancel !== stop) return
      if (pc.signalingState === 'closed') { stop(); return }
      if (pc.signalingState === 'stable' && pc.currentRemoteDescription) {
        const selected = pc.connectionState === 'connected' ? await selectedLocal(pc).catch(() => undefined) : undefined
        if (owner.cancel !== stop) return
        // An offer may have started while the stats were read.
        if (pc.signalingState === 'stable') {
          note()
          if (!relayOnly && selected?.type) {
            relayed = selected.type === 'relay'
            if (!relayed) {
              stop()
              if (restarted) owner.settled()
              return
            }
          }
          if (!restarted && !generations.size) {
            restarted = true
            owner.restart()
          } else if (pc.connectionState === 'connected' && movedToNewLogin(selected, generations)) {
            stop()
            owner.settled()
            return
          }
        }
      }
      timer = setTimeout(check, ROTATION_POLL_MS)
    }
    // A lost answer or a browser retaining the old allocation must not
    // strand the pair when that allocation expires. Replace only this pair.
    const deadline = setTimeout(() => {
      stop()
      if (relayed && pc.signalingState !== 'closed') owner.rebuild()
    }, ROTATION_PROOF_MAX_MS)
    owner.cancel = stop
    pc.addEventListener('signalingstatechange', note)
    timer = setTimeout(check, defer ? 2 * ROTATION_POLL_MS : 0)
    return true
  }
}
