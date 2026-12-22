import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  assessFileForAgent,
  assessStagedFilesForAgents,
  normaliseMimeType,
  sanitiseAgentFileCapabilities,
  type RoomAgentCapabilitySubject,
  type StagedFileInfo,
} from './agent-file-capabilities.js'

const vector = JSON.parse(readFileSync(new URL('../vectors/agent-file-capabilities-v1.json', import.meta.url), 'utf8')) as {
  nowSeconds: number
  staleAfterSeconds: number
  cases: Array<{
    name: string
    file: StagedFileInfo
    agent: RoomAgentCapabilitySubject
    expected: { support: string; reason: string }
  }>
}

describe('agent file capabilities', () => {
  it('matches every shared cross-client vector', () => {
    for (const c of vector.cases) {
      const verdict = assessFileForAgent(c.file, c.agent, vector.nowSeconds, vector.staleAfterSeconds)
      expect({ case: c.name, support: verdict.support, reason: verdict.reason }).toEqual({
        case: c.name,
        support: c.expected.support,
        reason: c.expected.reason,
      })
    }
  })

  it('sanitises capability payloads and rejects malformed or future-skewed entries', () => {
    expect(normaliseMimeType('TEXT/PLAIN; charset=utf-8')).toBe('text/plain')
    expect(normaliseMimeType('image/*', false)).toBeUndefined()
    expect(normaliseMimeType('image/*', true)).toBe('image/*')
    expect(sanitiseAgentFileCapabilities({ accepts: ['Image/*', 'text/plain; charset=utf-8', 'invalid', 'image/*'], maxBytes: 1024, updatedAt: 100 })).toEqual({
      accepts: ['image/*', 'text/plain'],
      maxBytes: 1024,
      updatedAt: 100,
    })
    expect(sanitiseAgentFileCapabilities({ accepts: ['text/plain'], maxBytes: -1, updatedAt: 100 })).toBeUndefined()
    expect(sanitiseAgentFileCapabilities({ accepts: ['text/plain'], updatedAt: 200 }, { maxUpdatedAt: 100 })).toBeUndefined()
    expect(sanitiseAgentFileCapabilities({ accepts: 'text/plain', updatedAt: 100 })).toBeUndefined()
  })

  it('explains mixed selections, targeted agent switches, restored drafts and keeps human recipients visible', () => {
    const now = 1_800_000_000
    const tally: RoomAgentCapabilitySubject = {
      participant: 'a'.repeat(64),
      name: 'Tally',
      present: true,
      targeted: true,
      capabilities: { accepts: ['text/plain', 'image/*'], maxBytes: 4_000_000, updatedAt: now - 30 },
    }
    const pdfBot: RoomAgentCapabilitySubject = {
      participant: 'b'.repeat(64),
      name: 'DocBot',
      present: true,
      capabilities: { accepts: ['application/pdf'], updatedAt: now - 30 },
    }
    const mixed: StagedFileInfo[] = [
      { name: 'photo.png', type: 'image/png', size: 120_000 },
      { name: 'report.pdf', type: 'application/pdf', size: 500_000 },
    ]

    // When Tally is explicitly targeted, DocBot is not queried and human recipients stay noted.
    const forTally = assessStagedFilesForAgents(mixed, [tally, pdfBot], now, { humanRecipientCount: 2 })
    expect(forTally.hasWarning).toBe(true)
    expect(forTally.hasHumanRecipients).toBe(true)
    expect(forTally.verdicts).toHaveLength(2)
    expect(forTally.lines[0]).toContain('Tally: supports photo.png; does not report support for report.pdf.')
    expect(forTally.memberNotice).toContain('may still receive it as a room member')
    expect(forTally.memberNotice).toContain('People in this room can still receive every file.')

    // Switching the targeted agent to DocBot updates verdicts immediately (e.g. after draft change).
    const forDocBot = assessStagedFilesForAgents(
      [{ name: 'report.pdf', type: 'application/pdf', size: 500_000 }],
      [{ ...tally, targeted: false }, { ...pdfBot, targeted: true }],
      now,
      { humanRecipientCount: 1 },
    )
    expect(forDocBot.hasWarning).toBe(false)
    expect(forDocBot.lines).toEqual(['DocBot reports support for report.pdf.'])
    expect(forDocBot.memberNotice).toBeUndefined()
  })
})
