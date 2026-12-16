// The "/" menu: typed at the start of an empty line, it turns the line into
// a heading, list item or block.

import type { Editor } from "@tiptap/core";

import { create } from "./dom";

export interface SlashItem {
  /** What the line will start with in the file. */
  mark: string;
  label: string;
  /** Other words that find it. */
  words?: string;
  /** Called with the line empty and the caret in it. */
  run(): void;
}

/** Follows `editor`; returns what removes the menu again. */
export function attachSlashMenu(editor: Editor, items: SlashItem[]): () => void {
  const menu = create("div", "slash-menu");
  menu.setAttribute("role", "listbox");
  menu.setAttribute("aria-label", "Insert");
  menu.hidden = true;
  document.body.append(menu);
  let shown: SlashItem[] = [];
  let selected = 0;
  /** Escape keeps the menu away until the line no longer starts with "/". */
  let dismissed = false;

  const query = (): string | null => {
    const { $from, empty } = editor.state.selection;
    if (!empty || $from.depth !== 1 || $from.parent.type.name !== "paragraph") return null;
    const text = $from.parent.textContent;
    const match = /^\/([\p{L}\p{N} ]*)$/u.exec(text);
    return match && $from.parentOffset === text.length ? match[1].trim().toLowerCase() : null;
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
    const { $from } = editor.state.selection;
    editor.view.dispatch(editor.state.tr.delete($from.start(), $from.end()));
    item.run();
    editor.view.focus();
  };
  const update = () => {
    const wanted = editor.isFocused ? query() : null;
    if (wanted === null) {
      dismissed = false;
      hide();
      return;
    }
    if (dismissed) return;
    shown = items.filter((item) => `${item.label} ${item.words ?? ""}`.toLowerCase().includes(wanted));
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
    const at = editor.view.coordsAtPos(editor.state.selection.from);
    const below = at.bottom + 6 + menu.offsetHeight <= window.innerHeight - 8;
    menu.style.left = `${Math.min(at.left, window.innerWidth - menu.offsetWidth - 8)}px`;
    menu.style.top = `${below ? at.bottom + 6 : Math.max(8, at.top - menu.offsetHeight - 6)}px`;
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
  document.addEventListener("scroll", hide, true);
  return () => {
    host.removeEventListener("keydown", onKey, true);
    document.removeEventListener("scroll", hide, true);
    menu.remove();
  };
}
