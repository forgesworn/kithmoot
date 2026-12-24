#!/usr/bin/env node
// Standalone, finite qualification: actual suite WASM, NIP-44, WebRTC,
// native independent operator and browser VP8/Opus encode/decode.
import { chromium } from '@playwright/test';
import { build } from 'esbuild';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { readFile, writeFile, mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { isAbsolute, join, resolve, extname } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { getPublicKey } from 'nostr-tools/pure';
import { strict as assert } from 'node:assert';
import { continuitySummary, flightSummary, galleryContinuity } from './realtime-flight.mjs';
import { stageProfile, producerPort, stageSources, stageMonitor, operatorTimerSummary } from './realtime-stage.mjs';
import { assertShareDetail, assertAudienceTiming, audienceProfile, withViewers } from './realtime-viewers.mjs';
import { rtpLab } from './rtp-stage.lab.mjs';
import { buildRealtimeOperator } from '../scripts/build-realtime-operator.mjs';

const root = resolve(import.meta.dirname, '..');
const output = resolve(process.env.REALTIME_RESULTS_DIR ?? join(root, 'test-results/realtime'));
const prepared = process.env.REALTIME_PREBUILT ? resolve(process.env.REALTIME_PREPARED_DIR ?? join(root, 'test-results/realtime')) : output;
const profiles = process.env.REALTIME_PROFILES_DIR;
const privateSpry = process.env.REALTIME_LOCAL_SPRY_BINARY;
const closeLab = [];
let issue;
const meshBaseline = process.env.REALTIME_TOPOLOGY === 'mesh';
const media = process.env.REALTIME_MEDIA ?? 'audio-video';
assert(['audio-video', 'audio', 'audio-listener'].includes(media), 'Unknown generated media profile');
const audioPlayout = process.env.REALTIME_AUDIO_PLAYOUT ?? 'tracks';
assert(['pcm', 'tracks'].includes(audioPlayout), 'Unknown audio playback graph');
const videoOutput = process.env.REALTIME_VIDEO_OUTPUT;
if (videoOutput !== undefined) assert(media === 'audio-video' && ['canvas', 'frames'].includes(videoOutput), 'Choose canvas or frames for video');
const oneListener = media === 'audio-listener';
assert(!oneListener || !meshBaseline, 'The single-listener profile requires forwarding');
const audioSubscriptions = process.env.REALTIME_AUDIO_SUBSCRIPTIONS ?? 'all';
assert(audioSubscriptions === 'all' || (oneListener && audioSubscriptions === 'listener'),
  'Listener-only subscriptions require the single-listener profile');
const listenerSubscriptions = audioSubscriptions === 'listener';
const receiveAudioBatches = !meshBaseline && process.env.REALTIME_AUDIO_BATCHING !== '0';
const lightPeersPerPage = 4;
const audioOnly = media !== 'audio-video';
const diagnosticOperator = join(output, 'audio-operator.mjs');
const counts = (process.env.REALTIME_PARTICIPANTS ?? '2,4,8').split(',').map(Number);
const stage = stageProfile(process.env, counts, !audioOnly && !meshBaseline);
const videoEncoder = process.env.KITHMOOT_AUDIENCE_VIDEO_ENCODER ?? 'x264';
const audience = process.env.REALTIME_STAGE_AUDIENCE === '1' && audienceProfile(process.env);
if (audience) {
  assert(videoEncoder === 'x264' || videoEncoder === 'videotoolbox', 'Choose x264 or videotoolbox as the video encoder');
  assert(stage && audioPlayout === 'pcm' && isAbsolute(process.env.KITHMOOT_SAPFLOW_BIN ?? ''),
    'The audience needs a forwarded stage, PCM and an absolute path to the loopback Sapflow binary');
}
const ingressPort = producerPort(process.env, counts, stage, audience);
const signedStage = process.env.REALTIME_STAGE_SIGNED === '1';
if (process.env.REALTIME_STAGE_SIGNED !== undefined)
  assert(signedStage && stage && !profiles && !audience, 'Use signed media only for a standalone generated stage on the local relay');
if (privateSpry !== undefined) {
  assert(isAbsolute(privateSpry) && signedStage && stage && !stage.second && !profiles && !meshBaseline && !audience,
    'Local TURN requires a signed standalone stage, one host and no external profiles');
}
const traceGallery = process.env.REALTIME_TRACE_AUDIO === 'gallery';
if (traceGallery) assert(stage?.cameras > 1 && counts.every(n => stage.cameras < n - 1), 'Select a paged stage to trace gallery audio');
const tracePresenters = traceGallery || process.env.REALTIME_TRACE_AUDIO === 'presenters';
const traceAudio = tracePresenters || process.env.REALTIME_TRACE_AUDIO === '1';
if (traceAudio) {
  assert(stage && !profiles, 'Audio timing requires a local generated stage');
  assert(tracePresenters || !stage.second, 'Use presenters for separate clocks');
}
const diagnoseOperator = (audioOnly || !!stage) && !meshBaseline;
const supportedCounts = audioOnly && !meshBaseline ? [2, 4, 8, 12, 16, 24, 32] : [2, 4, 8];
assert(stage || counts.every(n => supportedCounts.includes(n)), 'Participant count is outside the fixture profile');
const audioBurstSize = Number(process.env.REALTIME_AUDIO_BURST ?? 0);
assert(audioBurstSize === 0 || audioBurstSize === 6 && media === 'audio' && !meshBaseline && counts.length === 1 && counts[0] === 2,
  'The six-packet audio burst requires the two-participant forwarded playback profile');
const audioDelayMs = Number(process.env.REALTIME_AUDIO_DELAY_MS ?? 0);
assert(audioDelayMs === 0 || audioDelayMs === 650 && media === 'audio' && !meshBaseline
  && counts.length === 1 && counts[0] === 2 && audioBurstSize === 0,
  'The delayed-audio test requires two participants and ordinary forwarded audio');
// Native close is capped at 500 ms per ICE agent. Eight serial blackholed
// closes measured 4.254 s; allow that finite cleanup plus process overhead.
const shutdownGraceMs = Math.max(6000, Math.max(...counts) * 500 + 2000);
assert(!profiles || !meshBaseline, 'The mesh baseline uses explicit direct loopback ICE');
assert(!profiles || !stage?.second, 'Use direct ICE for the two-browser fixture');
if (profiles) assert(((await stat(profiles)).mode & 0o077) === 0, 'Private profiles directory required');
const scratch = await mkdtemp(join(tmpdir(), 'kithmoot-realtime-'));
const children = new Set();
let browser, secondBrowser, server;
const contexts = [];
const results = { format: 1, suite: 'Spry/RelaySwarm/Sapflow realtime adapter', generatedMediaOnly: true,
  media, audioPlayout, receiveAudioBatches, audioBurstSize, audioDelayMs, physicalDevice: false, certificateBypass: false,
  clientNetwork: stage?.second ? 'two browser processes, separate clocks assumed' : 'one host',
  ...(audience && { audienceBrowsers: { localPlayers: audience.local, localBrowser: audience.local ? audience.localBrowser : null, remotePlayers: audience.remote.map(c => c.players) },
    audienceStartup: { link: audience.link, warmupMs: audience.warmupMs, keyframeSeconds: audience.keyframeSeconds,
      ingest: audience.ingest, videoEncoder: audience.ingest === 'whip' ? 'browser-h264' : videoEncoder,
      fullKbps: audience.ingest === 'whip' ? audience.fullKbps ?? 3000 : undefined,
      saveData: audience.saveData, saveDataFps: audience.saveDataFps,
      hlsMode: process.env.KITHMOOT_AUDIENCE_HLS_MODE ?? 'low-latency' } }),
  publicSpry: !!profiles, ...(privateSpry && { localSpry: true }),
  shutdownGraceMs, topology: meshBaseline ? 'mesh' : 'forwarded', groups: [] };
async function confirmRelayPairs(pages) {
  return until(async () => {
    const rows = await Promise.all(pages.map(page => call(page, 'metrics', true)));
    return rows.every(({ candidate }) => candidate.local === 'relay' && candidate.remote === 'relay' &&
      candidate.relayProtocol === 'udp') ? rows : false;
  }, 10000, 'Every selected candidate pair must prove relay/relay over UDP');
}
async function profile(name) {
  if (privateSpry) {
    // One temporary allocation per endpoint. Never substitute the direct
    // test profile or a public service if the local issuer is unavailable.
    const { urls, username, credential } = await issue(randomBytes(12).toString('hex'));
    assert(/^turn:127\.0\.0\.1:[1-9][0-9]{0,4}\?transport=udp$/.test(urls) && username && credential);
    return { iceServers: [{ urls: [urls], username, credential }], iceTransportPolicy: 'relay' };
  }
  if (!profiles) return { iceServers: [], iceTransportPolicy: 'all' };
  const path = join(profiles, name + '.json'), info = await stat(path);
  assert((info.mode & 0o077) === 0 && info.size <= 16384);
  const p = JSON.parse(await readFile(path, 'utf8'));
  const urls = p.urls.filter(url => url.startsWith('turn:') && url.endsWith('?transport=udp'));
  assert.equal(urls.length, 1);
  return { iceServers: [{ urls, username: p.username, credential: p.credential }], iceTransportPolicy: 'relay' };
}
function start(file, args = [], env = {}, useIpc = false) {
  const stdio = useIpc ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'];
  const child = spawn(process.execPath, [file, ...args], { cwd: root, env: { ...process.env, DEBUG: '', NODE_DEBUG: '', ...env }, stdio });
  child.outputCounts = { stdoutBytes: 0, stderrBytes: 0 };
  child.stdout.on('data', data => { child.outputCounts.stdoutBytes += data.length; });
  child.stderr.on('data', data => { child.outputCounts.stderrBytes += data.length; });
  children.add(child); child.once('exit', () => children.delete(child)); return child;
}
async function stop(child) {
  if (!child) return { forced: false, code: 0, signal: null, stdoutBytes: 0, stderrBytes: 0, absent: true };
  if (child.exitCode !== null || child.signalCode) return { forced: false, code: child.exitCode, signal: child.signalCode, ...child.outputCounts };
  let forced = false;
  const began = performance.now();
  await new Promise(resolve => { const timer = setTimeout(() => { forced = true; child.kill('SIGKILL'); }, shutdownGraceMs); child.once('exit', () => { clearTimeout(timer); resolve(); }); child.kill('SIGTERM'); });
  return { forced, code: child.exitCode, signal: child.signalCode, durationMs: performance.now() - began, ...child.outputCounts };
}
async function until(fn, timeout = 45000, message = 'Realtime qualification timed out') {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 150)); }
  throw new Error(message);
}
// After the ordinary media checks impair one non-presenter only. Observe
// the same second camera on a separate link as a control.
async function exerciseGallery(pages, expected, target, windows) {
  const listener = pages[target], sources = expected[target];
  const first = [], hidden = [], screens = [];
  sources.forEach((source, index) => {
    if (source.role === 'screen') screens.push(index);
    else (source.video ? first : hidden).push(index);
  });
  const next = [...hidden, ...first.slice(1)].slice(0, first.length);
  const other = pages.findIndex((_, i) => i !== target && expected[i].some(s => s.video?.id === sources[first[0]].video.id));
  const shared = expected[other].findIndex(s => s.video?.id === sources[first[0]].video.id);
  const read = () => call(listener, 'stageProgress');
  const check = async (step, visible) => {
    const before = await read();
    const witness = (await call(pages[other], 'stageProgress'))[shared];
    const started = performance.now();
    assert(await call(listener, 'selectCameras', visible), 'Operator did not confirm the camera selection');
    const confirmedMs = performance.now() - started;
    const wanted = [...visible, ...screens];
    const ready = await until(async () => {
      const rows = await read();
      return wanted.every(i => rows[i].video >= before[i].video + 2) && rows;
    }, 6000, 'New gallery did not deliver fresh pictures');
    const freshMs = performance.now() - started;
    // Let in-flight packets drain, then count on the wire before the local page filter.
    await new Promise(resolve => setTimeout(resolve, 350));
    const settled = await read();
    await new Promise(resolve => setTimeout(resolve, 1000));
    const end = await read();
    if (windows) windows.push({ step, start: before[0].at, end: end[0].at });
    for (const [i, row] of end.entries()) {
      assert(row.audio > settled[i].audio, 'Audio stopped during a page change');
      if (audioPlayout === 'pcm') {
        const progress = row.rendered - settled[i].rendered;
        const gaps = row.longGaps - before[i].longGaps;
        assert(progress > 0 && gaps === 0, 'Audio gap during a page change ' + JSON.stringify({
          step, source: i + 1, role: sources[i].role, confirmedMs, freshMs, renderedSamplesAfterSettling: progress,
          gapsOver150ms: gaps, late: row.late - before[i].late, refused: row.refused - before[i].refused,
          affectedSources: end.filter((s, j) => s.longGaps > before[j].longGaps || s.rendered <= settled[j].rendered).length,
        }));
      }
      assert.equal(row.decodingVideo, wanted.includes(i), 'Video decoder allocation disagrees with the gallery');
      if (wanted.includes(i)) assert(row.video > settled[i].video && row.video > ready[i].video, 'A selected picture stopped');
      else assert(row.wire === settled[i].wire && row.video === settled[i].video, 'An off-page camera kept streaming');
    }
    const { media, errors, unrequestedDatagrams } = await call(listener, 'metrics');
    assert(!errors.length && !unrequestedDatagrams && screens.length === 2 && screens.every(i =>
      media[i].pixels[0] < 80 && media[i].pixels[5] > 130 && media[i].rms > .003), 'A protected share failed during paging');
    assert((await call(pages[other], 'stageProgress'))[shared].video > witness.video, 'Page selection changed a second listener');
    return { visible: visible.length, offPageCameras: end.length - wanted.length, audioPaths: end.length,
      protectedShares: screens.length, confirmedMs, freshMs };
  };
  return { next: await check('next', next), audioAndShares: await check('audioAndShares', []), restored: await check('restored', first) };
}

async function exerciseAudioPriority(pages, expected, target, playout = false) {
  const inject = playout ? 'refuseStagePcm' : 'delayStageAudio';
  const listener = pages[target], plan = expected[target];
  const cameras = plan.flatMap((s, i) => s.role === 'camera' && s.video ? [i] : []);
  const [first, second] = cameras;
  const other = pages.findIndex((_, i) => i !== target && expected[i].some(s => s.video?.id === plan[second].video.id));
  const common = expected[other].findIndex(s => s.video?.id === plan[second].video.id);
  const read = () => call(listener, 'stageProgress');
  const before = await read();
  await call(listener, inject, true);
  // Observe two consecutive 150 ms intervals without the second camera.
  // Stop injecting before another pair of one-second pressure samples
  // can pause the leading camera and require a second recovery window.
  let previous = before, still = 0;
  const paused = await until(async () => {
    const now = await read(), last = previous;
    previous = now;
    still = now[second].packets === last[second].packets && now[first].packets > last[first].packets ? still + 1 : 0;
    return still >= 2
      && now.some((row, i) => playout ? row.refused > before[i].refused && row.gaps > before[i].gaps : row.late > before[i].late) && now;
  }, 10000, 'Listener did not shed the second camera under ' + inject);
  await call(listener, inject, false);
  const unaffected = (await call(pages[other], 'stageProgress'))[common];
  await new Promise(resolve => setTimeout(resolve, 1250));
  const held = await read();
  assert.equal(held[second].packets, paused[second].packets, 'Paused camera still consuming downlink');
  assert((await call(pages[other], 'stageProgress'))[common].video > unaffected.video, 'Another listener lost the camera');
  for (const [i, source] of plan.entries()) {
    if (source.audio) assert(held[i].audio > paused[i].audio, 'Audio stopped during camera pause');
    if (source.video && i !== second) assert(held[i].video > paused[i].video, 'Leading camera or presentation stopped');
  }
  const recovered = await until(async () => {
    const now = await read();
    return now[second].packets > held[second].packets && now[second].video > held[second].video + 1 && now;
  }, 10000, 'Camera did not resume decoding on the original link');
  return { audioPaths: plan.filter(s => s.audio).length, shares: plan.filter(s => s.role === 'screen').length,
    lateFrames: paused.reduce((n, row, i) => n + row.late - before[i].late, 0),
    refusedBlocks: paused.reduce((n, row, i) => n + row.refused - before[i].refused, 0),
    renderGapSamples: paused.reduce((n, row, i) => n + row.gaps - before[i].gaps, 0),
    pausedPackets: held[second].packets - paused[second].packets, resumedFrames: recovered[second].video - held[second].video };
}
async function operator(secretKey, clients, namespace, relay, name) {
  const config = join(scratch, name + '.json');
  await writeFile(config, JSON.stringify({ secretKey: secretKey.toString('hex'), allowedClients: clients, namespace, relays: [relay],
    maxPeers: Math.max(16, clients.length), ...await profile(name), stageAudioBatchMs: stage?.stageAudioBatchMs }), { mode: 0o600 });
  const child = diagnoseOperator
    ? start(diagnosticOperator, [config, join(root, 'dist/realtime-runtime')], {}, true)
    : start('dist/realtime-forwarder.mjs', [config]);
  // Reserve five-second snapshots for setup and the full playback interval.
  const sampleLimit = stage ? 36 + Math.ceil((audience.sampleSeconds || 0) / 5) : 24;
  child.periodicSamples = [];
  if (diagnoseOperator) child.on('message', message => {
    if (message?.id === undefined && message?.forwarding && child.periodicSamples.length < sampleLimit) child.periodicSamples.push(message);
  });
  let ready = false, failed = false;
  child.stdout.on('data', data => { if (data.toString().includes('Realtime operator ready')) ready = true; });
  child.once('exit', () => { failed = true; });
  await until(() => { if (failed) throw new Error('Independent operator failed to start'); return ready; }, 15000);
  return child;
}
let nextSnapshot = 0;
async function operatorSnapshot(child, trace) {
  const id = ++nextSnapshot;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('Audio operator snapshot timed out')), 6000);
    function finish(error, result) {
      clearTimeout(timer);
      child.off('message', receive);
      if (error) reject(error);
      else resolve(result);
    }
    function receive(message) {
      if (message?.id !== id) return;
      if (trace) return finish(null, message.flight);
      if (!message.forwarding) finish(new Error('Audio operator stopped before taking a snapshot'));
      else finish(null, { timer: message.timer, forwarding: message.forwarding, loop: message.loop, cpu: message.cpu, uptimeSeconds: message.uptimeSeconds });
    }
    child.on('message', receive);
    child.send(trace ? { id, trace } : id, error => { if (error) finish(error); });
  });
}
async function captureOperatorSample(child, samples, phase) {
  try { samples[phase] = await operatorSnapshot(child); }
  catch (error) {
    samples.failures ??= {};
    samples.failures[phase] = error.message === 'Audio operator snapshot timed out' ? 'timeout' : 'unavailable';
  }
}
const call = (page, method, arg) => page.evaluate(({ method, arg }) => window.realtimeFixture[method](arg), { method, arg });
const receivedCount = row => row.adapter?.receivedFrames ?? row.wireAudioFrames?.reduce((sum, frames) => sum + frames, 0) ?? row.transport.received;
const publishedCount = row => row.adapter?.sentFrames ?? row.transport.sent;
const audioCounts = row => row.adapter?.decoders.map(decoder => decoder.audioFrames) ?? [];
const wireCounts = row => row.wireAudioFrames ?? [];
function audioCadence(baseline, samples, durationMs, counts, stalled) {
  const deltas = (rows, previous) => rows.flatMap((row, i) => {
    const before = counts(previous[i]);
    return counts(row).map((value, j) => value - before[j]);
  });
  const frames = deltas(samples.at(-1), baseline);
  return { directions: frames.length, minFramesPerSecond: Math.min(...frames) * 1000 / durationMs,
    stalledDirectionsPerWindow: stalled ?? samples.map((rows, i) =>
      deltas(rows, i === 0 ? baseline : samples[i - 1]).filter(delta => delta === 0).length) };
}
function assertCadence(cadence, directions, stage) {
  assert.equal(cadence.directions, directions, `Check every directed audio path at ${stage}`);
  assert(cadence.stalledDirectionsPerWindow.every(n => n === 0), `Every audio path must advance in every sample window at ${stage}`);
  assert(cadence.minFramesPerSecond >= 40, `Every audio path must deliver at least 40 of 50 expected Opus frames per second at ${stage}`);
}
async function healthy(pages, expected, timeout = 60000) {
  return until(async () => {
    const rows = await Promise.all(pages.map(page => call(page, 'metrics')));
    if (rows.some(row => row.media.some(m => m.audioError !== null || m.videoError !== null))) throw new Error('Realtime playback reported a media element failure');
    if (rows.some(row => row.errors.length || row.adapter?.closed || row.transport?.closed || !row.transport?.ready))
      throw new Error('A realtime endpoint failed closed');
    if (rows.every((row, i) => row.wireAudioFrames
      ? row.wireAudioFrames.length === expected[i].length && row.wireAudioFrames.every(n => n > 2)
      : row.media.length === expected[i].length && row.media.every((v,j) => v.rms > .003 && v.audioTime > .2 && v.audible
        && (!expected[i][j].video || v.width > 0 && v.videoTime > .2))
        && row.adapter?.decoders.every((d,j) => d.audioFrames > 2 && (!expected[i][j].video || d.videoFrames > 2)))) return rows;
    return false;
  }, timeout);
}
async function freshSince(pages, before, expected) {
  await healthy(pages, expected);
  return until(async () => {
    const rows = await Promise.all(pages.map(page => call(page, 'metrics')));
    return rows.every((row,i) => row.adapter.decoders.every((d,j) => d.videoFrames > before[i].adapter.decoders[j].videoFrames + 2
      && d.audioFrames > before[i].adapter.decoders[j].audioFrames + 2)
      && row.media.every((m,j) => m.videoTime > before[i].media[j].videoTime + .2 && m.audioTime > before[i].media[j].audioTime + .2
        && m.rms > .003 && m.audible)) ? rows : false;
  }, 30000, 'Every source must deliver fresh video and audio after recovery');
}
async function addFixtureFrame(host, index) {
  const handle = await host.evaluateHandle(index => {
    const frame = document.createElement('iframe');
    frame.name = `opus-peer-${index}`;
    frame.hidden = true;
    return document.body.appendChild(frame);
  }, index);
  try {
    const frame = await handle.asElement()?.contentFrame();
    if (!frame) throw new Error('Could not create an Opus peer frame');
    return frame;
  } finally {
    await handle.dispose();
  }
}
try {
  await mkdir(output, { recursive: true });
  if (!process.env.REALTIME_PREBUILT) {
    execFileSync(process.execPath, ['scripts/prepare-realtime.mjs'], { cwd: root, stdio: 'pipe' });
    await buildRealtimeOperator();
    await build({ entryPoints: [join(root, 'test/realtime.browser.ts')], bundle: true, platform: 'browser', format: 'esm', outfile: join(output, 'fixture.mjs') });
    await build({ entryPoints: [join(root, 'test/browser-protected-share-fixture.ts')], bundle: true, platform: 'node', format: 'esm', outfile: join(output, 'protected-source.mjs') });
  }
  const manifest = JSON.parse(await readFile(join(root, 'dist/realtime-runtime/manifest.json'), 'utf8'));
  const backend = JSON.parse(await readFile(join(root, 'dist/realtime-runtime/operator-backend.json'), 'utf8'));
  const digest = async path => {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest('hex');
  };
  for (const [name, hash] of Object.entries(manifest.assets)) assert.equal(await digest(join(root, 'dist/realtime-runtime', name)), hash);
  for (const [name, hash] of Object.entries(manifest.nativeAssets ?? {})) assert.equal(await digest(join(root, 'dist/realtime-runtime', name)), hash);
  const operatorSha256 = await digest(join(root, 'dist/realtime-forwarder.mjs'));
  assert.equal(operatorSha256, backend.bundleSha256, 'The operator must match its guarded backend receipt');
  results.artifacts = { sources: manifest.sources, assets: manifest.assets, backend,
    fixtureSha256: await digest(join(prepared, 'fixture.mjs')), operatorSha256 };
  if (signedStage) {
    execFileSync(process.execPath, ['scripts/check-fleetwing.mjs'], { cwd: root, stdio: 'pipe' });
    results.artifacts.fleetwingSha256 = await digest(join(root, 'app/src/vendor/fleetwing/forgesworn_sframe_bg.wasm'));
  }
  if (audience) {
    // This standalone HLS origin is independent of the realtime WASM pin.
    results.artifacts.sapflowOriginSha256 = await digest(process.env.KITHMOOT_SAPFLOW_BIN);
    if (process.env.KITHMOOT_SAPFLOW_SHA256 !== undefined)
      assert.equal(results.artifacts.sapflowOriginSha256, process.env.KITHMOOT_SAPFLOW_SHA256, 'Unexpected Sapflow origin binary');
    const programme = join(output, 'programme.mjs');
    await build({ entryPoints: [join(root, 'test/realtime-programme.browser.ts')], bundle: true, platform: 'browser', format: 'esm',
      define: { 'import.meta.env.BASE_URL': '"/"' }, outfile: programme });
    results.artifacts.programmeSha256 = await digest(programme);
  }
  if (diagnoseOperator) {
    await build({ entryPoints: [join(root, 'test/realtime-audio-operator.ts')], bundle: true, platform: 'node', format: 'esm',
      outfile: diagnosticOperator });
    results.artifacts.audioOperatorSha256 = await digest(diagnosticOperator);
  }
  server = createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url, 'http://localhost').pathname;
      if (pathname === '/') { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><button id="share">Prepare protected share</button><script type="module" src="/fixture.mjs"></script>'); return; }
      const files = { '/fixture.mjs': join(prepared, 'fixture.mjs') };
      if (signedStage) files['/fleetwing.wasm'] = join(root, 'app/src/vendor/fleetwing/forgesworn_sframe_bg.wasm');
      if (audience) {
        files['/programme.mjs'] = join(output, 'programme.mjs');
        files['/voice-worklet.js'] = join(root, 'dist/src/programme-worklet.js');
      }
      for (const name of ['transport.mjs', 'sapflow.mjs', 'sapflow_realtime_bg.wasm']) files['/runtime/' + name] = join(root, 'dist/realtime-runtime', name);
      if (!files[pathname]) { res.writeHead(404); res.end(); return; }
      res.setHeader('content-type', extname(pathname) === '.wasm' ? 'application/wasm' : 'text/javascript'); res.end(await readFile(files[pathname]));
    } catch { res.writeHead(500); res.end(); }
  });
  await new Promise(resolve => server.listen(stage?.port ?? 0, '127.0.0.1', resolve));
  const port = server.address().port, base = `http://127.0.0.1:${port}`;
  const relayPort = Number(process.env.REALTIME_RELAY_PORT ?? 62974);
  if (privateSpry) issue = await rtpLab({ binary: privateSpry, children: closeLab, maxWait: 15000 }).spry();
  const relay = start('test/ws-relay.mjs', [], { RELAY_HOST: '127.0.0.1', RELAY_PORT: String(relayPort) });
  await until(async () => { if (relay.exitCode !== null) throw new Error('Local relay did not start'); try { return (await fetch(`http://127.0.0.1:${relayPort}`)).ok; } catch { return false; } }, 10000);
  browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required', '--disable-audio-output'] });
  if (stage?.second) {
    secondBrowser = await chromium.connect(stage.endpoint, { timeout: 10_000 }).catch(() => {
      throw new Error('Cannot reach the private stage browser');
    });
    const control = await secondBrowser.newBrowserCDPSession();
    let flags;
    try { flags = (await control.send('Browser.getBrowserCommandLine')).arguments; }
    finally { await control.detach(); }
    assert(flags.includes('--disable-audio-output') && flags.some(flag => flag.startsWith('--headless')),
      'The second fixture browser must be headless with hardware playback disabled');
    assert.equal(secondBrowser.version(), browser.version(), 'Match the two Chromium builds');
  }
  results.runtime = { node: process.version, chromium: browser.version(), platform: process.platform, arch: process.arch };
  for (const count of counts) {
    const namespace = randomBytes(16).toString('hex'), key = randomBytes(32).toString('hex'), pages = [], descriptions = [];
    let first, second;
    // Keep paging and deliberate link faults off the producer and both presenters.
    const target = audience || stage?.second >= 2 ? count - 2 : 1;
    const routes = tracePresenters
      ? [0, count - 1].flatMap(from => ['camera', 'screen'].map((role, slot) => ({ from, to: traceGallery ? target : count - 1 - from, role, slot })))
      : traceAudio ? [{ from: 0, to: 1, role: 'camera', slot: 0 }] : [];
    const collectFlight = async windows => {
      const endpoints = [...new Set(routes.flatMap(r => [r.from, r.to]))];
      const [relay, browsers] = await Promise.all([
        operatorSnapshot(first, 'read'),
        Promise.all(endpoints.map(i => call(pages[i], 'flight'))),
      ]);
      const reports = routes.map((route, i) => {
        const { from, to, role, slot } = route;
        const source = browsers[endpoints.indexOf(from)].sent[slot];
        const listener = browsers[endpoints.indexOf(to)].received[traceGallery ? i : slot];
        if (windows) return { from: from + 1, to: to + 1, role, steps: windows.map(({ step, start, end }) =>
          ({ step, trace: galleryContinuity(source, relay[i], listener, start, end) })) };
        if (!tracePresenters) group.audioFlight = flightSummary(source, relay[i], listener);
        return { from: from + 1, to: to + 1, audio: role === 'camera' ? 'microphone' : 'presentation',
          ...continuitySummary(source, relay[i], listener) };
      });
      if (windows) group.galleryContinuity = reports;
      else group.audioContinuity = reports;
    };
    const protectedPopups = [];
    const presenters = stage ? [0, count - 1] : count === 4 && !audioOnly ? [0] : [];
    const shareCount = presenters.length;
    const cameras = stage?.cameras ?? count - 1;
    const producer = audience ? 1 : undefined;
    const secondary = index => index >= count - (stage?.second ?? 0);
    const group = { participants: count, playbackEndpoints: oneListener ? 1 : count,
      ...(stage && { stage: { stageAudioBatchMs: stage.stageAudioBatchMs, camerasPerListener: cameras, presenters: shareCount, secondBrowserDevices: stage.second, remoteProducer: !!audience && secondary(producer),
        ...(audience && { producerCameras: count - 1 }) } }),
      protectedShare: !!shareCount, forwarderReplacement: false };
    try {
      let host;
      if (oneListener) {
        group.lightPeersPerPage = lightPeersPerPage;
        group.audioSubscriptions = audioSubscriptions;
      }
      for (let i = 0; i < count; i++) {
        const shareHost = oneListener && i > 0 && (i - 1) % lightPeersPerPage !== 0;
        if (!shareHost) {
          const context = await (secondary(i) ? secondBrowser : browser).newContext({ ignoreHTTPSErrors: false }); contexts.push(context);
          // Exercise the compatibility path in the same browser and bundle.
          if (videoOutput === 'canvas') await context.addInitScript(() => Reflect.deleteProperty(window, 'MediaStreamTrackGenerator'));
          host = await context.newPage();
          host.on('pageerror', () => { group.browserError = true; });
        }
        const page = shareHost ? await addFixtureFrame(host, i) : host;
        pages.push(page);
        await page.goto(base); await page.waitForFunction(() => !!window.realtimeFixture);
        descriptions.push(await call(page, 'boot', { signed: signedStage, base: base + '/runtime/', relay: `ws://127.0.0.1:${relayPort}`,
          namespace, index: i, audioOnly, audience: !!audience, deferOutbound: diagnoseOperator, lightPeer: oneListener && i > 0, receiveAudioBatches, audioBurstSize,
          audioPlayout, maxSources: count - 1 + shareCount,
          ice: await profile('browser-' + i) }));
      }
      for (const presenter of presenters) {
        const page = pages[presenter];
        const popupEvent = page.waitForEvent('popup'); await page.locator('#share').click(); const popup = await popupEvent; protectedPopups.push(popup);
        // The exact generated input used by the product protected-share gate.
        const { syntheticSource } = await import(pathToFileURL(join(prepared, 'protected-source.mjs')).href);
        await syntheticSource(popup, false, audience ? presenters.indexOf(presenter) : undefined);
        await popup.getByRole('button', { name: 'Choose a window or tab' }).click();
        await popup.getByRole('button', { name: 'Hide a region', exact: true }).click();
        await popup.getByRole('button', { name: 'Resize shared area', exact: true }).press('ArrowLeft');
        await popup.getByRole('button', { name: 'Start protected sharing' }).click();
        await until(async () => (await call(page, 'describe')).length === 2);
        descriptions[presenter] = await call(page, 'describe');
      }
      const clients = descriptions.map(d => d[0].sender), a = randomBytes(32), b = randomBytes(32);
      if (signedStage) {
        const audience = { room: randomBytes(32).toString('hex'), call: randomBytes(16).toString('hex'),
          epoch: 1, generation: randomBytes(16).toString('hex'),
          members: clients.map(device => ({ device, join: randomBytes(16).toString('hex') })) };
        const started = performance.now();
        const listeners = await Promise.all(pages.map(page => call(page, 'listenGrants', { audience, sources: descriptions })));
        assert(listeners.every(Boolean), 'Missing signed stage subscriptions');
        const subscribed = performance.now();
        const sent = await Promise.all(pages.map(page => call(page, 'publishGrants')));
        assert(sent.every(n => n === count - 1), 'Missing grant publications');
        await until(async () => {
          const statuses = await Promise.all(pages.map(page => call(page, 'grantStatus')));
          assert(statuses.every(s => s.rejected === 0), 'Unexpected grant rejection');
          return statuses.every(s => s.accepted === count - 1);
        }, 15000, 'Missing grant delivery');
        group.signedStage = { profile: 'KRF2', envelopes: count * (count - 1),
          subscriptionMs: subscribed - started, exchangeMs: performance.now() - subscribed };
      }
      if (!meshBaseline) first = await operator(a, clients, namespace, `ws://127.0.0.1:${relayPort}`, 'operator-a');
      const publication = ({ from, role }) => descriptions[from].find(s => s.role === role).audio.id;
      if (traceAudio) await operatorSnapshot(first, routes.map(r => ({
        publication: publication(r), publisher: clients[r.from], producer: clients[r.to],
      })));
      const expected = pages.map((_, i) => stage ? stageSources(descriptions, i, cameras, producer)
        : descriptions.filter((_, j) => i !== j && (!listenerSubscriptions || i === 0 || j === 0)).flat());
      const operatorKey = meshBaseline ? {} : { operator: getPublicKey(a) };
      const begin = (page, i) => call(page, 'begin', { roomKey: key, ...operatorKey,
        audience: !!audience, producer: i === producer,
        trace: traceAudio ? {
          send: routes.filter(r => r.from === i).map(publication),
          receive: routes.filter(r => r.to === i).map(publication),
        } : undefined,
        remote: stage ? descriptions.filter((_, j) => i !== j).flat() : expected[i],
        otherClock: stage?.second ? clients.filter((_, j) => secondary(i) !== secondary(j)) : undefined,
        pageable: !!stage && cameras > 1 && cameras < count - 1 && i === target,
        prioritiseAudio: !!stage && cameras === 2 && i === target,
        visibleCameraIds: stage ? expected[i].flatMap(s => s.role === 'camera' && s.video ? [s.video.id] : []) : undefined });
      if (diagnoseOperator) {
        // Keep the single-host burst of browser and ICE initialisation separate
        // from measuring all established links under simultaneous media load.
        for (let i = 0; i < pages.length; i += 4) {
          await Promise.all(pages.slice(i, i + 4).map((page, j) => begin(page, i + j)));
        }
      } else await Promise.all(pages.map(begin));
      if (meshBaseline) await Promise.all(pages.map(page => call(page, 'startMesh')));
      if (diagnoseOperator) {
        group.operatorSamples = { periodic: first.periodicSamples };
        await captureOperatorSample(first, group.operatorSamples, 'connected');
        if (privateSpry) {
          // No publisher starts until every path passes. Check it again
          // after the measurement in case the selected pair changed.
          const rows = await confirmRelayPairs(pages);
          group.confirmedBeforeMedia = rows.map(row => row.candidate);
        }
        await Promise.all(pages.map(page => call(page, 'setOutboundPaused', false)));
      }
      group.initial = await healthy(pages, expected);
      if (videoOutput) {
        for (const [i, sources] of expected.entries()) for (const [j, source] of sources.entries()) {
          if (source.video) assert.equal(group.initial[i].adapter.decoders[j].videoOutput, videoOutput, 'Wrong video output path');
        }
      }
      assert(group.initial.every(row => row.transport.delivery === 'finite-lifetime' && row.transport.maxPacketLifeTimeMs === 250), 'The negotiated finite lifetime must be exactly250ms');
      await new Promise(resolve => setTimeout(resolve, 1500));
      group.continued = await healthy(pages, expected);
      assert(group.continued.every((row, i) => receivedCount(row) > receivedCount(group.initial[i])));
      if (audioDelayMs) {
        const before = group.continued[0].adapter.decoders[0];
        const released = await call(pages[0], 'delayIncomingAudio', audioDelayMs);
        const recovered = await until(async () => {
          const rows = await healthy(pages, expected, 5_000);
          return rows[0].adapter.decoders[0].audioFrames >= before.audioFrames + 10 ? rows[0].adapter.decoders[0] : false;
        }, 5_000, 'Delayed audio did not recover');
        const rejectedLate = (recovered.audioDecodeDrops.late ?? 0) - (before.audioDecodeDrops.late ?? 0);
        group.delayedAudio = { released, rejectedLate, recovered: true };
        assert(released >= 20 && rejectedLate >= 10, 'Recovered playback must discard stale frames from a delayed burst');
      }
      if (group.operatorSamples) await captureOperatorSample(first, group.operatorSamples, 'measurementStart');
      const windows = (stage?.seconds ?? 4) * 2;
      const startedMeasurement = performance.now();
      const baseline = await Promise.all(pages.map(page => call(page, 'metrics'))), samples = [];
      if (audience) assert.equal(baseline[producer].producerCadence?.length, expected[producer].length,
        'Rebuild the stage fixture to measure all producer inputs');
      // Retain stage health checks throughout audience setup, media load,
      // picture changes and withdrawal, even if they exceed the minimum.
      const phases = {};
      const monitor = stage && stageMonitor(expected, clients, secondary, baseline, producer, audioPlayout === 'pcm');
      const side = new Map(clients.map((id, i) => [id, secondary(i)]));
      const latency = [];
      let invalidMarkerSamples = 0, sampleCount = 0;
      const elapsed = () => Math.round(performance.now() - startedMeasurement);
      const mark = phase => { phases[phase] = elapsed(); };
      let complete = !audience, failure;
      const programme = audience && import('./realtime-audience.mjs')
        .then(({ watchStage }) => withViewers(chromium, browser, audience, viewers =>
          watchStage(browser, pages[producer], clients, {
            ...viewers,
            onContinuity: report => { group.audienceContinuity = report; },
            onSceneFailure: failure => { group.audienceSceneFailure = failure; },
          }, mark, secondary(producer) ? ingressPort : 0)))
        .then(result => { group.audience = result; }, error => { failure = error; })
        .finally(() => { complete = true; });
      try {
        do {
          await new Promise(resolve => setTimeout(resolve, 500));
          const rows = await Promise.all(pages.map(page => call(page, 'metrics')));
          sampleCount++;
          if (monitor) {
            monitor.observe(rows, elapsed());
            samples[0] = rows;
          } else samples.push(rows);
          // Compare only visible cameras on the same host clock.
          rows.forEach((row, i) => row.media.forEach((m, j) => {
            if (m.role !== 'camera' || !expected[i][j].video || side.get(expected[i][j].sender) !== secondary(i)) return;
            if (m.markerValid && Number.isFinite(m.latencyMs)) latency.push(m.latencyMs);
            else invalidMarkerSamples++;
          }));
        } while (!complete || (!failure && sampleCount < windows));
      } finally { await programme; }
      const durationMs = performance.now() - startedMeasurement;
      const endSample = group.operatorSamples && captureOperatorSample(first, group.operatorSamples, 'measurementEnd');
      const final = samples.at(-1);
      latency.sort((a,b) => a-b);
      group.measurement = { durationMs, requestedDurationMs: windows * 500,
        uploadBytes: final.map((r,i) => r.transport.sentBytes - baseline[i].transport.sentBytes),
        publishedFrames: final.map((r,i) => publishedCount(r) - publishedCount(baseline[i])),
        receivedFrames: final.map((r,i) => receivedCount(r) - receivedCount(baseline[i])),
        decodedVideoFrames: final.map((r,i) => r.adapter?.decoders.map((d,j) => d.videoFrames - baseline[i].adapter.decoders[j].videoFrames) ?? []),
        decodedAudioFrames: final.map((row, i) => {
          const before = audioCounts(baseline[i]);
          return audioCounts(row).map((n, j) => n - before[j]);
        }),
        connectionCopies: meshBaseline ? count-1 : 1, latencySamples: latency.length, invalidMarkerSamples,
        syntheticFrameAgeMs: { median: latency[Math.floor(latency.length*.5)] ?? null, p95: latency[Math.floor(latency.length*.95)] ?? null },
        sameHostClocks: true, timestampQuantisationMs: 10 };
      const monitored = monitor && monitor.finish(group.measurement.decodedVideoFrames, durationMs);
      if (monitored) {
        if (audioPlayout === 'pcm') group.measurement.render = monitored.render;
        if (!audience && audioPlayout === 'pcm') group.measurement.severeAudio = monitored.severeAudio;
        if (final.every(row => row.pictureRequests)) {
          const count = key => final.reduce((total, row, i) => total + row.pictureRequests[key] - baseline[i].pictureRequests[key], 0);
          group.measurement.pictureRequests = { messages: count('messages'), publications: count('publications') };
        }
        if (audience) group.measurement.audienceTiming = { phases, gapWindows: monitored.gapWindows,
          producerInputs: monitored.producerInputs, producerCadence: monitored.producerCadence, severeAudio: monitored.severeAudio };
        group.measurement.audioPaths = monitored.audioPaths;
        group.measurement.downloadBytes = final.map((r,i) => r.transport.receivedBytes - baseline[i].transport.receivedBytes);
        group.measurement.video = monitored.video;
      }
      if (audioOnly || stage) {
        group.measurement.audio = audioCadence(baseline, samples, durationMs, audioCounts, monitored?.stalledDirectionsPerWindow);
        if (oneListener) group.measurement.wireAudio = audioCadence(baseline, samples, durationMs, wireCounts);
      }
      await endSample;
      if (signedStage) {
        const checks = await Promise.all(pages.map(page => call(page, 'grantStatus')));
        assert(checks.every(s => s.sentMedia > 0 && s.receivedMedia > 0 && !s.invalidMedia && !s.rejected),
          'Missing or mismatched KRF2 media');
        group.signedStage.verifiedEndpoints = checks.length;
      }
      if (traceAudio) {
        await collectFlight();
        if (tracePresenters) assert(group.audioContinuity.every(p => p.complete > 0 && !p.truncated), 'Missing or incomplete audio continuity trace');
        else assert(group.audioFlight.milliseconds && group.audioFlight.complete > 0, 'Missing matched local audio timings');
      }
      if (group.operatorSamples) group.measurement.operatorTimer = operatorTimerSummary(group.operatorSamples);
      if (failure) throw failure;
      if (audience) {
        const screens = final.flatMap(row => row.media.filter(m => m.role === 'screen'));
        assert(screens.length === shareCount * (count - 1) && screens.every(m => m.width === 1280 && m.height === 720),
          'Expected 720p stage shares');
        if (audience.ingest === 'whip') assertShareDetail(group.audience.scenes, audience.total, audience.saveData);
        assert(group.audience.joins.length === audience.total && group.audience.joins.every(p =>
          Number.isFinite(p.firstGalleryMs) && p.firstGalleryMs >= 0 && !p.missingTones && !p.stalls),
          'An early viewer lost picture or sound while others joined');
        assert(group.audience.windows.length && group.audience.windows.every(w => w.advancing === audience.total),
          'A concurrent audience sample lost picture or sound');
        assert(group.audience.playback.length === audience.total && group.audience.playback.every(p =>
          p.frames > 0 && p.windows > 0 && p.stalls === 0 && p.seconds > 0), 'Audience playback stalled');
        assert(group.audience.playback.every(p => p.ticks > 0 && p.missingTones === 0),
          'A microphone tone went missing at the audience');
      }
      assert(group.measurement.receivedFrames.every(n => n > 0));
      assert(group.measurement.decodedAudioFrames.every(row => row.every(n => n > 2))
        && (audioOnly || group.measurement.decodedVideoFrames.every((row,i) => row.every((n,j) => expected[i][j].video ? n > 2 : n === 0))),
      'Every remote source must keep decoding fresh media');
      assert(final.every((row,i) => row.media.every((m,j) => m.audioTime > baseline[i].media[j].audioTime + 1
        && (!expected[i][j].video || m.videoTime > baseline[i].media[j].videoTime + 1))), 'Every remote playback clock must keep advancing');
      if (stage) {
        const v = group.measurement.video;
        assert(monitored.healthy, 'A stage endpoint stopped during measurement');
        assert(final.every(row => row.unrequestedDatagrams === 0), 'Received media outside the selected subscriptions');
        if (audioPlayout === 'pcm') {
          const { microphones, shares } = group.measurement.render;
          assert.equal(microphones.directions, count * (count - 1));
          assert.equal(shares.directions, shareCount * (count - 1));
          assert.equal(microphones.stalledWindows + shares.stalledWindows, 0, 'A stage worklet output stopped');
          assert.equal(microphones.gapsOver150ms + shares.gapsOver150ms, 0, 'Stage audio gap exceeded 150 ms');
        }
        const hidden = (count - (audience ? 1 : 0)) * (count - 1 - cameras);
        assert.equal(v.cameras, count * (count - 1) - hidden);
        assert.equal(v.hidden, hidden);
        assert.equal(v.screens, shareCount * (count - 1));
        assert.equal(v.unexpected + v.redCentre + v.missingEdge + v.frozen, 0, 'Unexpected, uncovered, missing or frozen stage video');
      }
      if (audioOnly || stage) {
        assertCadence(group.measurement.audio, (group.playbackEndpoints + shareCount) * (count - 1), 'browser playback');
        if (oneListener) assertCadence(group.measurement.wireAudio, (count - 1) * (listenerSubscriptions ? 1 : count - 1),
          'data channel delivery');
      }
      group.measurement.freshPlaybackEverySource = true;
      assert(!group.operatorSamples?.failures, 'Audio operator snapshots incomplete');
      if (profiles || privateSpry) group.relayEvidence = await confirmRelayPairs(pages);
      if (stage) {
        // Hide only the first presenter. Every receiver must still see the
        // other share and hear its audio while the first is covered and silent.
        const sharesVisible = hidden => until(async () => {
          const rows = await Promise.all(pages.map(page => call(page, 'metrics')));
          return rows.every((row, i) => row.media.every((m, j) => {
            if (m.role !== 'screen') return true;
            const covered = hidden && expected[i][j].sender === clients[0];
            return m.pixels[0] < 80 && (covered ? m.pixels[5] < 80 && m.rms < .003 : m.pixels[5] > 130 && m.rms > .003);
          }));
        }, 15000, 'Protected shares did not change independently');
        await protectedPopups[0].getByRole('button', { name: 'Hide my share', exact: true }).click();
        await sharesVisible(true);
        await protectedPopups[0].getByRole('button', { name: 'Show my share', exact: true }).click();
        await sharesVisible(false);
        group.independentShareHideResume = true;
        if (cameras > 1 && cameras < count - 1) {
          const windows = traceGallery ? [] : undefined;
          try { group.gallery = await exerciseGallery(pages, expected, target, windows); }
          finally {
            if (windows?.length) await collectFlight(windows).catch(() => { group.galleryContinuity = null; });
          }
          if (windows) assert(group.galleryContinuity?.every(r => r.steps.length === 3 &&
            r.steps.every(s => s.trace?.complete > 0 && !s.trace.truncated)), 'Incomplete audio timing for a page change');
        }
        if (cameras === 2) {
          group.audioPriority = await exerciseAudioPriority(pages, expected, target);
          if (audioPlayout === 'pcm') group.playoutPriority = await exerciseAudioPriority(pages, expected, target, true);
        }
      }
      if (group.protectedShare && !meshBaseline && !stage) {
        const [protectedPopup] = protectedPopups;
        for (const row of group.continued.slice(1)) {
          const screen = row.media.find(m => m.role === 'screen'); assert(screen.pixels[0] < 80 && screen.pixels[5] > 130, 'Protected pixels did not survive forwarding');
        }
        const screenState = async (covered, silent = false) => until(async () => {
          const rows = await Promise.all(pages.slice(1).map(page => call(page, 'metrics')));
          return rows.every(row => { const screen = row.media.find(m => m.role === 'screen');
            return screen && (covered ? screen.pixels[5] < 80 : screen.pixels[5] > 130) && (!silent || screen.rms < .003); });
        }, 15000, 'Protected share state did not reach every receiver');
        await protectedPopup.getByRole('button', { name: 'Hide my share', exact: true }).click(); await screenState(true, true);
        await protectedPopup.getByRole('button', { name: 'Show my share', exact: true }).click(); await screenState(false);
        await protectedPopup.evaluate(() => { window.sourceCanvas.width = 800; });
        await protectedPopup.locator('#status').filter({ hasText: 'source changed' }).waitFor(); await screenState(true);
        await protectedPopup.getByRole('button', { name: 'Show my share', exact: true }).click(); await screenState(true);
        await protectedPopup.getByRole('button', { name: 'Confirm changed source', exact: true }).click(); await screenState(false);
        group.protectedHideResume = true; group.changedSourceCoveredUntilConfirmed = true;
        const beforeLoss = await Promise.all(pages.map(page => call(page, 'metrics')));
        await Promise.all(pages.map(page => call(page, 'setLoss', 37)));
        await new Promise(resolve => setTimeout(resolve, 2500));
        group.withLoss = await freshSince(pages, beforeLoss, expected);
        assert(group.withLoss.every(row => row.injectedDrops > 0));
        await Promise.all(pages.map(page => call(page, 'setLoss', 0)));
        second = await operator(b, clients, namespace, `ws://127.0.0.1:${relayPort}`, 'operator-b');
        const beforeReplacement = await Promise.all(pages.map(page => call(page, 'metrics')));
        group.replacedOperatorShutdown = await stop(first); first = undefined;
        assert(!group.replacedOperatorShutdown.forced && group.replacedOperatorShutdown.code === 0 && group.replacedOperatorShutdown.stderrBytes === 0,
          'The replaced operator must release resources and exit cleanly without a forced kill');
        await Promise.all(pages.map(page => call(page, 'replace', getPublicKey(b))));
        group.afterReplacement = await freshSince(pages, beforeReplacement, expected);
        assert(group.afterReplacement.every((row, i) => row.adapter.receivedFrames > group.continued[i].adapter.receivedFrames));
        group.forwarderReplacement = true;
      }
      group.cleanup = await Promise.all(pages.map(page => call(page, 'shutdown')));
      assert(group.cleanup.every(row => row.callerTracksPreserved));
      if (signedStage) {
        assert(group.cleanup.every(row => row.withdrawn), 'Signed group withdrawal failed to stop media');
        group.signedStage.withdrawnEndpoints = group.cleanup.length;
      }
      group.operatorShutdown = [await stop(first), await stop(second)]; first = second = undefined;
      assert(group.operatorShutdown.every(r => !r.forced && r.code === 0 && r.stderrBytes === 0), 'Operators must shut down cleanly and quietly without a forced kill');
      assert(group.operatorShutdown.every(r => r.absent || r.stdoutBytes === Buffer.byteLength('Realtime operator ready\n')),
        'The operator must emit its readiness line only, without call logs');
      assert(!group.browserError);
      if (audience) assertAudienceTiming(group.audience);
      group.passed = true;
      process.stdout.write(`Realtime ${count}-participant group passed\n`);
    } catch (error) {
      group.passed = false; group.failure = error.message;
      group.final = await Promise.all(pages.map(page => call(page, 'metrics').catch(() => ({ unavailable: true }))));
      if (diagnoseOperator && first?.connected) {
        group.operatorSamples ??= { periodic: first.periodicSamples };
        await Promise.all(pages.map(page => call(page, 'setOutboundPaused', true).catch(() => {})));
        if (traceAudio && !group.audioContinuity) await collectFlight().catch(() => { group.audioContinuity = { unavailable: true }; });
        group.operatorSamples.afterPausingPublishers = await operatorSnapshot(first).catch(() => null);
        group.finalTransports = await Promise.all(pages.map(page => call(page, 'transportStats').catch(() => null)));
      }
      // Only generated-fixture counters and playback states. No keys, peer
      // identities, candidates, SDP, addresses or media enter failure logs.
      process.stderr.write(JSON.stringify({ generatedFixtureFailure: true, participants: count,
        endpoints: group.final.map(row => ({ ready: row.transport?.ready, closed: row.adapter?.closed,
          decoders: row.adapter?.decoders, media: row.media?.map(m => ({ width: m.width, rms: m.rms,
            videoTime: m.videoTime, audioTime: m.audioTime, audible: m.audible,
            audioError: m.audioError, videoError: m.videoError })), errorCount: row.errors?.length })) }) + '\n');
      throw error;
    } finally {
      results.groups.push(group); await writeFile(join(output, 'results.json'), JSON.stringify(results, null, 2) + '\n');
      for (const page of pages) await call(page, 'shutdown').catch(() => {});
      await Promise.all(contexts.splice(0).map(c => c.close())); await stop(first); await stop(second);
    }
  }
} catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
finally {
  await Promise.all(closeLab.map(stop => stop()));
  if (secondBrowser) await secondBrowser.close();
  if (browser) await browser.close();
  await Promise.all([...children].map(stop));
  if (server) await new Promise(resolve => server.close(resolve));
  await rm(scratch, { recursive: true, force: true });
}
