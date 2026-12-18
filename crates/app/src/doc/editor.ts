// The continuous org editor: one Tiptap editor over a whole org file.
//
// `createDocEditor` wires the node types (`schema.ts`), the text/document
// loop (`sync.ts`) and the keyboard commands (`commands.ts`) together. The
// caller hands in org text and gets org text back; nothing outside this
// folder needs to know the editor's node types.

import { Editor, Extension } from "@tiptap/core";
import { Fragment, Slice } from "@tiptap/pm/model";
import { Selection, TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import type { Command, EditorState } from "@tiptap/pm/state";
import StarterKit from "@tiptap/starter-kit";

import {
  endOfPage,
  inCheckboxes,
  inList,
  toggleList,
  leaveBlock,
  leaveBlockOnEnter,
  leaveLastBlock,
  toggleCheckboxes,
  unwrapEmptyBlock,
  cycleKeyword,
  cycleKeywordAt,
  deleteStamp,
  insertBlock,
  planningOf,
  setLine,
  setPlanningLine,
  shift,
  splitLine,
  toggleCheckboxAt,
  unwrapAtStart,
} from "./commands";
import type { LineKind, ListKind } from "./commands";
import { cycleFolds, foldAll, foldPlugin, toggleFold, toggleFoldAt } from "./fold";
import { docNodes } from "./schema";
import type { DocActions } from "./schema";
import { moveStamp } from "../dates";
import { FLUSH, caretPosition, caretPlace, renderNodes, setSource, sourceOf, syncKey, syncPlugin } from "./sync";
import type { Bridge, Caret, Keywords } from "./sync";
import { herePlugin, isMetadata, trailPlugin } from "./trail";
import { dragPlugin } from "./drag";
import { LinkWatch } from "./links";
import { moveLine } from "./move";
import { visibleArea } from "../ui/viewport";
import { showVisitors, visitorsPlugin } from "./visitors";
import type { RemoteCaret } from "./visitors";

export const DEFAULT_KEYWORDS: Keywords = {
  open: ["TODO", "NEXT", "WAIT"],
  done: ["DONE", "CANCELLED"],
};

export type PlanningKind = "scheduled" | "deadline" | "closed";

export interface ScheduleRequest {
  /** Position of the heading; pass it back to `setPlanning`. */
  position: number;
  title: string;
  scheduled: string | null;
  deadline: string | null;
  anchor: HTMLElement;
}

export interface StampRequest {
  /** The day it is on, `YYYY-MM-DD`. */
  date: string;
  anchor: HTMLElement;
  /** Moves it to another day. */
  move(date: string): void;
}

export interface DocEditorOptions {
  /** Keywords used when the file has no `#+TODO:` line. */
  keywords?: Keywords;
  /** The open file's own keywords, read each time a status is cycled. */
  currentKeywords?: () => Keywords;
  /** Today as `YYYY-MM-DD`, for the `CLOSED:` stamp. */
  today?: () => string;
  /** Called with the new org text after every change to it. */
  onChange?: (source: string) => void;
  /** Called with the index of the heading the caret is in or under. */
  onHeading?: (index: number | null) => void;
  /** The user asked to schedule a heading; show a date picker. */
  onSchedule?: (request: ScheduleRequest) => void;
  /** A date in the text was clicked; show a date picker. */
  onStamp?: (request: StampRequest) => void;
  /** A link was followed: Ctrl/⌘-click, or a tap. */
  onOpenLink?: (target: string) => void;
  /** Links to pages were written; see `links.ts`. */
  onNewLinks?: (targets: string[]) => void;
  /** "Copy" on a source block. */
  onCopyBlock?: (text: string) => void;
}

export type TextStyle = "bold" | "italic" | "strike" | "code";

export interface DocEditor {
  editor: Editor;
  getText(): string;
  /** Replaces the text from outside (open a file, remote edit, source panel). */
  setText(source: string): void;
  insertBlock(lang: string): void;
  toggleStyle(style: TextStyle): void;
  /** Whether the text at the caret has `style`. */
  hasStyle(style: TextStyle): boolean;
  selectedText(): string;
  /** Replaces the selection with a link. */
  insertLink(target: string, label: string): void;
  /** Next status for the heading the caret is in or under; false if none. */
  cycleStatus(): boolean;
  /** Opens the date picker for that heading; false if none. */
  scheduleHeading(): boolean;
  foldAll(fold: boolean): void;
  /** Turns the line at the caret into something else, with its text. */
  setLine(kind: LineKind): void;
  /** The element of the line the caret is in. */
  currentLine(): HTMLElement;
  /**
   * Writes a timestamp at the caret. Above the first heading, where a date
   * belongs to nothing the agenda could list, it returns what turns the line
   * the date is in into a heading.
   */
  insertStamp(stamp: string): (() => void) | null;
  /** Puts the caret where the page ends. */
  writeAtEnd(): void;
  /** Turns the selected lines into checkboxes and back; false if they can't. */
  toggleCheckboxes(): boolean;
  inCheckboxes(): boolean;
  /** Makes the lines a list with bullets, numbers or checkboxes, or text again. */
  toggleList(kind: ListKind): boolean;
  inList(kind: ListKind): boolean;
  /** Starts a code block at the caret, or leaves the one it is in. */
  toggleBlock(): void;
  inBlock(): boolean;
  /** Moves the caret's line, with what belongs to it, up or down; false at an end. */
  moveLine(by: -1 | 1): boolean;
  /** Sets or clears one date on the planning line of a heading. */
  setPlanning(position: number, kind: PlanningKind, date: string | null): void;
  focus(where?: "start" | "end"): void;
  /** Where the selection starts and its caret is in `getText()`, in UTF-16 units. */
  selectionOffsets(): { anchor: number; head: number } | null;
  /** Draws other people's carets and selections, at offsets in `getText()`. */
  setVisitors(carets: (Omit<RemoteCaret, "position" | "from"> & { at: number; anchor: number })[]): void;
  /** Scrolls to the caret if it is out of view. */
  revealCaret(): void;
  /** The same without a transaction, for when only the room has changed. */
  showCaret(): void;
  /** Moves the caret to the `index`-th heading; returns its element. */
  focusHeading(index: number, atEnd?: boolean): HTMLElement | null;
  destroy(): void;
}

interface ParseResponse {
  ok: boolean;
  error?: string;
  nodes: unknown[];
}

interface PlanningResponse {
  ok: boolean;
  error?: string;
  planningLine: string | null;
}

function localToday(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** Position of the heading the caret is in or under, with its index. */
function headingAtCaret(state: EditorState): { position: number; index: number } | null {
  const caret = state.selection.$head.index(0);
  let found: { position: number; index: number } | null = null;
  let count = 0;
  let offset = 0;
  for (let child = 0; child <= caret && child < state.doc.childCount; child += 1) {
    const node = state.doc.child(child);
    if (node.type.name === "heading") {
      found = { position: offset, index: count };
      count += 1;
    }
    offset += node.nodeSize;
  }
  return found;
}

export function createDocEditor(
  element: HTMLElement,
  bridge: Bridge,
  source: string,
  options: DocEditorOptions = {},
): DocEditor {
  const keywords = options.keywords ?? DEFAULT_KEYWORDS;
  const fileKeywords = () => options.currentKeywords?.() ?? keywords;
  // A file that uses CRLF throughout is edited with LF and written back with
  // CRLF. A file that mixes the two keeps its stray `\r` characters as text.
  let crlf = false;
  const inbound = (text: string) => {
    crlf = text.includes("\r\n") && !/(^|[^\r])\n/.test(text);
    return crlf ? text.replace(/\r\n/g, "\n") : text;
  };
  const outbound = (text: string) =>
    crlf ? text.replace(/\n/g, "\r\n") : text;

  const lines = (text: string) => text.split("\n").length - 1;
  const places = (request: { source: string; offsets?: number[]; carets?: Caret[] }) =>
    bridge.request({ op: "doc_places", keywords, ...request }) as {
      offsets: (number | null)[];
      carets: (Caret | null)[];
    };

  const initial = inbound(source);
  const parsed = bridge.request({
    op: "doc_parse",
    source: initial,
    keywords,
  }) as ParseResponse;
  if (!parsed.ok) throw new Error(parsed.error ?? "doc_parse failed");

  let editor: Editor | null = null;
  const run = (command: Command) => () =>
    editor ? command(editor.state, editor.view.dispatch) : false;

  const planningLine = (
    line: string | null,
    kind: PlanningKind,
    date: string | null,
  ): string | null => {
    const response = bridge.request({
      op: "planning_update",
      planning_line: line,
      kind,
      date,
    }) as PlanningResponse;
    if (!response.ok) throw new Error(response.error ?? "planning_update failed");
    return response.planningLine;
  };
  // Becoming done stamps `CLOSED:`; leaving done removes it.
  const closed = (line: string | null, done: boolean) =>
    planningLine(line, "closed", done ? (options.today ?? localToday)() : null);

  const schedule = (position: number, anchor: HTMLElement) => {
    if (!editor) return;
    const heading = editor.state.doc.nodeAt(position);
    if (!heading || heading.type.name !== "heading") return;
    const planning = planningOf(editor.state.doc, position);
    options.onSchedule?.({
      position,
      title: heading.textContent.trim(),
      scheduled: (planning?.attrs.scheduled as string | null) ?? null,
      deadline: (planning?.attrs.deadline as string | null) ?? null,
      anchor,
    });
  };

  const scheduleAtCaret = () => {
    const heading = editor && headingAtCaret(editor.state);
    if (!editor || !heading) return false;
    const anchor = editor.view.nodeDOM(heading.position);
    if (anchor instanceof HTMLElement) schedule(heading.position, anchor);
    return true;
  };

  const actions: DocActions = {
    cycleKeyword: (position) =>
      run(cycleKeywordAt(position, fileKeywords(), closed))(),
    toggleCheckbox: (position) => run(toggleCheckboxAt(position))(),
    toggleFold: (position) => run(toggleFoldAt(position))(),
    schedule,
    isDone: (keyword) => keyword !== null && fileKeywords().done.includes(keyword),
  };

  const OrgSync = Extension.create({
    name: "orgSync",
    priority: 1000,
    addProseMirrorPlugins() {
      return [
        syncPlugin(bridge, {
          source: initial,
          keywords,
          isComposing: () => editor?.view.composing ?? false,
        }),
        trailPlugin(),
        herePlugin(),
        foldPlugin(),
        visitorsPlugin(),
        dragPlugin(),
      ];
    },
    addKeyboardShortcuts() {
      const mark = (name: string) => () => this.editor.commands.toggleMark(name);
      const top = () => {
        const { $head } = this.editor.state.selection;
        return $head.depth >= 1 ? $head.node(1) : null;
      };
      return {
        // Tab folds a heading, indents a list item, and types spaces in
        // code. It never leaves the editor.
        Tab: () => {
          const node = top();
          if (node?.type.name === "heading") return run(toggleFold)();
          if (node?.type.name === "item") run(shift(1))();
          else if (node?.type.spec.code) this.editor.commands.insertContent("  ");
          return true;
        },
        "Shift-Tab": () => {
          if (top()?.type.name === "item") run(shift(-1))();
          else run(cycleFolds)();
          return true;
        },
        Enter: run((state, dispatch) =>
          splitLine(state, dispatch) || leaveBlockOnEnter(state, dispatch)),
        ArrowDown: run(leaveLastBlock),
        Backspace: run((state, dispatch) =>
          deleteStamp(-1)(state, dispatch) ||
          unwrapAtStart(state, dispatch) ||
          unwrapEmptyBlock(state, dispatch)),
        Delete: run(deleteStamp(1)),
        "Mod-Enter": () =>
          run(leaveBlock)() || run(cycleKeyword(fileKeywords(), closed))(),
        "Mod-Shift-s": () => scheduleAtCaret(),
        "Alt-ArrowRight": run(shift(1)),
        "Alt-ArrowLeft": run(shift(-1)),
        "Alt-ArrowUp": run(moveLine(-1)),
        "Alt-ArrowDown": run(moveLine(1)),
        "Mod-b": mark("bold"),
        "Mod-i": mark("italic"),
        "Mod-u": mark("underline"),
        "Mod-Shift-x": mark("strike"),
        "Mod-e": mark("code"),
      };
    },
  });

  let touched = false;
  editor = new Editor({
    element,
    extensions: [
      StarterKit.configure({
        paragraph: false,
        heading: false,
        blockquote: false,
        bulletList: false,
        orderedList: false,
        listItem: false,
        listKeymap: false,
        codeBlock: false,
        horizontalRule: false,
        hardBreak: false,
        bold: false,
        italic: false,
        underline: false,
        strike: false,
        code: false,
        link: false,
        trailingNode: false,
      }),
      ...docNodes(actions),
      OrgSync,
    ],
    content: { type: "doc", content: parsed.nodes as never[] },
    editorProps: {
      attributes: (state) => ({
        class: everythingSelected(state) ? "odoc is-all-selected" : "odoc",
        spellcheck: "true",
      }),
      handleScrollToSelection: scrollToCaret,
      handleDOMEvents: {
        pointerdown: (_view, event) => {
          touched = event.pointerType === "touch";
          return false;
        },
        click: (view, event) => {
          if (!(event.target instanceof Element)) return false;
          const copy = event.target.closest(".odoc-copy");
          if (copy) {
            options.onCopyBlock?.(
              copy.closest(".odoc-src")?.querySelector("code")?.textContent ?? "",
            );
            return true;
          }
          const chip = event.target.closest<HTMLElement>(".odoc-stamp");
          if (chip && options.onStamp) {
            const at = view.posAtDOM(chip, 0);
            const stamp = view.state.doc.nodeAt(at);
            if (stamp?.type.name !== "stamp") return false;
            options.onStamp({
              date: stamp.attrs.date as string,
              anchor: chip,
              move: (date) => {
                // The text may have changed while the picker was open.
                if (view.isDestroyed || !view.state.doc.nodeAt(at)?.eq(stamp)) return;
                const src = moveStamp(stamp.attrs.src as string, date);
                view.dispatch(view.state.tr.setNodeMarkup(at, undefined, { ...stamp.attrs, src }));
              },
            });
            return true;
          }
          // A click follows a link, as in Org; the keys take the caret into
          // its text. Not at the end of selecting text with the mouse.
          const link = event.target.closest<HTMLElement>(".odoc-link");
          if (!link || event.shiftKey || event.altKey) return false;
          if (!view.state.selection.empty && !(event.metaKey || event.ctrlKey || touched)) return false;
          event.preventDefault();
          options.onOpenLink?.(link.dataset.target ?? "");
          return true;
        },
        // On an iPad or iPhone ProseMirror lets the system break the line and
        // mends it after a while. The system breaks a heading or list item
        // into two side by side, and the caret is seen to jump there.
        beforeinput: (view, event) => {
          if (event.inputType !== "insertParagraph" || view.composing) return false;
          return enterAtOnce(view, event);
        },
        compositionend: (view) => {
          // Sync was held back while the browser composed text.
          window.setTimeout(() => {
            if (!view.isDestroyed) view.dispatch(view.state.tr.setMeta(FLUSH, true));
          }, 0);
          return false;
        },
      },
      // Clicking the date chips under a heading opens the picker for it.
      handleClickOn: (view, _position, node, nodePosition, event) => {
        if (node.type.name !== "planning") return false;
        const index = view.state.doc.resolve(nodePosition).index(0);
        if (index === 0 || view.state.doc.child(index - 1).type.name !== "heading") {
          return false;
        }
        const heading = nodePosition - view.state.doc.child(index - 1).nodeSize;
        if (event.target instanceof HTMLElement) schedule(heading, event.target);
        return true;
      },
      // Pasted plain text becomes one line per node; the sync loop then
      // reads it as org, so pasting org source just works.
      clipboardTextParser: (text, _context, _plain, view) => {
        const { paragraph } = view.state.schema.nodes;
        const lines = text.replace(/\r\n?/g, "\n").split("\n");
        return new Slice(
          Fragment.from(
            lines.map((line) =>
              paragraph.create(
                { indent: "" },
                line ? view.state.schema.text(line) : null,
              ),
            ),
          ),
          1,
          1,
        );
      },
      // Copy as org text.
      clipboardTextSerializer: (slice, view) => {
        const { paragraph } = view.state.schema.nodes;
        const first = slice.content.firstChild;
        if (!first) return "";
        if (slice.content.childCount === 1 && slice.openStart > 0) {
          if (first.type.spec.code || !first.inlineContent) return first.textContent;
          return renderNodes(
            bridge,
            [paragraph.create({ indent: "" }, first.content)],
            keywords,
          );
        }
        if (!first.isBlock) {
          return renderNodes(
            bridge,
            [paragraph.create({ indent: "" }, slice.content)],
            keywords,
          );
        }
        const nodes: Parameters<typeof renderNodes>[1] = [];
        slice.content.forEach((node) => nodes.push(node));
        return renderNodes(bridge, nodes, keywords);
      },
    },
  });

  let last = initial;
  let lastHeading: number | null | undefined;
  const links = new LinkWatch(editor.state.doc);
  editor.on("transaction", ({ editor: current, transaction }) => {
    const written = links.saw(transaction, current.state);
    if (written.length > 0) options.onNewLinks?.(written);
    const text = sourceOf(current.state);
    if (text !== last) {
      last = text;
      options.onChange?.(outbound(text));
    }
    if (options.onHeading && (transaction.selectionSet || transaction.docChanged)) {
      const index = headingAtCaret(current.state)?.index ?? null;
      if (index !== lastHeading) {
        lastHeading = index;
        options.onHeading(index);
      }
    }
  });

  const live = editor;
  keepCaretOnFocus(live.view);
  return {
    editor: live,
    getText: () => outbound(sourceOf(live.state)),
    setText: (next) => {
      const text = inbound(next);
      if (text === sourceOf(live.state)) return;
      // Not a user edit: `onChange` must not report it back.
      last = text;
      live.view.dispatch(setSource(live.state, bridge, text, keywords));
    },
    insertBlock: (lang) => {
      insertBlock(lang)(live.state, live.view.dispatch);
      live.view.focus();
    },
    setPlanning: (position, kind, date) => {
      const heading = live.state.doc.nodeAt(position);
      if (!heading || heading.type.name !== "heading") return;
      const current =
        (planningOf(live.state.doc, position)?.attrs.src as string | undefined) ?? null;
      const tr = live.state.tr;
      setPlanningLine(tr, position, planningLine(current, kind, date));
      if (tr.docChanged) live.view.dispatch(tr);
    },
    focus: (where) => {
      if (where === "start") {
        // Past settings lines: they stay hidden until the caret goes there.
        let position: number | null = null;
        live.state.doc.forEach((node, offset) => {
          if (position === null && node.isTextblock && !isMetadata(node)) position = offset + 1;
        });
        live.commands.focus(position ?? "start");
        return;
      }
      if (where === undefined) {
        // At once: Tiptap waits a frame, in which typed letters are lost.
        live.view.focus();
        live.commands.scrollIntoView();
        return;
      }
      live.commands.focus(where);
    },
    selectionOffsets: () => {
      const state = live.state;
      if (syncKey.getState(state)?.stale) return null;
      const head = caretPlace(state.selection.$head);
      const anchor = state.selection.empty ? head : caretPlace(state.selection.$anchor);
      if (!head || !anchor) return null;
      const source = sourceOf(state);
      const found = places({ source, carets: [anchor, head] }).offsets;
      const [from, to] = found.map((offset) =>
        offset == null ? null : offset + (crlf ? lines(source.slice(0, offset)) : 0),
      );
      return from == null || to == null ? null : { anchor: from, head: to };
    },
    setVisitors: (carets) => {
      const state = live.state;
      // What is being composed is not in the text yet.
      if (carets.length > 0 && syncKey.getState(state)?.stale) return;
      const source = sourceOf(state);
      const written = crlf ? outbound(source) : "";
      const offsets = carets
        .flatMap(({ at, anchor }) => [at, anchor])
        .map((at) => (crlf ? at - lines(written.slice(0, at)) : at));
      const found = carets.length > 0 ? places({ source, offsets }).carets : [];
      const tr = showVisitors(
        state,
        carets.flatMap(({ at: _, anchor: __, ...caret }, index) => {
          const [place, start] = [found[2 * index], found[2 * index + 1]];
          if (!place) return [];
          const position = caretPosition(state.doc, place);
          return [{ ...caret, position, from: start ? caretPosition(state.doc, start) : position }];
        }),
      );
      if (tr) live.view.dispatch(tr);
    },
    revealCaret: () => live.view.dispatch(live.state.tr.scrollIntoView()),
    showCaret: () => void scrollToCaret(live.view),
    focusHeading: (index, atEnd = false) => {
      let position = -1;
      let count = 0;
      live.state.doc.forEach((node, offset) => {
        if (node.type.name !== "heading") return;
        if (count === index) position = offset;
        count += 1;
      });
      if (position < 0) return null;
      const node = live.state.doc.nodeAt(position)!;
      // Commit the caret before moving focus: WebKit moves focus into the
      // DOM synchronously, and a selection chained across that is stale.
      live.view.dispatch(
        live.state.tr
          .setSelection(
            TextSelection.create(
              live.state.doc,
              position + 1 + (atEnd ? node.content.size : 0),
            ),
          )
          .scrollIntoView(),
      );
      try {
        if (!live.view.hasFocus()) live.view.focus();
      } catch {
        // Focus is cosmetic here; the caret is already in the state.
      }
      const dom = live.view.nodeDOM(position);
      return dom instanceof HTMLElement ? dom : null;
    },
    toggleStyle: (style) => {
      live.chain().focus().toggleMark(style).run();
    },
    hasStyle: (style) => live.isActive(style),
    selectedText: () => {
      const { from, to } = live.state.selection;
      return live.state.doc.textBetween(from, to, " ");
    },
    insertLink: (target, label) => {
      // As org text: the sync loop reads it back as a link.
      const plain = (text: string) => text.replace(/[[\]\n]/g, "").trim();
      const [to, text] = [plain(target), plain(label)];
      if (!to) return;
      const { from, to: end } = live.state.selection;
      live.view.dispatch(
        live.state.tr.insertText(text && text !== to ? `[[${to}][${text}]]` : `[[${to}]]`, from, end),
      );
      live.view.focus();
    },
    cycleStatus: () => {
      const heading = headingAtCaret(live.state);
      if (!heading) return false;
      actions.cycleKeyword(heading.position);
      live.view.focus();
      return true;
    },
    scheduleHeading: scheduleAtCaret,
    foldAll: (fold) => {
      foldAll(fold)(live.state, live.view.dispatch);
    },
    setLine: (kind) => {
      setLine(kind, fileKeywords().open[0] ?? null)(live.state, live.view.dispatch);
      live.view.focus();
    },
    currentLine: () => {
      const { $head } = live.state.selection;
      const line = $head.depth >= 1 ? live.view.nodeDOM($head.before(1)) : null;
      return line instanceof HTMLElement ? line : live.view.dom;
    },
    insertStamp: (stamp) => {
      live.view.dispatch(live.state.tr.insertText(`${stamp} `).scrollIntoView());
      live.view.focus();
      if (headingAtCaret(live.state) !== null) return null;
      const line = live.state.selection.$head.index(0);
      return () => {
        // The line, or where it has moved to since.
        let found: number | null = null;
        live.state.doc.forEach((node, offset, index) => {
          if (!node.textContent.includes(stamp)) return;
          if (found === null || index === line) found = offset;
        });
        if (found === null) return;
        const { heading } = live.state.schema.nodes;
        const tr = live.state.tr.setNodeMarkup(found, heading, { level: 1 });
        const end = found + 1 + tr.doc.nodeAt(found)!.content.size;
        live.view.dispatch(tr.setSelection(TextSelection.create(tr.doc, end)));
        live.view.focus();
      };
    },
    writeAtEnd: () => {
      endOfPage(live.state, live.view.dispatch);
      live.view.focus();
    },
    toggleCheckboxes: () => {
      const done = toggleCheckboxes(live.state, live.view.dispatch);
      live.view.focus();
      return done;
    },
    inCheckboxes: () => inCheckboxes(live.state),
    toggleList: (kind) => {
      const done = toggleList(kind)(live.state, live.view.dispatch);
      live.view.focus();
      return done;
    },
    inList: (kind) => inList(kind)(live.state),
    toggleBlock: () => {
      if (!leaveBlock(live.state, live.view.dispatch)) {
        setLine({ type: "block", name: "src" }, null)(live.state, live.view.dispatch);
      }
      live.view.focus();
    },
    inBlock: () => live.state.selection.$head.parent.type.spec.code === true,
    moveLine: (by) => {
      const done = moveLine(by)(live.state, live.view.dispatch);
      live.view.focus();
      return done;
    },
    destroy: () => live.destroy(),
  };
}

/** Runs what Enter does here in the place of what the system would do. */
function enterAtOnce(view: EditorView, event: InputEvent): boolean {
  // Only where ProseMirror is waiting; elsewhere it has handled the key.
  const { input, domObserver } = view as unknown as {
    input: { lastIOSEnter: number; lastIOSEnterFallbackTimeout: number };
    domObserver: { flush(): void };
  };
  if (!event.cancelable || !input.lastIOSEnter) return false;
  // A word the keyboard corrected on the way is read first.
  domObserver.flush();
  window.clearTimeout(input.lastIOSEnterFallbackTimeout);
  input.lastIOSEnter = 0;
  const key = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13 } as KeyboardEventInit);
  if (!view.someProp("handleKeyDown", (handle) => handle(view, key))) return false;
  event.preventDefault();
  return true;
}

/**
 * Brings the caret into view by scrolling the page text, and only that. Left
 * to itself ProseMirror would go on to scroll the window, which on an iPad
 * with its keyboard out takes the top bar off the screen.
 */
function scrollToCaret(view: EditorView): boolean {
  if (!view.dom.closest(".editor-region")) return false;
  const { head } = view.state.selection;
  const MARGIN = 8;
  const { node } = view.domAtPos(head);
  let box = node instanceof HTMLElement ? node : node.parentElement;
  for (; box && box !== document.body; box = box.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(box);
    if (!/auto|scroll/.test(overflowX + overflowY)) continue;
    const caret = view.coordsAtPos(head);
    const seen = box.getBoundingClientRect();
    const move = (low: number, high: number, from: number, to: number) =>
      low < from + MARGIN ? low - from - MARGIN : Math.max(0, high - to + MARGIN);
    if (box.scrollHeight > box.clientHeight) {
      // Not below a keyboard either, while the page has yet to shrink for it.
      const bottom = Math.min(seen.top + box.clientHeight, visibleArea().bottom);
      box.scrollTop += move(caret.top, caret.bottom, seen.top, bottom);
    }
    if (box.scrollWidth > box.clientWidth) {
      box.scrollLeft += move(caret.left, caret.right, seen.left, seen.left + box.clientWidth);
    }
  }
  return true;
}

/** Whether the selection is the whole text, as after "Select all". */
function everythingSelected(state: EditorState): boolean {
  const { from, to } = state.selection;
  if (state.doc.content.size < 3 || from === to) return false;
  return from <= Selection.atStart(state.doc).from && to >= Selection.atEnd(state.doc).to;
}

/** WebKit puts the caret at the start of the page when focus comes back to it,
 * as it does when a dialog closes. Unless a click says where the caret goes,
 * it belongs where it was. */
function keepCaretOnFocus(view: EditorView): void {
  // A tap on an iPad gives focus only after the finger is lifted.
  const AFTER_TAP = 700;
  let pointer = -AFTER_TAP;
  for (const name of ["pointerdown", "pointerup", "pointercancel"]) {
    view.dom.addEventListener(name, (event) => {
      pointer = event.timeStamp;
    });
  }
  view.dom.addEventListener("focus", (event) => {
    // ProseMirror's own focus writes its selection back to the page.
    if (event.timeStamp - pointer > AFTER_TAP) view.focus();
  });
}
