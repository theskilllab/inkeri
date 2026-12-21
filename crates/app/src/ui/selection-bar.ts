// The small toolbar beside selected text, so that formatting does not need a
// trip to the top of the window.
//
// Not on a touch screen: the system has its own menu there and handles to
// pull the selection by, and a toolbar beside the text is in the way of
// both. The formatting bar has the same buttons.

import type { Editor } from "@tiptap/core";
import { NodeSelection } from "@tiptap/pm/state";

import { create } from "./dom";
import { icon, type IconName } from "./icons";
import { visibleArea } from "./viewport";

export interface SelectionAction {
  label: string;
  icon: IconName;
  /** The style it switches, which lights it up while the text has it. */
  style?: string;
  /** Replaces the text, so it can't work across lines. */
  oneLine?: boolean;
  /** Begins another group of buttons. */
  apart?: boolean;
  /** Whether what is selected has it already. */
  on?(): boolean;
  run(): void;
}

const GAP = 8;

/**
 * Follows `editor`, which scrolls inside `region`; returns what removes the
 * toolbar again.
 */
export function attachSelectionBar(
  editor: Editor,
  region: HTMLElement,
  actions: SelectionAction[],
): () => void {
  const bar = create("div", "selection-bar");
  bar.setAttribute("role", "toolbar");
  bar.setAttribute("aria-label", "Format selected text");
  bar.hidden = true;
  // The editor keeps its focus and selection: the buttons act on it.
  bar.addEventListener("mousedown", (event) => event.preventDefault());
  const buttons = actions.map((action, index) => {
    if (action.apart || (action.oneLine && !actions[index - 1]?.oneLine)) {
      const line = create("span", "format-separator");
      line.setAttribute("aria-hidden", "true");
      bar.append(line);
    }
    const button = create("button", "icon-button");
    button.type = "button";
    button.tabIndex = -1;
    button.title = action.label;
    button.setAttribute("aria-label", action.label);
    button.append(icon(action.icon));
    button.addEventListener("click", () => action.run());
    bar.append(button);
    return button;
  });
  document.body.append(bar);

  /** A mouse is still selecting; the toolbar would be in its way. */
  let selecting = false;
  /** Escape keeps the toolbar away until something else is selected. */
  let dismissed = "";

  const selected = (): { key: string; oneLine: boolean } | null => {
    const { selection, doc, schema } = editor.state;
    if (selection instanceof NodeSelection || selection.empty) return null;
    const { from, to, $from, $to } = selection;
    if (!doc.textBetween(from, to, " ").trim()) return null;
    // Titles, settings lines and code take no styles.
    let takesStyles = false;
    doc.nodesBetween(from, to, (node) => {
      if (node.isTextblock && node.type.allowsMarkType(schema.marks.bold)) takesStyles = true;
      return !node.isTextblock;
    });
    if (!takesStyles) return null;
    return { key: `${from}-${to}`, oneLine: $from.parent.isTextblock && $from.sameParent($to) };
  };

  const place = () => {
    const range = window.getSelection();
    if (bar.hidden || !range?.rangeCount) return;
    const text = range.getRangeAt(0).getBoundingClientRect();
    const seen = visibleArea();
    const box = region.getBoundingClientRect();
    const top = Math.max(seen.top, box.top);
    const bottom = Math.min(seen.bottom, box.bottom);
    const away = text.bottom < top || text.top > bottom;
    bar.style.visibility = away ? "hidden" : "";
    if (away) return;
    const height = bar.offsetHeight;
    const above = text.top - height - GAP;
    const below = text.bottom + GAP;
    const fits = (at: number) => at >= top && at + height <= bottom - GAP;
    const wanted = [above, below].find(fits);
    // A selection that fills the screen has it over its last lines.
    bar.style.top = `${Math.round(wanted ?? bottom - height - GAP)}px`;
    const left = text.left + text.width / 2 - bar.offsetWidth / 2;
    bar.style.left = `${Math.round(Math.max(GAP, Math.min(left, seen.width - bar.offsetWidth - GAP)))}px`;
  };

  const update = () => {
    const touch = window.matchMedia("(pointer: coarse)").matches;
    const what = editor.isFocused && !selecting && !touch ? selected() : null;
    if (what?.key !== dismissed) dismissed = "";
    bar.hidden = !what || dismissed !== "";
    if (bar.hidden) return;
    actions.forEach((action, index) => {
      buttons[index].disabled = action.oneLine === true && !what?.oneLine;
      if (action.on) buttons[index].setAttribute("aria-pressed", String(action.on()));
      if (action.style) {
        buttons[index].setAttribute("aria-pressed", String(editor.isActive(action.style)));
      }
    });
    place();
  };

  const onDown = (event: PointerEvent) => {
    if (event.pointerType !== "mouse" || event.button !== 0) return;
    if (!(event.target instanceof Node) || !editor.view.dom.contains(event.target)) return;
    selecting = true;
    bar.hidden = true;
  };
  const onUp = () => {
    if (!selecting) return;
    selecting = false;
    // The editor reads the new selection after this event.
    window.setTimeout(update, 0);
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || bar.hidden) return;
    dismissed = selected()?.key ?? "";
    bar.hidden = true;
    event.preventDefault();
    event.stopPropagation();
  };
  const onBlur = () => {
    bar.hidden = true;
  };

  editor.on("transaction", update);
  editor.on("focus", update);
  editor.on("blur", onBlur);
  const host = editor.view.dom.parentElement ?? editor.view.dom;
  host.addEventListener("keydown", onKey, true);
  document.addEventListener("pointerdown", onDown, true);
  document.addEventListener("pointerup", onUp, true);
  document.addEventListener("pointercancel", onUp, true);
  document.addEventListener("scroll", place, true);
  window.addEventListener("resize", place);
  window.visualViewport?.addEventListener("resize", place);
  window.visualViewport?.addEventListener("scroll", place);
  return () => {
    host.removeEventListener("keydown", onKey, true);
    document.removeEventListener("pointerdown", onDown, true);
    document.removeEventListener("pointerup", onUp, true);
    document.removeEventListener("pointercancel", onUp, true);
    document.removeEventListener("scroll", place, true);
    window.removeEventListener("resize", place);
    window.visualViewport?.removeEventListener("resize", place);
    window.visualViewport?.removeEventListener("scroll", place);
    bar.remove();
  };
}
