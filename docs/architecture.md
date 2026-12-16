# Architecture

```
 editor (TypeScript) ──── crates/core as WebAssembly: reads and writes org text
   │
   ├── pages ──────────── crates/store: SQLite, desktop app only
   │
   └── live and sync ──── crates/p2p: the hub ──── other devices, always-on peers
```

The desktop app (`crates/app/src-tauri`) runs the store and the hub inside
itself. In a browser, pages are kept in memory and the hub is a separate local
program (`inkeri-p2p serve`) reached over a WebSocket on this machine.

## One org parser

Org text is read and written by `crates/core` only. The editor calls it through
`crates/core-wasm`, a small WebAssembly module without generated glue; the
desktop app's index calls it directly. TypeScript never parses org itself. A
second parser would sooner or later disagree with the first about what a file
means.

**The text is the truth.** The editor's document, the page list, the agenda and
the search index are all made from the org text and can be thrown away. Two ways
of writing a document back exist:

- `Document::to_org` returns the text byte for byte, including a missing final
  newline. Text nobody edited always takes this path.
- `Document::canonical_org` writes the known parts anew, with normal spacing and
  correct weekday names. Only a heading that was edited takes this path.

`crates/core/tests/fixtures/rough_notes.org` imitates notes typed in a hurry, for
example with `SCHEDULED:` on the heading line. It is kept as written, not
corrected; the tests check that editing one heading leaves every other byte alone.

## What is understood of org

| Construct | Understood | Notes |
| --- | --- | --- |
| Headings | Yes | Level, title, source line |
| TODO keywords | Yes | Default TODO, NEXT, WAIT, DONE, CANCELLED; a file's `#+TODO:` line is read |
| Priority | Yes | `[#A]` to `[#Z]` |
| Tags | Yes | `:tag1:tag2:` at the end of a heading |
| Planning | Yes | SCHEDULED, DEADLINE, CLOSED |
| Timestamps | Yes | Active, inactive, times, ranges, repeaters, warnings |
| Property drawers | Yes | `:PROPERTIES:` to `:END:` |
| Links | Yes | `[[target]]` and `[[target][description]]` |
| Emphasis, lists, code blocks | In the editor | See [body-model.md](body-model.md) |
| Tables, other drawers | Kept as written | |

Anything else stays exactly as it was and is visible in the Source panel. Parse
diagnostics report malformed timestamps, unfinished property drawers and changed
line endings.

```
<YYYY-MM-DD Www[ HH:MM[-HH:MM]][ +Nx][ -Nx]>
[YYYY-MM-DD Www[ HH:MM[-HH:MM]][ +Nx][ -Nx]]
<YYYY-MM-DD Www>--<YYYY-MM-DD Www>
```

`Www` is the English weekday; the date decides and a wrong weekday is ignored.
Repeaters are `+`, `++` and `.+`, warnings `-` and `--`, units hour, day, week,
month and year. Timestamps have no time zone, as in org: 09:30 stays 09:30
wherever you are.

## Pages

`crates/store` keeps the desktop app's pages in one SQLite file,
`local.sqlite3`. Until the device is paired that file is the only copy.

- A page is known by its id, never by its title. The title comes from the text
  (`#+TITLE:`, else the first heading), so renaming a page edits its text.
- A journal day is the page with that date; there is at most one. Each device
  gives it an id of its own, and paired devices match days by date.
- Agenda, search and links are answered from an index that SQLite triggers mark
  as out of date and the next question brings up to date.
- Links to a page are worked out when asked, so a page that arrives later or is
  renamed leaves nothing stale.

Other files are written to a temporary name, flushed and renamed, so a crash
leaves the old file or the new one, never half of one.

The interface uses pages through one TypeScript interface, described in
[pages-seam.md](pages-seam.md).

## Sync

`crates/p2p` holds the *hub*: this device's node, its synced notes with their
history, and the list of paired devices. `crates/app/src/space.ts` carries changes
between the page store and the hub, and `live.ts` does so for the page that is
open. The design and what it protects are in [sync.md](sync.md).

## The webview

`tauri.conf.json` sets a content security policy: scripts come from the app
itself, plus `wasm-unsafe-eval` for the org module, and the page may connect only
to the app. The desktop app makes no network connection until you open the Live panel;
once you have paired a device or shared a page, it connects at every start.

## Known gaps

- Tables and drawers are kept but cannot be edited as such.
- Regions and indentation in unusual places are recognised line by line and can
  be misread; the text is kept either way.
