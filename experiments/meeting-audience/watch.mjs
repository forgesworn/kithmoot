const video = document.querySelector('#programme video')
const welcome = document.getElementById('welcome')
const status = document.getElementById('playback')
const watch = document.getElementById('watch')
const edge = document.getElementById('edge')
const leave = document.getElementById('leave')
const source = '/programme/index.m3u8'
let current

function stop(message) {
  const session = current
  if (!session) return
  current = undefined
  session.events.abort()
  clearTimeout(session.timer)
  watch.textContent = 'Watch with sound'
  session.player?.destroy()
  video.pause()
  video.removeAttribute('src')
  video.load()
  video.hidden = edge.hidden = leave.hidden = true
  video.controls = false
  welcome.hidden = false
  status.textContent = message
  watch.focus({ preventScroll: true })
}

async function start() {
  if (current || watch.disabled) return
  const session = { events: new AbortController() }
  current = session
  if (panel.hasAttribute('data-paced')) {
    watch.textContent = 'Cancel'
    status.textContent = 'Joining the broadcast…'
    session.timer = setTimeout(() => {
      if (session === current) stop('Could not connect. Try again.')
    }, 5000)
    try {
      const reply = await fetch('/watch-start', {
        method: 'POST', credentials: 'omit', signal: session.events.signal,
      })
      if (session !== current) return
      if (reply.status === 429) {
        stop('Lots of people are joining. Try again in two seconds.')
        return
      }
      if (!reply.ok) throw new Error()
      const { waitMs } = await reply.json()
      if (session !== current) return
      if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > 1250) throw new Error()
      clearTimeout(session.timer)
      if (waitMs) {
        session.timer = setTimeout(() => connect(session), waitMs)
        return
      }
    } catch {
      if (session === current) stop('Could not connect. Try again.')
      return
    }
  }
  return connect(session)
}

async function connect(session) {
  if (session !== current) return
  const listen = (event, callback) => video.addEventListener(event, callback, { signal: session.events.signal })
  const fail = () => {
    if (current === session) stop('Programme unavailable. Try again in a moment.')
  }
  status.textContent = 'Connecting…'
  welcome.hidden = true
  video.hidden = leave.hidden = false
  video.controls = true
  video.focus({ preventScroll: true })
  listen('playing', () => { status.textContent = 'Playing' })
  listen('waiting', () => { status.textContent = 'Buffering…' })
  listen('pause', () => { status.textContent = 'Paused' })
  listen('ended', () => stop('Programme ended'))
  listen('error', fail)
  listen('progress', () => { edge.hidden = !video.seekable.length })
  // Load the local decoder only when someone opts into playback.
  let Hls
  try { Hls = (await import('/hls.js')).default } catch { /* Try native HLS below. */ }
  if (session !== current) return
  if (Hls?.isSupported()) {
    // Sapflow returns 404 until the first keyframe and audio are ready.
    const errorRetry = {
      maxNumRetry: 6, retryDelayMs: 1000, maxRetryDelayMs: 2000,
      shouldRetry(config, count, timeout, response, retry) {
        if (response?.code !== 404) return retry
        if (session === current) status.textContent = 'Waiting for the programme…'
        return count < config.maxNumRetry
      },
    }
    const player = new Hls({
      enableWorker: false, lowLatencyMode: true, backBufferLength: 15,
      // A single programme has no interstitials. Their scheduler can
      // override the starting fragment when media attaches late.
      interstitialsController: undefined,
      liveSyncDuration: 4, liveMaxLatencyDuration: 7,
      manifestLoadPolicy: { default: { ...Hls.DefaultConfig.manifestLoadPolicy.default, errorRetry } },
    })
    session.player = player
    player.on(Hls.Events.ERROR, (_, data) => { if (data.fatal) fail() })
    // A cold playlist can start with gap markers. Whole-segment
    // origins need the usual live target to pass the last leading gap.
    let waitingForMedia = false
    const onPlaylist = (_, { details }) => {
      const first = details.fragments.find(f => !f.gap)
      // Leave room in the five-second scene-change budget for capture,
      // encoding and delivery. Longer segments need the full four seconds.
      const reserve = 1.55
      const short = details.partTarget && first && first.duration < reserve
      const closer = short && details.live
      if (closer) player.targetLatency = 2.5
      const target = player.liveSyncPosition
      if (target == null) return
      if (!first || (!details.partTarget && target < first.start)) {
        waitingForMedia = true
        return
      }
      // One second plus three 200 ms parts, allowing 50 ms for timestamp
      // rounding. Keep refreshing the playlist while holding segment
      // requests. Starting on complete segments avoids a stale final part.
      if (closer && target < first.start && details.edge - first.start < reserve) {
        waitingForMedia = true
        player.pauseBuffering()
        return
      }
      player.off(Hls.Events.LEVEL_UPDATED, onPlaylist)
      if (video.currentTime || video.buffered.length) return
      // Longer segments still need parts until the live target is playable.
      if (details.partTarget && (short || target >= first.start)) player.lowLatencyMode = false
      // hls.js chose its initial position before the playlist callback.
      if (closer || waitingForMedia || target < first.start) {
        player.startLoad(Math.max(target, first.start))
      }
    }
    player.on(Hls.Events.LEVEL_UPDATED, onPlaylist)
    player.loadSource(source)
    player.attachMedia(video)
  } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
    video.src = source
  } else {
    stop('This browser cannot play the programme.')
    watch.disabled = true
    return
  }
  play(session)
}

function play(session) {
  video.play().catch(error => {
    if (current === session && error.name === 'NotAllowedError') status.textContent = 'Press play to hear the meeting.'
  })
}

watch.addEventListener('click', () => {
  if (current) stop('Cancelled')
  else void start()
})
edge.addEventListener('click', () => {
  const ranges = video.seekable
  if (!current || !ranges.length) return
  const last = ranges.length - 1
  const target = current.player?.liveSyncPosition ?? ranges.end(last) - 2
  video.currentTime = Math.max(ranges.start(last), Math.min(target, ranges.end(last)))
  play(current)
})
leave.addEventListener('click', () => stop('Stopped watching'))
window.addEventListener('pagehide', () => stop('Stopped watching'))

// Wait for the meeting to confirm availability on every connection.
// A viewer who missed withdrawal must not keep playing buffered media.
const panel = document.getElementById('programme')
function updateProgramme() {
  const state = panel.dataset.state
  watch.disabled = state !== 'available'
  if (state === 'available') {
    if (!current) status.textContent = ''
    return
  }
  stop('Playback stopped')
  if (state !== 'ended') {
    status.textContent = 'Connecting to the meeting…'
    return
  }
  watch.hidden = true
  welcome.querySelector('h2').textContent = 'Programme ended'
  welcome.querySelector('p').textContent = 'You can still take part in the chat and poll.'
  status.textContent = 'Playback stopped'
}

panel.addEventListener('programme-state', updateProgramme)
updateProgramme()
