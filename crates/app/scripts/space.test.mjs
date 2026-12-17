// Pairing two devices, run without a browser.
//   cargo build -p inkeri-p2p && npm run test:space
// Two real `inkeri-p2p serve` processes on this machine (no relay), each
// with an in-memory page store and the app's sync logic on top.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test, { after, afterEach } from "node:test";
import { fileURLToPath } from "node:url";

import { webSocketLink } from "../src/live.ts";
import { createMemoryPages } from "../src/pages-memory.ts";
import { SpaceSync } from "../src/space.ts";

const BIN =
  process.env.INKERI_P2P ??
  fileURLToPath(new URL("../../../target/debug/inkeri-p2p", import.meta.url));

const running = new Set();
const spaces = new Set();
function stopAll() {
  for (const space of spaces) space.close();
  spaces.clear();
  for (const child of running) child.kill("SIGINT");
  running.clear();
}
after(stopAll);
afterEach(stopAll);

let nextPort = 46_700 + Math.floor(Math.random() * 300);
const seedOf = (date) => `#+TITLE: ${date}\n`;

/** One device: a service, a page store, and the app's sync on top. */
async function device(options = {}) {
  const data = options.data ?? (await mkdtemp(join(tmpdir(), "inkeri-space-")));
  const port = options.port ?? nextPort++;
  const child = spawn(BIN, ["serve", "--lan", "--port", String(port), "--data", data], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  running.add(child);
  const lines = createInterface({ input: child.stdout });
  await new Promise((resolve, reject) => {
    lines.on("line", (line) => line.startsWith("ready") && resolve());
    child.on("exit", () => reject(new Error("the service stopped before it was ready")));
  });
  const store = createMemoryPages(options.seed ?? []);
  const link = webSocketLink(`ws://127.0.0.1:${port}`);
  const state = { open: null, changes: 0, boundOpen: [], left: [], folders: options.folders ?? [] };
  const space = new SpaceSync(link, store, {
    isOpen: (page) => page === state.open,
    followedVersion: () => undefined,
    onPagesChanged: () => (state.changes += 1),
    onBound: (page, bound) => state.boundOpen.push({ page, ...bound }),
    onInfo: () => {},
    onGone: async (page) => {
      state.left.push(page);
      state.open = null;
    },
    journalSeed: seedOf,
    folders: () => state.folders,
    onFolders: (paths) => (state.folders = paths),
  });
  spaces.add(space);
  return {
    data,
    port,
    link,
    store,
    space,
    state,
    pages: space.wrap(),
    async stop() {
      space.close();
      spaces.delete(space);
      running.delete(child);
      const gone = new Promise((resolve) => child.on("exit", resolve));
      child.kill("SIGINT");
      await gone;
    },
  };
}

async function until(condition, what, limit = 15_000) {
  const started = Date.now();
  for (;;) {
    if (await condition()) return;
    if (Date.now() - started > limit) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

/** Title → source of every page in a store. */
async function contents(store) {
  const result = {};
  for (const row of await store.listPages()) {
    result[row.title] = (await store.openPage(row.noteId)).source;
  }
  return result;
}

const sameContents = (a, b) => async () =>
  JSON.stringify(Object.entries(await contents(a.store)).sort()) ===
  JSON.stringify(Object.entries(await contents(b.store)).sort());

/** `b` asks to be let in with `a`'s code, and the person on `a` says yes. */
async function pair(a, b) {
  const offer = await a.space.offer("Desk");
  const stop = a.link.onEvent((event) => {
    if (event.event === "pair-ask") void a.space.answer(event.device, true);
  });
  const joined = await b.space.join(offer.code, "Pocket");
  stop();
  assert.equal(joined.paired, true);
}

test("a device that is refused, or gives up, is not paired", async () => {
  const a = await device();
  const b = await device({ seed: [{ source: "#+TITLE: Mine\n" }] });
  let answer = false;
  const asks = [];
  a.link.onEvent((event) => {
    if (event.event !== "pair-ask") return;
    asks.push(event);
    if (answer !== null) void a.space.answer(event.device, answer);
  });
  const numbers = [];
  const refused = await a.space.offer("Desk");
  await assert.rejects(b.space.join(refused.code, "Pocket", (number) => numbers.push(number)), /did not add/);
  assert.equal(asks[0].name, "Pocket");
  assert.deepEqual(numbers, [asks[0].number]);
  // The same code does not work a second time.
  await assert.rejects(b.space.join(refused.code, "Pocket"), /used already/);
  answer = null;
  const left = await a.space.offer("Desk");
  await assert.rejects(
    b.space.join(left.code, "Pocket", () => void b.space.leave()),
    /cancelled/,
  );
  assert.equal(b.space.info.paired, false);
  assert.deepEqual(Object.keys(await contents(b.store)), ["Mine"]);
});

test("pairing brings each device's pages to the other", async () => {
  const a = await device({ seed: [{ source: "#+TITLE: Plans\n\n* TODO Ship\n" }] });
  const b = await device({ seed: [{ source: "#+TITLE: Recipes\n\nSoup.\n" }] });
  await pair(a, b);
  await until(sameContents(a, b), "both devices to hold the same pages");
  assert.deepEqual(Object.keys(await contents(a.store)).sort(), ["Plans", "Recipes"]);
  assert.equal((await contents(b.store)).Plans, "#+TITLE: Plans\n\n* TODO Ship\n");
  await until(() => a.space.info.devices === 1 && b.space.info.devices === 1, "each to know the other");
  await until(() => a.state.changes > 0 && b.state.changes > 0, "the app to be told its pages changed");
});

test("pages made, saved and renamed after pairing travel without sharing each", async () => {
  const a = await device();
  const b = await device();
  await pair(a, b);
  const made = await a.pages.createPage("#+TITLE: Fresh\n");
  await until(async () => "Fresh" in (await contents(b.store)), "the new page on b");
  await a.pages.savePage(made.noteId, "#+TITLE: Fresh\n\nwritten on a\n");
  await until(async () => (await contents(b.store)).Fresh?.includes("written on a"), "a's save on b");
  // b changes it outside an editor (as the agenda does) and renames it.
  const onB = (await b.store.listPages()).find((row) => row.title === "Fresh");
  await b.pages.savePage(onB.noteId, "#+TITLE: Fresh\n\nwritten on a\n* DONE from b\n");
  await b.pages.renamePage(onB.noteId, "Renamed");
  await until(
    async () => (await contents(a.store)).Renamed === "#+TITLE: Renamed\n\nwritten on a\n* DONE from b\n",
    "b's save and rename on a",
  );
  assert.equal(Object.keys(await contents(a.store)).length, 1);
});

test("folders made by hand are on both devices, and gone from both", async () => {
  const a = await device({ folders: ["Work", "Work/Old"] });
  const b = await device({ folders: ["Home"] });
  await pair(a, b);
  const both = (...paths) => () => [a, b].every(({ state }) => [...state.folders].sort().join() === paths.join());
  await until(both("Home", "Work", "Work/Old"), "each to have the other's folders");
  a.state.folders = ["Home", "Work"];
  await a.space.setFolders({ "Work/Old": false });
  await until(both("Home", "Work"), "the folder to go from both");
  // Reconciling must not bring it back, and it can be made again.
  await b.space.reconcile();
  assert.ok(both("Home", "Work")());
  b.state.folders = [...b.state.folders, "Work/Old"];
  await b.space.setFolders({ "Work/Old": true });
  await until(both("Home", "Work", "Work/Old"), "the folder to come back");
  // A folder the list refuses does not hold back the pages.
  b.state.folders = [...b.state.folders, "bad\u0007name"];
  await b.store.createPage("#+TITLE: Still here\n");
  await b.space.reconcile();
  await until(async () => "Still here" in (await contents(a.store)), "the page on a");
});

test("saves on both devices at once are both kept", async () => {
  const a = await device({ seed: [{ source: "#+TITLE: Tasks\n* TODO One\n* TODO Two\n" }] });
  const b = await device();
  await pair(a, b);
  await until(sameContents(a, b), "the page on b");
  const idA = (await a.store.listPages())[0].noteId;
  const idB = (await b.store.listPages())[0].noteId;
  await Promise.all([
    a.pages.savePage(idA, "#+TITLE: Tasks\n* DONE One\n* TODO Two\n"),
    b.pages.savePage(idB, "#+TITLE: Tasks\n* TODO One\n* DONE Two\n"),
  ]);
  await until(
    async () =>
      (await contents(a.store)).Tasks === "#+TITLE: Tasks\n* DONE One\n* DONE Two\n" &&
      (await contents(b.store)).Tasks === "#+TITLE: Tasks\n* DONE One\n* DONE Two\n",
    "both changes on both devices",
  );
});

test("a journal day written on both devices before pairing becomes one day", async () => {
  const day = "2026-11-30";
  const a = await device({ seed: [{ journalDate: day, source: `${seedOf(day)}* Morning on a\n` }] });
  const b = await device({ seed: [{ journalDate: day, source: `${seedOf(day)}* Evening on b\n` }] });
  await pair(a, b);
  await until(async () => {
    const onA = (await a.store.journalPage(day))?.source ?? "";
    const onB = (await b.store.journalPage(day))?.source ?? "";
    return onA === onB && onA.includes("* Morning on a\n") && onA.includes("* Evening on b\n");
  }, "one journal day holding both texts");
  const merged = (await a.store.journalPage(day)).source;
  assert.equal(merged.split("#+TITLE").length, 2, "one title line");
  // Still one journal page on each device, and it is a journal.
  for (const each of [a, b]) {
    const rows = await each.store.listPages();
    assert.deepEqual(rows.map((row) => [row.kind, row.journalDate]), [["journal", day]]);
  }
});

test("a journal day first written after pairing lands in the other device's journal", async () => {
  const a = await device();
  const b = await device();
  await pair(a, b);
  await a.pages.createJournal("2026-12-01", `${seedOf("2026-12-01")}* Tuesday\n`);
  await until(async () => (await b.store.journalPage("2026-12-01")) !== null, "the day on b");
  const row = (await b.store.listPages())[0];
  assert.equal(row.kind, "journal");
  assert.equal(row.journalDate, "2026-12-01");
  await until(
    async () => (await b.store.journalPage("2026-12-01")).source === `${seedOf("2026-12-01")}* Tuesday\n`,
    "the day's text on b",
  );
});

test("a page that is open is left to its editor", async () => {
  const a = await device({ seed: [{ source: "#+TITLE: Open\n" }] });
  const b = await device();
  const idA = (await a.store.listPages())[0].noteId;
  a.state.open = idA;
  await pair(a, b);
  // The app is handed the version its text stands for, to start an editor.
  await until(() => a.state.boundOpen.length === 1, "the open page to be put on the list");
  const bound = a.state.boundOpen[0];
  assert.equal(bound.page, idA);
  assert.equal(bound.source, "#+TITLE: Open\n");
  assert.equal(typeof bound.own, "string");
  await until(async () => "Open" in (await contents(b.store)), "the page on b");
  // A change from b does not touch a's store while the page is open there.
  const idB = (await b.store.listPages())[0].noteId;
  await b.pages.savePage(idB, "#+TITLE: Open\nfrom b\n");
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal((await a.store.openPage(idA)).source, "#+TITLE: Open\n");
  // Once it is closed, the store catches up.
  a.state.open = null;
  await a.space.reconcile();
  assert.equal((await a.store.openPage(idA)).source, "#+TITLE: Open\nfrom b\n");
});

test("a device that lost its pages gets them back from its service", async () => {
  const a = await device({ seed: [{ source: "#+TITLE: Kept\n\nbody\n" }] });
  const b = await device();
  await pair(a, b);
  await until(sameContents(a, b), "the page on b");
  await b.pages.createJournal("2026-12-02", `${seedOf("2026-12-02")}* On b\n`);
  await until(async () => (await a.store.listPages()).length === 2, "the journal day on a");
  // b's app restarts with an empty store (a browser reload); its service
  // kept everything.
  await b.stop();
  const again = await device({ data: b.data, port: b.port });
  await again.space.reconcile();
  assert.equal(again.space.info.paired, true);
  await until(sameContents(a, again), "b's pages to come back");
  assert.equal((await again.store.listPages()).length, 2);
  // Nothing was added twice on the other device.
  assert.equal((await a.store.listPages()).length, 2);
});

test("a deleted page is deleted on the other device, even one that was away", async () => {
  const a = await device({
    seed: [{ source: "#+TITLE: Keep\n" }, { source: "#+TITLE: Drop\n" }, { source: "#+TITLE: Drop too\n" }],
  });
  const b = await device();
  await pair(a, b);
  await until(sameContents(a, b), "the pages on b");
  const idOf = async (each, title) => (await each.store.listPages()).find((row) => row.title === title).noteId;

  // b has the page open when a deletes it: b's app leaves it first.
  b.state.open = await idOf(b, "Drop");
  await a.pages.deletePage(await idOf(a, "Drop"));
  await until(async () => !("Drop" in (await contents(b.store))), "the deletion on b");
  assert.equal(b.state.left.length, 1);
  assert.deepEqual(Object.keys(await contents(a.store)).sort(), ["Drop too", "Keep"]);

  // b's app is away for the next one and learns of it on its return.
  await b.stop();
  await a.pages.deletePage(await idOf(a, "Drop too"));
  const again = await device({ data: b.data, port: b.port });
  await again.space.reconcile();
  await until(sameContents(a, again), "b to end with the same pages as a");
  assert.deepEqual(Object.keys(await contents(again.store)), ["Keep"]);
  // And a does not get the deleted pages back from b.
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(Object.keys(await contents(a.store)), ["Keep"]);
});

/** Starts an always-on peer and resolves with the code it prints. */
async function alwaysOn() {
  const data = await mkdtemp(join(tmpdir(), "inkeri-peer-"));
  const child = spawn(BIN, ["peer", "--lan", "--data", data], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  running.add(child);
  const lines = createInterface({ input: child.stdout });
  return new Promise((resolve, reject) => {
    lines.on("line", (line) => {
      if (/^ {2}[0-9a-f]{64}@.+:[0-9a-f]+$/.test(line)) resolve(line.trim());
    });
    child.on("exit", () => reject(new Error("the peer stopped before it gave its code")));
  });
}

test("an always-on peer carries pages between devices that are never on together", async () => {
  const a = await device({ seed: [{ source: "#+TITLE: From a\n" }] });
  const b = await device();
  await pair(a, b);
  await until(sameContents(a, b), "the page on b");
  // a is given the peer's code; b learns of the peer from the list.
  const added = await a.space.addPeer(await alwaysOn());
  assert.equal(added.peers, 1);
  await until(
    () => a.space.info.peersLinked === 1 && b.space.info.peersLinked === 1,
    "both devices to reach the peer",
  );

  // b goes away. a writes, then goes away too: only the peer has it.
  await b.stop();
  const made = await a.pages.createPage("#+TITLE: While b was away\n");
  await a.pages.savePage(made.noteId, "#+TITLE: While b was away\n\nwritten on a\n");
  await a.space.settled();
  // Changes are left with the peer a moment after the edit.
  await new Promise((resolve) => setTimeout(resolve, 2500));
  await a.stop();

  // b comes back with an empty store and a gone: everything is there.
  const again = await device({ data: b.data, port: b.port });
  await again.space.reconcile();
  await until(
    async () => (await contents(again.store))["While b was away"] === "#+TITLE: While b was away\n\nwritten on a\n",
    "a's page to reach b through the peer",
  );
  assert.deepEqual(Object.keys(await contents(again.store)).sort(), ["From a", "While b was away"]);
});

test("a page saved right after it is made keeps that save", async () => {
  const a = await device();
  const b = await device();
  await pair(a, b);
  const made = await a.pages.createPage("#+TITLE: Quick\n");
  // No waiting: the page is still being put on the list.
  await a.pages.savePage(made.noteId, "#+TITLE: Quick\n\nsaved at once\n");
  await until(
    async () => (await contents(b.store)).Quick === "#+TITLE: Quick\n\nsaved at once\n",
    "the immediate save on b",
  );
});
