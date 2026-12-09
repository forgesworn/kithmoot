import type { DeviceStore } from './device-store.js'
import { decryptNodeGroupBackup, encryptNodeGroupBackup, MAX_NODE_GROUP_BACKUP_BYTES } from './node-group-backup.js'
import { loadNodeGroups, prepareNodeGroupRestore, type NodeGroupScope } from './node-groups.js'

const element = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T

function downloadBackup(text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = url
  link.download = 'kithmoot-room-groups.json'
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function openNodeGroupBackup(mode: 'backup' | 'restore', store: DeviceStore, scope: NodeGroupScope,
  isCurrent: () => boolean, complete: (message: string) => void): void {
  const dialog = element<HTMLDialogElement>('nodeGroupBackupDialog')
  if (dialog.open) return
  const form = element<HTMLFormElement>('nodeGroupBackupForm'), fields = element<HTMLFieldSetElement>('nodeGroupBackupFields')
  const file = element<HTMLInputElement>('nodeGroupBackupFile'), passphrase = element<HTMLInputElement>('nodeGroupBackupPassword')
  const confirm = element<HTMLInputElement>('nodeGroupBackupConfirm'), submit = element<HTMLButtonElement>('nodeGroupBackupSubmit')
  const cancel = element<HTMLButtonElement>('nodeGroupBackupCancel'), status = element('nodeGroupBackupStatus')
  const restoring = mode === 'restore', controller = new AbortController(), { signal } = controller
  const allowed = () => dialog.open && !signal.aborted && isCurrent()
  const label = restoring ? 'Unlock backup' : 'Download encrypted backup'
  let preview: ReturnType<typeof prepareNodeGroupRestore> | undefined
  form.reset()
  fields.disabled = fields.hidden = false
  element('nodeGroupBackupTitle').textContent = restoring ? 'Restore room groups' : 'Back up room groups'
  element('nodeGroupBackupNote').textContent = restoring
    ? 'Use a backup from this account and paired node.'
    : 'Save the file and passphrase separately. Keep your private enrolment key files with your other keys.'
  element('nodeGroupBackupFileRow').hidden = file.disabled = !restoring
  element('nodeGroupBackupConfirmRow').hidden = confirm.disabled = restoring
  passphrase.autocomplete = restoring ? 'current-password' : 'new-password'
  submit.textContent = label
  submit.disabled = false
  status.textContent = ''
  cancel.addEventListener('click', () => dialog.close(), { signal })
  window.addEventListener('pagehide', () => dialog.close(), { once: true, signal })
  dialog.addEventListener('close', () => {
    controller.abort()
    preview = undefined
    form.reset()
    status.textContent = ''
  }, { once: true, signal })
  form.addEventListener('submit', async event => {
    event.preventDefault()
    if (!allowed() || submit.disabled) return
    submit.disabled = fields.disabled = true
    try {
      if (preview) {
        preview.apply()
        const message = `${preview.count} ${preview.count === 1 ? 'group' : 'groups'} restored on this device.`
        dialog.close()
        complete(message)
        return
      }
      if (restoring) {
        const selected = file.files?.[0]
        if (!selected || selected.size > MAX_NODE_GROUP_BACKUP_BYTES) throw Error('Choose a group backup file that fits.')
        status.textContent = 'Unlocking backup…'
        const groups = await decryptNodeGroupBackup(scope, await selected.text(), passphrase.value)
        if (!allowed()) return
        preview = prepareNodeGroupRestore(store, scope, groups)
        form.reset()
        fields.hidden = true
        status.textContent = `${preview.count} ${preview.count === 1 ? 'group' : 'groups'} ready. ${preview.replacing
          ? 'Restoring replaces the saved groups on this device. Review their membership before opening future rooms or polls.'
          : 'Restore them on this device for future rooms and polls.'}`
        submit.textContent = preview.replacing ? 'Replace saved groups' : 'Restore groups'
        cancel.focus()
      } else {
        if (passphrase.value !== confirm.value) throw Error('The passphrases do not match.')
        status.textContent = 'Encrypting backup…'
        const backup = await encryptNodeGroupBackup(scope, loadNodeGroups(store, scope), passphrase.value)
        if (!allowed()) return
        downloadBackup(backup)
        dialog.close()
        complete('Encrypted backup download started.')
      }
    } catch (error) {
      if (!allowed()) return
      if (preview) {
        preview = undefined
        fields.hidden = false
        submit.textContent = label
      }
      status.textContent = error instanceof DOMException ? 'KithMoot could not save the groups on this device.'
        : error instanceof Error ? error.message : 'KithMoot could not open the group backup.'
    } finally {
      if (allowed()) {
        fields.disabled = !!preview
        submit.disabled = false
      }
    }
  }, { signal })
  dialog.showModal()
  ;(restoring ? file : passphrase).focus()
}
