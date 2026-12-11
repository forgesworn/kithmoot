import type { ChatMessage } from './chat.js'
import { compareMessages } from './message-order.js'
import { normaliseMessageRef, refKey, refOf, type MessageRef } from './messages.js'

export const MAX_POLL_QUESTION = 180
export const MAX_POLL_OPTION = 100
export const MAX_POLL_OPTIONS = 8

export type ChatPoll =
  | { kind: 'open'; question: string; options: string[] }
  | { kind: 'vote'; poll: MessageRef; option: number }

export type OpenChatPoll = Extract<ChatPoll, { kind: 'open' }>
type ChatPollVote = Extract<ChatPoll, { kind: 'vote' }>

export interface ChatPollResult {
  poll: OpenChatPoll
  counts: number[]
  selected?: number
}

export function normaliseChatPoll(raw: unknown): ChatPoll | undefined {
  if (raw === null || typeof raw !== 'object') return
  const value = raw as Record<string, unknown>
  if (value.kind === 'open' && typeof value.question === 'string' && Array.isArray(value.options)) {
    const question = value.question.trim()
    if (!validLine(question, MAX_POLL_QUESTION) || value.options.length < 2 || value.options.length > MAX_POLL_OPTIONS) return
    const options: unknown[] = Array.from(value.options, option => typeof option === 'string' ? option.trim() : option)
    if (!options.every((option): option is string => typeof option === 'string' && validLine(option, MAX_POLL_OPTION)) ||
        new Set(options).size !== options.length) return
    return { kind: 'open', question, options }
  }
  if (value.kind === 'vote' && typeof value.option === 'number' && Number.isInteger(value.option) &&
      value.option >= 0 && value.option < MAX_POLL_OPTIONS) {
    const poll = normaliseMessageRef(value.poll)
    if (poll) return { kind: 'vote', poll, option: value.option }
  }
}

function validLine(value: string, limit: number): boolean {
  return value.length > 0 && value.length <= limit && !/[\u0000-\u001f\u007f\u2028\u2029]/u.test(value)
}

export function chatPollFallback(poll: ChatPoll): string {
  return poll.kind === 'open' ? [poll.question, ...poll.options.map((option, index) => `${index + 1}. ${option}`)].join('\n')
    : 'Voted in a room poll.'
}

export function chatPollResults(messages: readonly ChatMessage[], participant: string): Map<string, ChatPollResult> {
  const results = new Map<string, ChatPollResult>()
  const votes = new Map<string, Map<string, { message: ChatMessage; vote: ChatPollVote }>>()
  for (const message of messages) {
    if (message.poll?.kind === 'open') {
      results.set(refKey(refOf(message)), { poll: message.poll, counts: message.poll.options.map(() => 0) })
    }
  }
  for (const message of messages) {
    const vote = message.poll
    if (vote?.kind !== 'vote') continue
    const key = refKey(vote.poll)
    const result = results.get(key)
    if (!result || vote.option >= result.counts.length) continue
    let voters = votes.get(key)
    if (!voters) votes.set(key, voters = new Map())
    const previous = voters.get(message.participant)
    if (!previous || compareMessages(message, previous.message) > 0) voters.set(message.participant, { message, vote })
  }
  for (const [key, voters] of votes) {
    const result = results.get(key)!
    for (const { vote } of voters.values()) result.counts[vote.option]++
    result.selected = voters.get(participant)?.vote.option
  }
  return results
}

export function chatPollResultText({ poll, counts }: ChatPollResult): string {
  return [poll.question, ...poll.options.map((option, index) => `${option}: ${counts[index]}`),
    'Results from the votes loaded in chat.'].join('\n')
}
