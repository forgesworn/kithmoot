export interface TrustContact { key: string; name: string }

export function bindTrustContactPicker(select: HTMLSelectElement, choose: (key: string) => void) {
  select.addEventListener('change', () => {
    if (select.value) choose(select.value)
    select.value = ''
  })
  return (contacts: readonly TrustContact[]) => {
    select.disabled = contacts.length === 0
    select.closest<HTMLElement>('.trustContactPicker')!.hidden = select.disabled
    select.replaceChildren(new Option('Choose a saved contact', ''), ...contacts.map(contact =>
      new Option(contact.name + ' · ' + contact.key.slice(0, 8), contact.key)))
  }
}
