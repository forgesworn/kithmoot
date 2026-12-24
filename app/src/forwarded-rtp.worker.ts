import { initSync } from './vendor/fleetwing/forgesworn_sframe.js'
import { RtpFrameKeys } from './forwarded-rtp-frames.js'
import type { ToFrameWorker } from './forwarded-rtp-keys.js'
import type { RtpFrameTransformer } from './forwarded-rtp-transforms.js'

const keys = new RtpFrameKeys(message => self.postMessage(message))
self.onmessage = ({ data }: MessageEvent<ToFrameWorker>) => {
  if (data.type !== 'module') return keys.receive(data)
  initSync({ module: data.module })
  setInterval(() => keys.report(), 1000)
  self.postMessage({ type: 'ready' })
}
self.addEventListener('rtctransform', event => {
  void keys.connect((event as Event & { transformer: RtpFrameTransformer }).transformer)
})
