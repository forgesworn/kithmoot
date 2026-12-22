import { fitsRemoteCapacity } from './capacity.js'
import type { SourceBinding } from './adapter.js'

/**
 * Build the receiver and operator inputs for one gallery at connection time.
 * Supply only authenticated remote bindings already approved for this
 * listener. Visibility can narrow camera video, never grant a publication.
 * Keep audio and approved presentations independent of the camera grid.
 */
export function planRealtimeSubscriptions(
  sources: readonly SourceBinding[],
  visibleCameraIds: ReadonlySet<string>,
): { remote: SourceBinding[]; subscriptions: string[] } {
  if (!fitsRemoteCapacity(sources)) throw new Error('Too many realtime sources')
  const remote: SourceBinding[] = []
  const subscriptions: string[] = []
  const seen = new Set<string>()
  for (const { sender, role, audio, video } of sources) {
    if ((role !== 'camera' && role !== 'screen') || (!audio && !video) || !/^[a-f0-9]{64}$/.test(sender))
      throw new Error('Invalid source binding')
    for (const publication of [video, audio]) {
      if (!publication) continue
      if (publication.sender !== sender || !/^[a-f0-9]{32}$/.test(publication.id) || seen.has(publication.id))
        throw new Error('Invalid or duplicate realtime publication')
      seen.add(publication.id)
    }
    const picture = video && (role === 'screen' || visibleCameraIds.has(video.id)) ? video : undefined
    if (!picture && !audio) continue
    remote.push({ sender, role, ...(picture && { video: { ...picture } }), ...(audio && { audio: { ...audio } }) })
    if (picture) subscriptions.push(picture.id)
    if (audio) subscriptions.push(audio.id)
  }
  return { remote, subscriptions }
}
