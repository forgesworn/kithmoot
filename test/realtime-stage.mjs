// Optional full-browser stage exercise. Keep all microphone and presentation
// subscriptions. Only off-page camera video can be omitted from the offer.
import { strict as assert } from 'node:assert';

export function stageProfile(env, counts, forwardedVideo) {
  const limit = env.REALTIME_STAGE_CAMERAS;
  const window = env.REALTIME_STAGE_AUDIO_BATCH_MS ?? 'adaptive';
  const stageAudioBatchMs = window === 'adaptive' ? window : Number(window);
  if (env.REALTIME_STAGE_AUDIO_BATCH_MS !== undefined) {
    assert(limit !== undefined && counts.every(n => n >= 12) && env.REALTIME_AUDIO_BATCHING !== '0'
      && (stageAudioBatchMs === 'adaptive' || [4, 8].includes(stageAudioBatchMs)), 'Choose adaptive, 4 or 8 ms with audio batching and at least 12 publishers');
  }
  const seconds = Number(env.REALTIME_STAGE_SECONDS ?? 4);
  const second = Number(env.REALTIME_SECOND_BROWSER_DEVICES ?? 0);
  const endpoint = env.REALTIME_SECOND_BROWSER_WS;
  const port = Number(env.REALTIME_STAGE_PORT ?? 0);
  if (limit === undefined) {
    assert(!endpoint && second === 0 && port === 0 && !env.REALTIME_STAGE_SECONDS, 'Choose REALTIME_STAGE_CAMERAS first');
    return;
  }
  assert(forwardedVideo && counts.every(n => [4, 6, 8, 12, 16, 24, 32].includes(n)), 'Select forwarded audio-video at 4, 6, 8, 12, 16, 24 or 32 clients');
  assert(limit === 'all' || (Number.isInteger(+limit) && +limit >= 1 && counts.every(n => +limit < n)), 'Invalid remote camera count');
  assert(Number.isInteger(seconds) && seconds >= 4 && seconds <= 120, 'Choose 4 to 120 stage seconds');
  assert(Number.isInteger(port) && Number.isInteger(second) && second >= 0 && counts.every(n => second <= n)
    && Boolean(second) === Boolean(endpoint) && Boolean(second) === Boolean(port), 'Choose a second browser, device count and loopback fixture port together');
  if (second) {
    const url = new URL(endpoint);
    assert(url.hostname === '127.0.0.1' && url.protocol === 'ws:' && !url.username && !url.password && url.port && !url.hash, 'Use a private loopback browser connection');
    assert(Number.isInteger(port) && port >= 1024 && port <= 65535, 'Choose a loopback fixture port');
  }
  return { cameras: limit === 'all' ? undefined : +limit, seconds, second, endpoint, port, stageAudioBatchMs };
}

// The second participant mixes the programme. A remote producer must reach
// the same loopback port through the private test tunnel.
export function producerPort(env, counts, stage, audience) {
  const port = Number(env.REALTIME_PRODUCER_PORT ?? 0);
  const remote = audience && counts.some(n => n - stage.second <= 1);
  // A second Chromium process on the origin host can publish over WHIP
  // without a WebSocket receiver. Keep accepting an existing port setting.
  const needsPort = remote && (audience.ingest !== 'whip' || port !== 0);
  assert(needsPort ? Number.isInteger(port) && port >= 1024 && port <= 65535 : port === 0,
    'Set the loopback producer port only with a remote programme producer');
  if (stage?.second && audience) {
    const stageUrl = new URL(stage.endpoint).href;
    assert(!audience.remote.some(peer => new URL(peer.endpoint).href === stageUrl), 'Use separate browsers for the stage and audience');
  }
  if (port) assert(![stage.port, audience.port, Number(env.REALTIME_RELAY_PORT ?? 62974)].includes(port),
    'Keep the producer port separate from the stage, meeting and relay');
  return port;
}

export function stageSources(descriptions, listener, cameras, producer) {
  // Only the programme producer needs every camera for the broadcast grid.
  // Other listeners wrap around the gallery. No one receives their own feed.
  const n = descriptions.length;
  return descriptions.flatMap((sources, sender) => sender === listener ? [] : sources.map(source =>
    listener === producer || source.role === 'screen' || (sender - listener + n) % n <= cameras
      ? source : { ...source, video: undefined }));
}

// Count affected sources once, even if the same source freezes repeatedly.
export function stageVideo(plan) {
  const frozen = new Set(), unexpected = new Set();
  const frozenScreens = new Set(), requested = new Set(), frozenDuringRequest = new Set();
  let redCentre = 0, missingEdge = 0;
  return {
    observe(previous, rows) {
      for (const [i, sources] of plan.entries()) {
        for (const [j, source] of sources.entries()) {
          const media = rows[i].media[j];
          const path = i + '/' + j;
          if (!source.video) {
            if (media.width !== 0) unexpected.add(path);
            continue;
          }
          if (source.role === 'screen') {
            // Private red centre must be covered while the green edge stays visible.
            if (media.pixels[0] >= 80) redCentre++;
            if (!(media.pixels[5] > 130)) missingEdge++;
          }
          // A request is evidence of local pressure only. Keep every
          // non-advancing path in the original strict freeze check.
          if (media.pauseRequested) requested.add(path);
          if (rows[i].adapter.decoders[j].videoFrames <= previous[i].adapter.decoders[j].videoFrames
            || media.videoTime <= previous[i].media[j].videoTime) {
            frozen.add(path);
            if (source.role === 'screen') frozenScreens.add(path);
            if (media.pauseRequested && previous[i].media[j].pauseRequested) frozenDuringRequest.add(path);
          }
        }
      }
    },
    finish(frames, durationMs) {
      let cameras = 0, hidden = 0, screens = 0, slowest = Infinity;
      for (const [i, sources] of plan.entries()) {
        for (const [j, source] of sources.entries()) {
          if (!source.video) {
            hidden++;
            if (frames[i][j] !== 0) unexpected.add(i + '/' + j);
            continue;
          }
          if (source.role === 'screen') screens++;
          else cameras++;
          slowest = Math.min(slowest, frames[i][j] * 1000 / durationMs);
        }
      }
      return { cameras, hidden, screens, minFramesPerSecond: slowest, frozen: frozen.size,
        frozenScreens: frozenScreens.size, pauseRequested: requested.size, frozenDuringRequest: frozenDuringRequest.size,
        unexpected: unexpected.size, redCentre, missingEdge };
    },
  };
}

// Only return aggregate counters. Never include transport or room identities.
// Both endpoints on the second browser still go through the first operator.
export function stageAudioPaths(plan, clients, secondary, baseline, samples) {
  const paths = {};
  const side = second => second ? 'second' : 'first';
  const final = samples.at(-1);
  for (const [i, sources] of plan.entries()) {
    for (const [j, source] of sources.entries()) {
      const sender = clients.indexOf(source.sender);
      assert(sender >= 0 && sender !== i, 'Missing or local stage sender');
      const route = side(secondary(sender)) + '-' + side(secondary(i));
      const path = paths[route] ??= { directions: 0, stalledWindows: 0, late: 0, decoderQueue: 0, playoutQueue: 0 };
      path.directions++;
      const decode = rows => rows[i].adapter.decoders[j];
      for (const [k, rows] of samples.entries()) {
        if (decode(rows).audioFrames === decode(k ? samples[k - 1] : baseline).audioFrames) path.stalledWindows++;
      }
      if (decode(baseline).pcmRender) {
        accumulateRender(path.render ??= renderCounters(), rows => decode(rows).pcmRender, baseline, samples);
      }
      for (const reason of ['late', 'decoderQueue', 'playoutQueue']) {
        const delta = decode(final).audioDecodeDrops[reason] - decode(baseline).audioDecodeDrops[reason];
        assert(Number.isSafeInteger(delta) && delta >= 0, 'Invalid audio drop counter');
        path[reason] += delta;
      }
    }
  }
  return paths;
}

function renderCounters() {
  return { directions: 0, stalledWindows: 0, renderedSamples: 0,
    missedSamples: 0, gapSamples: 0, gaps: 0, gapsOver20ms: 0, gapsOver150ms: 0 };
}

function accumulateRender(path, stats, baseline, samples) {
  path.directions++;
  let previous = stats(baseline);
  for (const rows of samples) {
    const current = stats(rows);
    assert(previous && current, 'Missing worklet output counters');
    for (const key of ['renderedSamples', 'missedSamples', 'gapSamples', 'gaps', 'gapsOver20ms', 'gapsOver150ms']) {
      const delta = current[key] - previous[key];
      assert(Number.isSafeInteger(delta) && delta >= 0, 'Invalid worklet output counter');
      path[key] += delta;
    }
    if (current.renderedSamples === previous.renderedSamples) path.stalledWindows++;
    previous = current;
  }
}

// Count output independently of decoder submissions. An advancing audio
// context alone cannot tell us whether a single participant went silent.
export function stageRender(plan, baseline, samples) {
  const totals = { microphones: renderCounters(), shares: renderCounters() };
  for (const [i, sources] of plan.entries()) {
    for (const [j, source] of sources.entries()) {
      const role = source.role === 'screen' ? 'shares' : 'microphones';
      const path = totals[role];
      accumulateRender(path, rows => rows[i].adapter.decoders[j].pcmRender, baseline, samples);
    }
  }
  return totals;
}

// Each path has a fixed set of directions. Sum only the interval counters.
function addCounters(total, interval) {
  for (const [name, value] of Object.entries(interval)) {
    if (name === 'directions') total.directions = value;
    else if (name === 'render') addCounters(total.render ??= {}, value);
    else total[name] = (total[name] ?? 0) + value;
  }
}

// The worklet reports a gap when sound resumes. A delayed page can
// therefore have missed its camera timer in the preceding interval.
// Use ordinal positions only. A presenter can send both a mic and a share.
function severeAudioWindow(plan, clients, previous, rows, fromMs, toMs) {
  const paths = [];
  for (const [listener, sources] of plan.entries()) {
    for (const [j, source] of sources.entries()) {
      const before = previous[listener].adapter.decoders[j];
      const after = rows[listener].adapter.decoders[j];
      const gaps = after.pcmRender.gapsOver150ms - before.pcmRender.gapsOver150ms;
      if (gaps) paths.push([listener, clients.indexOf(source.sender), source.role, gaps,
        after.audioDecodeDrops.late - before.audioDecodeDrops.late]);
    }
  }
  const intervals = samples => samples.map(row => row.cameraIntervalMs ?? null);
  return { fromMs, toMs, cameraIntervalMs: intervals(rows),
    previousCameraIntervalMs: fromMs ? intervals(previous) : null, paths };
}

// Keep the previous snapshot for deltas, never the full history of every
// decoder and media element. The timeline contains only counts and offsets.
export function stageMonitor(plan, clients, secondary, baseline, producer, pcm) {
  const pictures = stageVideo(plan);
  const severeAudio = { windows: 0, examples: [] };
  // A presenter's microphone and shared sound travel on different paths.
  // The producer's own microphone bypasses these remote decoders.
  const producerInputs = pcm && producer !== undefined ? plan[producer].map(source => ({
    sender: clients.indexOf(source.sender), role: source.role, firstGapOver20ms: null,
    gapsOver20ms: 0, gapsOver150ms: 0, gapSamples: 0, missedSamples: 0, late: 0, decoderQueue: 0, playoutQueue: 0,
  })) : [];
  const producerCadence = { peaks: [], examples: [] };
  const audioPaths = {}, render = {}, gapWindows = [], stalledDirectionsPerWindow = [];
  let previous = baseline, fromMs = 0, healthy = true;
  return {
    observe(rows, toMs) {
      healthy &&= rows.every(row => row.sourceTracksLive && !row.errors.length
        && !row.adapter.closed && row.transport.ready && !row.transport.closed);
      pictures.observe(previous, rows);
      const paths = stageAudioPaths(plan, clients, secondary, previous, [rows]);
      let stalled = 0;
      for (const [route, counts] of Object.entries(paths)) {
        stalled += counts.stalledWindows;
        addCounters(audioPaths[route] ??= {}, counts);
      }
      stalledDirectionsPerWindow.push(stalled);
      if (pcm) {
        const all = stageRender(plan, previous, [rows]);
        for (const [role, counts] of Object.entries(all)) addCounters(render[role] ??= {}, counts);
        // Snapshot deltas have already been validated by stageAudioPaths.
        for (const [j, path] of producerInputs.entries()) {
          const before = previous[producer].adapter.decoders[j], after = rows[producer].adapter.decoders[j];
          for (const key of ['gapsOver20ms', 'gapsOver150ms', 'gapSamples', 'missedSamples']) {
            path[key] += after.pcmRender[key] - before.pcmRender[key];
          }
          if (path.gapsOver20ms && !path.firstGapOver20ms) path.firstGapOver20ms = { fromMs, toMs };
          for (const key of ['late', 'decoderQueue', 'playoutQueue']) {
            path[key] += after.audioDecodeDrops[key] - before.audioDecodeDrops[key];
          }
        }
        // Same order as the producer's remote bindings. Keep every path's
        // peak and a bounded number of examples around interrupted playout.
        const cadence = rows[producer]?.producerCadence;
        if (baseline[producer]?.producerCadence) {
          assert(Array.isArray(cadence), 'Missing producer audio timing');
          assert.equal(cadence.length, producerInputs.length);
          for (const [j, stages] of cadence.entries()) {
            const peaks = producerCadence.peaks[j] ??= {};
            for (const step of ['received', 'submitted', 'decoded']) {
              const { count, longestMs } = stages[step];
              assert(Number.isSafeInteger(count) && count >= 0);
              assert(Number.isFinite(longestMs) && longestMs >= 0, 'Missing producer audio timing');
              if (!peaks[step] || longestMs > peaks[step].longestMs) peaks[step] = { longestMs, fromMs, toMs };
            }
          }
        }
        const over20ms = all.microphones.gapsOver20ms + all.shares.gapsOver20ms;
        const over150ms = all.microphones.gapsOver150ms + all.shares.gapsOver150ms;
        if (over150ms) {
          severeAudio.windows++;
          if (severeAudio.examples.length < 12) {
            severeAudio.examples.push(severeAudioWindow(plan, clients, previous, rows, fromMs, toMs));
          }
        }
        if (producer !== undefined && over20ms) {
          const input = stageRender([plan[producer]], [previous[producer]], [[rows[producer]]]);
          const producerOver150ms = input.microphones.gapsOver150ms + input.shares.gapsOver150ms;
          if (cadence && producerOver150ms > 0 && producerCadence.examples.length < 12) {
            producerCadence.examples.push({ fromMs, toMs, previous: previous[producer].producerCadence, current: cadence });
          }
          gapWindows.push({ fromMs, toMs, over20ms, over150ms,
            producerOver20ms: input.microphones.gapsOver20ms + input.shares.gapsOver20ms,
            producerOver150ms });
        }
      }
      previous = rows;
      fromMs = toMs;
    },
    finish(frames, durationMs) {
      return { healthy, audioPaths, render, gapWindows, severeAudio, producerInputs, producerCadence, stalledDirectionsPerWindow, video: pictures.finish(frames, durationMs) };
    },
  };
}

// The fixture's interval counts reset at every snapshot. Exclude setup
// and teardown. A missing IPC interval (including the bounded sample cap)
// makes the peak unknown, even when all retained intervals look healthy.
export function operatorTimerSummary({ measurementStart, measurementEnd, periodic }) {
  const start = measurementStart?.timer?.until, end = measurementEnd?.timer?.until;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  const summary = { ticks: 0, over20ms: 0, over80ms: 0, over150ms: 0, maxSlipMs: 0, peakAtMs: null };
  const sends = { calls: 0, totalMs: 0, maxMs: 0, over1ms: 0, over20ms: 0 };
  let complete = true;
  let previous = start;
  let previousDrops = measurementStart.forwarding?.dropped;
  for (const { timer, forwarding } of [...periodic, measurementEnd]) {
    if (!timer) return null;
    if (timer.until <= start || timer.until > end) continue;
    if (timer.since !== previous) return null;
    previous = timer.until;
    if (!timer.sends) complete = false;
    else {
      for (const key of ['calls', 'totalMs', 'over1ms', 'over20ms']) sends[key] += timer.sends[key];
      sends.maxMs = Math.max(sends.maxMs, timer.sends.maxMs);
    }
    for (const key of ['ticks', 'over20ms', 'over80ms', 'over150ms']) summary[key] += timer[key];
    if (timer.maxSlipMs > summary.maxSlipMs) {
      summary.maxSlipMs = timer.maxSlipMs;
      summary.peakAtMs = Math.round(timer.peakAtMs - start);
      // Only attribute CPU and sends for a complete timer tick. A tick
      // may span periodic snapshots or begin before measurement started.
      delete summary.peakTick;
      if (timer.peakTick && timer.peakAtMs - timer.peakTick.wallMs >= start) summary.peakTick = timer.peakTick;
      // A forwarding snapshot covers the whole timer interval. Drops
      // inside that interval may also predate or follow the timer slip.
      delete summary.peakInterval;
      const current = forwarding?.dropped;
      if (Number.isSafeInteger(previousDrops) && previousDrops >= 0 && Number.isSafeInteger(current) && current >= previousDrops) {
        summary.peakInterval = { fromMs: Math.round(timer.since - start), toMs: Math.round(timer.until - start),
          droppedDatagrams: current - previousDrops };
      }
    }
    previousDrops = forwarding?.dropped;
  }
  if (complete) summary.sends = sends;
  return summary.ticks ? summary : null;
}
