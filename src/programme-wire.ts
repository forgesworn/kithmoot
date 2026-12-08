export const PROGRAMME_PROTOCOL = 'kithmoot-programme-v1'
export const PROGRAMME_FRAME_BYTES = 256 * 1024
export const PROGRAMME_TICKET = /^[0-9a-f]{64}$/

export function programmeMimeType(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 128 || !/^[ -~]+$/.test(value)) return false
  return ['audio/webm', 'video/webm', 'audio/mp4', 'video/mp4'].includes(value.split(';', 1)[0]!.trim().toLowerCase())
}
