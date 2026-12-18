// Folding: hide everything under a heading until the next heading of the same
// or a higher level. Display only; the org text is never touched.
//
// Folded headings are remembered by position and follow edits. Moving the
// caret into hidden text (a jump, an undo, a remote edit) unfolds it, so the
// caret is never somewhere the user cannot see.

import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import type { Command, EditorState, Transaction } from "@tiptap/pm/state";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

interface FoldState {
  /** Positions of the folded heading nodes. */
  folded: number[];
  decorations: DecorationSet;
}

/** `set` when lines were moved: where the folded headings are after it. */
type FoldMeta = { toggle: number } | { all: boolean } | { set: number[] };

export const foldKey = new PluginKey<FoldState>("orgFold");

const isHeading = (node: PMNode | null | undefined): node is PMNode =>
  node?.type.name === "heading";

/**
 * Decorations for the given folded headings. Only the folded headings and
 * what they hide are visited, so an unfolded document costs nothing.
 */
function compute(doc: PMNode, positions: number[], caret: number | null): FoldState {
  const folded = [...new Set(positions)]
    .filter((position) => isHeading(doc.nodeAt(position)))
    .sort((a, b) => a - b);
  const decorations: Decoration[] = [];
  const kept: number[] = [];
  let hiddenUntil = 0;
  for (const position of folded) {
    // A fold inside a folded section is remembered but has nothing to do.
    kept.push(position);
    if (position < hiddenUntil) continue;
    const heading = doc.nodeAt(position)!;
    const level = heading.attrs.level as number;
    let offset = position + heading.nodeSize;
    const from = offset;
    const hidden: Decoration[] = [];
    for (let index = doc.resolve(position).index(0) + 1; index < doc.childCount; index += 1) {
      const node = doc.child(index);
      if (isHeading(node) && (node.attrs.level as number) <= level) break;
      hidden.push(
        Decoration.node(offset, offset + node.nodeSize, { class: "odoc-hidden" }, { hidden: true }),
      );
      offset += node.nodeSize;
    }
    if (caret !== null && caret >= from && caret < offset) {
      // The caret is in here: reveal instead of hiding it.
      kept.pop();
      continue;
    }
    if (hidden.length === 0) continue;
    decorations.push(
      Decoration.node(position, from, { class: "is-folded" }),
      ...hidden,
    );
    hiddenUntil = offset;
  }
  return { folded: kept, decorations: DecorationSet.create(doc, decorations) };
}

/** Whether the change between two documents added, removed or altered a heading. */
function touchesHeading(before: PMNode, after: PMNode): boolean {
  const limit = Math.min(before.childCount, after.childCount);
  let prefix = 0;
  while (prefix < limit && before.child(prefix) === after.child(prefix)) prefix += 1;
  let suffix = 0;
  while (
    suffix < limit - prefix &&
    before.child(before.childCount - 1 - suffix) === after.child(after.childCount - 1 - suffix)
  ) {
    suffix += 1;
  }
  for (const doc of [before, after]) {
    for (let index = prefix; index < doc.childCount - suffix; index += 1) {
      if (isHeading(doc.child(index))) return true;
    }
  }
  return false;
}

function caretOf(state: EditorState): number | null {
  const { $head } = state.selection;
  return $head.depth >= 1 ? $head.before(1) : null;
}

export function foldPlugin(): Plugin<FoldState> {
  return new Plugin<FoldState>({
    key: foldKey,
    state: {
      init: (_config, state) => compute(state.doc, [], null),
      apply(tr: Transaction, value, old, state) {
        const meta = tr.getMeta(foldKey) as FoldMeta | undefined;
        if (!meta && !tr.docChanged && !tr.selectionSet) return value;
        if (!meta && value.folded.length === 0) return value;
        let positions = value.folded;
        if (meta && "set" in meta) {
          positions = meta.set;
        } else if (tr.docChanged) {
          // A rewritten heading is a delete plus an insert at one position,
          // and a line added above one pushes it right: try both sides.
          positions = positions.map((position) => {
            const right = tr.mapping.map(position, 1);
            return isHeading(tr.doc.nodeAt(right))
              ? right
              : tr.mapping.map(position, -1);
          });
        }
        if (meta && "toggle" in meta) {
          positions = positions.includes(meta.toggle)
            ? positions.filter((position) => position !== meta.toggle)
            : [...positions, meta.toggle];
        } else if (meta && "all" in meta) {
          positions = [];
          if (meta.all) {
            tr.doc.forEach((node, offset) => {
              if (isHeading(node)) positions.push(offset);
            });
          }
        }
        // Folding on purpose may cover the caret's line; the command moves
        // the caret out. Anything else that lands in hidden text reveals it.
        const caret = meta ? null : caretOf(state);
        const hidden = (position: number) =>
          value.decorations.find(position, position + 1, (spec) => spec.hidden === true)
            .length > 0;
        if (!meta && !tr.docChanged) {
          // Caret moved only: nothing to do unless it went into hidden text.
          return caret !== null && hidden(caret)
            ? compute(tr.doc, positions, caret)
            : value;
        }
        if (!meta && !touchesHeading(old.doc, tr.doc)) {
          // Text changed in a visible line: the folds just shift with it.
          return {
            folded: positions,
            decorations: value.decorations.map(tr.mapping, tr.doc),
          };
        }
        return compute(tr.doc, positions, caret);
      },
    },
    props: {
      decorations(state) {
        return this.getState(state)?.decorations;
      },
    },
  });
}

/** Whether the heading at `position` is folded. */
export function isFolded(state: EditorState, position: number): boolean {
  return foldKey.getState(state)?.folded.includes(position) ?? false;
}

function endOfTitle(doc: PMNode, position: number): TextSelection {
  const node = doc.nodeAt(position)!;
  return TextSelection.create(doc, position + 1 + node.content.size);
}

export function toggleFoldAt(position: number): Command {
  return (state, dispatch) => {
    const heading = state.doc.nodeAt(position);
    if (!isHeading(heading)) return false;
    if (dispatch) {
      const tr = state.tr.setMeta(foldKey, { toggle: position });
      const caret = caretOf(state);
      if (!isFolded(state, position) && caret !== null && caret > position) {
        // Folding over the caret: park it on the heading instead.
        let end = state.doc.content.size;
        let past = false;
        state.doc.forEach((node, offset) => {
          if (offset <= position || past) return;
          if (isHeading(node) && node.attrs.level <= heading.attrs.level) {
            end = offset;
            past = true;
          }
        });
        if (caret < end) tr.setSelection(endOfTitle(tr.doc, position));
      }
      dispatch(tr);
    }
    return true;
  };
}

/** Folds or unfolds the heading the caret is in. */
export const toggleFold: Command = (state, dispatch) => {
  const { $head } = state.selection;
  if ($head.depth < 1 || !isHeading($head.node(1))) return false;
  return toggleFoldAt($head.before(1))(state, dispatch);
};

/** Unfolds everything if anything is folded, otherwise folds every heading. */
export const cycleFolds: Command = (state, dispatch) =>
  foldAll((foldKey.getState(state)?.folded.length ?? 0) === 0)(state, dispatch);

/** Folds or unfolds every heading. */
export const foldAll = (fold: boolean): Command => (state, dispatch) => {
  if (!dispatch) return true;
  const tr = state.tr.setMeta(foldKey, { all: fold });
  if (fold) {
    // Folding everything may hide the caret: park it on the last heading
    // that stays visible above it.
    const caret = state.selection.$head.index(0);
    let hide: number | null = null;
    let visibleHeading: number | null = null;
    let caretHidden = false;
    state.doc.forEach((node, offset, index) => {
      if (index > caret) return;
      let visible = true;
      if (hide !== null) {
        if (isHeading(node) && node.attrs.level <= hide) hide = null;
        else visible = false;
      }
      if (visible && isHeading(node)) {
        visibleHeading = offset;
        hide = node.attrs.level as number;
      }
      if (index === caret) caretHidden = !visible;
    });
    if (caretHidden && visibleHeading !== null) {
      tr.setSelection(endOfTitle(tr.doc, visibleHeading));
    }
  }
  dispatch(tr);
  return true;
};
