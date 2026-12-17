// The part of the screen the app can be seen in.
//
// iPadOS and iOS do not make the page smaller when a keyboard, or the bar of
// an external one, takes up part of the screen. They scroll the whole page
// instead, however little it wants to scroll, and the top bar goes with it.
// Scrolling it back would be a fight with the system at every key. So the app
// goes where the page was scrolled to, and is as high as what is left.

export interface Visible {
  top: number;
  bottom: number;
  width: number;
}

function covered(): VisualViewport | null {
  const view = window.visualViewport;
  // Zoomed in, the visible part is small because the person wants it so.
  if (!view || Math.abs(view.scale - 1) > 0.01) return null;
  return document.documentElement.clientHeight - view.height >= 1 ? view : null;
}

/** What can be seen, in the coordinates of `getBoundingClientRect`. */
export function visibleArea(): Visible {
  const view = covered();
  const top = view?.offsetTop ?? 0;
  return {
    top,
    bottom: view ? top + view.height : window.innerHeight,
    width: window.innerWidth,
  };
}

/**
 * Keeps the app inside the visible part through the `--view-*` properties of
 * `styles.css`. `onShrink` runs when there is less room than before.
 */
export function followVisibleArea(onShrink: () => void): void {
  const view = window.visualViewport;
  if (!view) return;
  const root = document.documentElement;
  const style = root.style;
  let height = Infinity;
  const update = () => {
    const now = covered();
    if (!now) {
      if (height === Infinity) return;
      height = Infinity;
      delete root.dataset.covered;
      for (const name of ["top", "bottom", "height"]) style.removeProperty(`--view-${name}`);
      // The page can stay scrolled after the keyboard has gone.
      window.scrollTo(0, 0);
      return;
    }
    const below = document.documentElement.clientHeight - now.offsetTop - now.height;
    // Less height than a browser's own bars take: a keyboard is out.
    if (root.clientHeight - now.height > 100) root.dataset.covered = "";
    else delete root.dataset.covered;
    style.setProperty("--view-top", `${now.offsetTop}px`);
    style.setProperty("--view-bottom", `${Math.max(0, below)}px`);
    style.setProperty("--view-height", `${now.height}px`);
    const shrunk = now.height < height;
    height = now.height;
    if (shrunk) onShrink();
  };
  view.addEventListener("resize", update);
  view.addEventListener("scroll", update);
  update();
}
