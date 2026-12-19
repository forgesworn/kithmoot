/** Milliseconds since the person last pressed a key, clicked, touched, typed
 *  or scrolled in this page. A page nobody has touched since it opened counts
 *  from when it opened. Reads only the moment, never what was typed. */
export function trackInput(target: Pick<Window, 'addEventListener'> = window, now: () => number = Date.now): { msSinceInput(): number } {
  let last = now()
  const touch = () => { last = now() }
  for (const type of ['keydown', 'pointerdown', 'touchstart', 'input', 'wheel']) target.addEventListener(type, touch, { capture: true, passive: true })
  return { msSinceInput: () => now() - last }
}

/** Whether the focus is somewhere a person types: a text field, a text area,
 *  a selection list, or anything editable. */
export function editableFocused(doc: Document = document): boolean {
  let element: Element | null = doc.activeElement
  // Reach into an open shadow root, where a custom field may keep its input.
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement
  if (!(element instanceof HTMLElement)) return false
  if (element.isContentEditable) return true
  if (element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) return true
  if (element instanceof HTMLInputElement) return !['button', 'checkbox', 'radio', 'submit', 'reset', 'image', 'range', 'color', 'file'].includes(element.type)
  return false
}
