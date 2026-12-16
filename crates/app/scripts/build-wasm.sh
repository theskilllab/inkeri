#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
TARGET="wasm32-unknown-unknown"
PROFILE="release"

cargo build \
  --manifest-path "$ROOT/Cargo.toml" \
  -p inkeri-core-wasm \
  --target "$TARGET" \
  --release

cp \
  "$ROOT/target/$TARGET/$PROFILE/inkeri_core_wasm.wasm" \
  "$ROOT/crates/app/public/inkeri_core_wasm.wasm"

echo "copied inkeri_core_wasm.wasm to crates/app/public"
