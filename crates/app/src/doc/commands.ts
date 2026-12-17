// Editing commands for the continuous org editor, as plain ProseMirror
// commands. They only change node types and attributes; the sync plugin turns
// the result into org text and adopts whatever that text parses to, so no
// command here writes org syntax itself.

import { TextSelection } from "@tiptap/pm/state";
import type { Command, EditorState, Transaction } from "@tiptap/pm/state";
import type { Node as PMNode } from "@tiptap/pm/model";

import type { Keywords } from "./sync";

/** The top-level node the selection starts in, with its position. */
function current(state: EditorState): { node: PMNode; position: number } | null {
  const { $from } = state.selection;
  if ($from.depth < 1) return null;
  return { node: $from.node(1), position: $from.before(1) };
}

function nextBullet(bullet: string): string {
  const match = /^(\d+)([.)])$/.exec(bullet);
  return match ? `${Number(match[1]) + 1}${match[2]}` : bullet;
}

/** Where the text under the heading at `position` starts: below its planning
 * line and property drawer. */
function belowHeading(doc: PMNode, position: number): number {
  let after = position + doc.nodeAt(position)!.nodeSize;
  for (const kind of ["planning", "raw"]) {
    const next = doc.nodeAt(after);
    const isMeta =
      next?.type.name === kind && (kind === "planning" || next.attrs.role === "drawer");
    if (next && isMeta) after += next.nodeSize;
  }
  return after;
}

/**
 * Enter. A heading or keyword line is followed by plain text, a list item by
 * another item, and Enter on an empty item leaves the list.
 */
export const splitLine: Command = (state, dispatch) => {
  const { $from, $to } = state.selection;
  const here = current(state);
  if (!here || !$from.sameParent($to) || here.node.type.spec.code) return false;
  const schema = state.schema;
  const { node, position } = here;
  const name = node.type.name;
  if (name !== "heading" && name !== "keyword" && name !== "item") return false;

  if (name === "item" && node.content.size === 0) {
    dispatch?.(
      state.tr.setNodeMarkup(position, schema.nodes.paragraph, { indent: "" }),
    );
    return true;
  }
  const tr = state.tr.deleteSelection();
  const at = tr.mapping.map($from.pos);
  if (name === "item") {
    const checkbox = node.attrs.checkbox === null ? null : " ";
    tr.split(at, 1, [
      {
        type: schema.nodes.item,
        attrs: {
          indent: node.attrs.indent,
          bullet: nextBullet(node.attrs.bullet as string),
          checkbox,
          pre: "",
        },
      },
    ]);
  } else if (name === "heading") {
    // The text after the caret becomes the first body line. It goes below
    // the heading's planning line and property drawer, which must stay
    // directly under the heading to keep their meaning.
    const end = position + node.nodeSize - 1;
    const tail = tr.doc.slice(at, tr.mapping.map(end)).content;
    tr.delete(at, tr.mapping.map(end));
    const after = belowHeading(tr.doc, position);
    tr.insert(after, schema.nodes.paragraph.create({ indent: "" }, tail));
    tr.setSelection(TextSelection.create(tr.doc, after + 1));
  } else {
    tr.split(at, 1, [{ type: schema.nodes.paragraph, attrs: { indent: "" } }]);
  }
  dispatch?.(tr.scrollIntoView());
  return true;
};

/** Backspace at the start of a heading or item turns it into plain text. */
export const unwrapAtStart: Command = (state, dispatch) => {
  const { selection } = state;
  if (!selection.empty || selection.$from.parentOffset !== 0) return false;
  const here = current(state);
  if (!here) return false;
  const name = here.node.type.name;
  if (name !== "heading" && name !== "item") return false;
  dispatch?.(
    state.tr.setNodeMarkup(here.position, state.schema.nodes.paragraph, {
      indent: "",
    }),
  );
  return true;
};

/**
 * The status after `current`: nothing, then the open keywords, then done,
 * then nothing again. WAIT and CANCELLED are set by hand, not cycled into.
 */
export function nextKeyword(current: string | null, keywords: Keywords): string | null {
  const open = keywords.open.filter((word) => word.toUpperCase() !== "WAIT");
  const done = keywords.done.filter((word) => word.toUpperCase() !== "CANCELLED");
  if (current === null) return open[0] ?? done[0] ?? null;
  if (keywords.done.includes(current)) return null;
  const index = open.indexOf(current);
  return index >= 0 ? (open[index + 1] ?? done[0] ?? null) : (done[0] ?? null);
}

/** The planning line directly under the heading at `position`, if any. */
export function planningOf(doc: PMNode, position: number): PMNode | null {
  const heading = doc.nodeAt(position);
  if (!heading) return null;
  const next = doc.nodeAt(position + heading.nodeSize);
  return next?.type.name === "planning" ? next : null;
}

/**
 * Writes, replaces or removes the planning line under a heading. `line` is
 * org text such as `SCHEDULED: <2026-12-01 Tue>`; null or blank removes it.
 */
export function setPlanningLine(tr: Transaction, position: number, line: string | null): void {
  const heading = tr.doc.nodeAt(position);
  if (!heading || heading.type.name !== "heading") return;
  const after = position + heading.nodeSize;
  const existing = planningOf(tr.doc, position);
  if (line === null || line.trim() === "") {
    if (existing) tr.delete(after, after + existing.nodeSize);
    return;
  }
  const node = tr.doc.type.schema.nodes.planning.create({ src: line });
  if (existing) tr.replaceWith(after, after + existing.nodeSize, node);
  else tr.insert(after, node);
}

/**
 * Sets a heading's status. When the heading becomes done or stops being
 * done, `closed` is asked for the new planning line (it adds or removes
 * `CLOSED:`), given the current one.
 */
export function setKeywordAt(
  position: number,
  keyword: string | null,
  keywords: Keywords,
  closed?: (line: string | null, done: boolean) => string | null,
): Command {
  return (state, dispatch) => {
    const node = state.doc.nodeAt(position);
    if (!node || node.type.name !== "heading") return false;
    const current = (node.attrs.keyword as string | null) ?? null;
    if (current === keyword) return false;
    if (dispatch) {
      const tr = state.tr.setNodeMarkup(position, undefined, { ...node.attrs, keyword });
      const wasDone = current !== null && keywords.done.includes(current);
      const isDone = keyword !== null && keywords.done.includes(keyword);
      if (closed && wasDone !== isDone) {
        const line = (planningOf(state.doc, position)?.attrs.src as string | undefined) ?? null;
        setPlanningLine(tr, position, closed(line, isDone));
      }
      dispatch(tr);
    }
    return true;
  };
}

export function cycleKeywordAt(
  position: number,
  keywords: Keywords,
  closed?: (line: string | null, done: boolean) => string | null,
): Command {
  return (state, dispatch) => {
    const node = state.doc.nodeAt(position);
    if (!node || node.type.name !== "heading") return false;
    const next = nextKeyword((node.attrs.keyword as string | null) ?? null, keywords);
    return setKeywordAt(position, next, keywords, closed)(state, dispatch);
  };
}

export function cycleKeyword(
  keywords: Keywords,
  closed?: (line: string | null, done: boolean) => string | null,
): Command {
  return (state, dispatch) => {
    const here = current(state);
    if (!here) return false;
    return cycleKeywordAt(here.position, keywords, closed)(state, dispatch);
  };
}

export function toggleCheckboxAt(position: number): Command {
  return (state, dispatch) => {
    const node = state.doc.nodeAt(position);
    if (!node || node.type.name !== "item" || node.attrs.checkbox === null) {
      return false;
    }
    const checkbox = node.attrs.checkbox === "X" ? " " : "X";
    dispatch?.(
      state.tr.setNodeMarkup(position, undefined, { ...node.attrs, checkbox }),
    );
    return true;
  };
}

/** Promotes or demotes a heading, or moves a list item in or out. */
export function shift(by: -1 | 1): Command {
  return (state, dispatch) => {
    const here = current(state);
    if (!here) return false;
    const { node, position } = here;
    if (node.type.name === "heading") {
      const level = Math.max(1, (node.attrs.level as number) + by);
      if (level === node.attrs.level) return false;
      dispatch?.(
        state.tr.setNodeMarkup(position, undefined, { ...node.attrs, level }),
      );
      return true;
    }
    if (node.type.name === "item") {
      const indent = Math.max(0, (node.attrs.indent as number) + by * 2);
      if (indent === node.attrs.indent) return false;
      dispatch?.(
        state.tr.setNodeMarkup(position, undefined, {
          ...node.attrs,
          indent,
          pre: "",
        }),
      );
      return true;
    }
    return false;
  };
}

/** Inserts an empty source block after the current line. */
export function insertBlock(lang: string): Command {
  return (state, dispatch) => {
    const here = current(state);
    if (!here) return false;
    const after = here.position + here.node.nodeSize;
    const block = state.schema.nodes.region.create({ name: "src", lang });
    const tr = state.tr.insert(after, block);
    tr.setSelection(TextSelection.create(tr.doc, after + 1));
    dispatch?.(tr.scrollIntoView());
    return true;
  };
}

/** Deletes the date right before (-1) or after (1) the caret in one go. */
export function deleteStamp(side: -1 | 1): Command {
  return (state, dispatch) => {
    const { $from, empty } = state.selection;
    const stamp = side < 0 ? $from.nodeBefore : $from.nodeAfter;
    if (!empty || stamp?.type.name !== "stamp") return false;
    const from = side < 0 ? $from.pos - 1 : $from.pos;
    dispatch?.(state.tr.delete(from, from + 1).scrollIntoView());
    return true;
  };
}

/** What the "/" menu can turn a line into. */
export type LineKind =
  | { type: "heading"; level: number }
  | { type: "task" }
  | { type: "item"; bullet: string; checkbox: boolean }
  | { type: "block"; name: "src" | "quote" };

/** Turns the line at the caret into `kind`, with its text. A block goes below
 * a line that has text. */
export function setLine(kind: LineKind, task: string | null): Command {
  return (state, dispatch) => {
    const here = current(state);
    if (!here || !["paragraph", "heading", "item"].includes(here.node.type.name)) return false;
    const { heading, item, region } = state.schema.nodes;
    const tr = state.tr;
    const { position } = here;
    // What was typed after the text to open the menu left a space behind.
    const text = here.node.textContent;
    const spaces = text.length - text.trimEnd().length;
    if (spaces > 0) {
      const end = position + 1 + here.node.content.size;
      tr.delete(end - spaces, end);
    }
    const node = tr.doc.nodeAt(position)!;
    const isHeading = node.type === heading;
    if (kind.type === "block") {
      const block = region.create({ name: kind.name });
      let at = position;
      if (node.content.size > 0 || isHeading) {
        at = isHeading ? belowHeading(tr.doc, position) : position + node.nodeSize;
        tr.insert(at, block);
      } else {
        tr.replaceWith(position, position + node.nodeSize, block);
      }
      tr.setSelection(TextSelection.create(tr.doc, at + 1));
    } else if (kind.type === "item") {
      tr.setNodeMarkup(position, item, {
        indent: node.type === item ? node.attrs.indent : 0,
        bullet: kind.bullet,
        checkbox: kind.checkbox ? " " : null,
      });
    } else if (isHeading) {
      // Keep its status, tags and dates.
      tr.setNodeMarkup(
        position,
        undefined,
        kind.type === "task"
          ? { ...node.attrs, keyword: node.attrs.keyword ?? task }
          : { ...node.attrs, level: kind.level },
      );
    } else {
      // A task goes beside the heading it is written under, not inside it.
      let level = 1;
      tr.doc.nodesBetween(0, position, (child) => {
        if (child.type === heading) level = child.attrs.level as number;
        return false;
      });
      tr.setNodeMarkup(
        position,
        heading,
        kind.type === "task" ? { level, keyword: task } : { level: kind.level },
      );
    }
    dispatch?.(tr.scrollIntoView());
    return true;
  };
}

/** Puts the caret on an empty last line, adding one if there is none. */
export const addLine: Command = (state, dispatch) => {
  const { doc, schema } = state;
  const tr = state.tr;
  const last = doc.lastChild;
  if (last?.type.name !== "paragraph" || last.content.size > 0) {
    tr.insert(doc.content.size, schema.nodes.paragraph.create({ indent: "" }));
  }
  tr.setSelection(TextSelection.create(tr.doc, tr.doc.content.size - 1));
  dispatch?.(tr.scrollIntoView());
  return true;
};
