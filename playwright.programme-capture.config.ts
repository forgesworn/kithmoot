import { defineConfig } from '@playwright/test'

const chromium = { browserName: 'chromium' as const, launchOptions: { args: ['--disable-audio-output'] } }

// Requires a local FFmpeg installation. Inputs and outputs are disposable.
export default defineConfig({
  testDir: './test',
  testMatch: 'programme-capture.spec.ts',
  timeout: 40_000,
  workers: 1,
  reporter: 'list',
  projects: [
    { name: 'chromium', use: chromium },
    { name: 'chromium-mp4', metadata: { requireMp4: true }, use: chromium },
    { name: 'firefox', use: { browserName: 'firefox' } },
    { name: 'webkit', use: { browserName: 'webkit' } },
  ],
})
