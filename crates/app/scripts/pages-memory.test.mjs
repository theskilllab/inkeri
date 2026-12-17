// Contract check for the in-memory pages adapter and the Tauri wrapper.
//   npm run test:pages
// Node strips the types of the imported .ts files; they only import types from
// each other, so no bundler is needed.

import assert from "node:assert/strict";
import test from "node:test";

import { setPageFolder } from "../src/folder.ts";
import { joinDraft } from "../src/journal-draft.ts";
import { createTauriPages } from "../src/pages-tauri.ts";
import { createMemoryPages } from "../src/pages-memory.ts";

test("an empty store answers with empties, not errors", async () => {
  const pages = createMemoryPages();
  assert.deepEqual(await pages.listPages(), []);
  assert.equal(await pages.openPage("nope"), null);
  assert.equal(await pages.journalPage("2026-11-09"), null);
  assert.deepEqual(await pages.openTodos(), []);
  assert.deepEqual(await pages.search("anything"), []);
  assert.deepEqual(await pages.resolveLink("Nothing"), { kind: "missing" });
});

test("create, rename, save and list keep the derived title in step", async () => {
  const pages = createMemoryPages();
  const alpha = await pages.createPage("#+TITLE: Alpha\n");
  assert.equal(alpha.title, "Alpha");
  const renamed = await pages.renamePage(alpha.noteId, "Gamma");
  assert.equal(renamed.title, "Gamma");
  assert.match(renamed.source, /#\+TITLE: Gamma/);
  await pages.savePage(alpha.noteId, "#+TITLE: Gamma\n\nbody words\n");
  const [row] = await pages.listPages();
  assert.equal(row.title, "Gamma");
  assert.equal(row.kind, "page");
  assert.equal((await pages.search("body"))[0].pageTitle, "Gamma");
  await assert.rejects(pages.savePage("nope", "x"));
});

test("page folder metadata is read from the org preamble", async () => {
  const pages = createMemoryPages([
    { source: "#+TITLE: Alpha\n#+FOLDER: Projects/Inkeri\n\n* Start\n" },
    { source: "#+TITLE: Beta\n#+FOLDER: projects/Research\n" },
    { source: "#+TITLE: Loose\n" },
  ]);
  const rows = await pages.listPages();
  assert.deepEqual(
    Object.fromEntries(rows.map(({ title, folder }) => [title, folder])),
    {
      Alpha: "Projects/Inkeri",
      Beta: "projects/Research",
      Loose: null,
    },
  );
});

test("a journal day exists once it is made, and making it again changes nothing", async () => {
  const pages = createMemoryPages();
  assert.equal(await pages.journalPage("2026-11-09"), null);
  const day = await pages.createJournal("2026-11-09", "#+TITLE: 2026-11-09\n");
  assert.equal((await pages.journalPage("2026-11-09")).noteId, day.noteId);
  const again = await pages.createJournal("2026-11-09", "#+TITLE: 2026-11-09\n\nmore\n");
  assert.deepEqual(again, day);
  const rows = await pages.listPages();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "journal");
  assert.equal(rows[0].journalDate, "2026-11-09");
  await assert.rejects(pages.journalPage("tomorrow"));
});

test("a draft is added to a day that turned out to exist", () => {
  const blank = "#+TITLE: 2026-11-09\n";
  const day = `${blank}* Theirs\n`;
  assert.equal(joinDraft(day, blank, blank), day);
  assert.equal(joinDraft(day, `${blank}\n`, blank), day);
  assert.equal(joinDraft(day, day, blank), day);
  assert.equal(joinDraft(day, `${blank}* Mine\n`, blank), `${day}* Mine\n`);
  assert.equal(joinDraft(`${blank}* Theirs`, `${blank}* Mine`, blank), `${day}* Mine`);
  assert.equal(joinDraft(day, "no title", blank), `${day}no title`);
});

test("agenda, open todos, backlinks and links", async () => {
  const pages = createMemoryPages();
  const alpha = await pages.createPage(
    "#+TITLE: Alpha\n\n* TODO Ship the seam :work:\nSCHEDULED: <2026-11-12 Thu>\n* DONE Old\nSCHEDULED: <2026-11-01 Sun>\n",
  );
  const beta = await pages.createPage(`#+TITLE: Beta\n\nSee [[id:${alpha.noteId}][Alpha]].\n`);

  const week = await pages.agenda({ from: "2026-11-09", to: "2026-11-15" });
  assert.equal(week.length, 1);
  assert.equal(week[0].title, "Ship the seam");
  assert.deepEqual(week[0].tags, ["work"]);
  assert.equal((await pages.agenda({ includeClosed: true })).length, 2);

  const todos = await pages.openTodos();
  assert.equal(todos.length, 1);
  assert.equal(todos[0].noteTitle, "Alpha");

  const backlinks = await pages.backlinks(alpha.noteId);
  assert.equal(backlinks.length, 1);
  assert.equal(backlinks[0].noteId, beta.noteId);
  assert.equal(backlinks[0].description, "Alpha");

  assert.deepEqual(await pages.resolveLink(`id:${alpha.noteId}`), {
    kind: "page",
    noteId: alpha.noteId,
    headingPos: null,
    ambiguous: false,
  });
  assert.deepEqual(await pages.resolveLink("alpha"), {
    kind: "page",
    noteId: alpha.noteId,
    headingPos: null,
    ambiguous: false,
  });
  assert.deepEqual(await pages.resolveLink("No such page"), { kind: "missing" });
  assert.deepEqual(await pages.resolveLink("https://example.com"), { kind: "notAPage" });
});

test("repeaters expand from today and recently done is newest first", async () => {
  const pages = createMemoryPages();
  await pages.createPage(
    "#+TITLE: Habits\n\n* TODO Water the plants\nSCHEDULED: <2026-11-02 Mon +1w>\n* DONE Old task\nCLOSED: [2026-11-08 Sun 10:00]\n* TODO Later\nDEADLINE: <2026-11-20 Fri>\n",
  );

  const upcoming = await pages.agenda({
    from: "2026-11-11",
    to: "2026-11-30",
    today: "2026-11-11",
  });
  assert.deepEqual(
    upcoming.filter((item) => item.title === "Water the plants").map((item) => item.date),
    ["2026-11-16", "2026-11-23", "2026-11-30"],
  );
  assert.ok(upcoming.some((item) => item.date === "2026-11-20"));

  const todos = await pages.openTodos(10, "2026-11-11");
  assert.equal(todos[0].title, "Water the plants");
  assert.equal(todos[0].date, "2026-11-16");
  assert.equal(todos[0].repeat, "+1w");

  const done = await pages.recentlyDone(8);
  assert.equal(done.length, 1);
  assert.equal(done[0].title, "Old task");
  assert.equal(done[0].state, "done");
  assert.equal(done[0].closedDate, "2026-11-08");
  assert.equal(done[0].closedTime, "10:00");
});

test("dates in the text are in the agenda from today on", async () => {
  const pages = createMemoryPages();
  await pages.createPage(
    "Before <2026-12-20 Sun>\n* Dentist <2026-12-18 Fri 09:30>\n* Trip\n- leave <2026-12-30 Wed>--<2027-01-02 Sat>\n* Choir\nEvery week <2026-12-03 Thu +1w>\n* Past <2026-12-01 Tue>\n* DONE Over <2026-12-19 Sat>\n",
  );
  const next = await pages.agenda({ today: "2026-12-17", collapse: true });
  assert.deepEqual(
    next.map((item) => [item.date, item.kind, item.time, item.headingPos]),
    [
      ["2026-12-17", "timestamp", null, 2],
      ["2026-12-18", "timestamp", "09:30", 0],
      ["2026-12-19", "timestamp", null, 4],
      ["2026-12-30", "timestamp", null, 1],
    ],
  );
  const days = await pages.agenda({ from: "2026-12-31", to: "2027-01-07" });
  assert.deepEqual(days.map((item) => item.date), ["2026-12-31", "2026-12-31", "2027-01-01", "2027-01-02", "2027-01-07"]);
});

test("the Tauri wrapper sends the command names and camelCase arguments the shell expects", async () => {
  const calls = [];
  const pages = createTauriPages(async (command, args) => {
    calls.push([command, args]);
    return [];
  });
  await pages.listPages();
  await pages.openPage("n1");
  await pages.journalPage("2026-11-09");
  await pages.createJournal("2026-11-09", "s");
  await pages.savePage("n1", "s");
  await pages.createPage("s");
  await pages.renamePage("n1", "t");
  await pages.deletePage("n1");
  await pages.agenda({ from: "2026-11-09" });
  await pages.openTodos();
  await pages.recentlyDone();
  await pages.search("q");
  await pages.backlinks("n1");
  await pages.resolveLink("id:x");
  assert.deepEqual(calls, [
    ["list_pages", undefined],
    ["open_page", { noteId: "n1" }],
    ["journal_page", { date: "2026-11-09" }],
    ["create_journal", { date: "2026-11-09", source: "s" }],
    ["save_page", { noteId: "n1", source: "s" }],
    ["create_page", { source: "s" }],
    ["rename_page", { noteId: "n1", title: "t" }],
    ["delete_page", { noteId: "n1" }],
    ["agenda", { query: { from: "2026-11-09" } }],
    ["open_todos", { today: null, limit: null }],
    ["recently_done", { limit: null }],
    ["search", { query: "q", limit: null }],
    ["backlinks", { noteId: "n1" }],
    ["resolve_link", { target: "id:x" }],
  ]);
});

test("moving a page edits only its folder line", () => {
  const move = setPageFolder;
  assert.equal(move("#+TITLE: A\n\ntext\n", "Work/Plans"), "#+TITLE: A\n#+FOLDER: Work/Plans\n\ntext\n");
  assert.equal(move("#+folder: Old\n#+TITLE: A\n", "New"), "#+FOLDER: New\n#+TITLE: A\n");
  assert.equal(move("#+TITLE: A\n#+FOLDER: Old\ntext", ""), "#+TITLE: A\ntext");
  assert.equal(move("#+TITLE: A\r\ntext\r\n", "B"), "#+TITLE: A\r\n#+FOLDER: B\r\ntext\r\n");
  // Not a setting: below a heading, or inside a block.
  assert.equal(move("* H\n#+FOLDER: x\n", "B"), "#+FOLDER: B\n* H\n#+FOLDER: x\n");
  assert.equal(
    move("#+begin_example\n#+FOLDER: x\n#+end_example\n", "B"),
    "#+FOLDER: B\n#+begin_example\n#+FOLDER: x\n#+end_example\n",
  );
  // A file's property drawer must stay at the very top.
  assert.equal(move(":PROPERTIES:\n:ID: 1\n:END:\ntext\n", "B"), ":PROPERTIES:\n:ID: 1\n:END:\n#+FOLDER: B\ntext\n");
});
