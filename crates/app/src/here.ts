// Who else is on a page, and telling them that this device is.
//
// The hub carries this between devices (`crates/p2p/src/here.rs`). Nothing
// here touches the DOM, so it runs in Node for tests.

import type { LiveLink } from "./live";

/** Somebody on a page on another device. */
export interface Visitor {
  device: string;
  /** The device's name for an own one, else what the person calls themself. */
  name: string | null;
  own: boolean;
  /** They typed a moment ago. */
  editing: boolean;
  /** Where their caret is, in UTF-16 units of the text at `version`. */
  at: number | null;
  /** Where what they selected starts, when it is more than a caret. */
  anchor?: number | null;
}

export interface PageVisitors {
  version: string;
  visitors: Visitor[];
}

export type Visitors = Record<string, PageVisitors>;

export const visitorName = (visitor: Visitor): string =>
  visitor.name ?? (visitor.own ? "Your other device" : "Someone");

/** What stands on a caret: the first name, or all of a device's name. */
export const shortName = (visitor: Visitor): string =>
  visitor.own ? visitorName(visitor) : visitorName(visitor).split(" ")[0];

/** One or two letters for a round mark. */
export function initials(visitor: Visitor): string {
  const words = visitorName(visitor)
    .split(/[\s\-_.]+/)
    .filter(Boolean);
  const letters = [words[0], words.length > 1 ? words[words.length - 1] : ""].map(
    (word) => [...(word ?? "")][0] ?? "",
  );
  return letters.join("").toUpperCase() || "?";
}

export const activity = (visitor: Visitor): string =>
  `${visitor.editing ? "Editing" : "Viewing"}${visitor.own ? " · your device" : ""}`;

/** For a screen reader: "2 others on this page: Bo is editing, Cy is viewing". */
export function visitorsLabel(visitors: Visitor[]): string {
  const who = visitors.map((one) => `${shortName(one)} is ${one.editing ? "editing" : "viewing"}`);
  const count = visitors.length === 1 ? "1 other" : `${visitors.length} others`;
  return `${count} on this page: ${who.join(", ")}`;
}

/** White text can be read on each. */
const COLOURS = [
  "#0b6b6b",
  "#7a3b69",
  "#2f5d9e",
  "#9a3412",
  "#5b4bb3",
  "#4d6a12",
  "#a3295b",
  "#85560a",
];
const given = new Map<string, string>();

/** A device keeps its colour; two only share one when there are many. */
export function colourOf(device: string): string {
  const known = given.get(device);
  if (known) return known;
  let start = 0;
  for (const character of device) start = (start * 31 + character.charCodeAt(0)) % COLOURS.length;
  const taken = new Set(given.values());
  const order = COLOURS.map((_, index) => COLOURS[(start + index) % COLOURS.length]);
  const colour = order.find((one) => !taken.has(one)) ?? order[0];
  given.set(device, colour);
  return colour;
}

/** What the others are told. */
export interface Here {
  page: string;
  version: string;
  at: number | null;
  /** The other end of a selection. */
  anchor: number | null;
  editing: boolean;
}

/** How long after typing somebody still counts as editing. */
export const EDITING_MS = 60_000;
const SEND_MS = 80;
/** The hub takes a page for left after a minute and a half. */
const REPEAT_MS = 30_000;

/**
 * Tells the hub what is open here. `read` is asked when there is something to
 * send: `null` when nothing is open, or `undefined` when that cannot be said
 * yet and `poke` will be called again.
 */
export class HereTeller {
  private readonly link: LiveLink;
  private readonly read: () => Here | null | undefined;
  private told = "null";
  private timer: ReturnType<typeof setTimeout> | null = null;
  private repeat: ReturnType<typeof setTimeout> | null = null;
  private sending = false;
  private more = false;

  constructor(link: LiveLink, read: () => Here | null | undefined) {
    this.link = link;
    this.read = read;
  }

  /** Something may have changed. */
  poke(): void {
    this.timer ??= setTimeout(() => {
      this.timer = null;
      void this.send(false);
    }, SEND_MS);
  }

  /** Tells it once more, though it is the same here. */
  again(): void {
    this.told = "";
    this.poke();
  }

  /** Tells it at once: the app may be stopped next. */
  now(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    void this.send(false);
  }

  private async send(repeat: boolean): Promise<void> {
    // In turn, or an older one could arrive last.
    if (this.sending) {
      this.more = true;
      return;
    }
    const here = this.read();
    if (here === undefined) return;
    const next = JSON.stringify(here);
    if (next === this.told && !repeat) return;
    this.sending = true;
    let done = false;
    try {
      done = (await this.link.request(here ? { op: "here", ...here } : { op: "away" })).ok;
    } catch {
      // The hub went away, and what it was told with it.
    }
    this.sending = false;
    this.told = done ? next : "";
    if (this.repeat !== null) clearTimeout(this.repeat);
    this.repeat = here ? setTimeout(() => void this.send(true), REPEAT_MS) : null;
    if (this.more) {
      this.more = false;
      this.poke();
    }
  }
}
