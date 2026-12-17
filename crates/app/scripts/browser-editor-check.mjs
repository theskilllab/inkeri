#!/usr/bin/env node
// Browser regression check for the app shell.
//
// Serves the production `dist` bundle and drives headless Chromium over the
// DevTools protocol: journal, pages, the File map and Source panes, overlay
// behaviour, export. The editor itself is covered by `doc-editor-check.mjs`
// and `doc-app-check.mjs`.
//
// Usage:
//   npm run build
//   CHROMIUM=/path/to/chromium npm run test:browser
//
// No Node dependencies beyond the standard library; `CHROMIUM` may be a path
// or a command name on PATH.

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

const DIST = fileURLToPath(new URL("../dist/", import.meta.url));
const CHROMIUM =
  process.env.CHROMIUM ??
  ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"].join(
    "|",
  );
const CHROMIUM_CANDIDATES = CHROMIUM.split("|");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".org": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
};

// The page the pane checks work on.
const PAGE = `#+TITLE: Garden plan

* Beds
Two beds along the fence.

* NEXT Order seeds :garden:
SCHEDULED: <2026-11-04 Wed> DEADLINE: <2026-11-06 Fri>
- beans
- carrots

* TODO Build the compost bin

* Notes
A link: [[https://orgmode.org][Org mode]].
`;

const failures = [];
const passes = [];

function check(name, condition, detail = "") {
  if (condition) {
    passes.push(name);
    console.log(`PASS ${name}`);
  } else {
    failures.push(`${name}${detail ? `: ${detail}` : ""}`);
    console.log(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function poll(fn, label, timeoutMs = 15000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`timed out waiting for ${label}: ${last}`);
}

function startStaticServer() {
  return new Promise((resolve, reject) => {
    const server = createServer(async (request, response) => {
      const pathname = decodeURIComponent(
        new URL(request.url ?? "/", "http://localhost").pathname,
      );
      const relative = pathname === "/" ? "index.html" : pathname.slice(1);
      const file = normalize(join(DIST, relative));
      if (!file.startsWith(DIST.endsWith(sep) ? DIST : DIST + sep)) {
        response.writeHead(403).end("forbidden");
        return;
      }
      try {
        const data = await readFile(file);
        response.writeHead(200, {
          "content-type": MIME[extname(file)] ?? "application/octet-stream",
        });
        response.end(data);
      } catch {
        response.writeHead(404).end("not found");
      }
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

async function launchChromium(url) {
  const profile = await mkdtemp(join(tmpdir(), "inkeri-browser-check-"));
  let lastError = "";
  for (const candidate of CHROMIUM_CANDIDATES) {
    const child = spawn(
      candidate,
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--no-first-run",
        "--no-default-browser-check",
        "--remote-debugging-port=0",
        `--user-data-dir=${profile}`,
        url,
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );

    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    const exited = new Promise((resolve) => child.once("exit", resolve));
    const failed = new Promise((resolve) =>
      child.once("error", (error) => {
        lastError = error.message;
        resolve(null);
      }),
    );
    const debuggerUrl = await Promise.race([
      poll(
        async () => {
          const match = stderr.match(
            /DevTools listening on (ws:\/\/[^\s]+)/,
          );
          return match?.[1] ?? null;
        },
        "Chromium DevTools endpoint",
        10000,
      ).catch((error) => {
        lastError = error.message;
        return null;
      }),
      exited.then(() => null),
      failed,
    ]);

    if (debuggerUrl) {
      return { child, profile, debuggerUrl };
    }

    child.kill("SIGKILL");
    await exited.catch(() => {});
    lastError = lastError || stderr.trim() || `${candidate} exited`;
  }
  await rm(profile, { recursive: true, force: true });
  throw new Error(
    `could not launch Chromium (${CHROMIUM_CANDIDATES.join(", ")}): ${lastError}`,
  );
}

async function connectPage(debuggerUrl) {
  const browserPort = new URL(debuggerUrl).port;
  const target = await poll(async () => {
    const response = await fetch(`http://127.0.0.1:${browserPort}/json/list`);
    if (!response.ok) return null;
    const targets = await response.json();
    return targets.find(
      (item) => item.type === "page" && item.webSocketDebuggerUrl,
    );
  }, "page target");

  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });

  let nextId = 0;
  const pending = new Map();
  socket.addEventListener("message", (message) => {
    const payload = JSON.parse(message.data);
    if (!payload.id) return;
    const pendingRequest = pending.get(payload.id);
    if (!pendingRequest) return;
    pending.delete(payload.id);
    if (payload.error) {
      pendingRequest.reject(new Error(JSON.stringify(payload.error)));
    } else {
      pendingRequest.resolve(payload.result);
    }
  });

  const send = (method, params = {}) => {
    const id = ++nextId;
    socket.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
    });
  };

  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ??
          result.exceptionDetails.text,
      );
    }
    return result.result.value;
  };

  return { socket, send, evaluate };
}

const MODIFIER = { alt: 1, ctrl: 2, meta: 4, shift: 8 };

async function press(cdp, key, keyCode, modifiers = 0, text = null) {
  const base = {
    key,
    code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
    windowsVirtualKeyCode: keyCode,
    nativeVirtualKeyCode: keyCode,
    modifiers,
  };
  await cdp.send("Input.dispatchKeyEvent", { ...base, type: "rawKeyDown" });
  if (text !== null) {
    await cdp.send("Input.dispatchKeyEvent", {
      ...base,
      type: "char",
      text,
      unmodifiedText: text,
    });
  }
  await cdp.send("Input.dispatchKeyEvent", { ...base, type: "keyUp" });
}

async function typeText(cdp, text) {
  await cdp.send("Input.insertText", { text });
}

async function main() {
  const server = await startStaticServer();
  const base = `http://127.0.0.1:${server.address().port}/`;
  const browser = await launchChromium(base);
  let cdp;

  try {
    cdp = await connectPage(browser.debuggerUrl);
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");

    await poll(
      async () => cdp.evaluate(`Boolean(document.getElementById("canonical"))`),
      "page to load",
      20000,
    );

    // Real CDP mouse click so ProseMirror places the caret inside a title.
    // The click is handled asynchronously, and a slow CI runner occasionally
    // loses it (the heading then saves as a bare "*"), so click with fresh
    // coordinates and wait for the caret, retrying before giving up.
    async function clickTitle(selector, nth = -1) {
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const photo = await cdp.evaluate(`(() => {
          const nodes = [...document.querySelectorAll("${selector}")];
          const node = ${nth < 0 ? "nodes.at(-1)" : `nodes[${nth}]`};
          if (!node) return null;
          node.scrollIntoView({ block: "center" });
          const rect = node.getBoundingClientRect();
          return {
            x: rect.x + Math.min(rect.width / 2, 200),
            y: rect.y + rect.height / 2,
          };
        })()`);
        if (!photo) throw new Error(`no element for ${selector}`);
        for (const type of ["mousePressed", "mouseReleased"]) {
          await cdp.send("Input.dispatchMouseEvent", {
            type,
            x: photo.x,
            y: photo.y,
            button: "left",
            clickCount: 1,
          });
        }
        try {
          await poll(
            () =>
              cdp.evaluate(`(() => {
                const nodes = [...document.querySelectorAll("${selector}")];
                const node = ${nth < 0 ? "nodes.at(-1)" : `nodes[${nth}]`};
                const anchor = document.getSelection()?.anchorNode;
                return Boolean(node && anchor && node.contains(anchor));
              })()`),
            `the caret to land in ${selector}`,
            5000,
            50,
          );
          return;
        } catch (error) {
          if (attempt === 3) throw error;
          console.log(
            `RETRY the caret did not land in ${selector} (attempt ${attempt})`,
          );
        }
      }
    }

    // Launch opens today's journal as an unsaved draft. No entry exists
    // yet, and opening it alone must not create a page.
    const boot = await poll(
      async () =>
        cdp.evaluate(`(() => {
          const now = new Date();
          const today = now.getFullYear() + "-" +
            String(now.getMonth() + 1).padStart(2, "0") + "-" +
            String(now.getDate()).padStart(2, "0");
          const source = document.getElementById("canonical").value;
          const pages = document.querySelectorAll(".page-row").length;
          return source.startsWith("#+TITLE: ")
            ? {
                today,
                source,
                entries: document.querySelectorAll(".journal-entry").length,
                pages,
              }
            : null;
        })()`),
      "today's journal draft to open",
      20000,
    );
    check(
      "Launch opens today's journal draft without creating a page",
      boot.source === `#+TITLE: ${boot.today}\n` && boot.entries === 0,
      JSON.stringify(boot),
    );
    check("A first launch has no pages of its own", boot.pages === 0, String(boot.pages));

    // The first edit is what makes the day's page; the deterministic id means
    // another device on the same day merges into this one.
    await clickTitle(".odoc-meta-text", 0);
    await press(cdp, "End", 35);
    await press(cdp, "Enter", 13);
    await typeText(cdp, "Morning check");
    const journalSaved = await poll(
      async () =>
        cdp.evaluate(`(() => {
          const entries = document.querySelectorAll(".journal-entry").length;
          const source = document.getElementById("canonical").value;
          return entries === 1 && source.includes("Morning check")
            ? { entries, source }
            : null;
        })()`),
      "the first edit to create the journal page",
      10000,
    );
    check(
      "The first journal edit creates one page for the day",
      journalSaved.entries === 1 && journalSaved.source.includes("Morning check"),
      JSON.stringify(journalSaved),
    );

    await cdp.evaluate(`document.getElementById("journal-mode").click()`);
    const month = await poll(
      async () =>
        cdp.evaluate(`(() => {
          const grid = document.querySelector(".month-grid");
          if (!grid) return null;
          return {
            cells: grid.querySelectorAll(".month-day:not(.month-day-blank)").length,
            label: document.querySelector(".month-title")?.textContent ?? "",
            button: document.getElementById("journal-mode").textContent,
          };
        })()`),
      "month calendar to render",
      5000,
    );
    check(
      "The Journal month calendar draws a full month",
      month.cells >= 28 && month.cells <= 31 && month.button === "Week",
      JSON.stringify(month),
    );

    // D1 regression: the browser preview only has the localStorage mirror, so
    // a reload must restore the saved day as a journal page, not as an
    // ordinary page in Pages with an empty journal draft open.
    await cdp.send("Page.reload", { ignoreCache: false });
    const journalReload = await poll(
      async () =>
        cdp.evaluate(`(() => {
          const now = new Date();
          const today = now.getFullYear() + "-" +
            String(now.getMonth() + 1).padStart(2, "0") + "-" +
            String(now.getDate()).padStart(2, "0");
          const source = document.getElementById("canonical")?.value ?? "";
          if (!source.startsWith("#+TITLE: ")) return null;
          return {
            today,
            source,
            entries: document.querySelectorAll(".journal-entry").length,
            inPages: [...document.querySelectorAll(".page-row")].some(
              (row) => row.textContent.includes(today),
            ),
          };
        })()`),
      "the saved journal day to reopen after reload",
      20000,
    );
    check(
      "Reload reopens today's saved journal and keeps it out of Pages",
      journalReload.source.includes("Morning check") &&
        journalReload.entries === 1 &&
        journalReload.inPages === false,
      JSON.stringify(journalReload),
    );

    // The note a browser without a sync service kept becomes a page again.
    await cdp.evaluate(`(() => {
      window.localStorage.setItem("inkeri:note", ${JSON.stringify(PAGE)});
      window.localStorage.removeItem("inkeri:journal");
    })()`);
    await cdp.send("Page.reload", { ignoreCache: false });
    const openedPage = await poll(
      async () =>
        cdp.evaluate(`(() => {
          const row = [...document.querySelectorAll(".page-row")].find((item) =>
            item.textContent.includes("Garden plan"),
          );
          row?.click();
          return Boolean(row);
        })()`),
      "the kept note in the page list",
      20000,
    );
    check("The note kept from the last run is a page", openedPage === true);

    const outlineState = () =>
      cdp.evaluate(`(() => ({
        blocks: document.querySelectorAll(".odoc-h").length,
        titles: [...document.querySelectorAll(".odoc-h-text")].map(
          (node) => node.textContent,
        ),
        canonical: document.getElementById("canonical").value,
        stored: window.localStorage.getItem("inkeri:note") ?? "",
      }))()`);

    await poll(
      async () => (await outlineState()).blocks === 4,
      "editor to render four headings",
      20000,
    );
    check(
      "editor renders the page's four headings",
      JSON.stringify((await outlineState()).titles.map((title) => title.trim())) ===
        JSON.stringify(["Beds", "Order seeds", "Build the compost bin", "Notes"]),
      JSON.stringify((await outlineState()).titles),
    );

    const resetPage = () =>
      cdp.evaluate(`(() => {
        const textarea = document.getElementById("canonical");
        textarea.focus();
        textarea.value = ${JSON.stringify(PAGE)};
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
        textarea.blur();
      })()`);

    // Right pane: File map and editable Source. The checks below run on a
    // fresh copy of the page and a desktop-width viewport so the pane docks.

    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await resetPage();
    await poll(
      async () => (await outlineState()).blocks === 4,
      "the page to be reset for the right-pane checks",
      10000,
    );

    const paneState = () =>
      cdp.evaluate(`(() => ({
        pane: document.getElementById("app").dataset.pane,
        dock: document.getElementById("app").dataset.dockPane,
        title: document.getElementById("pane-title").textContent,
        sourceHidden: document.getElementById("source-panel").dataset.active !== "true",
        mapHidden: document.getElementById("map-panel").dataset.active !== "true",
        sourcePressed: document.getElementById("toggle-source").getAttribute("aria-pressed"),
        mapPressed: document.getElementById("toggle-map").getAttribute("aria-pressed"),
      }))()`);

    await cdp.evaluate(`document.getElementById("toggle-map").click()`);
    await poll(async () => (await paneState()).pane === "open", "map pane to open");
    const mapState = await cdp.evaluate(`(() => ({
      ...(() => {
        const app = document.getElementById("app");
        return { pane: app.dataset.pane, dock: app.dataset.dockPane };
      })(),
      title: document.getElementById("pane-title").textContent,
      sourceHidden: document.getElementById("source-panel").dataset.active !== "true",
      mapHidden: document.getElementById("map-panel").dataset.active !== "true",
      mapPressed: document.getElementById("toggle-map").getAttribute("aria-pressed"),
      summary: document.querySelector(".map-summary")?.textContent ?? "",
      outline: [...document.querySelectorAll(".map-outline-row")].map((row) => ({
        index: row.dataset.mapIndex,
        title: row.querySelector(".map-title")?.textContent,
        tag: row.querySelector(".map-tag")?.textContent,
      })),
      deeper: document.querySelector(".map-deeper")?.textContent ?? "",
      agenda: [...document.querySelectorAll(".map-agenda-row")].map((row) => row.textContent),
      agendaDay: document.querySelector(".map-agenda-row .day-chip")?.title ?? "",
    }))()`);
    check(
      "File map panel opens from the centre bar",
      mapState.pane === "open" &&
        mapState.title === "File map" &&
        mapState.mapHidden === false &&
        mapState.sourceHidden === true &&
        mapState.mapPressed === "true",
      JSON.stringify(mapState),
    );
    check(
      "File map summary counts headings, tasks and dated headings",
      mapState.summary === "4 headings · 2 tasks (0 done) · 1 dated",
      JSON.stringify(mapState.summary),
    );
    check(
      "File map outline matches the page headings",
      JSON.stringify(mapState.outline.map((row) => row.title)) ===
        JSON.stringify([
          "Beds",
          "Order seeds",
          "Build the compost bin",
          "Notes",
        ]) &&
        JSON.stringify(mapState.outline.map((row) => row.tag)) ===
          JSON.stringify(["H1", "NEXT", "TODO", "H1"]),
      JSON.stringify(mapState.outline),
    );
    check(
      "File map has an Agenda on this page section",
      mapState.agenda.length === 1 &&
        mapState.agenda[0].startsWith("NEXTOrder seeds") &&
        mapState.agendaDay === "Wednesday 4 November 2026",
      JSON.stringify(mapState.agenda),
    );
    check(
      "File map reports deeper headings only when they are hidden",
      mapState.deeper === "",
      JSON.stringify(mapState.deeper),
    );

    await cdp.evaluate(
      `document.querySelector('.map-outline-row[data-map-index="2"]').click()`,
    );
    await poll(
      () =>
        cdp.evaluate(`(() => {
          const title = document.querySelectorAll(".odoc-h")[2]
            ?.querySelector(".odoc-h-text");
          const rect = title?.getBoundingClientRect();
          return Boolean(rect && rect.top >= 0 && rect.bottom <= window.innerHeight);
        })()`),
      "outline jump to scroll the heading into view",
      3000,
    );
    const jumpState = await cdp.evaluate(`(() => {
      const blocks = [...document.querySelectorAll(".odoc-h")];
      const selection = window.getSelection();
      const anchor =
        selection?.anchorNode instanceof Element
          ? selection.anchorNode
          : selection?.anchorNode?.parentElement ?? null;
      const block = anchor?.closest?.(".odoc-h") ?? null;
      const index = block ? blocks.indexOf(block) : -1;
      const rect = block?.querySelector(".odoc-h-text")?.getBoundingClientRect();
      return {
        editorFocused: document.activeElement?.classList.contains("odoc") ?? false,
        index,
        current: document.querySelector('.map-outline-row[aria-current="location"]')
          ?.dataset.mapIndex ?? null,
        flashing: block?.classList.contains("odoc-flash") ?? false,
        inView: rect ? rect.top >= 0 && rect.bottom <= window.innerHeight : false,
      };
    })()`);
    check(
      "Clicking the outline scrolls to and focuses the heading",
      jumpState.editorFocused &&
        jumpState.index === 2 &&
        jumpState.current === "2" &&
        jumpState.inView === true,
      JSON.stringify(jumpState),
    );
    check(
      "Clicking the outline flashes the target heading",
      jumpState.flashing === true,
      JSON.stringify(jumpState),
    );

    await cdp.evaluate(`document.getElementById("toggle-source").click()`);
    await poll(async () => (await paneState()).pane === "open", "source pane to open");
    const sourceOpened = await paneState();
    check(
      "Source panel opens from the centre bar",
      sourceOpened.title === "Source" &&
        sourceOpened.sourceHidden === false &&
        sourceOpened.mapHidden === true &&
        sourceOpened.sourcePressed === "true",
      JSON.stringify(sourceOpened),
    );

    // A Source edit applies to the editor after the idle delay, and the
    // focused textarea is never overwritten.
    await cdp.evaluate(`(() => {
      const textarea = document.getElementById("canonical");
      textarea.focus();
      textarea.value = textarea.value.replace("* Beds", "* Beds from Source");
      textarea.setSelectionRange(2, 2);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await sleep(500);
    const afterSourceEdit = await cdp.evaluate(`(() => ({
      firstTitle: document.querySelector(".odoc-h-text")?.textContent,
      source: document.getElementById("canonical").value,
      focused: document.activeElement?.id,
      diagnosticsHidden: document.getElementById("source-diagnostics").classList.contains("hidden"),
      meta: document.getElementById("source-meta").textContent,
      blocks: document.querySelectorAll(".odoc-h").length,
    }))()`);
    check(
      "A Source edit updates the editor after idle",
      afterSourceEdit.firstTitle === "Beds from Source" &&
        afterSourceEdit.blocks === 4,
      JSON.stringify(afterSourceEdit),
    );
    check(
      "The focused Source textarea is not overwritten",
      afterSourceEdit.source.includes("* Beds from Source") &&
        afterSourceEdit.focused === "canonical",
      JSON.stringify(afterSourceEdit),
    );
    check(
      "A clean Source edit leaves no parse diagnostics",
      afterSourceEdit.diagnosticsHidden === true,
      JSON.stringify(afterSourceEdit.meta),
    );

    // The reverse: an editor edit refreshes the Source text.
    await clickTitle(".odoc-h-text", 3);
    await press(cdp, "End", 35);
    await typeText(cdp, " from editor");
    await sleep(500);
    const afterEditorEdit = await cdp.evaluate(`(() => ({
      lastTitle: [...document.querySelectorAll(".odoc-h-text")].at(-1)?.textContent,
      source: document.getElementById("canonical").value,
      focused: document.activeElement?.id,
      meta: document.getElementById("source-meta").textContent,
    }))()`);
    check(
      "An editor edit refreshes the Source text after idle",
      afterEditorEdit.lastTitle === "Notes from editor" &&
        afterEditorEdit.source.includes("* Notes from editor"),
      JSON.stringify(afterEditorEdit),
    );
    check(
      "The Source pane shows a saved line count after the idle refresh",
      /·\s*saved$/.test(afterEditorEdit.meta),
      JSON.stringify(afterEditorEdit.meta),
    );

    // Emptying Source empties the page.
    await cdp.evaluate(`(() => {
      const textarea = document.getElementById("canonical");
      textarea.focus();
      textarea.value = "";
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await sleep(500);
    check(
      "An empty Source edit removes every heading from the editor",
      (await outlineState()).blocks === 0,
      JSON.stringify(await outlineState()),
    );
    await resetPage();
    await poll(
      async () => (await outlineState()).blocks === 4,
      "the page to be reset after the Source wipe check",
      10000,
    );

    // Panel state survives a reload at a width that can dock the pane.
    await cdp.evaluate(`document.getElementById("toggle-map").click()`);
    await poll(async () => (await paneState()).title === "File map", "map pane reopen");
    await cdp.send("Page.reload", { ignoreCache: false });
    await poll(
      async () => (await paneState()).pane === "open",
      "map pane after reload",
      20000,
    );
    const afterReload = await paneState();
    check(
      "Panel state survives a reload",
      afterReload.title === "File map" &&
        afterReload.mapHidden === false &&
        afterReload.dock === "true",
      JSON.stringify(afterReload),
    );

    // iPad rules: below the dock threshold the open pane is an overlay.
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1194,
      height: 820,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await sleep(100);
    const overlay = await cdp.evaluate(`(() => {
      const pane = document.getElementById("right-pane");
      const style = getComputedStyle(pane);
      return {
        dock: document.getElementById("app").dataset.dockPane,
        position: style.position,
        width: style.width,
        scrimHidden: document.getElementById("scrim").classList.contains("hidden"),
      };
    })()`);
    check(
      "iPad landscape keeps the open pane as a 440 px overlay",
      overlay.dock === "false" &&
        overlay.position === "fixed" &&
        overlay.width === "440px" &&
        overlay.scrimHidden === false,
      JSON.stringify(overlay),
    );
    const overlayTabs = await cdp.evaluate(`(() => ({
      visible: !document.getElementById("pane-tabs").classList.contains("hidden"),
      role: document.getElementById("pane-tabs").getAttribute("role"),
      selected: document.querySelector('[role="tab"][aria-selected="true"] span')?.textContent,
      tabpanel: document.getElementById("pane-content").getAttribute("role"),
      mapTabIndex: document.getElementById("tab-map").tabIndex,
      paneRole: document.getElementById("right-pane").getAttribute("role"),
      ariaModal: document.getElementById("right-pane").getAttribute("aria-modal"),
    }))()`);
    check(
      "Overlay header exposes selected roving tabs and a tabpanel",
      overlayTabs.visible &&
        overlayTabs.role === "tablist" &&
        overlayTabs.selected === "File map" &&
        overlayTabs.tabpanel === "tabpanel" &&
        overlayTabs.mapTabIndex === 0 &&
        overlayTabs.paneRole === "dialog" &&
        overlayTabs.ariaModal === "true",
      JSON.stringify(overlayTabs),
    );
    const openerFocus = await cdp.evaluate(`({
      focus: document.activeElement?.id,
      centreInert: document.querySelector(".centre").hasAttribute("inert"),
    })`);
    check(
      "Opening the overlay focuses its active tab and makes the centre inert",
      openerFocus.focus === "tab-map" && openerFocus.centreInert,
      JSON.stringify(openerFocus),
    );
    await cdp.evaluate(`document.getElementById("tab-source").click()`);
    const switchedFromHeader = await paneState();
    check(
      "Overlay header switches to Source without closing the pane",
      switchedFromHeader.pane === "open" &&
        switchedFromHeader.sourceHidden === false &&
        switchedFromHeader.mapHidden === true &&
        switchedFromHeader.sourcePressed === "true",
      JSON.stringify(switchedFromHeader),
    );
    const mapScrollReset = await cdp.evaluate(`(() => {
      const mapBody = document.getElementById("map-body");
      const spacer = document.createElement("div");
      spacer.style.height = "2000px";
      mapBody.append(spacer);
      mapBody.scrollTop = mapBody.scrollHeight;
      document.getElementById("tab-map").click();
      const result = {
        scrollTop: mapBody.scrollTop,
        ariaModal: document.getElementById("right-pane").getAttribute("aria-modal"),
      };
      spacer.remove();
      return result;
    })()`);
    check(
      "Header switch resets the incoming File map scroller",
      mapScrollReset.scrollTop === 0 && mapScrollReset.ariaModal === "true",
      JSON.stringify(mapScrollReset),
    );
    const sourceScrollReset = await cdp.evaluate(`(() => {
      const source = document.getElementById("canonical");
      source.value = "x\\n".repeat(5000);
      source.scrollTop = source.scrollHeight;
      document.getElementById("toggle-source").click();
      return source.scrollTop;
    })()`);
    check(
      "Centre-bar switch resets the incoming Source scroller",
      sourceScrollReset === 0,
      String(sourceScrollReset),
    );
    await cdp.evaluate(`document.getElementById("tab-map").click()`);
    await cdp.evaluate(`document.getElementById("tab-map").focus()`);
    await press(cdp, "ArrowLeft", 37);
    const arrowSwitch = await cdp.evaluate(`({
      selected: document.querySelector('[role="tab"][aria-selected="true"] span')?.textContent,
      focus: document.activeElement?.id,
    })`);
    check(
      "ArrowLeft activates the other pane tab",
      arrowSwitch.selected === "Source" && arrowSwitch.focus === "tab-source",
      JSON.stringify(arrowSwitch),
    );
    await cdp.evaluate(`document.getElementById("tab-source").focus()`);
    await press(cdp, "Tab", 9);
    const tabForward = await cdp.evaluate(`document.activeElement?.id`);
    await press(cdp, "Tab", 9, 8);
    const tabBackward = await cdp.evaluate(`document.activeElement?.id`);
    check(
      "Tab and Shift+Tab stay inside the overlay header and content",
      tabForward === "canonical" && tabBackward === "tab-source",
      JSON.stringify({ tabForward, tabBackward }),
    );
    await cdp.evaluate(`document.getElementById("tab-map").click()`);
    await press(cdp, "Escape", 27);
    const escapedPane = await cdp.evaluate(`({
      pane: document.getElementById("app").dataset.pane,
      focus: document.activeElement?.id,
    })`);
    check(
      "Escape closes the overlay and returns focus to its opening button",
      escapedPane.pane === "closed" && escapedPane.focus === "toggle-map",
      JSON.stringify(escapedPane),
    );
    await cdp.evaluate(`document.getElementById("toggle-source").click()`);
    const scrimOpener = await cdp.evaluate(`(() => {
      const opener = document.getElementById("toggle-source");
      opener.focus();
      const id = opener.id;
      opener.click();
      return id;
    })()`);
    await cdp.evaluate(`document.getElementById("scrim").click()`);
    const scrimClosedPane = await cdp.evaluate(`({
      pane: document.getElementById("app").dataset.pane,
      focus: document.activeElement?.id,
    })`);
    check(
      "Scrim closes the overlay and returns focus to its opening button",
      scrimClosedPane.pane === "closed" &&
        scrimClosedPane.focus === scrimOpener &&
        scrimClosedPane.focus === "toggle-source",
      JSON.stringify(scrimClosedPane),
    );
    await cdp.evaluate(`document.getElementById("toggle-map").click()`);
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await sleep(100);
    const dockedTabs = await cdp.evaluate(`({
      visible: !document.getElementById("pane-tabs").classList.contains("hidden"),
      title: document.getElementById("pane-title").textContent,
      pane: document.getElementById("app").dataset.pane,
      mapPressed: document.getElementById("toggle-map").getAttribute("aria-pressed"),
    })`);
    check(
      "Resizing to docked keeps File map and shows the title header",
      !dockedTabs.visible &&
        dockedTabs.title === "File map" &&
        dockedTabs.pane === "open" &&
        dockedTabs.mapPressed === "true",
      JSON.stringify(dockedTabs),
    );
    const dockedModal = await cdp.evaluate(
      `document.getElementById("right-pane").getAttribute("aria-modal")`,
    );
    check("Docked pane removes aria-modal", dockedModal === null, String(dockedModal));
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1194,
      height: 820,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await poll(
      () => cdp.evaluate(`document.getElementById("app").dataset.dockPane === "false"`),
      "the pane to leave the dock",
      5000,
    );
    const resizedBack = await cdp.evaluate(`({
      dock: document.getElementById("app").dataset.dockPane,
      pane: document.getElementById("app").dataset.pane,
      selected: document.querySelector('[role="tab"][aria-selected="true"] span')?.textContent,
      focus: document.activeElement?.id,
    })`);
    check(
      "Resizing back to overlay keeps File map and focuses its tab",
      resizedBack.dock === "false" &&
        resizedBack.pane === "open" &&
        resizedBack.selected === "File map" &&
        resizedBack.focus === "tab-map",
      JSON.stringify(resizedBack),
    );
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await sleep(100);

    // A page that does not parse cleanly opens in Source with diagnostics.
    await cdp.evaluate(`(() => {
      window.localStorage.setItem(
        "inkeri:note",
        "#+TITLE: Broken page\\n\\n* Heading\\n#+begin_src\\nbody without an end\\n",
      );
      window.localStorage.removeItem("inkeri:journal");
      const ui = JSON.parse(window.localStorage.getItem("inkeri:ui") ?? "{}");
      window.localStorage.setItem(
        "inkeri:ui",
        JSON.stringify({ ...ui, pane: "none" }),
      );
    })()`);
    await cdp.send("Page.reload", { ignoreCache: false });
    await poll(
      async () =>
        cdp.evaluate(`document.querySelectorAll(".page-row").length > 0`),
      "page list to load after reload",
      20000,
    );
    const openedBroken = await cdp.evaluate(`(() => {
      const row = [...document.querySelectorAll(".page-row")].find((item) =>
        item.textContent.includes("Broken page"),
      );
      row?.click();
      return Boolean(row);
    })()`);
    check("The broken page is reachable from Pages", openedBroken === true, `${openedBroken}`);
    await poll(
      async () => {
        const state = await cdp.evaluate(`(() => ({
          pane: document.getElementById("app")?.dataset.pane,
          title: document.getElementById("pane-title")?.textContent,
          diagnosticsHidden: document.getElementById("source-diagnostics")
            ?.classList.contains("hidden"),
          diagnostics: document.getElementById("source-diagnostics")?.textContent ?? "",
        }))()`);
        return state.pane === "open" ? state : null;
      },
      "broken page to open in Source",
      20000,
    );
    const broken = await cdp.evaluate(`(() => ({
      title: document.getElementById("pane-title").textContent,
      sourcePressed: document.getElementById("toggle-source").getAttribute("aria-pressed"),
      diagnosticsHidden: document.getElementById("source-diagnostics").classList.contains("hidden"),
      diagnostics: document.getElementById("source-diagnostics").textContent,
      source: document.getElementById("canonical").value,
    }))()`);
    check(
      "A page that does not parse cleanly opens in Source",
      broken.title === "Source" &&
        broken.sourcePressed === "true" &&
        broken.diagnosticsHidden === false &&
        broken.source.includes("#+begin_src"),
      JSON.stringify(broken),
    );
    check(
      "The Source diagnostics banner names the line",
      /Line 4:/.test(broken.diagnostics) && /#\+begin_src/.test(broken.diagnostics),
      JSON.stringify(broken.diagnostics),
    );

    // Backup: every page is one .org file in a local zip. The browser
    // preview builds it in memory (no network), and journal days land under
    // journal/YYYY/.
    await cdp.evaluate(`document.getElementById("journal-today").click()`);
    await clickTitle(".odoc-meta-text", 0);
    await press(cdp, "End", 35);
    await press(cdp, "Enter", 13);
    await typeText(cdp, "Export check");
    await poll(
      async () =>
        cdp.evaluate(`document.querySelectorAll(".journal-entry").length === 1`),
      "the export journal day to save",
      10000,
    );
    await cdp.evaluate(`(() => {
      window.__inkeriExport = null;
      const original = URL.createObjectURL.bind(URL);
      URL.createObjectURL = (blob) => {
        window.__inkeriExport = blob;
        return original(blob);
      };
    })()`);
    await cdp.evaluate(`document.getElementById("settings-button").click()`);
    await poll(
      async () => cdp.evaluate(`Boolean(document.querySelector(".settings-content"))`),
      "Settings to open",
      5000,
    );
    await cdp.evaluate(`document.querySelector('.settings-nav-item[data-section="backup"]').click()`);
    const exportClicked = await cdp.evaluate(`(() => {
      const button = [...document.querySelectorAll(".settings-content button")].find(
        (item) => item.textContent.includes("Export everything as .org"),
      );
      button?.click();
      return Boolean(button);
    })()`);
    check("Settings has the export everything button", exportClicked === true, `${exportClicked}`);
    const exportZip = await poll(
      async () =>
        cdp.evaluate(`(async () => {
          const blob = window.__inkeriExport;
          if (!blob) return null;
          const bytes = new Uint8Array(await blob.arrayBuffer());
          const text = new TextDecoder().decode(bytes);
          return {
            size: bytes.length,
            signature: String.fromCharCode(bytes[0], bytes[1]),
            hasJournal: text.includes("journal/"),
            hasOrg: text.includes(".org"),
          };
        })()`),
      "the export zip to be built",
      10000,
    );
    check(
      "Export everything produces a zip with journal pages as .org files",
      exportZip.signature === "PK" &&
        exportZip.size > 0 &&
        exportZip.hasJournal &&
        exportZip.hasOrg,
      JSON.stringify(exportZip),
    );
    await cdp.evaluate(`document.getElementById("settings-button").click()`);

    // At a 390 px viewport the page title must stay readable instead
    // of being squeezed out by the header controls.
    await cdp.evaluate(`(() => {
      window.localStorage.removeItem("inkeri:note");
      window.localStorage.removeItem("inkeri:journal");
      const ui = JSON.parse(window.localStorage.getItem("inkeri:ui") ?? "{}");
      window.localStorage.setItem(
        "inkeri:ui",
        JSON.stringify({ ...ui, pane: "none" }),
      );
    })()`);
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send("Page.reload", { ignoreCache: false });
    await poll(
      async () =>
        await cdp.evaluate(`(() => {
          const title = document.getElementById("breadcrumb")?.textContent ?? "";
          return title !== "" && title !== "Untitled";
        })()`),
      "the header title to render at the 390 px viewport",
      20000,
    );
    await sleep(100);
    const narrowHeader = await cdp.evaluate(`(() => {
      const title = document.getElementById("breadcrumb");
      const controls = document.querySelector(".pane-switches");
      const titleRect = title.getBoundingClientRect();
      const controlsRect = controls.getBoundingClientRect();
      const style = getComputedStyle(title);
      return {
        title: title.textContent,
        titleWidth: titleRect.width,
        titleRight: titleRect.right,
        controlsLeft: controlsRect.left,
        scrollWidth: title.scrollWidth,
        clientWidth: title.clientWidth,
        textOverflow: style.textOverflow,
      };
    })()`);
    check(
      "At 390 px the page title is not clipped by the header controls",
      narrowHeader.titleRight <= narrowHeader.controlsLeft &&
        narrowHeader.titleWidth >= 120 &&
        (narrowHeader.scrollWidth <= narrowHeader.clientWidth + 1 ||
          narrowHeader.textOverflow === "ellipsis"),
      JSON.stringify(narrowHeader),
    );
  } finally {
    try {
      cdp?.socket.close();
    } catch {}
    browser.child.kill("SIGKILL");
    try {
      await rm(browser.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {}
    await new Promise((resolve) => server.close(resolve));
  }

  console.log(
    `\n${passes.length} passed, ${failures.length} failed`,
  );
  if (failures.length > 0) {
    for (const failure of failures) console.error(`- ${failure}`);
    process.exitCode = 1;
  }
}

// Exit explicitly: orphaned Chromium helpers can keep the event loop alive and
// hang CI until the job timeout (runs 42017073229, 42022278988).
main()
  .catch((error) => {
    console.error(`browser check failed: ${error.stack ?? error}`);
    process.exitCode = 1;
  })
  .finally(() => process.exit(process.exitCode ?? 0));
