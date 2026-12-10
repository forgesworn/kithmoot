import { RSABSSA } from '@cloudflare/blindrsa-ts'
import { verifyEvent } from 'nostr-tools/pure'

export const suite = RSABSSA.SHA384.PSS.Randomized()
export const keyBytes = 256
const utf8 = new TextEncoder()
const pollTag = 'kithmoot/audience-poll/v1'
export const identifier = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)

export function b64(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

export function fromB64(value, size) {
  if (typeof value !== 'string' || value.length !== Math.ceil(size * 4 / 3) || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error('Invalid credential encoding')
  }
  const bytes = Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), letter => letter.charCodeAt(0))
  if (bytes.length !== size || b64(bytes) !== value) throw new Error('Invalid credential encoding')
  return bytes
}

export function pollOptions(labels) {
  if (!Array.isArray(labels) || labels.length < 2 || labels.length > 12) throw new Error('Use 2 to 12 answers')
  const options = labels.map((label, index) => {
    if (typeof label !== 'string' || !label.trim() || label.length > 80) throw new Error('Invalid answer')
    return { id: String.fromCharCode(65 + index), label: label.trim().normalize('NFC') }
  })
  if (new Set(options.map(option => option.label.toLowerCase())).size !== options.length) throw new Error('Answers must be distinct')
  return options
}

export function ballotMessage(poll) {
  return utf8.encode(pollTag + '\n' + poll + '\n')
}

export function tokenSerial(poll, encoded) {
  const prefix = ballotMessage(poll)
  const prepared = fromB64(encoded, 32 + prefix.length + 32)
  if (!prefix.every((value, index) => prepared[32 + index] === value)) throw new Error('Credential belongs to another poll')
  return { prepared, serial: b64(prepared.subarray(-32)) }
}

export async function prepareCredential(poll, saved) {
  const key = await importPollKey(poll)
  let prepared, blindedMsg, inv
  if (saved) {
    prepared = tokenSerial(poll.id, saved.prepared).prepared
    blindedMsg = fromB64(saved.blinded, keyBytes)
    inv = fromB64(saved.inv, keyBytes)
  } else {
    const prefix = ballotMessage(poll.id)
    const message = new Uint8Array(prefix.length + 32)
    message.set(prefix)
    message.set(crypto.getRandomValues(new Uint8Array(32)), prefix.length)
    prepared = suite.prepare(message)
    const blinded = await suite.blind(key, prepared)
    blindedMsg = blinded.blindedMsg
    inv = blinded.inv
  }
  const state = { blinded: b64(blindedMsg), prepared: b64(prepared), inv: b64(inv) }
  return {
    blinded: state.blinded, state,
    async finish(signature) {
      return { token: state.prepared, signature: b64(await suite.finalize(key, prepared, fromB64(signature, keyBytes), inv)) }
    },
  }
}

export function importPollKey(poll) {
  fromB64(poll.key.n, keyBytes)
  if (poll.key.kty !== 'RSA' || poll.key.e !== 'AQAB') throw new Error('Invalid poll key')
  return crypto.subtle.importKey('jwk', poll.key, { name: 'RSA-PSS', hash: 'SHA-384' }, true, ['verify'])
}

function readSigned(event, host, type) {
  if (!identifier(host) || event?.pubkey !== host || event.kind !== 1
      || event.tags?.length !== 1 || event.tags[0]?.[0] !== 't' || event.tags[0]?.[1] !== pollTag + '/' + type
      || !verifyEvent(event)) throw new Error('Host signature did not verify')
  return JSON.parse(event.content)
}

export function readPoll(event, host) {
  const poll = readSigned(event, host, 'open')
  if (!identifier(poll.id) || typeof poll.question !== 'string' || !poll.question.trim() || poll.question.length > 280
      || !Number.isSafeInteger(poll.opens) || !Number.isSafeInteger(poll.closes) || poll.closes <= poll.opens
      || !Array.isArray(poll.answers)
      || JSON.stringify(poll.answers) !== JSON.stringify(pollOptions(poll.answers.map(option => option.label)))) {
    throw new Error('Invalid poll')
  }
  return poll
}

export function readTally(event, host, poll) {
  const tally = readSigned(event, host, 'tally')
  if (tally.poll !== poll.id || event.created_at < Math.floor(poll.closes / 1000)
      || !Array.isArray(tally.counts) || tally.counts.length !== poll.answers.length
      || !tally.counts.every((row, index) => row.id === poll.answers[index].id && Number.isSafeInteger(row.votes) && row.votes >= 0)
      || !Number.isSafeInteger(tally.turnout) || tally.turnout !== tally.counts.reduce((total, row) => total + row.votes, 0)) {
    throw new Error('Invalid tally')
  }
  return tally
}

export const pollEventTag = type => [['t', pollTag + '/' + type]]
