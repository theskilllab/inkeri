// The "Live" button and its panel: pair your own devices, share the open
// page with someone else, or join a page they shared. The logic is in
// `main.ts`; this file only draws what it is told and reports clicks.

import { create } from "./dom";

export interface LivePanelModel {
  /** False when the hub cannot be reached (a browser without the service). */
  available: boolean;
  /** A page that can be shared is open. */
  hasPage: boolean;
  /** The open note is a journal day. */
  journal: boolean;
  /** Set when the open page is synced. */
  share: {
    code: string;
    peers: number;
    offline: boolean;
    /** Synced with the person's own devices, not only shared by code. */
    personal: boolean;
  } | null;
  space: {
    paired: boolean;
    code: string;
    devices: number;
    linked: number;
    /** Always-on peers, and how many are connected now. */
    peers: number;
    peersLinked: number;
  };
}

export interface LivePanelActions {
  /** Called when the panel opens; resolves once the model is current. */
  onOpen(): Promise<void>;
  onShare(): Promise<void>;
  onJoin(code: string): Promise<void>;
  onStop(): Promise<void>;
  /** Make this device ready for another to pair with. */
  onPair(): Promise<void>;
  /** Pair with the device that showed `code`. */
  onPairJoin(code: string): Promise<void>;
  /** Start using the always-on peer that printed `code`. */
  onPeerAdd(code: string): Promise<void>;
  /** Copy the open journal day to an ordinary page. */
  onCopyDay(): Promise<void>;
}

export interface LivePanel {
  render(model: LivePanelModel): void;
  close(): void;
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function createLivePanel(button: HTMLButtonElement, actions: LivePanelActions): LivePanel {
  const panel = create("div", "live-panel");
  panel.id = "live-panel";
  panel.hidden = true;
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "Sync and sharing");
  document.body.append(panel);
  button.setAttribute("aria-controls", panel.id);
  button.setAttribute("aria-expanded", "false");

  let model: LivePanelModel = {
    available: true,
    hasPage: false,
    journal: false,
    share: null,
    space: { paired: false, code: "", devices: 0, linked: 0, peers: 0, peersLinked: 0 },
  };
  let working = false;
  let problem = "";

  const run = async (action: () => Promise<void>) => {
    if (working) return;
    working = true;
    problem = "";
    draw();
    try {
      await action();
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
    }
    working = false;
    draw();
  };

  const place = () => {
    const box = button.getBoundingClientRect();
    panel.style.top = `${box.bottom + 6}px`;
    // Under the button, but never past the left edge of a narrow screen.
    const room = window.innerWidth - panel.offsetWidth - 8;
    panel.style.right = `${Math.max(8, Math.min(window.innerWidth - box.right, room))}px`;
    panel.style.maxHeight = `${window.innerHeight - box.bottom - 14}px`;
  };

  /** A read-only code with a button that copies it. */
  function codeRow(id: string, value: string, label: string): HTMLElement {
    const row = create("div", "live-row");
    const code = create("input", "live-input");
    code.id = id;
    code.readOnly = true;
    code.value = value;
    code.setAttribute("aria-label", label);
    code.addEventListener("focus", () => code.select());
    const copy = create("button", "ghost", "Copy");
    copy.type = "button";
    copy.addEventListener("click", () => {
      void navigator.clipboard?.writeText(code.value).then(
        () => (copy.textContent = "Copied"),
        () => code.select(),
      );
    });
    row.append(code, copy);
    return row;
  }

  /** An input with a button; submits its trimmed value. */
  function codeForm(
    id: string,
    placeholder: string,
    label: string,
    busyLabel: string,
    submit: (code: string) => Promise<void>,
  ): HTMLElement {
    const form = create("form", "live-row");
    const code = create("input", "live-input");
    code.id = `${id}-code`;
    code.placeholder = placeholder;
    code.setAttribute("aria-label", placeholder);
    code.disabled = working;
    const send = create("button", "ghost", working ? busyLabel : label);
    send.id = id;
    send.type = "submit";
    send.disabled = working;
    form.append(code, send);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const value = code.value.trim();
      if (value) void run(() => submit(value));
    });
    return form;
  }

  function drawPage(): void {
    const share = model.share;
    const peers = share?.peers ?? 0;
    panel.append(create("h3", "live-heading", "This page"));
    if (model.journal) {
      panel.append(
        create(
          "p",
          "live-text",
          share
            ? `Journal days sync between your own devices. ${count(peers, "device is", "devices are")} connected now.`
            : "Journal days sync between your own devices once they are paired.",
        ),
        create(
          "p",
          "live-hint",
          "A journal can't be shared with other people. Copy the day to a page and share that.",
        ),
      );
      const copy = create("button", "ghost", "Copy this day to a page");
      copy.id = "live-copy-day";
      copy.type = "button";
      copy.disabled = working;
      copy.addEventListener("click", () => void run(actions.onCopyDay));
      panel.append(copy);
      return;
    }
    if (!share) {
      const start = create("button", "primary", "Share this page");
      start.id = "live-share";
      start.type = "button";
      start.disabled = working || !model.hasPage;
      start.addEventListener("click", () => void run(actions.onShare));
      panel.append(start);
      if (!model.hasPage) panel.append(create("p", "live-hint", "Open a saved page to share it."));
      return;
    }
    const status = share.offline
      ? "The sync service is not answering. Your edits are kept and sent when it returns."
      : share.personal
        ? `Syncs with your devices. ${count(peers, "device is", "devices are")} connected now.`
        : peers === 0
          ? "This page is shared. No other device is connected right now."
          : `This page is shared. ${count(peers, "other device is", "other devices are")} connected.`;
    panel.append(create("p", "live-text", status));
    if (share.code) {
      if (share.personal) {
        panel.append(create("p", "live-text", "To share it with someone else, give them this code:"));
      }
      panel.append(
        codeRow("live-code", share.code, "Share code"),
        create(
          "p",
          "live-hint",
          "Anyone with this code can read and edit this page. There is no encryption beyond the connection yet.",
        ),
      );
    }
    if (!share.personal) {
      const stop = create("button", "ghost", "Stop sharing");
      stop.id = "live-stop";
      stop.type = "button";
      stop.disabled = working;
      stop.addEventListener("click", () => void run(actions.onStop));
      panel.append(stop);
    }
  }

  function drawDevices(): void {
    const space = model.space;
    panel.append(create("h3", "live-heading", "My devices"));
    if (space.paired) {
      panel.append(
        create(
          "p",
          "live-text",
          space.devices === 0
            ? "This device is ready to pair. No other device has joined yet."
            : `Paired with ${count(space.devices, "other device", "other devices")}; ${space.linked} connected now. All your pages and journal days sync between them.`,
        ),
        create("p", "live-text", "To add a device, enter this code on it:"),
        codeRow("live-pair-code", space.code, "Pairing code"),
        create(
          "p",
          "live-hint",
          "Keep this code to yourself: a device that has it gets all your pages and your journal.",
        ),
      );
      drawPeers();
      return;
    }
    panel.append(
      create(
        "p",
        "live-text",
        "Pair your devices to keep all your pages and your journal the same on each.",
      ),
    );
    const start = create("button", "ghost", "Show a pairing code");
    start.id = "live-pair";
    start.type = "button";
    start.disabled = working;
    start.addEventListener("click", () => void run(actions.onPair));
    panel.append(
      start,
      create("p", "live-text", "Or enter the code another of your devices shows:"),
      codeForm("live-pair-join", "Paste a pairing code", "Pair", "Pairing…", actions.onPairJoin),
    );
  }

  function drawPeers(): void {
    const space = model.space;
    panel.append(create("h3", "live-heading", "Always-on peer"));
    const status = create(
      "p",
      "live-text",
      space.peers === 0
        ? "Your devices sync when they are on at the same time. An always-on peer keeps changes for the ones that are off."
        : `${count(space.peers, "always-on peer", "always-on peers")}; ${space.peersLinked} connected now. Changes wait there for devices that are off.`,
    );
    status.id = "live-peer-status";
    panel.append(
      status,
      codeForm("live-peer-add", "Paste the peer's code", "Add", "Adding…", actions.onPeerAdd),
      create(
        "p",
        "live-hint",
        "Notes are encrypted on your devices before they are left with a peer. It cannot read them.",
      ),
    );
  }

  function draw(): void {
    const peers = model.share?.peers ?? 0;
    button.dataset.live = model.share ? (model.share.offline ? "offline" : "on") : "off";
    button.title = model.share
      ? `Synced · ${count(peers, "other device", "other devices")} connected`
      : "Sync and sharing";
    if (panel.hidden) return;
    panel.replaceChildren();
    panel.append(create("h2", "live-title", "Sync and sharing"));
    if (!model.available) {
      panel.append(
        create(
          "p",
          "live-text",
          "Syncing in a browser needs the local service. Start it in a terminal, then open this panel again:",
        ),
        create("code", "live-code", "inkeri-p2p serve"),
      );
    } else {
      drawPage();
      panel.append(
        create("h3", "live-heading", "Join a page"),
        codeForm("live-join", "Paste a share code", "Join", "Joining…", actions.onJoin),
      );
      drawDevices();
    }
    if (problem) {
      const error = create("p", "live-error", problem);
      error.setAttribute("role", "alert");
      panel.append(error);
    }
  }

  const close = () => {
    if (panel.hidden) return;
    panel.hidden = true;
    button.setAttribute("aria-expanded", "false");
  };

  button.addEventListener("click", () => {
    if (!panel.hidden) {
      close();
      return;
    }
    panel.hidden = false;
    button.setAttribute("aria-expanded", "true");
    problem = "";
    place();
    draw();
    void run(actions.onOpen);
  });
  document.addEventListener("pointerdown", (event) => {
    const target = event.target as Node;
    if (!panel.hidden && !panel.contains(target) && !button.contains(target)) close();
  });
  panel.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      close();
      button.focus();
    }
  });
  window.addEventListener("resize", () => !panel.hidden && place());

  return {
    render(next) {
      model = next;
      draw();
    },
    close,
  };
}
