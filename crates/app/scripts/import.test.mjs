// Import-from-zip checks: zip reading, the dry-run plan, idempotence, and the
// never-overwrite rule.   npm run test:import
import assert from "node:assert/strict";
import { crc32 as zlibCrc, deflateRawSync } from "node:zlib";
import test from "node:test";

import { applyImport, planImport, readZip } from "../src/import.ts";
import { createMemoryPages } from "../src/pages-memory.ts";

const enc = new TextEncoder();
const crc32 = (bytes) => zlibCrc(bytes);
const buildZip = (entries) => makeZip(entries, false);
const zipOf = async (entries) => readZip(buildZip(entries));

/** A zip like the app writes (stored) or the desktop shell writes (deflated). */
function makeZip(entries, deflate) {
  const parts = [];
  const central = [];
  let offset = 0;
  const u16 = (v) => Buffer.from([v & 255, (v >> 8) & 255]);
  const u32 = (v) => Buffer.from([v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255]);
  for (const { path, source } of entries) {
    const name = Buffer.from(path);
    const data = Buffer.from(source);
    const packed = deflate ? deflateRawSync(data) : data;
    const crc = crc32(new Uint8Array(data));
    const local = Buffer.concat([
      u32(0x04034b50), u16(20), u16(0x0800), u16(deflate ? 8 : 0), u16(0), u16(0),
      u32(crc), u32(packed.length), u32(data.length), u16(name.length), u16(0), name, packed,
    ]);
    central.push(Buffer.concat([
      u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(deflate ? 8 : 0), u16(0), u16(0),
      u32(crc), u32(packed.length), u32(data.length), u16(name.length),
      u16(0), u16(0), u16(0), u16(0), u32(0), u32(offset), name,
    ]));
    parts.push(local);
    offset += local.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.concat([
    u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length),
    u32(dir.length), u32(offset), u16(0),
  ]);
  return new Uint8Array(Buffer.concat([...parts, dir, end]));
}

test("reads stored and deflated zips and checks the checksum", async () => {
  const entries = [{ path: "a.org", source: "#+TITLE: A\n" }];
  const stored = await zipOf(entries);
  assert.equal(new TextDecoder().decode(stored[0].bytes), "#+TITLE: A\n");
  const deflated = await readZip(makeZip(entries, true));
  assert.equal(new TextDecoder().decode(deflated[0].bytes), "#+TITLE: A\n");
  const broken = buildZip(entries);
  broken[36] ^= 0xff; // flip a byte of the file text
  await assert.rejects(readZip(broken), /damaged/);
  await assert.rejects(readZip(enc.encode("not a zip at all, no index")), /not a zip/);
});

const ZIP = [
  { path: "journal/2026/2026-11-09.org", source: "#+TITLE: 2026-11-09\n\n* day one\n" },
  { path: "projects/plan.org", source: "#+TITLE: Plan\n#+FOLDER: Projects\n\nbody\n" },
  { path: "loose.org", source: "#+TITLE: Loose\n" },
  { path: "readme.txt", source: "not a page" },
  { path: "journal/undated/x.org", source: "#+TITLE: x\n" },
];

test("the preview counts pages and writes nothing", async () => {
  const api = createMemoryPages();
  const plan = await planImport(api, await zipOf(ZIP));
  assert.equal(plan.counts.new, 3);
  assert.equal(plan.counts.skipped, 1);
  assert.equal(plan.ignored, 1);
  assert.deepEqual(await api.listPages(), []);
});

test("importing is idempotent: the second run adds nothing", async () => {
  const api = createMemoryPages();
  const files = await zipOf(ZIP);
  const first = await applyImport(api, await planImport(api, files));
  assert.equal(first.added, 3);
  assert.equal((await api.listPages()).length, 3);
  const again = await planImport(api, files);
  assert.equal(again.counts.new, 0);
  assert.equal(again.counts.present, 3);
  assert.equal((await applyImport(api, again)).added, 0);
  assert.equal((await api.listPages()).length, 3);
  const day = await api.journalPage("2026-11-09");
  assert.match(day.source, /day one/);
});

test("existing text is never overwritten", async () => {
  const api = createMemoryPages([
    { source: "#+TITLE: Plan\n#+FOLDER: Projects\n\nmine, edited\n" },
    { journalDate: "2026-11-09", source: "#+TITLE: 2026-11-09\n\nmy own day\n" },
  ]);
  const plan = await planImport(api, await zipOf(ZIP));
  assert.equal(plan.counts.differs, 2);
  assert.equal(plan.counts.new, 1);
  const result = await applyImport(api, plan);
  assert.equal(result.added, 1);
  const texts = await Promise.all((await api.listPages()).map((p) => api.openPage(p.noteId)));
  assert.ok(texts.some((d) => d.source.includes("mine, edited")));
  assert.ok(!texts.some((d) => d.source.includes("\nbody\n")));
  assert.match((await api.journalPage("2026-11-09")).source, /my own day/);
});

test("a journal day that appears between preview and import is left alone", async () => {
  const api = createMemoryPages();
  const plan = await planImport(api, await zipOf([ZIP[0]]));
  assert.equal(plan.counts.new, 1);
  await api.createJournal("2026-11-09", "#+TITLE: 2026-11-09\n\ntyped meanwhile\n");
  const result = await applyImport(api, plan);
  assert.equal(result.added, 0);
  assert.equal(result.leftAlone, 1);
  assert.match((await api.journalPage("2026-11-09")).source, /typed meanwhile/);
});

test("duplicate entries in one zip collapse; same title in other folders stay apart", async () => {
  const api = createMemoryPages();
  const plan = await planImport(
    api,
    await zipOf([
      { path: "a.org", source: "#+TITLE: Same\n" },
      { path: "a-2.org", source: "#+TITLE: Same\n" },
      { path: "other/same.org", source: "#+TITLE: Same\n#+FOLDER: Other\n" },
    ]),
  );
  assert.deepEqual(plan.items.map((i) => i.status), ["new", "present", "new"]);
});

test("unsafe paths and bad text are skipped, not imported", async () => {
  const api = createMemoryPages();
  const files = await zipOf([
    { path: "../escape.org", source: "#+TITLE: Escape\n" },
    { path: "blank.org", source: "  \n" },
  ]);
  files.push({ path: "bad.org", bytes: new Uint8Array([0xff, 0xfe, 0xfd]) });
  const plan = await planImport(api, files);
  assert.equal(plan.counts.skipped, 3);
  assert.equal(plan.counts.new, 0);
});
