// Live editing of a shared page: keeps the open editor and the shared note
// on this device in step.
//
// The shared notes are owned by the hub (`crates/p2p/src/live.rs`), which
// syncs them with other devices. This file is the editor's side of the
// conversation described there. In the desktop app the hub runs inside the
// app and is reached through a Tauri command; in a browser it is the local
// `inkeri-p2p serve` process, reached through a WebSocket.
//
// Nothing here touches the DOM, so the logic runs in Node for tests.

export interface LiveResponse {
  ok: boolean;
  error?: string;
  [field: string]: unknown;
}

export interface LiveEvent {
  event: string;
  page?: string;
  version?: string;
  peers?: number;
  /** Of a device being added: see `crates/p2p/src/pair.rs`. */
  device?: string;
  name?: string;
  number?: string;
  /** How syncing is going; see `SyncInfo` in `space.ts`. */
  sync?: unknown;
  /** Who is on which page; see `Visitors` in `here.ts`. */
  pages?: unknown;
  ok?: boolean;
  error?: string;
}

/** A way to reach the hub. */
export interface LiveLink {
  request(message: Record<string, unknown>): Promise<LiveResponse>;
  /** Returns a function that stops listening. */
  onEvent(listener: (event: LiveEvent) => void): () => void;
}

interface Waiting {
  resolve(response: LiveResponse): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

/** Joining waits for another device, so answers can take a while. */
const ANSWER_TIMEOUT_MS = 45_000;

/**
 * The hub behind a local WebSocket. The socket opens on the first request
 * and reopens on the next one after it drops; listeners get
 * `{ event: "closed" }` when it drops.
 */
export function webSocketLink(url: string): LiveLink {
  let socket: WebSocket | null = null;
  let opening: Promise<WebSocket> | null = null;
  let nextId = 1;
  const waiting = new Map<number, Waiting>();
  const listeners = new Set<(event: LiveEvent) => void>();

  const dropped = (reason: string) => {
    socket = null;
    opening = null;
    for (const [id, entry] of waiting) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      waiting.delete(id);
    }
    for (const listener of listeners) listener({ event: "closed" });
  };

  const open = (): Promise<WebSocket> => {
    if (socket && socket.readyState === WebSocket.OPEN) return Promise.resolve(socket);
    opening ??= new Promise<WebSocket>((resolve, reject) => {
      const next = new WebSocket(url);
      let opened = false;
      next.addEventListener("open", () => {
        opened = true;
        socket = next;
        resolve(next);
      });
      next.addEventListener("message", (message) => {
        let data: LiveResponse & { id?: number };
        try {
          data = JSON.parse(String(message.data));
        } catch {
          return;
        }
        if (typeof data.id === "number") {
          const entry = waiting.get(data.id);
          if (!entry) return;
          waiting.delete(data.id);
          clearTimeout(entry.timer);
          entry.resolve(data);
        } else if (typeof data.event === "string") {
          for (const listener of listeners) listener(data as unknown as LiveEvent);
        }
      });
      next.addEventListener("close", () => {
        if (opened) dropped("the live editing service went away");
        else {
          opening = null;
          reject(new Error("the live editing service is not running"));
        }
      });
    });
    return opening;
  };

  return {
    async request(message) {
      const connection = await open();
      const id = nextId;
      nextId += 1;
      return new Promise<LiveResponse>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiting.delete(id);
          reject(new Error("the live editing service did not answer"));
        }, ANSWER_TIMEOUT_MS);
        waiting.set(id, { resolve, reject, timer });
        connection.send(JSON.stringify({ ...message, id }));
      });
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** The hub inside the desktop app. */
export function tauriLink(): LiveLink {
  const listeners = new Set<(event: LiveEvent) => void>();
  let listening = false;
  const listen = async () => {
    if (listening) return;
    listening = true;
    const { listen: subscribe } = await import("@tauri-apps/api/event");
    await subscribe<LiveEvent>("live", (event) => {
      for (const listener of listeners) listener(event.payload);
    });
  };
  return {
    async request(message) {
      await listen();
      const { invoke } = await import("@tauri-apps/api/core");
      return invoke<LiveResponse>("live_request", { request: message });
    },
    onEvent(listener) {
      listeners.add(listener);
      void listen();
      return () => listeners.delete(listener);
    },
  };
}

/** Where the local service listens unless told otherwise. */
export const LIVE_DEFAULT_PORT = "4455";

/**
 * Which port a browser copy of the app tries for the local service when it
 * starts, or `null` to contact nothing.
 *
 * `?live=<port>` names one and `?live=off` forbids it. Otherwise it is the
 * port remembered from last time, or the default one when the app itself is
 * served from this computer: a page from elsewhere must not go knocking on
 * the visitor's own machine, and a browser driven by a test must not find
 * the real notes of whoever runs the test.
 */
export function startPort(where: {
  search: string;
  hostname: string;
  remembered: string | null;
  automated: boolean;
}): string | null {
  const asked = new URLSearchParams(where.search).get("live");
  if (asked !== null) return /^\d+$/.test(asked) ? asked : null;
  if (where.remembered && /^\d+$/.test(where.remembered)) return where.remembered;
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(where.hostname);
  return local && !where.automated ? LIVE_DEFAULT_PORT : null;
}

export interface Splice {
  start: number;
  delete: number;
  insert: string;
}

const isHigh = (unit: number) => unit >= 0xd800 && unit <= 0xdbff;
const isLow = (unit: number) => unit >= 0xdc00 && unit <= 0xdfff;

/**
 * The one replacement that turns `before` into `after`, or `null` when they
 * are equal. Offsets count UTF-16 units and never fall inside a character.
 */
export function spliceBetween(before: string, after: string): Splice | null {
  if (before === after) return null;
  const limit = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < limit && before.charCodeAt(prefix) === after.charCodeAt(prefix)) {
    prefix += 1;
  }
  if (prefix > 0 && isHigh(before.charCodeAt(prefix - 1))) prefix -= 1;
  let suffix = 0;
  while (
    suffix < limit - prefix &&
    before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
  ) {
    suffix += 1;
  }
  if (suffix > 0 && isLow(before.charCodeAt(before.length - suffix))) suffix -= 1;
  return {
    start: prefix,
    delete: before.length - prefix - suffix,
    insert: after.slice(prefix, after.length - suffix),
  };
}

export type LiveState = "live" | "offline";

/** What a live note needs from the editor it is attached to. */
export interface LiveHost {
  /** The text the editor holds now. */
  getText(): string;
  /** Show text that includes other devices' edits. Not a user edit. */
  applyText(text: string): void;
  /** True while showing other text must wait (the user is mid-composition). */
  busy?(): boolean;
  onState?(state: LiveState): void;
  /** Nothing is on its way any more, for now. */
  onSettled?(): void;
}

const RETRY_MS = 1500;
const BUSY_RETRY_MS = 250;

/**
 * One shared page open in an editor.
 *
 * `shadow` is the last text the hub and the editor agreed on, with its
 * version. Whatever the editor holds beyond that is edits the hub has not
 * recorded yet; `flush` sends them as one replacement made at that version.
 * Text from other devices is shown only when the user has not typed since
 * the request left, so the editor's text always stands for a known version.
 */
export class LiveNote {
  private shadowText: string;
  private shadowVersion: string;
  private running = false;
  private again = false;
  private remotePending = false;
  private closed = false;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private readonly unsubscribe: () => void;
  private idle: Promise<void> = Promise.resolve();
  /** Set once the editor is gone: its last text. */
  private frozen: string | null = null;

  private readonly link: LiveLink;
  readonly page: string;
  private readonly host: LiveHost;

  constructor(
    link: LiveLink,
    page: string,
    host: LiveHost,
    opened: { text: string; version: string },
  ) {
    this.link = link;
    this.page = page;
    this.host = host;
    this.shadowText = opened.text;
    this.shadowVersion = opened.version;
    this.unsubscribe = link.onEvent((event) => {
      if (event.event === "closed") {
        this.host.onState?.("offline");
        this.later(RETRY_MS, true);
      } else if (event.event === "changed" && event.page === this.page) {
        if (!this.running && event.version === this.shadowVersion) return;
        this.remotePending = true;
        void this.flush();
      }
    });
  }

  private text(): string {
    return this.frozen ?? this.host.getText();
  }

  private show(text: string): void {
    if (this.frozen === null) this.host.applyText(text);
    else this.frozen = text;
  }

  /** The version `text` stands for, when it is the last text agreed on. */
  versionOf(text: string): string | null {
    return text === this.shadowText ? this.shadowVersion : null;
  }

  /** Asks the hub for what other devices sent, as well as sending edits. */
  refresh(): void {
    this.remotePending = true;
    void this.flush();
  }

  /** The editor's text may have changed. */
  touch(): void {
    void this.flush();
  }

  private later(delay: number, remote: boolean): void {
    if (this.closed || this.retry !== null) return;
    this.retry = setTimeout(() => {
      this.retry = null;
      if (remote) this.remotePending = true;
      void this.flush();
    }, delay);
  }

  /** Sends what the editor has and takes what other devices sent. */
  flush(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.idle;
    }
    this.running = true;
    this.idle = this.run().finally(() => {
      this.running = false;
      if (!this.closed) this.host.onSettled?.();
    });
    return this.idle;
  }

  private async run(): Promise<void> {
    do {
      this.again = false;
      if (this.closed) return;
      const current = this.text();
      const edit = spliceBetween(this.shadowText, current);
      if (!edit && !this.remotePending) return;
      this.remotePending = false;
      let response: LiveResponse;
      try {
        response = await this.link.request({
          op: "edit",
          page: this.page,
          base: this.shadowVersion,
          ...(edit ?? { start: 0, delete: 0, insert: "" }),
        });
      } catch {
        // The hub is unreachable. The shadow is unchanged, so the same edit
        // (and whatever is typed meanwhile) goes out on the next try.
        this.host.onState?.("offline");
        this.later(RETRY_MS, true);
        return;
      }
      if (this.closed) return;
      if (!response.ok) {
        if (response.error === "unknown-version") {
          await this.resync();
          continue;
        }
        this.host.onState?.("offline");
        this.later(RETRY_MS, true);
        return;
      }
      this.host.onState?.("live");
      const own = String(response.own);
      const version = String(response.version);
      const merged = typeof response.text === "string" ? response.text : null;
      const typedSince = this.text() !== current;
      if (merged === null || merged === current) {
        // Nothing from other devices: the editor's text is the note.
        this.shadowText = current;
        this.shadowVersion = merged === null ? own : version;
        if (typedSince) this.again = true;
      } else if (typedSince || (this.frozen === null && this.host.busy?.())) {
        // Other devices' edits are waiting, but the user typed while the
        // request was away. Their text stands for `own` plus that typing;
        // send the typing first and take the merged text on a quiet round.
        this.shadowText = current;
        this.shadowVersion = own;
        this.remotePending = true;
        if (typedSince) this.again = true;
        else this.later(BUSY_RETRY_MS, true);
      } else {
        this.shadowText = merged;
        this.shadowVersion = version;
        this.show(merged);
        // An editor that normalises what it is given reports the
        // difference as an edit on the next round.
        if (this.text() !== merged) this.again = true;
      }
    } while (this.again);
  }

  /** The hub no longer has the version this editor was on: take its text. */
  private async resync(): Promise<void> {
    try {
      const opened = await this.link.request({ op: "open", page: this.page });
      if (this.closed || !opened.ok || typeof opened.text !== "string") return;
      this.shadowText = opened.text;
      this.shadowVersion = String(opened.version);
      this.show(opened.text);
    } catch {
      this.later(RETRY_MS, true);
    }
  }

  /**
   * Sends the last edits and stops. `finalText` is the editor's text at the
   * moment it went away, since the editor can no longer be asked.
   */
  async finish(finalText: string): Promise<void> {
    if (this.closed) return;
    this.frozen = finalText;
    if (this.retry !== null) clearTimeout(this.retry);
    this.retry = null;
    // A request already on its way finishes first, so its edit is not sent
    // twice; then one more round sends whatever is left.
    await this.flush();
    this.close();
  }

  close(): void {
    this.closed = true;
    this.unsubscribe();
    if (this.retry !== null) clearTimeout(this.retry);
    this.retry = null;
  }
}
