const video = document.querySelector('#programme video')
const welcome = document.getElementById('welcome')
const status = document.getElementById('playback')
const watch = document.getElementById('watch')
const edge = document.getElementById('edge')
const leave = document.getElementById('leave')
const audio = document.querySelector('#programme audio')
const listening = document.getElementById('listening')
const radio = document.getElementById('listen')
const change = document.getElementById('switch')
const panel = document.getElementById('programme')
const hasAudio = panel.hasAttribute('data-audio')
const hasLow = panel.hasAttribute('data-low')
const quality = document.getElementById('quality')
const low = quality.querySelector('[value="low"]')
const detail = document.getElementById('detail')
let current

function stop(message) {
  const session = current
  if (!session) return
  current = undefined
  session.events.abort()
  clearTimeout(session.timer)
  const { media, button } = session
  watch.textContent = 'Watch with sound'
  radio.textContent = 'Listen only'
  quality.disabled = watch.disabled = radio.disabled = panel.dataset.state !== 'available'
  // Carry volume and mute across both a switch and a later restart.
  const other = session.audioOnly ? video : audio
  other.muted = media.muted
  other.volume = media.volume
  session.player?.destroy()
  media.pause()
  media.removeAttribute('src')
  media.load()
  media.hidden = listening.hidden = detail.hidden = change.hidden = edge.hidden = leave.hidden = true
  media.controls = false
  welcome.hidden = false
  status.textContent = message
  button.focus({ preventScroll: true })
}

async function start(audioOnly) {
  const button = audioOnly ? radio : watch
  if (current || button.disabled || (audioOnly && !hasAudio)) return
  const session = { events: new AbortController(), audioOnly, button, media: audioOnly ? audio : video }
  session.low = hasLow && !audioOnly && low.checked
  quality.disabled = true
  current = session
  if (panel.hasAttribute('data-paced')) {
    button.textContent = 'Cancel'
    const other = audioOnly ? watch : radio
    other.disabled = true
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
  const { media, audioOnly } = session
  const source = audioOnly ? '/programme/audio/index.m3u8'
    : session.low ? '/programme/low/index.m3u8' : '/programme/index.m3u8'
  const listen = (event, callback) => media.addEventListener(event, callback, { signal: session.events.signal })
  const fail = () => {
    if (current === session) stop(audioOnly ? 'Audio unavailable. Try again or choose video.'
      : session.low ? 'Lower-data video unavailable. Try again or choose Full detail.'
      : 'Programme unavailable. Try again in a moment.')
  }
  status.textContent = 'Connecting…'
  welcome.hidden = true
  listening.hidden = !audioOnly
  detail.hidden = !hasLow || audioOnly
  detail.textContent = session.low ? 'Full detail' : 'Save data'
  change.hidden = !hasAudio
  change.textContent = audioOnly ? 'Watch video' : 'Listen only'
  leave.textContent = audioOnly ? 'Stop listening' : 'Stop watching'
  media.hidden = leave.hidden = false
  media.controls = true
  media.focus({ preventScroll: true })
  listen('playing', () => { status.textContent = session.low ? 'Playing · Data saver' : 'Playing' })
  listen('waiting', () => { status.textContent = 'Buffering…' })
  listen('pause', () => { status.textContent = 'Paused' })
  listen('ended', () => stop('Programme ended'))
  listen('error', fail)
  listen('progress', () => { edge.hidden = !media.seekable.length })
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
      const whip = closer && panel.hasAttribute('data-whip')
      if (closer) {
        // hls.js otherwise moves the target a second further back after
        // a stall. followLive already waits for a safe buffer to resume.
        player.config.liveSyncOnStallIncrease = 0
        // WHIP requests keyframes at intervals. A late response can
        // stretch a segment past a second, so keep more media in hand.
        // Either rendition can wait longer for its next keyframe.
        // Keep a little more speech in reserve on established streams.
        const warm = details.edge - first.start >= 3.6
        player.targetLatency = !whip ? 2.5 : warm ? 3.6 : 3.25
      }
      const target = player.liveSyncPosition
      if (target == null) return
      if (!first || (!details.partTarget && target < first.start)) {
        waitingForMedia = true
        return
      }
      // One second plus three 200 ms parts, allowing 50 ms for timestamp
      // rounding. Keep refreshing the playlist while holding segment
      // requests.
      if (closer && target < first.start && details.edge - first.start < reserve) {
        waitingForMedia = true
        player.pauseBuffering()
        return
      }
      player.off(Hls.Events.LEVEL_UPDATED, onPlaylist)
      if (closer) followLive(session, listen, Hls)
      if (media.currentTime || media.buffered.length) return
      // An early WHIP keyframe can leave the segment open until the
      // next keyframe. Keep parts for cold starts with a short buffer.
      // Once the full live reserve is available, complete segments
      // avoid getting stuck on a stale part.
      if (details.partTarget && (target >= first.start || (short && !whip))) player.lowLatencyMode = false
      // hls.js chose its initial position before the playlist callback.
      if (closer || waitingForMedia || target < first.start) {
        // The live edge includes unfinished parts. A late WHIP keyframe
        // can leave only 1.5 seconds of complete media at the target.
        // Allow two seconds for the next complete segment when joining.
        const whole = whip && !player.lowLatencyMode
        const limited = whole && !session.low && panel.dataset.fullKbps === '1000'
        // Allow for the longer download of the budgeted 720p opening
        // picture without changing the ongoing live target.
        const initial = limited ? target + .15 : target
        let start = whole ? Math.min(initial, details.fragmentEnd - 2) : target
        if (whole && (session.low || limited)) {
          // Prefer a nearby boundary. Otherwise keep enough speech
          // in the opening segment to download the next one.
          const advance = limited ? .4 : .2
          const tail = limited ? .8 : .65
          const opening = details.fragments.find(f => !f.gap && f.start <= start && f.end > start)
          if (opening) {
            const next = details.fragments.find(f => f.start > start)
            if (next && !next.gap && next.start - start <= advance && next.start <= details.fragmentEnd - 2) {
              start = next.start
            } else start = Math.max(opening.start, Math.min(start, opening.end - tail))
          }
        }
        player.startLoad(Math.max(start, first.start))
      }
    }
    player.on(Hls.Events.LEVEL_UPDATED, onPlaylist)
    player.loadSource(source)
    player.attachMedia(media)
  } else if (media.canPlayType('application/vnd.apple.mpegurl')) {
    media.src = source
  } else {
    stop('This browser cannot play the programme.')
    session.button.disabled = true
    return
  }
  play(session)
}

// Complete segments avoid stale parts at startup, but hls.js only
// corrects drift while loading parts. Keep speech continuous by gently
// catching up within buffered media instead of seeking over it.
function followLive(session, listen, Hls) {
  const { media, player } = session
  const rate = 1.02
  let adjusting = false, since, total = 0, samples = 0
  function restore() {
    since = undefined
    total = samples = 0
    if (adjusting && media.playbackRate === rate) media.playbackRate = 1
    adjusting = false
  }
  function detach() {
    if (media.played.length && !session.returningLive) session.delayed = true
    restore()
  }
  // hls.js moves the playhead before reporting a buffer repair. Only
  // exempt the matching queued seek. Never re-enable a delayed viewer.
  let repairTime
  // On a longer outage hls.js can seek to live synchronously after
  // LEVEL_UPDATED, without reporting a buffer repair. Check for that
  // move before a viewer can scrub in the next event turn.
  player.on(Hls.Events.LEVEL_UPDATED, (_, { details }) => {
    if (!details.live || session.delayed || media.paused || media.seeking ||
        media.currentTime >= details.edge - player.config.liveMaxLatencyDuration) return
    const target = player.liveSyncPosition
    if (!Number.isFinite(target)) return
    queueMicrotask(() => {
      // The decoder can round the target to a media timestamp.
      if (media.seeking && Math.abs(media.currentTime - target) < .002) repairTime = media.currentTime
    })
  })
  player.on(Hls.Events.ERROR, (_, { details, fatal }) => {
    if (!fatal && media.seeking && (details === Hls.ErrorDetails.BUFFER_NUDGE_ON_STALL ||
        details === Hls.ErrorDetails.BUFFER_SEEK_OVER_HOLE)) repairTime = media.currentTime
  })
  listen('pause', detach)
  listen('seeking', () => {
    if (media.currentTime === repairTime) restore()
    else detach()
    repairTime = undefined
  })
  listen('seeked', () => {
    repairTime = undefined
    session.returningLive = false
  })
  listen('waiting', restore)
  session.events.signal.addEventListener('abort', restore, { once: true })
  listen('timeupdate', () => {
    if (media.playbackRate !== (adjusting ? rate : 1)) {
      adjusting = false
      session.delayed = true
    }
    if (session.delayed || media.paused || media.seeking || media.readyState < media.HAVE_FUTURE_DATA) return restore()
    const target = player.liveSyncPosition
    const now = media.currentTime
    if (!Number.isFinite(target) || target < now - .25) return restore()
    const buffer = media.buffered
    let i = 0
    while (i < buffer.length && buffer.end(i) <= now) i++
    if (i === buffer.length || buffer.start(i) > now || buffer.end(i) - now < 1.2) return restore()

    // The live position moves in steps on playlist refresh. Average a
    // second of drift before starting or ending a correction.
    since ??= now
    total += target - now
    samples++
    if (now - since < 1) return
    const drift = total / samples
    since = now
    total = samples = 0
    if (adjusting && drift <= .15) restore()
    else if (!adjusting && drift > .35) {
      media.playbackRate = rate
      adjusting = true
    }
  })
}

function play(session) {
  session.media.play().catch(error => {
    if (current === session && error.name === 'NotAllowedError') status.textContent = 'Press play to hear the meeting.'
  })
}

for (const button of [watch, radio]) {
  button.addEventListener('click', () => {
    if (current) stop('Cancelled')
    else void start(button === radio)
  })
}
detail.addEventListener('click', () => {
  if (!hasLow || !current || current.audioOnly) return
  const paused = current.media.paused
  quality.querySelector(current.low ? '[value="full"]' : '[value="low"]').checked = true
  // A paused viewer may be reading a slide. Never resume sound for them.
  stop(paused ? 'Quality changed. Press Watch to rejoin live.' : '')
  if (!paused) void start(false)
})
change.addEventListener('click', () => {
  if (!current || !hasAudio) return
  const { audioOnly } = current
  stop('')
  void start(!audioOnly)
})
edge.addEventListener('click', () => {
  if (!current) return
  const { media } = current
  const ranges = media.seekable
  if (!ranges.length) return
  const last = ranges.length - 1
  const target = current.player?.liveSyncPosition ?? ranges.end(last) - 2
  current.delayed = false
  current.returningLive = true
  media.currentTime = Math.max(ranges.start(last), Math.min(target, ranges.end(last)))
  play(current)
})
leave.addEventListener('click', () => stop(current?.audioOnly ? 'Stopped listening' : 'Stopped watching'))
window.addEventListener('pagehide', () => stop('Stopped watching'))

// Wait for the meeting to confirm availability on every connection.
// A viewer who missed withdrawal must not keep playing buffered media.
function updateProgramme() {
  const state = panel.dataset.state
  quality.hidden = !hasLow || state === 'ended'
  quality.disabled = state !== 'available' || Boolean(current)
  watch.disabled = radio.disabled = state !== 'available'
  radio.hidden = !hasAudio || state === 'ended'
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
