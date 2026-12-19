# Browser Admin2 product candidate

A build can select this candidate explicitly. The default is off. It remains experimental and approved for qualification only.

The Admin2 candidate uses a separate Linux AMD64 rebuild of Vennel
`43428b52a79098873c81988d6af419aaca43c08d` in `app/admin2-qualification/`.
Its JavaScript and declarations match the shared engine. Its WebAssembly
differs. The ordinary engine stays in `app/public/vmls-wasm/`. The older
development preview keeps its own engine in `app/admin2-native/`.

The qualification build reports a member update when the signing key changes
even if the binding expires at the same time. An Add that only replaces the
creator’s encryption path does not report a member update.

The pin in `app/src/mls-admin2-candidate-pin.json` covers the source manifest,
declarations, JavaScript and WASM. The build also verifies a separate
qualification manifest that binds the source digest to Admin2, snapshot 5
and the designated device policy. The browser verifies the qualification
manifest and executable hashes before import. The B4 lab checks the source
manifest and the same executable files.

To compare a fresh rebuild, use the Vennel checkout at
`43428b52a79098873c81988d6af419aaca43c08d` with Docker and Node 24.
Set `VENNEL` to that checkout and `REBUILD` to a new absolute directory.
Run these commands from the KithMoot checkout.

```sh
npm --prefix "$VENNEL" run test:vmls-web-rebuild -- --linux \
  43428b52a79098873c81988d6af419aaca43c08d \
  40765f507ab112d3cfabec96550ffff36a899f9505694bad8977ba049405ae52 "$REBUILD"
for file in vmls_wasm.js vmls_wasm.d.ts vmls_wasm_bg.wasm
do
  cmp "$REBUILD/$file" "app/admin2-qualification/$file" || exit 1
done
node scripts/prepare-admin2-product-candidate.mjs app/admin2-qualification
```

Selection requires `VITE_MLS_INVITATION_PROFILE=admin2`. It does not depend on `VITE_ACCOUNT_NETWORK_DEFAULT`: new accounts keep Nostr as the default account network, and Private groups run beside ordinary rooms in either network. The enum defaults to `disabled`; invalid values fail configuration. Product selection rejects MLS preview and mixed-lab flags. The existing normal production engine and DEV-only legacy/mixed hooks retain their separate paths.

A selected candidate exposes Private groups and Private invitations (named device admins), through the existing protected room owner. Every creation selects Admin2 centrally; caller or UI flags cannot select FullVmls1 or Invitation1. Restore holds both profiles before a native opener. Trusted local restart uses the existing witnessed continuity rules; detected state loss, import and clone still require fresh rejoin. Replacements do not inherit a device leaf's admin role.

Account changes, locking, signout and forgetting invalidate all instantiated room, witness and grant owners, including signer and job fences, in production. Invitation signing remains the purpose-specific `signAdminInvitationV2/1` consent and canonical context/policy commitment; there is no new signing API.

Explicit device preparation, authenticated private invitation exchange, node keeper registration and manual delivery rounds remain necessary. This candidate supports one exact paired home box, has no public discovery or automatic enrolment, and does not claim transport metadata disappears. The account network does not change any group route. Room delivery, witness checks, package registration and invitation exchange use the paired Link route or the manual code exchange in both networks. The one MLS flow whose only transport is a public relay, the lost-device request to a keeper, is withheld in this build in both networks; it needs a private keeper route before it returns.

A witnessed revocation list goes into the platform and invitation checks, including after trusted restart. A matching revocation stops invitation acceptance before signing. An unrelated credential does not block a valid invitation. Removing a current member still requires the separate group commit. The original development engine lacks this interface and refuses operations with any witnessed revocation.

Only selected builds emit `vmls-wasm-admin2-candidate/`. The default build
retains its original assets. The selected build omits the ordinary and
development MLS directories and keeps all MLS files out of the service
worker precache. Development servers still use their own preview routes.

To test the two distributions and the worker update, start from a fresh
checkout with dependencies and Playwright Chromium installed.

```sh
(
set -eu
npm run build:lib
previous=$(mktemp -d)
npm run build
node scripts/check-admin2-product-distribution.mjs default
mv app/dist "$previous/default-dist"
VITE_MLS_INVITATION_PROFILE=admin2 npm run build
node scripts/check-admin2-product-distribution.mjs admin2
node scripts/test-admin2-worker-update.mjs "$previous/default-dist" app/dist
VMLS_ADMIN2_DISTRIBUTION=1 npx playwright test -c playwright.admin-invitation.config.ts
rm -r "$previous/default-dist"
rmdir "$previous"
)
```

The worker test serves both builds in turn on one loopback origin. It checks
that the default worker still has its two legacy invitation files while the
update waits, then checks Cache Storage after activation, after reload and
in a fresh browser context. It uses an empty page and the app's update
message. It does not exercise the update prompt, HTTP caching or deployment.

The browser fixture selects the non-development profile and exercises the real vault and engine with disposable identities. Its removal check feeds the same later record to the surviving member and the restarted removed session. The latter must report `WrongPhase` with zero events. This checks session behaviour. Historical-key isolation is a separate Rust test. Production signing, independent review and release approval remain outstanding.
