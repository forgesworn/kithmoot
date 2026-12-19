/** Rotating a node call relay login on a live connection.
 *
 * A scheduled login renewal restarts ICE on a healthy connection instead of
 * replacing it, so media, encoders and receivers carry on. The restart is
 * trusted only once the connection's selected pair runs over a relay candidate
 * gathered after the new login was installed: an ICE restart can otherwise
 * leave the old generation selected, on an allocation that dies with the old
 * login (see PR #686). Anything that cannot be proven falls back to replacing
 * the connection, as every renewal did before. */

/** Longest wait for proof that a restart moved to the new login. Ends before
 *  the protocol's own 15 s restart give-up. */
export const ROTATION_PROOF_MAX_MS = 14_000
/** A shorter window than this is not worth trying: rebuild instead. */
export const ROTATION_PROOF_MIN_MS = 5_000
/** Room left before the old login's deadline for a fallback replacement and
 *  its make-before-break handoff. */
export const ROTATION_MARGIN_MS = 25_000
export const ROTATION_POLL_MS = 1_000
/** How long a re-check keeps looking before it falls back: a restart from
 *  the far end can briefly leave the selected pair on the previous generation. */
export const ROTATION_RECHECK_MS = 5_000

/** How long a connection may spend proving an in-place rotation, or undefined
 *  when its old login has too little time left and it should be rebuilt. */
export function rotationWindow(oldDeadline: number, now: number): number | undefined {
  const window = Math.min(ROTATION_PROOF_MAX_MS, oldDeadline - now - ROTATION_MARGIN_MS)
  return Number.isFinite(window) && window >= ROTATION_PROOF_MIN_MS ? window : undefined
}

/** The ICE username fragment of the connection's current local description. */
export function localUfrag(peer: Pick<RTCPeerConnection, 'localDescription'>): string | undefined {
  const sdp = peer.localDescription?.sdp
  return sdp ? /^a=ice-ufrag:(\S+)\s*$/m.exec(sdp)?.[1] : undefined
}

/** What the selected pair's local candidate says about itself. `ufrag` is
 *  undefined when the engine does not report `usernameFragment`. */
export interface SelectedLocal { type?: string; ufrag?: string }

type Stat = { id: string; type: string; [field: string]: unknown }

/** The local candidate of the transport's selected pair, or undefined when no
 *  pair is selected yet. Never leaves this module in any log or report. */
export async function selectedLocal(peer: Pick<RTCPeerConnection, 'getStats'>): Promise<SelectedLocal | undefined> {
  const stats = new Map<string, Stat>()
  ;(await peer.getStats()).forEach((value: Stat) => { if (typeof value?.id === 'string') stats.set(value.id, value) })
  const transport = [...stats.values()].find(stat => stat.type === 'transport' && typeof stat.selectedCandidatePairId === 'string')
  // Engines without transport stats flag the selected pair itself.
  const pair = transport ? stats.get(transport.selectedCandidatePairId as string)
    : [...stats.values()].find(stat => stat.type === 'candidate-pair' && stat.selected === true)
  const local = typeof pair?.localCandidateId === 'string' ? stats.get(pair.localCandidateId) : undefined
  if (!local) return undefined
  return {
    type: typeof local.candidateType === 'string' ? local.candidateType : undefined,
    ufrag: typeof local.usernameFragment === 'string' ? local.usernameFragment : undefined,
  }
}

/** Proven: the selected pair runs over a relay candidate of a local ICE
 *  generation that began after the new login was installed. A later restart
 *  from the far end can move the current generation on while the selected
 *  pair stays on an earlier one; both were gathered with the new login. */
export function movedToNewLogin(selected: SelectedLocal | undefined, generations: ReadonlySet<string>): boolean {
  return selected?.type === 'relay' && !!selected.ufrag && generations.has(selected.ufrag)
}
