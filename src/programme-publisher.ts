import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { constants } from 'node:fs'
import { mkdtemp, open, rm } from 'node:fs/promises'
import { createServer, isIP, type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { finished, pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { checkServerIdentity, connect, type ConnectionOptions } from 'node:tls'
import { promisify } from 'node:util'

export interface ProgrammeEncoderOptions {
  /** The MIME type of a single, already-authorised WebM or fragmented MP4 feed. */
  mimeType: string
  /** Trusted executable configured by the operator. Defaults to ffmpeg on PATH. */
  ffmpeg?: string
  /** VideoToolbox requires a working hardware encoder. Defaults to x264. */
  videoEncoder?: 'x264' | 'videotoolbox'
  /** Aborting destroys the supplied streams and terminates the encoder. */
  signal?: AbortSignal
}

export interface ProgrammePublisherOptions extends ProgrammeEncoderOptions {
  /** Maximum interval between video keyframes. Defaults to two seconds. */
  keyframeSeconds?: 1 | 2
  /** A trusted operator-selected RTMPS application URL, with no key in the URL. */
  destination: string
  /** The separate, opaque stream key for the application. */
  streamKey: string
  /** Optional 360p rendition of this same video programme on the same RTMPS application. */
  lowStreamKey?: string
  /** Optional trust anchor for a self-hosted receiver. Hostname checks still apply. */
  ca?: ConnectionOptions['ca']
}

type RelayOutput = { url: string; app: string; tcUrl: string; key: string; preset: string }

type EncoderOutput = { sink: Writable } | { full: RelayOutput; low?: RelayOutput }

const exec = promisify(execFile)

function videoArgs(encoder: ProgrammeEncoderOptions['videoEncoder'] = 'x264', keyframeSeconds: 1 | 2 = 2, low = false) {
  if (encoder !== 'x264' && encoder !== 'videotoolbox') throw new TypeError('Choose x264 or videotoolbox as the video encoder.')
  if (keyframeSeconds !== 1 && keyframeSeconds !== 2) throw new TypeError('Choose a one or two second keyframe interval.')
  return [
    ...(encoder === 'videotoolbox'
      ? ['-c:v', 'h264_videotoolbox', '-allow_sw', '0', '-realtime', '1', '-bf', '0']
      : ['-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-sc_threshold', '0']),
    '-pix_fmt', 'yuv420p', '-g', String(30 * keyframeSeconds),
    '-b:v', low ? '500k' : '4M', '-maxrate', low ? '600k' : '4M', '-bufsize', low ? '600k' : '8M',
  ]
}

function encoderArgs({ mimeType, videoEncoder }: ProgrammeEncoderOptions, keyframeSeconds?: 1 | 2) {
  const full = videoArgs(videoEncoder, keyframeSeconds)
  const mediaType = mimeType.split(';', 1)[0]!.trim().toLowerCase()
  const video = mediaType === 'video/webm' || mediaType === 'video/mp4'
  const mp4 = mediaType === 'audio/mp4' || mediaType === 'video/mp4'
  if (!video && !mp4 && mediaType !== 'audio/webm') throw new TypeError('Unsupported programme input format.')
  const args = [
    '-hide_banner', '-nostdin', '-loglevel', 'error', '-xerror',
    '-protocol_whitelist', 'pipe', '-f', mp4 ? 'mov' : 'matroska',
    // Frame threading queues pictures before the live mix can be muxed.
    // Let the decoder parallelise within a picture without holding later frames.
    ...(video ? ['-thread_type:v', 'slice'] : []),
    '-probesize', '32768', '-analyzeduration', '300000', '-i', 'pipe:0',
  ]
  function rendition(low: boolean) {
    const size = low ? '640:360' : '1280:720'
    return [
      '-map', '0:a:0', '-map_metadata', '-1', '-map_chapters', '-1',
      '-c:a', 'aac', '-ac', '2', '-ar', '44100', '-b:a', '128k',
      ...(video ? [
        '-map', '0:v:0',
        '-vf', `scale=${size}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${size}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30`,
        ...(low ? videoArgs(videoEncoder, keyframeSeconds, true) : full),
      ] : ['-vn']),
      '-flvflags', 'no_duration_filesize', '-flush_packets', '1', '-f', 'flv',
    ]
  }
  return { video, args, rendition }
}

async function writeKey(preset: string, key: string, signal: AbortSignal): Promise<void> {
  for (;;) {
    signal.throwIfAborted()
    const pipe = await open(preset, constants.O_WRONLY | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
      // The reader has not opened the FIFO yet. A nonblocking open lets a
      // failed or cancelled encoder release the writer without a stuck thread.
      if (error.code !== 'ENXIO') throw error
    })
    if (!pipe) {
      await delay(15, undefined, { signal })
      continue
    }
    try {
      await pipe.writeFile(`rtmp_playpath=${key}\n`)
    } finally {
      await pipe.close()
    }
    return
  }
}

async function runEncoder(input: Readable, { args, rendition }: ReturnType<typeof encoderArgs>, output: EncoderOutput, options: ProgrammeEncoderOptions): Promise<void> {
  options.signal?.throwIfAborted()
  const failure = new AbortController()
  const signal = options.signal ? AbortSignal.any([options.signal, failure.signal]) : failure.signal
  // An inherited FFREPORT setting would create a log file containing the RTMP session.
  const env = { ...process.env }
  delete env.FFREPORT
  const outputs = 'sink' in output ? [] : output.low ? [output.full, output.low] : [output.full]
  const targets = 'sink' in output ? [...rendition(false), 'pipe:1'] : outputs.flatMap((target, i) => [
    ...rendition(i === 1), '-rtmp_app', target.app, '-rtmp_tcurl', target.tcUrl, '-fpre', target.preset, target.url,
  ])
  const child = spawn(options.ffmpeg ?? 'ffmpeg', [...args, ...targets], {
    env,
    windowsHide: true,
    stdio: ['pipe', 'sink' in output ? 'pipe' : 'ignore', 'ignore'],
  })
  const closed = new Promise<void>((resolve, reject) => {
    child.once('error', error => reject(new Error('Could not start the programme encoder.', { cause: error })))
    child.once('close', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`The programme encoder stopped (${signal ?? `exit ${code}`}).`))
    })
  })
  const tasks = [closed, pipeline(input, child.stdin!, { signal })]
  if ('sink' in output) tasks.push(pipeline(child.stdout!, output.sink, { signal }))
  for (const target of outputs) tasks.push(writeKey(target.preset, target.key, signal))
  try {
    await Promise.all(tasks)
  } catch (error) {
    failure.abort(error)
    child.kill('SIGKILL')
    await Promise.allSettled(tasks)
    options.signal?.throwIfAborted()
    throw error
  }
}

/** Transcode an authorised programme to a streaming AAC/H.264 (optional video) FLV sink. */
export async function encodeProgramme(input: Readable, sink: Writable, options: ProgrammeEncoderOptions): Promise<void> {
  await runEncoder(input, encoderArgs(options), { sink }, options)
}

/** Check the publisher configuration without opening the destination. */
export function programmeDestination(options: Pick<ProgrammePublisherOptions, 'destination' | 'streamKey' | 'lowStreamKey'>): URL {
  const destination = URL.parse(options.destination)
  if (!destination || destination.protocol !== 'rtmps:' || !destination.hostname || destination.username ||
      destination.password || destination.hash || destination.search || !/^\/[A-Za-z0-9._/-]+$/.test(destination.pathname)) {
    throw new TypeError('Use an RTMPS application URL with a separate stream key.')
  }
  if (typeof options.streamKey !== 'string' || !/^[!-~]{1,512}$/.test(options.streamKey)) {
    throw new TypeError('Invalid RTMPS stream key.')
  }
  if (options.lowStreamKey !== undefined && (typeof options.lowStreamKey !== 'string' ||
      !/^[!-~]{1,512}$/.test(options.lowStreamKey) || options.lowStreamKey === options.streamKey)) {
    throw new TypeError('Choose a distinct RTMPS stream key for the smaller picture.')
  }
  return destination
}

export async function verifyProgrammePublisher(
  options: Pick<ProgrammePublisherOptions, 'destination' | 'streamKey' | 'lowStreamKey' | 'ffmpeg' | 'signal' | 'videoEncoder' | 'keyframeSeconds'>,
): Promise<URL> {
  options.signal?.throwIfAborted()
  const codec = videoArgs(options.videoEncoder, options.keyframeSeconds)
  if (process.platform === 'win32') throw new Error('The RTMPS publisher requires a host with POSIX named pipes.')
  const destination = programmeDestination(options)
  // FFmpeg 8.1.3 reads the preset yet silently ignores its RTMP playpath.
  // Qualify the exact encoder that preserves the key before opening a destination.
  const { stdout } = await exec(options.ffmpeg ?? 'ffmpeg', ['-version'], { signal: options.signal, windowsHide: true }).catch(error => {
    options.signal?.throwIfAborted()
    throw error
  })
  options.signal?.throwIfAborted()
  if (!/^ffmpeg version n?8\.0\.1(?=[\s-])/.test(stdout)) {
    throw new Error('RTMPS publishing requires FFmpeg 8.0.1 for stream keys supplied over a private pipe.')
  }
  if (options.videoEncoder === 'videotoolbox') {
    // The encoder can be listed even when no hardware session is available.
    // Check the actual settings before connecting to the provider.
    await exec(options.ffmpeg ?? 'ffmpeg', [
      '-nostdin', '-loglevel', 'error', '-xerror', '-f', 'lavfi', '-i', 'color=size=1280x720:rate=30',
      '-frames:v', '1', ...codec, '-f', 'null', '-',
      ...(options.lowStreamKey ? ['-frames:v', '1', '-vf', 'scale=640:360',
        ...videoArgs(options.videoEncoder, options.keyframeSeconds, true), '-f', 'null', '-'] : []),
    ], { signal: options.signal, timeout: 5000, windowsHide: true }).catch(() => {
      options.signal?.throwIfAborted()
      throw new Error('Could not encode a test frame with VideoToolbox. Check the Mac and FFmpeg build or choose x264.')
    })
  }
  return destination
}

/** Publish an authorised programme to an operator-configured RTMPS receiver. */
export async function publishProgramme(input: Readable, options: ProgrammePublisherOptions): Promise<void> {
  options.signal?.throwIfAborted()
  const encoder = encoderArgs(options, options.keyframeSeconds)
  const { video } = encoder
  if (!video && options.lowStreamKey !== undefined) throw new TypeError('The smaller picture requires video input.')
  const destination = await verifyProgrammePublisher(video ? options : { ...options, videoEncoder: undefined })
  const relayFailure = new AbortController()
  const signal = options.signal ? AbortSignal.any([options.signal, relayFailure.signal]) : relayFailure.signal
  // One decoder and one encoder process. The optional second output has
  // its own private pipe and TLS connection, with a shared lifetime.
  const { streamKey, lowStreamKey, ca } = options
  const relay = (key: string, send: (output: RelayOutput) => Promise<void>) =>
    withRelay(destination, key, ca, signal, relayFailure, send)
  try {
    await relay(streamKey, full => {
      const send = (low?: RelayOutput) => runEncoder(input, encoder, { full, low }, { ...options, signal })
      return lowStreamKey === undefined ? send() : relay(lowStreamKey, send)
    })
  } catch (error) {
    input.destroy()
    signal.throwIfAborted()
    throw error
  }
}

async function withRelay(destination: URL, key: string, ca: ConnectionOptions['ca'], signal: AbortSignal,
  relayFailure: AbortController, send: (output: RelayOutput) => Promise<void>): Promise<void> {
  signal.throwIfAborted()
  const hostname = destination.hostname.replace(/^\[|\]$/g, '')
  // FFmpeg TLS implementations differ in peer-name verification. Node owns
  // outbound TLS; each output has a local connection for ordinary RTMP.
  const remote = connect({
    host: hostname, port: Number(destination.port || '443'), ca, minVersion: 'TLSv1.2',
    ...(isIP(hostname) ? {} : { servername: hostname }),
    rejectUnauthorized: true,
    checkServerIdentity: (_, certificate) => checkServerIdentity(hostname, certificate),
  })
  remote.setTimeout(15_000, () => remote.destroy(new Error('The RTMPS destination timed out.')))
  remote.on('error', error => relayFailure.abort(error))
  // A receiver may hang up while the encoder is still probing its input.
  // Detect the read-side end before TLS automatically finishes the writer.
  const disconnected = () => relayFailure.abort(new Error('The RTMPS destination disconnected.'))
  remote.once('end', () => { if (!remote.writableEnded) disconnected() })
  remote.once('close', () => { if (!remote.writableFinished) disconnected() })
  const relay = createServer({ pauseOnConnect: true })
  let local: Socket | undefined
  let scratch: string | undefined
  const disconnect = () => {
    relay.close()
    local?.destroy()
    remote.destroy()
  }
  signal.addEventListener('abort', disconnect, { once: true })
  relay.maxConnections = 1
  relay.once('connection', socket => {
    local = socket
    relay.close()
    socket.setNoDelay(true)
    socket.on('error', error => remote.destroy(error))
    remote.pipe(socket)
    socket.pipe(remote)
    socket.resume()
  })
  try {
    await once(remote, 'secureConnect', { signal })
    // Start reading without consuming any handshake bytes before pipe().
    remote.read(0)
    scratch = await mkdtemp(join(tmpdir(), 'kithmoot-rtmps-'))
    const preset = join(scratch, 'publish.fifo')
    await exec('mkfifo', ['-m', '600', preset], { signal })
    relay.listen({ host: '127.0.0.1', port: 0, exclusive: true })
    await once(relay, 'listening', { signal })
    const app = destination.pathname.slice(1)
    const port = (relay.address() as AddressInfo).port
    await send({
      url: `rtmp://127.0.0.1:${port}/${app}`, app, tcUrl: `rtmps://${destination.host}${destination.pathname}`,
      key, preset,
    })
    await finished(remote, { readable: false, signal, cleanup: true })
  } finally {
    signal.removeEventListener('abort', disconnect)
    disconnect()
    if (scratch) await rm(scratch, { recursive: true, force: true })
  }
}
