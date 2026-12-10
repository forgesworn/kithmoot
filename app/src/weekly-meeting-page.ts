import { readWeeklyLink, upcomingSession, weeklyCalendar } from './weekly-meeting.js'

const get = (id: string) => document.getElementById(id)!
const join = get('join') as HTMLAnchorElement
const include = get('include') as HTMLInputElement
const calendar = get('calendar') as HTMLButtonElement
const visitorTime = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })
let current: ReturnType<typeof readWeeklyLink> | undefined
let timer: ReturnType<typeof setTimeout>

function refresh(): void {
  clearTimeout(timer)
  if (!current) return
  const now = Date.now()
  const { schedule } = current
  const start = upcomingSession(schedule, now)
  get('status').textContent = start <= now ? 'Scheduled now' : 'Next meeting in your time zone'
  get('when').textContent = visitorTime.format(start)
  const day = new Intl.DateTimeFormat(undefined, { weekday: 'long', timeZone: schedule.zone }).format(start)
  get('series').textContent = 'Every ' + day + ' at ' + schedule.first.slice(11) + ' (' + schedule.zone + '), for ' + schedule.minutes + ' minutes.'
  const boundary = start > now ? start : start + schedule.minutes * 60_000
  timer = setTimeout(refresh, Math.min(boundary - now, 86_400_000))
}

function openSchedule(): void {
  clearTimeout(timer)
  include.checked = false
  try {
    current = readWeeklyLink(new URL(location.href))
    join.href = current.room.href
    get('title').textContent = current.schedule.title
    document.title = current.schedule.title + ' · KithMoot'
    refresh()
    get('meeting').hidden = false
  } catch {
    current = undefined
    get('meeting').hidden = true
    join.removeAttribute('href')
    document.title = 'Weekly meeting · KithMoot'
    get('title').textContent = 'Weekly meeting'
    get('status').textContent = 'This weekly invitation could not be opened. Ask the host for the complete link.'
  }
}

calendar.addEventListener('click', () => {
  if (!current) return
  const returnLink = new URL(location.href)
  returnLink.pathname = '/n/weekly.html'
  const data = weeklyCalendar(current.schedule, current.uid, new Date(), include.checked ? returnLink : undefined)
  const url = URL.createObjectURL(new Blob([data], { type: 'text/calendar;charset=utf-8' }))
  const download = document.createElement('a')
  download.href = url
  download.download = 'weekly-meeting.ics'
  document.body.append(download)
  download.click()
  download.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
})
window.addEventListener('hashchange', openSchedule)
window.addEventListener('pageshow', openSchedule)
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh() })
openSchedule()
