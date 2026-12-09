import { expect, it } from 'vitest'
import { getPublicKey } from 'nostr-tools/pure'
import { memoryDeviceStore } from './device-store.js'
import { decryptNodeGroupBackup, encryptNodeGroupBackup } from './node-group-backup.js'
import { loadNodeGroups, prepareNodeGroupRestore, resolveNodeGroup, saveNodeGroup } from './node-groups.js'

const key = (value: number) => getPublicKey(new Uint8Array(32).fill(value))
const pair = { owner: key(1), serviceKey: key(2) }
const anotherNode = { ...pair, serviceKey: key(3) }
const anotherOwner = { ...pair, owner: key(4) }
const passphrase = 'sample river closes at dawn'
const groups = [
  { id: 'bots', name: 'Bots', groups: [], members: [key(5)] },
  { id: 'crew', name: 'Private crew 🛶', groups: ['bots'], members: [key(5), key(6)].sort() },
]

it('encrypts the group graph and restores nested membership on a fresh browser', async () => {
  const backup = await encryptNodeGroupBackup(pair, groups, passphrase)
  expect(backup).not.toContain(groups[1].name)
  for (const value of [pair.owner, pair.serviceKey, ...groups[1].members, passphrase]) expect(backup).not.toContain(value)
  expect(await encryptNodeGroupBackup(pair, groups, passphrase)).not.toEqual(backup)
  const restored = await decryptNodeGroupBackup(pair, backup, passphrase)
  expect(restored).toEqual(groups)

  const store = memoryDeviceStore()
  const preview = prepareNodeGroupRestore(store, pair, restored)
  expect(preview).toMatchObject({ count: 2, replacing: false })
  expect(loadNodeGroups(store, pair)).toEqual([])
  preview.apply()
  expect(resolveNodeGroup(loadNodeGroups(store, pair), 'crew')).toEqual(resolveNodeGroup(groups, 'crew'))
  expect(loadNodeGroups(store, anotherNode)).toEqual([])
})

it('refuses a different account, node, passphrase or changed ciphertext', async () => {
  const backup = await encryptNodeGroupBackup(pair, groups, passphrase)
  for (const scope of [anotherNode, anotherOwner]) {
    await expect(decryptNodeGroupBackup(scope, backup, passphrase)).rejects.toThrow(/could not unlock/i)
  }
  await expect(decryptNodeGroupBackup(pair, backup, 'another long passphrase')).rejects.toThrow(/could not unlock/i)
  const envelope = JSON.parse(backup)
  envelope.ciphertext = (envelope.ciphertext.startsWith('A') ? 'B' : 'A') + envelope.ciphertext.slice(1)
  await expect(decryptNodeGroupBackup(pair, JSON.stringify(envelope), passphrase)).rejects.toThrow(/could not unlock/i)
})

it('validates a restore before writing and preserves edits made after the preview', () => {
  const store = memoryDeviceStore()
  saveNodeGroup(store, pair, groups[0])
  expect(() => prepareNodeGroupRestore(store, pair, [{ ...groups[0], groups: ['bots'] }])).toThrow(/circular/i)
  expect(loadNodeGroups(store, pair)).toEqual([groups[0]])
  const preview = prepareNodeGroupRestore(store, pair, groups)
  expect(preview).toMatchObject({ count: 2, replacing: true })
  saveNodeGroup(store, pair, { ...groups[0], name: 'New name' })
  expect(preview.apply).toThrow(/changed/i)
  expect(loadNodeGroups(store, pair)).toEqual([{ ...groups[0], name: 'New name' }])
  prepareNodeGroupRestore(store, pair, groups).apply()
  expect(loadNodeGroups(store, pair)).toEqual(groups)
})
