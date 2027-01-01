import { isAbsolute } from 'node:path'
import { defineConfig } from '@playwright/test'
import publisher from './playwright.publisher.config.js'

// A member runs a standard-profile Spry node and pairs their KithMoot with it;
// a guest with no Spry of their own joins their room and calls through it.
// Everything is local: the real spry-node and spry-turn behind a throwaway
// certificate on loopback. Build them with scripts/build-spry-node-fixture.sh
// and name the absolute path of spry-node in E2E_SPRY_NODE_BINARY.
//
// Use E2E_SPRY_LIVE_REVOCATION=1 with a TLS-enabled Spry 0.5.9 or
// later for required device registration and active revocation. Run it
// separately from the unlisted public fixture.
// The relay owns 127.0.0.1:3478 for the run. With E2E_SPRY_TLS_ONLY=1
// and no CONNECT proxy the clients get only the advertised TLS 443 URL.
// If a local TCP proxy owns loopback 443, set E2E_SPRY_TLS_PORT to the
// unprivileged listener behind it. With E2E_SPRY_CONNECT_PORT the fixture
// runs a local HTTP CONNECT proxy that allows only the advertised TLS name
// on port 443. In this mode callers get the full original login response,
// including the ports that the proxy denies. TLS ends at the node.
//
// After npm run build:lib, with E2E_SPRY_NODE_BINARY set, run each
// independently. The public fixture uses only a signed local test advert.
//
//   npm run test:spry-room-relay
//   E2E_SPRY_TLS_ONLY=1 E2E_SPRY_CONNECT_PORT=7799 npm run test:spry-room-relay -- --grep 'private group call'
//   E2E_SPRY_OUTAGE=1 E2E_SPRY_TLS_ONLY=1 E2E_SPRY_CONNECT_PORT=7799 npm run test:spry-room-relay -- --grep 'six-minute TLS outage'
//   E2E_SPRY_SIX=1 E2E_SPRY_GROUP_MINUTES=20 E2E_SPRY_TLS_ONLY=1 E2E_SPRY_CONNECT_PORT=7799 npm run test:spry-room-relay -- --grep 'six private publishers'
//   E2E_SPRY_PUBLIC=1 E2E_SPRY_HOST=relay.example.org npm run test:spry-room-relay -- --grep 'ordinary room can choose'
//   E2E_SPRY_GROUP_MINUTES=20 E2E_SPRY_TLS_ONLY=1 E2E_SPRY_CONNECT_PORT=7799 npm run test:spry-room-relay -- --grep 'saved room .*all signed'
//
// For a local, disposable AOSP emulator with the debug app and test APK,
// synthetic cameras and node.example mapped to 10.0.2.2 in the guest only:
//   E2E_SPRY_EMULATOR=emulator-5554 E2E_SPRY_HOST=node.example npm run test:spry-room-relay -- --grep 'Android guest uses'
const port = Number(process.env.E2E_PORT ?? 5595)
const relayPort = Number(process.env.E2E_RELAY_PORT ?? port + 100)
const facadePort = Number(process.env.E2E_SPRY_FACADE_PORT ?? 7795)
const host = process.env.E2E_SPRY_HOST ?? 'spry-node.example'
const connectPort = Number(process.env.E2E_SPRY_CONNECT_PORT ?? 0)
if (process.env.E2E_SPRY_CONNECT_PORT && (!Number.isInteger(connectPort) || connectPort < 1 || connectPort > 65535 || process.env.E2E_SPRY_TLS_ONLY !== '1')) {
  throw new Error('Use a local proxy port with E2E_SPRY_TLS_ONLY=1')
}
if (!isAbsolute(process.env.E2E_SPRY_NODE_BINARY ?? '')) {
  throw new Error('Set E2E_SPRY_NODE_BINARY to the absolute path of a built spry-node (see scripts/build-spry-node-fixture.sh)')
}
process.env.E2E_PORT = String(port)
process.env.E2E_RELAY_PORT = String(relayPort)
process.env.E2E_SPRY_FACADE_PORT = String(facadePort)
process.env.E2E_SPRY_HOST = host

export default defineConfig({
  ...publisher,
  testMatch: ['spry-room-relay.spec.ts', 'spry-withdrawal-real-node.spec.ts'], timeout: 240_000,
  outputDir: 'test-results/spry-room-relay',
  use: { ...publisher.use, baseURL: `https://localhost:${port}/j/` },
  projects: publisher.projects!.map(project => ({ ...project, use: {
    ...project.use, launchOptions: { args: [
      ...(project.use?.launchOptions?.args ?? []),
      // Local fixture certificate only; never part of a production build.
      '--ignore-certificate-errors', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      // The Spry address must be a dotted public-looking name. Resolve that
      // one name to loopback, for the control calls and for WebRTC's TURN lookup.
      ...(connectPort ? [`--proxy-server=http://127.0.0.1:${connectPort}`, `--proxy-bypass-list=localhost;127.0.0.1;[::1];${host}:${facadePort}`] : []),
      // Public adverts require standard HTTPS. Point that port at the same
      // loopback fixture without requiring privileges to bind it here.
      `--host-resolver-rules=MAP ${host}:443 127.0.0.1:${facadePort}, MAP ${host} 127.0.0.1, MAP turn.${host} 127.0.0.1`,
    ] },
  } })),
  webServer: [
    // No deployment credential endpoint: the paired node is the only relay source.
    { command: `VITE_TURN_CREDENTIAL_ENDPOINT= VITE_MEETING_CODES_BASE= npm run build && E2E_RELAY_PORT=${relayPort} node_modules/.bin/vite preview --config app/vite.config.ts --port ${port} --strictPort`,
      url: `https://localhost:${port}/j/`, ignoreHTTPSErrors: true, timeout: 180_000 },
    { command: `RELAY_PORT=${relayPort} node test/ws-relay.mjs`, url: `http://127.0.0.1:${relayPort}/`, timeout: 30_000 },
    { command: `node test/spry-room-relay-fixture.mjs`,
      url: `https://localhost:${facadePort}/`, ignoreHTTPSErrors: true, timeout: 60_000,
      gracefulShutdown: { signal: 'SIGTERM', timeout: 10_000 } },
  ],
})
