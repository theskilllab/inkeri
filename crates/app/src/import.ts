// Import from an "Export everything" zip (migration).
//
// Reading the zip and deciding what to do are separate from writing: `planImport`
// only reads, so the preview is a true dry run. `applyImport` then adds what the
// plan marked `new` and nothing else. It never edits or replaces a page that is
// already there: a page whose title and folder match but whose text differs is
// kept as it is and reported, and a journal day that already exists is left
// alone. Running the same zip twice therefore adds nothing the second time.
//
// The zip is read in the webview (store and deflate entries, CRC checked), so
// the browser preview and the desktop shell behave the same and no Rust
// command is involved. The names follow `export.ts`: journal days live under
// `journal/YYYY/YYYY-MM-DD.org`, every other page is an `.org` file whose
// `#+FOLDER:` line, not its directory, carries the folder.

import type { IsoDate, PagesApi } from "./pages";

export interface ZipFile {
  path: string;
  bytes: Uint8Array;
}

/** Limits that keep a hostile or broken archive from exhausting memory. */
export const IMPORT_LIMITS = {
  entries: 20_000,
  entryBytes: 10 * 1024 * 1024,
  totalBytes: 256 * 1024 * 1024,
};

export type ImportStatus =
  /** Will be added. */
  | "new"
  /** The same text is already here (or earlier in this zip). */
  | "present"
  /** A page with the same title/folder or date exists with other text; kept as is. */
  | "differs"
  /** Not importable; `reason` says why. */
  | "skipped";

export interface ImportItem {
  path: string;
  status: ImportStatus;
  kind: "page" | "journal";
  title: string;
  journalDate: IsoDate | null;
  source: string;
  reason?: string;
}

export interface ImportPlan {
  items: ImportItem[];
  /** Zip members that are not pages at all (folders, `__MACOSX`, other files). */
  ignored: number;
  counts: Record<ImportStatus, number>;
}

export interface ImportResult {
  added: number;
  /** Planned as new, but not written because the target appeared meanwhile. */
  leftAlone: number;
  failure: string | null;
}

class ZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZipError";
  }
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
  for (const byte of bytes) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ byte) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

async function inflateRaw(data: Uint8Array, limit: number): Promise<Uint8Array> {
  if (typeof DecompressionStream === "undefined") {
    throw new ZipError("This browser cannot read compressed zip files.");
  }
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new ZipError("A file in the zip is too large.");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/** The members of a zip, in archive order. Directories are included with empty bytes. */
export async function readZip(bytes: Uint8Array): Promise<ZipFile[]> {
  const dv = view(bytes);
  let eocd = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 22 - 0xffff); at -= 1) {
    if (dv.getUint32(at, true) === 0x06054b50) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) throw new ZipError("This is not a zip file.");
  const count = dv.getUint16(eocd + 10, true);
  const centralOffset = dv.getUint32(eocd + 16, true);
  if (count === 0xffff || centralOffset === 0xffffffff) {
    throw new ZipError("Zip64 archives are not supported.");
  }
  if (count > IMPORT_LIMITS.entries) throw new ZipError("The zip has too many files.");
  const decoder = new TextDecoder("utf-8");
  const files: ZipFile[] = [];
  let total = 0;
  let at = centralOffset;
  for (let index = 0; index < count; index += 1) {
    if (at + 46 > bytes.length || dv.getUint32(at, true) !== 0x02014b50) {
      throw new ZipError("The zip index is damaged.");
    }
    const flags = dv.getUint16(at + 8, true);
    const method = dv.getUint16(at + 10, true);
    const crc = dv.getUint32(at + 16, true);
    const packed = dv.getUint32(at + 20, true);
    const size = dv.getUint32(at + 24, true);
    const nameLength = dv.getUint16(at + 28, true);
    const extraLength = dv.getUint16(at + 30, true);
    const commentLength = dv.getUint16(at + 32, true);
    const local = dv.getUint32(at + 42, true);
    const path = decoder.decode(bytes.subarray(at + 46, at + 46 + nameLength));
    at += 46 + nameLength + extraLength + commentLength;
    if (path.endsWith("/")) {
      files.push({ path, bytes: new Uint8Array(0) });
      continue;
    }
    if (flags & 1) throw new ZipError("Encrypted zip files are not supported.");
    if (size > IMPORT_LIMITS.entryBytes) {
      throw new ZipError(`“${path}” is too large to import.`);
    }
    total += size;
    if (total > IMPORT_LIMITS.totalBytes) throw new ZipError("The zip is too large to import.");
    if (local + 30 > bytes.length || dv.getUint32(local, true) !== 0x04034b50) {
      throw new ZipError("The zip index is damaged.");
    }
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    if (start + packed > bytes.length) throw new ZipError("The zip is cut short.");
    const raw = bytes.subarray(start, start + packed);
    let data: Uint8Array;
    if (method === 0) data = raw;
    else if (method === 8) data = await inflateRaw(raw, IMPORT_LIMITS.entryBytes);
    else throw new ZipError(`“${path}” uses a compression method that is not supported.`);
    if (data.byteLength !== size || crc32(data) !== crc) {
      throw new ZipError(`“${path}” is damaged (checksum mismatch).`);
    }
    files.push({ path, bytes: data });
  }
  return files;
}

const JOURNAL_PATH = /(?:^|\/)journal\/\d{4}\/(\d{4}-\d{2}-\d{2})\.org$/;

function validDate(date: string): boolean {
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

/** The page title, as `pages-memory.ts` and the Rust index derive it. */
export function titleOf(source: string): string {
  for (const line of source.split("\n")) {
    const match = /^\s*#\+title:\s*(.*)$/i.exec(line);
    if (match && match[1].trim()) return match[1].trim();
  }
  const heading = /^\*+\s+(?:[A-Z]{3,}\s+)?(.+)$/m.exec(source);
  return heading ? heading[1].trim() : "Untitled";
}

export function folderOf(source: string): string | null {
  for (const line of source.split("\n")) {
    const match = /^\s*#\+folder:\s*(.*)$/i.exec(line);
    if (match) return match[1].trim() || null;
    if (/^\*+\s/.test(line)) break;
  }
  return null;
}

const pageKey = (folder: string | null, title: string): string =>
  `${(folder ?? "").trim().toLowerCase()}\u0000${title.trim().toLowerCase()}`;

const normalise = (text: string): string => text.replace(/\r\n?/g, "\n").trimEnd();

function skipped(path: string, reason: string): ImportItem {
  return { path, status: "skipped", kind: "page", title: path, journalDate: null, source: "", reason };
}

/**
 * Reads the zip and the pages here and decides, per file, what an import would
 * do. Writes nothing.
 */
export async function planImport(api: PagesApi, files: ZipFile[]): Promise<ImportPlan> {
  const existing = await api.listPages();
  const sources = new Map<string, string[]>();
  const journals = new Map<IsoDate, string>();
  for (const row of existing) {
    const doc = await api.openPage(row.noteId);
    if (!doc) continue;
    if (row.kind === "journal" && row.journalDate) {
      journals.set(row.journalDate, doc.source);
    } else {
      const key = pageKey(row.folder, row.title);
      sources.set(key, [...(sources.get(key) ?? []), doc.source]);
    }
  }

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const items: ImportItem[] = [];
  let ignored = 0;
  for (const file of files) {
    const path = file.path.replace(/\\/g, "/");
    const base = path.split("/").pop() ?? "";
    if (
      path.endsWith("/") ||
      !/\.org$/i.test(path) ||
      path.startsWith("__MACOSX/") ||
      base.startsWith(".")
    ) {
      ignored += 1;
      continue;
    }
    if (path.split("/").includes("..") || path.startsWith("/")) {
      items.push(skipped(path, "unsafe path"));
      continue;
    }
    let text: string;
    try {
      text = decoder.decode(file.bytes);
    } catch {
      items.push(skipped(path, "not valid UTF-8 text"));
      continue;
    }
    if (text.trim() === "") {
      items.push(skipped(path, "empty file"));
      continue;
    }
    const journal = JOURNAL_PATH.exec(path);
    if (/^journal\/[^/]+\/[^/]+\.org$/i.test(path) && !journal) {
      items.push(skipped(path, "journal file without a valid date"));
      continue;
    }
    if (journal) {
      const date = journal[1];
      if (!validDate(date)) {
        items.push(skipped(path, "journal file without a valid date"));
        continue;
      }
      const there = journals.get(date);
      const status: ImportStatus =
        there === undefined ? "new" : normalise(there) === normalise(text) ? "present" : "differs";
      if (there === undefined) journals.set(date, text);
      items.push({
        path,
        status,
        kind: "journal",
        title: date,
        journalDate: date,
        source: text,
        reason: status === "differs" ? "this day already has different text; kept as it is" : undefined,
      });
      continue;
    }
    const title = titleOf(text);
    const key = pageKey(folderOf(text), title);
    const there = sources.get(key);
    let status: ImportStatus;
    if (!there) status = "new";
    else if (there.some((source) => normalise(source) === normalise(text))) status = "present";
    else status = "differs";
    if (status === "new") sources.set(key, [text]);
    items.push({
      path,
      status,
      kind: "page",
      title,
      journalDate: null,
      source: text,
      reason:
        status === "differs" ? "a page with this title and folder has different text; kept as it is" : undefined,
    });
  }
  const counts: Record<ImportStatus, number> = { new: 0, present: 0, differs: 0, skipped: 0 };
  for (const item of items) counts[item.status] += 1;
  return { items, ignored, counts };
}

/** Reads a chosen zip file and plans the import. Nothing is written. */
export async function previewImport(api: PagesApi, file: Blob): Promise<ImportPlan> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  return planImport(api, await readZip(bytes));
}

/**
 * Adds the `new` items. A journal day is checked again right before its write,
 * because `saveJournal` on an existing day is an edit and must never happen here.
 * Stops at the first error; re-running the preview skips what was already added.
 */
export async function applyImport(
  api: PagesApi,
  plan: ImportPlan,
  onProgress?: (done: number, total: number) => void,
): Promise<ImportResult> {
  const todo = plan.items.filter((item) => item.status === "new");
  const result: ImportResult = { added: 0, leftAlone: 0, failure: null };
  for (const item of todo) {
    try {
      if (item.kind === "journal" && item.journalDate) {
        if ((await api.journalPage(item.journalDate)) !== null) {
          result.leftAlone += 1;
        } else {
          await api.saveJournal(item.journalDate, item.source);
          result.added += 1;
        }
      } else {
        await api.createPage(item.source);
        result.added += 1;
      }
    } catch (error) {
      result.failure = `${item.path}: ${error instanceof Error ? error.message : String(error)}`;
      break;
    }
    onProgress?.(result.added + result.leftAlone, todo.length);
  }
  return result;
}
