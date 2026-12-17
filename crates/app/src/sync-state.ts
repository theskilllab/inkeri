// What the sync button says. It never claims more than is known: "Synced"
// means that everything connected right now has every change made here.
//
// Nothing here touches the DOM, so it runs in Node for tests.

import type { SpaceInfo } from "./space";

export type SaveState = "saved" | "saving" | "dirty" | "error";

export interface SyncModel {
  save: SaveState;
  /** Why saving failed. */
  saveDetail: string;
  space: SpaceInfo;
  /** The open page is shared with someone by code. */
  shared: boolean;
  /** This device's own relay has not answered for a while. */
  relayLost: boolean;
  /** When everything was last known to be synced. */
  lastSynced: Date | null;
}

export interface SyncState {
  kind: "ok" | "busy" | "here" | "off" | "bad";
  label: string;
  say: string;
}

const two = (value: number) => String(value).padStart(2, "0");
export const clock = (time: Date): string => `${two(time.getHours())}:${two(time.getMinutes())}`;

export function syncState(model: SyncModel): SyncState {
  const { space, save } = model;
  const { sync } = space;
  const syncs = space.paired || model.shared;
  const last = model.lastSynced ? ` Last synced at ${clock(model.lastSynced)}.` : "";
  if (save === "error") {
    return { kind: "bad", label: "Not saved", say: model.saveDetail || "Your changes could not be saved on this device." };
  }
  if (syncs && !space.reachable) {
    return {
      kind: "bad",
      label: "Not syncing",
      say: "The sync service is not answering. Your changes are saved on this device.",
    };
  }
  if (syncs && sync.offline) {
    return {
      kind: "off",
      label: "Offline · saved here",
      say: "Working offline. Your changes are saved on this device and sync when you go online.",
    };
  }
  if (save !== "saved") {
    return syncs && sync.reach > 0
      ? { kind: "busy", label: "Syncing…", say: "Sending changes to your other devices…" }
      : { kind: "busy", label: "Saving…", say: "Saving your changes on this device…" };
  }
  if (!syncs) {
    return { kind: "here", label: "Saved here", say: "Your notes are saved on this device only." };
  }
  if (sync.reach === 0) {
    return model.relayLost
      ? {
          kind: "bad",
          label: "Relay unreachable",
          say: "Your relay is not answering, so devices on other networks cannot be found. Your changes are saved on this device.",
        }
      : {
          kind: "here",
          label: "Saved here",
          say: `No other device is connected right now. Your changes are saved here and sync when one is.${last}`,
        };
  }
  if (sync.waiting > 0) {
    const what = sync.waiting === 1 ? "1 note is" : `${sync.waiting} notes are`;
    return { kind: "busy", label: "Syncing…", say: `${what} still syncing…` };
  }
  return { kind: "ok", label: "Synced", say: "Every connected device has all your changes." };
}

/** How long ago `seconds` (since 1970) was: "5 min ago". */
export function ago(seconds: number, now: number = Date.now()): string {
  const minutes = Math.floor(Math.max(0, now / 1000 - seconds) / 60);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "yesterday" : `${days} days ago`;
}

/** Whether a device is there, or when it last was. */
export function presence(device: SpaceInfo["others"][number], offline: boolean): string {
  if (device.linked && !offline) return "Connected";
  return device.seen ? `Not connected · seen ${ago(device.seen)}` : "Not connected";
}

export interface RelayState {
  name: string;
  state: string;
  connected: boolean;
}

export function relayState(sync: SpaceInfo["sync"]): RelayState {
  const own = sync.relay.own;
  const connected = sync.relay.connected && !sync.offline;
  return {
    name: own ? own.replace(/^https?:\/\//, "").replace(/\.?\/$/, "") : "Public relays",
    state: sync.offline ? "Paused while offline" : connected ? "Connected" : "Not connected",
    connected,
  };
}
