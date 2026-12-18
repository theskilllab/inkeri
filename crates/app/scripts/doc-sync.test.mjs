// The continuous editor's text/document loop, run without a browser.
//   npm run build:wasm && npm run test:doc
// Loads the real WASM bridge and drives ProseMirror state directly: every
// edit below goes through the sync plugin exactly as a keystroke would.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { getSchema, Node } from "@tiptap/core";
import { history, undo } from "@tiptap/pm/history";
import { EditorState, TextSelection } from "@tiptap/pm/state";

import {
  cycleKeyword,
  deleteStamp,
  endOfPage,
  inCheckboxes,
  insertBlock,
  leaveBlock,
  leaveBlockOnEnter,
  leaveLastBlock,
  shift,
  splitLine,
  toggleCheckboxAt,
  toggleCheckboxes,
  toggleList,
  inList,
  unwrapEmptyBlock,
  unwrapAtStart,
} from "../src/doc/commands.ts";
import {
  cycleFolds,
  foldKey,
  foldPlugin,
  toggleFoldAt,
} from "../src/doc/fold.ts";
import { moveStamp, stampLabel, titleWithoutDates } from "../src/dates.ts";
import { docNodes } from "../src/doc/schema.ts";
import { LinkWatch } from "../src/doc/links.ts";
import { moveLine, moveLines } from "../src/doc/move.ts";
import {
  parseNodes,
  renderNodes,
  setSource,
  sourceOf,
  syncPlugin,
} from "../src/doc/sync.ts";

const KEYWORDS = { open: ["TODO", "NEXT", "WAIT"], done: ["DONE", "CANCELLED"] };

async function loadBridge() {
  const bytes = await readFile(
    new URL("../public/inkeri_core_wasm.wasm", import.meta.url),
  );
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const wasm = instance.exports;
  return {
    request(payload) {
      const input = new TextEncoder().encode(JSON.stringify(payload));
      const pointer = wasm.inkeri_alloc(input.length);
      try {
        new Uint8Array(wasm.memory.buffer, pointer, input.length).set(input);
        const output = wasm.inkeri_dispatch(pointer, input.length);
        const view = new Uint8Array(
          wasm.memory.buffer,
          output,
          wasm.inkeri_result_len(),
        );
        return JSON.parse(new TextDecoder().decode(view));
      } finally {
        wasm.inkeri_dealloc(pointer, input.length);
      }
    },
  };
}

const bridge = await loadBridge();
const schema = getSchema([
  Node.create({ name: "doc", topNode: true, content: "block+" }),
  Node.create({ name: "text", group: "inline" }),
  ...docNodes(null),
]);

function open(source) {
  const nodes = parseNodes(bridge, schema, source, KEYWORDS);
  return EditorState.create({
    doc: schema.node("doc", null, nodes),
    plugins: [
      syncPlugin(bridge, { source, keywords: KEYWORDS }),
      foldPlugin(),
      history(),
    ],
  });
}

function run(state, command) {
  let next = state;
  const handled = command(state, (tr) => {
    next = state.applyTransaction(tr).state;
  });
  assert.ok(handled, "command did not apply");
  return next;
}

function apply(state, tr) {
  return state.applyTransaction(tr).state;
}

/** Puts the caret `offset` characters into top-level node `index`. */
function caret(state, index, offset = 0) {
  let position = 0;
  for (let child = 0; child < index; child += 1) {
    position += state.doc.child(child).nodeSize;
  }
  return apply(
    state,
    state.tr.setSelection(TextSelection.create(state.doc, position + 1 + offset)),
  );
}

function type(state, text) {
  let next = state;
  for (const character of text) {
    next = apply(next, next.tr.insertText(character));
  }
  return next;
}

function where(state) {
  const { $head } = state.selection;
  return [$head.index(0), $head.parentOffset];
}

const literate = await readFile(
  new URL("../../core/tests/fixtures/literate.org", import.meta.url),
  "utf8",
);

test("opening a file changes nothing", () => {
  const state = open(literate);
  assert.equal(sourceOf(state), literate);
  assert.equal(
    renderNodes(bridge, state.doc.content.content, KEYWORDS),
    literate.replace(/\n$/, ""),
  );
});

test("typing in one line changes only those characters", () => {
  let state = open(literate);
  let index = 0;
  while (state.doc.child(index).textContent !== "Environment") index += 1;
  assert.equal(state.doc.child(index).type.name, "heading");
  state = type(caret(state, index, "Environment".length), " vars");
  assert.equal(
    sourceOf(state),
    literate.replace("** Environment\n", "** Environment vars\n"),
  );
});

test("typing a star and a space makes a heading", () => {
  let state = open("intro\nplain\n");
  state = type(caret(state, 1, 0), "* ");
  assert.equal(sourceOf(state), "intro\n* plain\n");
  assert.equal(state.doc.child(1).type.name, "heading");
  assert.deepEqual(where(state), [1, 0]);
  // And typing on lands in the title.
  state = type(state, "Now ");
  assert.equal(sourceOf(state), "intro\n* Now plain\n");
});

test("a deeper heading can be typed one star at a time", () => {
  let state = open("\n");
  state = type(caret(state, 0, 0), "**");
  assert.equal(state.doc.child(0).type.name, "paragraph");
  state = type(state, "* Third level");
  assert.equal(state.doc.child(0).type.name, "heading");
  assert.equal(state.doc.child(0).attrs.level, 3);
  assert.equal(sourceOf(state), "*** Third level\n");
});

test("typing a keyword and tags on a heading is recognised", () => {
  let state = open("* \n");
  state = type(caret(state, 0, 0), "TODO Ship it :work:");
  const heading = state.doc.child(0);
  assert.equal(heading.attrs.keyword, "TODO");
  assert.deepEqual(heading.attrs.tags, ["work"]);
  assert.equal(heading.textContent, "Ship it");
  assert.equal(sourceOf(state), "* TODO Ship it :work:\n");
});

test("typing emphasis markers makes marks and keeps the caret", () => {
  let state = open("\n");
  state = type(caret(state, 0, 0), "say *hello*");
  const paragraph = state.doc.child(0);
  assert.equal(paragraph.textContent, "say hello");
  assert.ok(paragraph.lastChild.marks.some((mark) => mark.type.name === "bold"));
  assert.deepEqual(where(state), [0, 9]);
  state = type(state, " there");
  assert.equal(sourceOf(state), "say *hello* there\n");
});

test("a style that is switched on goes on over spaces until it is switched off", () => {
  const { bold, code } = schema.marks;
  const on = (state, mark) => apply(state, state.tr.addStoredMark(mark.create()));
  const off = (state, mark) => apply(state, state.tr.removeStoredMark(mark));
  let state = type(caret(open("Run \n"), 0, 4), "");
  state = type(on(state, code), "npm run  dev");
  assert.equal(sourceOf(state), "Run ~npm run  dev~\n");
  assert.deepEqual(where(state), [0, 16]);
  state = type(off(state, code), " now");
  assert.equal(sourceOf(state), "Run ~npm run  dev~ now\n");
  // Switched off after the space.
  state = type(on(caret(open("\n"), 0), bold), "two words ");
  state = type(off(state, bold), "then");
  assert.equal(sourceOf(state), "*two words* then\n");
  // The caret went elsewhere and came back.
  state = type(on(caret(open("\n"), 0), bold), "one ");
  state = type(caret(caret(state, 0, 0), 0, 4), "two");
  assert.equal(sourceOf(state), "*one* two\n");
  // Two at once, and two styled words that were there are left alone.
  state = type(on(on(caret(open("~a~ ~b~ \n"), 0, 4), bold), code), "x y");
  assert.match(sourceOf(state), /^~a~ ~b~ (\*~x y~\*|~x y~)\n$/);
});

test("a code block can be left", () => {
  const block = "#+begin_src sh\nls\n#+end_src";
  const enter = (state) => apply(state, state.tr.insertText("\n"));
  // Enter on the second empty line, which takes those lines out again.
  let state = enter(enter(caret(open(`${block}\n`), 0, 2)));
  assert.ok(!leaveBlockOnEnter(caret(open(block), 0, 2)));
  state = type(run(state, leaveBlockOnEnter), "after");
  assert.equal(sourceOf(state), `${block}\nafter\n`);
  // Arrow down where nothing is below, and only there.
  // Also when the file has no line break at its end.
  state = type(run(caret(open(block), 0, 2), leaveLastBlock), "x");
  assert.equal(sourceOf(state), `${block}\nx\n`);
  assert.ok(!leaveLastBlock(caret(open(`${block}\nmore`), 0, 2)));
  assert.ok(!leaveLastBlock(caret(open(block), 0, 1)));
  // An empty line that is there already is used.
  state = type(run(caret(open(`${block}\n\n* h`), 0, 0), leaveBlock), "x");
  assert.equal(sourceOf(state), `${block}\nx\n* h`);
  // Backspace takes an empty one away.
  state = run(caret(open("a\n#+begin_src\n#+end_src\nb"), 1), unwrapEmptyBlock);
  assert.equal(sourceOf(state), "a\n\nb");
  assert.deepEqual(where(state), [1, 0]);
});

test("checkboxes are switched on and off for the selected lines", () => {
  const select = (state, from, to) => {
    const end = caret(state, to).selection.from;
    return apply(state, state.tr.setSelection(TextSelection.create(state.doc, caret(state, from).selection.from, end)));
  };
  let state = run(caret(open("milk\n"), 0, 2), toggleCheckboxes);
  assert.equal(sourceOf(state), "- [ ] milk\n");
  assert.ok(inCheckboxes(state));
  assert.deepEqual(where(state), [0, 2]);
  state = run(state, toggleCheckboxes);
  assert.equal(sourceOf(state), "milk\n");
  assert.ok(!inCheckboxes(state));
  // Several, where what is ticked or nested stays so, and empty lines empty.
  state = run(select(open("a\n\n- b\n  - [X] c\nd"), 0, 4), toggleCheckboxes);
  assert.equal(sourceOf(state), "- [ ] a\n\n- [ ] b\n  - [X] c\n- [ ] d");
  // Under a heading, below its dates.
  state = run(caret(open("* h\nSCHEDULED: <2026-12-17 Thu>\ntext"), 0, 1), toggleCheckboxes);
  assert.equal(sourceOf(type(state, "x")), "* h\nSCHEDULED: <2026-12-17 Thu>\n- [ ] x\ntext");
  assert.ok(!toggleCheckboxes(caret(open("#+begin_src\nls\n#+end_src"), 0)));
});

test("Enter at the end of a file without a final line break makes a line", () => {
  const { tr } = caret(open("a\nb"), 1, 1);
  const state = apply(caret(open("a\nb"), 1, 1), tr.split(tr.selection.from));
  assert.deepEqual(where(state), [2, 0]);
  assert.equal(sourceOf(type(state, "c")), "a\nb\nc\n");
});

test("links to pages are told once they are written, and only new ones", () => {
  let state = caret(open("See [[Old page]] and \n"), 0, 17);
  const watch = new LinkWatch(state.doc);
  const told = [];
  const step = (tr) => {
    state = apply(state, tr);
    told.push(...watch.saw(tr, state));
  };
  const typed = (text) => {
    for (const character of text) step(state.tr.insertText(character));
  };
  typed("[[New page]");
  assert.deepEqual(told, []);
  typed("]");
  assert.deepEqual(told, ["New page"]);
  typed(" and [[https://example.org]] and [[*A heading]] and [[Old page]]");
  assert.deepEqual(told, ["New page"]);
  // Changed with the caret in it: nothing until the caret is out.
  step(state.tr.setSelection(TextSelection.create(state.doc, 1 + 17 + 3)));
  typed("er");
  assert.equal(sourceOf(state).includes("[[Newer page]]"), true);
  assert.deepEqual(told, ["New page"]);
  step(state.tr.setSelection(TextSelection.create(state.doc, 2)));
  assert.deepEqual(told, ["New page", "Newer page"]);
  // What another device wrote makes no page here.
  step(setSource(state, bridge, `${sourceOf(state)}[[From elsewhere]]\n`, KEYWORDS));
  step(state.tr.setSelection(TextSelection.create(state.doc, 3)));
  assert.deepEqual(told, ["New page", "Newer page"]);
});

test("Enter before the text of a heading or item leaves it what it is", () => {
  const enter = (text, line) => {
    let state = open(text);
    let position = 0;
    state.doc.forEach((_node, offset, index) => {
      if (index === line) position = offset;
    });
    state = apply(state, state.tr.setSelection(TextSelection.create(state.doc, position + 1)));
    splitLine(state, (tr) => (state = apply(state, tr)));
    return [sourceOf(state), state.selection.$from.parent.textContent];
  };
  assert.deepEqual(enter("* TODO Heading :tag:\nbody\n", 0), ["\n* TODO Heading :tag:\nbody\n", "Heading"]);
  assert.deepEqual(enter("text\n** Sub\n", 1), ["text\n\n** Sub\n", "Sub"]);
  assert.deepEqual(enter("- [X] done\n- [ ] open\n", 0), ["- [ ] \n- [X] done\n- [ ] open\n", "done"]);
  assert.deepEqual(enter("- one\n  - two\n", 1), ["- one\n  - \n  - two\n", "two"]);
});

test("lines become a list with bullets, numbers or checkboxes, and text again", () => {
  let state = open("one\ntwo\n\nthree\n");
  const all = () => (state = apply(state, state.tr.setSelection(TextSelection.create(state.doc, 1, state.doc.content.size - 1))));
  const toggle = (kind) => toggleList(kind)(state, (tr) => (state = apply(state, tr)));
  all();
  toggle("number");
  assert.equal(sourceOf(state), "1. one\n2. two\n\n3. three\n");
  all();
  assert.deepEqual([inList("number")(state), inList("bullet")(state)], [false, false], "an empty line is among them");
  toggle("bullet");
  assert.equal(sourceOf(state), "- one\n- two\n\n- three\n");
  all();
  toggle("checkbox");
  assert.equal(sourceOf(state), "- [ ] one\n- [ ] two\n\n- [ ] three\n");
  all();
  toggle("bullet");
  assert.equal(sourceOf(state), "- one\n- two\n\n- three\n");
  state = apply(state, state.tr.setSelection(TextSelection.create(state.doc, 2)));
  assert.equal(inList("bullet")(state), true);
  toggle("bullet");
  assert.equal(sourceOf(state), "one\n- two\n\n- three\n");
});

test("a heading moves with all that is under it, among its like", () => {
  const text = "#+TITLE: T\n* One\nbody one\n** Sub\n- item\n* Two\nbody two\n* Three\n";
  let state = open(text);
  const at = (needle) => {
    let found = -1;
    state.doc.descendants((node, position) => {
      if (found < 0 && node.isText && node.text.includes(needle)) found = position + node.text.indexOf(needle);
    });
    return found;
  };
  const move = (needle, by) => {
    state = apply(state, state.tr.setSelection(TextSelection.create(state.doc, at(needle) + 1)));
    let done = false;
    moveLine(by)(state, (tr) => {
      state = apply(state, tr);
      done = true;
    });
    return done;
  };
  assert.equal(move("One", 1), true);
  assert.equal(sourceOf(state), "#+TITLE: T\n* Two\nbody two\n* One\nbody one\n** Sub\n- item\n* Three\n");
  // The caret went along.
  assert.equal(state.selection.$from.parent.textContent, "One");
  assert.equal(move("Three", -1), true);
  assert.equal(move("Three", -1), true);
  assert.equal(sourceOf(state), "#+TITLE: T\n* Three\n* Two\nbody two\n* One\nbody one\n** Sub\n- item\n");
  assert.equal(move("Three", -1), false, "not above the title");
  assert.equal(move("Sub", -1), false, "not out of the heading it is under");
  assert.equal(move("Sub", 1), false);
  assert.equal(move("One", 1), false);
});

test("a list item moves with the items under it", () => {
  let state = open("- a\n  - a1\n- b\n- c\ntext\n");
  const move = (index, by) => {
    let position = 0;
    state.doc.forEach((_node, offset, at) => {
      if (at === index) position = offset;
    });
    state = apply(state, state.tr.setSelection(TextSelection.create(state.doc, position + 1)));
    let done = false;
    moveLine(by)(state, (tr) => {
      state = apply(state, tr);
      done = true;
    });
    return done;
  };
  assert.equal(move(0, 1), true);
  assert.equal(sourceOf(state), "- b\n- a\n  - a1\n- c\ntext\n");
  assert.equal(move(2, -1), false, "the first under its item");
  assert.equal(move(3, -1), true);
  assert.equal(sourceOf(state), "- b\n- c\n- a\n  - a1\ntext\n");
  assert.equal(move(2, 1), false, "not past the end of the list");
  // Dropped somewhere else, as by dragging.
  state = apply(state, moveLines(state, 2, 4, 0));
  assert.equal(sourceOf(state), "- a\n  - a1\n- b\n- c\ntext\n");
  assert.equal(moveLines(state, 0, 2, 1), null, "onto itself");
  state = apply(state, moveLines(state, 0, 2, 5));
  assert.equal(sourceOf(state), "- b\n- c\ntext\n- a\n  - a1\n");
});

test("a click under the text goes to its end", () => {
  assert.deepEqual(where(run(open("a\nlast"), endOfPage)), [1, 4]);
  assert.equal(sourceOf(type(run(open("#+begin_src\nls\n#+end_src"), endOfPage), "x")), "#+begin_src\nls\n#+end_src\nx\n");
});

test("typing a list marker and a checkbox makes an item", () => {
  let state = open("\n");
  state = type(caret(state, 0, 0), "- [ ] milk");
  const item = state.doc.child(0);
  assert.equal(item.type.name, "item");
  assert.equal(item.attrs.checkbox, " ");
  assert.equal(item.textContent, "milk");
  state = run(state, toggleCheckboxAt(0));
  assert.equal(sourceOf(state), "- [X] milk\n");
});

test("Enter continues a list and leaves it on an empty item", () => {
  let state = caret(open("1. one\n"), 0, 3);
  state = run(state, splitLine);
  assert.equal(sourceOf(state), "1. one\n2. \n");
  state = type(state, "two");
  assert.equal(sourceOf(state), "1. one\n2. two\n");
  state = run(run(state, splitLine), splitLine);
  assert.equal(sourceOf(state), "1. one\n2. two\n\n");
  assert.equal(state.doc.lastChild.type.name, "paragraph");
});

test("Enter in a heading starts body text", () => {
  let state = caret(open("* Title here\n"), 0, 5);
  state = run(state, splitLine);
  assert.equal(sourceOf(state), "* Title\n here\n");
  assert.equal(state.doc.child(1).type.name, "paragraph");
});

test("Enter in a heading keeps its planning line and drawer attached", () => {
  const source =
    "* TODO Task\nSCHEDULED: <2026-12-01 Tue>\n:PROPERTIES:\n:ID: 1\n:END:\nbody\n";
  let state = caret(open(source), 0, 4);
  state = type(run(state, splitLine), "note");
  assert.equal(
    sourceOf(state),
    "* TODO Task\nSCHEDULED: <2026-12-01 Tue>\n:PROPERTIES:\n:ID: 1\n:END:\nnote\nbody\n",
  );
  assert.equal(state.doc.child(1).type.name, "planning");
  // Mid-title: the rest of the title moves down, below the planning line.
  state = caret(open("* One two\nDEADLINE: <2026-12-01 Tue>\n"), 0, 3);
  state = run(state, splitLine);
  assert.equal(sourceOf(state), "* One\nDEADLINE: <2026-12-01 Tue>\n two\n");
  assert.deepEqual(where(state), [2, 0]);
});

test("Backspace at the start of a heading makes it plain text", () => {
  let state = caret(open("** TODO Title :tag:\n"), 0, 0);
  state = run(state, unwrapAtStart);
  assert.equal(sourceOf(state), "Title\n");
});

test("status and level commands rewrite only the prefix", () => {
  let state = caret(open("* Ship it      :work:\nbody\n"), 0, 2);
  state = run(state, cycleKeyword(KEYWORDS));
  assert.equal(sourceOf(state), "* TODO Ship it      :work:\nbody\n");
  state = run(state, shift(1));
  assert.equal(sourceOf(state), "** TODO Ship it      :work:\nbody\n");
  assert.deepEqual(where(state), [0, 2]);
});

test("a new source block is written with its markers", () => {
  let state = caret(open("text\n"), 0, 4);
  state = run(state, insertBlock("sh"));
  state = type(state, "echo hi");
  assert.equal(sourceOf(state), "text\n#+begin_src sh\necho hi\n#+end_src\n");
});

test("typing the end marker closes a block", () => {
  let state = open("#+begin_src sh\necho hi\n\n");
  assert.equal(state.doc.childCount, 3);
  state = type(caret(state, 2, 0), "#+end_src");
  assert.equal(state.doc.childCount, 1);
  assert.equal(state.doc.child(0).type.name, "region");
  assert.equal(state.doc.child(0).textContent, "echo hi");
});

test("undo returns the exact bytes", () => {
  const source = "*  TODO   Odd   spacing      :a:b:\n/*nested*/ text\n";
  let state = open(source);
  state = type(caret(state, 0, 3), "X");
  state = type(caret(state, 1, 6), "Y");
  assert.notEqual(sourceOf(state), source);
  state = run(run(state, undo), undo);
  assert.equal(sourceOf(state), source);
});

test("an outside change replaces only the changed nodes", () => {
  let state = open("a\n* h\nb\nc\n");
  const kept = state.doc.child(0);
  const last = state.doc.child(3);
  state = apply(state, setSource(state, bridge, "a\n* h\nB!\nnew\nc\n", KEYWORDS));
  assert.equal(sourceOf(state), "a\n* h\nB!\nnew\nc\n");
  assert.equal(state.doc.childCount, 5);
  assert.equal(state.doc.child(0), kept);
  assert.equal(state.doc.child(4), last);
});

test("the caret stays between its letters when somebody else edits its line", () => {
  /** Opens `marked` with the caret at `|`, shows `next`, marks the caret again. */
  const seen = (marked, next) => {
    const lines = marked.split("\n");
    const line = lines.findIndex((text) => text.includes("|"));
    let state = open(marked.split("|").join(""));
    let start = 1;
    for (let index = 0; index < line; index += 1) start += state.doc.child(index).nodeSize;
    const at = start + lines[line].indexOf("|");
    state = apply(state, state.tr.setSelection(TextSelection.create(state.doc, at)));
    state = apply(state, setSource(state, bridge, next, KEYWORDS));
    const { $head } = state.selection;
    const text = $head.parent.textContent;
    return [$head.index(0), `${text.slice(0, $head.parentOffset)}|${text.slice($head.parentOffset)}`];
  };
  // In front of it, behind it, and right at it.
  assert.deepEqual(seen("one\ntwo wo|rds\nend", "one\ntwo new words\nend"), [1, "two new wo|rds"]);
  assert.deepEqual(seen("one\ntwo wo|rds\nend", "one\ntwo words more\nend"), [1, "two wo|rds more"]);
  assert.deepEqual(seen("one\nwords|\nend", "one\nwordsX\nend"), [1, "words|X"]);
  // The line moves down, and marks are added that are not shown.
  assert.deepEqual(seen("one\ntwo wo|rds\nend", "one\nnew\ntwo *bold* words\nend"), [2, "two bold wo|rds"]);
  // Its own words are gone.
  assert.equal(seen("one\ntwo wo|rds\nend", "one\ntwo\nend")[0], 1);
});

/** Text of the top-level nodes that are not hidden by a fold. */
function visible(state) {
  const hidden = new Set(
    foldKey
      .getState(state)
      .decorations.find()
      .filter((decoration) => decoration.type.attrs.class === "odoc-hidden")
      .map((decoration) => decoration.from),
  );
  const lines = [];
  state.doc.forEach((node, offset) => {
    if (!hidden.has(offset)) lines.push(node.textContent);
  });
  return lines;
}

const OUTLINE = "intro\n* One\na\n** Sub\nb\n* Two\nc\n";

function positionOf(state, title) {
  let found = -1;
  state.doc.forEach((node, offset) => {
    if (node.textContent === title) found = offset;
  });
  return found;
}

test("folding hides a subtree and leaves the text alone", () => {
  let state = open(OUTLINE);
  state = run(state, toggleFoldAt(positionOf(state, "One")));
  assert.deepEqual(visible(state), ["intro", "One", "Two", "c"]);
  assert.equal(sourceOf(state), OUTLINE);
  state = run(state, toggleFoldAt(positionOf(state, "One")));
  assert.equal(visible(state).length, 7);
});

test("a fold follows edits above it and to its own heading", () => {
  let state = open(OUTLINE);
  state = run(state, toggleFoldAt(positionOf(state, "One")));
  state = type(caret(state, 0, 5), "duction");
  state = run(caret(state, 0, 12), (s, d) => (d(s.tr.split(s.selection.from)), true));
  assert.deepEqual(visible(state), ["introduction", "", "One", "Two", "c"]);
  state = type(caret(state, 2, 3), "!");
  assert.deepEqual(visible(state), ["introduction", "", "One!", "Two", "c"]);
});

test("moving the caret into folded text unfolds it", () => {
  let state = open(OUTLINE);
  state = run(state, toggleFoldAt(positionOf(state, "One")));
  state = caret(state, 4, 0);
  assert.equal(visible(state).length, 7);
});

test("folding over the caret parks it on the heading", () => {
  let state = caret(open(OUTLINE), 4, 1);
  state = run(state, toggleFoldAt(positionOf(state, "One")));
  assert.deepEqual(where(state), [1, 3]);
  assert.deepEqual(visible(state), ["intro", "One", "Two", "c"]);
});

test("folding everything shows the top-level outline", () => {
  let state = caret(open(OUTLINE), 4, 0);
  state = run(state, cycleFolds);
  assert.deepEqual(visible(state), ["intro", "One", "Two"]);
  assert.deepEqual(where(state), [1, 3]);
  state = run(state, cycleFolds);
  assert.equal(visible(state).length, 7);
});

test("typing stays fast in a long file", () => {
  const long = Array.from({ length: 400 }, () => literate).join("");
  let state = open(long);
  const lines = long.split("\n").length;
  state = caret(state, Math.floor(state.doc.childCount / 2), 0);
  const started = performance.now();
  state = type(state, "twenty characters ok");
  const each = (performance.now() - started) / 20;
  console.log(`${lines} lines: ${each.toFixed(1)} ms per keystroke`);
  assert.ok(each < 50, `${each} ms per keystroke`);
});

test("a typed date becomes one, and typing goes on after it", () => {
  let state = open("\n");
  state = type(caret(state, 0, 0), "Call <2026-12-18 Fri> now");
  assert.equal(sourceOf(state), "Call <2026-12-18 Fri> now\n");
  const line = state.doc.child(0);
  assert.deepEqual(line.content.content.map((node) => node.type.name), ["text", "stamp", "text"]);
  assert.equal(line.textContent, "Call <2026-12-18 Fri> now");
  assert.deepEqual(where(state), [0, 10]);
  // Right beside the date, on either side, and through a change of the line.
  state = type(caret(state, 0, 6), "!");
  state = type(caret(state, 0, 5), "on ");
  state = type(caret(state, 0, 0), "* ");
  assert.equal(sourceOf(state), "* Call on <2026-12-18 Fri>! now\n");
  state = run(caret(state, 0, 9), deleteStamp(-1));
  assert.equal(sourceOf(state), "* Call on ! now\n");
  assert.deepEqual(where(state), [0, 8]);
  assert.equal(sourceOf(apply(state, state.tr)), "* Call on ! now\n");
});

test("dates read well, and move with what belongs to them", () => {
  const label = (text) => {
    const { attrs } = open(text).doc.child(0).child(0);
    return stampLabel(attrs, "2026-12-17");
  };
  assert.equal(label("<2026-12-18 Fri>"), "Fri 18 Dec");
  assert.equal(label("[2027-01-04]"), "Mon 4 Jan 2027");
  assert.equal(label("<2026-12-18 Fri 09:30-11:00 +1w>"), "Fri 18 Dec 09:30–11:00, every week");
  assert.equal(label("<2026-12-30 Wed 09:00>--<2027-01-02 Sat 18:00>"), "Wed 30 Dec 09:00 – Sat 2 Jan 2027 18:00");
  assert.equal(moveStamp("<2026-12-18 Fri 09:30 +2w -3d>", "2026-12-20"), "<2026-12-20 Sun 09:30 +2w -3d>");
  assert.equal(moveStamp("<2026-12-18 09:30>", "2026-12-20"), "<2026-12-20 09:30>");
  assert.equal(moveStamp("<2026-12-30 Wed>--<2027-01-02 Sat>", "2026-12-31"), "<2026-12-31 Thu>--<2027-01-03 Sun>");
  assert.equal(titleWithoutDates("Dentist <2026-12-18 Fri 09:30> in town [1/2]"), "Dentist in town [1/2]");
});
