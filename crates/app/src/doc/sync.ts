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
import type { Node as PMNode, ResolvedPos, Schema } from "@tiptap/pm/model";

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
}

interface SyncMeta {
  source: string;
  stale?: boolean;
}

interface Caret {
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

function startOf(doc: PMNode, index: number): number {
  let position = 0;
  for (let child = 0; child < index; child += 1) {
    position += doc.child(child).nodeSize;
  }
  return position;
}

function caretPosition(doc: PMNode, caret: Caret): number {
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

export function syncPlugin(bridge: Bridge, options: SyncOptions): Plugin {
  const edit = (
    state: EditorState,
    source: string,
    keepPrefix: number,
    keepSuffix: number,
  ): EditResponse => {
    const doc = state.doc;
    const end = doc.childCount - keepSuffix;
    const nodes: unknown[] = [];
    for (let index = keepPrefix; index < end; index += 1) {
      nodes.push(doc.child(index).toJSON());
    }
    const selection = state.selection;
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
      init: () => ({ source: options.source, stale: false }),
      apply(tr, value) {
        const meta = tr.getMeta(syncKey) as SyncMeta | undefined;
        if (!meta) return value;
        return { source: meta.source, stale: meta.stale ?? false };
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

      const oldDoc = oldState.doc;
      const doc = newState.doc;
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

      let response = edit(newState, previous.source, keepPrefix, keepSuffix);
      if (!response.ok) {
        // The text and the document drifted apart: resend everything.
        response = edit(newState, previous.source, 0, 0);
      }
      if (!response.ok) {
        console.error("org sync failed:", response.error);
        return null;
      }

      const tr = newState.tr;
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
      return tr.setMeta(syncKey, { source: response.source });
    },
  });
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
      replaceChildren(
        tr,
        response.prefix,
        state.doc.childCount - response.suffix,
        fresh,
      );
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
