import { admin2ProductSelected } from './mls-invitation-profile.js'
import { ADMIN2_CANDIDATE_PIN, verifyAdmin2CandidateFile } from './mls-admin2-candidate-assets.js'
import type * as Binding from '../admin2-native/vmls_wasm.js'
/** Explicit product candidate or independent development input. No legacy fallback. */
export const adminInvitationPreviewEnabled = () => admin2ProductSelected() || import.meta.env?.DEV === true && import.meta.env?.VITE_BROWSER_MLS_ADMIN_INVITATION_PREVIEW === 'true'
// Original development preview. It predates the revocation-aware ABI.
export const ADMIN_INVITATION_ASSET_PIN = { sourceCommit: '5b3eb5fe28255b5c0cc09d959a3010a3d48f9562', js: '2c07c8c3f0a883440ee9a3c4c2a300bdb20b5e8c9e6d3ff0b65c7b904786c099', wasm: '8c593171bafa5d205e570f58ab1171894b70e5f05d5361b95254228702621560' } as const
// The B4 lab verifies the source manifest. The selected build attaches
// its qualification scope to the very same executable hashes.
const vaultPin = {
  sourceCommit: ADMIN2_CANDIDATE_PIN.sourceCommit,
  manifest: ADMIN2_CANDIDATE_PIN.sourceManifest,
  js: ADMIN2_CANDIDATE_PIN.files['vmls_wasm.js'],
  wasm: ADMIN2_CANDIDATE_PIN.files['vmls_wasm_bg.wasm'],
}
const vaultAdminLab = () => !admin2ProductSelected() && import.meta.env?.DEV === true &&
  import.meta.env?.VITE_MIXED_INVITATION_LAB === 'true' && import.meta.env?.VITE_MIXED_VAULT_ENGINE === 'true' &&
  import.meta.env?.VITE_BROWSER_MLS_ADMIN_INVITATION_PREVIEW === 'true'
export const adminUsesVaultPolicy = () => admin2ProductSelected() || vaultAdminLab()
const sha256 = async (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('')
let binding: Promise<typeof Binding> | undefined
export function loadAdminInvitationEngine(): Promise<typeof Binding> {
  if (!adminInvitationPreviewEnabled() || import.meta.env?.VITE_BROWSER_MLS_INVITATION_PREVIEW === 'true') return Promise.reject(new Error('Choose only the explicit Admin2 development preview.'))
  return binding ??= (async () => {
    const product = admin2ProductSelected()
    const base = `${import.meta.env.BASE_URL}${product ? 'vmls-wasm-admin2-candidate' : 'vmls-wasm-admin-invitation'}/`
    const response = await fetch(`${base}manifest.json`, { cache: 'no-store' })
    if (!response.ok) throw new Error('Missing Admin2 development manifest.')
    const manifestBytes = await response.arrayBuffer()
    if (product) await verifyAdmin2CandidateFile('manifest.json', manifestBytes)
    const lab = vaultAdminLab()
    if (lab && await sha256(manifestBytes) !== vaultPin.manifest) throw new Error('Missing exact vault engine manifest.')
    const m = JSON.parse(new TextDecoder().decode(manifestBytes)), pin = product || lab ? vaultPin : ADMIN_INVITATION_ASSET_PIN
    if (!/^[0-9a-f]{40}$/.test(pin.sourceCommit) || !/^[0-9a-f]{64}$/.test(pin.js) || !/^[0-9a-f]{64}$/.test(pin.wasm) ||
        m.sourceCommit !== pin.sourceCommit || m.target !== 'web' || m.files?.['vmls_wasm.js'] !== pin.js || m.files?.['vmls_wasm_bg.wasm'] !== pin.wasm ||
        (product && (m.sourceManifest !== vaultPin.manifest || m.sourceCommit !== ADMIN2_CANDIDATE_PIN.sourceCommit)) ||
        (!lab && (m.qualificationOnly !== true || m.experimental !== true || m.snapshotVersion !== 5 || m.profile !== 'Vennel/invitation-admins/2' || m.policy !== 'designated-leaf-admins/1'))) throw new Error('Missing exact Admin2 artifact provenance.')
    const verified = new Map<string, ArrayBuffer>()
    for (const file of ['vmls_wasm.js', 'vmls_wasm_bg.wasm']) {
      const response = await fetch(`${base}${file}`, { cache: 'no-store' })
      if (!response.ok) throw new Error('Missing Admin2 asset.')
      const bytes = await response.arrayBuffer()
      if (product) await verifyAdmin2CandidateFile(file as 'vmls_wasm.js' | 'vmls_wasm_bg.wasm', bytes)
      const hash = await sha256(bytes)
      if (hash !== m.files[file]) throw new Error('Admin2 engine bytes differ from the pinned manifest.')
      verified.set(file, bytes)
    }
    // Electron loads only bundled scripts. Its local protocol checks the
    // pinned digest again on the actual module response, before execution.
    const bundled = product && import.meta.env.VITE_DESKTOP === 'true' && !!window.kithmootDesktop?.platform
    const url = bundled
      ? `${base}vmls_wasm.js?sha256=${pin.js}`
      : URL.createObjectURL(new Blob([verified.get('vmls_wasm.js')!], { type: 'text/javascript' }))
    try {
      const module = await import(/* @vite-ignore */ url) as typeof Binding
      await module.default({ module_or_path: verified.get('vmls_wasm_bg.wasm')! })
      if (typeof module.inspectAdminInvitation !== 'function' || typeof module.Session?.openAdminInvitationSession !== 'function' || typeof module.Session?.prototype.getCurrentAdminRolesV1 !== 'function') throw new Error('Engine does not implement Admin2.')
      return module
    } finally { if (!bundled) URL.revokeObjectURL(url) }
  })().catch(error => { binding = undefined; throw error })
}
