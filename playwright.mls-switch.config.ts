import { defineConfig } from '@playwright/test'

if (!process.env.MLS_ORDINARY_DIST) throw new Error('Set MLS_ORDINARY_DIST to the absolute path of the ordinary build')

// Serve the two complete distributions, including their service workers, on separate origins.
export default defineConfig({
  testDir: 'test', testMatch: ['mls-device-switch.spec.ts'], timeout: 60_000, workers: 1,
  outputDir: 'test-results/mls-device-switch',
  use: { ignoreHTTPSErrors: true },
  projects: [
    { name: 'ordinary', grepInvert: /failed save/, use: { browserName: 'chromium', baseURL: 'https://127.0.0.1:4175/j/' } },
    ...(['chromium', 'firefox', 'webkit'] as const).map(browserName => ({
      name: browserName, use: { browserName, baseURL: 'https://127.0.0.1:4176/j/' },
    })),
  ],
  webServer: [4175, 4176].map(port => ({
    command: 'node_modules/.bin/vite preview --config app/vite.config.ts --strictPort --host 127.0.0.1 --port ' + port
      + (port === 4175 ? ' --outDir "$MLS_ORDINARY_DIST"' : ''),
    url: 'https://127.0.0.1:' + port + '/j/', ignoreHTTPSErrors: true, reuseExistingServer: false,
  })),
})
