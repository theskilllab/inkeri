import { isTheme, THEMES, type ThemeMode } from "./themes";

export const isTauri = "__TAURI_INTERNALS__" in window;

/** iPad and iPhone. An iPad calls itself a Mac, but no Mac has a touch screen. */
export const isIos =
  /iPad|iPhone/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
export const isMac = !isIos && /^Mac/.test(navigator.platform);

export type TextSize = "small" | "default" | "large";
export type SidebarSection = "pages" | "agenda" | "journal";
export type PaneId = "none" | "source" | "map" | "network";

export interface UiState {
  sidebarVisible: boolean;
  sections: Record<SidebarSection, boolean>;
  collapsed: Record<SidebarSection, boolean>;
  pane: PaneId;
  theme: ThemeMode;
  textSize: TextSize;
  showMetadata: boolean;
  /** Journal sidebar shows the month calendar instead of the week strip. */
  journalMonth: boolean;
  activePageId: string | null;
  selectedFolder: string | null;
  openFolders: string[];
  openFoldersInitialised: boolean;
  /** Folders made by hand: they exist without a page in them. */
  folders: string[];
  pageHistory: string[];
  historyIndex: number;
}

const STORAGE_KEY = "inkeri:ui";

interface RawUiState {
  sidebarVisible?: boolean;
  sections?: Partial<Record<SidebarSection, boolean>>;
  collapsed?: Partial<Record<SidebarSection, boolean>>;
  pane?: PaneId;
  theme?: ThemeMode;
  textSize?: TextSize;
  showMetadata?: boolean;
  journalMonth?: boolean;
  activePageId?: string | null;
  selectedFolder?: string | null;
  openFolders?: string[];
  openFoldersInitialised?: boolean;
  folders?: string[];
  pageHistory?: string[];
  historyIndex?: number;
}

function defaultCollapsed(): Record<SidebarSection, boolean> {
  const height = window.innerHeight;
  return {
    pages: false,
    agenda: height < 640,
    journal: height < 760,
  };
}

export function defaultUiState(): UiState {
  return {
    sidebarVisible: true,
    sections: { pages: true, agenda: true, journal: true },
    collapsed: defaultCollapsed(),
    pane: "none",
    theme: "system",
    textSize: "default",
    showMetadata: false,
    journalMonth: false,
    activePageId: null,
    selectedFolder: null,
    openFolders: [],
    openFoldersInitialised: false,
    folders: [],
    pageHistory: [],
    historyIndex: -1,
  };
}

function normalise(raw: RawUiState): UiState {
  const fallback = defaultUiState();
  return {
    sidebarVisible: raw.sidebarVisible ?? fallback.sidebarVisible,
    sections: {
      pages: raw.sections?.pages ?? fallback.sections.pages,
      agenda: raw.sections?.agenda ?? fallback.sections.agenda,
      journal: raw.sections?.journal ?? fallback.sections.journal,
    },
    collapsed: {
      pages: raw.collapsed?.pages ?? fallback.collapsed.pages,
      agenda: raw.collapsed?.agenda ?? fallback.collapsed.agenda,
      journal: raw.collapsed?.journal ?? fallback.collapsed.journal,
    },
    pane:
      raw.pane === "source" ||
      raw.pane === "map" ||
      raw.pane === "network" ||
      raw.pane === "none"
        ? raw.pane
        : fallback.pane,
    theme: isTheme(raw.theme) ? raw.theme : fallback.theme,
    textSize:
      raw.textSize === "small" ||
      raw.textSize === "default" ||
      raw.textSize === "large"
        ? raw.textSize
        : fallback.textSize,
    showMetadata: raw.showMetadata ?? fallback.showMetadata,
    journalMonth: raw.journalMonth ?? fallback.journalMonth,
    activePageId: raw.activePageId ?? null,
    selectedFolder: raw.selectedFolder ?? null,
    openFolders: Array.isArray(raw.openFolders)
      ? raw.openFolders.filter((folder): folder is string => typeof folder === "string")
      : [],
    openFoldersInitialised: raw.openFoldersInitialised ?? false,
    folders: Array.isArray(raw.folders)
      ? raw.folders.filter((folder): folder is string => typeof folder === "string")
      : [],
    pageHistory: Array.isArray(raw.pageHistory)
      ? raw.pageHistory.filter((pageId): pageId is string => typeof pageId === "string")
      : [],
    historyIndex:
      Number.isInteger(raw.historyIndex) && raw.historyIndex! >= -1
        ? raw.historyIndex!
        : -1,
  };
}

export async function loadUiState(): Promise<UiState> {
  try {
    let stored: string | null = null;
    if (isTauri) {
      const { invoke } = await import("@tauri-apps/api/core");
      stored = await invoke<string | null>("load_ui");
    } else {
      stored = window.localStorage.getItem(STORAGE_KEY);
    }
    if (!stored) return defaultUiState();
    return normalise(JSON.parse(stored) as RawUiState);
  } catch {
    return defaultUiState();
  }
}

export async function saveUiState(state: UiState): Promise<void> {
  const value = JSON.stringify(state);
  if (isTauri) {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("save_ui", { state: value });
    return;
  }
  window.localStorage.setItem(STORAGE_KEY, value);
}

export function resolvedTheme(mode: ThemeMode): "light" | "dark" {
  return (
    THEMES.find((theme) => theme.id === mode)?.scheme ??
    (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")
  );
}

export function applyAppearance(state: UiState): void {
  const root = document.documentElement;
  root.dataset.theme = resolvedTheme(state.theme);
  if (["system", "light", "dark"].includes(state.theme)) delete root.dataset.palette;
  else root.dataset.palette = state.theme;
  root.dataset.textSize = state.textSize;
  root.dataset.showMetadata = state.showMetadata ? "true" : "false";
}

export function watchSystemTheme(onChange: () => void): void {
  const query = window.matchMedia("(prefers-color-scheme: dark)");
  query.addEventListener("change", onChange);
}
