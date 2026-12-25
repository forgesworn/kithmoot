/** Where KithMoot's own shared storage was until 22 October 2026. Another
 *  ForgeSworn name is somebody's node, which still serves its files. */
const CLOSED_STORAGE = ['kithmoot.forgesworn.dev', 'kithmoot.app']

/** True when a URL is on the shared storage that closed. */
export function isForgeSwornStoredFile(blobUrl: string | undefined): boolean {
  if (!blobUrl) return false
  try { return CLOSED_STORAGE.includes(new URL(blobUrl).hostname.replace(/\.+$/, '')) } catch { return false }
}

/** The note under an attachment that was held on ForgeSworn's shared storage,
 *  which stopped serving files on 22 October 2026; undefined for any other
 *  file. A file on one of the room's own storage nodes is never that.
 *  Same wording as Android 0.6.103. */
export function forgeSwornStorageNotice(blobUrl: string | undefined, onRoomNode = false): string | undefined {
  if (onRoomNode || !isForgeSwornStoredFile(blobUrl)) return undefined
  return `This file is no longer on ${new URL(blobUrl!).host}.`
}
