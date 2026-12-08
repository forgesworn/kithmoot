import { chatGroupName, validChatGroupImage, type ChatGroups, type ChatGroupColours } from './chat-groups.js'
import { confirmAction } from './confirm-action.js'

type Group = ReturnType<ChatGroups['groups']>[number]
const node = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
type ChatPair = { ids: [string, string]; labels: [string, string]; isCurrent: () => boolean }

export function paintChatGroupBar(bar: HTMLElement, group: Pick<Group, 'colours' | 'image'>): void {
  const [background, text] = group.colours ?? [null, null]
  bar.style.setProperty('--group-background', background ?? '')
  bar.style.setProperty('--group-text', text ?? '')
  bar.style.setProperty('--group-image', group.image ? `url("${group.image}")` : '')
  bar.classList.toggle('hasImage', !!group.image)
}

async function headerImage(file: File): Promise<string> {
  if (file.size > 30_000_000) throw new Error('Choose an image smaller than 30 MB.')
  const bitmap = await createImageBitmap(file)
  try {
    const canvas = document.createElement('canvas')
    const scale = Math.min(1, 640 / bitmap.width, 224 / bitmap.height)
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const context = canvas.getContext('2d')!
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    for (const format of ['image/webp', 'image/jpeg']) {
      for (const quality of [.82, .65, .45, .25]) {
        const data = canvas.toDataURL(format, quality)
        const encodedRequestedFormat = data.startsWith('data:' + format + ';')
        if (validChatGroupImage(data)) return data
        if (!encodedRequestedFormat) break
      }
    }
    throw new Error('Choose a smaller header image.')
  } finally { bitmap.close() }
}

export function chatGroupControls(getLayout: () => ChatGroups | undefined) {
  const trigger = node<HTMLButtonElement>('chatGroupsButton')
  const dialog = node<HTMLDialogElement>('chatGroupsDialog')
  const form = node<HTMLFormElement>('chatGroupForm')
  const name = node<HTMLInputElement>('chatGroupName')
  const background = node<HTMLInputElement>('chatGroupBackground')
  const text = node<HTMLInputElement>('chatGroupText')
  const file = node<HTMLInputElement>('chatGroupImage')
  const entries = node<HTMLUListElement>('chatGroupsEntries')
  const error = node('chatGroupError')
  const save = node<HTMLButtonElement>('chatGroupSave')
  let owner: ChatGroups | undefined
  let pair: ChatPair | undefined
  let opener: HTMLElement | null
  let original: Group | undefined
  let selection = 0
  let colours: ChatGroupColours = [null, null]
  let image: string | undefined

  function report(reason: unknown): void {
    error.textContent = reason instanceof Error ? reason.message : 'That change could not be saved.'
    error.hidden = false
  }
  function preview(): void {
    const bar = node('chatGroupPreview')
    bar.textContent = chatGroupName(name.value) || 'Header preview'
    paintChatGroupBar(bar, { colours, image })
    node('chatGroupClearImage').hidden = !image
  }
  function edit(group?: Group): void {
    selection++
    original = group
    name.value = group?.name ?? ''
    colours = group?.colours ? [...group.colours] : [null, null]
    image = group?.image
    background.value = colours[0] ?? '#263247'
    text.value = colours[1] ?? '#ffffff'
    file.value = ''
    node('chatGroupAppearance').hidden = !group
    node('chatGroupCancel').hidden = !group && !pair
    node('chatGroupCancel').textContent = pair ? 'Cancel' : 'Cancel edit'
    node('chatGroupsDone').hidden = !!group || !!pair
    save.disabled = false
    save.textContent = group ? 'Save group' : pair ? 'Create group' : 'Add group'
    error.hidden = true
    preview()
    name.focus()
  }
  function action(label: string, glyph: string, run: () => void): HTMLButtonElement {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'quiet'
    button.textContent = glyph
    button.title = label
    button.setAttribute('aria-label', label)
    button.onclick = run
    return button
  }
  function refresh(): void {
    const layout = getLayout()
    trigger.hidden = !layout
    if (!dialog.open) return
    if (!layout || owner !== layout) { dialog.close(); return }
    if (pair) return
    node('chatGroupsSync').textContent = layout.waiting ? 'Waiting to sync with your account…'
      : layout.syncEnabled ? 'Syncs privately through your Nostr account.' : 'Saved here. Account sync is paused.'
    const focused = document.activeElement as HTMLElement | null
    const key = entries.contains(focused) ? focused?.getAttribute('aria-label') : null
    const groups = layout.groups()
    entries.replaceChildren()
    groups.forEach((group, index) => {
      const row = document.createElement('li')
      const customise = action(`Customise ${group.name}`, group.name, () => edit(group))
      customise.className = 'chatGroupBar'
      paintChatGroupBar(customise, group)
      const move = (at: number) => {
        const ids = groups.map(value => value.id)
        ids.splice(index, 1)
        ids.splice(at, 0, group.id)
        try { layout.change(['order', '', ids]) } catch (reason) { report(reason) }
      }
      const up = action(`Move ${group.name} up`, '↑', () => move(index - 1))
      const down = action(`Move ${group.name} down`, '↓', () => move(index + 1))
      up.disabled = index === 0
      down.disabled = index === groups.length - 1
      const remove = action(`Delete ${group.name}`, '×', async () => {
        if (!await confirmAction({ title: `Delete ${group.name}?`, message: 'Its chats will appear in the main list.',
          confirmLabel: 'Delete group', danger: true, isCurrent: () => getLayout() === layout })) return
        try {
          layout.change(['group', group.id, null])
          if (group.image) layout.change(['image', group.id, null])
          if (original?.id === group.id) edit()
        } catch (reason) { report(reason) }
      })
      row.append(customise, up, down, remove)
      entries.append(row)
    })
    if (key) {
      const replacement = [...entries.querySelectorAll<HTMLButtonElement>('button')].find(button => button.getAttribute('aria-label') === key && !button.disabled)
      ;(replacement ?? name).focus({ preventScroll: true })
    }
  }
  function open(chats?: ChatPair): void {
    if (dialog.open) return
    owner = getLayout()
    if (!owner) return
    pair = chats
    opener = document.activeElement as HTMLElement | null
    node('chatGroupsTitle').textContent = pair ? 'New chat group' : 'Chat groups'
    node('chatGroupsSync').hidden = entries.hidden = !!pair
    node('chatGroupPair').hidden = !pair
    node('chatGroupPair').textContent = pair?.labels.join(' · ') ?? ''
    dialog.showModal()
    edit()
    refresh()
  }
  trigger.onclick = () => open()
  node('chatGroupsDone').onclick = () => dialog.close()
  node('chatGroupCancel').onclick = () => { if (pair) dialog.close(); else edit() }
  node('chatGroupDefault').onclick = () => { colours = [null, null]; preview() }
  node('chatGroupClearImage').onclick = () => { selection++; image = undefined; file.value = ''; save.disabled = false; preview() }
  background.oninput = () => { colours[0] = background.value; preview() }
  text.oninput = () => { colours[1] = text.value; preview() }
  name.oninput = preview
  file.onchange = async () => {
    const picked = file.files?.[0], revision = ++selection
    if (!picked) { save.disabled = false; return }
    save.disabled = true
    try {
      const data = await headerImage(picked)
      if (selection === revision && dialog.open) { image = data; error.hidden = true; preview() }
    } catch (reason) { if (selection === revision && dialog.open) report(reason) }
    finally { if (selection === revision) save.disabled = false }
  }
  dialog.addEventListener('close', () => {
    if (dialog.open) return
    selection++
    pair = undefined
    if (opener?.isConnected && opener !== document.body) opener.focus({ preventScroll: true })
    else if (!trigger.hidden) trigger.focus({ preventScroll: true })
  })
  form.onsubmit = event => {
    event.preventDefault()
    const layout = getLayout(), label = chatGroupName(name.value)
    if (!layout || layout !== owner || !label) { report(new Error('Enter a group name.')); return }
    try {
      if (original) {
        const id = original.id
        if (!layout.groups().some(group => group.id === id)) throw new Error('This group was deleted on another device.')
        if (original.name !== label) layout.change(['group', id, label])
        if (JSON.stringify(original.colours ?? [null, null]) !== JSON.stringify(colours)) layout.change(['colours', id, colours])
        if (original.image !== image) layout.change(['image', id, image ?? null])
      } else {
        if (pair && !pair.isCurrent()) throw new Error('One of these chats is no longer in the list.')
        layout.createGroup(label, pair?.ids)
        if (pair) { dialog.close(); return }
      }
      edit()
    } catch (reason) { report(reason) }
  }
  return { open, refresh }
}
