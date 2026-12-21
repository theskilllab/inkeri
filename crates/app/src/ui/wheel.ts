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
// A report from an iPad held sideways, with the mouse of a Mac beside it, had
// every turn of the wheel as one to the side: it seems to be told as the
// device lies and not as the screen is turned. So a turn to the side, where
// nothing goes that way, is taken for the one up or down it would be then.
//
// None of this can be tried without an iPad, so what happened is kept for
// the report in Settings; see `wheelReport`.

/** How long the system gets to scroll by itself. */
const WAIT_MS = 60;
/** A browser may have scrolled this long before it tells of the wheel. */
const LEAD_MS = 50;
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

/**
 * How far the screen is turned from the way the device is built: 0, 90, 180
 * or 270. An iPad is asked the old way first: in the app its
 * `screen.orientation` was seen to say 90 for both ways of lying sideways,
 * and 0 after it was turned over.
 */
function turnedBy(): number {
  const old = (window as { orientation?: unknown }).orientation;
  const angle = typeof old === "number" ? old : (screen.orientation?.angle ?? 0);
  return (angle + 360) % 360;
}

/** Whether the screen lies sideways, by its angle or, failing that, its shape. */
function sideways(angle: number): boolean {
  return angle === 90 || angle === 270 || window.innerWidth > window.innerHeight;
}

/** Both ways the angle can be read, for a bug report. */
function angles(): string {
  const old = (window as { orientation?: unknown }).orientation;
  return `window ${typeof old === "number" ? old : "none"}, screen ${screen.orientation?.angle ?? "none"} ${screen.orientation?.type ?? ""}`.trim();
}

const seen = { turns: 0, bySystem: 0, byApp: 0, nowhere: 0, sideways: 0, turned: 0, last: [] as string[] };

/** What the wheel did since the app started, for a bug report. */
export function wheelReport(): string {
  const { turns, bySystem, byApp, nowhere, sideways, turned, last } = seen;
  return [
    `wheel: ${turns} turns, ${bySystem} scrolled by the system, ${byApp} by the app, ${nowhere} with nothing to scroll`,
    `${sideways} to the side, ${turned} of them taken as up or down; screen turned by ${turnedBy()} (${angles()})`,
    ...last,
  ].join("\n");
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
      // The clock of the page, not the time on the event: on an iPad the two
      // drift apart while the device sleeps, and then every scroll there
      // ever was seemed to follow the wheel, which was left to a system
      // that does nothing with it.
      const now = performance.now();
      if (now - last > PAUSE_MS) {
        // What is left of the movement before this one.
        settle();
        by = null;
      }
      last = now;
      // Lines rather than pixels, from some mice.
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 20 : 1;
      const [across, along] = [event.deltaX, event.deltaY];
      const [dx, dy] = [across * unit, along * unit];
      seen.turns += 1;
      // The wheel may be told to the page and not to what the pointer is on.
      const under = event.target instanceof Element && event.target !== document.documentElement
        ? event.target
        : document.elementFromPoint(event.clientX, event.clientY);
      let panel = waiting?.panel ?? scroller(under, dx, dy);
      let [byX, byY] = [dx, dy];
      const toSide = Math.abs(dx) > 4 * Math.abs(dy);
      if (toSide) seen.sideways += 1;
      const angle = turnedBy();
      if (!panel && toSide && sideways(angle)) {
        // Which way is down was found by trying: with the screen turned by
        // 90, a turn that goes down upright comes as one to the right, and
        // turned the other way as one to the left.
        const down = angle === 270 ? -dx : dx;
        panel = scroller(under, 0, down);
        if (panel) {
          [byX, byY] = [0, down];
          seen.turned += 1;
        }
      }
      const name = (element: Element | null) => (element ? `${element.tagName.toLowerCase()}#${element.id}` : "nothing");
      seen.last = [
        ...seen.last.slice(-5),
        `${Math.round(dx)},${Math.round(dy)} mode ${event.deltaMode} at ${Math.round(event.clientX)},${Math.round(event.clientY)} on ${name(under)}, scrolls ${name(panel)}, ${by ?? "undecided"}, clocks ${Math.round(event.timeStamp - now)} apart`,
      ];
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
        since: waiting?.since ?? now - LEAD_MS,
        left: waiting?.left ?? panel.scrollLeft,
        top: waiting?.top ?? panel.scrollTop,
        dx: (waiting?.dx ?? 0) + byX,
        dy: (waiting?.dy ?? 0) + byY,
      };
      if (by === "us") settle();
      else if (first) timer = window.setTimeout(settle, WAIT_MS);
    },
    { passive: true },
  );
}
