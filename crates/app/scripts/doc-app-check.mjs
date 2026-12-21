#!/usr/bin/env node
// Browser check for the editor inside the app shell: typing, autosave,
// scheduling, status, the file map and the source panel.
//
// Usage:
//   npm run build
//   CHROMIUM=/path/to/chromium npm run test:doc-app

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { chromium, webkit } from "playwright";

// ENGINE=webkit runs the same checks in WebKit, which is what Tauri renders
// in on macOS and iOS.
const engine = process.env.ENGINE === "webkit" ? webkit : chromium;

const DIST = fileURLToPath(new URL("../dist/", import.meta.url));
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".org": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
};

// The app is served under the CSP the Tauri shell applies, so a violation
// shows up as a console error and fails the run.
const CSP = JSON.parse(
  await readFile(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"),
).app?.security?.csp;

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
    const headers = { "content-type": MIME[extname(file)] ?? "application/octet-stream" };
    if (extname(file) === ".html" && typeof CSP === "string") {
      headers["content-security-policy"] = CSP;
    }
    response.writeHead(200, headers);
    response.end(data);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await engine.launch({
  executablePath: (engine === chromium && process.env.CHROMIUM) || undefined,
});
const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(String(error)));
page.on("console", (message) => {
  if (message.type() === "error") errors.push(message.text());
});

const saved = () => page.waitForFunction(() => document.querySelector("#status").dataset.state === "saved", null, { timeout: 5000 });
const sourceText = () => page.locator("#canonical").inputValue();
async function focusEnd() {
  await page.locator(".odoc").click();
  await page.waitForTimeout(80);
  await page.keyboard.press("Control+End");
  await page.waitForTimeout(80);
}

try {
  await page.goto(`${base}/index.html`);
  await page.waitForSelector("#editor .odoc");
  check("the app mounts the editor", (await page.locator("#editor .odoc").count()) === 1);

  await page.click("#toggle-source");
  await page.waitForTimeout(300);
  const template = await sourceText();

  // Typing reaches the source panel, the autosave and the sidebar.
  await focusEnd();
  await page.keyboard.press("Enter");
  await page.keyboard.type("* TODO Buy milk");
  await page.waitForFunction(() => document.querySelector("#canonical").value.includes("* TODO Buy milk"));
  check("typing reaches the source panel", (await sourceText()).startsWith(template.replace(/\n$/, "")));
  await saved();
  check("the note autosaves", true);

  // Schedule from the heading's calendar button.
  const heading = page.locator(".odoc-h", { hasText: "Buy milk" });
  await heading.hover();
  await heading.locator(".odoc-sched").click();
  await page.waitForSelector(".schedule-popover");
  await page.locator(".schedule-quick-button", { hasText: "Today" }).click();
  if (await page.locator(".schedule-popover").count()) {
    await page.locator(".schedule-popover .schedule-primary").first().click();
  }
  await page.waitForSelector(".odoc-chip-scheduled");
  await page.waitForFunction(() => /SCHEDULED/.test(document.querySelector("#canonical").value));
  check("scheduling writes a planning line", /\* TODO Buy milk\nSCHEDULED: <\d{4}-\d\d-\d\d \w{3}>/.test(await sourceText()), await sourceText());
  await saved();
  await page.waitForFunction(() => [...document.querySelectorAll("#agenda .agenda-title")].some((node) => node.textContent.includes("Buy milk")), null, { timeout: 5000 });
  check("the agenda sidebar lists the task", true);

  // Done stamps CLOSED.
  await heading.locator(".odoc-h-text").click();
  await page.waitForTimeout(80);
  await page.keyboard.press("Control+Enter");
  await page.keyboard.press("Control+Enter");
  await page.waitForFunction(() => /\* DONE Buy milk\nSCHEDULED: <[^>]+> CLOSED: /.test(document.querySelector("#canonical").value), null, { timeout: 5000 });
  check("marking done stamps CLOSED", (await heading.locator(".odoc-kw").innerText()) === "DONE");

  // The file map jumps to a heading.
  await page.keyboard.press("Enter");
  await page.keyboard.type("notes under the task");
  await page.keyboard.press("Enter");
  await page.keyboard.type("* Second heading");
  await page.waitForFunction(() => document.querySelector("#canonical").value.includes("* Second heading"));
  check(
    "Enter on a scheduled heading keeps its dates with it",
    /\* DONE Buy milk\nSCHEDULED: <[^>]+> CLOSED: <[^>]+>\nnotes under the task\n\* Second heading\n$/.test(await sourceText()),
    JSON.stringify(await sourceText()),
  );
  await page.click("#toggle-map");
  await page.waitForFunction(() => [...document.querySelectorAll(".map-outline-row")].some((row) => row.textContent.includes("Second heading")));
  await page.locator(".map-outline-row", { hasText: "Buy milk" }).click();
  await page.waitForTimeout(200);
  const caretLine = await page.evaluate(() => window.getSelection().anchorNode?.parentElement?.closest(".odoc-h")?.textContent ?? "");
  check("the file map moves the caret to the heading", caretLine.includes("Buy milk"), caretLine);

  // The source panel edits the page without rebuilding the editor.
  await page.click("#toggle-source");
  await page.waitForTimeout(250);
  const before = await sourceText();
  await page.evaluate(() => { window.__editorElement = document.querySelector("#editor .odoc"); });
  await page.locator("#canonical").fill(`${before}- [ ] from the source panel\n`);
  await page.waitForSelector(".odoc-li");
  check("source edits appear in the page", (await page.locator(".odoc-li").innerText()).includes("from the source panel"));
  check("the editor was kept, not rebuilt", await page.evaluate(() => window.__editorElement === document.querySelector("#editor .odoc")));
  await saved();

  if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT });

  // On an iPad the system is let to break lines. A heading it broke had two
  // texts side by side, and the caret went to the right one. Only WebKit is
  // taken for an iPad; elsewhere this checks Enter alone.
  const ipad = await browser.newContext({
    viewport: { width: 1100, height: 800 },
    userAgent:
      "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  });
  const tablet = await ipad.newPage();
  tablet.on("pageerror", (error) => errors.push(`iPad: ${error}`));
  await tablet.goto(`${base}/index.html`);
  await tablet.waitForSelector("#editor .odoc");
  await tablet.click("#new-page");
  await tablet.waitForFunction(() => document.querySelector(".odoc").innerText.includes("Untitled"));
  await tablet.click("#below-page");
  const lines = () => tablet.evaluate(() => ({
    texts: [...document.querySelectorAll(".odoc-h, .odoc-li")].map((line) => line.querySelectorAll(".odoc-h-text, .odoc-li-text").length),
    caret: [...document.querySelectorAll(".odoc > *")].indexOf(getSelection().anchorNode?.parentElement?.closest(".odoc > *") ?? getSelection().anchorNode),
    count: document.querySelectorAll(".odoc > *").length,
  }));
  const enters = [];
  for (const text of ["* Heading", "- [ ] one"]) {
    await tablet.keyboard.type(text);
    await tablet.keyboard.press("Enter");
    const now = await lines();
    await tablet.waitForTimeout(300);
    const later = await lines();
    enters.push(now, later);
  }
  check(
    "Enter on an iPad makes one line, at once",
    enters.every(({ texts, caret, count }) => texts.every((parts) => parts === 1) && caret === count - 1) &&
      enters[0].count === enters[1].count && enters[2].count === enters[3].count,
    JSON.stringify(enters),
  );

  // A mouse on an iPad: the wheel is told to the page but may move nothing.
  await tablet.keyboard.press("Enter");
  for (let line = 0; line < 60; line += 1) await tablet.keyboard.press("Enter");
  const at = () => tablet.evaluate(() => document.querySelector("#editor-region").scrollTop);
  // What follows a tap into the text has passed.
  await tablet.waitForTimeout(900);
  const turn = (by) => tablet.evaluate((deltaY) => {
    document.querySelector(".odoc").dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true }));
  }, by);
  await tablet.evaluate(() => { document.querySelector("#editor-region").scrollTop = 200; });
  await tablet.waitForTimeout(400);
  for (const by of [50, 50, 50]) await turn(by);
  await tablet.waitForTimeout(150);
  await turn(50);
  await tablet.waitForTimeout(350);
  const turned = await at();
  check("a wheel that moves nothing scrolls the page on an iPad", turned === 400, String(turned));
  await tablet.mouse.move(700, 500);
  await tablet.mouse.wheel(0, -100);
  await tablet.waitForTimeout(500);
  const wheeled = await at();
  check("and one that does is not doubled", wheeled === 300, String(wheeled));
  // With a keyboard attached the whole page may move a little instead; that
  // is no scrolling of the note.
  await tablet.waitForTimeout(300);
  await turn(50);
  await tablet.evaluate(() => document.dispatchEvent(new Event("scroll")));
  await tablet.waitForTimeout(200);
  check("nor is the page moving taken for the note scrolling", (await at()) === 350, String(await at()));
  // Held sideways, an iPad tells of the wheel as the device lies: down is to
  // the right. Upright, a turn to the side stays one.
  await tablet.waitForTimeout(300);
  const aside = (deltaX) => tablet.evaluate((by) => {
    document.querySelector(".odoc").dispatchEvent(new WheelEvent("wheel", { deltaX: by, bubbles: true, cancelable: true }));
  }, deltaX);
  // The shape of the window says how it lies as well. A window that changes
  // its size brings the caret into view for a while; that is let pass.
  const size = tablet.viewportSize();
  await tablet.setViewportSize({ width: size.height, height: size.width });
  await tablet.waitForTimeout(1800);
  const upright = await at();
  await aside(-40);
  await tablet.waitForTimeout(300);
  check("upright, a turn to the side moves nothing", (await at()) === upright, `${upright} ${await at()}`);
  await tablet.setViewportSize(size);
  await tablet.waitForTimeout(1800);
  const movedBy = async (by) => {
    const from = await at();
    await aside(by);
    await tablet.waitForTimeout(300);
    return (await at()) - from;
  };
  for (const [angle, wanted] of [[90, 40], [270, -40]]) {
    await tablet.evaluate((value) => Object.defineProperty(screen, "orientation", { value: { angle: value }, configurable: true }), angle);
    const went = await movedBy(40);
    check(`turned by ${angle}, it scrolls the note`, went === wanted, String(went));
  }
  // What the window says counts for more: in the app the screen was seen to
  // say 90 whichever way the iPad lay, and 0 once it was turned over.
  for (const [angle, said, wanted] of [[-90, 90, -40], [90, 90, 40], [90, 0, 40]]) {
    await tablet.evaluate(([value, screens]) => {
      Object.defineProperty(window, "orientation", { value, configurable: true });
      Object.defineProperty(screen, "orientation", { value: { angle: screens }, configurable: true });
    }, [angle, said]);
    const went = await movedBy(40);
    check(`with the window turned by ${angle} and the screen saying ${said}, it goes by the window`, went === wanted, String(went));
  }
  await ipad.close();

  check("no page errors", errors.length === 0, errors.join(" | "));
} catch (error) {
  failed += 1;
  console.log(`FAIL crashed: ${error}`);
  console.log(errors.join("\n"));
  if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT }).catch(() => {});
} finally {
  await browser.close();
  server.close();
}
process.exit(failed === 0 ? 0 : 1);
