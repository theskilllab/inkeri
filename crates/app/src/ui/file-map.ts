import { DEFAULT_KEYWORDS } from "../types";
import type { AgendaEntry, AgendaResponse, DateValue, Heading, OrgDocument } from "../types";
import {
  daysBetween,
  fullDateLabel,
  relativeDateLabel,
  shortDateLabel,
  titleWithoutDates,
  todayIso,
} from "../dates";
import { create } from "./dom";

const OUTLINE_DEPTH = 3;

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function isDone(keyword: string | null): boolean {
  return keyword !== null && DEFAULT_KEYWORDS.done.includes(keyword);
}

function isTask(heading: Heading): boolean {
  return heading.keyword !== null;
}

function isoDate({ year, month, day }: DateValue): string {
  return [String(year).padStart(4, "0"), ...[month, day].map((part) => String(part).padStart(2, "0"))].join("-");
}

/** The first day a heading is planned for. */
function plannedDate(heading: Heading): string | null {
  const { scheduled, deadline } = heading.planning;
  const dates = [scheduled, deadline].flatMap((day) => (day ? [isoDate(day.date)] : []));
  return dates.sort()[0] ?? null;
}

function summary(headings: Heading[]): HTMLElement {
  const tasks = headings.filter(isTask);
  const done = tasks.filter((heading) => isDone(heading.keyword));
  const dated = headings.filter((heading) => plannedDate(heading) !== null);
  const parts = [plural(headings.length, "heading")];
  if (tasks.length > 0) parts.push(`${plural(tasks.length, "task")} (${done.length} done)`);
  if (dated.length > 0) parts.push(`${dated.length} dated`);
  return create("p", "map-summary", parts.join(" · "));
}

function sectionTitle(title: string, count: number): HTMLElement {
  const node = create("h3", "map-heading", title);
  node.append(create("span", "", String(count)));
  return node;
}

/** `date` is a planned day, which can be late, or one in the text. */
function dayChip(date: string, time: string | null, canBeLate: boolean): HTMLElement {
  const today = todayIso();
  const offset = daysBetween(today, date);
  const state = offset === 0 ? " is-today" : offset < 0 && canBeLate ? " is-late" : "";
  const day = offset < 0 && !canBeLate ? shortDateLabel(date) : relativeDateLabel(date, today);
  const node = create("span", `day-chip${state}`, time ? `${day} ${time}` : day);
  node.title = fullDateLabel(date);
  return node;
}

/** One heading: its status or level, title, progress and day. */
function row(heading: Heading, className: string, chip: HTMLElement | null): HTMLButtonElement {
  const node = create("button", `map-row ${className}`);
  node.type = "button";
  const tag = create("span", "map-tag", heading.keyword ?? `H${heading.level}`);
  if (heading.keyword) {
    tag.dataset.keyword = heading.keyword;
    if (isDone(heading.keyword)) {
      tag.dataset.state = "done";
      node.classList.add("is-done");
    }
  }
  const progress = /\s*\[(\d*\/\d*|\d*%)\]/;
  const title = titleWithoutDates(heading.title);
  node.append(tag, create("span", "map-title", title.replace(progress, "").trim() || "Untitled heading"));
  const count = progress.exec(title)?.[1];
  if (count) node.append(create("span", "map-progress", count));
  if (chip) node.append(chip);
  return node;
}

function outline(
  headings: Heading[],
  activeHeading: number | null,
  onJump: (headingIndex: number) => void,
): HTMLElement[] {
  const shown = headings.filter((heading) => heading.level <= OUTLINE_DEPTH);
  const nodes = [sectionTitle("Outline", shown.length)];
  headings.forEach((heading, index) => {
    if (heading.level > OUTLINE_DEPTH) return;
    const date = plannedDate(heading);
    const node = row(
      heading,
      "map-outline-row",
      date ? dayChip(date, null, !isDone(heading.keyword)) : null,
    );
    node.dataset.mapIndex = String(index);
    node.style.setProperty("--map-indent", `${(heading.level - 1) * 14}px`);
    if (index === activeHeading) node.setAttribute("aria-current", "location");
    node.addEventListener("click", () => onJump(index));
    nodes.push(node);
  });
  const deeper = headings.length - shown.length;
  if (deeper > 0) {
    nodes.push(create("p", "map-empty map-deeper", `${plural(deeper, "deeper heading")} not shown.`));
  }
  return nodes;
}

function agendaSection(
  headings: Heading[],
  entries: AgendaEntry[],
  onJump: (headingIndex: number) => void,
): HTMLElement[] {
  // A heading's own days make one row, every date in its text another.
  const planned = new Set<number>();
  const rows = [...entries]
    .sort(
      (left, right) =>
        left.date.localeCompare(right.date) || (left.time ?? "").localeCompare(right.time ?? ""),
    )
    .filter((entry) => {
      if (entry.kind === "TIMESTAMP") return true;
      if (planned.has(entry.headingIndex)) return false;
      planned.add(entry.headingIndex);
      return true;
    });
  const nodes = [sectionTitle("Agenda on this page", rows.length)];
  if (rows.length === 0) nodes.push(create("p", "map-empty", "Nothing dated on this page."));
  for (const entry of rows) {
    const heading = headings[entry.headingIndex];
    if (!heading) continue;
    const late = entry.kind !== "TIMESTAMP" && !isDone(heading.keyword);
    const node = row(heading, "map-agenda-row", dayChip(entry.date, entry.time, late));
    node.addEventListener("click", () => onJump(entry.headingIndex));
    nodes.push(node);
  }
  return nodes;
}

export interface FileMapOptions {
  model: OrgDocument;
  agenda: AgendaResponse;
  activeHeading: number | null;
  onJump: (headingIndex: number) => void;
}

export function renderFileMap(host: HTMLElement, options: FileMapOptions): void {
  host.replaceChildren();
  const headings = options.model.headings;
  if (headings.length === 0) {
    host.append(
      create(
        "p",
        "map-empty",
        "This page has no headings yet. Start a line with * and press Enter.",
      ),
    );
    return;
  }
  host.append(summary(headings));
  host.append(...outline(headings, options.activeHeading, options.onJump));
  host.append(...agendaSection(headings, options.agenda.entries, options.onJump));
}

export function setActiveHeadingRow(
  host: HTMLElement,
  activeHeading: number | null,
): void {
  for (const row of host.querySelectorAll<HTMLElement>(
    ".map-outline-row[data-map-index]",
  )) {
    if (Number(row.dataset.mapIndex) === activeHeading) {
      row.setAttribute("aria-current", "location");
    } else {
      row.removeAttribute("aria-current");
    }
  }
}
