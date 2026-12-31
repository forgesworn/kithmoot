import type { Page } from '@playwright/test'

// Restricted network fixtures only. Keep a short timeline per connection.
// Never include SDP, credentials, candidate addresses or participant IDs.
export function observeCallRoutes() {
  const trace: string[][] = []
  const win = window as unknown as { __observePeer?: (pc: RTCPeerConnection) => void; __callRoutes: string[][] }
  win.__callRoutes = trace
  const prior = win.__observePeer
  win.__observePeer = pc => {
    prior?.(pc)
    if (trace.length >= 24) return
    const events: string[] = []
    trace.push(events)
    const record = (what: string) => {
      if (events.length < 36) events.push(Math.round(performance.now()) + ':' + what)
    }
    const routes = () => {
      const servers = pc.getConfiguration().iceServers ?? []
      return servers.flatMap(s => [s.urls].flat()).filter(u => /^turns?:/.test(u))
        .map(u => u.startsWith('turns:') ? u.includes(':443?') ? 'tls443' : 'tls' : u.endsWith('transport=tcp') ? 'tcp' : 'udp').join(',') || 'direct'
    }
    record(routes())
    pc.addEventListener('connectionstatechange', () => record(pc.connectionState))
    pc.addEventListener('icegatheringstatechange', () => {
      if (pc.iceGatheringState === 'gathering') record(routes())
    })
    pc.addEventListener('icecandidateerror', event => record(String(event.errorCode)))
    pc.addEventListener('icecandidate', event => { if (event.candidate?.type === 'relay') record('relay') })
    pc.addEventListener('signalingstatechange', () => record(pc.signalingState))
  }
}

export async function reportCallRoutes(pages: Page[]) {
  const snapshot = await Promise.all(pages.map(page => page.evaluate(
    () => (window as unknown as { __callRoutes?: string[][] }).__callRoutes,
  ).catch(() => undefined)))
  console.log('Call routes (ms since navigation)', JSON.stringify(snapshot))
}
