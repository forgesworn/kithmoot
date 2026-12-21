import { LinkDeviceAccess, checkLinkAdmission } from './link-device-access.js'
import type { StartLink } from './browser-link-types.js'
import type * as Binding from '../public/link-web/link_web.js'

let binding: Promise<typeof Binding> | undefined
const version = '9076195e7a6e3173a58efd8c76b05705bccfdeb7'
/** Self-hosted pinned WASM, loaded only after the person opens Bothy. */
function loadBridge(): Promise<typeof Binding> {
  return (binding ??= (async () => {
    const url = `${import.meta.env.BASE_URL}link-web/link_web.js?v=${version}`
    const loaded = await import(/* @vite-ignore */ url) as typeof Binding
    await loaded.default({ module_or_path: `${import.meta.env.BASE_URL}link-web/link_web_bg.wasm?v=${version}` })
    return loaded
  })().catch(error => { binding = undefined; throw error }))
}

let access: LinkDeviceAccess | undefined
export function linkDeviceAccess(): LinkDeviceAccess {
  return access ??= new LinkDeviceAccess()
}

export async function saveLinkDeviceAccess(relay: string, code: string): Promise<void> {
  checkLinkAdmission((await loadBridge()).LinkEngine)
  await linkDeviceAccess().install(relay, code)
}

export const startBrowserLink: StartLink = async config => {
  const module = await loadBridge()
  return linkDeviceAccess().start(module.LinkEngine, config)
}
