// An opaque-origin sandbox. Only the parent can give it a verified Blob.
// The player receives no room information, file address or credentials.
(() => {
  'use strict'
  const audio = document.querySelector('audio')
  const speed = document.querySelector('button')
  const rates = [1, 1.25, 1.5, 2, 0.75]
  let port, url
  function dispose() {
    audio.pause()
    audio.removeAttribute('src')
    audio.load()
    if (url) URL.revokeObjectURL(url)
    url = undefined
    port?.close()
  }
  function pause() { audio.pause() }
  window.addEventListener('pagehide', dispose, { once: true })
  document.addEventListener('visibilitychange', () => { if (document.hidden) pause() })
  window.addEventListener('message', event => {
    const data = event.data
    if (port || event.source !== window.parent || event.ports.length !== 1 ||
        data?.type !== 'kithmoot:attachment-preview:init' || data.kind !== 'audio' ||
        !(data.blob instanceof Blob) || !data.blob.type.startsWith('audio/')) return
    port = event.ports[0]
    port.onmessage = ({ data }) => {
      if (data?.type === 'kithmoot:attachment-preview:dispose') dispose()
      if (data?.type === 'voice:pause') pause()
    }
    url = URL.createObjectURL(data.blob)
    audio.src = url
    audio.onplay = () => port.postMessage({ type: 'voice:playing' })
    audio.onerror = () => {
      audio.hidden = speed.hidden = true
      document.querySelector('span').hidden = false
    }
    // Streaming WebM from MediaRecorder may have no duration header.
    audio.onloadedmetadata = () => {
      if (audio.duration !== Infinity || !audio.paused) return
      audio.addEventListener('seeked', () => { if (audio.paused) audio.currentTime = 0 }, { once: true })
      audio.currentTime = 121
    }
    speed.onclick = () => { audio.playbackRate = rates[(rates.indexOf(audio.playbackRate) + 1) % rates.length] }
    audio.onratechange = () => {
      speed.textContent = audio.playbackRate + '×'
      speed.setAttribute('aria-label', 'Playback speed, ' + audio.playbackRate + ' times')
    }
  })
})()
