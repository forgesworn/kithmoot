export const PROGRAMME_PROTOCOL = 'kithmoot-programme-v1'
export const PROGRAMME_FRAME_BYTES = 256 * 1024
export const PROGRAMME_TICKET = /^(?:sf[12]-)?[0-9a-f]{64}$/

export function programmeMimeType(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 128 || !/^[ -~]+$/.test(value)) return false
  return value === SAPFLOW_SAMPLES || ['audio/webm', 'video/webm', 'audio/mp4', 'video/mp4'].includes(value.split(';', 1)[0]!.trim().toLowerCase())
}

// Keep the complete random ticket. The receiver selects the capture
// format and whether the producer needs a second video encoder.
export const SAPFLOW_SAMPLES = 'video/x-kithmoot-avc-aac-v1'
export const SAMPLE_HEADER = 9
export const SAMPLE_LIMIT = 1024 * 1024 - 5
export type ProgrammeMode = 'container' | 'single' | 'dual'
export function programmeMode(ticket: string): ProgrammeMode {
  return ticket.startsWith('sf1-') ? 'single' : ticket.startsWith('sf2-') ? 'dual' : 'container'
}
