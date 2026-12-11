import benchmark from '../../data/privacy-benchmark-v2.json'

export const PRIVACY_BENCHMARK = benchmark

type BenchmarkProfile = (typeof benchmark.profiles)[number]
type MessagingGroup = keyof BenchmarkProfile['messaging']
type BenchmarkCheck = (typeof benchmark.calling)[number]

const maxPoints = (check: BenchmarkCheck): number => Math.max(...check.credits)
const messagingMax = benchmark.messaging.flatMap(group => group.checks).reduce((sum, check) => sum + maxPoints(check), 0)
const callingMax = benchmark.calling.reduce((sum, check) => sum + maxPoints(check), 0)

function scoreChecks(checks: readonly BenchmarkCheck[], credits: Readonly<Record<string, number | null>>) {
  if (Object.keys(credits).length !== checks.length) throw new Error('Privacy benchmark is missing or adds checks')
  return checks.map(check => {
    const points = credits[check.id]
    if (points === undefined || (points !== null && !check.credits.includes(points))) {
      throw new Error(`Invalid privacy benchmark credit for ${check.id}`)
    }
    return { label: check.label, points, max: maxPoints(check) }
  })
}

export function scorePrivacyProfile(profile: Pick<BenchmarkProfile, 'messaging' | 'calling'>) {
  const messaging = benchmark.messaging.map(group => {
    const checks = scoreChecks(group.checks, profile.messaging[group.id as MessagingGroup])
    const points = checks.reduce((sum, check) => sum + (check.points ?? 0), 0)
    return { label: group.label, checks, points, max: group.checks.reduce((sum, check) => sum + maxPoints(check), 0) }
  })
  const messagePoints = messaging.reduce((sum, group) => sum + group.points, 0)
  const callChecks = profile.calling === null ? null : scoreChecks(benchmark.calling, profile.calling)
  const callPoints = callChecks?.reduce((sum, check) => sum + (check.points ?? 0), 0) ?? null
  const checks = [...messaging.flatMap(group => group.checks), ...(callChecks ?? [])]
  const unverifiedPoints = checks.reduce((sum, check) => sum + (check.points === null ? check.max : 0), 0)
  return {
    messaging,
    messageScore: Math.round(messagePoints * 100 / messagingMax),
    callChecks,
    callPoints,
    callingMax,
    total: callPoints === null ? null : messagePoints + callPoints,
    unverifiedPoints,
  }
}
