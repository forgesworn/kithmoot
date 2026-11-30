import { expect, it } from 'vitest'
import { ConversationDrafts } from './drafts.js'
import { SavedDrafts, forgetSavedDrafts } from './saved-drafts.js'
import { memoryDeviceStore } from './device-store.js'

it('restores only text and the reply binding for this room, device, account and channel', () => {
  const store = memoryDeviceStore()
  const scope = { roomId: 'a'.repeat(64), account: 'visitor', deviceKey: new Uint8Array(32).fill(23) }
  const open = (selection = scope) => new ConversationDrafts(new SavedDrafts(store, selection))
  const first = open(), draft = first.get('Work')
  draft.text = 'Collect the minutes'
  draft.replyTo = { id: 'reply-target', participant: 'b'.repeat(64), text: 'Original private message' }
  draft.key = 'unshared attachment key'
  first.save(draft)
  expect(first.volatile()).toBe(true)
  const copies = store.keys().map(key => store.get(key)).join('')
  expect(copies).not.toContain('Collect')
  expect(open().get('Work')).toMatchObject({ text: draft.text, key: '', replyTo: { id: 'reply-target' } })
  expect(open().get('Work').replyTo?.text).not.toEqual('Original private message')
  expect(open().get(undefined).text).toBe('')
  expect(open({ ...scope, roomId: 'c'.repeat(64) }).get('Work').text).toBe('')
  expect(open({ ...scope, account: 'a'.repeat(64) }).get('Work').text).toBe('')
  expect(open({ ...scope, deviceKey: new Uint8Array(32).fill(19) }).get('Work').text).toBe('')
  forgetSavedDrafts(store, scope.roomId)
  expect(open().get('Work').text).toBe('')
})

it('preserves a newer edit made in another tab and removes a discarded reply', () => {
  const store = memoryDeviceStore()
  const scope = { roomId: 'room', account: 'account', deviceKey: new Uint8Array(32).fill(11) }
  const open = () => new ConversationDrafts(new SavedDrafts(store, scope))
  const a = open(), b = open(), entry = a.get(undefined), concurrent = b.get(undefined)
  entry.text = 'newer'; a.save(entry)
  concurrent.text = 'other tab'; b.save(concurrent)
  expect(b.volatile()).toBe(true)
  expect(open().get(undefined).text).toBe('newer')
  a.discard(entry); a.save(entry)
  expect(store.keys()).toEqual([])
})
