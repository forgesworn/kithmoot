/**
 * Agent file-processing capabilities and pre-Send staged attachment guidance (G9).
 *
 * Pure and offline: determines support solely from each agent's declared
 * capabilities and the staged file's local MIME type and byte size. Never
 * fetches a file, never contacts a remote service, and keeps human recipients
 * visible as able to receive any file the room permits.
 */

export const MAX_AGENT_FILE_CAPABILITY_TYPES = 32
export const MAX_AGENT_FILE_CAPABILITY_TYPE_LENGTH = 96
export const AGENT_CAPABILITY_STALE_SECONDS = 3600

const EXACT_OR_WILDCARD_MIME = /^([a-z0-9][a-z0-9!#$&^_.+-]{0,40})\/(\*|[a-z0-9][a-z0-9!#$&^_.+-]{0,50})$/
const EXACT_MIME = /^([a-z0-9][a-z0-9!#$&^_.+-]{0,40})\/([a-z0-9][a-z0-9!#$&^_.+-]{0,50})$/

export interface AgentFileCapabilities {
  /** Lower-case MIME types or `type/*` wildcards (e.g. `text/plain`, `image/*`).
   *  An empty array explicitly declares that the agent processes no file types. */
  accepts: string[]
  /** Optional maximum file size in bytes the agent can process. */
  maxBytes?: number
  /** Unix seconds when the agent asserted these capabilities. */
  updatedAt: number
}

export interface StagedFileInfo {
  /** Local filename or label shown to the sender. */
  name: string
  /** Declared local MIME type (parameters like `;charset=utf-8` are stripped). */
  type?: string
  /** File size in bytes when known locally. */
  size?: number
}

export interface RoomAgentCapabilitySubject {
  participant: string
  name?: string
  present: boolean
  /** Explicitly targeted (e.g. via @mention or agent channel). */
  targeted?: boolean
  capabilities?: AgentFileCapabilities
}

export type AgentFileSupport = 'supported' | 'unsupported' | 'unknown'

export type AgentFileSupportReason =
  | 'matches-type'
  | 'unsupported-type'
  | 'exceeds-size'
  | 'no-declared-types'
  | 'capabilities-missing'
  | 'capabilities-stale'
  | 'agent-absent'
  | 'unknown-file-type'

export interface AgentFileVerdict {
  agentParticipant: string
  agentName: string
  fileName: string
  fileType?: string
  support: AgentFileSupport
  reason: AgentFileSupportReason
}

export interface StagedAgentGuidance {
  verdicts: AgentFileVerdict[]
  /** True when at least one staged file is unsupported or unknown for a relevant agent. */
  hasWarning: boolean
  /** True when at least one non-agent person is also in the room. */
  hasHumanRecipients: boolean
  /** Short, honest pre-Send lines for UI display. */
  lines: string[]
  /** Always clarifies that an agent unable to process a file may still receive it as a room member. */
  memberNotice?: string
}

/** Normalise a MIME type string (stripping parameters) or return undefined. */
export function normaliseMimeType(raw: unknown, allowWildcard = false): string | undefined {
  if (typeof raw !== 'string') return undefined
  const base = raw.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (!base || base.length > MAX_AGENT_FILE_CAPABILITY_TYPE_LENGTH) return undefined
  const pattern = allowWildcard ? EXACT_OR_WILDCARD_MIME : EXACT_MIME
  return pattern.test(base) ? base : undefined
}

/** Sanitise an untrusted `fileCapabilities` object off a roster entry or config.
 *  Returns undefined when malformed so legacy or unknown agents read cleanly as unknown. */
export function sanitiseAgentFileCapabilities(
  raw: unknown,
  opts: { maxUpdatedAt?: number } = {},
): AgentFileCapabilities | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  if (!Array.isArray(obj.accepts)) return undefined
  if (typeof obj.updatedAt !== 'number' || !Number.isSafeInteger(obj.updatedAt) || obj.updatedAt <= 0) return undefined
  if (opts.maxUpdatedAt !== undefined && obj.updatedAt > opts.maxUpdatedAt) return undefined

  const accepts: string[] = []
  const seen = new Set<string>()
  for (const item of obj.accepts) {
    const clean = normaliseMimeType(item, true)
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    accepts.push(clean)
    if (accepts.length >= MAX_AGENT_FILE_CAPABILITY_TYPES) break
  }

  let maxBytes: number | undefined
  if (obj.maxBytes !== undefined) {
    if (typeof obj.maxBytes !== 'number' || !Number.isSafeInteger(obj.maxBytes) || obj.maxBytes <= 0) return undefined
    maxBytes = obj.maxBytes
  }

  return {
    accepts,
    ...(maxBytes !== undefined ? { maxBytes } : {}),
    updatedAt: obj.updatedAt,
  }
}

export function mimeMatchesCapability(fileMime: string, declared: readonly string[]): boolean {
  const clean = normaliseMimeType(fileMime, false)
  if (!clean) return false
  const slash = clean.indexOf('/')
  const wildcard = `${clean.slice(0, slash)}/*`
  for (const pattern of declared) {
    if (pattern === clean || pattern === wildcard) return true
  }
  return false
}

export function assessFileForAgent(
  file: StagedFileInfo,
  agent: RoomAgentCapabilitySubject,
  nowSeconds: number,
  staleAfterSeconds = AGENT_CAPABILITY_STALE_SECONDS,
): AgentFileVerdict {
  const agentName = agent.name?.trim() || agent.participant.slice(0, 8)
  const fileType = normaliseMimeType(file.type, false)
  const base = {
    agentParticipant: agent.participant,
    agentName,
    fileName: file.name || 'File',
    ...(fileType !== undefined ? { fileType } : {}),
  }

  if (!agent.present) {
    return { ...base, support: 'unknown', reason: 'agent-absent' }
  }
  const caps = agent.capabilities
  if (!caps) {
    return { ...base, support: 'unknown', reason: 'capabilities-missing' }
  }
  if (!Number.isSafeInteger(nowSeconds) || nowSeconds - caps.updatedAt > staleAfterSeconds || caps.updatedAt > nowSeconds + 300) {
    return { ...base, support: 'unknown', reason: 'capabilities-stale' }
  }
  if (caps.accepts.length === 0) {
    return { ...base, support: 'unsupported', reason: 'no-declared-types' }
  }
  if (!fileType) {
    return { ...base, support: 'unknown', reason: 'unknown-file-type' }
  }
  if (!mimeMatchesCapability(fileType, caps.accepts)) {
    return { ...base, support: 'unsupported', reason: 'unsupported-type' }
  }
  if (caps.maxBytes !== undefined && file.size !== undefined && Number.isFinite(file.size) && file.size > caps.maxBytes) {
    return { ...base, support: 'unsupported', reason: 'exceeds-size' }
  }
  return { ...base, support: 'supported', reason: 'matches-type' }
}

/**
 * Assess staged files against the room's relevant agents before Send.
 *
 * When one or more agents are explicitly targeted (for example via @mention),
 * guidance focuses on those targeted agents; otherwise it covers all agents in
 * the room. Human recipients remain explicitly visible.
 */
export function assessStagedFilesForAgents(
  files: readonly StagedFileInfo[],
  agents: readonly RoomAgentCapabilitySubject[],
  nowSeconds: number,
  opts: { humanRecipientCount?: number; staleAfterSeconds?: number } = {},
): StagedAgentGuidance {
  const hasHumanRecipients = (opts.humanRecipientCount ?? 0) > 0
  if (!files.length || !agents.length) {
    return { verdicts: [], hasWarning: false, hasHumanRecipients, lines: [] }
  }

  const targeted = agents.filter(agent => agent.targeted)
  const relevant = targeted.length ? targeted : agents
  const staleAfter = opts.staleAfterSeconds ?? AGENT_CAPABILITY_STALE_SECONDS
  const verdicts: AgentFileVerdict[] = []

  for (const agent of relevant) {
    for (const file of files) {
      verdicts.push(assessFileForAgent(file, agent, nowSeconds, staleAfter))
    }
  }

  const lines: string[] = []
  let hasWarning = false

  for (const agent of relevant) {
    const mine = verdicts.filter(v => v.agentParticipant === agent.participant)
    const label = agent.name?.trim() || agent.participant.slice(0, 8)
    const supported = mine.filter(v => v.support === 'supported')
    const unsupported = mine.filter(v => v.support === 'unsupported')
    const unknown = mine.filter(v => v.support === 'unknown')

    if (unsupported.length || unknown.length) hasWarning = true

    if (supported.length === mine.length) {
      lines.push(mine.length === 1
        ? `${label} reports support for ${mine[0]!.fileName}.`
        : `${label} reports support for all ${mine.length} staged files.`)
      continue
    }

    const parts: string[] = []
    if (supported.length) {
      parts.push(`supports ${supported.map(v => v.fileName).join(', ')}`)
    }
    if (unsupported.length) {
      const sizeOnly = unsupported.every(v => v.reason === 'exceeds-size')
      parts.push(sizeOnly
        ? `cannot process ${unsupported.map(v => v.fileName).join(', ')} (over its size limit)`
        : `does not report support for ${unsupported.map(v => v.fileName).join(', ')}`)
    }
    if (unknown.length) {
      const stale = unknown.every(v => v.reason === 'capabilities-stale')
      const absent = unknown.every(v => v.reason === 'agent-absent')
      parts.push(stale
        ? `file support is unknown (stale capabilities) for ${unknown.map(v => v.fileName).join(', ')}`
        : absent
          ? `file support is unknown (currently offline) for ${unknown.map(v => v.fileName).join(', ')}`
          : `file support is unknown for ${unknown.map(v => v.fileName).join(', ')}`)
    }
    lines.push(`${label}: ${parts.join('; ')}.`)
  }

  const memberNotice = hasWarning
    ? hasHumanRecipients
      ? 'An agent that cannot process a file may still receive it as a room member. People in this room can still receive every file.'
      : 'An agent that cannot process a file may still receive it as a room member.'
    : undefined

  return {
    verdicts,
    hasWarning,
    hasHumanRecipients,
    lines,
    ...(memberNotice ? { memberNotice } : {}),
  }
}
