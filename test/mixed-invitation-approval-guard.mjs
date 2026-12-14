import { sha256 } from './mixed-invitation-metadata-audit.mjs'

const HEX64 = /^[0-9a-f]{64}$/
const SIGN_KINDS = new Set([21236, 20460, 22242, 24242])
const ORDINARY_KINDS = new Set([1460, 1461, 1462, 1463, 20460, 20461, 20463, 20464, 20465, 20466, 20467, 20468, 20469])
const EVENT_KEYS = new Set(['kind', 'created_at', 'content', 'tags', 'pubkey', 'id', 'sig'])
const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value
const exactKeys = (value, keys) => Object.keys(value).sort().join(',') === keys.slice().sort().join(',')
const plain = value => !!value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
const CONTEXT_KEYS = ['sessionAssigned','roomId','participant','device','arrivalRoomId','accountPubkey','accountMethod','signerMethod',
  'canSignEvents','roomGeneration','identityGeneration','joining','sessionMatchesArrivalRoom','accountMatchesParticipant']
const LOGIN_METHODS = new Set(['nip07','redirect','bunker','nsec','amber'])

// A read-only, public binding handoff. Reject added fields rather than letting
// a future lab change accidentally disclose a credential or signer object.
export function publicOrdinaryContextDto(value) {
  if (!plain(value) || !exactKeys(value, CONTEXT_KEYS) ||
      !['sessionAssigned','canSignEvents','joining','sessionMatchesArrivalRoom','accountMatchesParticipant'].every(key=>typeof value[key]==='boolean') ||
      !['roomGeneration','identityGeneration'].every(key=>Number.isSafeInteger(value[key])&&value[key]>=0) ||
      !['roomId','participant','device','arrivalRoomId','accountPubkey'].every(key=>value[key]===null||typeof value[key]==='string'&&HEX64.test(value[key])) ||
      !['accountMethod','signerMethod'].every(key=>value[key]===null||LOGIN_METHODS.has(value[key])) ||
      (value.sessionAssigned ? !value.roomId||!value.participant||!value.device : value.roomId!==null||value.participant!==null||value.device!==null) ||
      (value.accountPubkey===null && (value.accountMethod!==null||value.signerMethod!==null||value.canSignEvents)) ||
      (value.accountPubkey!==null && (value.accountMethod===null||value.signerMethod===null)) ||
      value.sessionMatchesArrivalRoom!==Boolean(value.roomId&&value.roomId===value.arrivalRoomId) ||
      value.accountMatchesParticipant!==Boolean(value.participant&&value.participant===value.accountPubkey)) return
  return Object.freeze({ ...value })
}

function eventRequest(value, origin, ordinary) {
  const ordinaryKind = ordinary && ORDINARY_KINDS.has(value?.kind)
  if (!plain(value) || Object.keys(value).some(key => !EVENT_KEYS.has(key)) || (!SIGN_KINDS.has(value.kind) && !ordinaryKind) ||
      (value.created_at !== undefined && (!Number.isSafeInteger(value.created_at) || value.created_at <= 0)) ||
      typeof value.content !== 'string' || (!ordinaryKind && value.content !== '') ||
      !Array.isArray(value.tags) || value.tags.length > 64 ||
      value.tags.some(tag => !Array.isArray(tag) || tag.length < 2 || tag.length > 8 || tag.some(item => typeof item !== 'string' || item.length > 4096))) return
  if (value.kind === 21236 && (value.content !== '' ||
      !(exactKeys(value, ['kind', 'created_at', 'content', 'tags']) || exactKeys(value, ['kind', 'content', 'tags'])) ||
      value.tags.length !== 3 || value.tags.some(tag => tag.length !== 2) ||
      value.tags[0][0] !== 'challenge' || !HEX64.test(value.tags[0][1]) ||
      value.tags[1][0] !== 'origin' || value.tags[1][1] !== origin ||
      value.tags[2][0] !== 'app' || value.tags[2][1] !== 'KithMoot')) return
  const json = JSON.stringify(value)
  if (!json || Buffer.byteLength(json) > 256 * 1024) return
  return JSON.parse(json)
}

function provisionRequest(value) {
  if (!plain(value) || !exactKeys(value, ['v', 'expectedPersona', 'targetDevice', 'index', 'nonce', 'expiresAt']) ||
      value.v !== 1 || !HEX64.test(value.expectedPersona) || !HEX64.test(value.targetDevice) ||
      !Number.isSafeInteger(value.index) || value.index < 0 || value.index > 0xffffffff ||
      typeof value.nonce !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(value.nonce) ||
      !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= 0) return
  return { v:1, expectedPersona:value.expectedPersona, targetDevice:value.targetDevice,
    index:value.index, nonce:value.nonce, expiresAt:value.expiresAt }
}

// For the private loopback handoff only. This never makes an approval decision.
export function permittedApprovalDto(details, appOrigin, now = Date.now(), ordinary = false, keeperRead = false) {
  if (!plain(details) || details.origin !== appOrigin || !HEX64.test(details.pubkey) ||
      !Number.isFinite(details.expiresAt) || details.expiresAt <= now) return
  let event = null, provision = null, decryption
  if (details.method === 'signEvent') {
    event = eventRequest(details.event, appOrigin, ordinary)
    if (!event || details.provision) return
  } else if (details.method === 'heartwood_provision_rendezvous') {
    provision = provisionRequest(details.provision)
    if (!provision || details.event) return
  } else if (keeperRead && details.method === 'nip44.decrypt') {
    const c = details.crypto
    if (details.event || details.provision || !plain(c) || c.method !== details.method || c.inputType !== 'ciphertext' ||
        c.complete !== true || !HEX64.test(c.peerPubkey) || typeof c.inputPreview !== 'string' ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(c.inputPreview) || c.inputPreview.length > 4096 ||
        c.inputBytes !== c.inputPreview.length || c.previewBytes !== c.inputBytes) return
    decryption = { peer: c.peerPubkey, ciphertextSha256: sha256(c.inputPreview) }
  } else if (details.method === 'getPublicKey' || details.method === 'getRelays' ||
      ordinary && ['nip44.encrypt', 'nip44.decrypt'].includes(details.method)) {
    if (details.event || details.provision) return
  } else return
  const exact = { method:details.method, origin:details.origin, pubkey:details.pubkey, event, provision, ...(decryption ? { decryption } : {}) }
  return { ...exact, expiresAt:details.expiresAt, sha256:sha256(JSON.stringify(stable(exact))) }
}
