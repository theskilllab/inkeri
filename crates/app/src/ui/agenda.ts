// Agenda views: the sidebar groups and the full Agenda page.
//
// Everything comes from the local derived index through `PagesApi`, so both
// views work offline and show an edit at once. This module only groups, filters
// and draws; opening a page and checking an item off belong to the shell.

import type { PageSummary, AgendaItem, PagesApi } from "../pages";
import {
  addDays,
  dateChips,
  daysBetween,
  fullDateLabel,
  relativeDateLabel,
  repeatText,
  shortDateLabel,
  titleWithoutDates,
} from "../dates";
import { create } from "./dom";
import { icon, type IconName } from "./icons";

export type AgendaStatus = "TODO" | "NEXT" | "WAIT" | "Done";

interface AgendaRowModel {
  key: string;
  noteId: string;
  noteTitle: string;
  headingPos: number;
  title: string;
  keyword: string | null;
  state: AgendaItem["state"];
  date: string;
  time: string | null;
  scheduled: AgendaItem | null;
  deadline: AgendaItem | null;
  /** A date in the heading's text; such a row has no other dates. */
  written: AgendaItem | null;
  closedDate: string | null;
  closedTime: string | null;
  repeat: string | null;
}

interface AgendaCounts {
  overdue: number;
  today: number;
  week: number;
}

interface Groups {
  overdue: AgendaRowModel[];
  today: AgendaRowModel[];
  week: AgendaRowModel[];
  later: AgendaRowModel[];
  unscheduled: AgendaRowModel[];
  done: AgendaRowModel[];
}

export interface AgendaActions {
  today(): string;
  openItem(item: AgendaItem): void;
  setDone(item: AgendaItem, done: boolean): Promise<void>;
  openFullView(): void;
  /** How many rows the sidebar has room for. */
  sidebarRoom(): number;
}

export interface AgendaController {
  /** Reload the three local queries and redraw both views. */
  refresh(): Promise<void>;
  /** Redraw the current view from the last result. */
  render(): void;
  open(): void;
  close(): void;
  isOpen(): boolean;
  /** For the sidebar "Full view" button's `aria-current`. */
  isFullView(): boolean;
}

const DONE_LIMIT = 8;

function keyOf(item: AgendaItem): string {
  const heading = `${item.noteId}:${item.headingPos}`;
  // A heading can have many dates in its text, each with a row of its own.
  return item.kind === "timestamp" ? `${heading}:${item.stamp}` : heading;
}

function statusOf(keyword: string | null): AgendaStatus | null {
  switch (keyword) {
    case "TODO":
      return "TODO";
    case "NEXT":
      return "NEXT";
    case "WAIT":
    case "WAITING":
      return "WAIT";
    case "DONE":
      return "Done";
    default:
      return null;
  }
}

function byDate(left: AgendaRowModel, right: AgendaRowModel): number {
  return (
    left.date.localeCompare(right.date) ||
    (left.time ?? "").localeCompare(right.time ?? "") ||
    left.noteTitle.localeCompare(right.noteTitle) ||
    left.headingPos - right.headingPos
  );
}

function isOpen(item: { state: string | null }): boolean {
  return item.state === "open" || item.state === null;
}

function mergeRows(items: AgendaItem[], done = false): AgendaRowModel[] {
  const rows = new Map<string, AgendaRowModel>();
  for (const item of items) {
    const key = keyOf(item);
    let row = rows.get(key);
    if (!row) {
      row = {
        key,
        noteId: item.noteId,
        noteTitle: item.noteTitle,
        headingPos: item.headingPos,
        title: item.title,
        keyword: item.keyword,
        state: item.state,
        date: item.date,
        time: item.time,
        scheduled: null,
        deadline: null,
        written: item.kind === "timestamp" ? item : null,
        closedDate: item.closedDate,
        closedTime: item.closedTime,
        repeat: item.repeat,
      };
      rows.set(key, row);
    }
    if (item.date) {
      if (item.kind === "scheduled" && (!row.scheduled || item.date < row.scheduled.date)) {
        row.scheduled = item;
      } else if (item.kind === "deadline" && (!row.deadline || item.date < row.deadline.date)) {
        row.deadline = item;
      }
    }
    if (item.closedDate && (!row.closedDate || item.closedDate > row.closedDate)) {
      row.closedDate = item.closedDate;
      row.closedTime = item.closedTime;
    }
    if (!row.repeat && item.repeat) row.repeat = item.repeat;
    if (!row.keyword && item.keyword) row.keyword = item.keyword;
    if (!row.state && item.state) row.state = item.state;
  }
  for (const row of rows.values()) {
    const dates = [row.scheduled?.date, row.deadline?.date].filter(Boolean) as string[];
    if (dates.length > 0) {
      row.date = dates.reduce((earliest, value) => (value < earliest ? value : earliest));
      row.time = (row.scheduled?.date === row.date ? row.scheduled?.time : row.deadline?.time) ?? null;
    } else if (done && row.closedDate) {
      row.date = row.closedDate;
      row.time = row.closedTime;
    }
  }
  return [...rows.values()];
}

function repeatLabel(repeat: string | null): string | null {
  const text = repeatText(repeat);
  return text && `Repeats ${text}`;
}

function dueClass(row: AgendaRowModel, today: string): string {
  if (row.state === "done" || !row.date) return "";
  const offset = daysBetween(today, row.date);
  if (offset < 0) return "is-late";
  if (offset === 0) return "is-today";
  return "";
}

function dateChip(image: IconName, label: string, state: string, date: string): HTMLElement {
  const node = create("span", `agenda-chip${state ? ` is-${state}` : ""}`);
  node.append(icon(image), label);
  node.title = fullDateLabel(date);
  return node;
}

/** A heading's title without what is shown beside it or means nothing here. */
function rowTitle(row: AgendaRowModel): string {
  // A progress cookie only means something beside its list.
  return titleWithoutDates(row.title).replace(/\s*\[(\d*\/\d*|\d*%)\]/g, "") || "Untitled heading";
}

function rowChips(row: AgendaRowModel, today: string): HTMLElement[] {
  const chips: HTMLElement[] = [];
  const status = statusOf(row.keyword);
  if (row.keyword) {
    const state = status ? ` status-${status.toLowerCase()}` : "";
    chips.push(create("span", `agenda-chip keyword${state}`, row.keyword));
  }
  const scheduled = row.scheduled?.date ?? null;
  const deadline = row.deadline?.date ?? null;
  for (const { kind, label, state } of dateChips(scheduled, deadline, today, row.state === "done")) {
    const date = (kind === "scheduled" ? scheduled : deadline) as string;
    chips.push(dateChip(kind === "scheduled" ? "clock" : "flag", label, state, date));
  }
  if (row.written) {
    const { date, time } = row.written;
    const offset = daysBetween(today, date);
    const day = offset < 0 ? shortDateLabel(date) : relativeDateLabel(date, today);
    chips.push(dateChip("cal", time ? `${day} ${time}` : day, offset === 0 ? "today" : "", date));
  }
  return chips;
}

function pageLabel(row: AgendaRowModel, pages: PageSummary[]): string {
  const page = pages.find((candidate) => candidate.noteId === row.noteId);
  if (page?.kind === "journal" && page.journalDate) {
    return `Journal · ${shortDateLabel(page.journalDate)}`;
  }
  return row.noteTitle;
}

function anchorItem(row: AgendaRowModel): AgendaItem {
  return row.scheduled ?? row.deadline ?? row.written ?? {
    noteId: row.noteId,
    noteTitle: row.noteTitle,
    headingPos: row.headingPos,
    level: 1,
    title: row.title,
    keyword: row.keyword,
    tags: [],
    state: row.state,
    kind: "closed",
    stamp: null,
    date: row.date,
    time: row.time,
    repeat: row.repeat,
    closedDate: row.closedDate,
    closedTime: row.closedTime,
  };
}

export function createAgenda(options: {
  api: PagesApi;
  sidebar: HTMLElement;
  badge: HTMLElement;
  page: HTMLElement;
  actions: AgendaActions;
}): AgendaController {
  let open = false;
  let loading = false;
  let error: string | null = null;
  let generation = 0;
  let pages: PageSummary[] = [];
  let rows: AgendaRowModel[] = [];
  let doneRows: AgendaRowModel[] = [];
  let unscheduled: AgendaRowModel[] = [];
  let loadedOnce = false;
  const statuses = new Set<AgendaStatus>();
  let pageFilter = "all";
  let doneOpen = false;

  function group(today: string): Groups {
    const filtered = visible(today);
    const groups: Groups = {
      overdue: [],
      today: [],
      week: [],
      later: [],
      unscheduled: filtered.unscheduled,
      done: filtered.done,
    };
    for (const row of filtered.rows) {
      const offset = daysBetween(today, row.date);
      if (offset < 0) groups.overdue.push(row);
      else if (offset === 0) groups.today.push(row);
      else if (offset <= 7) groups.week.push(row);
      else groups.later.push(row);
    }
    for (const list of [groups.overdue, groups.today, groups.week, groups.later, groups.unscheduled]) {
      list.sort(byDate);
    }
    return groups;
  }

  function journalIds(): Set<string> {
    return new Set(pages.filter((page) => page.kind === "journal").map((page) => page.noteId));
  }

  function matches(row: AgendaRowModel): boolean {
    if (pageFilter !== "all") {
      const journals = journalIds();
      if (pageFilter === "journal") {
        if (!journals.has(row.noteId)) return false;
      } else if (row.noteId !== pageFilter) {
        return false;
      }
    }
    if (statuses.size === 0) return true;
    if (row.state === "done") return statuses.has("Done");
    const status = statusOf(row.keyword);
    return status !== null && statuses.has(status);
  }

  function visible(today: string): {
    rows: AgendaRowModel[];
    unscheduled: AgendaRowModel[];
    done: AgendaRowModel[];
  } {
    void today;
    return {
      rows: rows.filter((row) => matches(row)),
      unscheduled: unscheduled.filter((row) => matches(row)),
      done: doneRows.filter((row) => matches(row)).slice(0, DONE_LIMIT),
    };
  }

  function counts(today: string): AgendaCounts {
    const filtered = visible(today);
    const result: AgendaCounts = { overdue: 0, today: 0, week: 0 };
    for (const row of filtered.rows) {
      const offset = daysBetween(today, row.date);
      if (offset < 0) result.overdue += 1;
      else if (offset === 0) result.today += 1;
      else if (offset <= 7) result.week += 1;
    }
    return result;
  }

  function checkbox(row: AgendaRowModel, done: boolean): HTMLElement {
    if (row.written && !row.keyword) {
      // Something that happens on a day; there is nothing to check off.
      const mark = create("span", "agenda-check agenda-event");
      mark.append(icon("cal"));
      return mark;
    }
    const button = create("button", "agenda-check");
    button.type = "button";
    button.setAttribute("role", "checkbox");
    button.setAttribute("aria-checked", done ? "true" : "false");
    button.setAttribute("aria-label", done ? `Reopen ${row.title}` : `Mark ${row.title} done`);
    const mark = create("span", "agenda-check-mark");
    mark.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" /></svg>';
    button.append(mark);
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      button.disabled = true;
      void options.actions.setDone(anchorItem(row), !done).finally(() => {
        button.disabled = false;
      });
    });
    return button;
  }

  function titleButton(row: AgendaRowModel): HTMLButtonElement {
    const button = create("button", "agenda-title");
    button.type = "button";
    button.textContent = rowTitle(row);
    button.addEventListener("click", () => options.actions.openItem(anchorItem(row)));
    return button;
  }

  function sidebarRow(row: AgendaRowModel, today: string): HTMLElement {
    const item = create("div", "agenda-row");
    const title = titleButton(row);
    title.title = `${row.title || "Untitled heading"} · ${pageLabel(row, pages)}`;
    item.append(checkbox(row, !isOpen(row)), title);
    if (!isOpen(row)) item.classList.add("is-done");
    if (row.date) {
      const offset = daysBetween(today, row.date);
      const state = offset < 0 ? "is-late" : offset === 0 ? "is-today" : "";
      const date = create("span", `day-chip ${state}`.trim(), relativeDateLabel(row.date, today));
      date.title = fullDateLabel(row.date);
      item.append(date);
    }
    return item;
  }

  function renderSidebar(): void {
    const today = options.actions.today();
    options.sidebar.replaceChildren();
    options.badge.textContent = "";
    if (error) {
      const message = create("p", "empty", "Agenda could not be loaded.");
      const retry = create("button", "ghost agenda-retry", "Try again");
      retry.type = "button";
      retry.addEventListener("click", () => void refresh());
      options.sidebar.append(message, retry);
      return;
    }
    if (loading && !loadedOnce) {
      for (let index = 0; index < 2; index += 1) {
        options.sidebar.append(create("div", "agenda-skeleton"));
      }
      return;
    }
    // The filters belong to the full page; the sidebar always shows what is next.
    const dated = [...rows].sort(byDate);
    const list = [...dated, ...[...unscheduled].sort(byDate)];
    const limit = options.actions.sidebarRoom();
    for (const row of list.slice(0, limit)) options.sidebar.append(sidebarRow(row, today));
    if (list.length === 0) options.sidebar.append(create("p", "empty", "Nothing scheduled."));
    if (list.length > limit) {
      const more = create("button", "agenda-more", `${list.length - limit} more`);
      more.type = "button";
      more.addEventListener("click", () => options.actions.openFullView());
      options.sidebar.append(more);
    }
    const urgent = dated.filter((row) => isOpen(row) && daysBetween(today, row.date) <= 0).length;
    options.badge.textContent = urgent > 0 ? String(urgent) : "";
    options.badge.title = `${urgent} overdue or due today`;
  }

  function filterBar(today: string): HTMLElement {
    void today;
    const bar = create("div", "agenda-filters");
    const statusGroup = create("div", "agenda-status-filter");
    statusGroup.setAttribute("role", "group");
    statusGroup.setAttribute("aria-label", "Status");
    const statusLabel = create("span", "agenda-filter-label", "Status");
    statusGroup.append(statusLabel);
    for (const status of ["TODO", "NEXT", "WAIT", "Done"] as const) {
      const button = create("button", "agenda-status", status);
      button.type = "button";
      button.setAttribute("aria-pressed", statuses.has(status) ? "true" : "false");
      button.addEventListener("click", () => {
        if (statuses.has(status)) statuses.delete(status);
        else statuses.add(status);
        if (status === "Done") doneOpen = statuses.has("Done") ? true : doneOpen;
        render();
      });
      statusGroup.append(button);
    }

    const pageGroup = create("label", "agenda-page-filter");
    pageGroup.append(create("span", "agenda-filter-label", "Page"));
    const select = create("select", "agenda-page-select");
    select.setAttribute("aria-label", "Page");
    const all = create("option", "", "All pages");
    all.value = "all";
    select.append(all);
    const journals = journalIds();
    const pagesWithItems = new Map<string, { title: string; count: number }>();
    for (const row of [...rows, ...unscheduled, ...doneRows]) {
      if (journals.has(row.noteId)) continue;
      const entry = pagesWithItems.get(row.noteId) ?? { title: row.noteTitle, count: 0 };
      entry.count += 1;
      pagesWithItems.set(row.noteId, entry);
    }
    const pageGroupNode = create("optgroup");
    pageGroupNode.label = "Pages";
    for (const [noteId, entry] of [...pagesWithItems.entries()].sort((left, right) =>
      left[1].title.localeCompare(right[1].title),
    )) {
      const option = create("option", "", `${entry.title} (${entry.count})`);
      option.value = noteId;
      pageGroupNode.append(option);
    }
    if (pageGroupNode.childElementCount > 0) select.append(pageGroupNode);
    if (journals.size > 0) {
      const option = create("option", "", "Journal (all days)");
      option.value = "journal";
      select.append(option);
    }
    select.value = pageFilter;
    select.addEventListener("change", () => {
      pageFilter = select.value;
      render();
    });
    pageGroup.append(select);

    const clear = create("button", "ghost agenda-clear", "Clear filters");
    clear.type = "button";
    clear.classList.toggle("hidden", statuses.size === 0 && pageFilter === "all");
    clear.addEventListener("click", () => {
      statuses.clear();
      pageFilter = "all";
      doneOpen = false;
      render();
    });

    bar.append(statusGroup, pageGroup, clear);
    return bar;
  }

  function pageRow(row: AgendaRowModel, today: string): HTMLElement {
    const done = row.state === "done";
    const item = create("div", `agenda-page-row ${dueClass(row, today)}${done ? " is-done" : ""}`.trim());
    item.append(checkbox(row, done));
    item.append(titleButton(row), create("span", "agenda-source", pageLabel(row, pages)));
    const chips = create("div", "agenda-chips");
    chips.append(...rowChips(row, today));
    const repeat = repeatLabel(row.repeat);
    if (repeat) chips.append(create("span", "agenda-repeat", repeat));
    item.append(chips);
    return item;
  }

  function groupSection(
    title: string,
    list: AgendaRowModel[],
    today: string,
    late = false,
  ): HTMLElement | null {
    if (list.length === 0) return null;
    const section = create("section", "agenda-group");
    const header = create("div", "agenda-group-header");
    const heading = create("h2", "", title);
    if (late) heading.classList.add("is-late");
    const count = create("span", "agenda-group-count", String(list.length));
    header.append(heading, count);
    section.append(header);
    for (const row of list) section.append(pageRow(row, today));
    return section;
  }

  function renderPage(): void {
    const today = options.actions.today();
    options.page.replaceChildren();
    const header = create("header", "agenda-page-header");
    header.append(create("h1", "", "Agenda"));
    const groups = group(today);
    const totals = counts(today);
    const filtersOn = statuses.size > 0 || pageFilter !== "all";
    let summary = fullDateLabel(today);
    if (totals.overdue + totals.today + totals.week === 0 && !filtersOn) {
      summary += " — Nothing scheduled";
    } else {
      const parts = [
        totals.overdue > 0 && `${totals.overdue} overdue`,
        totals.today > 0 && `${totals.today} today`,
        totals.week > 0 && `${totals.week} this week`,
      ].filter(Boolean);
      if (parts.length > 0) summary += ` — ${parts.join(" · ")}`;
    }
    header.append(create("p", "agenda-summary", summary));
    options.page.append(header, filterBar(today));

    const live = create("p", "agenda-live");
    live.setAttribute("aria-live", "polite");
    const total =
      groups.overdue.length +
      groups.today.length +
      groups.week.length +
      groups.later.length +
      groups.unscheduled.length +
      groups.done.length;
    live.textContent = `${total} ${total === 1 ? "item" : "items"}.`;
    options.page.append(live);

    if (error) {
      const box = create("div", "agenda-empty");
      box.append(create("p", "", "Agenda could not be loaded."));
      const retry = create("button", "primary", "Try again");
      retry.type = "button";
      retry.addEventListener("click", () => void refresh());
      box.append(retry);
      options.page.append(box);
      return;
    }
    if (loading && !loadedOnce) {
      for (let index = 0; index < 4; index += 1) {
        options.page.append(create("div", "agenda-skeleton"));
      }
      return;
    }
    const anyItems =
      groups.overdue.length +
      groups.today.length +
      groups.week.length +
      groups.later.length +
      groups.unscheduled.length +
      groups.done.length;
    if (anyItems === 0) {
      const box = create("div", "agenda-empty");
      if (filtersOn) {
        box.append(create("p", "", "No items match these filters."));
        const clear = create("button", "ghost", "Clear filters");
        clear.type = "button";
        clear.addEventListener("click", () => {
          statuses.clear();
          pageFilter = "all";
          render();
        });
        box.append(clear);
      } else {
        box.append(create("p", "", "Nothing scheduled."));
        box.append(
          create(
            "p",
            "agenda-empty-hint",
            "Schedule a heading with the calendar button, or type /date in the text under one. It will show up here.",
          ),
        );
      }
      options.page.append(box);
      return;
    }

    const sections: (HTMLElement | null)[] = [
      groupSection("Overdue", groups.overdue, today, true),
      groupSection("Today", groups.today, today),
      groupSection("Next 7 days", groups.week, today),
      groupSection("Later", groups.later, today),
      groupSection("Unscheduled todos", groups.unscheduled, today),
    ];
    for (const section of sections) if (section) options.page.append(section);

    if (groups.done.length > 0) {
      const details = create("details", "agenda-done");
      details.open = doneOpen || statuses.has("Done");
      const summaryNode = create("summary", "agenda-group-header");
      summaryNode.append(
        create("h2", "", "Recently done"),
        create("span", "agenda-group-count", String(groups.done.length)),
      );
      details.append(summaryNode);
      for (const row of groups.done) details.append(pageRow(row, today));
      details.addEventListener("toggle", () => {
        doneOpen = details.open;
      });
      options.page.append(details);
    }
  }

  function render(): void {
    renderSidebar();
    if (open) renderPage();
  }

  async function refresh(): Promise<void> {
    const current = ++generation;
    const firstLoad = !loadedOnce;
    if (firstLoad) loading = true;
    render();
    try {
      const today = options.actions.today();
      const [week, later, todos, recentlyDone, list] = await Promise.all([
        options.api.agenda({ today, to: addDays(today, 7), collapse: true }),
        options.api.agenda({ today, from: addDays(today, 8), collapse: true, limit: 500 }),
        options.api.openTodos(500, today),
        options.api.recentlyDone(DONE_LIMIT),
        options.api.listPages(),
      ]);
      if (current !== generation) return;
      pages = list;
      // A date in the text is when something happens, done or not.
      rows = mergeRows([...week, ...later].filter((item) => isOpen(item) || item.kind === "timestamp"));
      const openRows = mergeRows(todos.filter(isOpen));
      const seen = new Set(rows.map((row) => row.key));
      // With a date in its text a task is in the list already, on that day.
      const written = new Set(
        rows.filter((row) => row.written).map((row) => `${row.noteId}:${row.headingPos}`),
      );
      unscheduled = [];
      for (const row of openRows) {
        if (row.date === "") {
          if (!written.has(row.key)) unscheduled.push(row);
        } else if (!seen.has(row.key)) rows.push(row);
      }
      doneRows = mergeRows(recentlyDone, true);
      error = null;
      loadedOnce = true;
    } catch (cause) {
      if (current !== generation) return;
      error = cause instanceof Error ? cause.message : String(cause);
    } finally {
      if (current === generation) {
        loading = false;
        render();
      }
    }
  }

  return {
    refresh,
    render,
    open() {
      open = true;
      renderPage();
    },
    close() {
      open = false;
    },
    isOpen() {
      return open;
    },
    isFullView() {
      return open;
    },
  };
}
