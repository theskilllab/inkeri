// The webview's door to pages: list, journal, agenda, search, links.
//
// `pagesApi()` is the only thing UI code imports. In the desktop app it calls
// the Tauri commands in `src-tauri/src/pages.rs`; in a plain browser (Vite
// preview, Playwright) the Tauri bridge does not exist, so it returns the
// small in-memory adapter from `pages-memory.ts`. Both obey the same
// `PagesApi`, so UI code never checks which one it has.
//
// Everything here is this device's own pages. Carrying them to other devices is
// the job of `space.ts`. See `docs/pages-seam.md` for the contract.

import { createMemoryPages, type MemoryPageSeed } from "./pages-memory";
import { createTauriPages } from "./pages-tauri";

/** `YYYY-MM-DD`. Journal days and agenda ranges are plain calendar dates. */
export type IsoDate = string;

export type PageKind = "page" | "journal";

/** One row of the page list, most recently edited first. */
export interface PageSummary {
  noteId: string;
  /** Read from the text. */
  title: string;
  folder: string | null;
  kind: PageKind;
  journalDate: IsoDate | null;
  /** Unix seconds. */
  updatedAt: number;
  createdAt: number;
}

/** One page with its text, as the editor needs it. */
export interface PageDoc {
  noteId: string;
  title: string;
  /** The org source the editor shows. */
  source: string;
  updatedAt: number;
}

export interface AgendaItem {
  noteId: string;
  noteTitle: string;
  /** Position of the heading in its page; pass it back to the editor to scroll. */
  headingPos: number;
  level: number;
  title: string;
  keyword: string | null;
  tags: string[];
  /** `open`, `done` or `cancelled`; `null` for a plain heading with a date. */
  state: "open" | "done" | "cancelled" | null;
  /** `timestamp` is a date written in the heading's title or text. */
  kind: "scheduled" | "deadline" | "closed" | "timestamp";
  /** Which of the heading's written dates a `timestamp` is. */
  stamp: number | null;
  /** The occurrence this row belongs to; empty for an unscheduled to-do. */
  date: IsoDate | "";
  /** `HH:MM`, when the timestamp has a time. */
  time: string | null;
  /** The timestamp's repeater (`+1w`), when it repeats. */
  repeat: string | null;
  /** The `CLOSED:` day, when the heading has one. */
  closedDate: IsoDate | null;
  closedTime: string | null;
}

export interface SearchHit {
  noteId: string;
  pageTitle: string;
  /** Absent when the hit is the page itself (title or preamble). */
  headingPos: number | null;
  headingTitle: string | null;
  snippet: string;
}

export interface Backlink {
  noteId: string;
  pageTitle: string;
  headingPos: number | null;
  headingTitle: string | null;
  description: string | null;
}

export type LinkResolution =
  | { kind: "page"; noteId: string; headingPos: number | null; ambiguous: boolean }
  /** Show as a "missing page"; offer to create it. */
  | { kind: "missing" }
  /** `file:`, `http:`, in-file targets: not a page link. */
  | { kind: "notAPage" };

export interface AgendaQuery {
  /** Inclusive; leave out for no lower bound. */
  from?: IsoDate;
  /** Inclusive; leave out for no upper bound. */
  to?: IsoDate;
  /**
   * The device-local today. Repeaters start at their first occurrence on or
   * after this day, so an old anchor never shows as overdue.
   */
  today?: IsoDate;
  includeClosed?: boolean;
  /**
   * Report a repeating item once, at its next occurrence. The agenda views use
   * this so a task that repeats daily is one row, not hundreds.
   */
  collapse?: boolean;
  limit?: number;
}

export interface PagesApi {
  /** Every page on this device. */
  listPages(): Promise<PageSummary[]>;
  /** `null` for an id that is not a page here. */
  openPage(noteId: string): Promise<PageDoc | null>;
  /** `null` until that day is first saved; show the journal template until then. */
  journalPage(date: IsoDate): Promise<PageDoc | null>;
  /**
   * Makes the day's page. A day that has one already is returned as it is:
   * another device or an import may have made it since the caller looked.
   */
  createJournal(date: IsoDate, source: string): Promise<PageDoc>;
  savePage(noteId: string, source: string): Promise<PageDoc>;
  /** Makes a page with an id of its own. */
  createPage(source: string): Promise<PageDoc>;
  /** Edits the page's `#+TITLE:` line. */
  renamePage(noteId: string, title: string): Promise<PageDoc>;
  /** Removes the page from this device. Deleting an unknown id is not an error. */
  deletePage(noteId: string): Promise<void>;
  agenda(query?: AgendaQuery): Promise<AgendaItem[]>;
  openTodos(limit?: number, today?: IsoDate): Promise<AgendaItem[]>;
  /** DONE headings, newest `CLOSED:` first. Cancelled headings never appear. */
  recentlyDone(limit?: number): Promise<AgendaItem[]>;
  search(query: string, limit?: number): Promise<SearchHit[]>;
  backlinks(noteId: string): Promise<Backlink[]>;
  /**
   * `target` is the link target as written: `id:<uuid>`, `Some Page`,
   * `https://…`. Not the surrounding `[[ ]]`.
   */
  resolveLink(target: string): Promise<LinkResolution>;
}

let current: PagesApi | null = null;

/**
 * The browser preview has no durable page store, so main.ts mirrors the open
 * note to `localStorage`. Seed the memory adapter with that note when it was a
 * journal day, otherwise a reload would reopen an empty draft and reclassify
 * the saved text as an ordinary page.
 */
function browserSeeds(): MemoryPageSeed[] {
  const source = window.localStorage.getItem("inkeri:note");
  const date = window.localStorage.getItem("inkeri:journal");
  if (!source || !date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return [];
  return [{ journalDate: date, source }];
}

/** The pages API for this runtime: Tauri in the app, in-memory in a browser. */
export function pagesApi(): PagesApi {
  current ??=
    "__TAURI_INTERNALS__" in globalThis
      ? createTauriPages(async (command, args) => {
          const { invoke } = await import("@tauri-apps/api/core");
          return invoke(command, args);
        })
      : createMemoryPages(browserSeeds());
  return current;
}

/** Replace the API, e.g. with a seeded `createMemoryPages(...)` in a Playwright run. */
export function setPagesApi(api: PagesApi | null): void {
  current = api;
}
