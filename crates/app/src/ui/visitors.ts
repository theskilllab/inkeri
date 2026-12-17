// The round marks in the top bar for who else is on the open page, and the
// list they open.

import { activity, colourOf, initials, visitorName, visitorsLabel, type Visitor } from "../here";
import { create } from "./dom";
import { icon } from "./icons";
import { visibleArea } from "./viewport";

/** More than this many are counted. */
const SHOWN = 3;

export interface VisitorsButton {
  render(visitors: Visitor[]): void;
  close(): void;
}

function mark(visitor: Visitor, kind: string): HTMLElement {
  const node = create("span", `visitor-mark ${kind}`, initials(visitor));
  node.style.setProperty("--visitor", colourOf(visitor.device));
  return node;
}

/** Small marks for a page in the list, or nothing when nobody is on it. */
export function visitorDots(visitors: Visitor[]): HTMLElement | null {
  if (visitors.length === 0) return null;
  const dots = create("span", "visitor-dots");
  dots.setAttribute("role", "img");
  dots.setAttribute("aria-label", visitorsLabel(visitors));
  for (const visitor of visitors.slice(0, 2)) {
    const dot = mark(visitor, "visitor-dot");
    dot.textContent = [...initials(visitor)][0];
    dots.append(dot);
  }
  return dots;
}

export function createVisitorsButton(button: HTMLButtonElement): VisitorsButton {
  const panel = create("div", "sync-panel visitors-panel");
  panel.id = "visitors-panel";
  panel.hidden = true;
  panel.tabIndex = -1;
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "On this page");
  document.body.append(panel);
  button.hidden = true;
  button.title = "Who is on this page";
  button.setAttribute("aria-controls", panel.id);
  button.setAttribute("aria-haspopup", "dialog");
  button.setAttribute("aria-expanded", "false");

  let visitors: Visitor[] = [];
  let drawn = "";

  const place = () => {
    const box = button.getBoundingClientRect();
    const left = Math.min(box.left, window.innerWidth - panel.offsetWidth - 8);
    panel.style.setProperty("--top", `${box.bottom + 4}px`);
    panel.style.setProperty("--left", `${Math.max(8, left)}px`);
    panel.style.setProperty("--room", `${Math.max(200, visibleArea().bottom - box.bottom - 12)}px`);
  };

  const drawPanel = () => {
    if (panel.hidden) return;
    const rows = visitors.map((visitor) => {
      const row = create("div", "sync-row");
      const text = create("span", "sync-row-text");
      text.append(
        create("span", "sync-row-name", visitorName(visitor)),
        create("span", "sync-row-state", activity(visitor)),
      );
      const big = mark(visitor, "visitor-big");
      big.setAttribute("aria-hidden", "true");
      row.append(big, text);
      return row;
    });
    panel.replaceChildren(create("h3", "sync-heading", `On this page · ${visitors.length}`), ...rows);
    place();
  };

  const close = (refocus = false) => {
    if (panel.hidden) return;
    panel.hidden = true;
    button.setAttribute("aria-expanded", "false");
    if (refocus) button.focus();
  };

  button.addEventListener("click", () => {
    if (!panel.hidden) {
      close();
      return;
    }
    panel.hidden = false;
    button.setAttribute("aria-expanded", "true");
    drawPanel();
    panel.focus({ preventScroll: true });
  });
  document.addEventListener("pointerdown", (event) => {
    const target = event.target as Node;
    if (!panel.contains(target) && !button.contains(target)) close();
  });
  for (const node of [button, panel] as HTMLElement[]) {
    node.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || panel.hidden) return;
      event.preventDefault();
      event.stopPropagation();
      close(true);
    });
  }
  panel.addEventListener("focusout", (event) => {
    const next = event.relatedTarget as Node | null;
    if (next && !panel.contains(next) && !button.contains(next)) close();
  });
  window.addEventListener("resize", () => !panel.hidden && place());

  return {
    render(next) {
      // A caret that moves changes nothing here.
      const now = JSON.stringify(next.map(({ device, name, own, editing }) => [device, name, own, editing]));
      if (now === drawn) return;
      drawn = now;
      visitors = next;
      if (next.length === 0) close(button === document.activeElement || panel.contains(document.activeElement));
      button.hidden = next.length === 0;
      button.setAttribute("aria-label", visitorsLabel(next));
      const marks = next.slice(0, SHOWN).map((visitor) => {
        const node = mark(visitor, "visitor-avatar");
        node.dataset.editing = String(visitor.editing);
        const what = create("span", "visitor-what");
        what.append(icon(visitor.editing ? "pencil" : "eye"));
        node.append(what);
        return node;
      });
      if (next.length > SHOWN) marks.push(create("span", "visitor-more", `+${next.length - SHOWN}`));
      button.replaceChildren(...marks);
      drawPanel();
    },
    close,
  };
}
