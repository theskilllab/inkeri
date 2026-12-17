// A short list of actions that opens beside a button.

import { create } from "./dom";
import { icon, type IconName } from "./icons";
import { visibleArea } from "./viewport";

export interface MenuItem {
  label: string;
  icon: IconName;
  danger?: boolean;
  run(): void;
}

let closeOpen: (() => void) | null = null;

export function openMenu(anchor: HTMLElement, label: string, items: MenuItem[]): void {
  closeOpen?.();
  const menu = create("div", "menu");
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", label);
  const buttons = items.map((item) => {
    const button = create("button", `menu-item${item.danger ? " is-danger" : ""}`);
    button.type = "button";
    button.setAttribute("role", "menuitem");
    button.append(icon(item.icon), create("span", "", item.label));
    button.addEventListener("click", () => {
      close(true);
      item.run();
    });
    menu.append(button);
    return button;
  });

  const close = (refocus: boolean) => {
    if (closeOpen === null) return;
    closeOpen = null;
    document.removeEventListener("pointerdown", outside, true);
    window.removeEventListener("resize", dismiss);
    menu.remove();
    anchor.setAttribute("aria-expanded", "false");
    if (refocus && anchor.isConnected) anchor.focus();
  };
  const dismiss = () => close(false);
  const outside = (event: Event) => {
    if (event.target instanceof Node && !menu.contains(event.target)) close(false);
  };
  closeOpen = dismiss;

  menu.addEventListener("keydown", (event) => {
    event.stopPropagation();
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const move = (index: number) => {
      event.preventDefault();
      buttons[(index + buttons.length) % buttons.length].focus();
    };
    if (event.key === "Escape") {
      event.preventDefault();
      close(true);
    } else if (event.key === "ArrowDown") move(current + 1);
    else if (event.key === "ArrowUp") move(current - 1);
    else if (event.key === "Home") move(0);
    else if (event.key === "End") move(-1);
    else if (event.key === "Tab") close(false);
  });

  document.body.append(menu);
  anchor.setAttribute("aria-expanded", "true");
  const seen = visibleArea();
  const at = anchor.getBoundingClientRect();
  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  menu.style.left = `${Math.max(8, Math.min(at.right - width, window.innerWidth - width - 8))}px`;
  menu.style.top = `${
    at.bottom + 4 + height > seen.bottom - 8
      ? Math.max(seen.top + 8, at.top - height - 4)
      : at.bottom + 4
  }px`;
  document.addEventListener("pointerdown", outside, true);
  window.addEventListener("resize", dismiss);
  buttons[0]?.focus();
}
