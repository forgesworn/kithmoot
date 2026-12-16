import { expect, it } from 'vitest'
import { localWhipAnswer, whipEncoding } from './realtime-whip.browser.js'

it('limits only the optional Save data sender and keeps both bitrate budgets', () => {
  const full = { maxBitrate: 3000000, scaleResolutionDownBy: 1 }
  const low = { maxBitrate: 500000, scaleResolutionDownBy: 2 }
  expect(whipEncoding('full')).toStrictEqual(full)
  expect(whipEncoding('full', 15)).toStrictEqual(full)
  expect(whipEncoding('low')).toStrictEqual(low)
  expect(whipEncoding('low', 15)).toStrictEqual({ ...low, maxFramerate: 15 })
})

const video = 'a=fmtp:107 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f'
const answer = [
  'v=0', 'm=video 9 UDP/TLS/RTP/SAVPF 107 108', 'a=rtpmap:107 H264/90000',
  video, 'a=rtpmap:108 rtx/90000', 'a=fmtp:108 apt=107',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=rtpmap:111 opus/48000/2', 'a=fmtp:111 minptime=10', '',
].join('\r\n')

it.each([500_000, 3_000_000])('hints only the local H.264 encoder at its %i bit/s cap', cap => {
  const hinted = localWhipAnswer(answer, cap)
  expect(hinted).toBe(answer.replace(video, video + ';x-google-start-bitrate=' + cap / 1000))
  expect(localWhipAnswer(hinted, 1_000_000)).toBe(hinted)
})

it('leaves an answer without matching H.264 parameters alone', () => {
  for (const other of [answer.replace('H264', 'VP8'), answer.replace(video, '')]) {
    expect(localWhipAnswer(other, 500_000)).toBe(other)
  }
})
