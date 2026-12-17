// Display-only decorations: empty lines, body lines indented under their
// heading, progress
// cookies (`[1/4]`) in headings set small, and the alignment spaces Emacs puts
// between a heading and its tags hidden.
//
// `* Title        :tag:` keeps those spaces at the end of the title text so
// the file is written back unchanged, but shown as they are they would wrap
// the heading onto a second line. All but the first are collapsed visually;
// they stay in the document.

import { Plugin } from "@tiptap/pm/state";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

/** Classes of lines without text; `odoc-empty` asks for a hint. */
const EMPTY: Record<string, string> = {
  paragraph: "odoc-blank",
  heading: "odoc-empty",
  item: "odoc-empty",
};

/**
 * The empty lines files have between the title and the text. The title has
 * room below it already, so they are not shown while the caret is elsewhere.
 * On a page without any text they are where one starts to write.
 */
function leadingBlanks(doc: PMNode): Set<number> {
  const blanks = new Set<number>();
  let title = false;
  for (let index = 0; index < doc.childCount; index += 1) {
    const node = doc.child(index);
    if (node.type.name === "keyword" && node.attrs.key === "TITLE") title = true;
    else if (node.type.name === "paragraph" && node.content.size === 0) {
      if (title) blanks.add(index);
    } else if (!isMetadata(node)) return blanks;
  }
  return new Set();
}

function build(doc: PMNode): DecorationSet {
  const decorations: Decoration[] = [];
  const lead = leadingBlanks(doc);
  // Tags stand with the dates under a heading when it has any.
  let tagsBelow: string[] = [];
  // Level of the heading the current line sits under (0 before the first).
  let depth = 0;
  doc.forEach((node, offset, index) => {
    if (lead.has(index)) {
      decorations.push(Decoration.node(offset, offset + node.nodeSize, { class: "odoc-lead" }));
    }
    if (node.type.name === "planning" && tagsBelow.length > 0) {
      decorations.push(
        Decoration.node(offset, offset + node.nodeSize, {
          "data-tags": tagsBelow.map((tag) => `:${tag}:`).join(" "),
        }),
      );
    }
    tagsBelow = [];
    // Not part of how the node itself is drawn: an element is kept while text
    // is typed into it, so a class set there would outlive the empty line.
    if (node.content.size === 0 && EMPTY[node.type.name]) {
      decorations.push(
        Decoration.node(offset, offset + node.nodeSize, { class: EMPTY[node.type.name] }),
      );
    }
    if (node.type.name !== "heading") {
      // Body lines are indented to line up with their heading. This is
      // display only, like org-indent-mode: the file gets no extra spaces.
      if (depth > 1) {
        decorations.push(
          Decoration.node(offset, offset + node.nodeSize, {
            class: "odoc-under",
            style: `--depth:${Math.min(depth, 6)}`,
          }),
        );
      }
      return;
    }
    depth = node.attrs.level as number;
    // One character for what is not text, as positions count it.
    const text = node.textBetween(0, node.content.size, undefined, "\ufffc");
    // Positions in the text are positions in the node: headings hold only text.
    for (const match of text.matchAll(/\[(?:\d*\/\d*|\d*%)\]/g)) {
      const start = offset + 1 + match.index;
      decorations.push(
        Decoration.inline(start, start + match[0].length, { class: "odoc-cookie" }),
      );
    }
    if (node.attrs.tags.length === 0) return;
    if (doc.maybeChild(index + 1)?.type.name === "planning") {
      tagsBelow = node.attrs.tags as string[];
      decorations.push(
        Decoration.node(offset, offset + node.nodeSize, { class: "odoc-tags-below" }),
      );
    }
    const kept = text.trimEnd().length;
    if (text.length - kept < 2) return;
    const end = offset + 1 + node.content.size;
    decorations.push(
      Decoration.inline(end - (text.length - kept) + 1, end, {
        class: "odoc-trail",
      }),
    );
  });
  return DecorationSet.create(doc, decorations);
}

export function trailPlugin(): Plugin<DecorationSet> {
  return new Plugin<DecorationSet>({
    state: {
      init: (_config, state) => build(state.doc),
      apply: (tr, value) => (tr.docChanged ? build(tr.doc) : value),
    },
    props: {
      decorations(state) {
        return this.getState(state);
      },
    },
  });
}

/** Settings lines (`#+KEY:`, except the title) and property drawers. */
export function isMetadata(node: PMNode): boolean {
  if (node.type.name === "keyword") return node.attrs.key !== "TITLE";
  return node.type.name === "raw" && node.attrs.role === "drawer";
}

/**
 * Marks the line the caret is in when that changes how it looks: a metadata
 * line, which is otherwise hidden, and an empty line, which shows a hint.
 */
export function herePlugin(): Plugin {
  return new Plugin({
    props: {
      decorations(state) {
        const { $head } = state.selection;
        if ($head.depth < 1) return null;
        const line = $head.node(1);
        const empty = line.type.name === "paragraph" && line.content.size === 0;
        if (!empty && !isMetadata(line)) return null;
        return DecorationSet.create(state.doc, [
          Decoration.node($head.before(1), $head.after(1), { class: "odoc-here" }),
        ]);
      },
    },
  });
}
