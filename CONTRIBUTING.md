# Contributing

Bug reports, questions and pull requests are welcome. For anything larger than
a fix, please open an issue first so we can agree on the approach.

## Set up

Follow **Development** in the [README](README.md). `nix develop` gives you every
tool; without Nix you need Rust (the version in `rust-toolchain.toml`) and
Node 24.

## Before you open a pull request

```bash
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

If you changed the app, also run these in `crates/app`:

```bash
npm run build
npm run test:doc && npm run test:pages && npm run test:import
npm run test:live && npm run test:space    # need `cargo build -p inkeri-p2p` first
npm run test:browser && npm run test:shell  # needs Chromium; set CHROMIUM to its path
npm run test:desktop                       # the real app, Linux only; see the script's header
```

- Keep a pull request to one change, branched from `main`.
- Add a test for behaviour you add or fix.
- Never put real notes in tests or samples. Make something up.

## Rules the code keeps

- **The org file is the source of truth.** Loading and saving a note that
  wasn't edited must not change a single byte.
- **Org parsing lives in Rust** (`crates/core`). The TypeScript side calls it
  and never parses org itself.
- **Journal days are personal.** They sync between one person's devices and
  cannot be shared with others.
- **An always-on peer must not be able to read notes.** Never send it the
  pairing secret, page names or plain text.
- **Old pages must keep opening.** When you change the tables in `crates/store`,
  raise `LAYOUT` and convert the old ones, with a test that opens an old file.

By contributing you agree that your work is released under the
[MIT License](LICENSE).
