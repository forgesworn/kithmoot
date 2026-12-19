import { mkdtemp, rm } from 'node:fs/promises'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { configuredStartRate } from './starts.mjs'
import { openMeeting, prepareMeeting } from './meeting.mjs'

const assets = fileURLToPath(new URL('.', import.meta.url))
const state = await mkdtemp(fileURLToPath(new URL('dist/audience-state-', import.meta.url)))
const now = Date.now()
const config = await prepareMeeting({
  question: 'Which topic should we cover next?',
  labels: ['Privacy', 'Wallets', 'Relays', 'Identity', 'Events', 'Governance', 'Other'],
  opens: now - 1000, closes: now + 120_000, voters: 3, writers: ['Demo attendee'],
})
const programme = process.env.SAPFLOW_EVENT || process.env.SAPFLOW_PORT || process.env.SAPFLOW_AUDIO_EVENT || process.env.SAPFLOW_LOW_EVENT
  ? { port: Number(process.env.SAPFLOW_PORT), event: process.env.SAPFLOW_EVENT,
      audioEvent: process.env.SAPFLOW_AUDIO_EVENT, lowEvent: process.env.SAPFLOW_LOW_EVENT,
      startsPerSecond: configuredStartRate(process.env) } : undefined
const meeting = await openMeeting(config, { state, assets, programme })
const url = meeting.origin + '/#host=' + config.host
console.log('Audience   ' + url)
console.log('Voter      ' + url + '&vote=' + config.inviteCodes[0])
console.log('Writer     ' + url + '&chat=' + config.writerPasses[0].pass)
console.log('Moderator  ' + url + '&moderator=' + config.moderatorPass)
console.log('The demonstration poll closes in two minutes. Press Ctrl-C to clear its state.')
try { await Promise.race([once(process, 'SIGINT'), once(process, 'SIGTERM')]) }
finally { await meeting.close(); await rm(state, { recursive: true, force: true }) }
