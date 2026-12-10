import { decode } from 'nostr-tools/nip19'
import type { PairedKithmootNode } from '../../src/kithmoot-node.js'
import { sanitiseDisplayName } from '../../src/display-name.js'
import type { DeviceStore } from './device-store.js'

export interface NodeGroup {
  id: string
  name: string
  members: string[]
  groups: string[]
}

export interface NodeGroupMember { key: string; via: string[] }

export type NodeGroupScope = Pick<PairedKithmootNode, 'owner' | 'serviceKey'> & { purpose?: 'sponsorship' }

export const NODE_GROUPS_PREFIX = 'kithmoot.node-groups.v1.'
const KEY = /^[0-9a-f]{64}$/
const ID = /^[a-zA-Z0-9_-]{1,64}$/
const MAX_GROUPS = 256
const MAX_MEMBER_ENTRIES = 4096
const MAX_STORE_LENGTH = 1024 * 1024
const storageKey = (scope: NodeGroupScope): string => NODE_GROUPS_PREFIX + (scope.purpose === 'sponsorship' ? 'sponsors.' : '') + scope.owner + '.' + scope.serviceKey

function memberKey(value: string): string {
  const input = value.trim()
  if (KEY.test(input.toLowerCase())) return input.toLowerCase()
  if (input.startsWith('npub1') && input.length === 63) {
    try {
      const key = decode(input)
      if (key.type === 'npub' && KEY.test(key.data)) return key.data
    } catch { /* Give the same safe error for mistyped and invalid keys. */ }
  }
  throw Error('Enter a public enrolment key as an npub or 64 hex characters.')
}

function groupRecord(value: unknown): NodeGroup {
  if (!value || typeof value !== 'object') throw Error('Invalid group.')
  const group = value as Partial<NodeGroup>
  const name = typeof group.name === 'string' ? sanitiseDisplayName(group.name)?.trim() : undefined
  if (!name || typeof group.id !== 'string' || !ID.test(group.id)) throw Error('Give this group a name.')
  if (!Array.isArray(group.members) || group.members.length > MAX_MEMBER_ENTRIES
    || group.members.some(key => typeof key !== 'string')) throw Error('Invalid public enrolment keys.')
  if (!Array.isArray(group.groups) || group.groups.length > MAX_GROUPS
    || group.groups.some(id => typeof id !== 'string' || !ID.test(id))) throw Error('Invalid included groups.')
  return { id: group.id, name, members: [...new Set(group.members.map(memberKey))].sort(), groups: [...new Set(group.groups)].sort() }
}

function groupIndex(groups: readonly NodeGroup[]): Map<string, NodeGroup> {
  const index = new Map(groups.map(group => [group.id, group]))
  if (index.size !== groups.length) throw Error('Duplicate group IDs.')
  return index
}

function checkedGroups(value: unknown): NodeGroup[] {
  if (!Array.isArray(value) || value.length > MAX_GROUPS) throw Error('Invalid groups on this device.')
  const groups = value.map(groupRecord), index = groupIndex(groups)
  const visiting = new Set<string>(), done = new Set<string>()
  function visit(id: string): void {
    if (visiting.has(id)) throw Error('Circular membership. A group cannot include itself through another group.')
    if (done.has(id)) return
    const group = index.get(id)
    if (!group) throw Error('An included group is missing.')
    visiting.add(id)
    for (const included of group.groups) visit(included)
    visiting.delete(id)
    done.add(id)
  }
  for (const group of groups) visit(group.id)
  return groups
}

export function parseNodeGroups(raw: string): NodeGroup[] {
  if (raw.length > MAX_STORE_LENGTH) throw Error('The saved groups are too large to read.')
  return checkedGroups(JSON.parse(raw))
}

export function loadNodeGroups(store: DeviceStore, scope: NodeGroupScope): NodeGroup[] {
  const raw = store.get(storageKey(scope))
  return raw === null ? [] : parseNodeGroups(raw)
}

function encodeGroups(value: unknown): { groups: NodeGroup[]; json: string } {
  const groups = checkedGroups(value), json = JSON.stringify(groups)
  if (json.length > MAX_STORE_LENGTH) throw Error('The groups are too large to save.')
  return { groups, json }
}

export function serialiseNodeGroups(groups: readonly NodeGroup[]): string {
  return encodeGroups(groups).json
}

function storeGroups(store: DeviceStore, scope: NodeGroupScope, input: readonly NodeGroup[]): NodeGroup[] {
  const { groups, json } = encodeGroups(input)
  store.set(storageKey(scope), json)
  return groups
}

export function saveNodeGroup(store: DeviceStore, scope: NodeGroupScope, group: NodeGroup): NodeGroup[] {
  const groups = loadNodeGroups(store, scope)
  const next = groups.filter(previous => previous.id !== group.id)
  return storeGroups(store, scope, [...next, group])
}

export function removeNodeGroup(store: DeviceStore, scope: NodeGroupScope, id: string): NodeGroup[] {
  return storeGroups(store, scope, loadNodeGroups(store, scope).filter(group => group.id !== id)
    .map(group => ({ ...group, groups: group.groups.filter(included => included !== id) })))
}

export function prepareNodeGroupRestore(store: DeviceStore, scope: NodeGroupScope, input: readonly NodeGroup[]) {
  const { groups, json } = encodeGroups(input)
  const key = storageKey(scope), previous = store.get(key)
  return {
    count: groups.length,
    replacing: previous !== null && previous !== '[]',
    apply() {
      if (store.get(key) !== previous) throw Error('The saved groups changed. Open the backup again to continue.')
      store.set(key, json)
    },
  }
}

export function resolveNodeGroup(input: readonly NodeGroup[], id: string): NodeGroupMember[] {
  const index = groupIndex(checkedGroups(input)), root = index.get(id)
  if (!root) throw Error('This group is missing.')
  const expanded = new Map<string, Set<string>>()
  function expand(group: NodeGroup): Set<string> {
    const cached = expanded.get(group.id)
    if (cached) return cached
    const keys = new Set(group.members)
    for (const nested of group.groups) for (const key of expand(index.get(nested)!)) keys.add(key)
    expanded.set(group.id, keys)
    return keys
  }
  const members = new Map<string, string[]>()
  function include(keys: Iterable<string>, source: string): void {
    for (const key of keys) {
      const via = members.get(key)
      if (via) via.push(source)
      else members.set(key, [source])
    }
  }
  include(root.members, 'Direct')
  for (const id of root.groups) {
    const group = index.get(id)!
    include(expand(group), group.name)
  }
  return [...members.keys()].sort().map(key => ({ key, via: members.get(key)! }))
}
