/**
 * The User-Agent every desktop request carries: the page, its WebSockets, and
 * the main process's own fetches (update checks included).
 *
 * Electron's default names this app and its version (`KithMoot/0.1.279`) and
 * Electron's (`Electron/44.9.3`), and gives Chrome's full version. None of
 * that belongs on the wire: the download server and every relay would learn
 * which build is asking. This builds Chrome's own reduced form from an
 * allowlist of the parts that stay, rather than stripping known tokens, so a
 * token Electron adds later cannot slip through.
 *
 *   Mozilla/5.0 (<platform>) AppleWebKit/537.36 (KHTML, like Gecko)
 *   Chrome/<major>.0.0.0 Safari/537.36
 *
 * What still shows is the platform, the Chrome major (a range of builds) and
 * whatever the connection already shows.
 */

/** The three platform strings Chrome's reduced User-Agent uses. */
const PLATFORMS = Object.freeze({
  darwin: 'Macintosh; Intel Mac OS X 10_15_7',
  win32: 'Windows NT 10.0; Win64; x64',
  linux: 'X11; Linux x86_64',
})

const CHROME = /(?:^|\s)Chrome\/(\d{1,4})\.\d+\.\d+\.\d+(?:\s|$)/

/** Chrome's reduced User-Agent for `platform` and the Chrome major in
 *  `userAgent` (Electron's default string). Returns undefined when no Chrome
 *  major can be read, so the caller keeps Electron's string rather than guess. */
export function reduceUserAgent(userAgent, platform = process.platform) {
  const major = CHROME.exec(String(userAgent))?.[1]
  const system = PLATFORMS[platform]
  if (!major || !system) return undefined
  return `Mozilla/5.0 (${system}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`
}

/** Whether a User-Agent names anything this app must not send. */
export function leaksVersion(userAgent, appVersion, electronVersion) {
  return /Electron\/|KithMoot/i.test(userAgent)
    || (Boolean(appVersion) && userAgent.includes(appVersion))
    || (Boolean(electronVersion) && userAgent.includes(electronVersion))
}

/** Sets `app.userAgentFallback` to the reduced string. Call before `ready`,
 *  so every session, WebSocket and `net.fetch` inherits it. Returns the value
 *  now in force. */
export function applyReducedUserAgent(app, platform = process.platform) {
  const reduced = reduceUserAgent(app.userAgentFallback, platform)
  if (reduced) app.userAgentFallback = reduced
  return app.userAgentFallback
}
