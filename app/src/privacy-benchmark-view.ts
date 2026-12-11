import { PRIVACY_BENCHMARK, scorePrivacyProfile } from './privacy-benchmark.js'

export function populatePrivacyBenchmark(list: HTMLElement): void {
  for (const profile of PRIVACY_BENCHMARK.profiles) {
    const score = scorePrivacyProfile(profile)
    const item = document.createElement('li')
    const details = document.createElement('details')
    const summary = document.createElement('summary')
    const name = document.createElement('strong')
    name.textContent = profile.app
    const mode = document.createElement('span')
    mode.className = 'note'
    mode.textContent = profile.mode
    const scores = document.createElement('span')
    scores.className = 'privacyBenchmarkScores'
    scores.textContent = score.total === null
      ? `Messages ${score.messageScore}/100 · Calls unavailable on this route`
      : `Messages ${score.messageScore}/100 · Calls ${score.callPoints}/${score.callingMax} · Overall ${score.total}/100`
    summary.append(name, mode, scores)
    const finding = document.createElement('p')
    finding.className = 'note'
    finding.textContent = profile.finding
    const points = document.createElement('ul')
    points.className = 'privacyBenchmarkPoints'
    for (const group of score.messaging) {
      const line = document.createElement('li')
      line.textContent = `${group.label} ${group.points}/${group.max}`
      points.append(line)
    }
    for (const check of score.callChecks ?? []) {
      const line = document.createElement('li')
      line.textContent = `${check.label} · ${check.points === null ? 'Unverified' : `${check.points}/${check.max}`}`
      points.append(line)
    }
    const unknownMessaging = score.messaging.flatMap(group => group.checks).filter(check => check.points === null)
    for (const check of unknownMessaging) {
      const line = document.createElement('li')
      line.textContent = `${check.label} · Unverified for this setup`
      points.append(line)
    }
    const evidence = document.createElement('ul')
    evidence.className = 'privacyBenchmarkSources'
    for (const [title, url] of Object.entries(profile.sources)) {
      const line = document.createElement('li')
      const link = document.createElement('a')
      link.href = url
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      link.textContent = title
      line.append(link)
      evidence.append(line)
    }
    details.append(summary, finding, points, evidence)
    item.append(details)
    list.append(item)
  }
}
