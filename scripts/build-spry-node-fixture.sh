#!/bin/sh
# Build the spry-node and spry-turn executables that
# test/spry-room-relay.spec.ts (standard profile) and
# test/spry-standard-offer.spec.ts (supervised mode) run, from one pinned
# spry-turn commit.
#
#   scripts/build-spry-node-fixture.sh <empty-or-new-directory>
#
# Prints the absolute path to put in E2E_SPRY_NODE_BINARY. The directory holds
# a shallow checkout of the pinned commit and its Cargo target; delete it when
# finished. Reuse one directory across runs to avoid recompiling dependencies.
set -eu

# Full commit SHA on forgesworn/spry-turn main. Move it deliberately, with the
# specs re-run, never to a branch name. This pin carries the room-grant paths,
# sealing and vouching (#18), the room relay caps (#17) and supervised
# standard mode with the spry-standard-v1 node card (#23) the specs drive.
# SPRY_TURN_SHA may name another full commit for a run against unmerged
# server work (with SPRY_TURN_URL pointing at a local checkout).
# This pin also accepts the explicit 512/64/512 group budget (Spry PR40);
# legacy defaults remain unchanged. It is v0.5.3, the version the desktop
# and Android built-in relays bundle, with grant removal over spry: (#93).
SPRY_TURN_SHA=${SPRY_TURN_SHA:-e1ef2a3f38dbbb4a50185c3f6dcf727b44e6a4a7}
SPRY_TURN_URL=${SPRY_TURN_URL:-https://github.com/forgesworn/spry-turn.git}
case $SPRY_TURN_SHA in *[!0-9a-f]*|'') echo "SPRY_TURN_SHA must be a full commit SHA" >&2; exit 2 ;; esac
[ ${#SPRY_TURN_SHA} -eq 40 ] || { echo "SPRY_TURN_SHA must be a full commit SHA" >&2; exit 2; }

[ $# -eq 1 ] || { echo "usage: $0 <build-directory>" >&2; exit 2; }
mkdir -p "$1"
dir=$(cd "$1" && pwd)

if [ ! -d "$dir/src/.git" ]; then
  mkdir -p "$dir/src"
  git -C "$dir/src" init --quiet
  git -C "$dir/src" remote add origin "$SPRY_TURN_URL"
fi
git -C "$dir/src" fetch --quiet --depth 1 origin "$SPRY_TURN_SHA"
git -C "$dir/src" checkout --quiet --detach FETCH_HEAD
[ "$(git -C "$dir/src" rev-parse HEAD)" = "$SPRY_TURN_SHA" ] || { echo "checked out the wrong commit" >&2; exit 1; }

# spry-node supervises spry-turn from the same directory, so build both.
CARGO_INCREMENTAL=0 CARGO_TARGET_DIR="$dir/target" \
  cargo build --locked --release --manifest-path "$dir/src/Cargo.toml" --workspace --features tls --bins >&2
echo "$dir/target/${CARGO_BUILD_TARGET:+$CARGO_BUILD_TARGET/}release/spry-node"
