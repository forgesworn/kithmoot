// Clockwise from twelve o’clock. Keep the gap under the knob out of the sweep.
const START = -142
const END = 142
export const dialAngle = (level: number) => START + (END - START) * (level - 1) / 10

export function dialLevel(x: number, y: number, previous?: number): number {
  const angle = Math.atan2(x, -y) * 180 / Math.PI
  // A drag that goes beyond a stop must not wrap to the other end.
  if (previous !== undefined && Math.abs(angle - dialAngle(previous)) > 180) return previous
  return Math.round(1 + (Math.max(START, Math.min(END, angle)) - START) * 10 / (END - START))
}

/** The native range keeps keyboard and assistive technology support. The
 * face handles circular drags, and a drag from the centre works vertically. */
export function connectDialInput(face: HTMLElement, range: HTMLInputElement, select: (level: number) => void): void {
  let drag: { id: number; startY: number; initial: number; vertical: boolean } | undefined
  const point = (event: PointerEvent) => {
    const box = face.getBoundingClientRect()
    const x = event.clientX - box.left - box.width / 2
    const y = event.clientY - box.top - box.height / 2
    return { x, y, radius: box.width / 2 }
  }
  range.addEventListener('input', () => select(Number(range.value)))
  face.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary || drag) return
    const { x, y, radius } = point(event)
    const mark = (event.target as HTMLElement).closest<HTMLElement>('.privacyDialMark[data-level]')
    if (!mark && Math.hypot(x, y) > radius) return
    event.preventDefault()
    range.focus({ preventScroll: true })
    face.setPointerCapture(event.pointerId)
    face.classList.add('turning')
    drag = { id: event.pointerId, startY: event.clientY, initial: Number(range.value), vertical: Math.hypot(x, y) < radius * .26 }
    if (mark) select(Number(mark.dataset.level))
    else if (!drag.vertical) select(dialLevel(x, y))
  })
  face.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.id) return
    const { x, y, radius } = point(event)
    if (drag.vertical) select(drag.initial + Math.round((drag.startY - event.clientY) / (radius * .14)))
    else if (Math.hypot(x, y) >= radius * .18) select(dialLevel(x, y, Number(range.value)))
  })
  const release = (event: PointerEvent) => {
    if (drag?.id !== event.pointerId) return
    drag = undefined
    face.classList.remove('turning')
  }
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) face.addEventListener(name, release)
}
