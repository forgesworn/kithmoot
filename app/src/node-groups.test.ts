import { expect, it } from 'vitest'
import { getPublicKey } from 'nostr-tools/pure'
import { npubEncode } from 'nostr-tools/nip19'
import { memoryDeviceStore } from './device-store.js'
import { loadNodeGroups, removeNodeGroup, resolveNodeGroup, saveNodeGroup, type NodeGroup } from './node-groups.js'

const key = (number: number) => getPublicKey(new Uint8Array(32).fill(number))
const pair = { owner: key(1), serviceKey: key(2) }
const person = key(3), anotherPerson = key(4), bot = key(5)
const group = (id: string, members: string[] = [], groups: string[] = []): NodeGroup => ({ id, name: id, members, groups })

it('combines nested memberships and keeps the sources of overlapping access', () => {
  const store = memoryDeviceStore()
  saveNodeGroup(store, pair, group('bots', [bot]))
  saveNodeGroup(store, pair, group('stage', [person], ['bots']))
  const groups = saveNodeGroup(store, pair, group('crew', [npubEncode(person), anotherPerson], ['stage', 'bots']))
  const crew = resolveNodeGroup(groups, 'crew')
  expect(crew.map(member => member.key)).toEqual([person, anotherPerson, bot].sort())
  expect(crew.find(member => member.key === person)?.via).toEqual(['Direct', 'stage'])
  expect(crew.find(member => member.key === bot)?.via).toEqual(['bots', 'stage'])
  expect(resolveNodeGroup(groups, 'bots')).toEqual([{ key: bot, via: ['Direct'] }])
})

it('refuses changes that would introduce a cycle or refer to an unknown group', () => {
  const store = memoryDeviceStore()
  saveNodeGroup(store, pair, group('sound', [person]))
  const previous = saveNodeGroup(store, pair, group('crew', [], ['sound']))
  expect(() => saveNodeGroup(store, pair, group('sound', [person], ['crew']))).toThrow(/circular/i)
  expect(() => saveNodeGroup(store, pair, group('crew', [], ['missing']))).toThrow(/missing/i)
  expect(loadNodeGroups(store, pair)).toEqual(previous)
})

it('scopes groups to the paired account and node and removes deleted subgroup references', () => {
  const store = memoryDeviceStore()
  saveNodeGroup(store, pair, group('stage', [person]))
  saveNodeGroup(store, pair, group('crew', [anotherPerson], ['stage']))
  expect(loadNodeGroups(store, { ...pair, owner: key(6) })).toEqual([])
  expect(loadNodeGroups(store, { ...pair, serviceKey: key(7) })).toEqual([])
  const remaining = removeNodeGroup(store, pair, 'stage')
  expect(resolveNodeGroup(remaining, 'crew')).toEqual([{ key: anotherPerson, via: ['Direct'] }])
})
