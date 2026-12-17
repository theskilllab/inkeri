// On a Mac the app draws up to the top of its window: close, minimise and full
// screen are the system's own buttons, over the app's top bar, and the bar
// moves the window as a title bar would. `tauri.conf.json` places the buttons.

import { isMac, isTauri } from "./state";

/** `bars` are what the window can be dragged by. */
export async function joinTitleBar(bars: HTMLElement[]): Promise<void> {
  if (!isTauri || !isMac) return;
  const root = document.documentElement;
  // Before anything else, so that nothing is under the buttons at first.
  root.dataset.windowButtons = "";
  for (const bar of bars) bar.setAttribute("data-tauri-drag-region", "deep");
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const window = getCurrentWindow();
  // In full screen the system puts them away.
  const update = async () => {
    root.toggleAttribute("data-window-buttons", !(await window.isFullscreen()));
  };
  let later: ReturnType<typeof setTimeout> | undefined;
  globalThis.addEventListener("resize", () => {
    void update();
    clearTimeout(later);
    // Once more when the window has stopped moving.
    later = setTimeout(() => void update(), 700);
  });
  await update();
}
