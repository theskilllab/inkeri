// The button in the top bar that says whether notes are saved and synced, and
// what it opens: the relay, the devices, and working offline. The words are in
// `sync-state.ts`; everything that is set up once is in Settings (`devices.ts`).

import { presence, relayState, syncState, type SyncModel, type SyncState } from "../sync-state";
import { create } from "./dom";
import { icon, type IconName } from "./icons";
import { visibleArea } from "./viewport";

export interface SyncActions {
  /** The panel was opened; what it shows may be out of date. */
  onOpen(): void;
  onSyncNow(): Promise<void>;
  onOffline(offline: boolean): Promise<void>;
  onSettings(): void;
}

export interface SyncButton {
  render(model: SyncModel): void;
  close(): void;
}

const ICONS: Record<SyncState["kind"], IconName> = {
  ok: "cloudcheck",
  busy: "refresh",
  here: "check",
  off: "cloudoff",
  bad: "alert",
};

export function createSyncButton(button: HTMLButtonElement, actions: SyncActions): SyncButton {
  const panel = create("div", "sync-panel");
  panel.id = "sync-panel";
  panel.hidden = true;
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "Sync status");
  document.body.append(panel);
  button.setAttribute("aria-controls", panel.id);
  button.setAttribute("aria-haspopup", "dialog");
  button.setAttribute("aria-expanded", "false");

  let model: SyncModel | null = null;
  let shown = "";
  let working = false;
  let problem = "";

  const place = () => {
    const box = button.getBoundingClientRect();
    const width = panel.offsetWidth;
    panel.style.setProperty("--top", `${box.bottom + 4}px`);
    panel.style.setProperty("--left", `${Math.max(8, Math.min(box.left, window.innerWidth - width - 8))}px`);
    panel.style.setProperty("--room", `${Math.max(200, visibleArea().bottom - box.bottom - 12)}px`);
  };

  const run = async (action: () => Promise<void>) => {
    if (working) return;
    working = true;
    problem = "";
    drawPanel();
    try {
      await action();
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
    }
    working = false;
    drawPanel();
  };

  const row = (name: string, state: string, on: boolean) => {
    const node = create("div", "sync-row");
    const dot = create("span", "sync-dot");
    dot.dataset.on = String(on);
    const text = create("span", "sync-row-text");
    text.append(create("span", "sync-row-name", name), create("span", "sync-row-state", state));
    node.append(dot, text);
    return node;
  };

  const action = (id: string, label: string, click: () => void, disabled = false) => {
    const node = create("button", "ghost", label);
    node.id = id;
    node.type = "button";
    // Not while working: a disabled button loses the focus, and `run` already
    // does one thing at a time.
    node.disabled = disabled;
    node.setAttribute("aria-busy", String(working));
    node.addEventListener("click", click);
    return node;
  };

  function drawPanel(): void {
    if (panel.hidden || !model) return;
    const { space } = model;
    const { offline } = space.sync;
    const focused = panel.contains(document.activeElement) ? document.activeElement?.id : "";
    const say = create("p", "sync-say", syncState(model).say);
    const parts: HTMLElement[] = [say];
    const buttons = create("div", "sync-buttons");
    if (space.paired) {
      const relay = relayState(space.sync);
      parts.push(create("h3", "sync-heading", "Devices"));
      parts.push(row(space.name ?? "This device", `This device${offline ? " · offline" : ""}`, !offline));
      for (const other of space.others) {
        parts.push(row(other.name ?? "Unnamed device", presence(other, offline), other.linked && !offline));
      }
      if (space.peers > 0) {
        const there = !offline && space.peersLinked > 0;
        const name = space.peers === 1 ? "Always-on peer" : `${space.peers} always-on peers`;
        const some = space.peers > 1 && there ? `${space.peersLinked} connected` : "Connected";
        parts.push(row(name, there ? some : "Not connected", there));
      }
      parts.push(create("h3", "sync-heading", "Relay"), row(relay.name, relay.state, relay.connected));
      buttons.append(
        action("sync-now", "Sync now", () => void run(actions.onSyncNow), offline || !space.reachable),
        action("sync-offline", offline ? "Go online" : "Work offline", () =>
          void run(() => actions.onOffline(!offline)), !space.reachable),
      );
    }
    buttons.append(
      action("sync-settings", space.paired ? "Sync settings" : "Pair a device", () => {
        close();
        actions.onSettings();
      }),
    );
    if (problem) {
      const error = create("p", "sync-problem", problem);
      error.setAttribute("role", "alert");
      parts.push(error);
    }
    panel.replaceChildren(...parts, buttons);
    if (focused) panel.querySelector<HTMLElement>(`#${focused}`)?.focus();
    place();
  }

  function close(refocus = false): void {
    if (panel.hidden) return;
    panel.hidden = true;
    button.setAttribute("aria-expanded", "false");
    if (refocus) button.focus();
  }

  button.addEventListener("click", () => {
    if (!panel.hidden) {
      close();
      return;
    }
    problem = "";
    panel.hidden = false;
    button.setAttribute("aria-expanded", "true");
    drawPanel();
    panel.querySelector<HTMLElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    actions.onOpen();
  });
  document.addEventListener("pointerdown", (event) => {
    const target = event.target as Node;
    if (!panel.contains(target) && !button.contains(target)) close();
  });
  for (const node of [button, panel] as HTMLElement[]) {
    node.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || panel.hidden) return;
      event.preventDefault();
      event.stopPropagation();
      close(true);
    });
  }
  panel.addEventListener("focusout", (event) => {
    const next = event.relatedTarget as Node | null;
    if (next && !panel.contains(next) && !button.contains(next)) close();
  });
  window.addEventListener("resize", () => !panel.hidden && place());

  return {
    render(next) {
      model = next;
      const state = syncState(next);
      // The icon turns: it starts over only when the state changes.
      if (shown !== state.kind + state.label) {
        shown = state.kind + state.label;
        button.dataset.sync = state.kind;
        button.replaceChildren(icon(ICONS[state.kind]), create("span", "sync-label", state.label));
        button.setAttribute("aria-label", `Sync status: ${state.label}`);
      }
      button.title = state.say;
      drawPanel();
    },
    close,
  };
}
