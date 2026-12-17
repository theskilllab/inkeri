#!/usr/bin/env node
// Browser check for pairing: two copies of the app, each with its own local
// service, are paired and from then on hold the same pages and journal.
//
// Usage:
//   cargo build -p inkeri-p2p && npm run build
//   CHROMIUM=/path/to/chromium npm run test:space-app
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

const firstPort = 47_600 + Math.floor(Math.random() * 400);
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


const titles = async (page) =>
  (await page.locator("#pages-list .page-title").allInnerTexts()).map((title) => title.trim()).sort();
const openPanel = async (page) => {
  if (await page.locator("#live-panel").isHidden()) await page.click("#toggle-live");
};
const closePanel = async (page) => {
  if (await page.locator("#live-panel").isVisible()) await page.click("#toggle-live");
};

// Pairing is in Settings → Devices.
const openDevices = async (page) => {
  if (await page.locator("#settings-view").isHidden()) {
    // On a phone the settings button is on another screen.
    if (page.viewportSize().width > 500) await page.click("#settings-button");
    else {
      await page.click("#sync-button");
      await page.click("#sync-settings");
    }
  }
  // A phone goes straight to the section.
  const item = page.locator(".settings-nav-item[data-section=devices]");
  if (await item.isVisible()) await item.click();
};
const closeSettings = (page) => page.click(".settings-close");
const picture = async (page, name) => {
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
};
/** Pairs through the screens; returns the numbers each device showed. */
async function pair(from, to, shot = "") {
  await openDevices(from);
  await from.click("#devices-offer");
  const code = await from.locator("#devices-code").inputValue();
  if (shot) await picture(from, `${shot}-code`);
  await openDevices(to);
  if (shot) await picture(to, `${shot}-start`);
  await to.fill("#devices-join", code);
  await to.click("#devices-join-send");
  const numbers = [
    await from.locator("#devices-number").innerText(),
    await to.locator(".devices-number").innerText(),
  ];
  if (shot) {
    await picture(from, `${shot}-ask`);
    await picture(to, `${shot}-wait`);
  }
  await from.click("#devices-allow");
  await to.waitForSelector(".devices-other .devices-state[data-linked=true]", { timeout: 20_000 });
  if (shot) await picture(to, `${shot}-paired`);
  await closeSettings(from);
  await closeSettings(to);
  return { code, numbers };
}

try {
  const hubA = await startHub(firstPort);
  const hubB = await startHub(firstPort + 1);
  const a = await openApp(hubA.port, "a");
  let b = await openApp(hubB.port, "b");

  // Each device writes today's journal before the two are paired. The app
  // opens on today's journal.
  await typeAtEnd(a, "\n* Morning on A");
  await waitSource(a, "* Morning on A");
  await typeAtEnd(b, "\n* Evening on B");
  await waitSource(b, "* Evening on B");
  const saved = (page) =>
    page.waitForFunction(() => document.querySelector("#status").dataset.state === "saved", null, { timeout: 5000 });
  await saved(a);
  await saved(b);

  // Each also has an ordinary page from before.
  for (const [page, title] of [[a, "Garden"], [b, "Shed"]]) {
    await page.click("#new-page");
    await page.waitForFunction(() => document.querySelector("#canonical").value.includes("#+TITLE: Untitled"));
    // A new page takes the cursor a frame later. Filling the panel before
    // that could have the text end up in the editor.
    await page.waitForFunction(() => document.activeElement?.closest(".odoc"));
    await page.fill("#canonical", `#+TITLE: ${title}\n`);
    await page.waitForFunction(
      (wanted) => [...document.querySelectorAll("#pages-list .page-title")].some((node) => node.textContent.trim() === wanted),
      title,
    );
    await page.locator(".journal-entry").first().click();
  }
  await waitSource(a, "* Morning on A");
  await waitSource(b, "* Evening on B");

  // A journal day cannot be shared by code.
  await openPanel(a);
  check("a journal day offers no share button", (await a.locator("#live-share").count()) === 0);
  check("a journal day offers a copy instead", (await a.locator("#live-copy-day").count()) === 1);

  check("the Live panel has no pairing code", (await a.locator("#live-panel input").count()) === 1);
  await closePanel(a);
  const syncLabel = (page) => page.locator("#sync-button").innerText();
  const syncSays = (page, label) =>
    page.waitForFunction((wanted) => document.querySelector("#sync-button").innerText.trim() === wanted, label, { timeout: 15_000 });
  check("a device on its own says where notes are saved", (await syncLabel(a)) === "Saved here", await syncLabel(a));
  await a.click("#sync-button");
  check("and offers only to pair it", (await a.locator("#sync-panel button").allInnerTexts()).join() === "Pair a device");
  check("the focus goes into what opened", await a.locator("#sync-settings").evaluate((node) => node === document.activeElement));
  await a.keyboard.press("Escape");
  check("Escape closes it and returns the focus", (await a.locator("#sync-panel").isHidden()) && (await a.locator("#sync-button").evaluate((node) => node === document.activeElement)));
  await a.click("#sync-button");
  await a.click("#sync-settings");
  check("it leads to the device settings", (await a.locator(".settings-title").innerText()) === "Sync and devices");
  await closeSettings(a);

  // Pair: A shows a code, B enters it, A confirms.
  const { code, numbers } = await pair(a, b, "wide");
  check("the pairing code is marked as one", code.startsWith("inkeri:pair:"), code);
  check("both devices show the same number", /^\d{3} \d{3}$/.test(numbers[0]) && numbers[0] === numbers[1], numbers.join(" / "));
  check("the second device is paired", true);

  // The journal both wrote, open in both editors, becomes one day.
  await waitSource(a, "* Evening on B", 15_000);
  await waitSource(b, "* Morning on A", 15_000);
  await a.waitForTimeout(600);
  const day = await sourceOf(a);
  check("the journal day holds both devices' text", day.includes("* Morning on A") && day.includes("* Evening on B"), JSON.stringify(day));
  check("the journal day has one title", day.split("#+TITLE").length === 2, JSON.stringify(day));
  check("both devices show the same day", day === (await sourceOf(b)), JSON.stringify(await sourceOf(b)));
  await a.waitForSelector(".odoc-h:has-text('Evening on B')");
  check("the other device's entry is a formatted heading", true);
  check("the journal is marked as synced", (await a.locator("#toggle-live").getAttribute("data-live")) === "on");

  const marked = await a.locator(".week-dot").first().evaluate((dot) => {
    const [mark, cell] = [dot, dot.parentElement].map((node) => node.getBoundingClientRect());
    return mark.left > cell.left && mark.right < cell.right && mark.top > cell.top && mark.bottom < cell.bottom;
  });
  check("a day with an entry has its mark inside it", marked);

  // Typing in the journal travels live.
  await typeAtEnd(a, "\n* Later on A");
  await waitSource(b, "* Later on A");
  check("typing in the journal reaches the other device", true);

  // Each device's ordinary pages are now on both.
  await a.waitForFunction(() => document.querySelectorAll("#pages-list .page-title").length >= 2, null, { timeout: 15_000 });
  await b.waitForFunction(() => document.querySelectorAll("#pages-list .page-title").length >= 2, null, { timeout: 15_000 });
  check("both devices list the same pages", JSON.stringify(await titles(a)) === JSON.stringify(await titles(b)), `${await titles(a)} / ${await titles(b)}`);

  // A page made on A appears on B without sharing it.
  await a.click("#new-page");
  await a.waitForFunction(() => document.querySelector("#canonical").value.includes("#+TITLE: Untitled"));
  await typeAtEnd(a, "* Made on A");
  await waitSource(a, "* Made on A");
  await b.waitForFunction(
    () => [...document.querySelectorAll("#pages-list .page-title")].some((node) => node.textContent.trim() === "Untitled"),
    null,
    { timeout: 15_000 },
  );
  check("a new page appears on the other device", true);
  await b.locator("#pages-list .page-row", { hasText: "Untitled" }).first().click();
  await waitSource(b, "* Made on A", 15_000);
  check("the new page has its text there", true);

  // Both now have it open: edits are live in both directions.
  await typeAtEnd(b, "\n- [ ] from B");
  await waitSource(a, "- [ ] from B");
  await typeAtEnd(a, "\n- [ ] from A");
  await waitSource(b, "- [ ] from A");
  await a.waitForTimeout(400);
  check("the page is edited live from both", (await sourceOf(a)) === (await sourceOf(b)), JSON.stringify(await sourceOf(b)));

  // The button says how syncing goes, and can stop it.
  await syncSays(a, "Synced");
  await syncSays(b, "Synced");
  check("both devices say they are synced", true);
  await a.click("#sync-button");
  await picture(a, "sync-panel");
  check("the panel lists both devices", (await a.locator("#sync-panel .sync-row-state").allInnerTexts()).slice(0, 2).join() === "This device,Connected", (await a.locator("#sync-panel .sync-row-state").allInnerTexts()).join());
  await a.click("#sync-offline");
  await syncSays(a, "Offline · saved here");
  await syncSays(b, "Saved here");
  check("working offline shows on both", (await a.locator("#sync-offline").innerText()) === "Go online");
  check("the button keeps the focus", await a.locator("#sync-offline").evaluate((node) => node === document.activeElement));
  await picture(a, "sync-offline");
  await a.keyboard.press("Escape");
  await typeAtEnd(a, "\n- [ ] while offline");
  await waitSource(a, "- [ ] while offline");
  await b.waitForTimeout(4000);
  check("nothing is sent meanwhile", !(await sourceOf(b)).includes("while offline"));
  await openDevices(a);
  await picture(a, "sync-settings-offline");
  check("the settings offer to go online, and no pairing", (await a.locator("#devices-offline").innerText()) === "Go online" && (await a.locator("#devices-offer").count()) === 0);
  await a.click("#devices-offline");
  await a.waitForFunction(() => document.querySelector("#devices-offline")?.textContent === "Work offline");
  await picture(a, "sync-settings");
  await a.fill("#devices-relay", "not a relay");
  await a.click("#devices-relay-send");
  check("an address that is none is refused", (await a.locator(".devices .settings-error").innerText()) === "that is not a relay address; it looks like relay.example.com", await a.locator(".devices .settings-error").innerText());
  await a.fill("#devices-relay", "relay.example.com");
  await a.click("#devices-relay-send");
  await a.waitForFunction(() => document.querySelector("#devices-relay-state").textContent === "relay.example.com · Not connected");
  await a.fill("#devices-relay", "");
  await a.click("#devices-relay-send");
  await a.waitForFunction(() => document.querySelector("#devices-relay-state").textContent === "Public relays · Not connected");
  check("one's own relay can be set and unset", true);
  await closeSettings(a);
  await waitSource(b, "- [ ] while offline", 15_000);
  await syncSays(a, "Synced");
  check("going online sends what was written", true);

  // An ordinary page can still be shared with someone else by code.
  await openPanel(a);
  await a.waitForSelector("#live-code");
  check("an ordinary page still has a share code", (await a.locator("#live-code").inputValue()).length > 64);
  check("a page that syncs with my devices has no stop button", (await a.locator("#live-stop").count()) === 0);
  await closePanel(a);

  // Renaming travels: the title is part of the text.
  const untitledOnA = await sourceOf(a);
  await a.locator("#canonical").fill(untitledOnA.replace("#+TITLE: Untitled", "#+TITLE: Shopping"));
  await b.waitForFunction(
    () => [...document.querySelectorAll("#pages-list .page-title")].some((node) => node.textContent.trim() === "Shopping"),
    null,
    { timeout: 15_000 },
  );
  check("a renamed page is renamed on the other device", true);

  // Copy the journal day to a page: that page is ordinary and travels.
  const today = await a.evaluate(() => {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  });
  await b.click("#journal-today");
  await waitSource(b, "* Morning on A");
  await openPanel(b);
  await b.click("#live-copy-day");
  await waitSource(b, `#+TITLE: Journal ${today}`);
  check("copying a day makes an ordinary page", (await sourceOf(b)).includes("* Morning on A"));
  await a.waitForFunction(
    (title) => [...document.querySelectorAll("#pages-list .page-title")].some((node) => node.textContent.trim() === title),
    `Journal ${today}`,
    { timeout: 15_000 },
  );
  check("the copy appears on the other device", true);

  // Deleting a page removes it on the other device too, even while that
  // device has it open.
  await a.locator("#pages-list .page-row", { hasText: "Shopping" }).first().click();
  await waitSource(a, "#+TITLE: Shopping");
  const shopping = b.locator("#pages-list .page-row-wrap", { hasText: "Shopping" }).first();
  await shopping.hover();
  await shopping.locator(".page-menu").click();
  await b.locator(".menu-item", { hasText: "Delete" }).click();
  await b.locator(".dialog button", { hasText: "Delete" }).click();
  const gone = (page) =>
    page.waitForFunction(
      () => ![...document.querySelectorAll("#pages-list .page-title")].some((node) => node.textContent.trim() === "Shopping"),
      null,
      { timeout: 15_000 },
    );
  await gone(b);
  await gone(a);
  check("a deleted page is gone from both devices", true);
  await a.waitForFunction(() => !document.querySelector("#canonical").value.includes("#+TITLE: Shopping"), null, { timeout: 10_000 });
  check("the device that had it open is moved off it", (await sourceOf(a)).includes("* Morning on A"), JSON.stringify(await sourceOf(a)));

  // B reloads. A browser copy keeps nothing itself; its service gives the
  // pages and the journal back.
  const before = await titles(b);
  await b.reload();
  await b.waitForSelector("#editor .odoc");
  await b.click("#toggle-source");
  await b.waitForFunction(
    (count) => document.querySelectorAll("#pages-list .page-title").length === count,
    before.length,
    { timeout: 15_000 },
  );
  check("after a reload the pages are back, none twice", JSON.stringify(await titles(b)) === JSON.stringify(before), `${await titles(b)} / ${before}`);
  await waitSource(b, "* Morning on A", 15_000);
  check("after a reload today's journal is back", (await sourceOf(b)).includes("* Later on A"));
  check("A still lists the same pages", JSON.stringify(await titles(a)) === JSON.stringify(before), `${await titles(a)}`);

  // An always-on peer: A is given its code, B learns of it from the list.
  const keeper = spawn(BIN, ["peer", "--lan", "--data", await mkdtemp(join(tmpdir(), "inkeri-peer-"))], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  hubs.push(keeper);
  const peerCode = await new Promise((resolve, reject) => {
    createInterface({ input: keeper.stdout }).on("line", (line) => {
      if (/^ {2}[0-9a-f]{64}@.+:[0-9a-f]+$/.test(line)) resolve(line.trim());
    });
    keeper.on("exit", () => reject(new Error("the peer stopped before it gave its code")));
  });
  await openDevices(a);
  check("a paired device offers to add an always-on peer", (await a.locator("#devices-peer-status").innerText()).includes("open at the same time"));
  await a.fill("#devices-peer", peerCode);
  await a.click("#devices-peer-send");
  const peerStatus = (page) =>
    page.waitForFunction(
      () => document.querySelector("#devices-peer-status")?.textContent.startsWith("1 always-on peer; 1 connected"),
      null,
      { timeout: 15_000 },
    );
  await peerStatus(a);
  check("the device that added the peer is connected to it", true);
  check("the peer's code is not left in its field", (await a.locator("#devices-peer").inputValue()) === "");
  await openDevices(b);
  await peerStatus(b);
  check("the other device found the peer by itself", true);

  // A name given on one device shows on the other, and what is being typed
  // there stays while the list is drawn again.
  await b.fill("#devices-peer", "half a co");
  await a.fill("#devices-name", "Desk by the window");
  await a.click("#devices-name-send");
  await b.waitForFunction(() => document.querySelector(".devices-other")?.textContent.includes("Desk by the window"), null, { timeout: 10_000 });
  check("a renamed device shows its name on the other", true);
  check("typing is kept when the list changes", (await b.locator("#devices-peer").inputValue()) === "half a co");
  await picture(a, "wide-devices");
  await closeSettings(a);
  await closeSettings(b);

  // A code that is taken back, and a device that is not let in.
  const z = await openApp((await startHub(firstPort + 8)).port, "z");
  const y = await openApp((await startHub(firstPort + 9)).port, "y");
  await openDevices(z);
  await z.click("#devices-offer");
  const stale = await z.locator("#devices-code").inputValue();
  await closeSettings(z);
  await openDevices(y);
  await y.fill("#devices-join", stale);
  await y.click("#devices-join-send");
  await y.waitForSelector(".settings-error[data-kind=error]");
  check("a code no longer works once Settings is closed", (await y.locator(".settings-error").innerText()).includes("show a new one"), await y.locator(".settings-error").innerText());
  await openDevices(z);
  await z.click("#devices-offer");
  await y.fill("#devices-join", await z.locator("#devices-code").inputValue());
  await y.click("#devices-join-send");
  await z.click("#devices-deny");
  await y.waitForSelector(".settings-error[data-kind=error]");
  check("a device that is not let in is told so", (await y.locator(".settings-error").innerText()).includes("did not add"), await y.locator(".settings-error").innerText());
  check("and is not paired", (await y.locator(".devices-other").count()) === 0);

  // A device that shows an empty today is paired with one that has written
  // in it. An empty day is a draft without a page, and what arrives must
  // take its place, not be overwritten by it.
  const shows = (page, text) => waitSource(page, text, 8000).then(() => true, () => false);
  const c = await openApp((await startHub(firstPort + 2)).port, "c");
  const d = await openApp((await startHub(firstPort + 3)).port, "d");
  await typeAtEnd(c, "\n* Written on C");
  await waitSource(c, "* Written on C");
  await saved(c);
  await pair(c, d);
  check("an empty today shows the day that arrives", await shows(d, "* Written on C"), JSON.stringify(await sourceOf(d)));
  await typeAtEnd(d, "\n* Added on D");
  check("typing there reaches the first device", await shows(c, "* Added on D"), JSON.stringify(await sourceOf(c)));
  await c.waitForTimeout(1000);
  for (const [name, page] of [["first", c], ["second", d]]) {
    const text = await sourceOf(page);
    check(`the ${name} device keeps both texts`, text.includes("* Written on C") && text.includes("* Added on D"), JSON.stringify(text));
  }

  // Paired devices that both show an empty today: one starts writing.
  const e = await openApp((await startHub(firstPort + 4)).port, "e");
  const f = await openApp((await startHub(firstPort + 5)).port, "f");
  // The second is as narrow as a phone: pairing has to be possible there.
  const wide = f.viewportSize();
  await f.click("#toggle-source"); // the pane covers the page at this width
  await f.setViewportSize({ width: 375, height: 667 });
  check("a phone shows the Live button before anything is synced", await f.locator("#toggle-live").isVisible());
  await openPanel(f);
  const fits = await f.locator("#live-panel").evaluate((panel) => {
    const box = panel.getBoundingClientRect();
    return box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight;
  });
  check("the panel fits on a phone", fits);
  await closePanel(f);
  await pair(e, f, "phone");
  check("a phone can be paired", true);
  await openDevices(f);
  const lefts = await f.locator(".devices .settings-row").evaluateAll((rows) =>
    rows.map((row) => {
      const left = row.getBoundingClientRect().left;
      return [...row.children].every((part) => Math.abs((part.firstElementChild ?? part).getBoundingClientRect().left - left) < 1);
    }));
  check("the settings line up on a phone", lefts.length > 3 && lefts.every(Boolean), lefts.join());
  await picture(f, "phone-devices");
  await closeSettings(f);
  await f.setViewportSize(wide);
  await f.click("#toggle-source");
  await typeAtEnd(e, "\n* First on E");
  check("a day begun on one device appears in the other's empty today", await shows(f, "* First on E"), JSON.stringify(await sourceOf(f)));
  await typeAtEnd(f, "\n* Then on F");
  check("and can be continued there", await shows(e, "* Then on F"), JSON.stringify(await sourceOf(e)));
  await e.waitForTimeout(1000);
  check("with nothing lost", (await sourceOf(e)).includes("* First on E") && (await sourceOf(e)) === (await sourceOf(f)), JSON.stringify([await sourceOf(e), await sourceOf(f)]));

  // Both start writing at the same moment.
  const g = await openApp((await startHub(firstPort + 6)).port, "g");
  const h = await openApp((await startHub(firstPort + 7)).port, "h");
  await pair(g, h);
  await Promise.all([typeAtEnd(g, "\n* Same time on G"), typeAtEnd(h, "\n* Same time on H")]);
  const both = (await shows(g, "* Same time on H")) && (await shows(h, "* Same time on G"));
  await g.waitForTimeout(1000);
  check("a day begun on both at once keeps both texts", both && (await sourceOf(g)) === (await sourceOf(h)) && (await sourceOf(g)).includes("* Same time on G"), JSON.stringify([await sourceOf(g), await sourceOf(h)]));

  check("no page errors", errors.length === 0, errors.join(" | "));
} catch (error) {
  failed += 1;
  console.log(`FAIL (exception) ${error?.stack ?? error}`);
  for (const context of browser.contexts()) {
    for (const page of context.pages()) {
      const state = await page
        .evaluate(() => ({
          source: document.querySelector("#canonical")?.value,
          editor: document.querySelector("#editor .odoc")?.innerText,
          titles: [...document.querySelectorAll("#pages-list .page-title")].map((node) => node.textContent),
          focus: document.activeElement?.id || document.activeElement?.className,
          status: document.querySelector("#status")?.dataset.state,
          devices: document.querySelector(".devices")?.innerText,
        }))
        .catch((reason) => String(reason));
      console.log(`  ${page.url()} ${JSON.stringify(state)}`);
    }
  }
  if (errors.length) console.log(`page errors: ${errors.join(" | ")}`);
} finally {
  await browser.close();
  server.close();
  for (const child of hubs) child.kill("SIGINT");
}
console.log(failed === 0 ? "ALL PASS" : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
