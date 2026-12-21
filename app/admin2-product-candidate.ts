import { cpSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { loadEnv, type Plugin } from 'vite'
import { mlsInvitationProfile } from './src/mls-invitation-profile.js'
// @ts-expect-error Node-only preparation verifier has no browser declarations.
import { verifyCandidateDirectory } from '../scripts/admin2-product-candidate.mjs'
/** Only the selected candidate may serve or emit these exact local bytes. */
export function admin2ProductCandidate(): Plugin {
  let selected = false
  let filteredPublicDir: string | undefined
  let files: Map<string, Buffer> | undefined
  return {
    name: 'kithmoot-admin2-product-candidate',
    config(config, { command, mode }) {
      if (command !== 'build') return
      const env = config.envDir === false ? process.env : loadEnv(mode, resolve(config.root ?? '.', config.envDir ?? '.'))
      selected = mlsInvitationProfile({ ...env, MODE: mode, PROD: true }) === 'admin2'
      if (!selected && mode !== 'mls-legacy-test') throw new Error('Private groups are required in release builds')
      if (selected) return { build: { copyPublicDir: false } }
    },
    configResolved(config) {
      const profile = mlsInvitationProfile(config.env)
      if (config.command !== 'build') { selected = profile === 'admin2'; return }
      if (selected !== (profile === 'admin2')) throw new Error('Admin2 profile changed during configuration')
      if (!selected) return
      if (config.build.copyPublicDir || !config.publicDir) throw new Error('Unexpected Admin2 public asset configuration')
      filteredPublicDir = config.publicDir
    },
    buildStart() { if (selected) files = verifyCandidateDirectory() },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!selected || !req.url?.startsWith('/j/vmls-wasm-admin2-candidate/')) return next()
        const name = req.url.split('?')[0].slice('/j/vmls-wasm-admin2-candidate/'.length)
        const bytes = verifyCandidateDirectory().get(name)
        if (!bytes || name.endsWith('.d.ts')) { res.statusCode = 404; res.end(); return }
        res.setHeader('content-type', name.endsWith('.wasm') ? 'application/wasm' : name.endsWith('.json') ? 'application/json' : 'text/javascript')
        res.end(bytes)
      })
    },
    generateBundle() {
      if (!selected) return
      for (const [name, source] of files ?? verifyCandidateDirectory()) {
        if (!name.endsWith('.d.ts')) this.emitFile({ type: 'asset', fileName: `vmls-wasm-admin2-candidate/${name}`, source })
      }
    },
    writeBundle({ dir }) {
      if (!filteredPublicDir) return
      if (!dir) throw new Error('Admin2 needs a distribution directory')
      // Keep Vite's ordinary public files, excluding every other MLS profile.
      // Copy before the PWA plugin enumerates the distribution for precaching.
      for (const name of readdirSync(filteredPublicDir)) {
        if (name === 'vmls-wasm' || name.startsWith('vmls-wasm-')) continue
        cpSync(join(filteredPublicDir, name), join(dir, name), {
          recursive: true, force: false, errorOnExist: true,
        })
      }
    },
  }
}
