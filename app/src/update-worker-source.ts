/** What a release's worker carries about applying itself. It comes from the
 *  build, which is the web's kill switch: with `applyWhenIdle` false the
 *  release only ever shows the notice. */
export interface WorkerPolicyInput { applyWhenIdle: boolean }

/** The worker script every release imports. It answers the page about the
 *  release's notes and policy, and activates the release only when every
 *  window of the origin says it is idle and not snoozed. */
export function releaseWorkerSource(notes: unknown, input: WorkerPolicyInput): string {
  const policy = { applyWhenIdle: input.applyWhenIdle === true }
  // The notes reply stays first and on one line: the acceptance test swaps
  // the first postMessage( in this script for the notes it wants offered.
  return `self.addEventListener('message', event => {
  if (event.data && event.data.type === 'KITHMOOT_RELEASE_NOTES') event.ports[0] && event.ports[0].postMessage(${JSON.stringify(notes)})
})
const POLICY = ${JSON.stringify(policy)}
const PROBE = 'KITHMOOT_UPDATE_IDLE_PROBE'
const probe = client => new Promise(resolve => {
  const channel = new MessageChannel()
  let done = false
  const finish = answer => { if (done) return; done = true; clearTimeout(timer); channel.port1.close(); resolve(answer) }
  const timer = setTimeout(() => finish(undefined), 3000)
  channel.port1.onmessage = event => finish(event.data)
  channel.port1.onmessageerror = () => finish(undefined)
  try { client.postMessage({ type: PROBE }, [channel.port2]) } catch { finish(undefined) }
})
const windows = async () => {
  const scope = new URL(self.registration.scope)
  // Tabs only: a frame inside a tab is answered for by its tab.
  return (await self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
    .filter(client => client.frameType !== 'nested' && new URL(client.url).origin === scope.origin)
}
const ids = clients => clients.map(client => client.id).sort().join('\\n')
async function activateIfAllIdle() {
  // The kill switch is enforced here as well as in the page.
  if (!POLICY.applyWhenIdle) return false
  const before = await windows()
  if (!before.length || before.length > 64) return false
  const answers = await Promise.all(before.map(probe))
  // A window that appeared while asking has not been asked.
  if (ids(before) !== ids(await windows())) return false
  if (!answers.every(answer => answer && answer.idle === true && answer.snoozed === false)) return false
  await self.skipWaiting()
  return true
}
self.addEventListener('message', event => {
  const type = event.data && event.data.type
  const port = event.ports && event.ports[0]
  if (type === 'KITHMOOT_UPDATE_POLICY') port && port.postMessage(POLICY)
  else if (type === 'KITHMOOT_ACTIVATE_IF_ALL_IDLE' && port) {
    event.waitUntil(activateIfAllIdle().catch(() => false).then(activated => { port.postMessage({ activated }); port.close() }))
  }
})`
}
