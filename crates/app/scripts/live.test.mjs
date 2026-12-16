// Live editing between two devices, run without a browser.
//   cargo build -p inkeri-p2p && npm run test:live
// Starts two real `inkeri-p2p serve` processes on this machine (no relay,
// loopback only) and drives the editor's side of the protocol against them,
// with a plain string standing in for each editor.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test, { after, afterEach } from "node:test";
import { fileURLToPath } from "node:url";

import { LiveNote, spliceBetween, startPort, webSocketLink } from "../src/live.ts";

const BIN =
  process.env.INKERI_P2P ??
  fileURLToPath(new URL("../../../target/debug/inkeri-p2p", import.meta.url));

const running = new Set();
const notes = new Set();
function stopAll() {
  // A live note keeps retrying while its service is away; stop it first.
  for (const note of notes) note.close();
  notes.clear();
  for (const child of running) child.kill("SIGINT");
  running.clear();
}
after(stopAll);
afterEach(stopAll);

let nextPort = 46_100 + Math.floor(Math.random() * 500);

/** Starts a hub and resolves once it accepts editors. */
async function startHub(data, port) {
  data ??= await mkdtemp(join(tmpdir(), "inkeri-live-"));
  port ??= nextPort++;
  const child = spawn(BIN, ["serve", "--lan", "--port", String(port), "--data", data], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  running.add(child);
  const lines = createInterface({ input: child.stdout });
  await new Promise((resolve, reject) => {
    lines.on("line", (line) => line.startsWith("ready") && resolve());
    child.on("exit", () => reject(new Error("the hub stopped before it was ready")));
  });
  return {
    data,
    port,
    link: webSocketLink(`ws://127.0.0.1:${port}`),
    async stop() {
      running.delete(child);
      const gone = new Promise((resolve) => child.on("exit", resolve));
      child.kill("SIGINT");
      await gone;
    },
  };
}

/** A string that behaves like an editor attached to a live note. */
function editor(link, page, opened) {
  const state = { text: opened.text, shown: 0 };
  state.note = new LiveNote(
    link,
    page,
    {
      getText: () => state.text,
      applyText: (text) => {
        state.text = text;
        state.shown += 1;
      },
    },
    opened,
  );
  notes.add(state.note);
  state.type = (at, insert, remove = 0) => {
    state.text = state.text.slice(0, at) + insert + state.text.slice(at + remove);
    state.note.touch();
  };
  return state;
}

async function ask(link, message) {
  const answer = await link.request(message);
  assert.equal(answer.ok, true, `${JSON.stringify(message)} -> ${JSON.stringify(answer)}`);
  return answer;
}

/** Shares `source` from hub a and opens it in an editor on each side. */
async function pair(a, b, source) {
  const shared = await ask(a.link, { op: "share", page: "mine", source });
  const joined = await ask(b.link, { op: "join", code: shared.code });
  assert.equal(joined.text, source);
  const bound = await ask(b.link, { op: "bind", page: "theirs", doc: joined.doc });
  return [editor(a.link, "mine", shared), editor(b.link, "theirs", bound)];
}

async function until(condition, what, limit = 10_000) {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > limit) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("the replacement between two texts", () => {
  assert.equal(spliceBetween("same", "same"), null);
  assert.deepEqual(spliceBetween("* One\n", "* DONE One\n"), { start: 2, delete: 0, insert: "DONE " });
  assert.deepEqual(spliceBetween("abcd", "ad"), { start: 1, delete: 2, insert: "" });
  assert.deepEqual(spliceBetween("aaa", "aaaa"), { start: 3, delete: 0, insert: "a" });
  assert.deepEqual(spliceBetween("", "x"), { start: 0, delete: 0, insert: "x" });
  // 😀 and 😁 share their first UTF-16 unit; the replacement must cover the
  // whole character, never half of one.
  assert.deepEqual(spliceBetween("a😀b", "a😁b"), { start: 1, delete: 2, insert: "😁" });
  assert.deepEqual(spliceBetween("😀😀", "😀"), { start: 2, delete: 2, insert: "" });
});

test("which port the app tries for the service when it starts", () => {
  const at = (over) =>
    startPort({ search: "", hostname: "127.0.0.1", remembered: null, automated: false, ...over });
  assert.equal(at({}), "4455", "served from this computer: the default port");
  assert.equal(at({ hostname: "localhost" }), "4455");
  assert.equal(at({ hostname: "notes.example.org" }), null, "served from elsewhere: nothing");
  assert.equal(at({ automated: true }), null, "a test browser never finds the real service");
  assert.equal(at({ hostname: "notes.example.org", remembered: "5000" }), "5000");
  assert.equal(at({ search: "?live=4999", automated: true }), "4999", "a named port always counts");
  assert.equal(at({ search: "?live=off", remembered: "5000" }), null, "and it can be turned off");
});

test("typing on one device appears on the other", async () => {
  const a = await startHub();
  const b = await startHub();
  const [mine, theirs] = await pair(a, b, "#+TITLE: Shared\n\n* One\nbody\n");
  mine.type(mine.text.indexOf("\nbody"), " edited");
  await until(() => theirs.text === "#+TITLE: Shared\n\n* One edited\nbody\n", "a's edit on b");
  theirs.type(theirs.text.length, "* Two 😀\n");
  await until(() => mine.text === "#+TITLE: Shared\n\n* One edited\nbody\n* Two 😀\n", "b's edit on a");
  assert.equal((await ask(a.link, { op: "open", page: "mine" })).peers, 1);
});

test("both devices typing at once end with the same text and lose nothing", async () => {
  const a = await startHub();
  const b = await startHub();
  const [mine, theirs] = await pair(a, b, "* Top\nshared line\n* Bottom\n");
  const typed = [];
  for (let round = 0; round < 40; round += 1) {
    // a types at the end of the first line, b in the middle of the second
    // and, every few rounds, at the same place as a.
    const aWord = `a${round};`;
    mine.type(mine.text.indexOf("\n"), aWord);
    const bWord = `b${round};`;
    const where = round % 4 === 0 ? theirs.text.indexOf("\n") : theirs.text.indexOf("shared") + 6;
    theirs.type(where, bWord);
    typed.push(aWord, bWord);
    await pause(round % 3 === 0 ? 0 : 7);
  }
  await until(
    () => mine.text === theirs.text && typed.every((word) => mine.text.includes(word)),
    "both editors to agree",
  );
  await pause(300);
  assert.equal(mine.text, theirs.text);
  for (const word of typed) {
    assert.equal(mine.text.split(word).length, 2, `${word} appears exactly once`);
  }
  assert.ok(mine.text.endsWith("* Bottom\n"));
  assert.equal((await ask(a.link, { op: "open", page: "mine" })).text, mine.text);
  assert.equal((await ask(b.link, { op: "open", page: "theirs" })).text, mine.text);
});

test("edits typed while this device's service is down are sent when it returns", async () => {
  const a = await startHub();
  let b = await startHub();
  const [mine, theirs] = await pair(a, b, "* One\n");
  await b.stop();
  theirs.type(6, "typed while down\n");
  mine.type(6, "typed on a\n");
  await pause(300);
  // The same data folder and port: the editor finds it again by itself.
  b = await startHub(b.data, b.port);
  await until(
    () =>
      mine.text === theirs.text &&
      mine.text.includes("typed while down\n") &&
      mine.text.includes("typed on a\n"),
    "both editors to agree after the restart",
    20_000,
  );
});

test("closing a page sends its last edits first", async () => {
  const a = await startHub();
  const b = await startHub();
  const [mine, theirs] = await pair(a, b, "* One\n");
  mine.type(5, " more");
  mine.type(10, " and more");
  // The editor goes away with the second edit possibly unsent.
  await mine.note.finish(mine.text);
  await until(() => theirs.text === "* One more and more\n", "the last edits on b");
});
