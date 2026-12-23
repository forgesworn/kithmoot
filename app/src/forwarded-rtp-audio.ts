import type { ParticipantView } from '../../src/session.js'
import type { RtpEndpoint } from '../../src/realtime/rtp-admission.js'
import type { TrackRole } from '../../src/types.js'

export interface RtpAudioRoles {
  readonly microphoneOwner: boolean
  readonly monitorOwner: boolean
  readonly audible: readonly string[]
}

export interface RtpMediaRoles extends RtpAudioRoles {
  readonly screens: readonly { id: string; reference: string }[]
}

/** Restrict a verified generation to the current room roles. A presence
 * advert can withhold a publication, never add one. Its track identifier
 * is independent of the private publication and must stay that way.
 * Recompute on every roster change, including a same-account handover. */
export function rtpMediaRoles(local: string, call: string, members: readonly RtpEndpoint[],
  people: readonly ParticipantView[], retired?: ReadonlyMap<string, ReadonlySet<string>>): RtpMediaRoles {
  const mine = members.find(m => m.device === local)
  if (!mine) throw Error('Inactive audio participant')
  const byAccount = new Map(people.map(p => [p.participant, p]))
  if (byAccount.size !== people.length) throw Error('Ambiguous audio participant')
  const owner = byAccount.get(mine.participant)
  const audible: string[] = []
  const screens: { id: string; reference: string }[] = []
  for (const member of members) {
    const { participant, device, tracks } = member
    const view = byAccount.get(participant)
    if (!view || view.agent || view.call?.id !== call || !view.call.devices.includes(device) ||
        !view.devices.includes(device) || view.callJoins?.[device] !== member.join ||
        view.sids?.[device] !== member.sid) throw Error('Stale audio participant')
    const live = (role: TrackRole) => {
      const rows = view.tracks.filter(t => t.device === device && t.role === role)
      return rows.length === 1 && !rows[0].muted && !retired?.get(device)?.has(rows[0].trackId)
        ? rows[0].trackId : undefined
    }
    const reference = live('screen')
    // A monitor handover silences sound. It cannot hide a presentation,
    // including one sent by another device on the same account.
    if (device !== local && tracks.screen && reference) screens.push({ id: tracks.screen, reference })
    if (participant === mine.participant || owner?.monitor !== local) continue
    if (tracks.mic && view.mic === device && live('mic')) audible.push(tracks.mic)
    const sound = tracks['screen-audio']
    if (tracks.screen && sound && reference && live('screen-audio')) audible.push(sound)
  }
  return { microphoneOwner: !!mine.tracks.mic && owner?.mic === local,
    monitorOwner: owner?.monitor === local, audible, screens }
}
