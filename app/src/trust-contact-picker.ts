export interface TrustContact { key: string; name: string }

export function bindTrustContactPicker(select: HTMLSelectElement, choose: (key: string) => void, enterKey?: () => void) {
  select.addEventListener('change', () => {
    if (select.value === 'manual') enterKey?.()
    else if (select.value) choose(select.value)
    if (!enterKey) select.value = ''
  })
  return (contacts: readonly TrustContact[]) => {
    select.disabled = contacts.length === 0
    select.closest<HTMLElement>('.trustContactPicker')!.hidden = select.disabled
    select.replaceChildren(new Option('Choose a saved contact', ''), ...contacts.map(contact =>
      new Option(contact.name + ' · ' + contact.key.slice(0, 8), contact.key)))
    if (enterKey) {
      const manual = new Option('Enter a public key', 'manual')
      select.options.add(manual)
      select.required = !select.disabled
    }
  }
}
