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

  // Both type in the same line, at the same place.
  for (const page of [a, b]) {
    await page.locator(".odoc-h-text", { hasText: "From A" }).click();
    await page.keyboard.press("End");
  }
  await Promise.all([a.keyboard.type("aaaaaa", { delay: 25 }), b.keyboard.type("bbbbbb", { delay: 25 })]);
  await a.waitForTimeout(1000);
  check(
    "typing in one line on both at once keeps both words in it",
    /\* TODO From A(a{6}b{6}|b{6}a{6})\n/.test(await sourceOf(a)) && (await sourceOf(a)) === (await sourceOf(b)),
    JSON.stringify([await sourceOf(a), await sourceOf(b)]),
  );

  // The caret stays where the user is typing while the other side edits.
  await a.locator(".odoc-h-text", { hasText: "First heading" }).click();
  await a.keyboard.press("End");
  await a.keyboard.type(" X");
  await typeAtEnd(b, "\nremote line");
  await waitSource(a, "remote line");
  await a.keyboard.type("Y");
  await waitSource(b, "delta XY");
  // A's own panel follows its editor after a short pause.
  await waitSource(a, "delta XY");
  check("the caret is not moved by an edit from the other side", (await sourceOf(a)).includes("delta XY\n"));

  // The source panel is an editor too.
  const edited = (await sourceOf(a)).replace("remote line", "remote line, edited in the source panel");
  await a.locator("#canonical").fill(edited);
  await waitSource(b, "edited in the source panel");
  await a.waitForSelector(".odoc-li:has-text('edited in the source panel')");
  check("an edit in the source panel reaches the other side", true);

  // The panel keeps up while the caret is in it, so typing there does not
  // take away what the other side just wrote.
  await a.locator("#canonical").focus();
  await a.keyboard.press("Control+End");
  await a.keyboard.press("ArrowUp");
  await a.keyboard.press("Home");
  await b.locator(".odoc-li-text", { hasText: "from B" }).click();
  await b.keyboard.press("End");
  await b.keyboard.type(" five");
  await waitSource(a, "three four five");
  await a.keyboard.type("- [ ] ahead\n");
  await waitSource(b, "- [ ] ahead");
  await b.waitForTimeout(600);
  check(
    "typing in the source panel keeps what arrived meanwhile, and its place",
    (await sourceOf(b)).includes("three four five\n- [ ] ahead\n") && (await sourceOf(a)) === (await sourceOf(b)),
    JSON.stringify([await sourceOf(a), await sourceOf(b)]),
  );

  // Both sides count each other.
  const title = await a.locator("#toggle-live").getAttribute("title");
  check("the button reports the connected device", /1 other device connected/.test(title ?? ""), title ?? "");

  // Who is on the page, and where they type.
  const picture = async (page, name) => {
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
  };
  const marks = (page) => page.locator("#visitors-button").getAttribute("aria-label");
  const marked = (page, label) =>
    page
      .waitForFunction((wanted) => {
        const button = document.querySelector("#visitors-button");
        return wanted === "" ? button.hidden : !button.hidden && button.getAttribute("aria-label") === wanted;
      }, label, { timeout: 10_000 })
      .then(() => true, () => false);
  /** Says the name as a person would, in Settings. */
  const introduce = async (page, name) => {
    await page.click("#settings-button");
    await page.click(".settings-nav-item[data-section=devices]");
    await page.fill("#devices-person", name);
    await page.click("#devices-person-send");
    await page.waitForSelector(".settings-error[data-kind=ok]");
    if (name === "Bo Example") await picture(page, "here-name");
    await page.click(".settings-close");
  };
  await introduce(b, "Bo Example");
  await b.click(".page-row");
  await b.locator(".odoc-h-text", { hasText: "From A" }).click();
  await b.keyboard.press("End");
  await b.keyboard.type(" over");
  await b.keyboard.type(" at");
  check("the other side sees who is editing", await marked(a, "1 other on this page: Bo is editing"), await marks(a));
  /** The text before B's caret in the line it is drawn in. */
  const before = (page) =>
    page.evaluate(() => {
      const caret = document.querySelector(".odoc-visitor");
      const line = caret?.closest(".odoc > *");
      if (!line) return null;
      const range = document.createRange();
      range.setStart(line, 0);
      range.setEndBefore(caret);
      return { text: range.toString(), name: caret.innerText };
    });
  const caretAfter = (page, text) =>
    page
      .waitForFunction((wanted) => {
        const caret = document.querySelector(".odoc-visitor");
        const line = caret?.closest(".odoc > *");
        if (!line) return false;
        const range = document.createRange();
        range.setStart(line, 0);
        range.setEndBefore(caret);
        return range.toString().endsWith(wanted);
      }, text, { timeout: 5000 })
      .then(() => true, () => false);
  check("and where, with a name", (await caretAfter(a, " over at")) && (await before(a)).name === "Bo", JSON.stringify(await before(a)));
  const lineBox = await a.evaluate(() => {
    const caret = document.querySelector(".odoc-visitor");
    const bar = caret.getBoundingClientRect();
    const line = caret.closest(".odoc > *").getBoundingClientRect();
    return { inside: bar.top >= line.top - 1 && bar.bottom <= line.bottom + 1, width: bar.width };
  });
  check("the caret stands in its line and takes no room", lineBox.inside && lineBox.width === 0, JSON.stringify(lineBox));
  await picture(a, "here-desktop");
  await b.keyboard.press("ArrowLeft");
  await b.keyboard.press("ArrowLeft");
  check("the caret follows when only moved", await caretAfter(a, " over "), JSON.stringify(await before(a)));
  // What B selects is tinted on A, that much and no more of the line.
  await b.keyboard.press("Shift+ArrowLeft");
  await b.keyboard.press("Shift+ArrowLeft");
  await b.keyboard.press("Shift+ArrowLeft");
  const tinted = () => a.evaluate(() => [...document.querySelectorAll(".odoc-visited")].map((part) => part.textContent).join(""));
  await a.waitForFunction(() => document.querySelector(".odoc-visited")).catch(() => {});
  check("what the other side selects is tinted, and only that", (await tinted()) === "er ", JSON.stringify(await tinted()));
  await picture(a, "here-selection");
  await b.keyboard.press("ArrowRight");
  await a.waitForFunction(() => !document.querySelector(".odoc-visited")).catch(() => {});
  check("and no longer when it is not selected", (await tinted()) === "");

  // A types in front of it; B is told to be a little further on at once.
  await a.locator(".odoc-h-text", { hasText: "First heading" }).click();
  await a.keyboard.press("Home");
  await a.keyboard.type("My ");
  await waitSource(b, "* My First");
  check("and stays between the same letters", await caretAfter(a, " over "), JSON.stringify(await before(a)));
  check("the caret is not in the text", !(await sourceOf(a)).includes("Bo"));
  check("B sees A, who gave no name", await marked(b, "1 other on this page: Someone is editing"), await marks(b));

  await a.click("#visitors-button");
  const list = await a.locator("#visitors-panel").innerText();
  check("the marks open a list", /On this page · 1\s+BE\s+Bo Example\s+Editing/.test(list), JSON.stringify(list));
  await picture(a, "here-list");
  await a.keyboard.press("Escape");
  check("Escape closes it and goes back", (await a.locator("#visitors-panel").isHidden()) && (await a.evaluate(() => document.activeElement.id)) === "visitors-button");
  check("the page list shows it too", (await a.locator(".page-row .visitor-dot").innerText()) === "B");

  // Looking at another page is leaving this one.
  await b.click("#new-page");
  check("leaving the page is seen", (await marked(a, "")) && (await a.locator(".odoc-visitor, .odoc-visited, .visitor-dot").count()) === 0);
  await b.click(".page-row:not([aria-current])");
  check("coming back only to read is seen as that", await marked(a, "1 other on this page: Bo is viewing"), await marks(a));
  check("and shows no caret", (await a.locator(".odoc-visitor").count()) === 0);

  // B's service restarts (the app is closed and opened again). The shared
  // page is still shared, and it catches up on what A typed meanwhile.
  await b.context().close();
  hubB.child.kill("SIGINT");
  await new Promise((resolve) => hubB.child.on("exit", resolve));
  check("closing the app is seen", await marked(a, ""), await marks(a));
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
