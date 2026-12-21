import { stageWindowHelper } from './window-helper.mjs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
const root = fileURLToPath(new URL('../../', import.meta.url))
const run = (cmd, args, env = {}) => {
  const result = spawnSync(cmd, args, { cwd: root, stdio: 'inherit', env: { ...process.env, ...env } })
  if (result.status !== 0) process.exit(result.status ?? 1)
}
run(process.execPath, [resolve(root, 'scripts/prepare-camera-vision.mjs')])
run('npm', ['run', 'build:context'])
run('npm', ['run', 'artwork:check'])
// Short node-room links point at https://kithmoot.forgesworn.dev/n/, which
// the web release serves (deploy/deploy.sh); this build has no /n/ of its own.
run(resolve(root, 'node_modules/.bin/vite'), ['build', '--config', 'app/vite.config.ts'], { VITE_DESKTOP: 'true', VITE_SHORT_NODE_LINKS: 'true' })
run(process.execPath, [resolve(root, 'scripts/check-admin2-product-distribution.mjs'), 'admin2', 'desktop'])
run(resolve(root, 'node_modules/.bin/esbuild'), [
  'desktop/tor/runtime.ts', '--bundle', '--platform=node', '--target=node22',
  '--format=cjs', '--outfile=desktop/web/tor-room-runtime.cjs',
])
run(process.execPath, [resolve(root, 'scripts/build-artwork-derivatives.mjs'), '--check-built'], { VITE_DESKTOP: 'true' })
run(process.execPath, [resolve(root, 'scripts/check-no-telemetry.mjs'), resolve(root, 'desktop/web')])

await stageWindowHelper()
