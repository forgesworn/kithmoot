import assert from 'node:assert/strict'
import { expect, type Page } from '@playwright/test'
import { PictureWindow, type Picture } from './node-picture-window.js'

// The creator publishes on device 0, watches on 1, and device 2 is a guest.
// Associate the actual visible sink with its receiver, even when two devices
// have the same name or a share and camera use the same connection.
async function observe() {
  const state = window as unknown as {
    __pcs: RTCPeerConnection[]
    __publicRoomWrites: number
    __kithmootNodeRotation(): { kept: number; fellBack: number } | undefined
  }
  const rows = []
  let publishing = false
  for (const pc of state.__pcs) {
    if (pc.connectionState !== 'connected') continue
    let report: RTCStatsReport
    try { report = await pc.getStats() } catch { continue }
    if (pc.connectionState !== 'connected') continue
    publishing ||= pc.getSenders().some(s => s.track?.readyState === 'live' && s.track.enabled)
    let localType: string | undefined, remoteType: string | undefined, audio = 0
    report.forEach(r => {
      if (r.type === 'transport' && r.selectedCandidatePairId) {
        const pair = report.get(r.selectedCandidatePairId)
        localType = report.get(pair?.localCandidateId)?.candidateType
        remoteType = report.get(pair?.remoteCandidateId)?.candidateType
      }
      if (r.type === 'inbound-rtp' && r.kind === 'audio') audio += r.packetsReceived ?? 0
    })
    const pictures: Picture[] = []
    for (const video of document.querySelectorAll<HTMLVideoElement>('#room .participant video:not(.awaitingFrame)')) {
      const track = (video.srcObject as MediaStream | null)?.getVideoTracks()[0]
      if (!track || !pc.getReceivers().some(r => r.track === track) || !video.videoWidth || video.paused
        || !video.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue
      const rect = video.getBoundingClientRect()
      if (!rect.width || !rect.height || rect.bottom <= 0 || rect.top >= innerHeight || rect.right <= 0 || rect.left >= innerWidth) continue
      const canvas = document.createElement('canvas')
      canvas.width = 32; canvas.height = 24
      const ctx = canvas.getContext('2d')!
      ctx.drawImage(video, 0, 0, 32, 24)
      let hash = 0
      for (const value of ctx.getImageData(0, 0, 32, 24).data) hash = (hash * 31 + value) >>> 0
      const quality = video.getVideoPlaybackQuality()
      report.forEach(r => {
        if (r.type !== 'inbound-rtp' || r.kind !== 'video' || r.trackIdentifier !== track.id || !r.framesDecoded) return
        pictures.push({ role: video.classList.contains('screenPreview') ? 'share' : 'camera',
          stream: r.id, hash, presented: quality.totalVideoFrames - quality.droppedVideoFrames,
          received: r.framesReceived, decoded: r.framesDecoded, freezes: r.freezeCount, frozenMs: Math.round(1000 * (r.totalFreezesDuration ?? 0)) })
      })
    }
    rows.push({ local: /^o=\S+ (\S+)/m.exec(pc.localDescription?.sdp ?? '')?.[1],
      remote: /^o=\S+ (\S+)/m.exec(pc.remoteDescription?.sdp ?? '')?.[1],
      policy: pc.getConfiguration().iceTransportPolicy, localType, remoteType, audio, pictures })
  }
  return { rows, publishing, writes: state.__publicRoomWrites, rotation: state.__kithmootNodeRotation(), created: state.__pcs.length }
}

export async function checkPictures(pages: Page[], credentials: number[], seconds: number, checkpoints: unknown[]) {
  const guest = pages[2]!
  await guest.locator('#toggleScreen').click()
  await expect(guest.locator('#toggleScreen')).toHaveAttribute('data-on', 'true')
  const initial = [...credentials]
  const windows = new Map<string, PictureWindow>()
  const start = performance.now()
  const initialRotations: number[] = []
  let rotations: number[] = []
  let sharing = true, maxSampleGapMs = 0
  for (;;) {
    if (sharing && Math.round(performance.now() - start) >= (seconds - 35) * 1000) {
      await guest.locator('#toggleScreen').click()
      await expect(guest.locator('#toggleScreen')).toHaveAttribute('data-on', 'false')
      sharing = false
    }
    const devices = await Promise.all(pages.map(p => p.evaluate(observe)))
    const ms = Math.round(performance.now() - start)
    rotations = devices.map(d => {
      assert(d.rotation, 'missing node rotation diagnostics')
      return d.rotation.kept + d.rotation.fellBack
    })
    if (!initialRotations.length) initialRotations.push(...rotations)
    const paths = []
    for (const [receiver, device] of devices.entries()) {
      assert.equal(device.writes, 0, 'room writes outside the node')
      for (const row of device.rows) {
        assert.equal(row.policy, 'relay')
        // During a restart a relay can be learnt peer-reflexively. Each
        // browser still has to prove its own local candidate is relayed.
        if (row.localType) assert.equal(row.localType, 'relay')
        if (row.remoteType) assert(['relay', 'prflx'].includes(row.remoteType))
      }
      for (const sender of [0, 2]) {
        if (sender === receiver) continue
        const rows = device.rows.filter(row => row.localType && row.remoteType && row.local && row.remote &&
          devices[sender]!.rows.some(other => other.local === row.remote && other.remote === row.local))
        for (const role of sender === 2 && sharing ? ['camera', 'share'] : ['camera']) {
          const path = `${sender}->${receiver} ${role}`
          const window = windows.get(path) ?? new PictureWindow()
          windows.set(path, window)
          const feeds = rows.flatMap(row => {
            const base = { generation: row.local + '/' + row.remote, audio: row.audio }
            const pictures = row.pictures.filter(p => p.role === role)
            return pictures.length ? pictures.map(picture => ({ ...base, picture })) : [base]
          })
          const progress = window.observe(ms, feeds)
          maxSampleGapMs = Math.max(maxSampleGapMs, progress.sampleGapMs)
          paths.push({ path, ...progress, connections: rows.length,
            pictures: rows.flatMap(row => row.pictures.filter(p => p.role === role)
              .map(p => ({ received: p.received, decoded: p.decoded, presented: p.presented, freezes: p.freezes, frozenMs: p.frozenMs }))) })
        }
      }
    }
    checkpoints.push({ ms, sharing, credentials: [...credentials], paths,
      rotations: devices.map(d => ({ ...d.rotation, created: d.created })) })
    assert(!devices[1]!.publishing, 'the companion must be receive-only')
    if (ms >= seconds * 1000) break
    await guest.waitForTimeout(1000)
  }
  const summary = Array.from(windows, ([path, window]) => ({ path, movingSamples: window.movingSamples,
    maxPictureGapMs: window.maxPictureGapMs, maxAudioGapMs: window.maxAudioGapMs }))
  checkpoints.push({ summary, maxSampleGapMs })
  expect.soft(maxSampleGapMs, 'observer did not sample often enough').toBeLessThanOrEqual(3000)
  expect(summary).toHaveLength(6)
  for (const row of summary) {
    expect.soft(row.maxPictureGapMs, row.path + ' picture gap').toBeLessThanOrEqual(10_000)
    if (row.path.endsWith('camera'))
      expect.soft(row.maxAudioGapMs, row.path + ' audio packet gap').toBeLessThanOrEqual(10_000)
  }
  for (const [index, n] of credentials.entries()) {
    expect.soft(n, `device ${index} must renew its login`).toBeGreaterThan(initial[index]!)
    expect.soft(rotations[index]!, `device ${index} must exercise connection rotation`).toBeGreaterThan(initialRotations[index]!)
  }
}
