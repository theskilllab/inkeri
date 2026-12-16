import { create } from "./dom";

export interface DialogChoice {
  label: string;
  kind?: "primary" | "ghost";
  value: boolean;
}

export interface DialogOptions {
  title: string;
  body: string;
  choices: DialogChoice[];
  initialFocus?: number;
}

let activeCancel: (() => void) | null = null;
let activeNode: HTMLElement | null = null;

export function confirmDialog(
  title: string,
  body: string,
  confirmLabel: string,
): Promise<boolean> {
  return openDialog({
    title,
    body,
    choices: [
      { label: "Cancel", kind: "ghost", value: false },
      { label: confirmLabel, kind: "primary", value: true },
    ],
  });
}

export function openDialog(options: DialogOptions): Promise<boolean> {
  closeDialog();
  const previousFocus = document.activeElement as HTMLElement | null;
  return new Promise((resolve) => {
    const scrim = create("div", "dialog-scrim");
    scrim.dataset.visible = "true";
    const dialog = create("div", "dialog");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.setAttribute("aria-labelledby", "dialog-title");

    const title = create("h2", "dialog-title", options.title);
    title.id = "dialog-title";
    const body = create("p", "dialog-body", options.body);
    const actions = create("div", "dialog-actions");

    const buttons: HTMLButtonElement[] = [];
    const dispose = () => {
      scrim.removeEventListener("keydown", onKeyDown);
      scrim.remove();
      if (activeNode === scrim) {
        activeNode = null;
        activeCancel = null;
      }
      if (previousFocus?.isConnected) previousFocus.focus();
    };
    const finish = (value: boolean) => {
      dispose();
      resolve(value);
    };
    activeNode = scrim;
    activeCancel = () => finish(false);

    for (const choice of options.choices) {
      const button = create(
        "button",
        choice.kind === "primary" ? "primary" : "ghost",
        choice.label,
      );
      button.type = "button";
      button.addEventListener("click", () => finish(choice.value));
      buttons.push(button);
      actions.append(button);
    }

    dialog.append(title, body, actions);
    scrim.append(dialog);
    document.body.append(scrim);

    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        finish(false);
        return;
      }
      if (event.key !== "Tab" || buttons.length === 0) return;
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      event.preventDefault();
      const next = event.shiftKey
        ? index <= 0
          ? buttons.length - 1
          : index - 1
        : (index + 1) % buttons.length;
      buttons[next].focus();
    }

    scrim.addEventListener("keydown", onKeyDown);
    scrim.addEventListener("pointerdown", (event) => {
      if (event.target === scrim) finish(false);
    });

    const initial = options.initialFocus ?? 0;
    requestAnimationFrame(() => buttons[initial]?.focus());
  });
}

export function closeDialog(): void {
  activeCancel?.();
}

export function dialogOpen(): boolean {
  return activeNode !== null;
}
