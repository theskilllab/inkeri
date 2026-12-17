// In-memory `PagesApi` for the browser preview and Playwright, where the Tauri
// bridge does not exist.
//
// It is a stand-in, not a second implementation of the index: it follows the
// shapes and the edge cases the UI depends on (empty before any page, `null`
// for an unsaved journal day, derived titles, `missing` links) and reads just
// enough org to answer agenda, search and backlinks for small fixtures. The
// Rust code in `crates/store` is the reference for anything subtler: ambiguity,
// repeaters, search ranking. State lives in the closure and is
// gone on reload.

import type {
  AgendaItem,
  AgendaQuery,
  Backlink,
  IsoDate,
  LinkResolution,
  PageDoc,
  PageSummary,
  PagesApi,
  SearchHit,
} from "./pages";

export interface MemoryPageSeed {
  noteId?: string;
  source: string;
  /** Unix seconds; defaults to the time of seeding. */
  updatedAt?: number;
  journalDate?: IsoDate;
}

interface Stored {
  noteId: string;
  source: string;
  updatedAt: number;
  createdAt: number;
  journalDate: IsoDate | null;
}

const UNTITLED = "Untitled";
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function titleOf(source: string): string {
  for (const line of source.split("\n")) {
    const match = /^\s*#\+title:\s*(.*)$/i.exec(line);
    if (match && match[1].trim()) return match[1].trim();
  }
  const heading = /^\*+\s+(?:[A-Z]{3,}\s+)?(.+)$/m.exec(source);
  return heading ? heading[1].trim() : UNTITLED;
}

function setTitle(source: string, title: string): string {
  const clean = title.replace(/\s*\n\s*/g, " ").trim();
  const line = `#+TITLE: ${clean}`;
  if (/^\s*#\+title:/im.test(source)) {
    return source.replace(/^\s*#\+title:.*$/im, line);
  }
  return `${line}\n${source}`;
}

function checkDate(date: string): IsoDate {
  if (!DATE.test(date) || Number.isNaN(Date.parse(date))) {
    throw `not a date (expected YYYY-MM-DD): '${date}'`;
  }
  return date;
}

interface Stamp {
  date: IsoDate;
  time: string | null;
  repeat: string | null;
}

interface WrittenDate extends Stamp {
  /** The last day of a range. */
  end: IsoDate | null;
}

interface Heading {
  pos: number;
  level: number;
  keyword: string | null;
  title: string;
  tags: string[];
  scheduled: Stamp | null;
  deadline: Stamp | null;
  closed: Stamp | null;
  /** Dates in the title and the text. */
  dates: WrittenDate[];
  line: string;
}

const OPEN_KEYWORDS = new Set(["TODO", "NEXT", "WAIT", "WAITING"]);
const DONE_KEYWORDS = new Set(["DONE"]);
const CANCELLED_KEYWORDS = new Set(["CANCELLED"]);

const ACTIVE =
  /<(\d{4}-\d{2}-\d{2})(?:\s+\p{L}+)?(?:\s+(\d{2}:\d{2})(?:-\d{2}:\d{2})?)?(?:\s+([.+]?\+\d+[hdwmy]))?>(?:--<(\d{4}-\d{2}-\d{2})[^>\n]*>)?/gu;

function datesIn(text: string): WrittenDate[] {
  return [...text.matchAll(ACTIVE)].map((match) => ({
    date: match[1],
    time: match[2] ?? null,
    repeat: match[3] ?? null,
    end: match[4] ?? null,
  }));
}

function headingsOf(source: string): Heading[] {
  const lines = source.split("\n");
  const found: Heading[] = [];
  lines.forEach((line, index) => {
    if (found.length > 0 && !/^\*+\s/.test(line) && !/^\s*(?:SCHEDULED|DEADLINE|CLOSED):/.test(line)) {
      found[found.length - 1].dates.push(...datesIn(line));
    }
    const match = /^(\*+)\s+(?:(TODO|NEXT|WAIT|WAITING|DONE|CANCELLED)\s+)?(.*?)(?:\s+:([\w@:]+):)?\s*$/.exec(line);
    if (!match) return;
    const planning = lines[index + 1] ?? "";
    const stamp = (label: string): Stamp | null => {
      const at = new RegExp(
        `${label}:\\s*[<\\[](\\d{4}-\\d{2}-\\d{2})(?:\\s+\\w+)?(?:\\s+(\\d{2}:\\d{2}))?(?:\\s+([.+]?\\+\\d+[hdwmy]))?`,
      ).exec(planning);
      return at ? { date: at[1], time: at[2] ?? null, repeat: at[3] ?? null } : null;
    };
    found.push({
      // Ordinal heading number, the index the editor and the Rust bridge use.
      pos: found.length,
      level: match[1].length,
      keyword: match[2] ?? null,
      title: match[3],
      tags: match[4] ? match[4].split(":").filter(Boolean) : [],
      scheduled: stamp("SCHEDULED"),
      deadline: stamp("DEADLINE"),
      closed: stamp("CLOSED"),
      dates: datesIn(match[3]),
      line,
    });
  });
  return found;
}

interface Repeat {
  value: number;
  unit: "h" | "d" | "w" | "m" | "y";
}

function parseRepeat(text: string | null): Repeat | null {
  if (!text) return null;
  const match = /^[.+]?\+(\d+)([hdwmy])$/.exec(text);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  return { value, unit: match[2] as Repeat["unit"] };
}

function dayNumber(iso: IsoDate): number {
  const [year, month, day] = iso.split("-").map(Number);
  return Date.UTC(year, month - 1, day) / 86_400_000;
}

function isoFromDay(days: number): IsoDate {
  const value = new Date(days * 86_400_000);
  return `${String(value.getUTCFullYear()).padStart(4, "0")}-${String(
    value.getUTCMonth() + 1,
  ).padStart(2, "0")}-${String(value.getUTCDate()).padStart(2, "0")}`;
}

function addDays(iso: IsoDate, days: number): IsoDate {
  return isoFromDay(dayNumber(iso) + days);
}

function addMonths(iso: IsoDate, months: number): IsoDate {
  const [year, month, day] = iso.split("-").map(Number);
  const total = year * 12 + (month - 1) + months;
  const nextYear = Math.floor(total / 12);
  const nextMonth = total - nextYear * 12 + 1;
  const last = new Date(Date.UTC(nextYear, nextMonth, 0)).getUTCDate();
  return `${String(nextYear).padStart(4, "0")}-${String(nextMonth).padStart(2, "0")}-${String(
    Math.min(day, last),
  ).padStart(2, "0")}`;
}

function nthOccurrence(base: IsoDate, repeat: Repeat, n: number): IsoDate | null {
  const steps = repeat.value * n;
  switch (repeat.unit) {
    case "h":
      return null;
    case "d":
      return addDays(base, steps);
    case "w":
      return addDays(base, steps * 7);
    case "m":
      return addMonths(base, steps);
    case "y":
      return addMonths(base, steps * 12);
  }
}

function stepDays(repeat: Repeat): number {
  switch (repeat.unit) {
    case "h":
      return 1;
    case "d":
      return repeat.value;
    case "w":
      return repeat.value * 7;
    case "m":
      return repeat.value * 30;
    case "y":
      return repeat.value * 365;
  }
}

function firstOnOrAfter(
  base: IsoDate,
  repeat: Repeat,
  from: IsoDate,
): IsoDate | null {
  if (repeat.unit === "h") return base >= from ? base : null;
  const delta = dayNumber(from) - dayNumber(base);
  let guess = delta <= 0 ? 0 : Math.max(0, Math.floor(delta / stepDays(repeat)) - 2);
  for (let attempts = 0; attempts < 10_000; attempts += 1) {
    const date = nthOccurrence(base, repeat, guess);
    if (!date) return null;
    if (date >= from) return date;
    guess += 1;
  }
  return null;
}

function stampDates(
  stamp: Stamp,
  from: IsoDate | null,
  reference: IsoDate | null,
  to: IsoDate | null,
  cap: number,
): IsoDate[] {
  const repeat = parseRepeat(stamp.repeat);
  if (!repeat || repeat.unit === "h") {
    if ((from && stamp.date < from) || (to && stamp.date > to)) return [];
    return [stamp.date];
  }
  let date = firstOnOrAfter(stamp.date, repeat, reference ?? stamp.date);
  if (!date) return [];
  const dates: IsoDate[] = [];
  while (dates.length < cap && (!to || date <= to)) {
    dates.push(date);
    const next = firstOnOrAfter(stamp.date, repeat, addDays(date, 1));
    if (!next || next <= date) break;
    date = next;
  }
  return dates;
}

function stateOf(keyword: string | null): AgendaItem["state"] {
  if (!keyword) return null;
  if (DONE_KEYWORDS.has(keyword)) return "done";
  if (CANCELLED_KEYWORDS.has(keyword)) return "cancelled";
  if (OPEN_KEYWORDS.has(keyword)) return "open";
  return null;
}

export function createMemoryPages(seed: MemoryPageSeed[] = []): PagesApi {
  const pages = new Map<string, Stored>();
  const now = () => Math.floor(Date.now() / 1000);
  // Random, as in the desktop store: an id from an earlier session must
  // never name a different page in this one (sync remembers ids).
  const mint = () => crypto.randomUUID();
  const journalId = (date: IsoDate) => `journal-${date}`;

  const add = (page: MemoryPageSeed): Stored => {
    const at = page.updatedAt ?? now();
    const stored: Stored = {
      noteId: page.noteId ?? (page.journalDate ? journalId(page.journalDate) : mint()),
      source: page.source,
      updatedAt: at,
      createdAt: at,
      journalDate: page.journalDate ?? null,
    };
    pages.set(stored.noteId, stored);
    return stored;
  };
  seed.forEach(add);

  const doc = (page: Stored): PageDoc => ({
    noteId: page.noteId,
    title: titleOf(page.source),
    source: page.source,
    updatedAt: page.updatedAt,
  });
  const require = (noteId: string): Stored => {
    const page = pages.get(noteId);
    if (!page) throw `note not found: ${noteId}`;
    return page;
  };
  const edit = (page: Stored, source: string): PageDoc => {
    page.source = source;
    page.updatedAt = Math.max(now(), page.updatedAt + 1);
    return doc(page);
  };
  const all = () => [...pages.values()];

  const agendaItem = (
    page: Stored,
    heading: Heading,
    kind: AgendaItem["kind"],
    date: IsoDate | "",
  ): AgendaItem => {
    const stamp =
      kind === "scheduled" ? heading.scheduled : kind === "deadline" ? heading.deadline : null;
    return {
      noteId: page.noteId,
      noteTitle: titleOf(page.source),
      headingPos: heading.pos,
      level: heading.level,
      title: heading.title,
      keyword: heading.keyword,
      tags: heading.tags,
      state: stateOf(heading.keyword),
      kind,
      stamp: null,
      date,
      time: stamp?.time ?? null,
      repeat: stamp?.repeat ?? null,
      closedDate: heading.closed?.date ?? null,
      closedTime: heading.closed?.time ?? null,
    };
  };

  return {
    async listPages(): Promise<PageSummary[]> {
      return all()
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((page) => ({
          noteId: page.noteId,
          title: titleOf(page.source),
          folder: /^#\+folder:\s*(.+)$/im.exec(page.source)?.[1].trim() ?? null,
          kind: page.journalDate ? "journal" : "page",
          journalDate: page.journalDate,
          updatedAt: page.updatedAt,
          createdAt: page.createdAt,
        }));
    },

    async openPage(noteId) {
      const page = pages.get(noteId);
      return page ? doc(page) : null;
    },

    async journalPage(date) {
      const page = pages.get(journalId(checkDate(date)));
      return page ? doc(page) : null;
    },

    async createJournal(date, source) {
      checkDate(date);
      const existing = pages.get(journalId(date));
      if (existing) return doc(existing);
      return doc(add({ journalDate: date, source }));
    },

    async savePage(noteId, source) {
      return edit(require(noteId), source);
    },

    async createPage(source) {
      return doc(add({ source }));
    },

    async renamePage(noteId, title) {
      const page = require(noteId);
      return edit(page, setTitle(page.source, title));
    },

    async deletePage(noteId) {
      pages.delete(noteId);
    },

    async agenda(query: AgendaQuery = {}) {
      const from = query.from ? checkDate(query.from) : null;
      const to = query.to ? checkDate(query.to) : null;
      const today = query.today ? checkDate(query.today) : null;
      const limit = query.limit ?? 500;
      const start = from ?? today;
      const items: AgendaItem[] = [];
      for (const page of all()) {
        for (const heading of headingsOf(page.source)) {
          const state = stateOf(heading.keyword);
          const closed = state === "done" || state === "cancelled";
          for (const kind of ["scheduled", "deadline"] as const) {
            if (closed && !query.includeClosed) continue;
            const stamp = kind === "scheduled" ? heading.scheduled : heading.deadline;
            if (!stamp) continue;
            const dates = stampDates(stamp, from, start, to, query.collapse ? 1 : limit);
            for (const date of dates) {
              items.push(agendaItem(page, heading, kind, date));
            }
          }
          // When something happens, not a task: never overdue, and still there
          // when its heading is done.
          heading.dates.forEach((stamp, index) => {
            const cap = query.collapse ? 1 : limit;
            const days: IsoDate[] = [];
            if (stamp.end) {
              let day = start && start > stamp.date ? start : stamp.date;
              while (day <= stamp.end && (!to || day <= to) && days.length < cap) {
                days.push(day);
                day = addDays(day, 1);
              }
            } else {
              days.push(...stampDates(stamp, start, start, to, cap));
            }
            for (const date of days) {
              const { time, repeat } = stamp;
              items.push({ ...agendaItem(page, heading, "timestamp", date), stamp: index, time, repeat });
            }
          });
        }
      }
      items.sort(
        (a, b) =>
          a.date.localeCompare(b.date) ||
          (a.time ?? "").localeCompare(b.time ?? "") ||
          a.noteTitle.localeCompare(b.noteTitle) ||
          a.headingPos - b.headingPos ||
          a.kind.localeCompare(b.kind),
      );
      return items.slice(0, limit);
    },

    async openTodos(limit, today) {
      const reference = today ? checkDate(today) : null;
      const items: AgendaItem[] = [];
      for (const page of all()) {
        for (const heading of headingsOf(page.source)) {
          if (stateOf(heading.keyword) !== "open") continue;
          const next = (stamp: Stamp | null): IsoDate | null => {
            if (!stamp) return null;
            if (!parseRepeat(stamp.repeat) || !reference) return stamp.date;
            return stampDates(stamp, null, reference, null, 1)[0] ?? null;
          };
          const scheduled = next(heading.scheduled);
          const deadline = next(heading.deadline);
          const kind = scheduled ? "scheduled" : deadline ? "deadline" : "scheduled";
          items.push(agendaItem(page, heading, kind, scheduled ?? deadline ?? ""));
        }
      }
      const rank = (item: AgendaItem) =>
        item.kind === "scheduled" ? 0 : item.kind === "deadline" ? 1 : 2;
      items.sort(
        (a, b) =>
          Number(a.date === "") - Number(b.date === "") ||
          rank(a) - rank(b) ||
          a.date.localeCompare(b.date) ||
          (a.time ?? "").localeCompare(b.time ?? "") ||
          a.noteTitle.localeCompare(b.noteTitle) ||
          a.headingPos - b.headingPos,
      );
      return items.slice(0, limit ?? 500);
    },

    async recentlyDone(limit) {
      const items: AgendaItem[] = [];
      for (const page of all()) {
        for (const heading of headingsOf(page.source)) {
          if (stateOf(heading.keyword) !== "done") continue;
          const kind = heading.scheduled
            ? "scheduled"
            : heading.deadline
              ? "deadline"
              : "closed";
          const date =
            heading.scheduled?.date ??
            heading.deadline?.date ??
            heading.closed?.date ??
            "";
          items.push(agendaItem(page, heading, kind, date));
        }
      }
      items.sort(
        (a, b) =>
          (a.closedDate ?? "").localeCompare(b.closedDate ?? "") * -1 ||
          (a.closedTime ?? "").localeCompare(b.closedTime ?? "") * -1 ||
          a.noteTitle.localeCompare(b.noteTitle) ||
          a.headingPos - b.headingPos,
      );
      return items.slice(0, limit ?? 500);
    },

    async search(query, limit) {
      const words = query.toLowerCase().split(/\s+/).filter(Boolean);
      if (words.length === 0) return [];
      const hits: SearchHit[] = [];
      for (const page of all()) {
        const headings = headingsOf(page.source);
        const lines = page.source.split("\n");
        const matches = (text: string) => {
          const tokens = text.toLowerCase().split(/[^\p{L}\p{N}]+/u);
          return words.every((word) => tokens.some((token) => token.startsWith(word)));
        };
        const pageTitle = titleOf(page.source);
        if (matches(pageTitle)) {
          hits.push({ noteId: page.noteId, pageTitle, headingPos: null, headingTitle: null, snippet: pageTitle });
          continue;
        }
        for (const heading of headings) {
          if (matches(heading.title)) {
            hits.push({
              noteId: page.noteId,
              pageTitle,
              headingPos: heading.pos,
              headingTitle: heading.title,
              snippet: heading.title,
            });
          }
        }
        const body = lines.find((line) => !/^\*/.test(line) && !/^#\+/.test(line) && matches(line));
        if (body && !headings.some((heading) => matches(heading.title))) {
          hits.push({ noteId: page.noteId, pageTitle, headingPos: null, headingTitle: null, snippet: body.trim() });
        }
      }
      return hits.slice(0, limit ?? 50);
    },

    async backlinks(noteId) {
      const links: Backlink[] = [];
      const target = all().find((page) => page.noteId === noteId);
      if (!target) return links;
      // By id or by title, as in `resolveLink`.
      const names = [`id:${noteId}`, titleOf(target.source)].map((name) => name.toLowerCase());
      for (const page of all()) {
        if (page.noteId === noteId) continue;
        const match = [...page.source.matchAll(/\[\[([^\]]+)\](?:\[([^\]]*)\])?\]/g)].find((link) =>
          names.includes(link[1].trim().toLowerCase()),
        );
        if (!match) continue;
        const before = page.source.slice(0, match.index);
        const heading = headingsOf(before).at(-1) ?? null;
        links.push({
          noteId: page.noteId,
          pageTitle: titleOf(page.source),
          headingPos: heading?.pos ?? null,
          headingTitle: heading?.title ?? null,
          description: match[2] ?? null,
        });
      }
      return links;
    },

    async resolveLink(target): Promise<LinkResolution> {
      const text = target.trim();
      if (/^id:/i.test(text)) {
        const id = text.slice(3).trim().toLowerCase();
        const page = all().find((candidate) => candidate.noteId.toLowerCase() === id);
        return page
          ? { kind: "page", noteId: page.noteId, headingPos: null, ambiguous: false }
          : { kind: "missing" };
      }
      if (/^[*#]/.test(text) || /^[a-z][a-z0-9+.-]*:/i.test(text)) return { kind: "notAPage" };
      const matches = all().filter(
        (page) => titleOf(page.source).toLowerCase() === text.toLowerCase(),
      );
      if (matches.length === 0) return { kind: "missing" };
      matches.sort((a, b) => a.createdAt - b.createdAt);
      return {
        kind: "page",
        noteId: matches[0].noteId,
        headingPos: null,
        ambiguous: matches.length > 1,
      };
    },
  };
}
