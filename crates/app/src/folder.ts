// The folder of a page is its `#+FOLDER:` line; moving a page edits that line.

const KEYWORD = /^\s*#\+([a-z_]+)\s*:/i;

/** `source` with its folder set to `folder`; an empty one removes the line. */
export function setPageFolder(source: string, folder: string): string {
  const name = folder.replace(/\s+/g, " ").trim();
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(/\r?\n/);
  const heading = lines.findIndex((line) => /^\*+ /.test(line));
  const end = heading < 0 ? lines.length : heading;
  let existing = -1;
  let title = -1;
  let inBlock = false;
  for (let index = 0; index < end; index += 1) {
    if (/^\s*#\+begin_/i.test(lines[index])) inBlock = true;
    else if (/^\s*#\+end_/i.test(lines[index])) inBlock = false;
    if (inBlock) continue;
    const key = KEYWORD.exec(lines[index])?.[1].toLowerCase();
    if (key === "folder" && existing < 0) existing = index;
    else if (key === "title" && title < 0) title = index;
  }
  if (!name) {
    if (existing >= 0) lines.splice(existing, 1);
  } else if (existing >= 0) {
    lines[existing] = `#+FOLDER: ${name}`;
  } else {
    lines.splice(title >= 0 ? title + 1 : afterDrawer(lines), 0, `#+FOLDER: ${name}`);
  }
  return lines.join(eol);
}

/** A file's `:PROPERTIES:` drawer only counts at the very top. */
function afterDrawer(lines: string[]): number {
  const first = lines.findIndex((line) => line.trim() !== "");
  if (first < 0 || !/^\s*:PROPERTIES:\s*$/i.test(lines[first])) return 0;
  const end = lines.findIndex((line, index) => index > first && /^\s*:END:\s*$/i.test(line));
  return end < 0 ? 0 : end + 1;
}
