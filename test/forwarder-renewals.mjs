/** Loaded into a disposable forwarder process before anything else. It writes
 * what each connection goes through when its relay login is renewed: when it
 * began, when the member first asked for the new route, how its own question
 * ended, and every second without a route. No address, name or key is
 * written. The file is named in this module's address, since that process has
 * no environment. */
import { appendFile } from 'node:fs/promises'
import { Connection } from 'werift'

const STATES = ['frozen', 'waiting', 'asking', 'ok', 'failed']
const file = new URL(import.meta.url).searchParams.get('file'), seen = new Map(), { restart, checkIncoming, checkComplete } = Connection.prototype
/** Never on the forwarder's own time: a slow disk must not hold its packets up. */
let written = Promise.resolve()
const append = line => { written = written.then(() => appendFile(file, line)).catch(() => {}) }
const known = connection => { if (!seen.has(connection)) seen.set(connection, { n: seen.size, began: performance.now() }); return seen.get(connection) }
const write = (connection, what, more = {}) => {
  const { n, began } = known(connection)
  append(JSON.stringify({ at: new Date().toISOString().slice(11, 23), connection: n, generation: connection.generation, ms: Math.round(performance.now() - began), what, ...more }) + '\n')
}
Connection.prototype.restart = function () {
  const done = restart.call(this)
  known(this).began = performance.now()
  known(this).asked = 0
  write(this, 'begins')
  return done
}
Connection.prototype.checkIncoming = function (message, address, protocol) {
  const at = known(this), before = this.nominated, pair = this.checkList.find(p => p.protocol === protocol && String(p.remoteAddr) === String([...address].slice(0, 2)))
  checkIncoming.call(this, message, address, protocol)
  if (!before && ++at.asked <= 20) write(this, 'asked', { pair: pair ? STATES[pair.state] : 'new', picks: message.attributesKeys.includes('USE-CANDIDATE') })
}
Connection.prototype.checkComplete = function (pair) {
  const before = this.nominated
  checkComplete.call(this, pair)
  write(this, 'answered', { pair: STATES[pair.state], selected: !before && !!this.nominated })
}
setInterval(() => {
  for (const connection of seen.keys()) {
    if (['closed', 'failed'].includes(connection.state)) seen.delete(connection)
    else if (!connection.canSendApplicationData()) write(connection, connection.nominated ? 'no consent' : 'no route', { state: connection.state })
  }
}, 1000).unref()
