// The Tauri implementation of `PagesApi`: one `invoke` per command in
// `src-tauri/src/pages.rs`. Tauri maps the camelCase argument names here to
// the snake_case parameters of the Rust commands.

import type { PagesApi } from "./pages";

export type InvokeFn = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

/** The Tauri implementation. `invoke` is injected so tests can fake the bridge. */
export function createTauriPages(invoke: InvokeFn): PagesApi {
  return {
    listPages: () => invoke("list_pages"),
    openPage: (noteId) => invoke("open_page", { noteId }),
    journalPage: (date) => invoke("journal_page", { date }),
    createJournal: (date, source) => invoke("create_journal", { date, source }),
    savePage: (noteId, source) => invoke("save_page", { noteId, source }),
    createPage: (source) => invoke("create_page", { source }),
    renamePage: (noteId, title) => invoke("rename_page", { noteId, title }),
    deletePage: (noteId) => invoke("delete_page", { noteId }),
    agenda: (query = {}) => invoke("agenda", { query }),
    openTodos: (limit, today) =>
      invoke("open_todos", { today: today ?? null, limit: limit ?? null }),
    recentlyDone: (limit) => invoke("recently_done", { limit: limit ?? null }),
    search: (query, limit) => invoke("search", { query, limit: limit ?? null }),
    backlinks: (noteId) => invoke("backlinks", { noteId }),
    resolveLink: (target) => invoke("resolve_link", { target }),
  };
}
