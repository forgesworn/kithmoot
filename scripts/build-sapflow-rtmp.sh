#!/bin/sh
set -eu
cd "$(dirname "$0")/../tool/sapflow-rtmp"
cargo build --locked --release --target wasm32-unknown-unknown
out=../../dist/sapflow-rtmp
wasm-bindgen --target nodejs --out-dir "$out" target/wasm32-unknown-unknown/release/kithmoot_rtmp.wasm
printf '%s\n' '{"type":"commonjs"}' > "$out/package.json"
