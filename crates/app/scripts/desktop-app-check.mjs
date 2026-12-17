#!/usr/bin/env node
// Drives the real desktop app (Linux): two copies, each with its own data
// folder. Pages are kept across a restart, and once the two
// are paired they hold the same pages and journal.
//
// Usage:
//   npx tauri build --debug --no-bundle
//   npm run test:desktop        # needs WebKitWebDriver and Xvfb
//
// Each copy gets an invisible display of its own: windows sharing one would
// cover each other and take each other's clicks.
//
// Unlike the browser checks this uses the network: the desktop app finds
// other devices through the public relays.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const APP =
  process.env.INKERI_APP ??
  fileURLToPath(new URL("../src-tauri/target/debug/inkeri-app", import.meta.url));
const EARLIER_STORE = fileURLToPath(new URL("../../store/tests/fixtures/earlier-store.sql", import.meta.url));
const DRIVER = process.env.WEBKIT_DRIVER ?? "WebKitWebDriver";
const XVFB = process.env.XVFB ?? "Xvfb";
const ELEMENT = "element-6066-11e4-a52e-4f735466cecf";

let failed = 0;
function check(name, condition, detail = "") {
  if (!condition) failed += 1;
  console.log(`${condition ? "PASS" : "FAIL"} ${name}${!condition && detail ? `: ${detail}` : ""}`);
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const folders = [];
/** A device: one data folder, and the app running on it. */
class Device {
  static async create(label, port) {
    const device = new Device();
    device.label = label;
    device.port = port;
    device.home = await mkdtemp(join(tmpdir(), `inkeri-desktop-${label}-`));
    folders.push(device.home);
    device.data = join(device.home, "data", "io.theskilllab.inkeri");
    return device;
  }

  async call(method, path, body) {
    const response = await fetch(`http://127.0.0.1:${this.port}${path}`, {
      method,
      // Exactly this: the driver refuses fetch's own header for a text body.
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const { value } = await response.json();
    if (value?.error) throw new Error(`${this.label} ${path}: ${value.error} ${value.message}`);
    return value;
  }

  /** An invisible display, kept for the life of the device. */
  async openDisplay() {
    this.screen = spawn(XVFB, ["-displayfd", "3", "-screen", "0", "1400x950x24", "-nolisten", "tcp"], {
      stdio: ["ignore", "ignore", "ignore", "pipe"],
    });
    this.display = await new Promise((resolve, reject) => {
      this.screen.stdio[3].once("data", (number) => resolve(`:${String(number).trim()}`));
      this.screen.once("error", reject);
      this.screen.once("exit", () => reject(new Error("Xvfb stopped")));
    });
  }

  async start() {
    if (!this.display) await this.openDisplay();
    this.driver = spawn(DRIVER, [`--port=${this.port}`], {
      stdio: "ignore",
      env: {
        ...process.env,
        DISPLAY: this.display,
        GDK_BACKEND: "x11",
        // Tauri lets a driver in only when asked to.
        TAURI_AUTOMATION: "true",
        TAURI_WEBVIEW_AUTOMATION: "true",
        XDG_DATA_HOME: join(this.home, "data"),
        XDG_CONFIG_HOME: join(this.home, "config"),
        XDG_CACHE_HOME: join(this.home, "cache"),
      },
    });
    for (let tries = 0; ; tries += 1) {
      try {
        await this.call("GET", "/status");
        break;
      } catch (error) {
        if (tries > 50) throw error;
        await pause(100);
      }
    }
    const { sessionId } = await this.call("POST", "/session", {
      capabilities: { alwaysMatch: { "webkitgtk:browserOptions": { binary: APP } } },
    });
    this.session = `/session/${sessionId}`;
    await this.until("the editor is there", () => document.querySelector("#editor .odoc") !== null);
    await this.until("the app has started", () => document.querySelector("#journal .week-strip") !== null);
  }

  async stop() {
    if (this.session) await this.call("DELETE", this.session).catch(() => undefined);
    this.session = null;
    await pause(500);
    this.driver?.kill("SIGTERM");
    await pause(300);
  }

  run(script, ...args) {
    return this.call("POST", `${this.session}/execute/sync`, {
      script: `return (${script}).apply(null, arguments)`,
      args,
    });
  }

  async until(what, script, ...args) {
    const end = Date.now() + 45_000;
    while (Date.now() < end) {
      const value = await this.run(script, ...args);
      if (value) return value;
      await pause(150);
    }
    const shown = await this.run(() => document.body.innerText).catch(() => "");
    throw new Error(`${this.label}: waited too long until ${what}\n${shown.slice(0, 1500)}`);
  }

  async find(selector) {
    const found = await this.call("POST", `${this.session}/element`, { using: "css selector", value: selector });
    return `${this.session}/element/${found[ELEMENT]}`;
  }

  /**
   * Presses a button. Not with the driver's pointer: the app scales its page
   * to the text size, and the driver's coordinates do not follow that.
   */
  async click(selector) {
    await this.run((wanted) => document.querySelector(wanted).click(), selector);
  }

  /** Types at the end of the open page with real key presses. */
  async type(text) {
    await this.call("POST", `${await this.find(".odoc")}/click`, {});
    const press = (value) => ({ type: "keyDown", value });
    const release = (value) => ({ type: "keyUp", value });
    const control = "";
    const keys = [press(control), press(""), release(""), release(control)];
    for (const key of text.replaceAll("\n", "")) keys.push(press(key), release(key));
    await this.call("POST", `${this.session}/actions`, { actions: [{ type: "key", id: "keys", actions: keys }] });
  }

  /** Types where the caret is. */
  async keys(text) {
    const actions = [...text].flatMap((value) => [{ type: "keyDown", value }, { type: "keyUp", value }]);
    await this.call("POST", `${this.session}/actions`, { actions: [{ type: "key", id: "keys", actions }] });
  }

  /** Starts an empty line of text at the end of the page. */
  async newLine() {
    await this.click("#below-page");
    await this.keys("\uE007");
    // After a list item Enter makes another one, and once more ends the list.
    if (await this.run(() => document.querySelector(".odoc").lastElementChild.matches(".odoc-li"))) {
      await this.keys("\uE007");
    }
  }

  async saved() {
    await pause(200);
    await this.until("the page is saved", () => document.querySelector("#status").dataset.state === "saved");
  }

  text() {
    return this.run(() => document.querySelector("#editor .odoc").innerText);
  }

  shows(text) {
    return this.until(`the page shows "${text}"`, (wanted) =>
      document.querySelector("#editor .odoc").innerText.includes(wanted), text);
  }

  titles() {
    return this.run(() =>
      [...document.querySelectorAll("#pages-list .page-title")].map((node) => node.textContent.trim()).sort());
  }

  lists(title, present = true) {
    return this.until(`the page list ${present ? "has" : "has no"} "${title}"`, (wanted, expected) =>
      [...document.querySelectorAll("#pages-list .page-title")].some((node) => node.textContent.trim() === wanted) === expected,
      title, present);
  }

  open(title) {
    return this.run((wanted) => {
      [...document.querySelectorAll("#pages-list .page-row")].find((row) => row.textContent.includes(wanted)).click();
    }, title);
  }

  /** Makes a page with this title and one line of text. */
  async create(title, line) {
    await this.click("#new-page");
    await this.until("the new page is open", () =>
      document.querySelector("#pages-list [aria-current=page] .page-title")?.textContent.trim() === "Untitled" &&
      document.querySelector("#editor .odoc").innerText.trim() === "Untitled");
    await this.setSource(`#+TITLE: ${title}\n\n${line}\n`);
    await this.shows(line);
    await this.lists(title);
    await this.saved();
  }

  async setSource(text) {
    if (!(await this.run(() => document.querySelector("#canonical")?.offsetParent != null))) await this.click("#toggle-source");
    await this.run((value) => {
      const area = document.querySelector("#canonical");
      area.focus();
      area.value = value;
      area.dispatchEvent(new Event("input", { bubbles: true }));
    }, text);
  }

  async picture(name) {
    if (!process.env.PICTURES) return;
    const image = await this.call("GET", `${this.session}/screenshot`);
    await writeFile(join(process.env.PICTURES, `${name}.png`), Buffer.from(image, "base64"));
  }
}

const first = 4600 + Math.floor(Math.random() * 300);
const a = await Device.create("a", first);
const b = await Device.create("b", first + 1);
try {
  await a.start();
  check("nothing asks to sign in", await a.run(() => !/sign in|account|server/i.test(document.body.innerText)));

  await a.type("\n* Morning on A");
  await a.shows("Morning on A");
  await a.saved();
  await a.create("Garden", "Plant the beans");
  await a.create("Scratch", "Throw this away");
  await a.picture("desktop-pages");
  await a.open("Garden");
  await a.shows("Plant the beans");
  await a.newLine();
  await a.picture("desktop-line");
  await a.keys("Mulch /check");
  await a.until("the menu is open", () => document.querySelector(".slash-menu:not([hidden])") !== null);
  await a.keys("\uE007");
  await a.until("the line is a checkbox", () =>
    [...document.querySelectorAll(".odoc-li")].some((line) => line.querySelector(".odoc-box:not([hidden])") && line.innerText.trim() === "Mulch"));
  check("a new line and the / menu work after text", true);
  await a.saved();

  // A date, typed around in the engine the app has on a Mac
  const [LEFT, RIGHT, BACKSPACE, END, ENTER] = ["\uE012", "\uE014", "\uE003", "\uE010", "\uE007"];
  await a.newLine();
  await a.keys("Call /date");
  await a.until("the menu is open", () => document.querySelector(".slash-menu:not([hidden])") !== null);
  await a.keys(ENTER);
  await a.until("the picker is open", () => document.querySelector(".schedule-primary") !== null);
  await a.click(".schedule-primary");
  await a.until("the line can become a heading", () => document.querySelector(".toast-action") !== null);
  await a.click(".toast-action");
  await a.until("the date is in the agenda", () =>
    [...document.querySelectorAll("#agenda .agenda-row")].some((row) => /^Call\s+Today$/.test(row.innerText.trim())));
  check("a date written in the text is in the agenda", true);
  await a.keys(`${END}now${LEFT.repeat(4)}!${LEFT.repeat(2)}at ${RIGHT}?`);
  await a.picture("desktop-date");
  await a.saved();
  const around = () => a.run(() => document.querySelector("#canonical").value.trim().split("\n").pop());
  if (!(await a.run(() => document.querySelector("#canonical").offsetParent != null))) await a.click("#toggle-source");
  await pause(400);
  const typed = await around();
  check("typing on both sides of a date works", /^\* Call at <\d{4}-\d\d-\d\d \w{3}>\?! now$/.test(typed), typed);
  await a.keys(BACKSPACE.repeat(2));
  await a.saved();
  await pause(400);
  check("Backspace deletes a date whole", (await around()) === "* Call at ! now", await around());
  await a.click("#toggle-source");
  check("the sync node has not been started", !existsSync(join(a.data, "live")));

  await a.run(() => {
    [...document.querySelectorAll("#pages-list .page-row-wrap")]
      .find((row) => row.textContent.includes("Scratch"))
      .querySelector(".page-menu").click();
    [...document.querySelectorAll(".menu-item")].find((node) => node.textContent === "Delete").click();
  });
  await a.until("the app asks first", () => document.querySelector(".dialog") !== null);
  await a.run(() => [...document.querySelectorAll(".dialog button")].find((node) => node.textContent.trim() === "Delete").click());
  await a.lists("Scratch", false);
  check("a page can be deleted", true);

  await a.stop();
  await a.start();
  await a.lists("Garden");
  check("after a restart the pages are back", JSON.stringify(await a.titles()) === '["Garden"]', JSON.stringify(await a.titles()));
  await a.run(() => document.querySelector("#journal-today").click());
  await a.shows("Morning on A");
  check("after a restart today's journal is back", true);
  check("a page that was only opened counts as saved",
    await a.run(() => document.querySelector("#status").dataset.state === "saved"));

  // B was used with an earlier version of the app. Then pair them.
  await mkdir(b.data, { recursive: true });
  const earlier = new DatabaseSync(join(b.data, "local.sqlite3"));
  earlier.exec(await readFile(EARLIER_STORE, "utf8"));
  earlier.close();
  await b.start();
  await b.lists("First note");
  await b.open("First note");
  await b.shows("Edited later");
  check("pages of an earlier version are kept", true);
  await b.run(() => document.querySelector("#journal-today").click());
  await b.until("today is open", () => document.querySelector("#pages-list [aria-current=page]") === null);
  await b.type("\n* Evening on B");
  await b.shows("Evening on B");
  await b.saved();
  const devices = async (app) => {
    await app.click("#settings-button");
    await app.run(() => document.querySelector(".settings-nav-item[data-section=devices]").click());
  };
  await devices(a);
  await a.click("#devices-offer");
  const code = await a.until("the code is shown", () => document.querySelector("#devices-code")?.value);
  await a.picture("desktop-code");
  await devices(b);
  await b.run((value) => (document.querySelector("#devices-join").value = value), code);
  await b.click("#devices-join-send");
  const number = await a.until("the other asks to be added", () => document.querySelector("#devices-number")?.textContent);
  await b.until("both show the same number", (shown) => document.querySelector(".devices-number")?.textContent === shown, number);
  await a.click("#devices-allow");
  await b.until("the second device is paired", () => document.querySelector(".devices-other [data-linked=true]") !== null);
  await b.picture("desktop-paired");
  await a.click(".settings-close");
  await b.click(".settings-close");
  check("two desktop apps pair without a server", true);

  await b.lists("Garden");
  await a.shows("Evening on B");
  await b.shows("Morning on A");
  check("the journal day holds both devices' text", true);
  await b.open("Garden");
  await b.shows("Plant the beans");
  check("a page made before pairing arrives with its text", true);
  await a.open("Garden");
  await a.shows("Plant the beans");
  await b.type("\nWater them");
  await a.shows("Water them");
  check("typing on one device shows on the other", true);

  await b.create("From B", "Made here");
  await a.lists("From B");
  await a.run(() => {
    [...document.querySelectorAll("#pages-list .page-row-wrap")]
      .find((row) => row.textContent.includes("From B"))
      .querySelector(".page-menu").click();
    [...document.querySelectorAll(".menu-item")].find((node) => node.textContent === "Delete").click();
  });
  await a.until("the app asks first", () => document.querySelector(".dialog") !== null);
  await a.run(() => [...document.querySelectorAll(".dialog button")].find((node) => node.textContent.trim() === "Delete").click());
  await a.lists("From B", false);
  await b.lists("From B", false);
  check("a page deleted on one device is deleted on the other", true);

  // A paired device that restarts picks up what it missed.
  await b.stop();
  await a.type("\nPick them");
  await a.shows("Pick them");
  await a.saved();
  await b.start();
  await b.open("Garden");
  await b.shows("Pick them");
  check("a restarted device catches up", true);
  check("both list the same pages, none twice",
    JSON.stringify(await a.titles()) === '["First note","Garden","Kitchen"]' &&
      JSON.stringify(await b.titles()) === '["First note","Garden","Kitchen"]',
    `${JSON.stringify(await a.titles())} / ${JSON.stringify(await b.titles())}`);
} catch (error) {
  failed += 1;
  console.log(`FAIL (exception) ${error?.stack ?? error}`);
  await a.picture("failed-a").catch(() => undefined);
  await b.picture("failed-b").catch(() => undefined);
} finally {
  await a.stop();
  await b.stop();
  a.screen?.kill();
  b.screen?.kill();
  for (const folder of folders) await rm(folder, { recursive: true, force: true });
}
console.log(failed === 0 ? "ALL PASS" : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
