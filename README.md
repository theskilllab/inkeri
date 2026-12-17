<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/inkeri-wordmark-dark.svg">
    <img src="docs/brand/inkeri-wordmark.svg" alt="Inkeri" height="56">
  </picture>
</h1>

Inkeri is a notes app for [org-mode](https://orgmode.org) files. You edit
formatted text; underneath, every note is one plain org file you can view at any
time. Notes sync directly between your devices, with no account and no central
server, and you can edit a page together with someone else.

> **Status: experimental.** There is no release yet, formats may change, and the
> encryption has not been independently reviewed. Keep a copy of anything you
> care about. See [SECURITY.md](SECURITY.md).

## What works

- **Editor:** a whole org file as one flowing page, with headings, TODO states,
  dates, folding and code blocks. Text you don't touch is never rewritten, and
  anything the editor doesn't know stays as you wrote it. The **Source** panel
  shows and edits the file itself.
- **Pages:** a journal page per day, ordinary pages in folders, search, links
  between pages, an agenda of dated headings, and import and export of all pages
  as a zip of `.org` files.
- **Sync between your devices:** scan a code once and every page follows.
  Edits made at the same time, or while offline, merge.
- **Shared pages:** give someone a code and edit a page together, live.
- **Always-on peer:** a small service you can host so that devices sync even
  when they are never online together. It cannot read your notes.

Known gaps:

- **An unpaired browser copy keeps only the last page you had open** when it is
  reloaded. Once paired, all pages are kept by the local sync service.
- There are no public downloads yet: the Mac and iPad apps are tested through
  TestFlight. There is no button to remove a device, and no way to revoke a
  removed device's access.

## Try it

You need the tools listed under [Development](#development). From a checkout:

```bash
cd crates/app
npm install
npm run tauri dev                    # the desktop app
```

It keeps your pages on this device and runs the sync service itself. To use a
browser instead, run that service next to it:

```bash
cargo run -p inkeri-p2p -- serve     # leave it running

# in a second terminal, in crates/app
npm run dev                          # then open http://127.0.0.1:1420
```

In a browser, the editor works without the service; you need it to pair devices,
share pages and keep more than one page. To try syncing on one machine, use a second
browser profile with its own service:
`cargo run -p inkeri-p2p -- serve --port 4456 --data /tmp/inkeri-second`, opened
at `http://127.0.0.1:1420/?live=4456`.

## Sync

Devices talk to each other directly using [iroh](https://iroh.computer) and
merge edits with [Automerge](https://automerge.org).

- **My devices,** under Settings → Sync and devices. One device shows a QR code, and the
  other scans or pastes it. Both show the same number, and you confirm on the
  first one. The code works once, for five minutes. From then on every page and
  journal day syncs both ways, new pages included. Journal days match by date; a
  day written on both devices before they met becomes one page holding both
  texts.
- **Other people,** with the **Live** button in the page header. An ordinary
  page can be shared by code and edited by both sides at once. A journal day
  cannot be shared; the panel offers to copy the day to an ordinary page
  instead.

By default a device is found through the public relays run by n0, the makers of
iroh. They pass on encrypted traffic when two devices can't connect directly.
`serve --lan` uses no relay and works on the local network only; there, a
restarted service gets a new address unless you fix one with `--udp-port`, so
paired devices that both restart have to be paired again.

### Host an always-on peer

Devices sync only while they are online together. An always-on peer stays up for
them: each device leaves its changes there and picks up the others'.

```bash
cargo run -p inkeri-p2p -- peer                             # data in ~/.inkeri/peer

# or in Docker, on a machine that stays on
docker compose up -d
docker compose logs                                         # prints the peer's code
```

Enter the code it prints under **Always-on peer** in Settings → Sync and devices on one
paired device. The others learn of it by themselves. Anyone who has that code can store
notes on the peer, so treat it like a password for the peer's disk; it gives no
access to anyone's notes.

### What protects what

Notes are encrypted between devices, and relays only pass on ciphertext. What an
always-on peer stores is encrypted on your device first, with a key made from the
pairing secret, which the peer is never given. It sees how many notes there are,
how large and frequent their changes are, and which device sent them; not text,
titles, dates or page names.

On your own devices notes are plain files. Codes are the only access control:
anyone with a share code can read and edit that page. A pairing code gives
nothing until you confirm the device that used it; a device you let in gets
everything. A removed device keeps the secret it already has.

## Repository layout

```
crates/core      org parser, editor document and agenda
crates/core-wasm WebAssembly bridge to the core, used by the app
crates/app       the app: TypeScript editor and Tauri 2 shell for desktop and iPad
crates/store     the desktop app's pages in SQLite, with search and agenda
crates/p2p       peer-to-peer sync, live editing and the always-on peer
docs             how the parts work
scripts/apple    signing and building for TestFlight
```

Start with [docs/architecture.md](docs/architecture.md), then
[docs/sync.md](docs/sync.md) for sync and encryption or
[docs/editor.md](docs/editor.md) for the editor. Making a release is in
[docs/releasing.md](docs/releasing.md). `crates/app/src-tauri` is its own Cargo project
because it needs the platform's webview libraries.

## Development

With [Nix](https://nixos.org), `nix develop` (or `direnv` with `use flake`)
provides every tool on Linux and Apple silicon Macs. Without it, install the Rust
version in `rust-toolchain.toml` with the `wasm32-unknown-unknown` target, Node 24
and, for the desktop app, webkit2gtk 4.1 (Linux) or Xcode (macOS).

```bash
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace

cd crates/app
npm install
npm run build         # WASM bridge, type check and bundle
npm run dev           # browser version on 127.0.0.1:1420
npm run tauri dev     # desktop app
npm run test:doc      # editor and document loop, in Node
npm run test:live     # live editing; needs `cargo build -p inkeri-p2p`
npm run test:space    # pairing and the always-on peer; same
npm run test:browser  # the app in headless Chromium; also test:shell, test:live-app, test:space-app
```

In the Nix shell, `just` lists shortcuts; `just check` runs the Rust checks.

On Linux the Nix shell links Rust programs with `mold`. On macOS it provides only
the Docker command line, so start Docker Desktop or Colima yourself.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Please report security problems
[privately](SECURITY.md).

## License

[MIT](LICENSE)
