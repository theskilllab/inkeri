#!/usr/bin/env node
// Browser check for live editing: two copies of the app, each with its own
// local service, edit one shared page.
//
// Usage:
//   cargo build -p inkeri-p2p && npm run build
//   CHROMIUM=/path/to/chromium npm run test:live-app
//
// The services run with --lan: no relay, nothing leaves this machine. The
// app is served without the desktop shell's CSP, because that policy (made
// for the shell, where the service is inside the app) forbids the WebSocket
// a browser copy uses.

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, normalize, sep } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { chromium, webkit } from "playwright";

const engine = process.env.ENGINE === "webkit" ? webkit : chromium;
const DIST = fileURLToPath(new URL("../dist/", import.meta.url));
const BIN =
  process.env.INKERI_P2P ??
  fileURLToPath(new URL("../../../target/debug/inkeri-p2p", import.meta.url));
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".org": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
};

let failed = 0;
function check(name, condition, detail = "") {
  if (condition) {
    console.log(`PASS ${name}`);
  } else {
    failed += 1;
    console.log(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
  }
}

const server = createServer(async (request, response) => {
  const pathname = decodeURIComponent(new URL(request.url ?? "/", "http://x").pathname);
  const file = normalize(join(DIST, pathname === "/" ? "index.html" : pathname.slice(1)));
  if (!file.startsWith(DIST.endsWith(sep) ? DIST : DIST + sep)) {
    response.writeHead(403).end();
    return;
  }
  try {
    const data = await readFile(file);
    response.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
    response.end(data);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const hubs = [];
async function startHub(port, data) {
  data ??= await mkdtemp(join(tmpdir(), "inkeri-live-app-"));
  const child = spawn(BIN, ["serve", "--lan", "--port", String(port), "--data", data], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  hubs.push(child);
  const lines = createInterface({ input: child.stdout });
  await new Promise((resolve, reject) => {
    lines.on("line", (line) => line.startsWith("ready") && resolve());
    child.on("exit", () => reject(new Error("the service stopped before it was ready")));
  });
  return { child, data, port };
}

const firstPort = 47_100 + Math.floor(Math.random() * 400);
const browser = await engine.launch({
  executablePath: (engine === chromium && process.env.CHROMIUM) || undefined,
});
const errors = [];

/** One copy of the app, in its own browser profile, tied to one service. */
async function openApp(port, label) {
  const context = await browser.newContext({ viewport: { width: 1300, height: 900 } });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => {});
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(`${label}: ${error}`));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`${label}: ${message.text()}`);
  });
  await page.goto(`${base}/index.html?live=${port}`);
  await page.waitForSelector("#editor .odoc");
  await page.click("#toggle-source");
  return page;
}

const sourceOf = (page) => page.locator("#canonical").inputValue();
const waitSource = (page, pattern, timeout = 10_000) =>
  page.waitForFunction(
    (text) => document.querySelector("#canonical").value.includes(text),
    pattern,
    { timeout },
  );
async function typeAtEnd(page, text) {
  await page.locator(".odoc").click();
  await page.waitForTimeout(80);
  await page.keyboard.press("Control+End");
  await page.waitForTimeout(80);
  await page.keyboard.type(text);
}

try {
  const hubA = await startHub(firstPort);
  let hubB = await startHub(firstPort + 1);
  const a = await openApp(hubA.port, "a");
  let b = await openApp(hubB.port, "b");

  // A makes a page and shares it.
  await a.click("#new-page");
  await a.waitForFunction(() => document.querySelector("#canonical").value.includes("#+TITLE: Untitled"));
  await typeAtEnd(a, "* First heading");
  await waitSource(a, "* First heading");
  check("an ordinary page is not marked live", (await a.locator("#toggle-live").getAttribute("data-live")) === "off");
  await a.click("#toggle-live");
  await a.click("#live-share");
  await a.waitForSelector("#live-code");
  const code = await a.locator("#live-code").inputValue();
  check("sharing gives a code", /^[0-9a-f]{64}@.+:[0-9a-f]+$/.test(code), code);
  check("the button shows the page is live", (await a.locator("#toggle-live").getAttribute("data-live")) === "on");
  await a.click("#toggle-live");
  check("the panel closes from its button", await a.locator("#live-panel").isHidden());

  // B joins with the code and gets the page.
  await b.click("#toggle-live");
  await b.fill("#live-join-code", code);
  await b.click("#live-join");
  await waitSource(b, "* First heading", 20_000);
  check("joining opens the shared page", (await sourceOf(b)) === (await sourceOf(a)), JSON.stringify(await sourceOf(b)));
  await b.waitForFunction(() => document.querySelector("#toggle-live").dataset.live === "on");
  check("the joined page is marked live", true);
  check(
    "the joined page is in the page list",
    (await b.locator("#pages-list").innerText()).includes("Untitled"),
  );

  // Typing on each side appears on the other, formatted.
  await typeAtEnd(a, "\n* TODO From A");
  await waitSource(b, "* TODO From A");
  await b.waitForSelector(".odoc-h:has-text('From A') .odoc-kw");
  check("a heading typed on A is a formatted heading on B", true);
  await typeAtEnd(b, "\n- [ ] from B");
  await waitSource(a, "- [ ] from B");
  await a.waitForSelector(".odoc-li:has-text('from B') .odoc-box");
  check("a checkbox typed on B is a checkbox on A", true);

  // A click on one side (not typing) travels too.
  await b.locator(".odoc-li:has-text('from B') .odoc-box").click();
  await waitSource(a, "- [X] from B");
  check("ticking a checkbox on B ticks it on A", true);

  // Both type at the same time, on different lines.
  await a.locator(".odoc-h-text", { hasText: "First heading" }).click();
  await a.keyboard.press("End");
  await b.locator(".odoc-li-text", { hasText: "from B" }).click();
  await b.keyboard.press("End");
  const wordsA = " alpha beta gamma delta";
  const wordsB = " one two three four";
  await Promise.all([a.keyboard.type(wordsA, { delay: 15 }), b.keyboard.type(wordsB, { delay: 15 })]);
  await waitSource(a, `from B${wordsB}`);
  await waitSource(b, `First heading${wordsA}`);
  await a.waitForTimeout(600);
  check(
    "typing on both at once keeps both, unbroken",
    (await sourceOf(a)).includes(`* First heading${wordsA}\n`) && (await sourceOf(a)).includes(`- [X] from B${wordsB}`),
    JSON.stringify(await sourceOf(a)),
  );
  check("both copies show the same text", (await sourceOf(a)) === (await sourceOf(b)));

  // The caret stays where the user is typing while the other side edits.
  await a.locator(".odoc-h-text", { hasText: "First heading" }).click();
  await a.keyboard.press("End");
  await a.keyboard.type(" X");
  await typeAtEnd(b, "\nremote line");
  await waitSource(a, "remote line");
  await a.keyboard.type("Y");
  await waitSource(b, "delta XY");
  check("the caret is not moved by an edit from the other side", (await sourceOf(a)).includes("delta XY\n"));

  // The source panel is an editor too.
  const edited = (await sourceOf(a)).replace("remote line", "remote line, edited in the source panel");
  await a.locator("#canonical").fill(edited);
  await waitSource(b, "edited in the source panel");
  await a.waitForSelector(".odoc-li:has-text('edited in the source panel')");
  check("an edit in the source panel reaches the other side", true);

  // Both sides count each other.
  const title = await a.locator("#toggle-live").getAttribute("title");
  check("the button reports the connected device", /1 other device connected/.test(title ?? ""), title ?? "");

  // B's service restarts (the app is closed and opened again). The shared
  // page is still shared, and it catches up on what A typed meanwhile.
  await b.context().close();
  hubB.child.kill("SIGINT");
  await new Promise((resolve) => hubB.child.on("exit", resolve));
  await typeAtEnd(a, "\ntyped while B was away");
  await waitSource(a, "typed while B was away");
  hubB = await startHub(hubB.port, hubB.data);
  b = await openApp(hubB.port, "b");
  // A browser copy keeps its pages in memory only, so after a reload the
  // page comes back by joining again; the service still holds the note.
  await b.click("#toggle-live");
  await b.fill("#live-join-code", code);
  await b.click("#live-join");
  await waitSource(b, "typed while B was away", 20_000);
  check("after a restart the page catches up", (await sourceOf(b)) === (await sourceOf(a)), JSON.stringify(await sourceOf(b)));

  // Stop sharing on B: B keeps its text and stops following.
  await b.click("#toggle-live");
  await b.click("#live-stop");
  await b.waitForFunction(() => document.querySelector("#toggle-live").dataset.live === "off");
  await b.click("#toggle-live");
  await typeAtEnd(a, "\nafter B stopped");
  await a.waitForTimeout(800);
  check("a page that stopped sharing no longer follows", !(await sourceOf(b)).includes("after B stopped") && (await sourceOf(b)).includes("typed while B was away"));

  check("no page errors", errors.length === 0, errors.join(" | "));
} catch (error) {
  failed += 1;
  console.log(`FAIL (exception) ${error?.stack ?? error}`);
  if (errors.length) console.log(`page errors: ${errors.join(" | ")}`);
} finally {
  await browser.close();
  server.close();
  for (const child of hubs) child.kill("SIGINT");
}
console.log(failed === 0 ? "ALL PASS" : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
