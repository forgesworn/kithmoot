import { describe, expect, it } from 'vitest'
import { SendTracer } from './send-trace.js'

describe('send tracer', () => {
  it('measures enqueue, publish, ack and display separately and leaves unobserved stages undefined', () => {
    let now = 1_000
    const tracer = new SendTracer({ now: () => now })
    tracer.enqueue('msg-11111111', 'room-aaaaaaaa', { hasFiles: false })
    const initial = tracer.entry('msg-11111111')
    expect(initial).toMatchObject({ outcome: 'pending', bottleneck: 'still-pending' })
    expect(initial?.enqueueToPublishMs).toBeUndefined()
    expect(initial?.publishToAckMs).toBeUndefined()
    expect(initial?.ackToDisplayMs).toBeUndefined()
    expect(initial?.totalMs).toBeUndefined()

    now = 1_040
    tracer.publishStart('msg-11111111')
    now = 1_240
    tracer.ack('msg-11111111')
    now = 1_310
    tracer.display('msg-11111111')

    expect(tracer.entry('msg-11111111')).toMatchObject({
      idPrefix: 'msg-1111',
      roomPrefix: 'room-aaa',
      outcome: 'displayed',
      attempts: 1,
      enqueueToPublishMs: 40,
      publishToAckMs: 200,
      ackToDisplayMs: 70,
      totalMs: 310,
      bottleneck: 'publish-to-ack',
    })
  })

  it('distinguishes enqueue stalls, relay ack stalls and ack-to-display lag in a 30-second trace', () => {
    let now = 10_000
    const tracer = new SendTracer({ now: () => now })

    // 30 s stall in publish -> ack (slow/silent relay)
    tracer.enqueue('slow-ack-1', 'room-1')
    now += 25
    tracer.publishStart('slow-ack-1')
    now += 30_200
    tracer.ack('slow-ack-1')
    now += 35
    tracer.display('slow-ack-1')

    // 28 s stall in enqueue -> publish (storage upload or signer queue)
    tracer.enqueue('slow-enq-2', 'room-1', { hasFiles: true })
    now += 28_000
    tracer.publishStart('slow-enq-2')
    now += 150
    tracer.ack('slow-enq-2')
    now += 20
    tracer.display('slow-enq-2')

    // 12 s stall in ack -> display (echo/subscription catch-up)
    tracer.enqueue('slow-dsp-3', 'room-1')
    now += 10
    tracer.publishStart('slow-dsp-3')
    now += 90
    tracer.ack('slow-dsp-3')
    now += 12_000
    tracer.display('slow-dsp-3')

    const summary = tracer.summary(now)
    expect(summary.recorded).toBe(3)
    expect(summary.displayed).toBe(3)
    expect(summary.slowOver5s).toBe(3)
    expect(summary.slowOver25s).toBe(2)
    expect(summary.recentSlow.map(item => [item.id, item.bottleneck])).toEqual([
      ['slow-ack', 'publish-to-ack'],
      ['slow-enq', 'enqueue-to-publish'],
      ['slow-dsp', 'ack-to-display'],
    ])
    expect(summary.total?.p50Ms).toBe(28_170)
    expect(summary.total?.p95Ms).toBe(30_260)
  })

  it('bounds memory to its ring limit and clears cleanly on account change', () => {
    let now = 0
    const tracer = new SendTracer({ now: () => ++now, limit: 3 })
    for (let i = 0; i < 5; i++) tracer.enqueue(`m${i}`, 'room')
    expect(tracer.entries().map(e => e.id)).toEqual(['m2', 'm3', 'm4'])
    tracer.clear()
    expect(tracer.entries()).toEqual([])
  })
})
