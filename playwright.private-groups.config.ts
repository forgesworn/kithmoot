import { defineConfig, devices } from '@playwright/test'

// Private groups screens against the in-memory fake driver (development server only).
// Checks that need the real engine are marked fixme in the spec with the engine item they wait for.
export default defineConfig({
  testDir: 'test', testMatch: 'private-groups.spec.ts', timeout: 60_000, workers: 1,
  use: { ...devices['Desktop Chrome'], ignoreHTTPSErrors: true, serviceWorkers: 'block', baseURL: 'https://localhost:4917/j/' },
  projects: [
    { name: 'desktop' },
    { name: 'phone', use: { ...devices['Pixel 7'], serviceWorkers: 'block' } },
  ],
  webServer: {
    command: 'VITE_PRIVATE_GROUPS_UI=fake npx vite --config app/vite.config.ts --port 4917 --strictPort',
    url: 'https://localhost:4917/j/', ignoreHTTPSErrors: true, reuseExistingServer: false, timeout: 120_000,
  },
})
