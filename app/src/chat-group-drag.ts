export type ChatDrop = { type: 'group' | 'chat'; id: string }

type Drag = {
  pointer: number
  source: HTMLElement
  owner: object
  room: string
  label: string
  startX: number
  startY: number
  x: number
  y: number
  ghost?: HTMLElement
  target?: HTMLElement
  drop?: ChatDrop
}

export function chatGroupDrag(list: HTMLElement, owner: () => object | undefined,
  onDrop: (room: string, destination: ChatDrop) => void): void {
  let drag: Drag | undefined
  let frame = 0
  let suppressClick = false
  const grip = '.chatGroupGrip'
  const room = '[data-group-chat]'
  const group = '.chatGroupHeading'

  function finish(): Drag | undefined {
    const done = drag
    drag = undefined
    cancelAnimationFrame(frame)
    frame = 0
    if (!done?.ghost) return
    done.target?.classList.remove('chatDropTarget')
    done.source.classList.remove('chatDragSource')
    list.classList.remove('chatDragging')
    done.ghost.remove()
    if (list.hasPointerCapture(done.pointer)) list.releasePointerCapture(done.pointer)
    return done
  }

  function update(active: Drag): void {
    const { x, y, ghost } = active
    if (!ghost) return
    const under = document.elementFromPoint(x, y)
    const header = under?.closest<HTMLElement>(group)
    const row = under?.closest<HTMLElement>(room)
    const groupId = header?.querySelector<HTMLElement>('[data-group]')?.dataset.group
    const chatId = row?.dataset.room
    const target = groupId ? header : chatId && chatId !== active.room ? row : undefined
    const inList = target && list.contains(target)
    const next = inList ? target : undefined
    if (active.target !== next) {
      active.target?.classList.remove('chatDropTarget')
      next?.classList.add('chatDropTarget')
      active.target = next
      active.drop = inList ? groupId ? { type: 'group', id: groupId } : { type: 'chat', id: chatId! } : undefined
      const label = next?.querySelector(groupId ? '.chatGroupBar span' : '.roomName')?.textContent
      ghost.textContent = label ? groupId ? 'Move to ' + label : 'Create group with ' + label : active.label
    }
    ghost.style.left = Math.max(4, Math.min(x + 12, window.innerWidth - ghost.offsetWidth - 4)) + 'px'
    ghost.style.top = (y + 14 + ghost.offsetHeight > window.innerHeight ? Math.max(0, y - ghost.offsetHeight - 12) : y + 14) + 'px'
  }

  function scroll(): void {
    frame = 0
    const active = drag
    if (!active?.ghost) return
    if (owner() !== active.owner || !active.source.isConnected) { finish(); return }
    const { top, bottom, left, right } = list.getBoundingClientRect()
    const { x, y } = active
    if (x < left || x > right || y < top || y > bottom) return
    const edge = Math.min(52, (bottom - top) / 4)
    const speed = Math.max(0, y - (bottom - edge)) - Math.max(0, top + edge - y)
    if (!speed) return
    const before = list.scrollTop
    list.scrollTop += Math.sign(speed) * Math.max(1, Math.ceil(Math.abs(speed) / 4))
    if (before === list.scrollTop) return
    update(active)
    frame = requestAnimationFrame(scroll)
  }

  window.addEventListener('pointerdown', () => { suppressClick = false }, { capture: true })
  list.addEventListener('pointerdown', event => {
    if (drag || event.button !== 0 || !event.isPrimary) return
    const account = owner()
    const origin = (event.target as Element).closest<HTMLElement>(event.pointerType === 'mouse'
      ? grip + ', .open:not(:disabled)' : grip)
    const source = origin?.closest<HTMLElement>(room), id = source?.dataset.room
    if (!origin || !source || !id || !account) return
    drag = { pointer: event.pointerId, source, owner: account, room: id,
      label: source.querySelector('.roomName')?.textContent ?? '', startX: event.clientX,
      startY: event.clientY, x: event.clientX, y: event.clientY }
  })
  list.addEventListener('dragstart', event => {
    if ((event.target as Element).closest(room)) event.preventDefault()
  })
  window.addEventListener('pointermove', event => {
    const active = drag
    if (!active || event.pointerId !== active.pointer) return
    if (owner() !== active.owner || !active.source.isConnected) { finish(); return }
    active.x = event.clientX
    active.y = event.clientY
    if (!active.ghost) {
      if (Math.hypot(active.x - active.startX, active.y - active.startY) < 7) return
      const ghost = document.createElement('span')
      ghost.className = 'chatDragGhost'
      ghost.setAttribute('aria-hidden', 'true')
      ghost.textContent = active.label
      document.body.append(ghost)
      active.ghost = ghost
      list.classList.add('chatDragging')
      active.source.classList.add('chatDragSource')
      list.setPointerCapture(event.pointerId)
      suppressClick = true
    }
    event.preventDefault()
    update(active)
    if (!frame) frame = requestAnimationFrame(scroll)
  }, { passive: false })
  window.addEventListener('pointerup', event => {
    if (!drag || event.pointerId !== drag.pointer) return
    drag.x = event.clientX
    drag.y = event.clientY
    update(drag)
    const done = finish()
    if (done?.drop && owner() === done.owner) onDrop(done.room, done.drop)
  })
  window.addEventListener('pointercancel', event => { if (drag?.pointer === event.pointerId) finish() })
  list.addEventListener('lostpointercapture', event => { if (event.target === list && drag?.pointer === event.pointerId) finish() })
  window.addEventListener('blur', finish)
  window.addEventListener('pagehide', finish)
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && finish()) event.preventDefault()
  })
  window.addEventListener('click', event => {
    if (!suppressClick || event.detail === 0) return
    suppressClick = false
    event.preventDefault()
    event.stopImmediatePropagation()
  }, { capture: true })
}
