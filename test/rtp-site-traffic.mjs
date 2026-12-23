// Closed lab only. Model one additional approved forwarding site. Leave
// every upload and subscription unchanged, including remote publishers.
// Only the primary sends across the site boundary. Count the extra hop
// too. Nothing in this model authorises a recipient or moves a packet.
import { strict as assert } from 'node:assert'

export function siteTraffic(firstRemote, sinks, inputs) {
  const size = sinks[0]?.length
  assert(Number.isSafeInteger(firstRemote) && firstRemote > 0 && firstRemote < size)
  assert.equal(sinks.length, inputs.length)
  let local = 0, remote = 0, shared = 0
  for (const [i, row] of sinks.entries()) {
    assert.equal(row.length, size)
    assert(row.every(flag => typeof flag === 'boolean'))
    const units = inputs[i]
    assert(Number.isSafeInteger(units) && units >= 0)
    const copies = row.slice(firstRemote).filter(Boolean).length
    local += units * row.slice(0, firstRemote).filter(Boolean).length
    remote += units * copies
    if (copies) shared += units
  }
  assert(Number.isSafeInteger(local + remote + shared))
  return { primary: local + remote, remote, shared, primaryWithBranch: local + shared,
    combinedWithBranch: local + shared + remote }
}
