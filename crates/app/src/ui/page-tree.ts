// The folder tree in the sidebar. A folder is whatever the pages'
// `#+FOLDER:` lines say, so there are no empty ones; `/` nests them.

import type { PageSummary } from "../pages";
import { create } from "./dom";
import { icon } from "./icons";

interface Folder {
  name: string;
  path: string;
  folders: Map<string, Folder>;
  pages: PageSummary[];
}

export interface PageTreeOptions {
  pages: PageSummary[];
  activePageId: string | null;
  /** Paths of the folders that are unfolded. */
  openFolders: string[];
  selectedFolder: string;
  onFolder(path: string): void;
  onPage(noteId: string): void;
  onMenu(page: PageSummary, anchor: HTMLElement): void;
}

/** `Work / Plans/` and `Work/Plans` are the same folder, as in an export. */
export function folderPath(folder: string | null | undefined): string {
  return (folder ?? "")
    .split(/[\\/]+/)
    .map((part) => part.trim())
    .filter(Boolean)
    .join("/");
}

/** Every folder that has a page in it or below it, parents included. */
export function folderPaths(pages: PageSummary[]): string[] {
  const paths = new Set<string>();
  for (const page of pages) {
    const parts = folderPath(page.folder).split("/").filter(Boolean);
    for (let end = 1; end <= parts.length; end += 1) paths.add(parts.slice(0, end).join("/"));
  }
  return [...paths].sort(byName);
}

function byName(left: string, right: string): number {
  return left.localeCompare(right, undefined, { sensitivity: "base", numeric: true });
}

function build(pages: PageSummary[]): Folder {
  const root: Folder = { name: "", path: "", folders: new Map(), pages: [] };
  for (const page of pages) {
    let folder = root;
    for (const name of folderPath(page.folder).split("/").filter(Boolean)) {
      let next = folder.folders.get(name);
      if (!next) {
        const path = folder.path ? `${folder.path}/${name}` : name;
        next = { name, path, folders: new Map(), pages: [] };
        folder.folders.set(name, next);
      }
      folder = next;
    }
    folder.pages.push(page);
  }
  return root;
}

function count(folder: Folder): number {
  let total = folder.pages.length;
  for (const child of folder.folders.values()) total += count(child);
  return total;
}

export function renderPageTree(host: HTMLElement, options: PageTreeOptions): void {
  const scroll = host.scrollTop;
  host.replaceChildren();

  const draw = (folder: Folder, into: HTMLElement, level: number) => {
    const folders = [...folder.folders.values()].sort((a, b) => byName(a.name, b.name));
    for (const child of folders) {
      const open = options.openFolders.includes(child.path);
      const row = create("button", "tree-row folder-row");
      row.type = "button";
      row.style.setProperty("--level", String(level));
      row.dataset.folder = child.path;
      row.dataset.selected = child.path === options.selectedFolder ? "true" : "false";
      row.setAttribute("aria-expanded", open ? "true" : "false");
      const chevron = create("span", "tree-chevron");
      chevron.append(icon("chev"));
      row.append(
        chevron,
        icon("folder"),
        create("span", "folder-name", child.name),
        create("span", "folder-count", String(count(child))),
      );
      row.addEventListener("click", () => options.onFolder(child.path));
      into.append(row);
      if (!open) continue;
      const group = create("div", "tree-group");
      group.setAttribute("role", "group");
      group.setAttribute("aria-label", child.name);
      draw(child, group, level + 1);
      into.append(group);
    }
    for (const page of [...folder.pages].sort((a, b) => byName(a.title, b.title))) {
      const wrap = create("div", "page-row-wrap");
      const row = create("button", "tree-row page-row");
      row.type = "button";
      row.style.setProperty("--level", String(level));
      if (page.noteId === options.activePageId) row.setAttribute("aria-current", "page");
      row.append(
        create("span", "tree-chevron"),
        icon("file"),
        create("span", "page-title", page.title),
      );
      row.addEventListener("click", () => options.onPage(page.noteId));
      const more = create("button", "page-menu");
      more.type = "button";
      more.append(icon("more"));
      more.setAttribute("aria-label", `Actions for ${page.title}`);
      more.setAttribute("aria-haspopup", "menu");
      more.setAttribute("aria-expanded", "false");
      more.addEventListener("click", () => options.onMenu(page, more));
      row.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        options.onMenu(page, more);
      });
      wrap.append(row, more);
      into.append(wrap);
    }
  };
  draw(build(options.pages), host, 0);
  host.scrollTop = scroll;
}
