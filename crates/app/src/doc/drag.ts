// Dragging a heading by its fold arrow, or a list item by its bullet or
// checkbox, to another place in the page. A line shows where it would go.
//
// Pointer events, so a mouse and a finger do the same; the handles take no
// part in scrolling by touch (`touch-action` in `doc.css`). A press without
// a move stays the click it was.

import { Plugin } from "@tiptap/pm/state";

import { endOf, firstMovable, moveLines } from "./move";

const HANDLES = ".odoc-fold, .odoc-li-marker, .odoc-box";
/** A pointer has to go this far before it drags. */
const SLOP = 8;
/** Near the top or bottom of the page it scrolls, this much a frame at most. */
const EDGE = 48;
const SPEED = 14;

interface Drag {
  pointer: number;
  handle: HTMLElement;
  x: number;
  y: number;
  from: number;
  end: number;
  /** The line it would go before, once it is being dragged. */
  to: number | null;
  active: boolean;
  /** Escape was pressed: it goes nowhere, whatever is done until it is let go. */
  given: boolean;
  line: HTMLElement | null;
  lifted: HTMLElement[];
  frame: number;
}

export function dragPlugin(): Plugin {
  return new Plugin({
    view(view) {
      let drag: Drag | null = null;
      const root = document.documentElement;

      const linesOf = (from: number, end: number): HTMLElement[] => {
        const found: HTMLElement[] = [];
        view.state.doc.forEach((_node, offset, index) => {
          if (index < from || index >= end) return;
          const dom = view.nodeDOM(offset);
          if (dom instanceof HTMLElement) found.push(dom);
        });
        return found;
      };

      /** The line the pointer is over the upper half of, or the end. */
      const place = (y: number): { index: number; top: number } => {
        const { doc } = view.state;
        let last = { index: doc.childCount, top: view.dom.getBoundingClientRect().bottom };
        let found: { index: number; top: number } | null = null;
        doc.forEach((_node, offset, index) => {
          if (found || index < firstMovable(doc)) return;
          const dom = view.nodeDOM(offset);
          if (!(dom instanceof HTMLElement)) return;
          const box = dom.getBoundingClientRect();
          // Folded away.
          if (box.height === 0) return;
          if (y < box.top + box.height / 2) found = { index, top: box.top };
          else last = { index: doc.childCount, top: box.bottom };
        });
        return found ?? last;
      };

      const stop = () => {
        if (!drag) return;
        window.cancelAnimationFrame(drag.frame);
        drag.line?.remove();
        for (const dom of drag.lifted) dom.classList.remove("is-lifted");
        if (drag.handle.hasPointerCapture(drag.pointer)) drag.handle.releasePointerCapture(drag.pointer);
        delete root.dataset.dragging;
        drag = null;
      };

      const show = () => {
        if (!drag?.active || drag.given) return;
        const scroller = view.dom.closest<HTMLElement>(".editor-region");
        if (scroller) {
          const box = scroller.getBoundingClientRect();
          const over = drag.y < box.top + EDGE ? drag.y - box.top - EDGE : drag.y > box.bottom - EDGE ? drag.y - box.bottom + EDGE : 0;
          if (over !== 0) scroller.scrollTop += Math.max(-SPEED, Math.min(SPEED, over / 3));
        }
        const { index, top } = place(drag.y);
        // Onto itself is no move.
        drag.to = index >= drag.from && index <= drag.end ? null : index;
        if (drag.line) {
          const page = view.dom.getBoundingClientRect();
          drag.line.hidden = drag.to === null;
          drag.line.style.top = `${top - 1}px`;
          drag.line.style.left = `${page.left}px`;
          drag.line.style.width = `${page.width}px`;
        }
        drag.frame = window.requestAnimationFrame(show);
      };

      const onDown = (event: PointerEvent) => {
        if (drag || event.button !== 0 || !view.editable || !(event.target instanceof Element)) return;
        const handle = event.target.closest<HTMLElement>(HANDLES);
        const line = handle?.closest<HTMLElement>(".odoc-h, .odoc-li");
        if (!handle || !line || line.parentElement !== view.dom) return;
        const from = view.state.doc.resolve(view.posAtDOM(line, 0)).index(0);
        if (from < firstMovable(view.state.doc)) return;
        drag = {
          pointer: event.pointerId,
          handle,
          x: event.clientX,
          y: event.clientY,
          from,
          end: endOf(view.state.doc, from),
          to: null,
          active: false,
          given: false,
          line: null,
          lifted: [],
          frame: 0,
        };
      };

      const onMove = (event: PointerEvent) => {
        if (!drag || event.pointerId !== drag.pointer) return;
        if (!drag.active) {
          const [dx, dy] = [event.clientX - drag.x, event.clientY - drag.y];
          if (Math.hypot(dx, dy) < SLOP) return;
          // Sideways is something else: a swipe, or nothing.
          if (Math.abs(dx) > Math.abs(dy)) {
            stop();
            return;
          }
          drag.active = true;
          root.dataset.dragging = "";
          drag.handle.setPointerCapture(drag.pointer);
          drag.lifted = linesOf(drag.from, drag.end);
          for (const dom of drag.lifted) dom.classList.add("is-lifted");
          drag.line = document.createElement("div");
          drag.line.className = "odoc-drop";
          document.body.append(drag.line);
          drag.frame = window.requestAnimationFrame(show);
        }
        drag.y = event.clientY;
        event.preventDefault();
      };

      const onUp = (event: PointerEvent) => {
        if (!drag || event.pointerId !== drag.pointer) return;
        const { active, given, from, end, to } = drag;
        stop();
        if (!active) return;
        // What the press would have done otherwise: fold, or tick.
        const swallow = (click: Event) => {
          click.stopPropagation();
          click.preventDefault();
        };
        window.addEventListener("click", swallow, { capture: true, once: true });
        // Let go somewhere else, there is no click to take.
        window.setTimeout(() => window.removeEventListener("click", swallow, true), 50);
        const tr = event.type === "pointerup" && !given && to !== null ? moveLines(view.state, from, end, to) : null;
        if (tr) view.dispatch(tr);
      };

      const onKey = (event: KeyboardEvent) => {
        if (!drag?.active || event.key !== "Escape") return;
        // The press is still on: what it ends in is no click either.
        drag.given = true;
        drag.line?.remove();
        for (const dom of drag.lifted) dom.classList.remove("is-lifted");
        event.preventDefault();
      };

      const dom = view.dom as HTMLElement;
      dom.addEventListener("pointerdown", onDown);
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
      window.addEventListener("keydown", onKey, true);
      return {
        destroy() {
          stop();
          dom.removeEventListener("pointerdown", onDown);
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          window.removeEventListener("pointercancel", onUp);
          window.removeEventListener("keydown", onKey, true);
        },
      };
    },
  });
}
