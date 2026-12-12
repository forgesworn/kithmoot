const assert = require('node:assert/strict')
const { writeFileSync, existsSync } = require('node:fs')
const { setTimeout: delay } = require('node:timers/promises')

async function until(action, limit, label) {
  const end = Date.now() + limit
  let detail
  while (Date.now() < end) {
    try { if ((detail = await action())) return detail } catch (error) { detail = error }
    await delay(120)
  }
  throw new Error(label, { cause: detail })
}

async function attach(port) {
  const page = await until(async () => {
    const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    return pages.find(page => page.type === 'page' && page.url.startsWith('https://kithmoot.forgesworn.dev/j/'))
  }, 14000, `App page unavailable at ${port}`)
  const socket = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  const waiting = new Map()
  let serial = 0
  socket.addEventListener('message', event => {
    const reply = JSON.parse(event.data)
    const pending = waiting.get(reply.id)
    if (pending) {
      clearTimeout(pending.timer)
      waiting.delete(reply.id)
      if (reply.error) pending.reject(reply.error)
      else pending.resolve(reply.result)
    }
  })
  const command = (method, params) => new Promise((resolve, reject) => {
    const id = ++serial
    const timer = setTimeout(() => {
      waiting.delete(id)
      reject(new Error('DevTools command ' + method + ' timed out at port ' + port))
    }, 15000)
    waiting.set(id, { resolve, reject, timer })
    socket.send(JSON.stringify({ method, params, id }))
  })
  const evaluate = async (expression, userGesture = false) => {
    const result = await command('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    return result.result.value
  }
  const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`, true)
  const visible = selector => evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)})?.getClientRects().length)`)
  const waitVisible = (selector, time = 18000) => until(() => visible(selector), time, `Not shown: ${selector} at ${port}`)
  const fill = (selector, value) => evaluate(`(() => {
    const field = document.querySelector(${JSON.stringify(selector)});
    field.value = ${JSON.stringify(value)};
    field.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
  return { socket, command, evaluate, click, waitVisible, fill }
}

const instrument = () => {
  window.__pcs = [];
  window.RTCPeerConnection = class extends window.RTCPeerConnection {
    constructor(...args) {
      super(...args);
      window.__pcs.push(this);
    }
  };
  window.__streams = [];
  const native = HTMLCanvasElement.prototype.captureStream;
  HTMLCanvasElement.prototype.captureStream = function (...args) {
    const stream = native.apply(this, args);
    window.__streams.push({canvas: this, stream});
    return stream;
  };
};

const captureDiagnostics = async () => {
  const pcs = await Promise.all((window.__pcs || []).map(async pc => ({
    connection: pc.connectionState,
    ice: pc.iceConnectionState,
    icePolicy: pc.getConfiguration().iceTransportPolicy,
    urls: pc.getConfiguration().iceServers.map(server => server.urls),
    senders: pc.getSenders().map(sender => ({kind: sender.track?.kind, state: sender.track?.readyState})),
    stats: [...(await pc.getStats()).values()].filter(row => [
      'outbound-rtp', 'inbound-rtp', 'candidate-pair', 'local-candidate', 'remote-candidate',
    ].includes(row.type)).map(row => Object.fromEntries([
      'type', 'kind', 'state', 'nominated', 'candidateType', 'transport', 'bytesSent',
      'bytesReceived', 'framesEncoded', 'framesDecoded',
    ].filter(key => key in row).map(key => [key, row[key]]))),
  })));
  const canvases = (window.__streams || []).map(({canvas, stream}) => ({
    width: canvas.width, height: canvas.height, track: stream.getVideoTracks()[0]?.readyState,
    colours: [0.25, 0.75].map(x => {
      const ctx = canvas.getContext('2d');
      return ctx && Array.from(ctx.getImageData(Math.floor(canvas.width * x), Math.floor(canvas.height / 2), 1, 1).data);
    }),
  }));
  const videos = [...document.querySelectorAll('video')].map(video => ({
    classes: video.className,
    width: video.videoWidth, time: video.currentTime, readyState: video.readyState,
    track: video.srcObject?.getVideoTracks()[0]?.readyState,
  }));
  return {pcs, canvases, videos};
};

async function run() {
  const both = await Promise.all([attach(9122), attach(9123)])
  const [host, viewer] = both
  try {
    for (const app of both) {
      await until(() => app.evaluate("document.documentElement?.dataset.ordinaryStartup === 'ready'"), 15000, 'Application did not finish startup')
      await app.waitVisible('#newRoom')
      await app.evaluate(`localStorage.setItem('kithmoot.relays.v1', JSON.stringify({
        default: [{ url: 'wss://localhost:7778', read: true, write: true }]
      }))`)
      const turn = { urls: ['turn:' + process.env.KITHMOOT_MIXED_TURN_IP + ':45624?transport=udp'],
        username: 'desktop-fixture', credential: process.env.KITHMOOT_MIXED_TURN_SECRET };
      await app.evaluate("localStorage.setItem('kithmoot.hide-ip.v1', '1'); " +
        "localStorage.setItem('kithmoot.call.micOnJoin', 'off'); " +
        'localStorage.setItem("kithmoot.call-relay.v1", ' + JSON.stringify(JSON.stringify(turn)) + ')');
      await app.command('Page.addScriptToEvaluateOnNewDocument', { source: '(' + instrument + ')()' });
      await app.command('Page.reload')
      await until(() => app.evaluate("document.documentElement?.dataset.ordinaryStartup === 'ready'"), 15000, 'Application did not finish startup')
      await app.waitVisible('#newRoom')
    }
    if (await host.evaluate("document.querySelector('#newRoom').getClientRects().length > 0")) {
      await host.click('#newRoom')
    } else {
      await host.click('#newMenuButton')
      await host.click('#newMenuRoom')
    }
    await host.waitVisible('#create')
    await host.fill('#roomName', 'Private GNOME window test')
    await host.fill('#newRoomYourName', 'Ada')
    await host.click('#create')
    const link = await until(() => host.evaluate("document.querySelector('#shareUrl')?.value"), 19000, 'Room invitation did not become available')
    await host.waitVisible('#roomArea')
    const invite = new URL(link);
    const viewerUrl = new URL('https://kithmoot.forgesworn.dev/j/');
    viewerUrl.search = invite.search;
    viewerUrl.hash = invite.hash;
    viewerUrl.searchParams.set('kithmoot-lab', 'viewer');
    console.log('ROOM_INVITE_SHAPE', { originalPath: invite.pathname, bytes: invite.hash.length });
    assert.ok(viewerUrl.hash);
    await viewer.command('Page.navigate', { url: viewerUrl.href });
    await until(() => viewer.evaluate("document.documentElement?.dataset.ordinaryStartup === 'ready' && new URL(location.href).searchParams.get('kithmoot-lab') === 'viewer'"), 16000, 'Viewer did not open the invite document');
    console.log('ROOM_VIEWER_LOCATION', await viewer.evaluate("({ path: location.pathname, bytes: location.hash.length })"));
    await viewer.waitVisible('#displayName')
    await viewer.fill('#displayName', 'Rowan')
    await viewer.click('#join')
    await viewer.waitVisible('#roomArea')
    console.log('ROOM_TWO_DEVICES_JOINED')
    console.log('ROOM_STARTING_HOST_CALL')
    await host.click('#callToggle')
    await host.waitVisible('#deviceControls')
    await until(() => viewer.evaluate("document.querySelector('#callToggle')?.textContent.trim() === 'Join call'"), 16000, 'Second device did not see the active call')
    await viewer.click('#callToggle')
    await viewer.waitVisible('#deviceControls')
    console.log('ROOM_TWO_DEVICES_IN_CALL')
    await host.command('Page.bringToFront')
    writeFileSync('/tmp/native-fixture-ready', '')
    await until(() => existsSync('/tmp/input-fixture-ready'), 7000, 'Native picker fixture did not start')

    const more = async name => {
      await host.evaluate(`if (!document.querySelector('#callMoreMenu').matches(':popover-open')) document.querySelector('#callExtras').click()`, true)
      await host.waitVisible('#callMoreMenu')
      const selected = await host.evaluate(`(() => {
        const item = Array.from(document.querySelectorAll('#callMoreMenu [role="menuitem"], #callMoreMenu [role="menuitemcheckbox"]')).find(item => item.textContent.trim() === ${JSON.stringify(name)});
        if (!item) return false;
        item.click();
        return true;
      })()`, true)
      assert.equal(selected, true, name)
    }
    await more('Share windows')
    const expand = `button[aria-label="Expand screen share from Ada"]`
    const openShare = expand + ':enabled';
    await viewer.waitVisible(openShare, 18000)
    await viewer.click(openShare)
    await viewer.waitVisible('.shareStage', 3000);
    const read = () => viewer.evaluate(`(() => {
      const video = document.querySelector('.shareStage > video');
      if (!video?.videoWidth || video.readyState < 2) return null;
      const canvas = document.createElement('canvas');
      canvas.width = 32; canvas.height = 18;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(video, 0, 0, 32, 18);
      const colors = [8, 24].map(x => {
        const [r, g, b] = ctx.getImageData(x, 9, 1, 1).data;
        return g > 170 && b < 100 ? 'green' : b > 170 && g < 100 ? 'blue' :
          r < 60 && g < 60 && b < 60 ? 'covered' : [r,g,b].join(',');
      });
      return { id: video.srcObject.getVideoTracks()[0].id, colors };
    })()`)
    const colours = async (...expected) => {
      let frame;
      try {
        return await until(async () => {
          frame = await read();
          return frame && frame.colors.join() === expected.join() && frame;
        }, 12500, `The remote canvas did not show ${expected.join(', ')}`);
      } catch (error) {
        console.error('LAST_FRAME', frame);
        throw error;
      }
    }
    console.log('ROOM_RECEIVER_SINGLE', await colours('green', 'green'))
    await host.command('Page.bringToFront')
    await more('Share another window')
    const pair = await colours('green', 'blue')
    console.log('ROOM_RECEIVER_PAIR', pair)
    await host.click('#hideShare')
    console.log('ROOM_RECEIVER_HIDDEN', await colours('covered', 'covered'))
    await host.click('#hideShare')
    assert.equal((await colours('green', 'blue')).id, pair.id)
    await more('Manage windows…')
    const stopSecond = '#sharedWindows:popover-open [aria-label="Stop sharing Window 2"]'
    await host.waitVisible(stopSecond)
    await host.click(stopSecond)
    const closeWindows = '#sharedWindows:popover-open [aria-label="Close Shared windows"]'
    await host.waitVisible(closeWindows)
    await host.click(closeWindows)
    assert.equal((await colours('green', 'green')).id, pair.id)
    console.log('ROOM_RECEIVER_AFTER_REMOVAL', await read())
    await more('Share another window')
    await until(() => existsSync('/tmp/third-picker-cancelled'), 16000, 'Third picker did not cancel')
    await until(() => host.evaluate("!document.querySelector('#shareWindows').disabled"), 3000, 'Add is still disabled after cancel')
    assert.equal((await colours('green', 'green')).id, pair.id)
    console.log('ROOM_RECEIVER_AFTER_CANCEL', await read())
    writeFileSync('/tmp/close-green', '')
    await until(async () => !await viewer.evaluate(`Boolean(document.querySelector(${JSON.stringify(expand)})?.getClientRects().length)`), 10000, 'Closing last window did not remove share')
    console.log('ROOM_RECEIVER_SHARE_ENDED')
  } catch (error) {
    for (const app of both) console.error('ROOM_DIAGNOSTICS', await app.evaluate(`({
      roomVisible: Boolean(document.querySelector('#roomArea')?.getClientRects().length),
      status: document.querySelector('#status')?.textContent,
      call: document.querySelector('#callToggle')?.textContent,
      shareError: document.querySelector('#shareError')?.textContent,
      hasBridge: Boolean(window.kithmootDesktop?.waylandWindow),
      title: document.title,
      startup: document.documentElement.dataset.ordinaryStartup, path: location.pathname, query: location.search, roomCodeLength: location.hash.length,
      body: document.body.innerText.slice(0, 1200),
    })`).catch(String))
    for (const app of both) {
      console.error('ROOM_CAPTURE_DIAGNOSTICS', JSON.stringify(await app.evaluate('(' + captureDiagnostics + ')()').catch(String)));
    }
    throw error
  } finally {
    for (const app of both) app.socket.close()
  }
}
run().catch(error => { console.error(error); process.exitCode = 1 })
