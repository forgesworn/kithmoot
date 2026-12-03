/**
 * Which of a person's devices on one call holds the microphone and which
 * plays the sound.
 *
 * Since 3 December 2026 the two move together. A person with a phone and a
 * laptop on the same call used to be able to end up with the microphone on
 * one and the sound on the other, without being told: no echo canceller
 * then has the far end's audio as its reference, and the other caller hears
 * themself. So turning the microphone on where it was not, or the call's
 * one control for moving it ("Use mic and sound here"), takes the sound as
 * well. Splitting them is still possible, for somebody wearing headphones,
 * but only as a deliberate second choice behind More ("Mic only here",
 * "Sound only here"). A second device of the same person still joins with
 * neither.
 *
 * The roles themselves are claims in presence, resolved per person by
 * `resolveSingularRoles`; this is the app's side of them.
 */

/** What this device sees of its person's roles. `micHolder` and
 *  `soundHolder` are the devices the roster resolved, if any. */
export interface OwnRoles {
  /** More than one of this person's devices is in the room. */
  twoDevices: boolean
  micHolder: string | undefined
  /** This device plays the call's sound (see `renderCallMedia`). */
  soundHere: boolean
  me: string
}

/**
 * Whether turning the microphone on here also takes the sound.
 *
 * Unmuting a microphone this device already holds is only that: the sound
 * stays where it is, so a split the person chose survives a mute and an
 * unmute. Bringing the microphone here from another device, or switching it
 * on where nobody had it, brings the sound too, unless the person asked for
 * the microphone only.
 */
export function micTakesSound(micRoleHere: boolean, choice: 'both' | 'mic-only'): boolean {
  return !micRoleHere && choice === 'both'
}

/** Whether this device must give its microphone up: another of the
 *  person's devices holds the role and this one still has a track. It is
 *  stopped, not merely muted, so the device that gave it up is not left
 *  holding an open microphone nobody is listening to. */
export function mustGiveUpMic(micHolder: string | undefined, me: string, hasTrack: boolean): boolean {
  return hasTrack && micHolder !== undefined && micHolder !== me
}

/** The line under the call controls for a person on two devices, and which
 *  of the three ways of moving things here are offered. */
export interface OtherDeviceLine {
  text: string
  /** "Mic and sound are on your other device": one sentence for both. */
  bothElsewhere: boolean
  /** The primary control, "Use mic and sound here". */
  useBoth: boolean
  /** The deliberate split, behind More: offered only while neither is here,
   *  which is the only time it differs from the primary control. */
  micOnly: boolean
  soundOnly: boolean
}

export function otherDeviceLine({ twoDevices, micHolder, soundHere, me }: OwnRoles): OtherDeviceLine {
  const micElsewhere = micHolder !== undefined && micHolder !== me
  const micHere = micHolder === me
  const bothElsewhere = twoDevices && !soundHere && micElsewhere
  const text = !twoDevices ? ''
    : soundHere ? 'Sound plays on this device.'
    : bothElsewhere ? 'Mic and sound are on your other device.'
    : 'Sound plays on your other device.'
  const neitherHere = twoDevices && !soundHere && !micHere
  return {
    text,
    bothElsewhere,
    useBoth: twoDevices && (!soundHere || micElsewhere),
    micOnly: neitherHere,
    soundOnly: neitherHere,
  }
}

/** Whether a remote voice plays here. Never this person's own devices, never
 *  after Leave, never somebody meeting mode keeps off the stage, and only on
 *  the device that holds the sound. */
export function remotePlaybackMuted({ soundHere, leftCall, ownDevice, gated }: { soundHere: boolean; leftCall: boolean; ownDevice: boolean; gated: boolean }): boolean {
  return !soundHere || leftCall || ownDevice || gated
}
