// The folder tree in the sidebar: what the pages' `#+FOLDER:` lines say, and the
// folders made by hand, which may be empty; `/` nests them. A folder gets its
// name in the tree itself.

import type { PageSummary } from "../pages";
import { byName, folderPath } from "../folders";
import { create } from "./dom";
import { icon } from "./icons";

interface Folder {
  name: string;
  path: string;
  folders: Map<string, Folder>;
  pages: PageSummary[];
}

/** A folder being given a name; kept while the tree is drawn again. */
export interface Naming {
  /** Where the new folder goes, or where the renamed one is. */
  parent: string;
  /** The folder being renamed; `null` for a new one. */
  path: string | null;
  value: string;
  error: string | null;
}

export interface PageTreeOptions {
  pages: PageSummary[];
  /** Folders that were made by hand. */
  folders: string[];
  naming: Naming | null;
  /** Enter, or leaving the field; may set `error` and draw again. */
  onName(refocus: boolean): void;
  onNameCancel(): void;
  onFolderMenu(path: string, anchor: HTMLElement): void;
  /** Marks for who else is on a page. */
  visitors(noteId: string): HTMLElement | null;
  activePageId: string | null;
  /** Paths of the folders that are unfolded. */
  openFolders: string[];
  selectedFolder: string;
  onFolder(path: string): void;
  onPage(noteId: string): void;
  onMenu(page: PageSummary, anchor: HTMLElement): void;
}

function build(pages: PageSummary[], folders: string[]): Folder {
  const root: Folder = { name: "", path: "", folders: new Map(), pages: [] };
  const at = (path: string | null): Folder => {
    let folder = root;
    for (const name of folderPath(path).split("/").filter(Boolean)) {
      let next = folder.folders.get(name);
      if (!next) {
        const path = folder.path ? `${folder.path}/${name}` : name;
        next = { name, path, folders: new Map(), pages: [] };
        folder.folders.set(name, next);
      }
      folder = next;
    }
    return folder;
  };
  for (const path of folders) at(path);
  for (const page of pages) at(page.folder).pages.push(page);
  return root;
}

function count(folder: Folder): number {
  let total = folder.pages.length;
  for (const child of folder.folders.values()) total += count(child);
  return total;
}

export function renderPageTree(host: HTMLElement, options: PageTreeOptions): void {
  const scroll = host.scrollTop;
  const { naming } = options;
  const before = host.querySelector<HTMLInputElement>(".folder-input");
  const caret = before && document.activeElement === before ? [before.selectionStart, before.selectionEnd] : null;
  host.replaceChildren();

  const nameField = (into: HTMLElement, level: number) => {
    if (!naming) return;
    const row = create("div", "tree-row folder-naming");
    row.style.setProperty("--level", String(level));
    const input = create("input", "folder-input");
    input.type = "text";
    input.value = naming.value;
    input.placeholder = "Folder name";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.setAttribute("aria-label", "Folder name");
    input.setAttribute("aria-invalid", naming.error ? "true" : "false");
    row.append(create("span", "tree-chevron"), icon("folder"), input);
    const problem = create("p", "folder-error", naming.error ?? "");
    problem.id = "folder-error";
    problem.setAttribute("role", "alert");
    problem.hidden = !naming.error;
    input.setAttribute("aria-describedby", problem.id);
    input.addEventListener("input", () => {
      naming.value = input.value;
      naming.error = null;
      problem.hidden = true;
      input.setAttribute("aria-invalid", "false");
    });
    input.addEventListener("keydown", (event) => {
      if (event.isComposing) return;
      if (event.key === "Enter") {
        event.preventDefault();
        options.onName(true);
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        options.onNameCancel();
      }
    });
    input.addEventListener("blur", () => {
      // Drawing the tree again, or going to another app, is not leaving it.
      setTimeout(() => {
        if (!input.isConnected || document.activeElement === input) return;
        if (input.value.trim() === "") options.onNameCancel();
        else options.onName(false);
      }, 120);
    });
    into.append(row, problem);
  };

  const draw = (folder: Folder, into: HTMLElement, level: number) => {
    if (naming && naming.path === null && naming.parent === folder.path) nameField(into, level);
    const folders = [...folder.folders.values()].sort((a, b) => byName(a.name, b.name));
    for (const child of folders) {
      const open = options.openFolders.includes(child.path);
      const total = count(child);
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
        create("span", "folder-count", String(total)),
      );
      row.addEventListener("click", () => options.onFolder(child.path));
      const more = create("button", "page-menu");
      more.type = "button";
      more.append(icon("more"));
      more.setAttribute("aria-label", `Actions for the folder ${child.name}`);
      more.setAttribute("aria-haspopup", "menu");
      more.setAttribute("aria-expanded", "false");
      more.addEventListener("click", () => options.onFolderMenu(child.path, more));
      row.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        options.onFolderMenu(child.path, more);
      });
      if (naming?.path === child.path) nameField(into, level);
      else {
        const wrap = create("div", "page-row-wrap folder-row-wrap");
        wrap.append(row, more);
        into.append(wrap);
      }
      if (!open) continue;
      const group = create("div", "tree-group");
      group.setAttribute("role", "group");
      group.setAttribute("aria-label", child.name);
      draw(child, group, level + 1);
      if (!group.hasChildNodes()) {
        const none = create("p", "folder-empty", "Empty folder");
        none.style.setProperty("--level", String(level + 1));
        group.append(none);
      }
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
      const visitors = options.visitors(page.noteId);
      if (visitors) row.append(visitors);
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
  draw(build(options.pages, options.folders), host, 0);
  host.scrollTop = scroll;
  if (caret) {
    const input = host.querySelector<HTMLInputElement>(".folder-input");
    input?.focus();
    input?.setSelectionRange(caret[0], caret[1]);
  }
}
