# Browser Admin2 product candidate

Public web and desktop releases hold Private groups off by default until
selected explicitly with `VITE_MLS_INVITATION_PROFILE=admin2`. When
selected, each device still starts with the feature off and turns it on in
Settings → Relays. The product engine is pinned in `app/admin2-qualification/`.
Its manifest records the source revision, Linux AMD64 builder and OpenMLS
provider. Keep the older engines for legacy upgrade tests and development only.

The pin in `app/src/mls-admin2-candidate-pin.json` covers the source manifest,
declarations, JavaScript and WASM. The build also verifies a separate
qualification manifest that binds the source digest to Admin2, snapshot 5
and the designated device policy. The browser verifies the qualification
manifest and executable hashes before import. The B4 lab checks the source
manifest and the same executable files.

Run `node scripts/prepare-admin2-product-candidate.mjs app/admin2-qualification`
to verify the tracked engine. Default builds omit `vmls-wasm-admin2-candidate/`
and keep Private groups hidden; selected `VITE_MLS_INVITATION_PROFILE=admin2`
builds verify the emitted runtime against the pin and reject stray copies or
legacy engines. Private groups work alongside ordinary rooms with either
account network. New installations default to Nostr. An explicit network default
does not override a saved choice. Selected Admin2 product builds reject
development preview and mixed lab flags.

A selected candidate exposes Private groups and Private invitations (named device admins), through the existing protected room owner. Every creation selects Admin2 centrally; caller or UI flags cannot select FullVmls1 or Invitation1. Restore holds both profiles before a native opener. Trusted local restart uses the existing witnessed continuity rules; detected state loss, import and clone still require fresh rejoin. Replacements do not inherit a device leaf's admin role.

Account changes, locking, signout and forgetting invalidate all instantiated room, witness and grant owners, including signer and job fences, in production. Invitation signing remains the purpose-specific `signAdminInvitationV2/1` consent and canonical context/policy commitment; there is no new signing API.

Explicit device preparation, authenticated private invitation exchange, node keeper registration and manual delivery rounds remain necessary. This candidate supports one exact paired home box, has no public discovery or automatic enrolment, and does not claim transport metadata disappears. The account network does not change any group route. Room delivery, witness checks, package registration and invitation exchange use the paired Link route or the manual code exchange in both networks. The one MLS flow whose only transport is a public relay, the lost-device request to a keeper, is withheld in this build in both networks; it needs a private keeper route before it returns.

A witnessed revocation list goes into the platform and invitation checks, including after trusted restart. A matching revocation stops invitation acceptance before signing. An unrelated credential does not block a valid invitation. Removing a current member still requires the separate group commit. The original development engine lacks this interface and refuses operations with any witnessed revocation.

Selected `VITE_MLS_INVITATION_PROFILE=admin2` builds emit `vmls-wasm-admin2-candidate/`,
omit the ordinary and development MLS directories, and keep all MLS files out of
the service worker precache. Development servers still use their own preview routes.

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
