export interface ReleaseNotes { id: string; date: string; title: string; changes: string[]; desktopVersion?: string }
export function parseReleaseNotes(value: unknown): ReleaseNotes | undefined {
  if (!value || typeof value !== 'object') return
  const v = value as Record<string, unknown>
  const short = (s: unknown, max: number): s is string => typeof s === 'string' && s.length > 0 && s.length <= max
  if (!short(v.id, 100) || !short(v.title, 200) || !short(v.date, 80) || !Array.isArray(v.changes) || !v.changes.length || v.changes.length > 20 || !v.changes.every(c => short(c, 1000))) return
  if (v.desktopVersion !== undefined && !short(v.desktopVersion, 80)) return
  return { id: v.id, date: v.date, title: v.title, changes: v.changes as string[], ...(v.desktopVersion ? { desktopVersion: v.desktopVersion as string } : {}) }
}

export function webNotesFor(value: unknown): ReleaseNotes | undefined {
  const notes = parseReleaseNotes(value)
  if (notes && !notes.desktopVersion) return notes
}

export function desktopNotesFor(records: unknown, version: string): ReleaseNotes | undefined {
  const target = version.replace(/^v/, '')
  if (!target || !Array.isArray(records)) return
  const matches = records.filter(record => record?.desktopVersion === target)
  if (matches.length === 1) return parseReleaseNotes({ ...matches[0], id: `desktop-${target}` })
}
