// What the sync button says.   npm run test:space
import assert from "node:assert/strict";
import test from "node:test";

import { UNPAIRED } from "../src/space.ts";
import { ago, presence, relayState, syncState } from "../src/sync-state.ts";

const model = (space = {}, rest = {}) => ({
  save: "saved",
  saveDetail: "",
  space: { ...UNPAIRED, ...space, sync: { ...UNPAIRED.sync, ...space.sync } },
  shared: false,
  relayLost: false,
  lastSynced: null,
  ...rest,
});
const label = (...args) => syncState(model(...args)).label;
const paired = (sync = {}, rest = {}) => [{ paired: true, devices: 1, sync }, rest];

test("a device on its own only says that notes are saved", () => {
  assert.equal(label(), "Saved here");
  assert.equal(label({}, { save: "dirty" }), "Saving…");
  // Whatever the relay does, it has nothing to do with this.
  assert.equal(label({}, { relayLost: true }), "Saved here");
});

test("it says synced only when everything connected has everything", () => {
  assert.equal(label(...paired({ reach: 0 })), "Saved here");
  assert.equal(label(...paired({ reach: 1, waiting: 2 })), "Syncing…");
  assert.equal(label(...paired({ reach: 1 }, { save: "dirty" })), "Syncing…");
  assert.equal(label(...paired({ reach: 1 })), "Synced");
  assert.equal(label({ sync: { reach: 1 } }, { shared: true }), "Synced");
});

test("what is wrong comes first", () => {
  assert.equal(label(...paired({ reach: 1, offline: true }, { save: "error" })), "Not saved");
  assert.equal(label(...paired({ offline: true })), "Offline · saved here");
  assert.equal(label({ paired: true, reachable: false, sync: { reach: 1 } }), "Not syncing");
  // Devices that are connected anyway do not need the relay.
  assert.equal(label(...paired({ reach: 0 }, { relayLost: true })), "Relay unreachable");
  assert.equal(label(...paired({ reach: 1 }, { relayLost: true })), "Synced");
});

test("devices and the relay are described", () => {
  const now = Date.UTC(2026, 0, 10, 12);
  const before = (seconds) => ago(now / 1000 - seconds, now);
  assert.deepEqual(
    [before(-5), before(20), before(300), before(7200), before(90_000), before(400_000)],
    ["just now", "just now", "5 min ago", "2 h ago", "yesterday", "4 days ago"],
  );
  const device = { id: "x", name: "Desk", linked: true, seen: null };
  assert.equal(presence(device, false), "Connected");
  assert.equal(presence(device, true), "Not connected");
  const relay = { own: "https://relay.example.com./", connected: true };
  assert.deepEqual(relayState({ ...UNPAIRED.sync, relay }), {
    name: "relay.example.com",
    state: "Connected",
    connected: true,
  });
  assert.equal(relayState({ ...UNPAIRED.sync, relay, offline: true }).connected, false);
});
