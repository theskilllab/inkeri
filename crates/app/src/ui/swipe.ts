// Swipes from the left edge of the screen.
//
// On a phone a swipe goes back, to the list the note is from, and the note
// follows the finger over it; a swipe to the left on the list leads to the
// note again. On an iPad it brings the sidebar in, and a swipe
// the other way on the sidebar puts it away.

export interface Slide {
  /** What moves with the finger. */
  element: HTMLElement;
  /** The finger began to move it. */
  begin(): void;
  /** It was let go too early, and is back where it was. */
  cancel(): void;
  /** It is off the screen. */
  finish(): void;
}

export interface Swipes {
  /** What a swipe from the edge slides away, on a phone. */
  back(): Slide | null;
  /** A swipe from the edge elsewhere; says whether it did something. */
  open(): boolean;
  /** A swipe to the left that began at `target`. */
  close(target: Element): boolean;
}

/** How near the edge a swipe has to begin. */
const EDGE = 28;
/** A finger has to go this far sideways before it is a swipe. */
const SLOP = 12;
const OPEN_AFTER = 44;
const SLIDE_MS = 180;

export function attachSwipes(swipes: Swipes): void {
  let start: { x: number; y: number; time: number; edge: boolean; target: Element } | null = null;
  let slide: Slide | null = null;
  let sideways = false;
  let last = { x: 0, time: 0, speed: 0 };

  const settle = (moving: Slide, away: boolean) => {
    const { element } = moving;
    element.style.transition = `transform ${SLIDE_MS}ms ease-out`;
    element.style.transform = away ? "translateX(100%)" : "translateX(0)";
    window.setTimeout(() => {
      // First what shows next, then the element is let go, so nothing jumps.
      if (away) moving.finish();
      else moving.cancel();
      element.style.transition = "";
      element.style.transform = "";
    }, SLIDE_MS);
  };

  document.addEventListener(
    "touchstart",
    (event) => {
      const touch = event.touches[0];
      // Another finger does not take over what the first one moves.
      if (slide) return;
      start = null;
      sideways = false;
      if (event.touches.length !== 1 || !(event.target instanceof Element)) return;
      // The grip a line is dragged by is at the edge too; see `doc/drag.ts`.
      if (event.target.closest(".odoc-grip")) return;
      start = {
        x: touch.clientX,
        y: touch.clientY,
        time: event.timeStamp,
        edge: touch.clientX <= EDGE,
        target: event.target,
      };
      last = { x: touch.clientX, time: event.timeStamp, speed: 0 };
    },
    { passive: true },
  );

  document.addEventListener(
    "touchmove",
    (event) => {
      // A line of the page is being dragged; see `doc/drag.ts`.
      if (!slide && "dragging" in document.documentElement.dataset) start = null;
      if (!start) return;
      const touch = event.touches[0];
      const [dx, dy] = [touch.clientX - start.x, touch.clientY - start.y];
      if (!sideways) {
        if (Math.abs(dy) > SLOP && Math.abs(dy) >= Math.abs(dx)) start = null;
        if (!start || Math.abs(dx) < SLOP || Math.abs(dx) < 1.5 * Math.abs(dy)) return;
        sideways = true;
        if (dx > 0 && start.edge) {
          slide = swipes.back();
          slide?.begin();
        }
      }
      if (slide) {
        const elapsed = event.timeStamp - last.time;
        if (elapsed > 0) last = { x: touch.clientX, time: event.timeStamp, speed: (touch.clientX - last.x) / elapsed };
        slide.element.style.transition = "none";
        slide.element.style.transform = `translateX(${Math.max(0, dx)}px)`;
        return;
      }
      if (dx > OPEN_AFTER && start.edge) {
        if (swipes.open()) start = null;
      } else if (dx < -OPEN_AFTER && swipes.close(start.target)) start = null;
    },
    { passive: true },
  );

  const end = (event: TouchEvent) => {
    // The finger that moves it is still down.
    if (slide && event.touches.length > 0 && event.type === "touchend") return;
    const moving = slide;
    const began = start;
    slide = null;
    start = null;
    if (!moving) return;
    if (!began) {
      settle(moving, false);
      return;
    }
    const dx = (event.changedTouches[0]?.clientX ?? began.x) - began.x;
    const far = dx > window.innerWidth * 0.35;
    const flicked = last.speed > 0.4 && dx > 40;
    settle(moving, event.type === "touchend" && (far || flicked));
  };
  document.addEventListener("touchend", end, { passive: true });
  document.addEventListener("touchcancel", end, { passive: true });
}
