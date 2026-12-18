// Menus at the caret, for what is being typed.
//
// The "/" menu: typed at the start of a line or after a space, it turns the
// line into a heading, list item or block, or inserts something at the caret.
//
// The "[[" menu: the pages a link could go to, by what is typed after the
// brackets, and a row to make the page that is not there yet.

import type { Editor } from "@tiptap/core";

import { create } from "./dom";
import { visibleArea } from "./viewport";

export interface SlashItem {
  /** What the line will start with in the file. */
  mark: string;
  label: string;
  /** Other words that find it. */
  words?: string;
  /** Called with what was typed for the menu gone, and the caret there. */
  run(): void;
}

/** Lines the menu works in: not the title, settings lines or code. */
const LINES = ["paragraph", "heading", "item"];
const CODE = ["code", "verbatim"];

/** Follows `editor`; returns what removes the menu again. */
export function attachSlashMenu(editor: Editor, items: SlashItem[]): () => void {
  return attachCaretMenu(editor, {
    label: "Insert",
    find: (before) => {
      const match = /(?:^|\s)\/((?:[\p{L}\p{N}]+(?: [\p{L}\p{N}]+)*)?)$/u.exec(before);
      return match ? { query: match[1], length: match[1].length + 1 } : null;
    },
    rows: (query) => {
      const wanted = query.toLowerCase();
      return items.filter((item) => `${item.label} ${item.words ?? ""}`.toLowerCase().includes(wanted));
    },
  });
}

/** How many pages the "[[" menu shows. */
const PAGES_SHOWN = 8;

/**
 * The "[[" menu. `titles` gives the pages there are; `link` is called with the
 * page chosen, or the name typed for a new one, the brackets and what was
 * typed after them gone.
 */
export function attachLinkMenu(editor: Editor, titles: () => string[], link: (title: string) => void): () => void {
  return attachCaretMenu(editor, {
    label: "Link to a page",
    find: (before) => {
      // Not once it is closed, nor with a description begun.
      const match = /\[\[([^\[\]]*)$/u.exec(before);
      return match ? { query: match[1], length: match[1].length + 2 } : null;
    },
    rows: (query) => {
      const name = query.trim();
      const wanted = name.toLowerCase();
      if (/^[a-z][a-z0-9+.-]*:/i.test(name) || /^[*#]/.test(name)) return [];
      const all = [...new Set(titles())];
      const found = all
        .filter((title) => title.toLowerCase().includes(wanted))
        // Those that begin with it first, then by name.
        .sort(
          (a, b) =>
            Number(b.toLowerCase().startsWith(wanted)) - Number(a.toLowerCase().startsWith(wanted)) ||
            a.localeCompare(b),
        )
        .slice(0, PAGES_SHOWN)
        .map((title) => ({ mark: "[[", label: title, run: () => link(title) }));
      if (name !== "" && !all.some((title) => title.toLowerCase() === wanted)) {
        found.push({ mark: "+", label: `Add "${name}" page`, run: () => link(name) });
      }
      return found;
    },
  });
}

interface CaretMenu {
  label: string;
  /** What of the line's text before the caret the menu is for, if anything. */
  find(before: string): { query: string; length: number } | null;
  rows(query: string): SlashItem[];
}

function attachCaretMenu(editor: Editor, kind: CaretMenu): () => void {
  const menu = create("div", "slash-menu");
  menu.setAttribute("role", "listbox");
  menu.setAttribute("aria-label", kind.label);
  menu.hidden = true;
  document.body.append(menu);
  let shown: SlashItem[] = [];
  let selected = 0;
  /** Escape keeps the menu away until the caret leaves what was typed. */
  let dismissed = false;

  /** What was typed for the menu before the caret. */
  const query = (): { query: string; length: number } | null => {
    const { $from, empty } = editor.state.selection;
    if (!empty || $from.depth !== 1 || !LINES.includes($from.parent.type.name)) return null;
    if ($from.marks().some((mark) => CODE.includes(mark.type.name))) return null;
    // Anything that is not text counts as one character, as it does in positions.
    const before = $from.parent.textBetween(0, $from.parentOffset, undefined, "\ufffc");
    return kind.find(before);
  };
  const hide = () => {
    menu.hidden = true;
    shown = [];
  };
  const mark = () => {
    [...menu.children].forEach((node, index) =>
      node.setAttribute("aria-selected", index === selected ? "true" : "false"),
    );
    menu.children[selected]?.scrollIntoView({ block: "nearest" });
  };
  const choose = (item: SlashItem | undefined) => {
    if (!item) return;
    hide();
    const typed = query();
    if (typed === null) return;
    const { from } = editor.state.selection;
    editor.view.dispatch(editor.state.tr.delete(from - typed.length, from));
    // First, as what it opens may take the focus.
    editor.view.focus();
    item.run();
  };
  const update = () => {
    const wanted = editor.isFocused ? (query()?.query ?? null) : null;
    if (wanted === null) {
      dismissed = false;
      hide();
      return;
    }
    if (dismissed) return;
    shown = kind.rows(wanted);
    if (shown.length === 0) {
      hide();
      return;
    }
    selected = 0;
    menu.replaceChildren(
      ...shown.map((item) => {
        const row = create("button", "slash-row");
        row.type = "button";
        row.tabIndex = -1;
        row.setAttribute("role", "option");
        row.append(create("span", "slash-mark", item.mark), create("span", "", item.label));
        row.addEventListener("pointerdown", (event) => event.preventDefault());
        row.addEventListener("mousedown", (event) => event.preventDefault());
        row.addEventListener("click", () => choose(item));
        return row;
      }),
    );
    menu.hidden = false;
    mark();
    place();
  };
  const place = () => {
    const at = editor.view.coordsAtPos(editor.state.selection.from);
    const seen = visibleArea();
    // Above a keyboard there may be no room for all of it on either side.
    menu.style.maxHeight = "";
    const under = seen.bottom - 8 - at.bottom - 6;
    const over = at.top - 6 - seen.top - 8;
    const below = menu.offsetHeight <= under || under >= over;
    if (menu.offsetHeight > Math.max(under, over)) menu.style.maxHeight = `${Math.max(under, over)}px`;
    menu.style.left = `${Math.min(at.left, window.innerWidth - menu.offsetWidth - 8)}px`;
    menu.style.top = `${below ? at.bottom + 6 : at.top - menu.offsetHeight - 6}px`;
  };
  /** Typing may scroll the note a moment later, so the menu goes along. */
  const onScroll = (event: Event) => {
    if (menu.hidden || (event.target instanceof Node && menu.contains(event.target))) return;
    const note = editor.view.dom.closest("#editor-region")?.getBoundingClientRect();
    const at = editor.view.coordsAtPos(editor.state.selection.from);
    if (note && (at.bottom < note.top || at.top > note.bottom)) hide();
    else place();
  };
  const onKey = (event: KeyboardEvent) => {
    if (menu.hidden || event.isComposing) return;
    if (event.key === "ArrowDown") selected = (selected + 1) % shown.length;
    else if (event.key === "ArrowUp") selected = (selected + shown.length - 1) % shown.length;
    else if (event.key === "Enter" || event.key === "Tab") choose(shown[selected]);
    else if (event.key === "Escape") {
      dismissed = true;
      hide();
    } else return;
    event.preventDefault();
    event.stopPropagation();
    if (!menu.hidden) mark();
  };

  editor.on("transaction", update);
  editor.on("blur", hide);
  // Before the editor's own keys, or Enter would split the line.
  const host = editor.view.dom.parentElement ?? editor.view.dom;
  host.addEventListener("keydown", onKey, true);
  document.addEventListener("scroll", onScroll, true);
  return () => {
    host.removeEventListener("keydown", onKey, true);
    document.removeEventListener("scroll", onScroll, true);
    menu.remove();
  };
}
