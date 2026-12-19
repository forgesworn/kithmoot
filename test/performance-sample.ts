import type { Page } from '@playwright/test'

/** Browser-side collection. Never export candidate addresses or room identity. */
export async function performanceSample(includeDiagnosticDetails: boolean) {
  const peers = (window as unknown as { __pcs?: RTCPeerConnection[] }).__pcs ?? []
  const presentation = window.__syntheticPresentation
  const connections = await Promise.all(peers.map(async (pc, connection) => {
    const streams: Record<string, unknown>[] = []
    const paths: Record<string, unknown>[] = []
    const audioSources = new Map<string, { energy: number | null; duration: number | null }>()
    // Which outbound stream each sending track feeds, so a sender can be
    // matched to its counters without exporting the track's id.
    const outboundByTrack = new Map<string, string>()
    let error: string | null = null
    try {
      const report = await pc.getStats()
      const byId = new Map<string, Record<string, unknown>>()
      const selected = new Set<string>()
      report.forEach(row => {
        byId.set(row.id, row)
        if (row.type === 'transport' && row.selectedCandidatePairId) selected.add(row.selectedCandidatePairId)
      })
      report.forEach(row => {
        if (row.type === 'inbound-rtp' || row.type === 'outbound-rtp') {
          const stream: Record<string, unknown> = { series: `${connection}:${row.type}:${row.id}`, direction: row.type, kind: row.kind }
          if (includeDiagnosticDetails && row.mid !== undefined) stream.mid = row.mid
          for (const key of ['bytesReceived', 'bytesSent', 'packetsReceived', 'packetsSent', 'packetsLost', 'framesDecoded', 'framesEncoded', 'framesPerSecond', 'frameWidth', 'frameHeight', 'jitter', 'jitterBufferDelay', 'jitterBufferEmittedCount', 'totalAudioEnergy', 'totalSamplesDuration',
            'totalSamplesReceived', 'concealedSamples', 'silentConcealedSamples', 'concealmentEvents',
            'insertedSamplesForDeceleration', 'removedSamplesForAcceleration', 'totalEncodeTime', 'totalDecodeTime', 'freezeCount', 'totalFreezesDuration', 'qualityLimitationReason', 'targetBitrate', 'nackCount', 'packetsDiscarded']) {
            if (typeof row[key] === 'number' || typeof row[key] === 'string') stream[key] = row[key]
          }
          const codec = byId.get(row.codecId)
          if (codec?.mimeType) stream.codec = codec.mimeType
          if (includeDiagnosticDetails && row.type === 'outbound-rtp') {
            // A paused encoding reports `active: false` and its counters stop.
            if (typeof row.active === 'boolean') stream.active = row.active
            const source = byId.get(row.mediaSourceId)
            if (typeof source?.trackIdentifier === 'string') outboundByTrack.set(source.trackIdentifier, stream.series as string)
          }
          if (row.type === 'outbound-rtp' && row.kind === 'video') {
            const source = byId.get(row.mediaSourceId)
            stream.videoSource = source?.type === 'media-source' ? {
              frames: typeof source.frames === 'number' ? source.frames : null,
              framesPerSecond: typeof source.framesPerSecond === 'number' ? source.framesPerSecond : null,
              syntheticPresentation: presentation ? source.trackIdentifier === presentation.trackId : null,
            } : null
          }
          streams.push(stream)
        }
        if (includeDiagnosticDetails && row.type === 'media-source' && row.kind === 'audio' && row.trackIdentifier) {
          audioSources.set(row.trackIdentifier, { energy: row.totalAudioEnergy ?? null, duration: row.totalSamplesDuration ?? null })
        }
        if (row.type === 'candidate-pair' && selected.has(row.id)) {
          const local = byId.get(row.localCandidateId)
          const remote = byId.get(row.remoteCandidateId)
          paths.push({ state: row.state, localType: local?.candidateType ?? null, remoteType: remote?.candidateType ?? null, protocol: local?.protocol ?? null, relayProtocol: local?.relayProtocol ?? null, roundTripSeconds: row.currentRoundTripTime ?? null, availableOutgoingBitrate: row.availableOutgoingBitrate ?? null, availableIncomingBitrate: row.availableIncomingBitrate ?? null, bytesSent: row.bytesSent ?? null, bytesReceived: row.bytesReceived ?? null })
        }
      })
    } catch { error = 'getStats failed' }
    const diagnostic = includeDiagnosticDetails ? {
      // Match the per-connection SDP session numbers in the test runner.
      // They are only used in memory and never written into a receipt.
      localSession: /^o=\S+ (\S+)/m.exec(pc.localDescription?.sdp ?? '')?.[1],
      remoteSession: /^o=\S+ (\S+)/m.exec(pc.remoteDescription?.sdp ?? '')?.[1],
      iceState: pc.iceConnectionState,
      iceGathering: pc.iceGatheringState,
      signalling: pc.signalingState,
      receiving: pc.getTransceivers().map(({ mid, currentDirection, receiver: { track } }) => ({
        mid, direction: currentDirection, kind: track.kind, state: track.readyState, muted: track.muted,
      })),
      // `wanted` is the direction this side asked for, `direction` the one
      // negotiated; `encodings` and `outbound` say whether the sender is
      // switched on and which stream's counters belong to it.
      audioSenders: pc.getTransceivers().flatMap(({ mid, direction, currentDirection, sender }) => {
        const track = sender.track
        return track?.kind === 'audio' ? [{
          mid, direction: currentDirection, wanted: direction, state: track.readyState, enabled: track.enabled, muted: track.muted,
          source: audioSources.get(track.id) ?? null,
          outbound: outboundByTrack.get(track.id) ?? null,
          encodings: (sender.getParameters().encodings ?? []).map(({ active, maxBitrate }) => ({ active, maxBitrate: maxBitrate ?? null })),
        }] : []
      }),
    } : undefined
    return { connection, state: pc.connectionState, streams, paths, error, diagnostic }
  }))
  const videos = Array.from(document.querySelectorAll<HTMLVideoElement>('#room video, .shareViewer video')).map((video, index) => {
    const frames = video.getVideoPlaybackQuality?.()
    const rect = video.getBoundingClientRect()
    return { index, width: video.videoWidth, height: video.videoHeight, time: video.currentTime, paused: video.paused, readyState: video.readyState, visible: rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight, frames: frames?.totalVideoFrames ?? null, dropped: frames?.droppedVideoFrames ?? null }
  })
  const chatMutations = (window as unknown as { __perfChatMutations?: { records: number; added: number; removed: number } }).__perfChatMutations
  const chatRenderPlans = (window as unknown as { __chatRenderPlans?: { append: number; full: number; reasons: Record<string, number> } }).__chatRenderPlans
  return { atMs: performance.now(), visibility: document.visibilityState, connections, videos,
    presentationSource: presentation ? {
      drawnFrames: presentation.drawnFrames,
      lastDrawAtMs: presentation.lastDrawAtMs,
      maxGapMs: presentation.maxGapMs,
      maxGapEndedAtMs: presentation.maxGapEndedAtMs,
      resumedAtMs: presentation.resumedAtMs,
    } : null,
    chatMutations: chatMutations ? { ...chatMutations } : { records: 0, added: 0, removed: 0 },
    chatRenderPlans: chatRenderPlans ? { append: chatRenderPlans.append, full: chatRenderPlans.full, reasons: { ...chatRenderPlans.reasons } } : null }
}

/** One bounded read across the active clients, keeping only anonymous device numbers and media stats. */
export async function mediaFailureSnapshot(pages: readonly Page[]) {
  const snapshots = await Promise.all(pages.map(async (page) => {
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        page.evaluate(performanceSample, true).catch(() => null),
        new Promise<null>(resolve => { timeout = setTimeout(() => resolve(null), 5_000) }),
      ])
    } finally {
      clearTimeout(timeout)
    }
  }))

  const deviceBySession = new Map<string, number | null>()
  snapshots.forEach((snapshot, index) => {
    const device = index + 1
    for (const connection of snapshot?.connections ?? []) {
      const session = connection.diagnostic?.localSession
      if (!session) continue
      const previous = deviceBySession.get(session)
      deviceBySession.set(session, previous === undefined || previous === device ? device : null)
    }
  })

  return snapshots.map((snapshot, index) => ({
    device: index + 1,
    atMs: snapshot?.atMs ?? null,
    connections: snapshot?.connections.map(({ diagnostic, ...connection }) => {
      const { localSession: _local, remoteSession, ...states } = diagnostic ?? {}
      return { ...connection, ...states, peer: remoteSession ? deviceBySession.get(remoteSession) ?? null : null }
    }) ?? null,
  }))
}
