// Links to pages that were just written.
//
// A link to a page that does not exist is a wish for that page, so the app
// makes it. Only for links the person wrote here and now: not for the ones a
// file came with, nor those another device wrote, which makes its own pages.
// And not while the caret is still in the link, where every letter typed
// would be another page.
//
// ProseMirror only, so it runs in Node for tests.

import type { Node as PMNode } from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";

/** Whether a link's target names a page, and not a web address or a heading. */
export function namesPage(target: string): boolean {
  const name = target.trim();
  return name !== "" && !/^[a-z][a-z0-9+.-]*:/i.test(name) && !/^[*#]/.test(name);
}

function targetsOf(node: PMNode, into: Set<string>): Set<string> {
  const read = (one: PMNode) => {
    for (const mark of one.marks) {
      if (mark.type.name === "link" && namesPage(mark.attrs.target as string)) {
        into.add((mark.attrs.target as string).trim());
      }
    }
  };
  read(node);
  node.descendants(read);
  return into;
}

export class LinkWatch {
  /** Every target seen so far; what is not in here is new. */
  private readonly known: Set<string>;
  /** New ones that have not been reported yet. */
  private readonly waiting = new Set<string>();

  constructor(doc: PMNode) {
    this.known = targetsOf(doc, new Set());
  }

  /** Takes a transaction in; returns the new links that are finished. */
  saw(transaction: Transaction, state: EditorState): string[] {
    if (transaction.docChanged) {
      const now = targetsOf(state.doc, new Set());
      const typed = transaction.getMeta("addToHistory") !== false;
      for (const target of now) {
        if (this.known.has(target)) continue;
        this.known.add(target);
        if (typed) this.waiting.add(target);
      }
      // One that was taken out again may be written again.
      for (const target of this.known) {
        if (!now.has(target)) {
          this.known.delete(target);
          this.waiting.delete(target);
        }
      }
    }
    if (this.waiting.size === 0) return [];
    // Behind a link is no longer in it: the last bracket was typed.
    const { $from, $to } = state.selection;
    const busy = new Set<string>();
    for (const node of [$from.nodeAfter, $to.nodeAfter]) if (node) targetsOf(node, busy);
    if (!state.selection.empty && $to.nodeBefore) targetsOf($to.nodeBefore, busy);
    const done = [...this.waiting].filter((target) => !busy.has(target));
    for (const target of done) this.waiting.delete(target);
    return done;
  }
}
