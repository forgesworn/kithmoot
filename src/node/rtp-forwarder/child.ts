/** One room's forwarder in a process of its own. The node starts it with an
 * empty environment and speaks to it over a private pipe. It is told routing
 * labels, WebRTC descriptions and short relay logins: no room, device, person,
 * key, address of a member or file. Losing the pipe ends it. */
import { RtpForwarder, type AudienceRoute, type RelayLogin } from './forwarder.js'

export type ForwarderCommand =
  | { method: 'start'; route: AudienceRoute; keep: readonly number[] }
  | { method: 'answer'; digest: string; position: number; offer: string; login: RelayLogin }
  | { method: 'select'; digest: string; position: number; sequence: number; ids: readonly string[] }
  | { method: 'renew'; digest: string; expires: number }
  | { method: 'stop'; gone: readonly number[] }
  | { method: 'close' }

function serve(): void {
  const forwarder = new RtpForwarder()
  async function run(command: ForwarderCommand): Promise<unknown> {
    switch (command.method) {
      case 'start': return forwarder.start(command.route, command.keep)
      case 'answer': return forwarder.answer(command.digest, command.position, command.offer, command.login)
      case 'select': return forwarder.select(command.digest, command.position, command.sequence, command.ids)
      case 'renew': return forwarder.renew(command.digest, command.expires)
      case 'stop': return forwarder.stop(command.gone)
      case 'close': return end()
    }
  }
  function end(): void {
    forwarder.close()
    // Let the relay hear that its allocations have ended.
    setTimeout(() => process.exit(0), 250)
  }
  process.on('message', (value: { id: number; command: ForwarderCommand }) => {
    void run(value.command).then(result => ({ id: value.id, result }), () => ({ id: value.id, refused: true }))
      .then(reply => { if (process.connected) process.send!(reply) })
  })
  process.once('disconnect', end)
  process.send!({ ready: true })
}
if (process.send) serve()
else process.exitCode = 1
