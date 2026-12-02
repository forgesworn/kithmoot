import type { RelayHealth } from '../../src/relay-pool.js'
import { finding, type Finding } from './diagnostics.js'

export function routeFinding(stage: 'route' | 'signalling', health: RelayHealth[] | undefined, route: string, writable = false): Finding {
  const relevant = writable ? health?.filter(relay => relay.write !== false) : health
  if (relevant?.some(relay => relay.state === 'connected')) {
    return finding(stage, 'passed', 'ROOM_ROUTE_CONNECTED', `This device is connected to ${route}.`)
  }
  if (relevant?.length && relevant.every(relay => relay.state === 'disconnected' || relay.state === 'closed')) {
    return finding(stage, 'problem', 'ROOM_ROUTE_UNREACHABLE', `This device couldn’t connect to ${route}.`,
      'Check that your device is online. If the connection still fails, ask the room owner to check that the room’s route is up.')
  }
  return finding(stage, 'unknown', 'ROOM_ROUTE_UNCONFIRMED', `A connection to ${route} hasn’t been confirmed.`,
    'Wait for the room to connect, then check again.')
}

export function messageFindings(facts: {
  hasMessage: boolean; refused: boolean; accepted: boolean; notKept: boolean; received: boolean; quiet: boolean; storage: boolean
}): Finding[] {
  const accepted = facts.received || facts.accepted
    ? facts.notKept && !facts.received
      ? finding('accepted', 'problem', 'MESSAGE_NOT_KEPT', 'A relay accepted the message but didn’t keep it.', 'Return to the message and use its Retry command.')
      : finding('accepted', 'passed', 'MESSAGE_ACCEPTED', facts.accepted ? 'A relay accepted the existing message.' : 'A recipient’s receipt confirms the message went through.')
    : facts.refused
      ? finding('accepted', 'problem', 'MESSAGE_RELAY_REFUSED', 'The message route refused this message.', 'Wait for the connection to recover, then use Retry beside the existing message.')
      : facts.storage
        ? finding('accepted', 'problem', 'MESSAGE_WAITING_FOR_FILES', 'The message is waiting for its files before it can go out.', 'Check the file status on the existing message.')
        : finding('accepted', 'unknown', facts.hasMessage ? 'MESSAGE_ACK_UNCONFIRMED' : 'NO_MESSAGE_EVIDENCE',
          facts.hasMessage ? 'There is no relay acknowledgement for this message yet.' : 'There is no recent outgoing message with delivery evidence to check.',
          'Diagnostics reads existing delivery information. It doesn’t send a message.')
  const received = facts.received
    ? finding('received', 'passed', 'MESSAGE_RECEIPT_CONFIRMED', 'Another person’s device confirmed that it received this message.')
    : finding('received', 'unknown', facts.quiet ? 'ROOM_RECEIPTS_UNAVAILABLE' : 'MESSAGE_RECEIPT_MISSING',
      facts.quiet ? 'Quiet rooms don’t use delivery receipts.' : 'There’s no receipt from another person’s device.',
      'Ask the person whether they received the existing message. They may be offline or have delivery receipts turned off.')
  return [accepted, received]
}
