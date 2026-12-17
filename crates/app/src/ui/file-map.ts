import { DEFAULT_KEYWORDS } from "../types";
import type { AgendaEntry, AgendaResponse, Heading, OrgDocument } from "../types";
import { titleWithoutDates } from "../dates";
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

function isDated(heading: Heading): boolean {
  return (
    heading.planning.scheduled !== null || heading.planning.deadline !== null
  );
}

function headingLabel(heading: Heading): string {
  return titleWithoutDates(heading.title) || "Untitled heading";
}

function summary(headings: Heading[]): HTMLElement {
  const tasks = headings.filter(isTask);
  const done = tasks.filter((heading) => isDone(heading.keyword));
  const dated = headings.filter(isDated);
  const node = create("p", "map-summary");
  node.textContent = `${plural(headings.length, "heading")} · ${plural(
    tasks.length,
    "task",
  )} (${done.length} done) · ${dated.length} dated`;
  return node;
}

function section(title: string): HTMLElement {
  const node = create("section", "map-section");
  node.append(create("h3", undefined, title));
  return node;
}

function outline(
  headings: Heading[],
  activeHeading: number | null,
  onJump: (headingIndex: number) => void,
): HTMLElement {
  const node = section("Outline");
  const list = create("div", "map-outline");
  let deeper = 0;

  headings.forEach((heading, index) => {
    if (heading.level > OUTLINE_DEPTH) {
      deeper += 1;
      return;
    }
    const row = create("button", "map-outline-row");
    row.type = "button";
    row.dataset.mapIndex = String(index);
    row.style.setProperty("--map-indent", `${(heading.level - 1) * 12}px`);
    if (index === activeHeading) row.setAttribute("aria-current", "location");
    const tag = create(
      "span",
      "map-tag",
      heading.keyword ?? `H${heading.level}`,
    );
    if (heading.keyword) {
      tag.dataset.keyword = heading.keyword;
      if (isDone(heading.keyword)) tag.dataset.state = "done";
    }
    row.append(tag, create("span", "map-title", headingLabel(heading)));
    row.addEventListener("click", () => onJump(index));
    list.append(row);
  });

  node.append(list);
  if (deeper > 0) {
    node.append(
      create(
        "p",
        "map-deeper",
        `${plural(deeper, "deeper heading")} not shown.`,
      ),
    );
  }
  return node;
}

function agendaSection(
  entries: AgendaEntry[],
  onJump: (headingIndex: number) => void,
): HTMLElement {
  const node = section("Agenda on this page");
  if (entries.length === 0) {
    node.append(create("p", "map-agenda-empty", "Nothing dated on this page."));
    return node;
  }
  const list = create("div", "map-agenda");
  const sorted = [...entries].sort((left, right) => {
    if (left.date !== right.date) return left.date.localeCompare(right.date);
    return (left.time ?? "").localeCompare(right.time ?? "");
  });
  for (const entry of sorted) {
    const row = create("button", "map-agenda-row");
    row.type = "button";
    row.dataset.mapAgendaIndex = String(entry.headingIndex);
    row.append(
      create(
        "span",
        "map-date",
        entry.time ? `${entry.date} ${entry.time}` : entry.date,
      ),
      create("span", "map-agenda-title", titleWithoutDates(entry.title) || "Untitled heading"),
    );
    row.setAttribute("aria-label", `${entry.kind} ${entry.date}: ${entry.title}`);
    row.addEventListener("click", () => onJump(entry.headingIndex));
    list.append(row);
  }
  node.append(list);
  return node;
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
  host.append(outline(headings, options.activeHeading, options.onJump));
  host.append(agendaSection(options.agenda.entries, options.onJump));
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
