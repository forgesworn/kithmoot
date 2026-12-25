import { normaliseBlossomServer } from '../../src/attachment.js'
import { isForgeSwornHost } from '../../src/forgesworn-hosts.js'
import { isForgeSwornStoredFile } from './forgesworn-stored-file.js'
import { PUBLIC_FILE_SERVERS, RETIRED_PUBLIC_FILE_SERVERS, type PublicFileServer } from './public-file-servers.js'

export { isForgeSwornHost, PUBLIC_FILE_SERVERS, type PublicFileServer }

export const FILE_STORAGE_KEY = 'kithmoot.file-storage.v1'
export const LEGACY_FILE_STORAGE_KEY = 'kithmoot.blossom-server'
export const FILE_STORAGE_REQUIRED = 'File uploads are off on this device. Turn them on in Settings › Privacy › Where files go.'
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

/** The version new consents are written with. Version 1 was written while the
 * app pre-filled its own host, so a version 1 consent to a ForgeSworn host
 * may never have been a choice. Versions 2 and 3 are always something a
 * person did. Version 3 also records how the server was chosen (`via`). */
const CONSENT_VERSION = 3

/** How a server came to be chosen. `default` is honoured only while it is
 * still the default; `typed` is an address a person gave; `wildbloom` is a
 * server the person let this device into, where the device's file key signs
 * (`own-file-server.ts`). */
export type FileServerVia = 'default' | 'typed' | 'wildbloom'

function consentEntry(store: Store): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(store.getItem(FILE_STORAGE_KEY) ?? 'null')
    return value && typeof value === 'object' ? value as Record<string, unknown> : undefined
  } catch { return undefined }
}

export interface StoredFileServer { readonly origin: string; readonly via: FileServerVia }

/** The server a stored, valid shared consent names, and how it was chosen.
 * A URL is not proof of private storage. Only the explicit shared-storage
 * consent is read here; a Bothy adapter must authenticate reads too. Never
 * promote an old URL preference into consent or fall back to a host. */
export function storedFileServer(store: Store): StoredFileServer | undefined {
  try {
    const entry = consentEntry(store)
    if (!entry || entry.mode !== 'shared' || typeof entry.origin !== 'string') return undefined
    if (entry.disclosure !== 1 && entry.disclosure !== 2 && entry.disclosure !== CONSENT_VERSION) return undefined
    const origin = normaliseBlossomServer(entry.origin)
    if (origin !== entry.origin) return undefined
    const via = entry.disclosure === CONSENT_VERSION ? entry.via : 'typed'
    if (via !== 'default' && via !== 'typed' && via !== 'wildbloom') return undefined
    // A choice naming a server that takes no more of KithMoot's files is
    // never a destination, however it was made.
    return closedFileServerReason(origin, via) ? undefined : { origin, via }
  } catch { return undefined }
}

/** True once a person has chosen "Nowhere" on this device. */
export function fileUploadsChosenOff(store: Store): boolean {
  const entry = consentEntry(store)
  return entry?.mode === 'off'
}

/** Where files go from the stored choice alone, whatever the default is now. */
export function sharedFileServer(store: Store): string {
  return storedFileServer(store)?.origin ?? ''
}

export function usableFileServer(value: string | null | undefined): string {
  if (!value) return ''
  try {
    const origin = normaliseBlossomServer(value)
    return isForgeSwornHost(origin) || isRetiredFileServer(origin) ? '' : origin
  } catch { return '' }
}

/** A server this list once offered that now refuses KithMoot's files. */
function isRetiredFileServer(origin: string): boolean {
  return RETIRED_PUBLIC_FILE_SERVERS.includes(origin)
}

/** The public server entry for an origin, if it is on the list. */
export function publicFileServer(origin: string): PublicFileServer | undefined {
  return PUBLIC_FILE_SERVERS.find(server => server.origin === origin)
}

/** Which server a build offers by default: what whoever built this copy of the
 * app chose (`VITE_KITHMOOT_FILE_SERVER`) if it is usable, else the first
 * vetted public server. Never a ForgeSworn host. */
export function defaultFileServer(deployerDefault?: string, servers: readonly PublicFileServer[] = PUBLIC_FILE_SERVERS): { origin: string; maxBytes?: number } | undefined {
  const deployer = usableFileServer(deployerDefault)
  if (deployer) {
    const known = servers.find(server => server.origin === deployer)
    return known ? { origin: deployer, maxBytes: known.maxBytes } : { origin: deployer }
  }
  const first = servers[0]
  return first ? { origin: first.origin, maxBytes: first.maxBytes } : undefined
}

export interface PublicFileChoice { readonly origin: string; readonly title: string; readonly detail: string }

/** The public servers Settings offers, the build's default first. A default
 * that whoever built this copy chose, and that is not on the vetted list, is
 * offered as theirs: nobody has checked who runs it. */
export function publicFileChoices(deployerDefault?: string, servers: readonly PublicFileServer[] = PUBLIC_FILE_SERVERS): PublicFileChoice[] {
  const first = defaultFileServer(deployerDefault, servers)?.origin
  const listed = servers.map(server => ({
    origin: server.origin,
    title: server.origin === first ? `${server.name} (default)` : server.name,
    detail: `A public server at ${new URL(server.origin).host}, run by ${server.operator}. Files up to ${formatLimit(server.maxBytes)}.`,
  }))
  const own = listed.filter(choice => choice.origin === first)
  if (first && !own.length) {
    own.push({ origin: first, title: `${new URL(first).host} (default)`, detail: 'The server chosen by whoever runs this copy of KithMoot.' })
  }
  return [...own, ...listed.filter(choice => choice.origin !== first)]
}

export type FileDestination =
  | { kind: 'group'; nodes: readonly string[] }       // the room lists its own storage nodes
  | { kind: 'withdrawn' }                              // the room lists none: its keeper withdrew them
  | { kind: 'bothy' }
  | { kind: 'server'; origin: string; via: FileServerVia }
  | { kind: 'default'; origin: string; maxBytes?: number }  // consent not yet given: show the notice
  | { kind: 'off'; reason: 'chosen' | 'no-default' }

export interface FileDestinationInput {
  store: Store
  roomUsesBothy: boolean
  deployerDefault?: string
  /** The vetted list; only tests pass anything but the real one. */
  publicServers?: readonly PublicFileServer[]
  /** The room's storage record. `nodes` empty means withdrawn. */
  roomStorage?: { nodes: readonly string[] }
}

/**
 * The one place that decides where a file goes. First match wins:
 *
 * 1. a room storage record with nodes: `group`
 * 2. a room storage record with none: `withdrawn`
 * 3. a Bothy room: `bothy`
 * 4. the person chose Nowhere: `off`
 * 5. a stored, valid shared consent: `server`; a `default` consent that names a
 *    server which is no longer the default falls through, so uploads never
 *    move to a different third party without telling the person
 * 6. a default exists: `default` (the one-time notice)
 * 7. otherwise `off` (`no-default`)
 *
 * Pure and synchronous: the upload's `fetch` wrapper calls it again just
 * before the request leaves, so a changed choice stops the next upload.
 */
export function resolveFileDestination(input: FileDestinationInput): FileDestination {
  // The room's own storage list comes first, above Bothy and the device.
  if (input.roomStorage) {
    return input.roomStorage.nodes.length
      ? { kind: 'group', nodes: input.roomStorage.nodes }
      : { kind: 'withdrawn' }
  }
  if (input.roomUsesBothy) return { kind: 'bothy' }
  if (fileUploadsChosenOff(input.store)) return { kind: 'off', reason: 'chosen' }
  const fallback = defaultFileServer(input.deployerDefault, input.publicServers)
  const stored = storedFileServer(input.store)
  if (stored && (stored.via !== 'default' || stored.origin === fallback?.origin)) {
    return { kind: 'server', origin: stored.origin, via: stored.via }
  }
  if (fallback) return { kind: 'default', origin: fallback.origin, ...(fallback.maxBytes !== undefined ? { maxBytes: fallback.maxBytes } : {}) }
  return { kind: 'off', reason: 'no-default' }
}

/** The origin a destination uploads to, or '' when it uploads nowhere yet. */
export function destinationOrigin(destination: FileDestination): string {
  return destination.kind === 'server' ? destination.origin : ''
}

/** A deliberately chosen non-public destination where received files can be
 * copied. A room's own routing decision does not change this device choice. */
export function ownFileServer(destination: FileDestination): string {
  return destination.kind === 'server' && destination.via !== 'default' && !publicFileServer(destination.origin) ? destination.origin : ''
}

/** Size limit to check before uploading, when the destination's is known. */
export function destinationLimit(destination: FileDestination): number | undefined {
  if (destination.kind === 'default') return destination.maxBytes
  if (destination.kind === 'server') return publicFileServer(destination.origin)?.maxBytes
  return undefined
}

/** "200 MB", for a server's limit. */
export function formatLimit(bytes: number): string {
  const mb = bytes / (1024 * 1024)
  return `${Number(mb.toFixed(1))} MB`
}

/** Press Send with the notice showing: the person acted, so this device now
 * uses the default. Written as `via: 'default'` and honoured only while that
 * server is still the default. */
export function acceptDefaultFileServer(store: Store, origin: string): string {
  const server = normaliseBlossomServer(origin)
  store.setItem(FILE_STORAGE_KEY, JSON.stringify({ mode: 'shared', disclosure: CONSENT_VERSION, origin: server, via: 'default' }))
  return server
}

/** A typed address as an origin files may go to. Throws for anything else.
 * `via` is how it would be chosen. To ask a server whether it lets this device
 * in, read its address as `wildbloom`: only its answer says if it may be used. */
export function readFileServerAddress(value: string, via: FileServerVia = 'typed'): string {
  const origin = normaliseBlossomServer(value)
  const closed = closedFileServerReason(origin, via)
  if (closed) throw new ClosedFileServerError(closed)
  return origin
}

/** Choosing a server in Settings. `via` says whether it is the public default
 * or an address the person typed. */
export function chooseFileServer(store: Store, value: string, via: FileServerVia = 'typed'): string {
  const origin = readFileServerAddress(value, via)
  store.setItem(FILE_STORAGE_KEY, JSON.stringify({ mode: 'shared', disclosure: CONSENT_VERSION, origin, via }))
  return origin
}

/** Nowhere. Removing the key now means "never chosen", which is the default,
 * so turning uploads off writes the choice down. */
export function stopFileUploads(store: Store): void {
  store.setItem(FILE_STORAGE_KEY, JSON.stringify({ mode: 'off', disclosure: CONSENT_VERSION }))
}

/** Said once, in the one-time notice, to a device whose choice named a
 * ForgeSworn host, and in Settings to anyone who types one. */
export const FORGESWORN_STORAGE_CLOSED = 'KithMoot no longer sends files to ForgeSworn’s storage.'

/** A server that will not take KithMoot's files, whoever asks. */
export class ClosedFileServerError extends Error {}

/** Said to anyone who types a ForgeSworn address that did not let this device in. */
export const FORGESWORN_LET_IN_ONLY = 'KithMoot sends files to a ForgeSworn server only after it has let this device in.'

/** Why files can't go to a server, or undefined when nothing rules it out.
 * ForgeSworn stores nobody's files by default, or because an address was
 * typed. A node under one of its names is a different thing once its owner
 * has let this device in by its key: then it is that person's own server.
 * The shared storage that closed stays closed however it is chosen. */
function closedFileServerReason(origin: string, via: unknown): string | undefined {
  if (isForgeSwornHost(origin) && (via !== 'wildbloom' || isForgeSwornStoredFile(origin))) return FORGESWORN_STORAGE_CLOSED
  return isRetiredFileServer(origin) ? `${new URL(origin).host} no longer takes KithMoot’s encrypted files.` : undefined
}

/** Removes a stored choice naming a server that no longer takes KithMoot's
 * files, whichever version wrote it: a ForgeSworn host, or a public server
 * that was listed once and now refuses them. The device is then "never
 * chosen" and meets the one-time notice, which names the current default.
 * Returns why, for the notice to say once. Files already stored there are
 * not touched. */
export function retireClosedFileServer(store: Store): string | undefined {
  try {
    const entry = consentEntry(store)
    if (!entry || entry.mode !== 'shared' || typeof entry.origin !== 'string') return undefined
    const reason = closedFileServerReason(entry.origin, entry.disclosure === CONSENT_VERSION ? entry.via : 'typed')
    if (reason) store.removeItem(FILE_STORAGE_KEY)
    return reason
  } catch { return undefined }
}

/** One tray line for an upload that did not go through, with the actions it offers. */
export type { FileTrayFailure } from './drafts.js'
import type { FileTrayFailure } from './drafts.js'

export interface UploadFailureContext {
  host: string
  name: string
  /** `navigator.onLine`, read when the upload started. */
  online: boolean
  /** The server was typed or is the person's own Wildbloom, not a public one. */
  own: boolean
  size: number
  /** The server's known limit, already formatted ("200 MB"), if there is one. */
  limit?: string
  /** The size, already formatted. */
  sizeText: string
}

/** The tray's words for an upload error, from the message the upload threw
 * (`uploadEnvelopeBlob` says the status in brackets or after "answered").
 * Undefined for anything it does not recognise, which the caller shows as it
 * is. Never suggests a retry on a different server by itself. */
export function describeUploadFailure(error: unknown, ctx: UploadFailureContext): FileTrayFailure | undefined {
  if (!ctx.online) return { text: `You’re offline. ${ctx.name} will upload when you try again.`, retry: true }
  const message = error instanceof Error ? error.message : String(error)
  const status = Number(/\((\d{3})[:)]/.exec(message)?.[1] ?? /answered (\d{3})/.exec(message)?.[1])
  const network: FileTrayFailure = { text: `${ctx.host} didn’t take ${ctx.name}. Check your connection and try again.`, retry: true, another: true }
  if (status === 413) {
    return ctx.limit
      ? { text: `${ctx.host} takes files up to ${ctx.limit}. ${ctx.name} is ${ctx.sizeText}.` }
      : { text: `${ctx.host} won’t take a file as big as ${ctx.name} (${ctx.sizeText}).`, another: true }
  }
  if (status === 415) return { text: `${ctx.host} won’t store ${ctx.name}. Choose another server.`, another: true }
  if ((status === 401 || status === 403) && ctx.own) {
    return { text: `${ctx.host} didn’t let this device store ${ctx.name}.`, letIn: true, another: true }
  }
  if (/^Could not reach /.test(message) || status >= 400) return network
  return undefined
}
