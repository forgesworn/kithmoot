import './style.css'
import './veil-poll-page.css'
import { bytesToHex } from '@noble/hashes/utils'
import { getPublicKey } from 'nostr-tools/pure'
import { contributeEventAssertion } from 'nostr-veil/proof'
import { createAdvisoryVote } from 'nostr-veil/profiles'
import { castNodeRoomPollBallot, KithmootNodeError, readNodeRoomPoll } from '../../src/kithmoot-node.js'
import { readPollCircle } from '../../src/veil-room-poll.js'
import { readEnrolmentKey } from './node-veil-admission.js'
import { readVeilPollLink } from './veil-poll-link.js'
import { verifiedPollResult } from './veil-poll-result.js'

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const link = readVeilPollLink(location.hash)
const refresh = element<HTMLButtonElement>('pollRefresh'), status = element('pollStatus')
const form = element<HTMLFormElement>('pollBallot'), keyInput = element<HTMLInputElement>('pollKey')
const ballotStatus = element('pollBallotStatus'), cast = element<HTMLButtonElement>('pollCast')
let ballotContext: { circle: ReturnType<typeof readPollCircle>; motionId: string } | undefined
let voted = false

function pollFailure(error: unknown): string {
  if (error instanceof KithmootNodeError) {
    if (error.status === 404) return 'This poll or private invitation is unavailable.'
    if (error.status === 429) return 'The host’s node is busy. Wait a moment and try again.'
    if (error.reason === 'unavailable') return 'The node is unavailable. Check your connection and try again.'
    if (error.code === 'poll-closed') return 'Voting has closed. Refresh for the result.'
    if (error.code === 'ballot-already-cast') return 'This key has already cast a ballot.'
    if (error.code === 'invalid-ballot') return 'The node could not verify this ballot.'
    return error.message
  }
  return error instanceof Error ? error.message : 'KithMoot could not open the poll.'
}

if (!link) {
  status.textContent = 'Open a poll link shared by your host.'
} else {
  element('pollHost').textContent = 'Hosted on ' + new URL(link.origin).hostname + '.'
  refresh.hidden = false
  refresh.addEventListener('click', async () => {
    refresh.disabled = true
    ballotContext = undefined
    form.hidden = true
    element('pollResult').hidden = true
    status.textContent = 'Opening poll…'
    try {
      const view = await readNodeRoomPoll(link)
      const circle = view.members ? readPollCircle(view.members) : undefined
      const vote = circle && view.motion && link.authority ? createAdvisoryVote(view.motion, circle, link.authority) : undefined
      element('pollHeading').textContent = view.question
      refresh.textContent = 'Refresh poll'
      if (view.phase === 'open') {
        status.textContent = 'Voting closes at ' + new Date(view.closesAt * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + '.'
        if (circle && vote && !voted) {
          ballotContext = { circle, motionId: vote.motionId }
          form.hidden = false
        }
      } else if (view.phase === 'counted' && view.counts) {
        const { ayes, noes, turnout } = view.counts
        if (vote) verifiedPollResult(view, vote, Math.floor(Date.now() / 1000) + 30)
        status.textContent = 'Voting closed.'
        element('pollYes').textContent = String(ayes)
        element('pollNo').textContent = String(noes)
        element('pollResultTrust').textContent = vote ? 'Veil proof verified on this device.' : 'Result reported by the host’s node.'
        element('pollResult').hidden = false
      } else {
        status.textContent = view.phase === 'no-quorum' ? 'Voting closed without enough ballots for a result.' : 'Voting closed. The host can publish the result.'
      }
    } catch (error) { status.textContent = pollFailure(error) }
    finally { refresh.disabled = false }
  })
  form.addEventListener('submit', async event => {
    event.preventDefault()
    const context = ballotContext, file = keyInput.files?.[0], choice = new FormData(form).get('choice')
    if (!context || !file || cast.disabled || (choice !== '0' && choice !== '1')) return
    cast.disabled = true
    refresh.disabled = true
    ballotStatus.textContent = 'Checking your ballot…'
    let key: Uint8Array | undefined
    try {
      if (file.size > 128) throw Error('Choose the private Veil enrolment key file.')
      key = readEnrolmentKey(await file.text())
      const index = context.circle.members.indexOf(getPublicKey(key))
      if (index < 0) throw Error('This key is outside the poll’s voter roster.')
      const contribution = contributeEventAssertion(context.circle, context.motionId, { rank: Number(choice) }, bytesToHex(key), index)
      await castNodeRoomPollBallot(link, contribution)
      voted = true
      form.reset()
      form.hidden = true
      ballotStatus.textContent = 'Ballot accepted.'
    } catch (error) { ballotStatus.textContent = pollFailure(error) }
    finally {
      key?.fill(0)
      cast.disabled = false
      refresh.disabled = false
    }
  })
}
