import { isForgeSwornHost } from '../../src/forgesworn-hosts.js'

/** True when a blob URL points at one of ForgeSworn's own hosts. Display only. */
export function isForgeSwornStoredFile(blobUrl: string | undefined): boolean {
  if (!blobUrl) return false
  try { return isForgeSwornHost(new URL(blobUrl).origin) } catch { return false }
}

/** The note under an attachment that was held on ForgeSworn's server, which
 *  stopped serving files on 22 October 2026; undefined for any other file.
 *  A file on one of the room's own storage nodes is never that, whatever the
 *  node is called: a group may run its node under a ForgeSworn name.
 *  Same wording as Android 0.6.103. */
export function forgeSwornStorageNotice(blobUrl: string | undefined, onRoomNode = false): string | undefined {
  if (onRoomNode || !isForgeSwornStoredFile(blobUrl)) return undefined
  return `This file is no longer on ${new URL(blobUrl!).host}.`
}
