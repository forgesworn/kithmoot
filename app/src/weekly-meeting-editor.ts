import { sanitiseDisplayName } from '../../src/display-name.js'

interface Host {
  room: string
  name?: string
  key: Uint8Array
}

export function weeklyMeetingEditor(host: () => Host | undefined, copy: () => Promise<boolean>): () => void {
  const panel = document.getElementById('weeklyEditor') as HTMLDetailsElement
  const form = document.getElementById('weeklyForm') as HTMLFormElement
  const title = document.getElementById('weeklyTitle') as HTMLInputElement
  const first = document.getElementById('weeklyFirst') as HTMLInputElement
  const zone = document.getElementById('weeklyZone') as HTMLSelectElement
  const minutes = document.getElementById('weeklyMinutes') as HTMLInputElement
  const result = document.getElementById('weeklyResult')!
  const link = document.getElementById('weeklyUrl') as HTMLInputElement
  const preview = document.getElementById('weeklyPreview') as HTMLAnchorElement
  const status = document.getElementById('weeklyStatus')!
  let invitation: string | undefined
  let revision = 0
  const clearResult = () => {
    revision++
    result.hidden = true
    link.value = ''
    preview.removeAttribute('href')
    status.textContent = ''
  }

  panel.addEventListener('toggle', async () => {
    if (!panel.open || zone.options.length) return
    try {
      const { tzlib_get_timezones } = await import('timezones-ical-library')
      if (zone.options.length) return
      const zones = tzlib_get_timezones()
      if (Array.isArray(zones)) zone.replaceChildren(...zones.map(name => new Option(name, name)))
      zone.value = Intl.DateTimeFormat().resolvedOptions().timeZone
      if (!zone.value) zone.value = 'UTC'
      status.textContent = ''
    } catch {
      status.textContent = 'Time zones could not be loaded. Reopen the weekly meeting form to retry.'
    }
  })
  form.addEventListener('input', clearResult)
  form.addEventListener('submit', async event => {
    event.preventDefault()
    const initialRoom = host()?.room
    if (!initialRoom) return
    const schedule = { title: sanitiseDisplayName(title.value) ?? '', first: first.value, zone: zone.value, minutes: minutes.valueAsNumber }
    const before = revision
    try {
      const { weeklyLink } = await import('./weekly-meeting.js')
      const current = host()
      if (!current || current.room !== initialRoom || before !== revision) return
      const url = weeklyLink(new URL(current.room), schedule, current.key)
      link.value = url.href
      preview.href = url.href
      result.hidden = false
      status.textContent = 'Weekly link ready.'
      link.focus()
    } catch (error) {
      if (host()?.room === initialRoom) status.textContent = error instanceof Error ? error.message : 'This weekly meeting could not be created.'
    }
  })
  document.getElementById('weeklyCopy')!.addEventListener('click', async () => {
    if (!host() || result.hidden) return
    const room = invitation
    const copied = await copy()
    if (room === invitation && !result.hidden) status.textContent = copied ? 'Weekly link copied.' : 'Select the weekly link and copy it.'
  })
  return () => {
    const current = host()
    panel.hidden = !current
    if (invitation === current?.room) return
    invitation = current?.room
    panel.open = false
    form.reset()
    clearResult()
    title.value = current?.name || 'Weekly meeting'
    const now = new Date()
    const localDay = new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10)
    first.value = localDay + 'T20:00'
    zone.value = Intl.DateTimeFormat().resolvedOptions().timeZone
    if (!zone.value) zone.value = 'UTC'
  }
}
