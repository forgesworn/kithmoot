// A lost player must not erase the evidence from the others or prevent
// teardown. Read the existing meters without stopping or restarting them.
export async function sceneFailure(pages, screen, timeoutMs = 2000) {
  const players = Array(pages.length).fill(null)
  const readings = pages.map(async (page, i) => {
    players[i] = await page.evaluate(() => {
      const video = document.querySelector('video')
      const join = window.joinStats?.()
      const progress = window.progress?.()
      return {
        mediaMs: Math.round(video.currentTime * 1000), paused: video.paused, readyState: video.readyState,
        firstGalleryMs: join?.firstGalleryMs ?? null, frames: progress?.frames ?? null,
        ticks: join?.ticks ?? null, missingTones: join?.missingTones ?? null, missesByMic: join?.missesByMic ?? null,
        waits: join?.waits ?? null, stalls: join?.stalls ?? null,
        observation: window.lastSample ?? null,
      }
    })
  })
  let timer
  try {
    await Promise.race([Promise.allSettled(readings),
      new Promise(resolve => { timer = setTimeout(resolve, timeoutMs) })])
    // A late reply cannot change the recorded result.
    return { screen, players: players.slice() }
  } finally { clearTimeout(timer) }
}
