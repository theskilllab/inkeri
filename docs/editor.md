# Editor and client shell

The client is made of:

- `crates/app` — the TypeScript editor and the Tauri 2 desktop shell.
- `crates/core-wasm` — a dependency-free WebAssembly bridge over `inkeri-core`.
- `crates/core/src/bridge.rs` — the JSON request/response layer shared by the
  browser version and the desktop shell.

The TypeScript layer never parses or renders org source. Both paths call the
same Rust code, so the browser version and the desktop app agree on what org
text means.

## Request bridge

`bridge::dispatch` accepts a JSON request and returns a JSON response:

| Op | Request | Response |
| --- | --- | --- |
| `parse` | `source` | `document` projection |
| `render` | `source` + full `edits[]` | canonical `source` + re-parsed `document` |
| `agenda` | `source`, optional `from`/`to` | agenda entries and open TODO items |
| `planning_update` | `planning_line`, `kind`, `date` | the updated planning line and parsed `planning` |
| `promote_line` | `source`, `target` (`body` or `preamble`), `kind`, `date`, optional `closed` | canonical `source`, re-parsed `document`, new heading index, moved-line count |

Each edit is a complete replacement for one heading's editable fields: level,
TODO keyword, priority, title, tags, planning line, properties, and raw body
content. The bridge applies the edits to the parsed document and returns
`Document::canonical_org()`. The response document adds `planningLine` and the
raw heading block so the UI does not have to reconstruct org syntax. It also
reports the file's `#+TODO:` keywords (`todoKeywords`) and, for every heading,
one `bodyLines` entry per body line with an `eligible` flag and a `reason` for
lines that cannot become a task.

### The edit list is the outline

The app no longer calls `render`; the continuous editor uses the `doc_*` ops
described under "Editor". The op remains in the bridge.

`edits[]` is not a set of index-addressed patches. It is the **new outline, in
order**, and the bridge rebuilds the document from it:

- An entry with `index: n` rebases original heading `n` with the sent fields
  (byte-preserving its trailing blank separator).
- An entry without `index` creates a fresh heading at that list position.
- A source heading absent from the list is deleted.

Adding, reordering, and deleting headings are all changes to this ordered list;
there are no separate index-based mutations. The bridge rejects a duplicate
`index`, an out-of-range `index`, and a `level` of `0` instead of guessing. The
list is **required** for `render`: an omitted `edits` is a protocol error, while
an explicit empty list is the legitimate "delete every heading" save.

The outline is flat. Moving or deleting a heading does not carry its children,
and a moved heading keeps its level, so a deep heading can end up first in the
file — valid Org, but users should not expect subtree-aware moves until that is
designed.

## WebAssembly ABI

`crates/core-wasm` exports four functions and no `wasm-bindgen` glue:

- `inkeri_alloc(len) -> *mut u8`
- `inkeri_dealloc(pointer, len)`
- `inkeri_dispatch(pointer, len) -> *const u8`
- `inkeri_result_len() -> usize`

The editor allocates an input buffer, writes UTF-8 JSON, calls `dispatch`, reads
`result_len` bytes from the returned pointer, and frees the input. The response
buffer belongs to the module and is replaced by the next call. The bridge is
single-writer; the editor calls it from one webview thread.

## Editor

`crates/app/src/doc/` is the editor: it shows a whole org file as one flowing
page. `main.ts` mounts it in `mountEditor` and keeps the same editor for the
same note, so source-panel edits and sync refreshes do not lose the caret,
folds or undo history. The earlier heading-card editor (`src/editor.ts`) was
removed. There is also a stand-alone playground page:

```bash
cd crates/app
npm run dev            # then open http://127.0.0.1:1420/doc.html
npm run test:doc       # the text/document loop, in Node against the WASM bridge
CHROMIUM=/path/to/chromium npm run test:doc-browser   # playground, after `npm run build`
CHROMIUM=/path/to/chromium npm run test:doc-app       # inside the app shell
```

The org text is the source of truth and the editor document is a view of it:

- `crates/core/src/org/doc.rs` splits a file into one node per source line (or
  run of lines for `#+begin_` blocks, drawers and tables). Every node keeps the
  exact characters around its editable text, so parsing then rendering is
  byte-identical (`crates/core/tests/doc_view.rs`).
- After each change the sync plugin (`src/doc/sync.ts`) sends the changed nodes
  through the `doc_edit` bridge op. The core renders them into the text,
  reparses, and returns the nodes the new text means. Typed org syntax is
  therefore adopted as you type, and untouched lines are copied from the old
  text, never re-rendered.
- `doc_diff` applies a change that came from elsewhere (the source panel now, a
  remote edit later) by replacing only the nodes whose text changed.

The bridge ops are documented at the top of `crates/core/src/doc_bridge.rs`.
Folding (`src/doc/fold.ts`) is display only: Tab folds the heading under the
caret, Shift+Tab folds or unfolds everything, and moving the caret into folded
text reveals it. In the app the heading's calendar button, its date chips and
Ctrl/⌘+Shift+S open the schedule popover, and a heading that becomes done gets
its `CLOSED:` stamp. Not built yet: subtree moves, table editing, scheduling a plain body line as a task,
and hiding `#+` lines and drawers when "Show properties and keywords" is off.

## Around the page

- **Sidebar** (`src/ui/page-tree.ts`): today, the agenda, and pages in a tree of
  folders. A page's folder is its `#+FOLDER:` line, such as `Work/Clients`;
  **Move to folder** in the page menu edits that line (`src/folder.ts`). Folders
  can also be made by hand and then be empty; renaming or deleting one edits the
  line of every page in it (`src/folders.ts`). No page is deleted with a folder.
- **On an iPad held upright**, below 1024 px, the sidebar comes over the note and
  goes away when something is opened (`sidebarFloats` in `src/main.ts`).
- **On a Mac** the window has no title bar of its own: its buttons are over the
  app's top bar, which also moves the window (`src/ui/window.ts`).
- **Themes** are listed in `src/ui/themes.ts`, with their colours in
  `src/themes.css`. A new one needs an entry in both.
- **On a phone**, below 768 px, one thing at a time has the screen: the journal,
  the pages or the agenda, each with a button at the bottom, or the open note with
  the format bar at the bottom and a button back to the list it came from
  (`phoneScreen` in `src/main.ts`).
- **⌘K or Ctrl+K** (`src/ui/palette.ts`) searches the text of every page and lists
  commands, among them **Import a file**.
- **/** at the start of a line or after a space (`src/ui/slash.ts`) turns the line
  into a heading, task or list item with the text it has, or inserts a quote, code
  block, link or date. The format bar has the same, plus bold, italic, links and
  the state of a task.
- **Dates in the text** (`<2026-12-18 Fri>`) are a node of their own, `stamp`,
  which the bridge makes out of the line's text and puts back as it was written.
  A click on one picks another day. The agenda lists it under the heading the
  line belongs to, also when that is done. As in org, a date above the first
  heading is in no agenda; the app then offers to make its line a heading.
  `SCHEDULED:` and `DEADLINE:` belong to headings only.
- **Selected text** has a small toolbar beside it (`src/ui/selection-bar.ts`)
  with the styles and links of the toolbar at the top. After a touch it is below
  the text, because the system's own menu is above.
- **A keyboard on the screen**: iPadOS and iOS scroll the whole page instead of
  making it smaller. `src/ui/viewport.ts` keeps the app in the part that can be
  seen, and the editor only ever scrolls its own text. Whatever is placed with
  `position: fixed` uses the `--view-*` properties or `visibleArea()`.
- **Network** (`src/ui/network.ts`) draws the pages linked from and to the open
  one.

## Right pane

The buttons at the top right open a panel in the right pane; pressing the active panel
button again closes the pane. The pane docks beside the editor at 1208 px and
wider, and becomes an overlay below that, so the 560 px minimum editor width is
never crossed. The last open panel survives a reload; at launch the pane opens
only when it can dock.

**File map** (`src/ui/file-map.ts`) is built from the parsed document, so it
never has a second outline implementation:

- a summary line with heading, task and dated counts;
- the outline to level 3, with the keyword chip or `H<n>` label and the current
  heading marked `aria-current="location"`;
- **Agenda on this page**, the dated headings sorted by date;
- "N deeper headings not shown." when the document goes past level 3.

Clicking an outline or agenda row scrolls the heading into view, flashes its
block, and places the editor caret in the heading title.

**Source** is an editable textarea over the same source string the editor
renders from. Whichever pane has focus owns the text, and exactly one debounce
(250 ms) is pending at a time:

- a Source edit parses through the bridge and remounts the editor after idle;
- an editor edit renders the ordered outline back through the bridge and
  refreshes the textarea after idle, unless the textarea has focus;
- focus changes flush the pending direction before the other pane accepts
  input, so a quick pane switch does not drop a keystroke;
- the textarea is never rewritten while it has focus.

Editor renders update each heading's recorded source index in the same step, so
the next render rebases the same headings instead of inserting duplicates. The
delete-all guard compares against the last persisted heading count, so a live
Source mirror cannot hide a wipe.

A page with parse warnings opens in Source on load, with the diagnostics banner
above the text. The bridge is lenient: an unknown construct stays as raw body
text, and the textarea keeps its content even if a render temporarily cannot
apply.

## Tauri shell

`crates/app/src-tauri` is a standalone Cargo project (excluded from the workspace
because it needs platform webview dependencies). It hosts the Vite build and
adds what a webview cannot do itself:

- `pages.rs`: the page store, `crates/store` (see [pages-seam.md](pages-seam.md));
- `live.rs`: the peer-to-peer hub, `crates/p2p` (see [sync.md](sync.md));
- `backup.rs`: the save panel, the zip for **Export everything** and the export of
  one page;
- `load_ui` and `save_ui`: theme, panels and text size, in `ui.json`.

The same code is the iPad app. `lib.rs` starts both; an iPad has no save panel,
so exports go to the app's folder in Files, and going to the background saves
whatever is pending. Links open in the system's browser through `open_link`,
which accepts only web and mail addresses.

Signed builds for Mac and iPad come from CI; see [releasing.md](releasing.md).
For a build of your own on a Mac:

```bash
cd crates/app
npm ci
npm run tauri build      # src-tauri/target/release/bundle/macos/Inkeri.app
```

## Run

```bash
cd crates/app
npm install
npm run dev        # builds the WASM bridge, then Vite on 127.0.0.1:1420
npm run build      # WASM + type check + production bundle in crates/app/dist
npm run tauri dev  # Tauri shell; needs webkit2gtk-4.1 on Linux or Xcode on macOS
npm run test:browser  # editor regression checks, incl. keyboard, outline and
                      # delete-all guard (needs Chromium)
```

The browser check serves the built `dist` bundle, drives headless Chromium over
the DevTools protocol, and asserts that Backspace, Delete, Ctrl+A then Backspace,
Enter, and Shift+Enter edit only the textarea and never remove heading blocks; a
further outline section adds a heading, edits its title through a real mouse
click, moves it with the heading tools, and deletes it, verifying each step in
the canonical source after Save.
Set `CHROMIUM` to a browser binary if `chromium` is not on `PATH`:

```bash
npm run build
CHROMIUM=/path/to/chromium npm run test:browser
CHROMIUM=/path/to/chromium npm run test:shell   # sidebar, folders, search, menus, network
```

The WASM build needs the `wasm32-unknown-unknown` target. `rust-toolchain.toml`
and CI install it. On a Nix machine without rustup, point
`CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_LINKER` at a `wasm`-capable `lld`.

## WebKit check

Tauri on macOS/iOS renders in WKWebView, so the editor checks also run in
WebKit:

```bash
npm run build
npx playwright install --with-deps webkit   # downloads WebKit + system libraries
npm run test:webkit    # the doc-editor, doc-app and shell-app checks with ENGINE=webkit
```

`doc-app-check.mjs` serves the app under the CSP from
`src-tauri/tauri.conf.json`, so a CSP violation fails the run through its
console-clean check. Playwright WebKit on Linux is still not WKWebView on
Apple silicon.

## Limitations

- Subtree moves and table editing are not built.
- Planning is one line, as in org; the parser reads only the first line after a
  heading.
- `npm run test:desktop` drives two copies of the real desktop app on Linux:
  pages, a restart, pairing, sync and deletion. CI does not
  run it yet, and nothing drives the macOS build.
- `@tauri-apps/api` and the native commands run only under Tauri. The browser
  version keeps its pages in memory, and the last open page in `localStorage`;
  once paired, the local sync service keeps them all.
