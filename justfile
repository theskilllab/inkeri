# Local development commands. Run from the repository root inside `nix develop`.

default:
    @just --list

# Format check, clippy with warnings denied, and the Rust tests.
check:
    cargo fmt --all -- --check
    cargo clippy --workspace --all-targets -- -D warnings
    cargo test --workspace

# Run the workspace tests.
test:
    cargo test --workspace

# Format all Rust code.
fmt:
    cargo fmt --all

# Install client dependencies and build the web bundle (WASM bridge, type check, Vite).
web:
    cd crates/app && npm ci && npm run build

# Browser preview of the editor on 127.0.0.1:1420 (run `just serve` next to it to sync).
web-dev:
    cd crates/app && npm ci && npm run dev

# The sync service a browser needs to pair devices and share pages.
serve:
    cargo run -p inkeri-p2p -- serve

# The desktop app (Linux needs webkit2gtk, which the Nix shell provides).
app:
    cd crates/app && npm ci && npm run tauri dev

# Make the app icon's sizes from the drawings in src-tauri/icons/source.
icons:
    #!/usr/bin/env bash
    set -euo pipefail
    cd crates/app
    sizes="$(mktemp -d)"
    npx tauri icon src-tauri/icons/source/desktop.svg --output "$sizes"
    cd "$sizes" && cp 32x32.png 128x128.png 128x128@2x.png icon.icns icon.ico icon.png "{{justfile_directory()}}/crates/app/src-tauri/icons/"

# Reclaim build space; derived data only, so cargo rebuilds what it needs.
clean:
    cargo clean
    rm -rf crates/app/dist
