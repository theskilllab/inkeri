// Tiptap nodes and marks for the continuous org editor.
//
// One top-level node per source line (or run of lines for blocks, drawers and
// tables). The node shapes mirror `DocNode` in `crates/core/src/org/doc.rs`;
// the attributes named `pre`, `post`, `begin`, `end` and `indent` hold the
// exact source characters around the editable text and are never shown.

import { Mark, Node } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { ViewMutationRecord } from "@tiptap/pm/view";

import { iconMarkup, icon } from "../ui/icons.ts";
import { dateChips, fullDateLabel, shortDateLabel, stampLabel, todayIso } from "../dates.ts";
import type { StampParts } from "../dates.ts";

/** What the node views call back into; set by the editor that owns them. */
export interface DocActions {
  cycleKeyword(position: number): void;
  toggleFold(position: number): void;
  /** Open the schedule picker for the heading at `position`. */
  schedule(position: number, anchor: HTMLElement): void;
  toggleCheckbox(position: number): void;
  isDone(keyword: string | null): boolean;
}

/**
 * Whether a change is in the buttons and labels around the text, which are
 * drawn here. One among the parts themselves is not from here: the system took
 * the line apart, and it has to be drawn again.
 */
const outside = (text: HTMLElement, dom: HTMLElement, mutation: ViewMutationRecord): boolean =>
  !text.contains(mutation.target) && !(mutation.type === "childList" && mutation.target === dom);

const hidden = (value: unknown) => ({ default: value, rendered: false });

export const OrgParagraph = Node.create({
  name: "paragraph",
  priority: 1000,
  group: "block",
  content: "inline*",
  addAttributes() {
    return { indent: hidden("") };
  },
  parseHTML() {
    return [{ tag: "p" }, { tag: "div.odoc-p" }];
  },
  renderHTML({ node }) {
    const indent = (node.attrs.indent as string).length;
    return [
      "div",
      {
        class: "odoc-p",
        style: indent > 0 ? `--indent:${indent}` : null,
      },
      0,
    ];
  },
});

export const OrgHeading = Node.create<{ actions: DocActions | null }>({
  name: "heading",
  group: "block",
  content: "inline*",
  defining: true,
  addOptions() {
    return { actions: null };
  },
  addAttributes() {
    return {
      level: hidden(1),
      keyword: hidden(null),
      priority: hidden(null),
      tags: hidden([]),
      pre: hidden(""),
      post: hidden(""),
    };
  },
  parseHTML() {
    return [1, 2, 3, 4, 5, 6].map((level) => ({
      tag: `h${level}`,
      attrs: { level },
    }));
  },
  renderHTML({ node }) {
    return ["div", { class: "odoc-h", "data-level": node.attrs.level }, 0];
  },
  addNodeView() {
    return ({ node, getPos }) => {
      const actions = this.options.actions;
      const dom = document.createElement("div");
      dom.className = "odoc-h";
      const fold = document.createElement("button");
      fold.type = "button";
      fold.className = "odoc-fold";
      fold.contentEditable = "false";
      fold.setAttribute("aria-label", "Fold or unfold this heading");
      fold.title = "Fold · Tab";
      fold.append(icon("chev"));
      const ellipsis = document.createElement("button");
      ellipsis.type = "button";
      ellipsis.className = "odoc-ellipsis";
      ellipsis.contentEditable = "false";
      ellipsis.textContent = "…";
      ellipsis.setAttribute("aria-label", "Show folded text");
      for (const button of [fold, ellipsis]) {
        button.addEventListener("mousedown", (event) => event.preventDefault());
        button.addEventListener("click", () => {
          const position = getPos();
          if (typeof position === "number") actions?.toggleFold(position);
        });
      }
      const schedule = document.createElement("button");
      schedule.type = "button";
      schedule.className = "odoc-sched";
      schedule.contentEditable = "false";
      schedule.setAttribute("aria-label", "Schedule this heading");
      schedule.title = "Schedule · Ctrl/⌘ Shift S";
      schedule.innerHTML = iconMarkup("cal");
      schedule.addEventListener("mousedown", (event) => event.preventDefault());
      schedule.addEventListener("click", () => {
        const position = getPos();
        if (typeof position === "number") actions?.schedule(position, schedule);
      });
      const keyword = document.createElement("button");
      keyword.type = "button";
      keyword.className = "odoc-kw";
      keyword.contentEditable = "false";
      const priority = document.createElement("span");
      priority.className = "odoc-prio";
      priority.contentEditable = "false";
      const text = document.createElement("span");
      text.className = "odoc-h-text";
      const tags = document.createElement("span");
      tags.className = "odoc-tags";
      tags.contentEditable = "false";
      dom.append(fold, keyword, priority, text, ellipsis, schedule, tags);

      keyword.addEventListener("mousedown", (event) => event.preventDefault());
      keyword.addEventListener("click", () => {
        const position = getPos();
        if (typeof position === "number") actions?.cycleKeyword(position);
      });

      const paint = (current: PMNode) => {
        const attrs = current.attrs;
        const word = (attrs.keyword as string | null) ?? null;
        dom.dataset.level = String(Math.min(attrs.level as number, 6));
        dom.dataset.state =
          word === null ? "none" : actions?.isDone(word) ? "done" : "open";
        keyword.hidden = word === null;
        keyword.textContent = word ?? "";
        keyword.dataset.keyword = word ?? "";
        keyword.setAttribute("aria-label", `Status ${word ?? "none"}: change`);
        priority.hidden = attrs.priority === null;
        priority.textContent = attrs.priority ? `#${attrs.priority}` : "";
        const list = (attrs.tags as string[]) ?? [];
        tags.hidden = list.length === 0;
        tags.replaceChildren(
          ...list.map((tag) => {
            const chip = document.createElement("span");
            chip.className = "odoc-tag";
            chip.textContent = tag;
            return chip;
          }),
        );
      };
      paint(node);

      return {
        dom,
        contentDOM: text,
        update: (updated) => {
          if (updated.type.name !== "heading") return false;
          paint(updated);
          return true;
        },
        ignoreMutation: (mutation) => outside(text, dom, mutation),
      };
    };
  },
});

export const OrgItem = Node.create<{ actions: DocActions | null }>({
  name: "item",
  group: "block",
  content: "inline*",
  defining: true,
  addOptions() {
    return { actions: null };
  },
  addAttributes() {
    return {
      indent: hidden(0),
      bullet: hidden("-"),
      checkbox: hidden(null),
      pre: hidden(""),
    };
  },
  parseHTML() {
    return [{ tag: "li" }];
  },
  renderHTML() {
    return ["div", { class: "odoc-li" }, 0];
  },
  addNodeView() {
    return ({ node, getPos }) => {
      const actions = this.options.actions;
      const dom = document.createElement("div");
      dom.className = "odoc-li";
      const marker = document.createElement("span");
      marker.className = "odoc-li-marker";
      marker.contentEditable = "false";
      const box = document.createElement("button");
      box.type = "button";
      box.className = "odoc-box";
      box.contentEditable = "false";
      box.setAttribute("role", "checkbox");
      const text = document.createElement("span");
      text.className = "odoc-li-text";
      dom.append(marker, box, text);

      box.addEventListener("mousedown", (event) => event.preventDefault());
      box.addEventListener("click", () => {
        const position = getPos();
        if (typeof position === "number") actions?.toggleCheckbox(position);
      });

      const paint = (current: PMNode) => {
        const attrs = current.attrs;
        const bullet = attrs.bullet as string;
        const state = attrs.checkbox as string | null;
        dom.style.setProperty("--indent", String(attrs.indent));
        marker.textContent = /^\d/.test(bullet) ? bullet : "•";
        box.hidden = state === null;
        box.dataset.state = state === "X" ? "on" : state === "-" ? "mixed" : "off";
        box.setAttribute(
          "aria-checked",
          state === "X" ? "true" : state === "-" ? "mixed" : "false",
        );
        box.setAttribute("aria-label", "Toggle checkbox");
        dom.classList.toggle("is-done", state === "X");
        // A box already marks the line; a number still says which one it is.
        marker.hidden = state !== null && !/^\d/.test(bullet);
      };
      paint(node);

      return {
        dom,
        contentDOM: text,
        update: (updated) => {
          if (updated.type.name !== "item") return false;
          paint(updated);
          return true;
        },
        ignoreMutation: (mutation) => outside(text, dom, mutation),
      };
    };
  },
});

export const OrgKeyword = Node.create({
  name: "keyword",
  group: "block",
  content: "text*",
  marks: "",
  defining: true,
  addAttributes() {
    return { key: hidden("TITLE"), pre: hidden("") };
  },
  renderHTML({ node }) {
    const key = node.attrs.key as string;
    return [
      "div",
      { class: "odoc-meta-line", "data-key": key },
      ["span", { class: "odoc-meta-key", contenteditable: "false" }, `#+${key}:`],
      ["span", { class: "odoc-meta-text" }, 0],
    ];
  },
});

function planningChip(kind: "closed" | "scheduled" | "deadline", label: string, extra = "") {
  const chip = document.createElement("span");
  chip.className = `odoc-chip odoc-chip-${kind}${extra}`;
  chip.append(
    icon(kind === "closed" ? "check" : kind === "scheduled" ? "clock" : "flag"),
    label,
  );
  return chip;
}

export const OrgPlanning = Node.create({
  name: "planning",
  group: "block",
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      src: hidden(""),
      scheduled: hidden(null),
      deadline: hidden(null),
      closed: hidden(null),
    };
  },
  renderHTML({ node }) {
    const { scheduled, deadline, closed } = node.attrs as Record<string, string | null>;
    const dom = document.createElement("div");
    dom.className = "odoc-planning";
    dom.title = node.attrs.src as string;
    if (closed) dom.append(planningChip("closed", `Closed ${shortDateLabel(closed)}`, " is-done"));
    for (const chip of dateChips(scheduled, deadline, todayIso(), closed !== null)) {
      dom.append(planningChip(chip.kind, chip.label, chip.state ? ` is-${chip.state}` : ""));
    }
    if (dom.childElementCount === 0) {
      const chip = document.createElement("span");
      chip.className = "odoc-chip";
      chip.textContent = "Planning";
      dom.append(chip);
    }
    return dom;
  },
});

/** A date in the text. `src` is how org writes it; the rest is derived. */
export const OrgStamp = Node.create({
  name: "stamp",
  group: "inline",
  inline: true,
  atom: true,
  // The caret goes past it, and a click on it changes the date.
  selectable: false,
  addAttributes() {
    return {
      src: hidden(""),
      active: hidden(true),
      date: hidden(""),
      time: hidden(null),
      endDate: hidden(null),
      endTime: hidden(null),
      repeat: hidden(null),
    };
  },
  extendNodeSchema(extension) {
    // Text taken out of a line has the date as it is written.
    return extension.name === "stamp"
      ? { leafText: (node: PMNode) => node.attrs.src as string }
      : {};
  },
  parseHTML() {
    return [
      {
        tag: "span[data-stamp]",
        getAttrs: (element) => ({ src: (element as HTMLElement).dataset.stamp }),
      },
    ];
  },
  renderHTML({ node }) {
    const src = node.attrs.src as string;
    const date = node.attrs.date as string;
    return [
      "span",
      {
        class: `odoc-stamp${node.attrs.active ? "" : " is-inactive"}`,
        "data-stamp": src,
        title: date ? `${fullDateLabel(date)} · Click to change` : null,
      },
      date ? stampLabel(node.attrs as unknown as StampParts, todayIso()) : src,
    ];
  },
});

export const OrgBlock = Node.create({
  name: "region",
  group: "block",
  content: "text*",
  marks: "",
  code: true,
  defining: true,
  whitespace: "pre",
  addAttributes() {
    return {
      name: hidden("src"),
      lang: hidden(""),
      begin: hidden(""),
      end: hidden(""),
      bare: hidden(false),
    };
  },
  parseHTML() {
    return [{ tag: "pre", preserveWhitespace: "full" }];
  },
  renderHTML({ node }) {
    const name = node.attrs.name as string;
    const label = name === "src" ? (node.attrs.lang as string) || "text" : name;
    return [
      "div",
      { class: "odoc-src", "data-name": name },
      [
        "div",
        {
          class: "odoc-src-head",
          contenteditable: "false",
          title: node.attrs.begin as string,
        },
        ["span", {}, label],
        ["button", { class: "odoc-copy", type: "button", tabindex: "-1" }, "Copy"],
      ],
      ["pre", { spellcheck: "false" }, ["code", 0]],
    ];
  },
});

export const OrgRaw = Node.create({
  name: "raw",
  group: "block",
  content: "text*",
  marks: "",
  code: true,
  whitespace: "pre",
  addAttributes() {
    return { role: hidden("meta") };
  },
  renderHTML({ node }) {
    return [
      "pre",
      { class: "odoc-raw", "data-role": node.attrs.role, spellcheck: "false" },
      0,
    ];
  },
});

// `n` records the nesting order of emphasis marks as written (`/*x*/` versus
// `*/x/*`); it is only set when a run carries two or more of them.
const emphasis = (name: string, tag: string, tags: string[]) =>
  Mark.create({
    name,
    addAttributes() {
      return { n: hidden(null) };
    },
    parseHTML() {
      return tags.map((entry) => ({ tag: entry }));
    },
    renderHTML() {
      return [tag, 0];
    },
  });

export const OrgBold = emphasis("bold", "strong", ["strong", "b"]);
export const OrgItalic = emphasis("italic", "em", ["em", "i"]);
export const OrgUnderline = emphasis("underline", "u", ["u"]);
export const OrgStrike = emphasis("strike", "s", ["s", "del", "strike"]);

export const OrgCode = Mark.create({
  name: "code",
  code: true,
  parseHTML() {
    return [{ tag: "code" }];
  },
  renderHTML() {
    return ["code", { class: "odoc-code" }, 0];
  },
});

export const OrgVerbatim = Mark.create({
  name: "verbatim",
  code: true,
  parseHTML() {
    return [{ tag: "kbd" }, { tag: "samp" }];
  },
  renderHTML() {
    return ["code", { class: "odoc-verbatim" }, 0];
  },
});

export const OrgLink = Mark.create({
  name: "link",
  inclusive: false,
  addAttributes() {
    return { target: hidden(""), bare: hidden(false) };
  },
  parseHTML() {
    return [
      {
        tag: "a[href]",
        getAttrs: (element) => ({
          target: (element as HTMLElement).getAttribute("href") ?? "",
          bare: false,
        }),
      },
    ];
  },
  renderHTML({ mark }) {
    const target = mark.attrs.target as string;
    return [
      "a",
      {
        class: /^[a-z][a-z0-9+.-]*:/i.test(target) && !/^id:/i.test(target) ? "odoc-link" : "odoc-link is-page",
        href: /^[a-z][a-z0-9+.-]*:/i.test(target) ? target : null,
        "data-target": target,
        title: `${target} · Ctrl/⌘-click to open`,
        rel: "noopener noreferrer",
      },
      0,
    ];
  },
});

export const docNodes = (actions: DocActions | null) => [
  OrgParagraph,
  OrgHeading.configure({ actions }),
  OrgItem.configure({ actions }),
  OrgKeyword,
  OrgPlanning,
  OrgStamp,
  OrgBlock,
  OrgRaw,
  OrgBold,
  OrgItalic,
  OrgUnderline,
  OrgStrike,
  OrgCode,
  OrgVerbatim,
  OrgLink,
];
