import { create, element } from "./dom";

export interface ToastAction {
  label: string;
  run: () => void | Promise<void>;
}

export interface ToastOptions {
  duration?: number;
  action?: ToastAction;
  kind?: "info" | "error";
}

let timer: number | null = null;

function region(): HTMLElement {
  return element("toast-region");
}

function clearTimer(): void {
  if (timer !== null) {
    window.clearTimeout(timer);
    timer = null;
  }
}

export function dismissToast(): void {
  clearTimer();
  const host = region();
  host.replaceChildren();
  host.dataset.visible = "false";
}

/** Returns what takes this message away, if it is still the one on screen. */
export function showToast(message: string, options: ToastOptions = {}): () => void {
  clearTimer();
  const host = region();
  host.dataset.visible = "true";

  const toast = create("div", "toast");
  if (options.kind === "error") toast.dataset.kind = "error";

  const text = create("span", "toast-text", message);
  toast.append(text);

  if (options.action) {
    const action = create("button", "toast-action", options.action.label);
    action.type = "button";
    action.addEventListener("click", () => {
      dismissToast();
      void options.action?.run();
    });
    toast.append(action);
  }

  host.replaceChildren(toast);

  const duration =
    options.duration ?? (options.action ? 5000 : options.kind === "error" ? 5000 : 2200);
  timer = window.setTimeout(() => dismissToast(), duration);
  return () => {
    if (toast.isConnected) dismissToast();
  };
}
