// Dragging a line to another place in the page: a heading with all that is
// under it, a list item with its sub-items, or a line of text.
//
// A line is taken by its grip and by nothing else, so that a press on text
// is always for writing. The grip is in the room the page has to the left
// of the line: with a mouse beside the line the pointer is over, and, as a
// finger cannot hover, on a touch screen beside the line the caret is in.
// What is dragged follows the pointer, and a line shows where it would go.
//
// Pointer events, so a mouse and a finger do the same; the grip takes no
// part in scrolling by touch (`touch-action` in `doc.css`).

import { Plugin } from "@tiptap/pm/state";

import { endOf, firstMovable, moveLines } from "./move";

/** Lines that have a grip. */
const MOVABLE = ["heading", "item", "paragraph", "region"];
/** A pointer has to go this far before it drags. */
const SLOP = 6;
/** Near the top or bottom of the page it scrolls, this much a frame at most. */
const EDGE = 48;
const SPEED = 14;
const GRIP =
  '<svg viewBox="0 0 16 24" width="16" height="24" aria-hidden="true"><g fill="currentColor"><circle cx="5.5" cy="7" r="1.4"/><circle cx="10.5" cy="7" r="1.4"/><circle cx="5.5" cy="12" r="1.4"/><circle cx="10.5" cy="12" r="1.4"/><circle cx="5.5" cy="17" r="1.4"/><circle cx="10.5" cy="17" r="1.4"/></g></svg>';

interface Drag {
  pointer: number;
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
  /** A picture of what is dragged, under the pointer. */
  card: HTMLElement | null;
  /** How far the pointer is below the top of the card. */
  held: number;
  lifted: HTMLElement[];
  frame: number;
}

export function dragPlugin(): Plugin {
  return new Plugin({
    view(view) {
      let drag: Drag | null = null;
      /** The line the grip is for. */
      let gripped: number | null = null;
      const root = document.documentElement;
      const dom = view.dom as HTMLElement;
      const hovers = window.matchMedia("(hover: hover) and (pointer: fine)");
      const grip = document.createElement("div");
      grip.className = "odoc-grip";
      grip.title = "Drag to move";
      grip.innerHTML = GRIP;
      grip.hidden = true;
      document.body.append(grip);

      const lineAt = (index: number): HTMLElement | null => {
        const { doc } = view.state;
        if (index < 0 || index >= doc.childCount) return null;
        let position = 0;
        for (let at = 0; at < index; at += 1) position += doc.child(at).nodeSize;
        const found = view.nodeDOM(position);
        return found instanceof HTMLElement ? found : null;
      };

      const linesOf = (from: number, end: number): HTMLElement[] => {
        const found: HTMLElement[] = [];
        for (let at = from; at < end; at += 1) {
          const line = lineAt(at);
          if (line) found.push(line);
        }
        return found;
      };

      /** Puts the grip beside the line `index`, or away. */
      const showGrip = (index: number | null) => {
        const { doc } = view.state;
        const line = index === null ? null : lineAt(index);
        const box = line?.getBoundingClientRect();
        const seen = dom.closest(".editor-region")?.getBoundingClientRect();
        if (
          index === null ||
          !view.editable ||
          !box ||
          box.height === 0 ||
          index < firstMovable(doc) ||
          !MOVABLE.includes(doc.child(index).type.name) ||
          (seen && (box.top < seen.top - 4 || box.top > seen.bottom - 12))
        ) {
          gripped = null;
          grip.hidden = true;
          return;
        }
        gripped = index;
        grip.hidden = false;
        const page = dom.getBoundingClientRect();
        const style = getComputedStyle(line!);
        const first = Number.parseFloat(style.lineHeight) || box.height;
        // To the left of what the line has there itself: the fold arrow of a
        // heading is in the gutter, a bullet in the line.
        const gutter = Number.parseFloat(getComputedStyle(dom).getPropertyValue("--odoc-gutter")) || 0;
        const left = box.left - (line!.classList.contains("odoc-h") ? gutter : 4) - grip.offsetWidth;
        grip.style.left = `${Math.max(page.left, left)}px`;
        grip.style.top = `${box.top + Number.parseFloat(style.paddingTop || "0") + (first - grip.offsetHeight) / 2}px`;
      };

      /** The line the pointer is over the upper half of, or the end. */
      const place = (y: number): { index: number; top: number } => {
        const { doc } = view.state;
        let last = { index: doc.childCount, top: dom.getBoundingClientRect().bottom };
        let found: { index: number; top: number } | null = null;
        doc.forEach((_node, offset, index) => {
          if (found || index < firstMovable(doc)) return;
          const line = view.nodeDOM(offset);
          if (!(line instanceof HTMLElement)) return;
          const box = line.getBoundingClientRect();
          // Folded away.
          if (box.height === 0) return;
          if (y < box.top + box.height / 2) found = { index, top: box.top };
          else last = { index: doc.childCount, top: box.bottom };
        });
        return found ?? last;
      };

      /** The line of the page at this height. */
      const lineUnder = (y: number): number | null => {
        const { doc } = view.state;
        let found: number | null = null;
        doc.forEach((_node, offset, index) => {
          if (found !== null) return;
          const line = view.nodeDOM(offset);
          if (!(line instanceof HTMLElement)) return;
          const box = line.getBoundingClientRect();
          if (box.height > 0 && y >= box.top && y < box.bottom) found = index;
        });
        return found;
      };

      const stop = () => {
        if (!drag) return;
        window.cancelAnimationFrame(drag.frame);
        drag.line?.remove();
        drag.card?.remove();
        for (const line of drag.lifted) line.classList.remove("is-lifted");
        if (grip.hasPointerCapture(drag.pointer)) grip.releasePointerCapture(drag.pointer);
        delete root.dataset.dragging;
        drag = null;
      };

      /** Where it would go now, and the card and the line that show it. */
      const aim = () => {
        if (!drag?.active || drag.given) return;
        const { index, top } = place(drag.y);
        // Onto itself is no move.
        drag.to = index >= drag.from && index <= drag.end ? null : index;
        if (drag.card) drag.card.style.top = `${drag.y - drag.held}px`;
        if (drag.line) {
          const page = dom.getBoundingClientRect();
          drag.line.hidden = drag.to === null;
          drag.line.style.top = `${top - 1}px`;
          drag.line.style.left = `${page.left}px`;
          drag.line.style.width = `${page.width}px`;
        }
      };

      /** Every frame, as the page scrolls under a pointer that is held still. */
      const show = () => {
        if (!drag?.active || drag.given) return;
        const scroller = dom.closest<HTMLElement>(".editor-region");
        if (scroller) {
          const box = scroller.getBoundingClientRect();
          const over = drag.y < box.top + EDGE ? drag.y - box.top - EDGE : drag.y > box.bottom - EDGE ? drag.y - box.bottom + EDGE : 0;
          if (over !== 0) scroller.scrollTop += Math.max(-SPEED, Math.min(SPEED, over / 3));
        }
        aim();
        drag.frame = window.requestAnimationFrame(show);
      };

      const lift = (held: Drag) => {
        held.active = true;
        root.dataset.dragging = "";
        grip.setPointerCapture(held.pointer);
        grip.hidden = true;
        held.lifted = linesOf(held.from, held.end);
        const first = held.lifted[0];
        if (first) {
          const box = first.getBoundingClientRect();
          const card = document.createElement("div");
          // As the page, for the looks of what is in it.
          card.className = "odoc odoc-card";
          card.style.left = `${box.left}px`;
          card.style.width = `${box.width}px`;
          // All of it, as it is on the page; what is too long fades out.
          for (const line of held.lifted) card.append(line.cloneNode(true));
          held.held = Math.max(0, Math.min(box.height, held.y - box.top));
          card.style.top = `${held.y - held.held}px`;
          document.body.append(card);
          if (card.scrollHeight > card.clientHeight + 1) card.dataset.long = "";
          held.card = card;
        }
        for (const line of held.lifted) line.classList.add("is-lifted");
        held.line = document.createElement("div");
        held.line.className = "odoc-drop";
        document.body.append(held.line);
        held.frame = window.requestAnimationFrame(show);
      };

      const onDown = (event: PointerEvent) => {
        if (drag || event.button !== 0 || gripped === null || !view.editable) return;
        // The text keeps the caret, and a keyboard stays where it is.
        event.preventDefault();
        drag = {
          pointer: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          from: gripped,
          end: endOf(view.state.doc, gripped),
          to: null,
          active: false,
          given: false,
          line: null,
          card: null,
          held: 0,
          lifted: [],
          frame: 0,
        };
      };

      const onMove = (event: PointerEvent) => {
        if (!drag || event.pointerId !== drag.pointer) return;
        const far = Math.hypot(event.clientX - drag.x, event.clientY - drag.y) >= SLOP;
        drag.y = event.clientY;
        if (!drag.active) {
          if (!far) return;
          lift(drag);
        }
        // Not left to the next frame: it may be let go before that.
        aim();
        event.preventDefault();
      };

      const onUp = (event: PointerEvent) => {
        if (!drag || event.pointerId !== drag.pointer) return;
        if (event.type === "pointerup") {
          drag.y = event.clientY;
          aim();
        }
        const { active, given, from, end, to } = drag;
        stop();
        if (!active) return;
        const tr = event.type === "pointerup" && !given && to !== null ? moveLines(view.state, from, end, to) : null;
        if (tr) view.dispatch(tr);
        else settle();
      };

      const onKey = (event: KeyboardEvent) => {
        if (!drag?.active || event.key !== "Escape") return;
        // The press is still on; it only ends without a move.
        drag.given = true;
        drag.line?.remove();
        drag.card?.remove();
        for (const line of drag.lifted) line.classList.remove("is-lifted");
        event.preventDefault();
      };

      /** Where the grip belongs now: by the caret for a finger, by the pointer for a mouse. */
      let pointerY: number | null = null;
      const settle = () => {
        if (drag?.active) return;
        if (hovers.matches) showGrip(pointerY === null ? null : lineUnder(pointerY));
        else {
          const { $head } = view.state.selection;
          showGrip(view.hasFocus() && $head.depth >= 1 ? $head.index(0) : null);
        }
      };

      const onHover = (event: MouseEvent) => {
        if (!hovers.matches || drag) return;
        pointerY = event.clientY;
        settle();
      };
      const onLeave = (event: MouseEvent) => {
        if (event.relatedTarget instanceof Node && (grip.contains(event.relatedTarget) || dom.contains(event.relatedTarget))) return;
        pointerY = null;
        settle();
      };
      // Typing takes it out of the way of the text.
      const onType = () => {
        if (!hovers.matches || drag) return;
        pointerY = null;
        showGrip(null);
      };
      const onScroll = () => settle();
      const onBlur = () => window.setTimeout(settle, 0);

      grip.addEventListener("pointerdown", onDown);
      grip.addEventListener("mouseleave", onLeave);
      dom.addEventListener("mousemove", onHover);
      dom.addEventListener("mouseleave", onLeave);
      dom.addEventListener("keydown", onType);
      dom.addEventListener("focus", onBlur);
      dom.addEventListener("blur", onBlur);
      document.addEventListener("scroll", onScroll, true);
      window.addEventListener("resize", onScroll);
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
      window.addEventListener("keydown", onKey, true);
      return {
        update() {
          settle();
        },
        destroy() {
          stop();
          grip.remove();
          dom.removeEventListener("mousemove", onHover);
          dom.removeEventListener("mouseleave", onLeave);
          dom.removeEventListener("keydown", onType);
          dom.removeEventListener("focus", onBlur);
          dom.removeEventListener("blur", onBlur);
          document.removeEventListener("scroll", onScroll, true);
          window.removeEventListener("resize", onScroll);
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          window.removeEventListener("pointercancel", onUp);
          window.removeEventListener("keydown", onKey, true);
        },
      };
    },
  });
}
