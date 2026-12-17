#!/usr/bin/env node
// Browser check for the continuous editor playground (`doc.html`).
//
// Serves the production `dist` bundle and drives Chromium with real key
// presses, so it covers what the Node test cannot: node views, the caret
// after a node is swapped, and the source panel.
//
// Usage:
//   npm run build
//   CHROMIUM=/path/to/chromium npm run test:doc-browser
//   (add SCREENSHOT=/path/to/file.png to keep a picture of the page)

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

const browser = await engine.launch({
  executablePath: (engine === chromium && process.env.CHROMIUM) || undefined,
});
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors = [];
page.on("pageerror", (error) => errors.push(String(error)));
page.on("console", (message) => {
  if (message.type() === "error") errors.push(message.text());
});

const source = () => page.locator("#source").inputValue();
const text = () => page.evaluate(() => window.__doc.getText());
/** Puts the caret at the end of the first block matching `selector`. */
async function endOf(selector) {
  await page.locator(selector).first().click();
  // ProseMirror reads the caret a moment after a click.
  await page.waitForTimeout(80);
  await page.keyboard.press("End");
  await page.waitForTimeout(80);
}

const fixture = (name) =>
  readFile(new URL(`../../core/tests/fixtures/${name}`, import.meta.url), "utf8");
/** Opens a file with the page's own file button. */
async function openFile(name, content) {
  await page.setInputFiles("#file", { name, mimeType: "text/plain", buffer: Buffer.from(content) });
  await page.waitForFunction((wanted) => document.querySelector("#stats").textContent.startsWith(wanted), name);
}

try {
  await page.goto(`${base}/doc.html`);
  await page.waitForSelector(".odoc");
  check("the page opens with its starter text", (await source()).startsWith("#+TITLE: Try"));
  check("the title line shows as a title", (await page.locator('.odoc-meta-line[data-key="TITLE"] .odoc-meta-text').innerText()) === "Try the continuous editor");

  // A real file, untouched.
  const literate = await fixture("literate.org");
  await openFile("literate.org", literate);
  check("opening a file keeps every byte", (await text()) === literate);
  check("headings render", (await page.locator(".odoc-h").count()) === 7, String(await page.locator(".odoc-h").count()));
  check("source blocks render", (await page.locator(".odoc-src").count()) === 5, String(await page.locator(".odoc-src").count()));
  check("a heading shows its status", (await page.locator(".odoc-h").nth(1).innerText()).replace(/\s+/g, " ").trim() === "NEXT #A Shell", JSON.stringify(await page.locator(".odoc-h").nth(1).innerText()));
  check(
    "and its tags on the line of its dates",
    (await page.locator(".odoc-planning").first().evaluate((node) => getComputedStyle(node, "::after").content)) === '":shell: :zsh:"',
  );

  const left = (selector) => page.locator(selector).first().evaluate((node) => node.getBoundingClientRect().left);
  check(
    "body text lines up with its heading",
    (await left(".odoc-h:has-text('Environment')")) === (await left(".odoc-p:has-text('The path comes first')")) &&
      (await left(".odoc-h:has-text('Environment')")) === (await left(".odoc-src")) &&
      (await left(".odoc-h:has-text('Environment')")) > (await left(".odoc-h:has-text('Introduction')")) &&
      (await left(".odoc-h:has-text('Introduction')")) === (await left(".odoc-p:has-text('This file is')")),
  );

  // Folding.
  const shown = () => page.locator(".odoc > :not(.odoc-hidden)").count();
  const all = await shown();
  await endOf(".odoc-h:has-text('Shell') .odoc-h-text");
  await page.keyboard.press("Tab");
  check("Tab folds a heading", (await shown()) < all && (await page.locator(".odoc-h.is-folded").count()) === 1);
  check("a folded heading hides its sub-headings", !(await page.locator(".odoc-h:has-text('Environment')").isVisible()));
  check("folding does not change the file", (await text()) === literate);
  await page.locator(".odoc-h.is-folded .odoc-ellipsis").click();
  check("clicking the ellipsis unfolds", (await shown()) === all);
  await page.keyboard.press("Shift+Tab");
  check("Shift+Tab folds everything", (await page.locator(".odoc-h:visible").count()) === 4, String(await page.locator(".odoc-h:visible").count()));
  if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT.replace(/\.png$/, "-folded.png") });
  await page.keyboard.press("Shift+Tab");
  check("Shift+Tab again unfolds everything", (await shown()) === all && (await text()) === literate);

  // Typing changes only what was typed.
  await endOf(".odoc-h:has-text('Environment') .odoc-h-text");
  await page.keyboard.type(" vars");
  check("typing in a title changes only that line", (await text()) === literate.replace("** Environment\n", "** Environment vars\n"));
  check("the source panel follows", (await source()) === (await text()));

  // Typing inside a source block.
  await page.evaluate(() => {
    const { editor } = window.__doc;
    let position = 0;
    let end = 0;
    editor.state.doc.forEach((node, offset) => {
      if (!end && node.type.name === "region") end = offset + node.nodeSize - 1;
      position = offset;
    });
    editor.chain().focus().setTextSelection(end).run();
  });
  await page.keyboard.type("\necho done");
  check("typing in a source block keeps its markers", (await text()).includes("  <<aliases>>\necho done\n#+end_src"));

  // Org syntax typed as text is adopted.
  await openFile("sample.org", await fixture("sample.org"));
  const before = await text();
  await page.evaluate(() => window.__doc.editor.commands.focus("end"));
  await page.waitForFunction(() => document.activeElement?.classList.contains("odoc"));
  await page.waitForTimeout(80);
  await page.keyboard.press("Enter");
  await page.keyboard.type("* Typed heading");
  const typedHeading = page.locator(".odoc-h").last();
  check("typing stars makes a heading", (await typedHeading.locator(".odoc-h-text").innerText()) === "Typed heading");
  await page.keyboard.type(" :new:");
  check("typing a tag makes a tag chip", (await typedHeading.locator(".odoc-tag").innerText()) === "new");
  await page.keyboard.press("Control+Enter");
  check("Ctrl+Enter sets a status", (await typedHeading.locator(".odoc-kw").innerText()) === "TODO");

  await page.keyboard.press("Enter");
  await page.keyboard.type("- [ ] first task");
  await page.keyboard.press("Enter");
  await page.keyboard.type("second with *bold* and /italic/ text");
  check("Enter continues the list", (await page.locator(".odoc-li").count()) >= 2);
  check("typed markers become bold", (await page.locator(".odoc-li").last().locator("strong").innerText()) === "bold");
  check("typed markers become italic", (await page.locator(".odoc-li").last().locator("em").innerText()) === "italic");
  check(
    "the text is plain org",
    (await text()).endsWith("* TODO Typed heading :new:\n- [ ] first task\n- [ ] second with *bold* and /italic/ text\n"),
    JSON.stringify((await text()).slice(before.length - 1)),
  );
  check("everything above is untouched", (await text()).startsWith(before.replace(/\n$/, "")));

  await page.locator(".odoc-li .odoc-box").last().click();
  check("clicking a checkbox ticks it", (await text()).endsWith("- [X] second with *bold* and /italic/ text\n"));
  await typedHeading.locator(".odoc-kw").click();
  check("clicking a status cycles it", (await typedHeading.locator(".odoc-kw").innerText()) === "NEXT");

  // Undo walks back to the opened file.
  for (let step = 0; step < 80; step += 1) await page.keyboard.press("Control+z");
  check("undo returns to the opened file", (await text()) === before, JSON.stringify((await text()).slice(before.length - 20)));

  // The source panel edits the document.
  await page.locator("#source").fill("* From source\n- [X] done item\n");
  check("editing the source rebuilds the page", (await page.locator(".odoc-h-text").innerText()) === "From source" && (await page.locator(".odoc-box[data-state=on]").count()) === 1);

  // Pasting org text.
  await page.locator("#source").fill("\n");
  await page.locator(".odoc").click();
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.setData("text/plain", "* Pasted\n\n#+begin_src sh\nls\n#+end_src\n- item");
    document.querySelector(".odoc").dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  check("pasted org text is read as org", (await page.locator(".odoc-h").count()) === 1 && (await page.locator(".odoc-src").count()) === 1 && (await page.locator(".odoc-li").count()) === 1, await text());

  await openFile("literate.org", literate);
  if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT });
  check("no page errors", errors.length === 0, errors.join(" | "));
} catch (error) {
  failed += 1;
  console.log(`FAIL crashed: ${error}`);
  console.log(errors.join("\n"));
} finally {
  await browser.close();
  server.close();
}
process.exit(failed === 0 ? 0 : 1);
