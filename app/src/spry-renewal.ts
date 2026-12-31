import { localUfrag, movedToNewLogin, ROTATION_POLL_MS, ROTATION_PROOF_MAX_MS, selectedLocal } from '../../src/node-call-rotation.js'
import type { PeerFactory } from '../../src/peer.js'

// Both devices can receive fresh logins a few seconds apart. Delaying
// from receipt on only one side can line their restart offers up exactly.
// Give each side a different turn on the same eight-second clock, spread
// across pairs. This only paces voluntary renewals. Glare handling and
// proof of a selected relay still apply with skewed clocks or late timers.
// Keep this calculation in step with Android's relayLoginDelayMs.
export function relayLoginDelayMs(local: string, remote: string, connected: boolean, now: number): number {
  if (!connected || !remote) return local < remote ? 2 * ROTATION_POLL_MS : 0
  const half = 4_000
  const prefix = (key: string) => Number.parseInt(key.slice(0, 4), 16) || 0
  const offset = (prefix(local) + prefix(remote)) % half + (local < remote ? half : 0)
  return (offset + 2 * half - now % (2 * half)) % (2 * half)
}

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
  renew(pc: RTCPeerConnection, waitMs: number, relayOnly: boolean): boolean {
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
    timer = setTimeout(check, waitMs)
    return true
  }
}
