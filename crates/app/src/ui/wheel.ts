// Scrolling with a mouse on an iPad.
//
// The page itself cannot scroll, only the panels in it. For that case iPadOS
// can give a turn of the wheel to the page, where it is lost, while a finger
// on the same panel works (https://bugs.webkit.org/show_bug.cgi?id=284081).
// The page is still told of the wheel. So when nothing has moved shortly
// after, the panel under the pointer is moved from here.

/** How long the system gets to scroll by itself. */
const WAIT_MS = 60;
/** Turns closer together than this are one movement. */
const PAUSE_MS = 250;

/** The closest element around `target` that can still go that way. */
function scroller(target: EventTarget | null, dx: number, dy: number): HTMLElement | null {
  const sideways = Math.abs(dx) > Math.abs(dy);
  let element = target instanceof Element ? target : null;
  for (; element; element = element.parentElement) {
    if (!(element instanceof HTMLElement)) continue;
    const style = getComputedStyle(element);
    if (!/auto|scroll/.test(sideways ? style.overflowX : style.overflowY)) continue;
    const [at, room, by] = sideways
      ? [element.scrollLeft, element.scrollWidth - element.clientWidth, dx]
      : [element.scrollTop, element.scrollHeight - element.clientHeight, dy];
    if (by < 0 ? at > 0 : at < room - 1) return element;
    // At its end it keeps the wheel, as it would for a finger.
    if (room > 1 && /contain|none/.test(sideways ? style.overscrollBehaviorX : style.overscrollBehaviorY)) return null;
  }
  return null;
}

/** Looks after the wheel in the whole window. */
export function followWheel(): void {
  /** Who scrolls in this movement; not known at its start. */
  let by: "system" | "us" | null = null;
  let last = -PAUSE_MS;
  let timer = 0;
  let waiting: { target: EventTarget | null; dx: number; dy: number } | null = null;

  const move = () => {
    if (!waiting) return;
    const { target, dx, dy } = waiting;
    waiting = null;
    scroller(target, dx, dy)?.scrollBy({ left: dx, top: dy, behavior: "instant" });
  };

  document.addEventListener(
    "scroll",
    () => {
      // Before anything was moved from here, so the system does it.
      if (by === null && waiting) {
        by = "system";
        waiting = null;
        window.clearTimeout(timer);
      }
    },
    { capture: true, passive: true },
  );
  document.addEventListener(
    "wheel",
    (event) => {
      if (event.ctrlKey || event.defaultPrevented) return;
      if (event.timeStamp - last > PAUSE_MS) {
        // What is left of the movement before this one.
        window.clearTimeout(timer);
        move();
        by = null;
      }
      last = event.timeStamp;
      if (by === "system") return;
      // Lines rather than pixels, from some mice.
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 20 : 1;
      const first = waiting === null;
      waiting = {
        target: event.target,
        dx: (waiting?.dx ?? 0) + event.deltaX * unit,
        dy: (waiting?.dy ?? 0) + event.deltaY * unit,
      };
      if (by === "us") move();
      else if (first) {
        timer = window.setTimeout(() => {
          by = "us";
          move();
        }, WAIT_MS);
      }
    },
    { passive: true },
  );
}
