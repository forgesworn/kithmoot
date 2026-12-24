import type { SourceBinding } from './adapter.js'

// A listener in a 32-person call can receive 31 microphone/camera pairs
// plus two screen/audio pairs. Keep the existing camera pool bound.
export const MAX_CAMERAS = 32
export const MAX_REMOTE_SOURCES = 31 + 2
export const MAX_SUBSCRIPTIONS = 2 * MAX_REMOTE_SOURCES

export function fitsRemoteCapacity(sources: readonly SourceBinding[]): boolean {
  return sources.length <= MAX_REMOTE_SOURCES && sources.filter(s => s.role === 'camera').length <= MAX_CAMERAS
}
