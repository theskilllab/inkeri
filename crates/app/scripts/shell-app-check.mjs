// The shell around the editor in the built app: the folder tree, page menu,
// search, formatting toolbar, "/" menu, links and the Network panel.
//   npm run build && npm run test:shell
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

/** Folders made, renamed and deleted in the page list itself. */
async function folders() {
  const own = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await own.newPage();
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.goto(`${base}/index.html`);
  await page.waitForSelector("#editor .odoc");
  await page.setInputFiles("#page-import-file", { name: "t.org", mimeType: "text/plain", buffer: Buffer.from("#+TITLE: Tools\n#+FOLDER: Garden\n\nRake.\n") });
  await page.waitForFunction(() => document.querySelector("#breadcrumb").innerText === "Garden / Tools");
  await page.waitForFunction(() => document.querySelector("#status").dataset.state === "saved");
  const folder = (name) => page.locator("#pages-list .folder-row", { hasText: name });
  const folderMenu = async (name, action) => {
    const row = page.locator("#pages-list .folder-row-wrap", { hasText: name });
    await row.hover();
    await row.locator(".page-menu").click();
    await page.locator(".menu-item", { hasText: action }).click();
  };
  const field = page.locator("#pages-list .folder-input");
  await folderMenu("Garden", "New folder here");
  await page.keyboard.type("Spring");
  await page.keyboard.press("Enter");
  await folder("Spring").waitFor();
  await folderMenu("Garden", "New folder here");
  await page.keyboard.type("spring");
  await page.keyboard.press("Enter");
  check("a name that is taken is refused", (await page.locator(".folder-error").innerText()).includes("already exists") && (await field.evaluate((node) => node === document.activeElement)));
  await field.fill("Autumn");
  await page.keyboard.press("Enter");
  await folder("Autumn").waitFor();
  check("a folder can be made in a folder", (await page.locator(".folder-empty").first().innerText()) === "Empty folder" && (await folder("Autumn").getAttribute("data-folder")) === "Garden/Autumn");
  check("and has the focus", await folder("Autumn").evaluate((node) => node === document.activeElement));
  await page.click("#new-folder");
  await page.keyboard.press("Escape");
  check("Escape makes none", (await field.count()) === 0 && (await page.locator("#pages-list .folder-row").count()) === 3);
  await folderMenu("Garden", "Rename");
  await field.fill("Yard");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector("#breadcrumb").innerText === "Yard / Tools");
  check("renaming takes pages and folders along", (await folder("Autumn").getAttribute("data-folder")) === "Yard/Autumn" && (await folder("Garden").count()) === 0);
  await folderMenu("Yard", "Delete folder");
  check("deleting one says what becomes of its pages", (await page.locator(".dialog-body").innerText()).startsWith("1 page inside will move to the top level. No pages are deleted."), await page.locator(".dialog-body").innerText());
  await page.locator(".dialog button", { hasText: "Delete folder" }).click();
  await page.waitForFunction(() => document.querySelector("#breadcrumb").innerText === "Tools");
  check("they move up", (await folder("Autumn").getAttribute("data-folder")) === "Autumn" && (await folder("Yard").count()) === 0);
  for (const name of ["Autumn", "Spring"]) {
    await folderMenu(name, "Delete folder");
    await page.locator(".dialog button", { hasText: "Delete folder" }).click();
    await folder(name).waitFor({ state: "detached" });
  }
  check("an empty folder goes too", (await page.locator("#pages-list .page-title").allInnerTexts()).join() === "Tools");
  await page.click("#new-folder");
  await page.keyboard.type("Later");
  await page.locator("#breadcrumb").click();
  await folder("Later").waitFor();
  check("leaving the field makes the folder", true);
  await page.reload();
  await page.waitForSelector("#editor .odoc");
  await folder("Later").waitFor();
  check("an empty folder stays after a restart", true);
  await own.close();
}

/** A finger on the screen, as the page is told of it. */
function touched(page, type, x, y = 400) {
  return page.evaluate(([name, clientX, clientY]) => {
    const target = document.elementFromPoint(Math.max(clientX, 1), clientY) ?? document.body;
    // Not a TouchEvent: a browser on a desktop may not have them to make.
    const touch = { identifier: 1, target, clientX, clientY };
    const event = new Event(name, { bubbles: true });
    Object.defineProperty(event, "touches", { value: name === "touchend" ? [] : [touch] });
    Object.defineProperty(event, "changedTouches", { value: [touch] });
    target.dispatchEvent(event);
  }, [type, x, y]);
}

/** A finger put down at `from` and moved to `to`, still down. */
async function swiped(page, from, to, y = 400) {
  await touched(page, "touchstart", from, y);
  for (let step = 1; step <= 6; step += 1) {
    await touched(page, "touchmove", from + ((to - from) * step) / 6, y);
    await page.waitForTimeout(16);
  }
}

/** An iPad held upright: the sidebar comes over the note. */
async function tablet() {
  const upright = await browser.newContext({ viewport: { width: 820, height: 1100 }, hasTouch: true });
  const page = await upright.newPage();
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.goto(`${base}/index.html`);
  await page.waitForSelector("#editor .odoc");
  const shown = () => page.locator("#sidebar").isVisible();
  check("upright, the note has the width", !(await shown()) && (await page.locator(".centre").boundingBox()).width === 820);
  await page.click("#sidebar-toggle");
  check("the sidebar comes over it", (await shown()) && (await page.locator(".centre").boundingBox()).width === 820);
  check("the note waits behind it", await page.evaluate(() => document.querySelector(".centre").inert && document.querySelector("#sidebar").contains(document.activeElement)));
  await page.keyboard.press("Escape");
  check("Escape puts it away", !(await shown()) && (await page.evaluate(() => document.activeElement.id)) === "sidebar-toggle");
  await page.click("#sidebar-toggle");
  await page.mouse.click(700, 600);
  check("so does a touch beside it", !(await shown()));
  await swiped(page, 10, 120);
  await touched(page, "touchend", 120);
  check("a finger from the left edge brings it in", await shown());
  await swiped(page, 200, 80);
  await touched(page, "touchend", 80);
  check("and one to the left on it puts it away", !(await shown()));
  await swiped(page, 300, 500);
  await touched(page, "touchend", 500);
  check("one in the note does nothing", !(await shown()));
  await page.click("#sidebar-toggle");
  await page.click("#journal-today");
  await page.waitForFunction(() => document.querySelector("#sidebar").getClientRects().length === 0);
  check("and opening something", !(await page.evaluate(() => document.querySelector(".centre").inert)));
  await page.setViewportSize({ width: 1180, height: 820 });
  await page.waitForFunction(() => document.querySelector("#app").dataset.float === "false");
  check("on its side it is beside the note", (await shown()) && (await page.locator(".centre").boundingBox()).x > 250);
  await upright.close();
}

async function themes(page) {
  const look = () =>
    page.evaluate(() => [document.documentElement.dataset.theme, document.documentElement.dataset.palette ?? "", getComputedStyle(document.body).backgroundColor].join());
  await page.click("#settings-button");
  await page.click("[data-section=appearance]");
  await page.click(".theme[data-theme=catppuccin-mocha]");
  check("a theme can be chosen", (await look()) === "dark,catppuccin-mocha,rgb(30, 30, 46)", await look());
  await page.keyboard.press("ArrowUp");
  check("and with the arrow keys", (await look()) === "dark,catppuccin-macchiato,rgb(36, 39, 58)", await look());
  await page.reload();
  await page.waitForSelector("#editor .odoc");
  await page.waitForFunction(() => document.documentElement.dataset.palette);
  check("it stays after a restart", (await look()) === "dark,catppuccin-macchiato,rgb(36, 39, 58)", await look());
  await page.click("#settings-button");
  await page.click("[data-section=appearance]");
  await page.click(".theme[data-theme=light]");
  check("and goes again", (await look()) === "light,,rgb(251, 252, 253)", await look());
  await page.keyboard.press("Escape");
}

/**
 * A phone: one thing at a time has the screen, and a keyboard covers part of
 * it. No browser here has such a keyboard, so `visualViewport` is played:
 * as on iOS the page keeps its height, less of it is seen, and what is seen
 * may have been scrolled down.
 */
async function phone() {
  const small = await browser.newContext({ viewport: { width: 390, height: 780 }, hasTouch: true });
  const page = await small.newPage();
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.addInitScript(() => {
    const view = Object.assign(new EventTarget(), { scale: 1, offsetTop: 0, offsetLeft: 0, width: 390, height: 780 });
    Object.defineProperty(window, "visualViewport", { value: view });
    window.keyboard = (height, offsetTop) => {
      const resized = view.height !== height;
      Object.assign(view, { height, offsetTop });
      if (resized) view.dispatchEvent(new Event("resize"));
      view.dispatchEvent(new Event("scroll"));
    };
  });
  const text = `#+TITLE: Long\n\n* TODO First\nSCHEDULED: <2020-01-01 Wed>\n${"A line of text.\n\n".repeat(60)}`;
  await page.goto(`${base}/index.html`);
  await page.waitForSelector("#editor .odoc");
  await page.setInputFiles("#page-import-file", { name: "long.org", mimeType: "text/plain", buffer: Buffer.from(text) });
  await page.waitForFunction(() => document.querySelector("#breadcrumb b").textContent === "Long");

  // One thing at a time has the screen.
  const screen = () =>
    page.evaluate(() => {
      const seen = (selector) => document.querySelector(selector).getClientRects().length > 0;
      return [
        ["Pages", "#section-pages"],
        ["Journal", "#section-journal"],
        ["Agenda", "#agenda-view"],
        ["Settings", "#settings-view"],
        ["note", "#editor"],
        ["bar", "#phone-bar"],
        ["back", "#phone-back"],
      ]
        .filter(([, selector]) => seen(selector))
        .map(([name]) => name)
        .join();
    });
  const shows = async (name, wanted) => {
    const at = await screen();
    check(name, at === wanted, at);
  };
  const tab = (name) => page.click(`#phone-bar [data-tab=${name}]`);
  const back = () => page.click("#phone-back");
  const title = (wanted) =>
    page.waitForFunction((text) => document.querySelector("#breadcrumb b").textContent === text, wanted);
  await shows("a phone shows only the note", "note,back");
  await back();
  await shows("Back leads to the pages", "Pages,bar");
  check("with the list coming in from its side", (await page.getAttribute("#app", "data-move")) === "back");
  // The same with a finger from the left edge, the note under it.
  await page.locator("#pages-list .page-row").first().click();
  check("and a note from the other", (await page.getAttribute("#app", "data-move")) === "forward");
  const finger = (type, x, y) => touched(page, type, x, y);
  const swipe = (from, to, y) => swiped(page, from, to, y);
  await swipe(8, 150);
  const dragged = await page.evaluate(() => ({
    note: Math.round(document.querySelector(".centre").getBoundingClientRect().left),
    list: Boolean(document.querySelector("#pages-list")?.getClientRects().length),
  }));
  check("a finger from the left edge moves the note off the list", dragged.note === 142 && dragged.list, JSON.stringify(dragged));
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/phone-swipe.png` });
  await finger("touchmove", 100);
  await finger("touchend", 100);
  await page.waitForTimeout(400);
  await shows("let go early, the note stays", "note,back");
  await swipe(8, 260);
  await finger("touchend", 260);
  await page.waitForTimeout(400);
  await shows("and far enough, it goes back to the pages", "Pages,bar");
  check("with nothing left of the move", await page.evaluate(() => {
    const { style } = document.querySelector(".centre");
    const { under, sliding } = document.querySelector("#app").dataset;
    return style.transform === "" && under === undefined && sliding === undefined;
  }));
  await swipe(120, 300);
  await finger("touchend", 300);
  await shows("a swipe to the right on the list does nothing", "Pages,bar");
  await swipe(300, 150);
  await finger("touchend", 150);
  await shows("one to the left leads to the note again", "note,back");
  check("which comes in from its side", (await page.getAttribute("#app", "data-move")) === "forward");
  await page.waitForTimeout(300);
  await back();
  await page.locator("#pages-list .page-row").first().click();
  await swipe(120, 300);
  await finger("touchend", 300);
  await page.waitForTimeout(300);
  await shows("a swipe from the middle is not one", "note,back");
  await back();
  await page.locator("#pages-list .page-row").first().click();
  await title("Long");
  await page.waitForSelector("#editor .odoc", { state: "visible" });
  await shows("a page opens over them", "note,back");
  await back();
  await tab("journal");
  await shows("the journal has a screen", "Journal,bar");
  check("with all of it unfolded", await page.locator("#journal .week-strip").isVisible());
  await page.click("#journal-today");
  await page.waitForSelector("#editor .odoc", { state: "visible" });
  await back();
  await shows("Back from a day leads to the journal", "Journal,bar");
  await tab("agenda");
  await shows("the agenda has a screen", "Agenda,bar,back");
  check("its button is marked", (await page.locator("#phone-bar [aria-current=page]").innerText()) === "Agenda");
  await page.locator("#agenda-view .agenda-title").first().click();
  await title("Long");
  await page.waitForTimeout(300);
  await shows("an entry opens its page", "note,back");
  await back();
  await shows("and Back leads to the agenda", "Agenda,bar,back");
  await back();
  await shows("and then to the pages", "Pages,bar");
  await tab("search");
  await page.keyboard.type("Long");
  await page.keyboard.press("Enter");
  await page.waitForSelector("#editor .odoc", { state: "visible" });
  await shows("a search result opens", "note,back");
  await back();
  await page.click("#settings-button");
  await shows("the settings have the screen", "Settings,back");
  check("first the list of sections", !(await page.locator(".settings-content").isVisible()));
  await page.click(".settings-nav-item[data-section=backup]");
  check("then one section", (await page.locator(".settings-content").isVisible()) && !(await page.locator(".settings-nav").isVisible()));
  await back();
  check("Back leads to the list", await page.locator(".settings-nav").isVisible());
  await back();
  await shows("and out of the settings", "Pages,bar");
  await page.click("#new-page");
  await title("Untitled");
  await shows("a new page opens", "note,back");
  await back();
  await page.locator("#pages-list .page-row-wrap", { hasText: "Untitled" }).locator(".page-menu").click();
  await page.locator(".menu-item", { hasText: "Delete" }).click();
  await page.locator(".dialog-actions button", { hasText: "Delete" }).click();
  await page.waitForFunction(() => document.querySelectorAll("#pages-list .page-row").length === 1);
  await page.waitForTimeout(300);
  await shows("deleting a page stays in the list", "Pages,bar");
  await page.locator("#pages-list .page-row").first().click();
  await title("Long");
  await page.waitForSelector("#editor .odoc", { state: "visible" });
  const edge = () =>
    page.evaluate(() => Math.round(window.innerHeight - document.querySelector("#format-bar").getBoundingClientRect().bottom));
  // Once it has come in from the side.
  await page.waitForTimeout(300);
  const inside = await page.evaluate(() =>
    [...document.querySelectorAll(".odoc-planning, .odoc-chip, .odoc-h")].every((node) => node.getBoundingClientRect().right <= innerWidth),
  );
  check("headings and their dates fit the screen", inside);
  check("the formatting bar is at the bottom", (await edge()) === 0, String(await edge()));

  // What is seen, and where things are in it.
  const seen = () =>
    page.evaluate(() => {
      const { offsetTop: top, height } = window.visualViewport;
      const box = (selector) => document.querySelector(selector).getBoundingClientRect();
      const { anchorNode } = window.getSelection();
      const line = anchorNode instanceof Element ? anchorNode : anchorNode.parentElement;
      const caret = line.closest(".odoc-p").getBoundingClientRect();
      const bar = document.querySelector(".selection-bar");
      return {
        header: box(".centre-bar").top - top,
        below: top + height - box(".format-bar").bottom,
        caretTop: caret.top - box(".editor-region").top,
        caretBottom: box(".editor-region").bottom - caret.bottom,
        bar: bar.hidden ? null : [bar.getBoundingClientRect().top - top, top + height - bar.getBoundingClientRect().bottom],
        scrolled: window.scrollY,
      };
    });
  const fits = (at) => at.header === 0 && at.below === 0 && at.caretTop >= 0 && at.caretBottom >= 0;
  const lines = page.locator(".odoc-p", { hasText: "A line" });
  await page.waitForTimeout(600);
  // The last line that shows now is under the keyboard once it is out.
  const last = await page.evaluate(() => {
    const all = [...document.querySelectorAll(".odoc-p")];
    return all.findLastIndex((line) => line.textContent.startsWith("A line") && line.getBoundingClientRect().bottom < 700);
  });
  await page.locator(".odoc-p").nth(last).click();
  await page.keyboard.press("End");
  check("the caret is where a keyboard will be", (await seen()).caretBottom < 350, JSON.stringify(await seen()));
  await page.evaluate(() => window.keyboard(430, 0));
  let at = await seen();
  check("a keyboard leaves the top bar and the caret in view", fits(at), JSON.stringify(at));
  await page.evaluate(() => window.keyboard(430, 350));
  at = await seen();
  check("also when the system scrolls the page", fits(at), JSON.stringify(at));
  await page.keyboard.type(" more");
  for (let count = 0; count < 12; count += 1) await page.keyboard.press("Enter");
  await page.keyboard.type("typed");
  at = await seen();
  check("and while typing on", fits(at) && at.scrolled === 0, JSON.stringify(at));
  await page.keyboard.press("Shift+Home");
  await page.waitForTimeout(150);
  at = await seen();
  // The system's own menu and handles are there, and the bar at the bottom.
  check("a touch screen has no toolbar beside what is selected", at.bar === null && (await page.evaluate(() => matchMedia("(pointer: coarse)").matches)), JSON.stringify(at));
  if (process.env.SCREENSHOT_PHONE) await page.locator(".toast").waitFor({ state: "detached" });
  if (process.env.SCREENSHOT_PHONE) await page.screenshot({ path: process.env.SCREENSHOT_PHONE });
  // Where the window itself is made smaller for the keyboard, nothing tells
  // of one: the line that was tapped is looked for all the same.
  await page.evaluate(() => window.keyboard(780, 0));
  await page.setViewportSize({ width: 390, height: 780 });
  await page.evaluate(() => { document.querySelector("#editor-region").scrollTop = 0; });
  await page.waitForTimeout(200);
  const low = await page.evaluate(() => {
    const all = [...document.querySelectorAll(".odoc-p")];
    return all.findLastIndex((line) => line.getBoundingClientRect().bottom < 700);
  });
  await page.locator(".odoc-p").nth(low).tap();
  await page.setViewportSize({ width: 390, height: 430 });
  await page.waitForTimeout(500);
  at = await seen();
  // WebKit on a desktop says it has no touch screen, and so does not look.
  if (process.env.ENGINE !== "webkit") {
    check("a tap is kept in view when the window shrinks instead", at.caretTop >= 0 && at.caretBottom >= 0, JSON.stringify(at));
  }
  check("with a button to put the keyboard away", await page.locator(".format-keyboard").isVisible());
  // A finger cannot hover: the grip is by the line with the caret, left of it.
  const handle = await page.locator(".odoc-grip").boundingBox();
  const tapped = await page.evaluate(() => {
    const { anchorNode } = getSelection();
    const line = (anchorNode instanceof Element ? anchorNode : anchorNode.parentElement).closest(".odoc > *").getBoundingClientRect();
    return { top: line.top, bottom: line.bottom, left: line.left };
  });
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/grip-phone.png` });
  // WebKit on a desktop takes itself for one with a mouse, whatever it is told.
  if (process.env.ENGINE !== "webkit") {
    check("on a phone the grip is by the caret's line, to the left of the text", handle !== null && handle.x >= 0 && handle.x + handle.width <= tapped.left &&
      handle.y + handle.height / 2 > tapped.top && handle.y + handle.height / 2 < tapped.bottom, JSON.stringify([handle, tapped]));
  }
  await page.locator(".format-keyboard").tap();
  check("which takes the caret out of the text", await page.evaluate(() => !document.querySelector(".ProseMirror").contains(document.activeElement) && document.activeElement === document.body));
  await page.setViewportSize({ width: 390, height: 780 });
  at = await seen();
  check("the app has the whole screen when it goes", at.header === 0 && at.below === 0, JSON.stringify(at));
  check("the page itself never scrolls", at.scrolled === 0, JSON.stringify([await lines.count(), at]));
  await small.close();
}

try {
  await page.goto(`${base}/index.html`);
  await page.waitForSelector("#editor .odoc");
  check("the app mounts the editor", (await page.locator("#editor .odoc").count()) === 1);

  const importPage = async (name, text) => {
    await page.setInputFiles("#page-import-file", { name, mimeType: "text/plain", buffer: Buffer.from(text) });
    await page.waitForFunction((title) => document.querySelector("#breadcrumb b").textContent === title, /TITLE: (.*)/.exec(text)[1]);
  };
  const crumb = () => page.locator("#breadcrumb").innerText();
  const opened = (title) => page.waitForFunction((wanted) => document.querySelector("#breadcrumb b").textContent === wanted, title, { timeout: 5000 });
  const menu = async (title, action) => {
    const row = page.locator("#pages-list .page-row-wrap", { hasText: title });
    await row.hover();
    await row.locator(".page-menu").click();
    await page.locator(".menu-item", { hasText: action }).click();
  };

  await importPage("a.org", "#+TITLE: Seeds\n#+FOLDER: Garden/Spring\n\n* Beans\n:PROPERTIES:\n:COLOR: green\n:END:\nSow in April.\n* Peas\nSow in March.\n");
  await importPage("b.org", "#+FOLDER: Garden\n#+TITLE: Beds\n\nSee [[Seeds]] and [[Tools]].\n\n* TODO Dig over\n");

  // Folders
  check("folders nest in the sidebar", (await page.locator("#pages-list .folder-name").allInnerTexts()).join() === "Garden,Spring");
  check("a folder counts the pages below it", (await page.locator("#pages-list .folder-count").first().innerText()) === "2");
  check("the header shows the folder", (await crumb()) === "Garden / Beds", await crumb());
  await page.locator(".folder-row", { hasText: "Spring" }).click();
  check("a click folds a folder", (await page.locator("#pages-list .page-title", { hasText: "Seeds" }).count()) === 0);
  await page.locator(".folder-row", { hasText: "Spring" }).click();
  await page.click("#new-page");
  await opened("Untitled");
  await page.click("#toggle-source");
  check("a new page goes into the selected folder", (await sourceText()).startsWith("#+TITLE: Untitled\n#+FOLDER: Garden/Spring\n"), await sourceText());
  await page.click("#toggle-source");

  // Page menu
  await menu("Untitled", "Rename");
  await page.keyboard.type("Tools");
  await page.keyboard.press("Enter");
  await opened("Tools");
  check("a page can be renamed", true);
  await menu("Tools", "Move to folder");
  await page.keyboard.type("Shed");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector("#breadcrumb").innerText === "Shed / Tools");
  check("a page can be moved to a new folder", true);
  await menu("Tools", "Move to folder");
  await page.locator(".prompt-choice", { hasText: /^Garden$/ }).click();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector("#breadcrumb").innerText === "Garden / Tools");
  check("a page can be moved to a suggested folder", true);
  await menu("Tools", "Move to folder");
  await page.keyboard.type("Shed");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector("#breadcrumb").innerText === "Shed / Tools");

  // Settings lines stay out of sight until asked for
  await page.locator("#pages-list .page-row", { hasText: "Seeds" }).click();
  await opened("Seeds");
  const visible = (selector) => page.locator(selector).first().isVisible();
  check("settings lines and drawers are hidden", !(await visible('.odoc-meta-line[data-key="FOLDER"]')) && !(await visible('.odoc-raw[data-role="drawer"]')));
  await page.click('[data-format="properties"]');
  check("and shown on request", (await visible('.odoc-meta-line[data-key="FOLDER"]')) && (await visible('.odoc-raw[data-role="drawer"]')));
  await page.click('[data-format="properties"]');

  // Below the text: a click goes to its end, and Enter starts a line.
  const newLine = async () => {
    await page.click("#below-page");
    if (await page.evaluate(() => getSelection().anchorNode?.parentElement?.closest(".odoc > *")?.textContent)) {
      await page.keyboard.press("Enter");
    }
  };
  // Toolbar
  await page.click('[data-format="collapse"]');
  check("collapse all folds every heading", (await page.locator(".odoc-h.is-folded").count()) === 2);
  await page.click('[data-format="expand"]');
  check("expand all unfolds them", (await page.locator(".odoc-h.is-folded").count()) === 0);
  await newLine();
  await page.click('[data-format="bold"]');
  check("the toolbar shows the style at the caret", (await page.getAttribute('[data-format="bold"]', "aria-pressed")) === "true");
  await page.keyboard.type("Water");
  await page.click('[data-format="bold"]');
  await page.keyboard.type(" daily. #+");
  await saved();

  // "/" menu
  await page.keyboard.press("Enter");
  await page.keyboard.type("/task");
  await page.waitForSelector(".slash-menu:not([hidden])");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Buy string");
  await newLine();
  await page.keyboard.type("/quote");
  await page.keyboard.press("Enter");
  await page.keyboard.type("As you sow");
  await newLine();
  await page.keyboard.type("/nothing like it");
  check("the menu leaves when nothing matches", !(await visible(".slash-menu")));
  await saved();
  await page.click("#toggle-source");
  await page.waitForTimeout(300);
  const text = await sourceText();
  check("bold is written as org", text.includes("*Water* daily. #+\n"), text);
  check("the menu writes a task", text.includes("\n* TODO Buy string\n"), text);
  check("the menu writes a quote", /#\+begin_quote\nAs you sow\n#\+end_quote/i.test(text), text);
  await page.click("#toggle-source");

  // Checkbox and code block from the toolbar, and inline code of two words
  const lit = (format) => page.getAttribute(`[data-format="${format}"]`, "aria-pressed");
  await newLine();
  await page.click('[data-format="checkbox"]');
  await page.keyboard.type("Rake ");
  await page.click('[data-format="code"]');
  await page.keyboard.type("two words");
  check("the checkbox and code buttons light up", (await lit("checkbox")) === "true" && (await lit("code")) === "true");
  await page.click('[data-format="code"]');
  await newLine();
  await page.keyboard.press("Enter");
  await page.click('[data-format="block"]');
  await page.keyboard.type("sow --all");
  check("the code block button lights up in one", (await lit("block")) === "true");
  await page.click('[data-format="block"]');
  await page.keyboard.type("Under the block");
  check("and leaves it", (await lit("block")) === "false");
  await saved();
  await page.click("#toggle-source");
  await page.waitForTimeout(300);
  const blocks = await sourceText();
  check(
    "they are written as org",
    /\n- \[ \] Rake ~two words~\n#\+begin_src\nsow --all\n#\+end_src\nUnder the block\n/i.test(blocks),
    blocks,
  );
  await page.click("#toggle-source");

  // New lines are as high as others, before and after something is typed
  const lastLine = () => page.evaluate(() => {
    const line = document.querySelector(".odoc").lastElementChild;
    return {
      text: line.textContent,
      height: line.getBoundingClientRect().height,
      hint: getComputedStyle(line, "::before").content,
      caret: line.contains(getSelection().anchorNode),
    };
  });
  await newLine();
  const added = await lastLine();
  await page.keyboard.type("typed");
  const typed = await lastLine();
  check("an empty line says what it is for", added.caret && added.text === "" && added.hint.includes("Write something"), JSON.stringify(added));
  check("a line typed in keeps its full height", typed.text === "typed" && typed.height > 20 && typed.height === added.height, JSON.stringify([added, typed]));
  check("the hint leaves with the first letter", typed.hint === "none", typed.hint);

  // "/" in lines that have text
  await page.keyboard.type(" and/or");
  check("a slash inside a word is just text", !(await visible(".slash-menu")));
  await page.keyboard.type(" /task");
  await page.waitForSelector(".slash-menu:not([hidden])");
  await page.keyboard.press("Enter");
  await page.keyboard.type("!");
  await page.keyboard.type(" /heading 2");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Milk /checkbox");
  await page.keyboard.press("Enter");
  await page.keyboard.type(", eggs /code");
  await page.keyboard.press("Enter");
  await page.keyboard.type("x = 1");
  await newLine();
  const chips = page.locator(".odoc-stamp");
  await page.keyboard.type("On /date");
  const scrolled = await page.evaluate(async () => {
    const frame = () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    const menu = document.querySelector(".slash-menu");
    const region = document.querySelector("#editor-region");
    // Room to scroll in, whatever the length of the note.
    document.querySelector("#editor").style.paddingBottom = "900px";
    await frame();
    const away = () => Math.round(menu.getBoundingClientRect().top - getSelection().getRangeAt(0).getBoundingClientRect().top);
    const before = [away(), region.scrollTop];
    region.scrollTop += 12;
    await frame();
    const after = [away(), region.scrollTop];
    document.querySelector("#editor").style.paddingBottom = "";
    await frame();
    return { open: !menu.hidden, moved: after[1] - before[1], before: before[0], after: after[0] };
  });
  check(
    "the menu stays at the caret when the note scrolls",
    scrolled.open && scrolled.moved === 12 && Math.abs(scrolled.before - scrolled.after) <= 1,
    JSON.stringify(scrolled),
  );
  await page.keyboard.press("Enter");
  await page.waitForSelector(".schedule-popover");
  check("the date field has the focus", await page.evaluate(() => document.activeElement?.id === "schedule-date"));
  const inADay = await page.evaluate(() => {
    const day = new Date(Date.now() + 86_400_000);
    return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
  });
  await page.locator(".schedule-quick-button", { hasText: "Tomorrow" }).click();
  await page.locator(".schedule-primary", { hasText: "Insert" }).click();
  await page.keyboard.type("we sow /");
  const list = await page.evaluate(async () => {
    const menu = document.querySelector(".slash-menu");
    menu.scrollTop = 30;
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    return { open: !menu.hidden, top: menu.scrollTop };
  });
  check("and its own list can be scrolled", list.open && list.top === 30, JSON.stringify(list));
  await page.keyboard.type("date");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".schedule-popover");
  await page.keyboard.press("Escape");
  await page.keyboard.type("peas");
  await saved();
  await page.click("#toggle-source");
  await page.waitForTimeout(300);
  const mixed = await sourceText();
  check(
    "the menu works after text and keeps it",
    /\n\*\* TODO typed and\/or!\n- \[ \] Milk, eggs\n#\+begin_src\nx = 1\n#\+end_src\nOn <\d{4}-\d\d-\d\d \w{3}> we sow peas\n/i.test(mixed) && mixed.includes(`<${inADay} `),
    mixed,
  );
  await page.click("#toggle-source");

  const event = page.locator("#agenda .agenda-row", { hasText: "typed and/or!" }).filter({ hasText: "Tomorrow" });
  await event.waitFor();
  check("a date in the text is in the agenda under its heading", (await event.count()) === 1);
  const label = await chips.innerText();
  check("and reads like a date", /^\w{3} \d+ \w{3}$/.test(label), label);
  await chips.click();
  await page.locator(".schedule-quick-button", { hasText: "Next week" }).click();
  await page.locator(".schedule-primary", { hasText: "Save" }).click();
  await page.waitForFunction((before) => document.querySelector(".odoc-stamp").innerText !== before, label);
  await saved();
  check("a click on it changes it", (await page.locator("#agenda .agenda-row", { hasText: "typed and/or!" }).filter({ hasText: "Tomorrow" }).count()) === 0);

  // A date above every heading
  await importPage("c.org", "#+TITLE: Loose\n\nJust text\n");
  await newLine();
  await page.keyboard.type("Dentist /date");
  await page.keyboard.press("Enter");
  await page.locator(".schedule-primary", { hasText: "Insert" }).click();
  await page.keyboard.type("bring papers");
  await page.locator(".toast-action", { hasText: "Make this line a heading" }).click();
  await page.locator("#agenda .agenda-row", { hasText: "Dentist bring papers" }).filter({ hasText: "Today" }).waitFor();
  check("its line can become a heading to be in the agenda", (await page.locator(".odoc-h .odoc-stamp").count()) === 1);
  await page.keyboard.press("Home");
  for (let count = 0; count < 9; count += 1) await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Backspace");
  check("Backspace deletes a date whole", (await chips.count()) === 0 && (await page.locator(".odoc-h-text").innerText()).startsWith("Dentist"), await page.locator(".odoc-h-text").innerText());
  await saved();
  await page.locator("#pages-list .page-row", { hasText: "Beds" }).click();
  await opened("Beds");

  // Typing a settings line must not make it vanish
  await newLine();
  await page.keyboard.press("Enter");
  await page.keyboard.type("#+CATEGORY: garden");
  check("a settings line shows while it is typed", await visible(".odoc-here"));
  await saved();

  // Links
  await page.locator("#pages-list .page-row", { hasText: "Beds" }).click();
  await opened("Beds");
  // Everything selected is one even field, not a line for each block.
  await page.locator(".odoc-h").first().click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.waitForTimeout(200);
  check("everything selected is drawn as one field", await page.evaluate(() => document.querySelector(".odoc").classList.contains("is-all-selected")));
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/select-all.png` });
  await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(200);
  check("and no longer when it is not", await page.evaluate(() => !document.querySelector(".odoc").classList.contains("is-all-selected")));
  // Selecting text that ends in a link is no click on it.
  const seeds = await page.locator(".odoc-link", { hasText: "Seeds" }).boundingBox();
  await page.mouse.move(seeds.x - 30, seeds.y + seeds.height / 2);
  await page.mouse.down();
  await page.mouse.move(seeds.x + seeds.width / 2, seeds.y + seeds.height / 2, { steps: 4 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  check("selecting into a link stays on the page", (await crumb()) === "Garden / Beds");
  await page.locator(".odoc-link", { hasText: "Seeds" }).click();
  await opened("Seeds");
  check("a click follows it", true);
  await page.click("#toggle-network");
  await page.waitForSelector(".network-row");
  check("Network lists what links here", (await page.locator(".network-row").first().innerText()).startsWith("Beds"));
  check("Network draws the pages", (await page.locator(".graph-node").count()) === 1);
  await page.locator(".graph-node").click();
  await opened("Beds");
  await page.waitForFunction(() => [...document.querySelectorAll(".network-title")].filter((node) => ["Seeds", "Tools"].includes(node.textContent)).length === 2);
  check("Network follows the open page", true);
  await page.click("#toggle-network");
  await newLine();
  await page.click('[data-format="link"]');
  await page.locator('.prompt-dialog input[name="target"]').fill("Compost");
  await page.locator('.prompt-dialog input[name="label"]').fill("the heap");
  await page.keyboard.press("Enter");
  await page.waitForSelector('.odoc-link[data-target="Compost"]');
  check("a link goes in at the caret", await page.evaluate(() => document.querySelector(".ProseMirror").innerText.trim().endsWith("the heap")));
  await page.keyboard.press("ControlOrMeta+k");
  await page.waitForSelector("dialog.palette[open]");
  await page.keyboard.press("Escape");
  await page.waitForSelector("dialog.palette", { state: "detached" });
  await page.keyboard.type(" here");
  check("closing a dialog keeps the caret", await page.evaluate(() => document.querySelector(".ProseMirror").innerText.trim().endsWith("the heap here")));
  await saved();
  check("a link looks like one", (await page.locator('.odoc-link[data-target="Compost"]').evaluate((link) => getComputedStyle(link).cursor)) === "pointer");
  await page.locator('.odoc-link[data-target="Compost"]').click();
  await opened("Compost");
  check("following a link to a page that is not there makes it", true);
  // A link that is typed makes its page when the last bracket is there, and
  // the page being written stays open.
  // The new page takes the caret a moment after it shows.
  await page.waitForFunction(() => document.activeElement?.classList.contains("ProseMirror"));
  await page.waitForTimeout(500);
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type("Feed with [[Nettle te");
  await page.waitForTimeout(300);
  const before = await page.locator("#pages-list .page-row", { hasText: "Nettle" }).count();
  await page.keyboard.type("a]] in May");
  await page.locator("#pages-list .page-row", { hasText: "Nettle tea" }).waitFor({ timeout: 5000 });
  const rows = await page.locator("#pages-list .page-row", { hasText: "Nettle" }).count();
  check("a link that is typed makes its page, once", before === 0 && rows === 1, `${before} ${rows}`);
  check("and the page it is typed in stays open", (await page.textContent("#breadcrumb b")) === "Compost" &&
    (await page.evaluate(() => document.querySelector(".ProseMirror").innerText.includes("in May"))),
    JSON.stringify([await page.textContent("#breadcrumb b"), await page.evaluate(() => document.querySelector(".ProseMirror").innerText)]));
  // While a link is typed, the pages it could go to are offered.
  const offered = () => page.locator(".slash-menu:not([hidden]) .slash-row").allTextContents();
  await page.keyboard.type(" and [[net");
  await page.locator(".slash-menu:not([hidden])").waitFor();
  check("typing a link offers the pages there are, and a new one", JSON.stringify(await offered()) === JSON.stringify(["[[Nettle tea", '+Add "net" page']), JSON.stringify(await offered()));
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/link-menu.png` });
  await page.keyboard.press("Enter");
  const written = () => page.evaluate(() => document.querySelector(".ProseMirror").innerText);
  check("Enter takes the page", (await written()).includes("in May and Nettle tea") && (await page.locator('.odoc-link[data-target="Nettle tea"]').count()) === 2, await written());
  await page.keyboard.type(" or [[Nettle tea");
  check("a name that is a page's is not offered as a new one", (await offered()).length === 1, JSON.stringify(await offered()));
  await page.keyboard.type("]] or [[Comfrey");
  await page.locator(".slash-row", { hasText: 'Add "Comfrey" page' }).waitFor();
  await page.keyboard.press("Enter");
  await page.locator("#pages-list .page-row", { hasText: "Comfrey" }).waitFor({ timeout: 5000 });
  check("and the row for a new page makes it", (await page.locator('.odoc-link[data-target="Comfrey"]').count()) === 1 &&
    (await page.locator("#pages-list .page-row", { hasText: "Nettle" }).count()) === 1);
  await page.locator(".toast-action", { hasText: "Open" }).last().waitFor();
  await saved();
  await page.locator('.odoc-link[data-target="Nettle tea"]').first().click();
  await opened("Nettle tea");


  // Moving headings and list items: by a step, and by dragging.
  await importPage("moves.org", "#+TITLE: Moves\n\n* One\nbody one\n* Two\n- [ ] a\n- [ ] b\n- [ ] c\n* Three\n");
  const body = async () => (await sourceText()).replace("#+TITLE: Moves\n\n", "");
  const settled = async (wanted) => {
    await page.waitForFunction((text) => document.querySelector("#canonical").value.endsWith(text), wanted, { timeout: 3000 }).catch(() => {});
    return (await body()) === wanted;
  };
  // Lists from the bar, and Enter before a heading's text.
  await page.locator(".odoc-p", { hasText: "body one" }).click();
  await page.click('[data-format="numbers"]');
  check("the bar makes a numbered list", (await settled("* One\n1. body one\n* Two\n- [ ] a\n- [ ] b\n- [ ] c\n* Three\n")) &&
    (await page.getAttribute('[data-format="numbers"]', "aria-pressed")) === "true", await body());
  await page.click('[data-format="bullets"]');
  check("and a bullet list of it", await settled("* One\n- body one\n* Two\n- [ ] a\n- [ ] b\n- [ ] c\n* Three\n"), await body());
  await page.click('[data-format="bullets"]');
  check("and text again", await settled("* One\nbody one\n* Two\n- [ ] a\n- [ ] b\n- [ ] c\n* Three\n"), await body());
  await page.locator(".odoc-h", { hasText: "Three" }).locator(".odoc-h-text").click();
  await page.keyboard.press("Home");
  await page.keyboard.press("Enter");
  await page.keyboard.type("3 ");
  check("Enter before a heading's text keeps it a heading", await settled("* One\nbody one\n* Two\n- [ ] a\n- [ ] b\n- [ ] c\n\n* 3 Three\n"), await body());
  for (let count = 0; count < 2; count += 1) await page.keyboard.press("Backspace");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Backspace");
  await settled("* One\nbody one\n* Two\n- [ ] a\n- [ ] b\n- [ ] c\n* Three\n");
  await page.locator(".odoc-h", { hasText: "One" }).locator(".odoc-h-text").click();
  await page.keyboard.press("Alt+ArrowDown");
  check("Alt and an arrow moves a heading with its text", await settled("* Two\n- [ ] a\n- [ ] b\n- [ ] c\n* One\nbody one\n* Three\n"), await body());
  await page.click('[data-format="move-up"]');
  check("and so does the button", await settled("* One\nbody one\n* Two\n- [ ] a\n- [ ] b\n- [ ] c\n* Three\n"), await body());
  const middle = async (locator) => {
    const box = await locator.boundingBox();
    return [box.x + box.width / 2, box.y + box.height / 2];
  };
  // The pointer over a line shows its grip, in the room to the left of it.
  const gripOf = async (line) => {
    const box = await line.boundingBox();
    await page.mouse.move(box.x + 60, box.y + box.height / 2);
    await page.locator(".odoc-grip").waitFor({ state: "visible" });
    return page.locator(".odoc-grip");
  };
  const dragTo = async (line, target, below = false) => {
    const [x, y] = await middle(await gripOf(line));
    const to = await target.boundingBox();
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + 12, { steps: 2 });
    await page.mouse.move(x + 4, below ? to.y + to.height - 2 : to.y + 2, { steps: 6 });
    await page.waitForTimeout(80);
  };
  const unmoved = await page.locator(".odoc").evaluate((doc) => [doc.getBoundingClientRect().left, doc.querySelector(".odoc-h-text").getBoundingClientRect().left]);
  const grip = await (await gripOf(page.locator(".odoc-h", { hasText: "Two" }))).boundingBox();
  const arrow = await page.locator(".odoc-h", { hasText: "Two" }).locator(".odoc-fold").boundingBox();
  const after = await page.locator(".odoc").evaluate((doc) => [doc.getBoundingClientRect().left, doc.querySelector(".odoc-h-text").getBoundingClientRect().left]);
  check("a heading's grip is left of its arrow, inside the page, and moves nothing", grip.x + grip.width <= arrow.x + 1 && grip.x >= unmoved[0] &&
    JSON.stringify(unmoved) === JSON.stringify(after), JSON.stringify([grip, arrow, unmoved, after]));
  check("with a hand for a pointer", (await page.locator(".odoc-grip").evaluate((node) => getComputedStyle(node).cursor)) === "grab");
  await page.keyboard.type("x");
  check("typing takes the grip away", !(await page.locator(".odoc-grip").isVisible()));
  await page.keyboard.press("Backspace");
  await dragTo(page.locator(".odoc-li", { hasText: "c" }), page.locator(".odoc-li", { hasText: "a" }));
  check("a line shows where a dragged item would go, and the item is under the pointer", await page.locator(".odoc-drop").isVisible() && (await page.locator(".odoc-li.is-lifted").count()) === 1 && (await page.locator(".odoc-card .odoc-li").count()) === 1);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/drag.png` });
  await page.mouse.up();
  check("and there it goes, not ticked by the way", await settled("* One\nbody one\n* Two\n- [ ] c\n- [ ] a\n- [ ] b\n* Three\n"), await body());
  check("with nothing left of the drag", (await page.locator(".odoc-drop, .is-lifted, .odoc-card").count()) === 0);
  await page.locator(".odoc-li", { hasText: "b" }).locator(".odoc-box").click();
  check("a click on a checkbox still ticks it", await settled("* One\nbody one\n* Two\n- [ ] c\n- [ ] a\n- [X] b\n* Three\n"), await body());
  await dragTo(page.locator(".odoc-h", { hasText: "Two" }), page.locator(".odoc-h", { hasText: "One" }));
  check("all of it is under the pointer, not its first line alone", (await page.locator(".odoc-card > *").count()) === 4 && (await page.locator(".odoc-card .odoc-li").count()) === 3);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/drag-all.png` });
  await page.mouse.up();
  check("a heading is dragged with all under it", await settled("* Two\n- [ ] c\n- [ ] a\n- [X] b\n* One\nbody one\n* Three\n"), await body());
  check("and is not folded by that", (await page.locator(".odoc-h.is-folded").count()) === 0);
  await page.locator(".odoc-h", { hasText: "Two" }).locator(".odoc-fold").click();
  await dragTo(page.locator(".odoc-h", { hasText: "Two" }), page.locator(".odoc-h", { hasText: "Three" }), true);
  await page.mouse.up();
  check("a folded one stays folded where it is dropped", (await settled("* One\nbody one\n* Three\n* Two\n- [ ] c\n- [ ] a\n- [X] b\n")) &&
    (await page.locator(".odoc-h.is-folded", { hasText: "Two" }).count()) === 1 && (await page.locator(".odoc-li:visible").count()) === 0, await body());
  await dragTo(page.locator(".odoc-h", { hasText: "One" }), page.locator(".odoc-h", { hasText: "Three" }));
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await page.waitForTimeout(200);
  check("Escape leaves it where it was", (await body()).startsWith("* One\nbody one\n* Three\n") && (await page.locator(".odoc-h.is-folded").count()) === 1);
  // A line of text has a grip too, and a press on text is never a drag.
  await dragTo(page.locator(".odoc-p", { hasText: "body one" }), page.locator(".odoc-h", { hasText: "Three" }), true);
  await page.mouse.up();
  check("a line of text is dragged as well", (await settled("* One\n* Three\nbody one\n* Two\n- [ ] c\n- [ ] a\n- [X] b\n")), await body());
  const words = await page.locator(".odoc-p", { hasText: "body one" }).boundingBox();
  await page.mouse.move(words.x + 20, words.y + words.height / 2);
  await page.mouse.down();
  await page.mouse.move(words.x + 20, words.y - 40, { steps: 5 });
  await page.mouse.up();
  await page.waitForTimeout(200);
  check("a press on the text itself moves nothing", (await body()) === "* One\n* Three\nbody one\n* Two\n- [ ] c\n- [ ] a\n- [X] b\n" && (await page.locator(".odoc-card").count()) === 0, await body());
  await saved();

  // Search
  await page.keyboard.press("ControlOrMeta+k");
  await page.keyboard.type("peas");
  await page.locator(".palette-row", { hasText: "Peas" }).waitFor();
  await page.keyboard.press("Enter");
  await opened("Seeds");
  await page.waitForFunction(() => window.getSelection().anchorNode?.parentElement?.closest(".odoc-h")?.textContent.includes("Peas"));
  check("search opens a heading", true);
  await page.keyboard.press("ControlOrMeta+k");
  await page.keyboard.type("agen");
  await page.keyboard.press("Enter");
  await page.waitForSelector("#agenda-view:not(.hidden)");
  check("search runs commands", (await crumb()) === "Agenda");
  await page.locator("#agenda .agenda-title", { hasText: "Dig over" }).click();
  await opened("Beds");
  check("the sidebar agenda opens its page", true);

  // A day in the text is enough to have a task in the list once.
  const day = await page.evaluate(() => {
    const date = new Date(Date.now() + 2 * 86_400_000);
    return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, "0")).join("-");
  });
  await importPage("c.org", `#+TITLE: Shopping\n\nFirst line.\n* TODO Fetch the order :town:\nReady on <${day}>.\n* TODO Find a ladder :town:\n`);
  await page.click("#agenda-full-view");
  await page.locator("#agenda-view .agenda-title", { hasText: "Find a ladder" }).waitFor();
  check("a task with a date in its text is listed once", (await page.locator("#agenda-view .agenda-title", { hasText: "Fetch the order" }).count()) === 1);
  await page.click("#agenda-full-view");
  const underTitle = () =>
    page.evaluate(() => {
      const title = document.querySelector('.odoc-meta-line[data-key="TITLE"]').getBoundingClientRect();
      const line = [...document.querySelectorAll(".odoc-p")].find((node) => node.textContent === "First line.");
      return Math.round(line.getBoundingClientRect().top - title.bottom);
    });
  check("the empty line under the title takes no room", (await underTitle()) === 16, String(await underTitle()));
  await page.locator('.odoc-meta-line[data-key="TITLE"] .odoc-meta-text').click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Typed");
  await page.waitForFunction(() => document.querySelector("#canonical").value.startsWith("#+TITLE: Shopping\nTyped\n\nFirst line."));
  check("Enter in the title still starts a line there", await page.locator(".odoc-p", { hasText: "Typed" }).isVisible());
  // Focus is shown on every kind of button and field.
  await page.locator(".odoc-h-text").first().click();
  await page.click("[data-format=schedule]");
  const rings = await page.evaluate(() =>
    [...document.querySelectorAll(".schedule-popover :is(button, input)")].map((node) => {
      node.focus({ focusVisible: true });
      const { outlineStyle, outlineWidth } = getComputedStyle(node);
      return `${outlineStyle} ${outlineWidth}`;
    }),
  );
  check("focus shows everywhere in the schedule picker", rings.length > 5 && rings.every((ring) => ring === "solid 2px"), rings.join());
  await page.keyboard.press("Escape");

  // The toolbar beside selected text
  const bar = page.locator(".selection-bar");
  const barButton = (name) => bar.getByRole("button", { name, exact: true });
  await newLine();
  await page.keyboard.type("plain turnip");
  check("no toolbar without a selection", !(await bar.isVisible()));
  await page.keyboard.press("ControlOrMeta+Shift+ArrowLeft");
  if (!(await bar.isVisible())) await page.keyboard.press("Alt+Shift+ArrowLeft");
  await bar.waitFor();
  const gap = await page.evaluate(() => {
    const text = window.getSelection().getRangeAt(0).getBoundingClientRect();
    return text.top - document.querySelector(".selection-bar").getBoundingClientRect().bottom;
  });
  check("selected text has a toolbar just above it", gap >= 0 && gap < 20, String(gap));
  await barButton("Bold").click();
  check("it formats the text", (await page.locator(".odoc strong, .odoc b", { hasText: "turnip" }).count()) === 1);
  check("and stays, showing the style", (await barButton("Bold").getAttribute("aria-pressed")) === "true");
  await barButton("Bold").click();
  await barButton("Link to the page of this name").click();
  await page.waitForSelector('.odoc-link[data-target="turnip"]');
  check("it links to a page by name", true);
  check("and goes with the selection", !(await bar.isVisible()));
  await page.keyboard.press("ControlOrMeta+a");
  await bar.waitFor();
  check("links need one line", await barButton("Link").isDisabled());
  await page.keyboard.press("Escape");
  check("Escape puts it away", !(await bar.isVisible()));
  await page.keyboard.press("ControlOrMeta+End");
  await page.mouse.move(0, 0);
  const word = await page.locator(".odoc-p", { hasText: "plain" }).last().boundingBox();
  await page.mouse.dblclick(word.x + 12, word.y + word.height / 2);
  await bar.waitFor();
  check("a double click brings it up", (await page.evaluate(() => window.getSelection().toString().trim())) === "plain");
  await saved();

  // Leaving the app stores what was just typed, before the autosave timer.
  await newLine();
  await page.keyboard.type("last words");
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.waitForTimeout(60);
  check("going to the background saves at once", await page.evaluate(() => window.localStorage.getItem("inkeri:note").includes("last words")));

  if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT });

  await themes(page);
  await folders();
  await tablet();
  await phone();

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
