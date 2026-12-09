import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

export const voiceWorkletEntry = fileURLToPath(new URL('../app/src/voice-worklet.ts', import.meta.url))

export async function bundleVoiceWorklet() {
  const result = await build({
    entryPoints: [voiceWorkletEntry],
    bundle: true,
    format: 'iife',
    target: 'es2022',
    write: false,
    minify: true,
    legalComments: 'none',
  })
  return result.outputFiles[0].text
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await writeFile(new URL('../dist/src/programme-worklet.js', import.meta.url), await bundleVoiceWorklet())
}
