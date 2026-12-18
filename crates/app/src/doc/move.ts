// Moving a heading with all that is under it, a list item with the items
// under it, or a line of text, to another place in the page: by a step up or
// down among its like, as Org does, or to wherever it is dropped.
//
// The page is a flat row of lines, so what belongs to a line is found by
// level and indent. ProseMirror only, so it runs in Node for tests.

import { Fragment } from "@tiptap/pm/model";
import type { Node as PMNode } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import type { Command, EditorState, Transaction } from "@tiptap/pm/state";

import { foldKey } from "./fold.ts";

const kind = (node: PMNode | null | undefined): string => node?.type.name ?? "";
const level = (node: PMNode): number => node.attrs.level as number;
const indent = (node: PMNode): number => node.attrs.indent as number;
/** Text of an item that goes on in a line of its own, deeper than its bullet. */
const goesOn = (node: PMNode, item: PMNode): boolean =>
  kind(node) === "paragraph" && node.content.size > 0 && (node.attrs.indent as string).length > indent(item);
/** Lines that are moved as one, and that others are moved past. */
const plain = (node: PMNode | null | undefined): boolean => ["paragraph", "region"].includes(kind(node));

/** The first line that can be moved: the page's own settings stay on top. */
export function firstMovable(doc: PMNode): number {
  let index = 0;
  while (index < doc.childCount && ["keyword", "raw"].includes(kind(doc.child(index)))) index += 1;
  return index;
}

/** Where the lines that belong to the one at `index` end: the index after them. */
export function endOf(doc: PMNode, index: number): number {
  const node = doc.child(index);
  let end = index + 1;
  if (kind(node) === "heading") {
    while (end < doc.childCount && !(kind(doc.child(end)) === "heading" && level(doc.child(end)) <= level(node))) end += 1;
  } else if (kind(node) === "item") {
    while (end < doc.childCount) {
      const next = doc.child(end);
      if (!(kind(next) === "item" && indent(next) > indent(node)) && !goesOn(next, node)) break;
      end += 1;
    }
  }
  return end;
}

/** Where the one before the line at `index`, of its own kind and depth, starts. */
function before(doc: PMNode, index: number): number | null {
  const node = doc.child(index);
  if (index <= firstMovable(doc)) return null;
  if (kind(node) === "heading") {
    for (let at = index - 1; at >= 0; at -= 1) {
      const other = doc.child(at);
      if (kind(other) !== "heading" || level(other) > level(node)) continue;
      // The one it is under is no place to go past.
      return level(other) === level(node) ? at : null;
    }
    return null;
  }
  if (kind(node) === "item") {
    for (let at = index - 1; at >= 0; at -= 1) {
      const other = doc.child(at);
      if ((kind(other) === "item" && indent(other) > indent(node)) || goesOn(other, node)) continue;
      return kind(other) === "item" && indent(other) === indent(node) ? at : null;
    }
    return null;
  }
  return plain(node) && plain(doc.child(index - 1)) ? index - 1 : null;
}

/** Where the one after the lines ending at `end` ends, if it is of the same kind and depth. */
function after(doc: PMNode, index: number, end: number): number | null {
  if (end >= doc.childCount) return null;
  const [node, next] = [doc.child(index), doc.child(end)];
  const alike =
    kind(node) === "heading"
      ? kind(next) === "heading" && level(next) === level(node)
      : kind(node) === "item"
        ? kind(next) === "item" && indent(next) === indent(node)
        : plain(node) && plain(next);
  return alike ? endOf(doc, end) : null;
}

function positionOf(doc: PMNode, index: number): number {
  let position = 0;
  for (let at = 0; at < index; at += 1) position += doc.child(at).nodeSize;
  return position;
}

/**
 * Moves the lines `from`–`end` to before the line `to`, all as indexes of
 * lines. The caret and what is folded go along. `null` when that is no move.
 */
export function moveLines(state: EditorState, from: number, end: number, to: number): Transaction | null {
  const { doc } = state;
  if (from < firstMovable(doc) || to < firstMovable(doc) || end <= from || (to >= from && to <= end)) return null;
  const [a, b, p] = [positionOf(doc, from), positionOf(doc, end), positionOf(doc, to)];
  const size = b - a;
  const moved = (position: number): number => {
    if (position >= a && position < b) return p < a ? position - (a - p) : position + (p - b);
    if (p < a && position >= p && position < a) return position + size;
    if (p >= b && position >= b && position < p) return position - size;
    return position;
  };
  const lines: PMNode[] = [];
  for (let at = from; at < end; at += 1) lines.push(doc.child(at));
  const tr = state.tr.delete(a, b);
  tr.insert(p < a ? p : p - size, Fragment.from(lines));
  const { anchor, head } = state.selection;
  if (state.selection instanceof TextSelection) {
    tr.setSelection(TextSelection.create(tr.doc, moved(anchor), moved(head)));
  }
  const folded = foldKey.getState(state)?.folded ?? [];
  if (folded.length > 0) tr.setMeta(foldKey, { set: folded.map(moved) });
  return tr;
}

/** Moves the caret's line, with what belongs to it, past the one before or after. */
export function moveLine(by: -1 | 1): Command {
  return (state, dispatch) => {
    const { $from } = state.selection;
    if ($from.depth < 1) return false;
    const { doc } = state;
    const index = $from.index(0);
    const end = endOf(doc, index);
    const to = by < 0 ? before(doc, index) : after(doc, index, end);
    const tr = to === null ? null : moveLines(state, index, end, to);
    if (!tr) return false;
    dispatch?.(tr.scrollIntoView());
    return true;
  };
}
