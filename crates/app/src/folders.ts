// Folders as a whole: which there are, and what becomes of a path when one is
// renamed or deleted. A page says itself which folder it is in (`folder.ts`);
// the ones made by hand exist without a page. A path has `/` between names.

/** `Work / Plans/` and `Work/Plans` are the same folder, as in an export. */
export function folderPath(folder: string | null | undefined): string {
  return (folder ?? "")
    .split(/[\\/]+/)
    .map((part) => part.trim())
    .filter(Boolean)
    .join("/");
}

/** Every folder that has a page in it or below it, parents included. */
export function folderPaths(pages: { folder: string | null }[]): string[] {
  const paths = new Set<string>();
  for (const page of pages) {
    const parts = folderPath(page.folder).split("/").filter(Boolean);
    for (let end = 1; end <= parts.length; end += 1) paths.add(parts.slice(0, end).join("/"));
  }
  return [...paths].sort(byName);
}

export function byName(left: string, right: string): number {
  return left.localeCompare(right, undefined, { sensitivity: "base", numeric: true });
}

const same = (left: string, right: string) => left.toLocaleLowerCase() === right.toLocaleLowerCase();

export const parentOf = (path: string): string => path.split("/").slice(0, -1).join("/");
export const nameOf = (path: string): string => path.split("/").at(-1) ?? "";
export const joinPath = (parent: string, name: string): string => (parent ? `${parent}/${name}` : name);
export const isWithin = (path: string, folder: string): boolean => path === folder || path.startsWith(`${folder}/`);

/** Where `path` is once `from` is `to`, or `null` when it is not in `from`. */
export function movedPath(path: string, from: string, to: string): string | null {
  if (!isWithin(path, from)) return null;
  return folderPath(`${to}/${path.slice(from.length)}`);
}

/**
 * What is wrong with `name` for a folder in `parent`, or `null`. `renamed` is
 * the folder that gets the name; it may change only its capitals.
 */
export function nameProblem(name: string, parent: string, folders: string[], renamed?: string): string | null {
  const wanted = name.trim();
  if (!wanted) return "Give the folder a name.";
  if (/[\\/]/.test(wanted)) return "Names cannot contain slashes.";
  if (/\p{Cc}/u.test(wanted) || joinPath(parent, wanted).length > 250) return "That name cannot be used.";
  const path = joinPath(parent, wanted);
  if (folders.some((folder) => folder !== renamed && same(folder, path))) {
    return `A folder called “${wanted}” already exists here.`;
  }
  return null;
}

/** Every folder: the ones with pages, the ones made by hand, and their parents. */
export function allFolders(pages: { folder: string | null }[], made: string[]): string[] {
  return folderPaths([...pages, ...made.map((folder) => ({ folder }))]);
}

/** The folders made by hand after `from` became `to`; `null` deletes it. */
export function changedFolders(made: string[], from: string, to: string | null): { made: string[]; set: Record<string, boolean> } {
  const set: Record<string, boolean> = {};
  const after = new Set<string>();
  for (const path of made) {
    // What was in a deleted folder moves up to where that was.
    const next = movedPath(path, from, to ?? parentOf(from));
    if (next === null) {
      after.add(path);
      continue;
    }
    set[path] = false;
    if (to !== null || path !== from) after.add(next);
  }
  for (const path of after) if (!made.includes(path) || set[path] === false) set[path] = true;
  return { made: [...after].filter(Boolean), set };
}
