# Pages seam: how the interface reaches pages

The seam between the interface and page storage is `crates/app/src/pages.ts`.
Everything here reads and writes this device's own pages. Carrying them to other
devices is the job of `space.ts`; see [sync.md](sync.md).

## Use it

```ts
import { pagesApi } from "./pages";

const pages = pagesApi();
const rows = await pages.listPages();          // PageSummary[], newest edit first
const doc = await pages.openPage(rows[0].noteId); // PageDoc | null
await pages.savePage(doc.noteId, newSource);
```

`pagesApi()` picks the implementation for you:

| Runtime | Implementation | State |
| --- | --- | --- |
| Tauri app (`__TAURI_INTERNALS__`) | `pages-tauri.ts` → the Rust commands in `src-tauri/src/pages.rs` | `local.sqlite3` in the app's data folder |
| Plain browser: `npm run dev`, `vite preview`, Playwright | `pages-memory.ts` | in the closure; gone on reload |

Never branch on the runtime in UI code. In a Playwright run, seed pages with
`setPagesApi(createMemoryPages([{ source: "#+TITLE: Alpha\n" }, …]))` before the
app renders. `setPagesApi(null)` resets.

## The calls

| Call | Returns | Notes |
| --- | --- | --- |
| `listPages()` | `PageSummary[]` | `title` is read from the text. |
| `openPage(noteId)` | `PageDoc \| null` | `null` for an id that is not here. `source` is the org text for the editor. |
| `savePage(noteId, source)` | `PageDoc` | Throws for an unknown id. |
| `createPage(source)` | `PageDoc` | Gets a new id. |
| `renamePage(noteId, title)` | `PageDoc` | Edits the `#+TITLE:` line; the returned `source` has it. |
| `deletePage(noteId)` | | Deleting an unknown id is not an error. |
| `journalPage(date)` | `PageDoc \| null` | `date` is `YYYY-MM-DD`. `null` until the day is first saved: show `#+TITLE: <date>` from memory. |
| `createJournal(date, source)` | `PageDoc` | Makes the day's page. A day that has one already is returned unchanged; edit it with `savePage`. |
| `agenda({from?, to?, today?, includeClosed?, collapse?, limit?})` | `AgendaItem[]` | Scheduled and deadline entries and dates written in a heading's title or text, inclusive dates. `today` is the local calendar day that places repeaters; `collapse` returns a repeating item once at its next occurrence. |
| `openTodos(limit?, today?)` | `AgendaItem[]` | Open to-do headings; an item with no date has `date: ""`. A repeating item reports its next occurrence. |
| `recentlyDone(limit?)` | `AgendaItem[]` | DONE headings, newest `CLOSED:` first. Cancelled headings never appear. |
| `search(query, limit?)` | `SearchHit[]` | Each word is a prefix match; the query is never read as syntax. |
| `backlinks(noteId)` | `Backlink[]` | Pages and headings that link to the page. |
| `resolveLink(target)` | `LinkResolution` | `target` is the text inside `[[ ]]` before `][`: `id:<uuid>`, `Some Page`, `https://…`. Result is `{kind: "page"}`, `{kind: "missing"}` (the app makes the page, see `doc/links.ts`) or `{kind: "notAPage"}`. |

## What to expect

- **Errors are strings** (Tauri rejects with a message). Bad dates throw `not a
  date (expected YYYY-MM-DD)`.
- **The in-memory adapter is a stand-in.** It reads just enough org to answer
  the fixture cases (`* TODO`, `SCHEDULED:`/`DEADLINE:` with repeaters,
  `CLOSED:`, `[[id:…]]`). It does not model `ambiguous` links or
  ranking. Do not hand-verify subtle index behaviour in the browser; the Rust
  tests in `crates/store/tests/pages.rs` cover it.
- **Agenda rows.** An `AgendaItem` carries the heading's `state` (open, done or
  cancelled), the date it is grouped under, the timestamp's `repeat` text, and
  its `closedDate`/`closedTime`. A heading with both a scheduled and a deadline
  stamp appears once per date; the views merge them into one row and use the
  earlier date for the group. Repeaters are expanded from `today` (or an
  explicit `from`), so an old anchor never shows as overdue.
- **Dates in the text** (`<2026-12-20 Sun>`, `kind: "timestamp"`) follow org: only
  active ones, under a heading, not in code. They say when something happens, so
  they are never overdue, and they are listed whether or not their heading is
  done. A range is listed on each of its days. `stamp` tells
  several dates of one heading apart.

## Where things live

- Rust logic and tests: `crates/store` (no Tauri needed).
- Tauri commands (one-line forwards): `crates/app/src-tauri/src/pages.rs`.
- Types and API: `pages.ts`. Adapter contract test: `npm run test:pages`.

## Journal and backup

- The shell opens **today's journal** at launch. `journalPage(date)` is `null`
  until the day is first saved, so the editor shows `#+TITLE: <date>` as an
  unsaved draft. The first edit calls `createJournal(date, source)`, which
  makes the page. Opening a day alone creates nothing. When the day's page
  arrives from another device or an import while its draft is on screen, the
  page takes the draft's place and what was typed is added at its end.
- **Export this page**, in the page menu, writes the page's own text as one
  `.org` file, through the same save panel.
- **Export everything** is a UI action, not a seam method: it reads
  `listPages()` and one `openPage(id)` per page, then writes one zip. Ordinary
  pages go under their `#+FOLDER:` directory as `<title-slug>.org`; journal days go under
  `journal/YYYY/YYYY-MM-DD.org`. The desktop shell asks for a destination with
  the system save panel and writes atomically; the browser preview builds the
  same zip in memory and downloads it. The Rust archive writer and its path
  validation live in `crates/store/src/export.rs`.

## Import from an export zip

Settings → Backup → **Import from export zip** reads a zip made by Export
everything. It is a UI action over the seam (`crates/app/src/import.ts`), with
no Rust command: the webview reads the zip (stored or deflated entries, CRC
checked, size limits) and uses `listPages`, `openPage`, `journalPage`,
`createPage` and `createJournal`.

- **Dry run first.** Choosing a file only plans: the preview lists what would be
  added, what is already here, what is kept as it is, and what is skipped.
  Nothing is written until the user presses Import.
- **Never overwrites.** Only `new` items are written. A page whose title and
  `#+FOLDER:` match an existing page but whose text differs is kept as it is and
  reported; so is a journal day that already has different text. Before each
  journal write the day is checked again, and `createJournal` leaves an existing
  day alone.
- **Idempotent.** A page counts as already present when an existing page with
  the same title and folder has the same text (line endings and trailing
  whitespace ignored). Importing the same zip twice adds nothing the second time.
- Journal days come from `journal/YYYY/YYYY-MM-DD.org`; every other `.org` file
  is a page whose folder is its `#+FOLDER:` line. Other files, `__MACOSX` and
  dotfiles are ignored; unsafe paths, empty files and non-UTF-8 files are skipped.
- Limitation: two different pages that share a title and folder cannot both be
  imported when one of them is already here; the second is reported
  as kept-as-is rather than duplicated.
