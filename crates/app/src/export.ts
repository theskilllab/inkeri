// Export everything as `.org` in one local zip.
//
// The pages come from the local cache, so the backup works offline and never
// waits on the network. The naming rules live here, next to the page list they
// read: `#+FOLDER:` becomes the directory and journal days go under
// `journal/YYYY/YYYY-MM-DD.org`. The desktop shell writes the archive through
// `export_to_path`; the browser preview builds the same zip in memory and
// downloads it.

import type { PageSummary, PagesApi } from "./pages";
import { isTauri } from "./ui/state";

export interface ExportEntry {
  path: string;
  source: string;
}

export interface ExportProgress {
  done: number;
  total: number;
}

export interface ExportOutcome {
  pages: number;
  /** The chosen file path on desktop, or the download name in the browser. */
  path: string;
}

/** The user closed the save panel; nothing was exported and nothing is wrong. */
export class ExportCancelled extends Error {
  constructor() {
    super("export cancelled");
    this.name = "ExportCancelled";
  }
}

const encoder = new TextEncoder();

function slug(value: string): string {
  const cleaned = value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "untitled";
}

function folderSegments(folder: string | null): string[] {
  return (folder ?? "")
    .split(/[\\/]+/)
    .map((segment) => segment.trim())
    .filter(Boolean)
    .map(slug);
}

/** The archive path for one page, before duplicate-name handling. */
export function exportPathFor(page: PageSummary): string {
  if (page.kind === "journal") {
    const date = page.journalDate ?? page.title;
    const year = /^\d{4}/.test(date) ? date.slice(0, 4) : "undated";
    return `journal/${year}/${slug(date)}.org`;
  }
  const name = `${slug(page.title)}.org`;
  const folder = folderSegments(page.folder);
  return folder.length > 0 ? `${folder.join("/")}/${name}` : name;
}

function uniquePath(path: string, used: Set<string>): string {
  if (!used.has(path)) {
    used.add(path);
    return path;
  }
  const stem = path.endsWith(".org") ? path.slice(0, -4) : path;
  let suffix = 2;
  let candidate = `${stem}-${suffix}.org`;
  while (used.has(candidate)) {
    suffix += 1;
    candidate = `${stem}-${suffix}.org`;
  }
  used.add(candidate);
  return candidate;
}

async function gatherEntries(
  api: PagesApi,
  pages: PageSummary[],
  onProgress?: (progress: ExportProgress) => void,
): Promise<ExportEntry[]> {
  const used = new Set<string>();
  const entries: ExportEntry[] = [];
  for (const page of pages) {
    const doc = await api.openPage(page.noteId);
    if (!doc) continue;
    entries.push({
      path: uniquePath(exportPathFor(page), used),
      source: doc.source,
    });
    onProgress?.({ done: entries.length, total: pages.length });
  }
  return entries;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ byte) & 0xff];
  }
  return (crc ^ 0xffffffff) >>> 0;
}

class ByteWriter {
  readonly bytes: number[] = [];

  u16(value: number): void {
    this.bytes.push(value & 0xff, (value >>> 8) & 0xff);
  }

  u32(value: number): void {
    this.bytes.push(
      value & 0xff,
      (value >>> 8) & 0xff,
      (value >>> 16) & 0xff,
      (value >>> 24) & 0xff,
    );
  }

  raw(value: Uint8Array): void {
    for (const byte of value) this.bytes.push(byte);
  }

  get length(): number {
    return this.bytes.length;
  }
}

/**
 * A store-only (uncompressed) zip. Storing keeps the browser preview free of a
 * deflate dependency; the desktop shell deflates through `inkeri-store`.
 */
export function buildZip(entries: ExportEntry[]): Uint8Array {
  const writer = new ByteWriter();
  const central: { name: Uint8Array; crc: number; size: number; offset: number }[] = [];
  for (const entry of entries) {
    const name = encoder.encode(entry.path);
    const data = encoder.encode(entry.source);
    const crc = crc32(data);
    const offset = writer.length;
    writer.u32(0x04034b50); // local file header
    writer.u16(20); // version needed
    writer.u16(0x0800); // UTF-8 names
    writer.u16(0); // stored
    writer.u16(0); // time
    writer.u16(0); // date
    writer.u32(crc);
    writer.u32(data.length);
    writer.u32(data.length);
    writer.u16(name.length);
    writer.u16(0); // extra length
    writer.raw(name);
    writer.raw(data);
    central.push({ name, crc, size: data.length, offset });
  }
  const centralStart = writer.length;
  for (const file of central) {
    writer.u32(0x02014b50); // central directory header
    writer.u16(20); // version made by
    writer.u16(20); // version needed
    writer.u16(0x0800); // UTF-8 names
    writer.u16(0); // stored
    writer.u16(0); // time
    writer.u16(0); // date
    writer.u32(file.crc);
    writer.u32(file.size);
    writer.u32(file.size);
    writer.u16(file.name.length);
    writer.u16(0); // extra length
    writer.u16(0); // comment length
    writer.u16(0); // disk start
    writer.u16(0); // internal attributes
    writer.u32(0o644 << 16); // external attributes
    writer.u32(file.offset);
    writer.raw(file.name);
  }
  const centralSize = writer.length - centralStart;
  writer.u32(0x06054b50); // end of central directory
  writer.u16(0); // disk number
  writer.u16(0); // central directory disk
  writer.u16(central.length);
  writer.u16(central.length);
  writer.u32(centralSize);
  writer.u32(centralStart);
  writer.u16(0); // comment length
  return Uint8Array.from(writer.bytes);
}

function download(bytes: Uint8Array, filename: string, type = "application/zip"): void {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  const blob = new Blob([buffer], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** `YYYY-MM-DD` in the device's local calendar, matching the journal ids. */
export function todayIso(now = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * Gathers every saved page and writes the backup. A journal draft that was
 * never edited is not a page yet and is correctly absent.
 */
export async function exportEverything(
  api: PagesApi,
  onProgress?: (progress: ExportProgress) => void,
): Promise<ExportOutcome> {
  const pages = await api.listPages();
  if (pages.length === 0) {
    throw new Error("There are no pages to export yet.");
  }
  const filename = `inkeri-${todayIso()}.zip`;
  let target: string | null = null;
  if (isTauri) {
    const { invoke } = await import("@tauri-apps/api/core");
    target = await invoke<string | null>("pick_export_path", {
      suggestedName: filename,
    });
    if (!target) throw new ExportCancelled();
  }
  const entries = await gatherEntries(api, pages, onProgress);
  if (isTauri && target) {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke<number>("export_to_path", { path: target, entries });
    return { pages: entries.length, path: target };
  }
  download(buildZip(entries), filename);
  return { pages: entries.length, path: filename };
}

/** Writes one page as an `.org` file; `null` when the save panel was closed. */
export async function exportPage(title: string, source: string): Promise<string | null> {
  const filename = `${slug(title)}.org`;
  if (!isTauri) {
    download(encoder.encode(source), filename, "text/plain");
    return filename;
  }
  const { invoke } = await import("@tauri-apps/api/core");
  const path = await invoke<string | null>("pick_export_path", { suggestedName: filename });
  if (path) await invoke("export_page", { path, source });
  return path;
}
