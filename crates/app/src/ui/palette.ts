// Search (⌘K): commands, page titles and text in one list.

import type { PagesApi, PageSummary } from "../pages";
import { create } from "./dom";
import { icon, type IconName } from "./icons";

export interface PaletteCommand {
  label: string;
  hint?: string;
  icon: IconName;
  run(): void;
}

export interface PaletteOptions {
  api: PagesApi;
  pages(): PageSummary[];
  commands(): PaletteCommand[];
  openPage(noteId: string, headingPos: number | null): void;
}

interface Row {
  label: string;
  sub: string;
  icon: IconName;
  run(): void;
}

const LIMIT = 40;

export function openPalette(options: PaletteOptions): void {
  if (document.querySelector("dialog.palette")) return;
  const previousFocus = document.activeElement as HTMLElement | null;
  const dialog = create("dialog", "palette");
  dialog.setAttribute("aria-label", "Search");
  const top = create("div", "palette-top");
  const input = create("input", "palette-input");
  input.type = "text";
  input.placeholder = "Search pages, headings and commands";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-expanded", "true");
  input.setAttribute("aria-controls", "palette-list");
  input.setAttribute("aria-label", "Search");
  top.append(icon("search"), input, create("kbd", "", "esc"));
  const list = create("ul", "palette-list");
  list.id = "palette-list";
  list.setAttribute("role", "listbox");
  dialog.append(top, list);

  let rows: Row[] = [];
  let selected = 0;
  let generation = 0;
  let picked: Row | null = null;

  const pageRow = (page: PageSummary): Row => ({
    label: page.title,
    sub: page.kind === "journal" ? "Journal" : page.folder?.trim() || "Page",
    icon: page.kind === "journal" ? "book" : "file",
    run: () => options.openPage(page.noteId, null),
  });
  const pick = (row: Row | undefined) => {
    if (!row) return;
    picked = row;
    dialog.close();
  };
  const select = (index: number) => {
    if (rows.length === 0) return;
    selected = Math.max(0, Math.min(rows.length - 1, index));
    [...list.children].forEach((node, position) =>
      node.setAttribute("aria-selected", position === selected ? "true" : "false"),
    );
    list.children[selected]?.scrollIntoView({ block: "nearest" });
    input.setAttribute("aria-activedescendant", `palette-row-${selected}`);
  };
  const draw = () => {
    list.replaceChildren();
    input.removeAttribute("aria-activedescendant");
    if (rows.length === 0) {
      list.append(create("li", "palette-none", "No matches"));
      return;
    }
    rows.forEach((row, index) => {
      const node = create("li", "palette-row");
      node.id = `palette-row-${index}`;
      node.setAttribute("role", "option");
      node.append(
        icon(row.icon),
        create("span", "palette-label", row.label),
        create("span", "palette-sub", row.sub),
      );
      node.addEventListener("click", () => pick(row));
      list.append(node);
    });
    select(selected);
  };

  const update = async () => {
    const current = ++generation;
    const query = input.value.trim();
    const wanted = query.toLowerCase();
    const commands = options
      .commands()
      .filter((command) => command.label.toLowerCase().includes(wanted))
      .map((command): Row => ({ ...command, sub: command.hint ?? "" }));
    const byDate = [...options.pages()].sort((a, b) => b.updatedAt - a.updatedAt);
    const pages = byDate.filter((page) => page.title.toLowerCase().includes(wanted));
    selected = 0;
    rows = [...commands, ...pages.map(pageRow)].slice(0, LIMIT);
    if (!query) {
      draw();
      return;
    }
    // Titles and commands show at once; text found inside pages follows.
    if (rows.length > 0) draw();
    const shown = new Set(pages.map((page) => page.noteId));
    const hits = await options.api.search(query, LIMIT).catch(() => []);
    if (current !== generation || !dialog.open) return;
    for (const hit of hits) {
      if (hit.headingPos === null && shown.has(hit.noteId)) continue;
      rows.push({
        label: hit.headingTitle || hit.snippet || hit.pageTitle,
        sub: hit.pageTitle,
        icon: hit.headingPos === null ? "file" : "hash",
        run: () => options.openPage(hit.noteId, hit.headingPos),
      });
    }
    const keep = selected;
    rows = rows.slice(0, LIMIT);
    draw();
    select(keep);
  };

  input.addEventListener("input", () => void update());
  dialog.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.isComposing) return;
    if (event.key === "ArrowDown") select(selected + 1);
    else if (event.key === "ArrowUp") select(selected - 1);
    else if (event.key === "Enter") pick(rows[selected]);
    else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") dialog.close();
    else return;
    event.preventDefault();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener("close", () => {
    dialog.remove();
    if (picked) picked.run();
    else if (previousFocus?.isConnected) previousFocus.focus();
  });
  document.body.append(dialog);
  dialog.showModal();
  input.focus();
  void update();
}
