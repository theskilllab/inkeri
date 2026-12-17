// Settings → Sync and devices: add a device by QR code, let one in, see which
// are paired, work offline, and choose the relay and an always-on peer. The logic is in `main.ts` and
// `space.ts`; this file draws what it is told and reports clicks.

import { renderSVG } from "uqr";

import { UNPAIRED, type SpaceInfo } from "../space";
import { presence, relayState } from "../sync-state";
import { create } from "./dom";

export interface DevicesModel {
  /** False when the hub cannot be reached (a browser without the service). */
  available: boolean;
  /** What this device is called. */
  name: string;
  space: SpaceInfo;
}

/** Another device that used the code on screen and wants to be let in. */
export interface DeviceAsk {
  device: string;
  name: string;
  number: string;
}

export interface DevicesActions {
  /** Called when the section is shown; resolves once the model is current. */
  onOpen(): Promise<void>;
  onOffer(): Promise<{ code: string; seconds: number }>;
  onAnswer(device: string, allow: boolean): Promise<void>;
  /** The code is no longer shown. */
  onShut(): Promise<void>;
  /** Resolves once this device was let in. */
  onJoin(code: string, onNumber: (number: string) => void): Promise<void>;
  onLeave(): Promise<void>;
  onRename(name: string): Promise<void>;
  /** What other people see; empty for no name. */
  onPerson(name: string): Promise<void>;
  onSyncNow(): Promise<void>;
  onOffline(offline: boolean): Promise<void>;
  /** An empty address is for the public relays. */
  onRelay(address: string): Promise<void>;
  onPeerAdd(code: string): Promise<void>;
  /** Reads a QR code with the camera; `null` when called off. */
  scan: (() => Promise<string | null>) | null;
}

export interface DevicesPanel {
  element: HTMLElement;
  render(model: DevicesModel): void;
  /** A device asks to be let in, or (`null`) stopped asking. */
  asked(ask: DeviceAsk | null): void;
  open(): void;
  close(): void;
}

type Step =
  | { at: "idle" }
  | { at: "offering"; code: string; until: number }
  | { at: "asked"; ask: DeviceAsk }
  | { at: "joining"; number: string | null };

function left(until: number): string {
  const seconds = Math.max(0, Math.ceil((until - Date.now()) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function createDevicesPanel(actions: DevicesActions): DevicesPanel {
  const element = create("div", "devices");
  let model: DevicesModel = {
    available: true,
    name: "",
    space: UNPAIRED,
  };
  let step: Step = { at: "idle" };
  let shown = false;
  let working = false;
  let problem = "";
  let notice = "";
  let focusedLast: string | undefined = "";
  let clock: ReturnType<typeof setInterval> | null = null;

  const go = (next: Step) => {
    step = next;
    if (clock !== null) clearInterval(clock);
    clock = null;
    if (next.at === "offering") {
      clock = setInterval(() => {
        if (Date.now() >= next.until) {
          notice = "That code has ended. Show a new one.";
          go({ at: "idle" });
          return;
        }
        const time = element.querySelector(".devices-left");
        if (time) time.textContent = left(next.until);
      }, 1000);
    }
    draw();
  };

  const run = async (action: () => Promise<void>) => {
    if (working) return;
    working = true;
    problem = "";
    notice = "";
    draw();
    try {
      await action();
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
    }
    working = false;
    draw();
  };

  const button = (id: string, label: string, kind: "primary" | "ghost", click: () => void) => {
    const node = create("button", kind, label);
    node.id = id;
    node.type = "button";
    node.disabled = working;
    node.addEventListener("click", click);
    return node;
  };

  const block = (title: string, ...children: HTMLElement[]) => {
    const section = create("section", "settings-block");
    section.append(create("h2", "settings-block-title", title), ...children);
    element.append(section);
  };

  const row = (label: string, help: string, ...controls: HTMLElement[]) => {
    const node = create("div", "settings-row");
    const text = create("div", "settings-row-text");
    text.append(create("span", "settings-row-label", label));
    if (help) text.append(create("span", "settings-row-help", help));
    const cell = create("div", "settings-row-control devices-control");
    cell.append(...controls);
    node.append(text, cell);
    return node;
  };

  /** A text field with a button; submits its trimmed value. */
  const field = (
    id: string,
    label: string,
    action: string,
    value: string,
    submit: (text: string) => void,
    empty = false,
  ) => {
    const form = create("form", "devices-field");
    const input = create("input", "devices-input");
    input.id = id;
    input.value = value;
    input.placeholder = label;
    input.autocapitalize = "off";
    input.spellcheck = false;
    input.setAttribute("autocorrect", "off");
    input.setAttribute("aria-label", label);
    const send = create("button", "ghost", action);
    send.id = `${id}-send`;
    send.type = "submit";
    send.disabled = working;
    form.append(input, send);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const text = input.value.trim();
      if (text || empty) submit(text);
    });
    return form;
  };

  const join = (code: string) =>
    void run(async () => {
      go({ at: "joining", number: null });
      try {
        await actions.onJoin(code, (number) => go({ at: "joining", number }));
        notice = "This device is paired. Your notes are on their way.";
      } finally {
        go({ at: "idle" });
      }
    });

  const card = (...children: HTMLElement[]) => {
    const node = create("div", "devices-card");
    node.append(...children);
    return node;
  };

  function drawOffer(at: Extract<Step, { at: "offering" }>): HTMLElement {
    const picture = create("div", "devices-qr");
    picture.setAttribute("role", "img");
    picture.setAttribute("aria-label", "Pairing code as a QR code");
    // Always dark on white: a camera needs it, whatever the colour mode.
    picture.innerHTML = renderSVG(at.code, { border: 3 });
    const code = create("input", "devices-input");
    code.id = "devices-code";
    code.readOnly = true;
    code.value = at.code;
    code.setAttribute("aria-label", "Pairing code");
    code.addEventListener("focus", () => code.select());
    const copy = button("devices-copy", "Copy", "ghost", () => {
      void navigator.clipboard?.writeText(at.code).then(
        () => (copy.textContent = "Copied"),
        () => code.select(),
      );
    });
    const line = create("div", "devices-field");
    line.append(code, copy);
    const time = create("p", "settings-row-help", "The code works once. It ends in ");
    time.append(create("span", "devices-left", left(at.until)), ".");
    return card(
      create("p", "devices-say", "On your other device, open Settings → Sync and devices and scan this:"),
      picture,
      create("p", "settings-row-help", "No camera there? Copy the code and paste it instead:"),
      line,
      time,
      button("devices-shut", "Cancel", "ghost", () => {
        go({ at: "idle" });
        void actions.onShut();
      }),
    );
  }

  function drawAsk(ask: DeviceAsk): HTMLElement {
    const number = create("p", "devices-number", ask.number);
    number.id = "devices-number";
    const buttons = create("div", "devices-buttons");
    const answer = (allow: boolean) =>
      void run(async () => {
        try {
          await actions.onAnswer(ask.device, allow);
          if (allow) notice = `Adding “${ask.name}”. Your notes are being sent to it.`;
        } finally {
          go({ at: "idle" });
        }
      });
    buttons.append(
      button("devices-allow", "Add this device", "primary", () => answer(true)),
      button("devices-deny", "Don't add", "ghost", () => answer(false)),
    );
    const node = card(
      create("p", "devices-say", `“${ask.name}” wants to be added. Does it show this number?`),
      number,
      create("p", "settings-row-help", "It will get all your pages and your journal."),
      buttons,
    );
    node.setAttribute("role", "alert");
    return node;
  }

  function drawJoining(number: string | null): HTMLElement {
    const parts = number
      ? [
          create("p", "devices-say", "Confirm on your other device if it shows the same number:"),
          create("p", "devices-number", number),
        ]
      : [create("p", "devices-say", "Looking for your other device…")];
    const cancel = button("devices-leave", "Cancel", "ghost", () => void actions.onLeave());
    cancel.disabled = number === null;
    return card(...parts, cancel);
  }

  function drawAdd(): void {
    if (step.at === "offering") block("Add a device", drawOffer(step));
    else if (step.at === "asked") block("Add a device", drawAsk(step.ask));
    else if (step.at === "joining") block("Pair this device", drawJoining(step.number));
    else {
      const offer = button("devices-offer", "Show a code", model.space.paired ? "ghost" : "primary", () =>
        void run(async () => {
          const { code, seconds } = await actions.onOffer();
          if (shown) go({ at: "offering", code, until: Date.now() + seconds * 1000 });
          else void actions.onShut();
        }),
      );
      const rows = [row("Add a device", "Shows a QR code here for the new device to scan.", offer)];
      if (model.space.others.length === 0) {
        const { scan } = actions;
        const controls: HTMLElement[] = [];
        if (scan) {
          controls.push(
            button("devices-scan", "Scan a code", "primary", () => {
              problem = "";
              void scan().then(
                (code) => code && join(code),
                (error) => {
                  problem = error instanceof Error ? error.message : String(error);
                  draw();
                },
              );
            }),
          );
        }
        controls.push(field("devices-join", "Paste a pairing code", "Pair", "", join));
        rows.push(
          row(
            "Use the code of another device",
            "Pairs this device with the one that shows the code.",
            ...controls,
          ),
        );
      }
      block("Pair", ...rows);
    }
  }

  function drawDevices(): void {
    const name = field("devices-name", "Name of this device", "Rename", model.name, (text) =>
      void run(() => actions.onRename(text)),
    );
    const rows = [row("This device", "", name)];
    const { offline } = model.space.sync;
    for (const other of model.space.others) {
      const state = create("span", "devices-state", presence(other, offline));
      state.dataset.linked = String(other.linked && !offline);
      const node = row(other.name ?? "Unnamed device", "", state);
      node.classList.add("devices-other");
      rows.push(node);
    }
    block("My devices", ...rows);
  }

  function drawPerson(): void {
    const name = field("devices-person", "Your name", "Save", model.space.person ?? "", (text) =>
      void run(async () => {
        await actions.onPerson(text);
        notice = text ? `Other people now see “${text}”.` : "Other people now see no name.";
      }), true);
    name.querySelector("input")!.autocapitalize = "words";
    block(
      "Other people",
      row("Your name", "Shown to people on a page you share with them, next to where you type.", name),
    );
  }

  function drawStatus(): void {
    const { offline } = model.space.sync;
    block(
      "Syncing",
      row(
        offline ? "You are working offline" : "Your devices sync as you type",
        offline
          ? "Changes are saved on this device and sync when you go online."
          : "Work offline to stop until you go online again. Changes are then only saved here.",
        ...(offline
          ? []
          : [button("devices-sync-now", "Sync now", "ghost", () => void run(actions.onSyncNow))]),
        button("devices-offline", offline ? "Go online" : "Work offline", offline ? "primary" : "ghost", () =>
          void run(() => actions.onOffline(!offline)),
        ),
      ),
    );
  }

  function drawRelay(): void {
    const { sync } = model.space;
    const relay = relayState(sync);
    const address = field("devices-relay", "relay.example.com", "Save", sync.relay.own ?? "", (text) =>
      void run(async () => {
        await actions.onRelay(text);
        notice = text ? "This device now uses your relay." : "This device now uses the public relays.";
      }), true);
    address.querySelector("input")!.setAttribute("aria-label", "Relay address");
    const node = row(
      "Relay address",
      "Helps devices on different networks find each other, and passes on what it cannot read when they can't connect directly. Leave it empty for the public relays, or enter one you run yourself.",
      address,
    );
    const state = create("span", "settings-row-help", `${relay.name} · ${relay.state}`);
    state.id = "devices-relay-state";
    node.querySelector(".settings-row-text")!.append(state);
    block("Relay", node);
  }

  function drawPeer(): void {
    const status =
      model.space.peers === 0
        ? "Your devices sync when they are open at the same time. An always-on peer keeps changes for the ones that are not. It cannot read your notes."
        : `${model.space.peers === 1 ? "1 always-on peer" : `${model.space.peers} always-on peers`}; ${model.space.peersLinked} connected now. It keeps changes for devices that are not open, and cannot read your notes.`;
    const node = row(
      "Always-on peer",
      status,
      field("devices-peer", "Paste the peer's code", "Add", "", (code) =>
        void run(async () => {
          await actions.onPeerAdd(code);
          const input = element.querySelector<HTMLInputElement>("#devices-peer");
          if (input) input.value = "";
        }),
      ),
    );
    node.querySelector(".settings-row-help")!.id = "devices-peer-status";
    block("When devices are off", node);
  }

  function draw(): void {
    if (!shown) return;
    // Drawn again whenever a device comes or goes: what is being typed stays.
    const typed = new Map(
      [...element.querySelectorAll<HTMLInputElement>("input:not([readonly])")].map((input) => [
        input.id,
        { text: input.value, changed: input.value !== input.defaultValue },
      ]),
    );
    const focused = element.contains(document.activeElement) ? document.activeElement?.id : "";
    element.replaceChildren();
    if (!model.available) {
      element.append(
        create(
          "p",
          "devices-say",
          "Syncing in a browser needs the local service. Start it in a terminal, then open this page again:",
        ),
        create("code", "live-code", "inkeri-p2p serve"),
      );
      return;
    }
    for (const [text, kind] of [[problem, "error"], [notice, "ok"]]) {
      if (!text) continue;
      const line = create("p", "settings-error", text);
      line.dataset.kind = kind;
      line.setAttribute("role", kind === "error" ? "alert" : "status");
      element.append(line);
    }
    const paired = model.space.paired && model.space.others.length > 0;
    if (paired) {
      drawStatus();
      drawDevices();
    }
    if (!model.space.sync.offline) drawAdd();
    if (paired && !model.space.sync.offline) drawPeer();
    drawPerson();
    drawRelay();
    for (const input of element.querySelectorAll<HTMLInputElement>("input:not([readonly])")) {
      input.defaultValue = input.value;
      const before = typed.get(input.id);
      if (before?.changed) input.value = before.text;
    }
    // A button that is disabled while something is done loses the focus; it
    // gets it back, unless the person went somewhere else.
    if (focused) focusedLast = focused;
    if (focused || document.activeElement === document.body) {
      element.querySelector<HTMLElement>(`#${focused || focusedLast || "none"}`)?.focus();
    }
    if (!working) focusedLast = "";
  }

  return {
    element,
    render(next) {
      if (JSON.stringify(next) === JSON.stringify(model)) return;
      if (next.space.others.length > model.space.others.length) notice = "";
      model = next;
      draw();
    },
    asked(ask) {
      if (ask) {
        if (shown) go({ at: "asked", ask });
        else void actions.onAnswer(ask.device, false).catch(() => undefined);
      } else if (step.at === "asked") {
        notice = `“${step.ask.name}” stopped waiting.`;
        go({ at: "idle" });
      }
    },
    open() {
      shown = true;
      problem = "";
      notice = "";
      draw();
      void actions.onOpen().catch(() => undefined);
    },
    close() {
      if (!shown) return;
      shown = false;
      // Nothing is left open behind the person's back.
      if (step.at === "offering" || step.at === "asked") void actions.onShut().catch(() => undefined);
      if (step.at === "joining") void actions.onLeave().catch(() => undefined);
      go({ at: "idle" });
    },
  };
}
