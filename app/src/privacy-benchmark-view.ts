import { PRIVACY_BENCHMARK, scorePrivacyProfile } from './privacy-benchmark.js'

function checkItem(check: { label: string; points: number | null; max: number }): HTMLLIElement {
  const item = document.createElement('li')
  const result = check.points === null ? `Unverified, up to ${check.max} points` : `${check.points}/${check.max}`
  item.textContent = `${check.label} · ${result}`
  return item
}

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
    details.append(summary, finding)
    if (score.unverifiedPoints > 0) {
      const pending = document.createElement('p')
      pending.className = 'note'
      pending.textContent = `Unverified checks could add up to ${score.unverifiedPoints} raw points for this setup.`
      details.append(pending)
    }
    const points = document.createElement('ul')
    points.className = 'privacyBenchmarkPoints'
    const groups = [...score.messaging]
    if (score.callChecks !== null && score.callPoints !== null) {
      groups.push({ label: 'Calling', points: score.callPoints, max: score.callingMax, checks: score.callChecks })
    }
    for (const group of groups) {
      const line = document.createElement('li')
      line.textContent = `${group.label} ${group.points}/${group.max}`
      const checks = document.createElement('ul')
      checks.append(...group.checks.map(checkItem))
      line.append(checks)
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
    details.append(points, evidence)
    item.append(details)
    list.append(item)
  }
}
