// Keeps the editor document equal to what the org text parses to.
//
// The org text is the truth and the ProseMirror document is a view of it.
// After every change this plugin sends the top-level nodes that changed to the
// Rust core (`doc_edit`), which renders them into the text, reparses it and
// answers with the nodes the new text really means. Those replace the changed
// nodes in the same dispatch, so the document never disagrees with the text:
// typing `* ` makes a heading, typing a closing `*` makes bold, and a line the
// user did not touch keeps its bytes.
//
// This file uses ProseMirror only (no DOM, no Tiptap), so the loop runs in
// Node for tests.

import { Plugin, PluginKey, Selection, TextSelection } from "@tiptap/pm/state";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { spliceBetween } from "../live.ts";
import type { Mark, Node as PMNode, ResolvedPos, Schema } from "@tiptap/pm/model";

export interface Bridge {
  request(payload: unknown): unknown;
}

export interface Keywords {
  open: string[];
  done: string[];
}

export interface SyncState {
  /** The org text the document currently stands for. */
  source: string;
  /** Changes were let through without syncing (text composition). */
  stale: boolean;
  /** Styles switched on for what is typed next, until switched off. */
  held: readonly Mark[];
  /** Spaces just typed in one of them; see `styleLeft`. */
  gap: Gap | null;
}

interface SyncMeta {
  source: string;
  stale?: boolean;
  gap?: Gap | null;
}

/** Spaces before the caret that lost `marks`, though more may follow. */
interface Gap {
  from: number;
  to: number;
  marks: readonly Mark[];
}

/** A line and an offset in it, as the Rust core counts them. */
export interface Caret {
  node: number;
  offset: number;
}

interface EditResponse {
  ok: boolean;
  error?: string;
  source: string;
  prefix: number;
  suffix: number;
  nodes: unknown[];
  carets: (Caret | null)[];
}

interface ParseResponse {
  ok: boolean;
  error?: string;
  nodes: unknown[];
}

interface PlacesResponse {
  ok: boolean;
  offsets: (number | null)[];
  carets: (Caret | null)[];
}

export interface SyncOptions {
  source: string;
  keywords: Keywords;
  /** True while the browser is composing text (IME); syncing waits. */
  isComposing?: () => boolean;
}

export const syncKey = new PluginKey<SyncState>("orgSync");

/** Meta key for a transaction that only asks for a sync (after composition). */
export const FLUSH = "orgSyncFlush";

export function sourceOf(state: EditorState): string {
  return syncKey.getState(state)?.source ?? "";
}

export function parseNodes(
  bridge: Bridge,
  schema: Schema,
  source: string,
  keywords: Keywords,
): PMNode[] {
  const response = bridge.request({
    op: "doc_parse",
    source,
    keywords,
  }) as ParseResponse;
  if (!response.ok) throw new Error(response.error ?? "doc_parse failed");
  return response.nodes.map((node) => schema.nodeFromJSON(node));
}

function caretOf(
  position: ResolvedPos,
  from: number,
  to: number,
): Caret | null {
  if (position.depth < 1 || !position.parent.isTextblock) return null;
  const index = position.index(0);
  if (index < from || index >= to) return null;
  return { node: index - from, offset: position.parentOffset };
}

/** The line a position is in, for `doc_places`. */
export const caretPlace = (position: ResolvedPos): Caret | null =>
  caretOf(position, 0, position.doc.childCount);

function startOf(doc: PMNode, index: number): number {
  let position = 0;
  for (let child = 0; child < index; child += 1) {
    position += doc.child(child).nodeSize;
  }
  return position;
}

export function caretPosition(doc: PMNode, caret: Caret): number {
  const index = Math.min(caret.node, doc.childCount - 1);
  const node = doc.child(index);
  const start = startOf(doc, index);
  if (!node.isTextblock) return start;
  return start + 1 + Math.min(caret.offset, node.content.size);
}

/**
 * Replaces the children `[from, to)` of the transaction's document with
 * `fresh`, touching as little as possible. Returns whether a node was
 * swapped (as opposed to nothing, or attributes only).
 */
function replaceChildren(
  tr: Transaction,
  from: number,
  to: number,
  fresh: PMNode[],
): boolean {
  const doc = tr.doc;
  let first = 0;
  let last = fresh.length;
  while (from < to && first < last && doc.child(from).eq(fresh[first])) {
    from += 1;
    first += 1;
  }
  while (to > from && last > first && doc.child(to - 1).eq(fresh[last - 1])) {
    to -= 1;
    last -= 1;
  }
  if (from === to && first === last) return false;
  const start = startOf(doc, from);
  let end = start;
  for (let child = from; child < to; child += 1) {
    end += doc.child(child).nodeSize;
  }
  const replacement = fresh.slice(first, last);
  if (
    to - from === 1 &&
    replacement.length === 1 &&
    doc.child(from).type === replacement[0].type &&
    doc.child(from).content.eq(replacement[0].content)
  ) {
    // Same text, new attributes (a rewritten prefix): the caret can stay.
    tr.setNodeMarkup(start, undefined, replacement[0].attrs);
    return false;
  }
  tr.replaceWith(start, end, replacement);
  return true;
}

/**
 * In org a style cannot end in a space, so a space typed in one comes back
 * without it. A style that was switched on has to go on there, or it would be
 * good for a single word: this finds such spaces before the caret. One closed
 * by typing its marker is over.
 */
function styleLeft(
  held: readonly Mark[],
  before: ResolvedPos,
  after: ResolvedPos,
): Gap | null {
  const typed = before.nodeBefore;
  if (!typed?.isText || typed.marks.length === 0) return null;
  const kept = after.nodeBefore;
  if (!kept?.isText) return null;
  const has = (marks: readonly Mark[], { type }: Mark) => marks.some((mark) => mark.type === type);
  const marks = typed.marks.filter((mark) => has(held, mark) && !has(kept.marks, mark));
  const spaces = /[ \t\u00a0]*$/.exec(kept.text ?? "")![0].length;
  if (marks.length === 0 || spaces === 0) return null;
  return { from: after.pos - spaces, to: after.pos, marks };
}

/** Gives those spaces the style back when what was typed after them has it. */
function closeGap(tr: Transaction, gap: Gap): void {
  const next = tr.doc.resolve(Math.min(gap.to, tr.doc.content.size)).nodeAfter;
  if (!next?.isText) return;
  for (const { type } of gap.marks) {
    const mark = next.marks.find((one) => one.type === type);
    if (mark) tr.addMark(gap.from, gap.to, mark);
  }
}

export function syncPlugin(bridge: Bridge, options: SyncOptions): Plugin {
  const edit = (
    { doc, selection }: Pick<Transaction, "doc" | "selection">,
    source: string,
    keepPrefix: number,
    keepSuffix: number,
  ): EditResponse => {
    const end = doc.childCount - keepSuffix;
    const nodes: unknown[] = [];
    for (let index = keepPrefix; index < end; index += 1) {
      nodes.push(doc.child(index).toJSON());
    }
    const carets =
      selection instanceof TextSelection
        ? [
            caretOf(selection.$anchor, keepPrefix, end),
            caretOf(selection.$head, keepPrefix, end),
          ]
        : [];
    return bridge.request({
      op: "doc_edit",
      source,
      keep_prefix: keepPrefix,
      keep_suffix: keepSuffix,
      nodes,
      carets,
      keywords: options.keywords,
    }) as EditResponse;
  };

  return new Plugin<SyncState>({
    key: syncKey,
    state: {
      init: () => ({ source: options.source, stale: false, held: [], gap: null }),
      apply(tr, value) {
        const meta = tr.getMeta(syncKey) as SyncMeta | undefined;
        if (meta) {
          const { source, stale = false, gap = null } = meta;
          return { source, stale, gap, held: value.held };
        }
        if (tr.docChanged) return value;
        if (tr.storedMarksSet) return { ...value, held: tr.storedMarks ?? [] };
        // The caret went somewhere else.
        if (tr.selectionSet && value.held.length > 0) return { ...value, held: [], gap: null };
        return value;
      },
    },
    appendTransaction(transactions, oldState, newState) {
      if (transactions.some((tr) => tr.getMeta(syncKey))) return null;
      const flush = transactions.some((tr) => tr.getMeta(FLUSH));
      const changed = transactions.some((tr) => tr.docChanged);
      const previous = syncKey.getState(oldState);
      if (!previous || (!changed && !(flush && previous.stale))) return null;
      if (!flush && options.isComposing?.()) {
        return newState.tr.setMeta(syncKey, {
          source: previous.source,
          stale: true,
        });
      }

      const tr = newState.tr;
      if (previous.gap && newState.selection.empty && newState.selection.from > previous.gap.to) {
        closeGap(tr, previous.gap);
      }
      const oldDoc = oldState.doc;
      const doc = tr.doc;
      let keepPrefix = 0;
      let keepSuffix = 0;
      if (!previous.stale) {
        // ProseMirror shares untouched nodes between the two documents, so
        // identity finds the edges of the change without comparing content.
        const limit = Math.min(oldDoc.childCount, doc.childCount);
        while (
          keepPrefix < limit &&
          oldDoc.child(keepPrefix) === doc.child(keepPrefix)
        ) {
          keepPrefix += 1;
        }
        while (
          keepSuffix < limit - keepPrefix &&
          oldDoc.child(oldDoc.childCount - 1 - keepSuffix) ===
            doc.child(doc.childCount - 1 - keepSuffix)
        ) {
          keepSuffix += 1;
        }
      }

      let response = edit(tr, previous.source, keepPrefix, keepSuffix);
      if (!response.ok) {
        // The text and the document drifted apart: resend everything.
        response = edit(tr, previous.source, 0, 0);
      }
      if (!response.ok) {
        console.error("org sync failed:", response.error);
        return null;
      }

      const typed = tr.selection.$head;
      const fresh = response.nodes.map((node) =>
        newState.schema.nodeFromJSON(node),
      );
      const swapped = replaceChildren(
        tr,
        response.prefix,
        doc.childCount - response.suffix,
        fresh,
      );
      const selection = newState.selection;
      if (swapped && selection instanceof TextSelection) {
        const [anchor, head] = response.carets;
        if (anchor || head) {
          const place = (caret: Caret | null, old: number) =>
            caret ? caretPosition(tr.doc, caret) : tr.mapping.map(old);
          try {
            tr.setSelection(
              TextSelection.create(
                tr.doc,
                place(anchor ?? null, selection.anchor),
                place(head ?? null, selection.head),
              ),
            );
          } catch {
            tr.setSelection(
              Selection.near(tr.doc.resolve(tr.mapping.map(selection.head))),
            );
          }
        }
      }
      const gap = tr.selection.empty ? styleLeft(previous.held, typed, tr.selection.$head) : null;
      // As they were: in order, with whatever else the caret is in.
      if (gap) tr.setStoredMarks(typed.nodeBefore!.marks);
      return tr.setMeta(syncKey, { source: response.source, gap });
    },
  });
}

/** Where an offset in `before` is in `after`. */
function movedOffset(before: string, after: string, at: number): number {
  const change = spliceBetween(before, after);
  if (!change || at <= change.start) return at;
  const end = change.start + change.delete;
  const inserted = change.insert.length;
  if (at >= end) return at - change.delete + inserted;
  // In text that was replaced: as far into it as before.
  return change.start + Math.min(at - change.start, inserted);
}

/**
 * Keeps the caret between the same letters when the line it is in was
 * replaced; without this it would end up behind the line.
 */
function keepSelection(
  tr: Transaction,
  state: EditorState,
  bridge: Bridge,
  before: string,
  next: string,
  keywords: Keywords,
): void {
  const { selection, doc } = state;
  if (!(selection instanceof TextSelection)) return;
  const here = [selection.$anchor, selection.$head].map((position) =>
    caretOf(position, 0, doc.childCount),
  );
  if (here.some((caret) => caret === null)) return;
  const was = bridge.request({
    op: "doc_places",
    source: before,
    carets: here,
    keywords,
  }) as PlacesResponse;
  if (!was.ok || was.offsets.some((offset) => offset === null)) return;
  const now = bridge.request({
    op: "doc_places",
    source: next,
    offsets: was.offsets.map((offset) => movedOffset(before, next, offset!)),
    keywords,
  }) as PlacesResponse;
  const [anchor, head] = now.carets ?? [];
  if (!now.ok || !anchor || !head) return;
  try {
    tr.setSelection(
      TextSelection.create(tr.doc, caretPosition(tr.doc, anchor), caretPosition(tr.doc, head)),
    );
  } catch {
    // Not a place for a caret; where the mapping put it will do.
  }
}

/**
 * A transaction that makes the document stand for `next`. Used for changes
 * that did not come from typing: opening a file, a remote edit, the source
 * panel. Only the nodes whose text changed are replaced.
 */
export function setSource(
  state: EditorState,
  bridge: Bridge,
  next: string,
  keywords: Keywords,
): Transaction {
  const current = syncKey.getState(state);
  const tr = state.tr;
  if (current && !current.stale) {
    const response = bridge.request({
      op: "doc_diff",
      source: current.source,
      next,
      keywords,
    }) as EditResponse;
    if (
      response.ok &&
      response.prefix + response.suffix <= state.doc.childCount
    ) {
      const fresh = response.nodes.map((node) =>
        state.schema.nodeFromJSON(node),
      );
      const end = state.doc.childCount - response.suffix;
      const swapped = replaceChildren(tr, response.prefix, end, fresh);
      const { $anchor, $head } = state.selection;
      const inside = [$anchor, $head].some(
        (position) => position.index(0) >= response.prefix && position.index(0) < end,
      );
      if (swapped && inside) {
        keepSelection(tr, state, bridge, current.source, next, keywords);
      }
      return tr.setMeta(syncKey, { source: next }).setMeta("addToHistory", false);
    }
  }
  const nodes = parseNodes(bridge, state.schema, next, keywords);
  replaceChildren(tr, 0, state.doc.childCount, nodes);
  return tr.setMeta(syncKey, { source: next }).setMeta("addToHistory", false);
}

/** Renders nodes to org text without touching any document (for copy). */
export function renderNodes(
  bridge: Bridge,
  nodes: PMNode[],
  keywords: Keywords,
): string {
  const response = bridge.request({
    op: "doc_edit",
    source: "",
    keep_prefix: 0,
    keep_suffix: 0,
    nodes: nodes.map((node) => node.toJSON()),
    carets: [],
    keywords,
  }) as EditResponse;
  return response.ok ? response.source : "";
}
