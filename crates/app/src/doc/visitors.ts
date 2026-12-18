// Where other people are typing: a caret with their name, and a tint on what
// they selected. Only drawn; none of it is in the document.

import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

export interface RemoteCaret {
  /** Keeps a caret's element when it only moves. */
  id: string;
  name: string;
  colour: string;
  position: number;
  /** The other end of what they selected; `position` when nothing is. */
  from: number;
}

const key = new PluginKey<DecorationSet>("visitors");

function caretElement(caret: RemoteCaret): HTMLElement {
  const element = document.createElement("span");
  element.className = "odoc-visitor";
  element.style.setProperty("--visitor", caret.colour);
  // The bar in the top of the window says who is here in words.
  element.setAttribute("aria-hidden", "true");
  const name = document.createElement("b");
  name.textContent = caret.name;
  element.append(name);
  return element;
}

export function visitorsPlugin(): Plugin<DecorationSet> {
  return new Plugin<DecorationSet>({
    key,
    state: {
      init: () => DecorationSet.empty,
      apply(tr, drawn) {
        const carets = tr.getMeta(key) as RemoteCaret[] | undefined;
        if (!carets) return drawn.map(tr.mapping, tr.doc);
        const decorations: Decoration[] = [];
        for (const caret of carets) {
          const size = tr.doc.content.size;
          const place = tr.doc.resolve(Math.min(caret.position, size));
          if (place.depth < 1) continue;
          const [from, to] = [Math.min(caret.from, place.pos), Math.max(Math.min(caret.from, size), place.pos)];
          if (from < to) {
            decorations.push(
              Decoration.inline(from, to, {
                class: "odoc-visited",
                style: `--visitor: ${caret.colour}`,
              }),
            );
          }
          decorations.push(
            Decoration.widget(place.pos, () => caretElement(caret), {
              key: `${caret.id} ${caret.name} ${caret.colour}`,
              side: -1,
              ignoreSelection: true,
            }),
          );
        }
        return DecorationSet.create(tr.doc, decorations);
      },
    },
    props: {
      decorations: (state) => key.getState(state),
    },
  });
}

/** Draws these carets in the place of the ones before; `null` if the same. */
export function showVisitors(state: EditorState, carets: RemoteCaret[]): Transaction | null {
  if (carets.length === 0 && key.getState(state) === DecorationSet.empty) return null;
  return state.tr.setMeta(key, carets).setMeta("addToHistory", false);
}
