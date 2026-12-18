// Scrolling with a mouse or trackpad on an iPad.
//
// The page itself cannot scroll, only the panels in it. For that case iPadOS
// can give a turn of the wheel to the page, where it is lost, while a finger
// on the same panel works (https://bugs.webkit.org/show_bug.cgi?id=284081).
// The page is still told of the wheel. So when the panel under the pointer
// has not moved shortly after, it is moved from here. Only that panel counts:
// with a keyboard attached the system may move the whole page a little
// instead, which is no scrolling of the note.
//
// None of this can be tried without an iPad, so what happened is kept for
// the report in Settings; see `wheelReport`.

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

const seen = { turns: 0, bySystem: 0, byApp: 0, nowhere: 0, last: "" };

/** What the wheel did since the app started, for a bug report. */
export function wheelReport(): string {
  const { turns, bySystem, byApp, nowhere, last } = seen;
  return `wheel: ${turns} turns, ${bySystem} scrolled by the system, ${byApp} by the app, ${nowhere} with nothing to scroll${last ? `; last ${last}` : ""}`;
}

/** Looks after the wheel in the whole window. */
export function followWheel(): void {
  /** Who scrolls in this movement; not known at its start. */
  let by: "system" | "us" | null = null;
  let last = -PAUSE_MS;
  let timer = 0;
  let waiting: { panel: HTMLElement; since: number; left: number; top: number; dx: number; dy: number } | null = null;
  /** The panel that scrolled last, and when. A browser may scroll before it tells of the wheel. */
  let scrolled: { panel: EventTarget | null; time: number } = { panel: null, time: 0 };
  document.addEventListener("scroll", (event) => (scrolled = { panel: event.target, time: performance.now() }), {
    capture: true,
    passive: true,
  });

  const settle = () => {
    window.clearTimeout(timer);
    if (!waiting) return;
    const { panel, since, left, top, dx, dy } = waiting;
    waiting = null;
    // The system has moved the panel itself, and will go on doing so.
    if (by === null) {
      const moved = panel.scrollLeft !== left || panel.scrollTop !== top;
      by = moved || (scrolled.panel === panel && scrolled.time >= since) ? "system" : "us";
    }
    if (by === "system") {
      seen.bySystem += 1;
      return;
    }
    seen.byApp += 1;
    panel.scrollBy({ left: dx, top: dy, behavior: "instant" });
  };

  document.addEventListener(
    "wheel",
    (event) => {
      if (event.ctrlKey || event.defaultPrevented) return;
      if (event.timeStamp - last > PAUSE_MS) {
        // What is left of the movement before this one.
        settle();
        by = null;
      }
      last = event.timeStamp;
      // Lines rather than pixels, from some mice.
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 20 : 1;
      const [dx, dy] = [event.deltaX * unit, event.deltaY * unit];
      seen.turns += 1;
      const panel = waiting?.panel ?? scroller(event.target, dx, dy);
      seen.last = `${Math.round(dx)},${Math.round(dy)} mode ${event.deltaMode} on ${panel ? panel.id || panel.className : "nothing"}`;
      if (!panel) {
        seen.nowhere += 1;
        return;
      }
      if (by === "system") {
        seen.bySystem += 1;
        return;
      }
      const first = waiting === null;
      waiting = {
        panel,
        // The wheel was turned some time before the page hears of it.
        since: waiting?.since ?? Math.min(event.timeStamp, performance.now()) - 30,
        left: waiting?.left ?? panel.scrollLeft,
        top: waiting?.top ?? panel.scrollTop,
        dx: (waiting?.dx ?? 0) + dx,
        dy: (waiting?.dy ?? 0) + dy,
      };
      if (by === "us") settle();
      else if (first) timer = window.setTimeout(settle, WAIT_MS);
    },
    { passive: true },
  );
}
