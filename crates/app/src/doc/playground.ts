// Stand-alone page for trying the continuous editor (`doc.html`): the
// formatted document on the left, its live org source on the right. Either
// side can be edited. It is not wired into the app shell yet.

import { loadBridge } from "../wasm";
import { createDocEditor } from "./editor";
import type { DocEditor } from "./editor";
import "./doc.css";

const START = `#+TITLE: Try the continuous editor

* What to try
Type org syntax and watch it take effect: a line starting with =* = becomes a
heading, =- [ ]= becomes a checkbox, and closing a pair of stars makes *bold*.
- [ ] Click this checkbox
- [ ] Press Ctrl/Cmd+Enter on a heading to cycle its status
- [ ] Edit the source on the right

* TODO A heading with tags                                          :demo:
SCHEDULED: <2026-12-01 Tue>

#+begin_src sh
echo "source blocks stay exactly as written"
#+end_src
`;

const element = document.querySelector<HTMLElement>("#editor")!;
const source = document.querySelector<HTMLTextAreaElement>("#source")!;
const stats = document.querySelector<HTMLElement>("#stats")!;

const inner = await loadBridge();
let lastCall = 0;
const bridge = {
  request(payload: unknown) {
    const started = performance.now();
    const response = inner.request(payload);
    lastCall = performance.now() - started;
    return response;
  },
};

let doc: DocEditor | null = null;
let name = "untitled.org";

function report(text: string): void {
  const lines = text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
  const nodes = doc?.editor.state.doc.childCount ?? 0;
  stats.textContent = `${name} · ${lines} lines · ${nodes} blocks · last sync ${lastCall.toFixed(1)} ms`;
}

function open(text: string, label: string): void {
  name = label;
  doc?.destroy();
  doc = createDocEditor(element, bridge, text, {
    onChange: (next) => {
      if (document.activeElement !== source) source.value = next;
      report(next);
    },
  });
  source.value = text;
  report(text);
  // For manual checks and browser tests.
  Object.assign(window, { __doc: doc });
}

source.addEventListener("input", () => {
  doc?.setText(source.value);
  report(source.value);
});

document.querySelector<HTMLInputElement>("#file")!.addEventListener("change", async (event) => {
  const file = (event.target as HTMLInputElement).files?.[0];
  if (file) open(await file.text(), file.name);
});

document.querySelector("#block")!.addEventListener("click", () => doc?.insertBlock(""));

document.querySelector("#download")!.addEventListener("click", () => {
  if (!doc) return;
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([doc.getText()], { type: "text/plain" }));
  link.download = name;
  link.click();
  URL.revokeObjectURL(link.href);
});

open(START, "untitled.org");
