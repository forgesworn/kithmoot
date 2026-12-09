import { defineConfig } from '@playwright/test'
import baseline from './playwright.config.js'

export default defineConfig({
  ...baseline,
  webServer: {
    command: "node -e \"process.env.RELAY_PORT='17777'; import('../test/ws-relay.mjs')\"",
    url: 'http://127.0.0.1:17777',
    reuseExistingServer: false,
  },
})
