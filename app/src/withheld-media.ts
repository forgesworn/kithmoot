/**
 * What this device is keeping off screen and out of its speakers, in words.
 *
 * A call's meeting policy can keep someone's sound and pictures off this
 * device: meeting mode plays only speakers, an invited stage only those
 * seated on it. That is allowed. Doing it silently is not: when a device the
 * policy keeps off is actually sending, through relay lag, a second device,
 * a rejoin or an app that ignores the policy, the person watching is told
 * what they are not being shown and why (#1281).
 *
 * On screen only. None of this goes into a recording, a broadcast, the
 * diagnostics or storage.
 */

export type WithheldReason = 'speaker' | 'stage'

export interface Withheld {
  name: string
  reason: WithheldReason
  share: boolean
  video: boolean
  audio: boolean
}

/** The few words on the person's tile. */
export function withheldMark(reason: WithheldReason): string {
  return reason === 'stage' ? 'Not on the stage' : 'Not a speaker'
}

const sending = (w: Withheld): boolean => w.share || w.video || w.audio

function names(list: Withheld[]): string {
  const shown = list.length > 4 ? list.slice(0, 3).map(w => w.name) : list.map(w => w.name)
  const rest = list.length - shown.length
  if (rest > 0) return `${shown.join(', ')} and ${rest} others`
  return shown.length === 1 ? shown[0]! : `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}`
}

function doing(w: Withheld): string {
  const sight = w.share ? 'sharing a screen' : ''
  const sent = [w.video ? 'video' : '', w.audio ? 'sound' : ''].filter(Boolean).join(' and ')
  return [sight, sent && `sending ${sent}`].filter(Boolean).join(' and ')
}

/**
 * One sentence for the call's notice line, or '' when nothing is withheld
 * from anybody who is sending.
 */
export function withheldNote(list: Withheld[]): string {
  const senders = list.filter(sending)
  if (senders.length === 0) return ''
  const stage = senders.some(w => w.reason === 'stage')
  const seen = senders.some(w => w.share || w.video), heard = senders.some(w => w.audio)
  const verbs = seen && heard ? 'showing or playing' : seen ? 'showing' : 'playing'
  if (senders.length === 1) {
    const w = senders[0]!
    const rule = stage ? "isn't on the stage" : "isn't a speaker in this meeting"
    return `${w.name} is ${doing(w)}, but ${rule}, so this app isn't ${verbs} it.`
  }
  const rule = stage ? "aren't on the stage" : "aren't speakers in this meeting"
  return `${names(senders)} are sending sound or video, but ${rule}, so this app isn't showing or playing it.`
}
