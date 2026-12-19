// Disposable loopback WHIP signalling. Only the controller holds Sapflow's
// publish password and session URLs. Each rendition gets one offer.
export function whipPublisher(port, pass, event, lowEvent) {
  const base = 'http://127.0.0.1:' + port
  const available = new Map([['full', event]])
  if (lowEvent) available.set('low', lowEvent)
  const sessions = []
  let closing
  const headers = { Authorization: 'Bearer producer:' + pass }
  async function open(id, sdp) {
    const response = await fetch(base + '/whip/live/' + id, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/sdp' },
      redirect: 'error', body: sdp, signal: AbortSignal.timeout(5000),
    })
    if (response.status !== 201) {
      await response.body?.cancel()
      throw new Error('Local Sapflow declined the programme (' + response.status + ')')
    }
    const location = response.headers.get('location')
    if (!location?.startsWith(base + '/') || !/^\/whip\/session\/[0-9a-f]{32}$/.test(location.slice(base.length))) {
      await response.body?.cancel()
      throw new Error('Unexpected local programme session')
    }
    sessions.push(location)
    return response.text()
  }
  const pending = new Set()
  return {
    async offer(name, sdp) {
      const id = available.get(name)
      if (!id || closing || typeof sdp !== 'string' || !sdp.length || sdp.length > 65536) {
        throw new Error('Invalid or repeated local programme offer')
      }
      available.delete(name)
      const answer = open(id, sdp)
      pending.add(answer)
      try { return await answer } finally { pending.delete(answer) }
    },
    close() {
      closing ??= (async () => {
        await Promise.allSettled(pending)
        const removed = await Promise.all(sessions.map(async location => {
          const response = await fetch(location, { method: 'DELETE', headers, redirect: 'error', signal: AbortSignal.timeout(3000) })
          await response.body?.cancel()
          return response.status
        }))
        if (removed.some(status => status !== 200)) throw new Error('Sapflow did not confirm programme withdrawal (' + removed.join(',') + ')')
        return removed.length
      })()
      return closing
    },
  }
}
