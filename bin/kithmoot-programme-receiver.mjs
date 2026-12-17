#!/usr/bin/env node
import { createRequire } from 'node:module'
import { sapflowPublisher } from '../dist/src/programme-rtmps.js'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { createProgrammeIngress } from '../dist/src/programme-ingress.js'
import { programmeReceiverUrl } from '../dist/src/programme-output.js'
import { publishProgramme, verifyProgrammePublisher } from '../dist/src/programme-publisher.js'

const usage = `Usage: kithmoot-programme-receiver --origin APP_ORIGIN --destination ID \\
  --rtmps APPLICATION_URL --stream-key-file FILE [options]

  --origin          Exact origin of the KithMoot or compatible client
  --destination     Destination ID shown to participants, usually the YouTube channel ID
  --rtmps           RTMPS application URL from the streaming provider
  --stream-key-file Operator's file containing the provider stream key
  --low-stream-key-file  Optional 360p key file for the same video event on the same receiver
  --audio-stream-key-file  Optional Listen only key file for the same event with --sapflow
  --receiver        Browser-facing WebSocket URL, including the path
  --port            Loopback HTTP port behind the TLS proxy (default 9040)
  --sapflow         Use browser H.264/AAC and the Sapflow RTMP client
  --ffmpeg          Trusted FFmpeg executable (default ffmpeg)
  --video-encoder   x264 (default) or videotoolbox on a Mac with hardware H.264
  --ca-file         Trust anchor for a private RTMPS receiver
  --check           Validate local configuration and exit
  --help            Show this help

Run the receiver in an operator's terminal. Enter 'ticket' to issue a
single-use code, or 'quit' to close the receiver.
`

async function run() {
  let parsed
  try {
    parsed = parseArgs({ options: {
      origin: { type: 'string' },
      destination: { type: 'string' },
      rtmps: { type: 'string' },
      'stream-key-file': { type: 'string' },
      'audio-stream-key-file': { type: 'string' },
      'low-stream-key-file': { type: 'string' },
      receiver: { type: 'string' },
      port: { type: 'string', default: '9040' },
      sapflow: { type: 'boolean' },
      ffmpeg: { type: 'string' },
      'video-encoder': { type: 'string' },
      'ca-file': { type: 'string' },
      check: { type: 'boolean' },
      help: { type: 'boolean' },
    } })
  } catch {
    throw new Error('Check the options. Use --help for usage.')
  }
  const { values } = parsed
  if (values.help) { process.stdout.write(usage); return }
  const { origin, destination, rtmps, receiver, ffmpeg, port: portValue, check } = values
  if (!origin || !destination || !rtmps || !values['stream-key-file']) {
    throw new Error('Supply the client origin, destination ID, RTMPS URL and stream key file.')
  }
  const port = Number(portValue)
  if (!/^\d{1,5}$/.test(portValue) || port > 65535) throw new Error('Enter a valid loopback port.')
  if (!check && (!process.stdin.isTTY || !process.stdout.isTTY)) {
    throw new Error('Use an interactive terminal to issue private programme tickets.')
  }
  const receiverUrl = programmeReceiverUrl(receiver ?? `ws://127.0.0.1:${port}/programme`)
  const audioFile = values['audio-stream-key-file']
  if (audioFile !== undefined && !values.sapflow) throw new Error('Listen only requires --sapflow.')
  const streamKey = (await readFile(values['stream-key-file'], 'utf8')).trim()
  const lowFile = values['low-stream-key-file']
  const lowStreamKey = lowFile === undefined ? undefined : (await readFile(lowFile, 'utf8')).trim()
  const ca = values['ca-file'] ? await readFile(values['ca-file']) : undefined
  const publisher = { destination: rtmps, streamKey, lowStreamKey, ffmpeg, ca, videoEncoder: values['video-encoder'] }
  let mode = 'container'
  let deliver
  if (values.sapflow) {
    if (ffmpeg !== undefined || values['video-encoder'] !== undefined) throw new Error('Omit --ffmpeg and --video-encoder when using Sapflow.')
    const require = createRequire(import.meta.url)
    let binding
    try { binding = require('../dist/sapflow-rtmp/kithmoot_rtmp.js') }
    catch { throw new Error('Build the Sapflow publisher with sh scripts/build-sapflow-rtmp.sh first.') }
    mode = lowFile === undefined ? 'single' : 'dual'
    const audioStreamKey = audioFile === undefined ? undefined : (await readFile(audioFile, 'utf8')).trim()
    deliver = sapflowPublisher(binding.Output, { ...publisher, audioStreamKey })
  } else {
    await verifyProgrammePublisher(publisher)
    deliver = (input, mimeType, signal) => publishProgramme(input, { ...publisher, mimeType, signal })
  }
  const ingress = createProgrammeIngress({ origin, destination, mode, async publish(input, mimeType, signal) {
    process.stdout.write('Programme feed admitted. Check the provider for live status.\n')
    try {
      await deliver(input, mimeType, signal)
      process.stdout.write('Programme feed finished.\n')
    } catch (error) {
      process.stdout.write(signal.aborted ? 'Programme feed ended.\n' : 'Programme delivery failed. Check the configured RTMPS destination and key.\n')
      throw error
    }
  } })
  if (check) {
    await ingress.close()
    process.stdout.write('Receiver configuration is valid.\n')
    return
  }

  const server = createServer((_request, response) => response.writeHead(404).end())
  server.on('upgrade', (request, socket, head) => {
    if (request.url === receiverUrl.pathname) ingress.upgrade(request, socket, head)
    else socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
  })
  server.listen(port, '127.0.0.1')
  try {
    await once(server, 'listening')
  } catch (error) {
    await ingress.close()
    throw error
  }
  const address = server.address()
  if (!receiver && port === 0) receiverUrl.port = String(address.port)
  process.stdout.write(`Receiver ${receiverUrl.href}\nDestination ${destination}\nListening on 127.0.0.1:${address.port}\nEnter 'ticket' to issue a private code.\n`)
  const consoleInput = createInterface({ input: process.stdin, output: process.stdout, terminal: true })
  consoleInput.on('line', line => {
    if (line.trim() === 'quit') consoleInput.close()
    else if (line.trim() === 'ticket') {
      try {
        process.stdout.write(`Single-use receiver ticket ${ingress.issueTicket()} (expires in two minutes)\n`)
      } catch {
        process.stdout.write('Finish the current programme before issuing another ticket.\n')
      }
    }
  })
  const closeConsole = () => consoleInput.close()
  consoleInput.on('SIGINT', closeConsole)
  process.once('SIGINT', closeConsole)
  process.once('SIGTERM', closeConsole)
  await once(consoleInput, 'close')
  await Promise.all([ingress.close(), new Promise(resolve => server.close(resolve))])
  process.off('SIGINT', closeConsole)
  process.off('SIGTERM', closeConsole)
}

run().catch(error => {
  process.stderr.write(`kithmoot-programme-receiver: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
