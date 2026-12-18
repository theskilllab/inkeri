import "./styles.css";
import "./themes.css";
import type { ListKind } from "./doc/commands";
import { createDocEditor } from "./doc/editor";
import type { DocEditor, ScheduleRequest, StampRequest, TextStyle } from "./doc/editor";
import "./doc/doc.css";
import { OrgClient } from "./org";
import { pagesApi } from "./pages";
import { joinDraft } from "./journal-draft";
import { exportEverything, exportPage, todayIso } from "./export";
import { weekdayShort } from "./dates";
import { setPageFolder } from "./folder";
import { LIVE_DEFAULT_PORT, LiveNote, spliceBetween, startPort, tauriLink, webSocketLink } from "./live";
import type { LiveLink, LiveResponse } from "./live";
import { createDevicesPanel } from "./ui/devices";
import { scanCode } from "./scan";
import { createLivePanel, type LivePanel } from "./ui/live";
import { SpaceSync, UNPAIRED, type Bound } from "./space";
import type { SaveState } from "./sync-state";
import { createSyncButton, type SyncButton } from "./ui/sync-button";
import { namesPage } from "./doc/links";
import { attachSwipes } from "./ui/swipe";
import { followWheel, wheelReport } from "./ui/wheel";
import { createVisitorsButton, visitorDots, type VisitorsButton } from "./ui/visitors";
import { EDITING_MS, HereTeller, colourOf, shortName, type Here, type Visitors } from "./here";
import { applyImport, previewImport } from "./import";
import type { AgendaItem, PageDoc, PagesApi, PageSummary } from "./pages";
import type { Diagnostic, OrgDocument } from "./types";
import { loadBridge } from "./wasm";
import type { WasmBridge } from "./wasm";
import { createAgenda, type AgendaController } from "./ui/agenda";
import { confirmDialog, dialogOpen } from "./ui/dialog";
import { create, element, lineCount } from "./ui/dom";
import { renderFileMap, setActiveHeadingRow } from "./ui/file-map";
import { fillIcons, type IconName } from "./ui/icons";
import { openMenu } from "./ui/menu";
import { loadNetwork, renderNetwork } from "./ui/network";
import { allFolders, changedFolders, folderPath, isWithin, joinPath, movedPath, nameOf, nameProblem, parentOf } from "./folders";
import { renderPageTree, type Naming } from "./ui/page-tree";
import { openPalette, type PaletteCommand } from "./ui/palette";
import { promptDialog } from "./ui/prompt";
import { attachSelectionBar, type SelectionAction } from "./ui/selection-bar";
import { initSettings, type SettingsController } from "./ui/settings";
import { attachLinkMenu, attachSlashMenu, type SlashItem } from "./ui/slash";
import {
  applyAppearance,
  isIos,
  isMac,
  isTauri,
  loadUiState,
  saveUiState,
  watchSystemTheme,
  type PaneId,
  type SidebarSection,
  type UiState,
} from "./ui/state";
import { openSchedule } from "./ui/schedule";
import { showToast } from "./ui/toast";
import { followVisibleArea } from "./ui/viewport";
import { joinTitleBar } from "./ui/window";

fillIcons();
void joinTitleBar([...document.querySelectorAll<HTMLElement>(".sidebar-toolbar, .centre-bar")]);

const app = element<HTMLDivElement>("app");
const sidebar = element<HTMLElement>("sidebar");
const centre = document.querySelector<HTMLElement>(".centre");
const editorHost = element<HTMLDivElement>("editor");
const status = element<HTMLDivElement>("status");
const breadcrumb = element<HTMLDivElement>("breadcrumb");
const canonical = element<HTMLTextAreaElement>("canonical");
const sourceMeta = element<HTMLSpanElement>("source-meta");
const sourceDiagnostics = element<HTMLDivElement>("source-diagnostics");
const sourcePanel = element<HTMLDivElement>("source-panel");
const mapPanel = element<HTMLDivElement>("map-panel");
const mapBody = element<HTMLDivElement>("map-body");
const networkPanel = element<HTMLDivElement>("network-panel");
const networkBody = element<HTMLDivElement>("network-body");
const formatBar = element<HTMLDivElement>("format-bar");
const paneTitle = element<HTMLHeadingElement>("pane-title");
const agendaList = element<HTMLDivElement>("agenda");
const agendaCount = element<HTMLSpanElement>("agenda-count");
const agendaView = element<HTMLDivElement>("agenda-view");
const agendaFullView = element<HTMLButtonElement>("agenda-full-view");
const pagesList = element<HTMLDivElement>("pages-list");
const journalList = element<HTMLDivElement>("journal");
const settingsView = element<HTMLDivElement>("settings-view");
const rightPane = element<HTMLElement>("right-pane");
const scrim = element<HTMLDivElement>("scrim");
const paneTabs = element<HTMLDivElement>("pane-tabs");
const sourceTab = element<HTMLButtonElement>("tab-source");
const mapTab = element<HTMLButtonElement>("tab-map");
const networkTab = element<HTMLButtonElement>("tab-network");
const paneContent = element<HTMLDivElement>("pane-content");
const settingsButton = element<HTMLButtonElement>("settings-button");
const sidebarToggle = element<HTMLButtonElement>("sidebar-toggle");
const phoneBack = element<HTMLButtonElement>("phone-back");
const phoneBar = element<HTMLElement>("phone-bar");
const sourceToggle = element<HTMLButtonElement>("toggle-source");
const mapToggle = element<HTMLButtonElement>("toggle-map");
const networkToggle = element<HTMLButtonElement>("toggle-network");
const sourceClose = element<HTMLButtonElement>("close-source");
const copySource = element<HTMLButtonElement>("copy-source");

type OpenPane = Exclude<PaneId, "none">;

/** The right panels, in the order of their buttons and tabs. */
const PANES: Record<
  OpenPane,
  { title: string; toggle: HTMLButtonElement; tab: HTMLButtonElement; panel: HTMLElement; scroller: HTMLElement }
> = {
  source: { title: "Source", toggle: sourceToggle, tab: sourceTab, panel: sourcePanel, scroller: canonical },
  map: { title: "File map", toggle: mapToggle, tab: mapTab, panel: mapPanel, scroller: mapBody },
  network: {
    title: "Network",
    toggle: networkToggle,
    tab: networkTab,
    panel: networkPanel,
    scroller: networkBody,
  },
};
const PANE_IDS = Object.keys(PANES) as OpenPane[];

/** Below this width one thing at a time has the whole screen. */
const PHONE_BELOW = 768;
/** Window widths below this have the sidebar over the note. */
const FLOAT_BELOW = 1024;

/** The buttons at the bottom of a phone's screen, apart from Search. */
type PhoneTab = "journal" | "pages" | "agenda";

let client: OrgClient;
let bridge: WasmBridge;
let pageEditor: DocEditor | null = null;
let pageEditorKey = "";
let detachSlash: (() => void) | null = null;
let detachSelectionBar: (() => void) | null = null;
/** Takes away the offer to make the line of a date a heading. */
let dropHeadingOffer: (() => void) | null = null;
// Live editing of the open page (see `live.ts`). `live` is how the hub is
// reached; `liveNote` exists while the open page is shared.
let live: LiveLink | null = null;
let liveNote: LiveNote | null = null;
let liveShare: { code: string; peers: number; offline: boolean; personal: boolean } | null = null;
// Pairing with the person's own devices; exists once the hub is reachable.
let space: SpaceSync | null = null;
let liveAvailable = true;
let syncButton: SyncButton | null = null;
// Who else is on which page, and telling them what is open here.
let visitorsButton: VisitorsButton | null = null;
let visitors: Visitors = {};
let hereTeller: HereTeller | null = null;
let typedAt = 0;
let typingTimer = 0;
let livePanel: LivePanel | null = null;
const devicesPanel = createDevicesPanel({
  onOpen: async () => {
    // Inside the app the hub answers this without starting the network on a
    // device that syncs nothing. A browser has to find its service first.
    if (!isTauri && !(await reachLive())) return;
    await space?.reconcile();
  },
  onOffer: offerPairing,
  onAnswer: async (device, allow) => (await reachSpace()).answer(device, allow),
  onShut: async () => space?.shut(),
  onJoin: joinPairing,
  onLeave: async () => space?.leave(),
  onRename: async (name) => (await reachSpace()).rename(name),
  onSyncNow: async () => (await reachSpace()).syncNow(),
  onOffline: async (offline) => (await reachSpace()).setOffline(offline),
  onRelay: async (address) => (await reachSpace()).setRelay(address),
  onPerson: async (name) => {
    await (await reachSpace()).introduce(name);
    // Those who are on the page now see it too.
    hereTeller?.again();
  },
  onPeerAdd: async (code) => void (await (await reachSpace()).addPeer(code)),
  scan: isTauri && isIos ? scanCode : null,
});
let source = "";
let model: OrgDocument;
let ui: UiState;
let settingsOpen = false;
let agendaOpen = false;
/** On a phone: the list the open note lies over, and whether it does. */
let phoneTab: PhoneTab = "journal";
let reading = true;
/** The sidebar is open over the note; see `sidebarFloats`. */
let sidebarOver = false;
/** The buttons of the formatting bar that make lists. */
const LISTS: Record<string, ListKind> = { bullets: "bullet", numbers: "number", checkbox: "checkbox" };
/** The least height there was, for the report in Settings. */
const smallest = { window: Infinity, seen: Infinity };
/** What the phone showed last, and that it is there already, without a move. */
let shownScreen = "";
let arrived = false;
/** A folder in the page list that is being given a name. */
let naming: Naming | null = null;
let settings: SettingsController;
let agenda: AgendaController;
let activeHeading: number | null = null;
let paneWriter: "editor" | "source" | null = null;
let paneTimer = 0;
let sourcePending = false;
let paneOpener: HTMLButtonElement | null = null;
let pageRows: PageSummary[] = [];
let activePageId: string | null = null;
let currentPage: PageDoc | null = null;
let pageHistory: string[] = [];
let historyIndex = -1;
let autoSaveTimer = 0;
let savingPage = false;
let saveAgain = false;
let journalDate: string | null = null;
let journalDraft = false;
let journalError = false;
let journalFocusDate = todayIso();
let journalMonthShown = todayIso().slice(0, 7);

// The page store. Once this device can reach the sync service, `activePages` is the same
// store wrapped so that every page made or saved is carried to the paired
// devices (see `space.ts`); `pagesClient` always goes through whichever is
// current, so code that took it early is not left with the old one.
const rawPages = pagesApi();
let activePages: PagesApi = rawPages;
const pagesClient: PagesApi = new Proxy({} as PagesApi, {
  get: (_target, key) => activePages[key as keyof PagesApi],
});

agenda = createAgenda({
  api: pagesClient,
  sidebar: agendaList,
  badge: agendaCount,
  page: agendaView,
  actions: {
    today: () => todayIso(),
    openItem: (item) => {
      const fromAgenda = agendaOpen;
      if (agendaOpen) closeAgendaView();
      void openPage(item.noteId).then(() => {
        // Back on a phone leads to the list this was chosen from.
        if (fromAgenda) phoneTab = "agenda";
        window.requestAnimationFrame(() => focusHeading(item.headingPos));
      });
    },
    setDone: (item, done) => toggleAgendaDone(item, done),
    openFullView: () => openAgendaView(),
    sidebarRoom: () => (pagesShown() ? 4 : 12),
  },
});

const PANE_IDLE_MS = 250;
const AGENDA_HISTORY = "__agenda__";

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseDay(iso: string): Date {
  const [year, month, day] = iso.split("-").map(Number);
  return new Date(year, month - 1, day);
}

function addDays(iso: string, days: number): string {
  const date = parseDay(iso);
  date.setDate(date.getDate() + days);
  return todayIso(date);
}

function startOfWeek(iso: string): string {
  const date = parseDay(iso);
  const offset = (date.getDay() + 6) % 7;
  date.setDate(date.getDate() - offset);
  return todayIso(date);
}

function journalTemplate(date: string): string {
  return `#+TITLE: ${date}\n`;
}

function journalTitle(date: string): string {
  return parseDay(date).toLocaleDateString(undefined, {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

function journalShort(date: string): string {
  return parseDay(date).toLocaleDateString(undefined, {
    weekday: "long",
    month: "short",
  });
}

function monthLabel(month: string): string {
  const [year, value] = month.split("-").map(Number);
  return new Date(year, value - 1, 1).toLocaleDateString(undefined, {
    month: "long",
    year: "numeric",
  });
}

function shiftMonth(month: string, delta: number): string {
  const [year, value] = month.split("-").map(Number);
  const date = new Date(year, value - 1 + delta, 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

function addMonths(iso: string, delta: number): string {
  const date = parseDay(iso);
  const day = date.getDate();
  const target = new Date(date.getFullYear(), date.getMonth() + delta, 1);
  const last = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  target.setDate(Math.min(day, last));
  return todayIso(target);
}

function journalEntryDates(): Set<string> {
  const dates = new Set<string>();
  for (const page of pageRows) {
    if (page.kind === "journal" && page.journalDate) dates.add(page.journalDate);
  }
  return dates;
}

/** Whether the page list takes up the sidebar's free space. */
function pagesShown(): boolean {
  return !isPhone() && ui.sections.pages && !ui.collapsed.pages;
}

async function flushCurrentPage(): Promise<boolean> {
  if (journalDraft) return saveCurrentPage();
  if (currentPage && activePageId) return saveCurrentPage();
  return true;
}

function setSaveState(
  state: "saved" | "saving" | "dirty" | "error",
  detail?: string,
): void {
  const text =
    state === "saved"
      ? "Saved"
      : state === "saving"
        ? "Saving…"
        : "Not saved";
  if (
    status.textContent === text &&
    status.dataset.state === state &&
    detail === undefined
  ) {
    return;
  }
  status.dataset.state = state;
  status.textContent = text;
  if (detail) status.title = detail;
  else if (state === "dirty") status.title = "Changes are not saved yet";
  else if (state === "saved") status.title = "";
  renderSync();
}

function pageTitle(value: string): string {
  for (const line of value.split("\n")) {
    const match = /^#\+title:\s*(.*)$/i.exec(line.trim());
    if (match && match[1].trim()) return match[1].trim();
  }
  const first = model?.headings.find((heading) => heading.title.trim());
  return first?.title.trim() || "Untitled";
}

/** On an iPad an export has no save panel: it goes to the app's own folder. */
const IOS_PLACE = isTauri && isIos ? " to Files → On My iPad → Inkeri" : "";

function revealAction(path: string): { label: string; run: () => Promise<void> } {
  return {
    label: isMac ? "Show in Finder" : "Show in folder",
    run: async () => {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("reveal_export", { path });
    },
  };
}

async function boot(): Promise<void> {
  ui = await loadUiState();
  if (ui.pane !== "none" && window.innerWidth < 1208) {
    ui.pane = "none";
  }
  applyAppearance(ui);
  watchSystemTheme(() => applyAppearance(ui));

  settings = initSettings(settingsView, {
    appearance: () => ({
      theme: ui.theme,
      textSize: ui.textSize,
      showMetadata: ui.showMetadata,
    }),
    report: () =>
      [
        `window ${window.innerWidth}x${window.innerHeight}, seen ${Math.round(window.visualViewport?.height ?? 0)}, touch points ${navigator.maxTouchPoints}`,
        `with a keyboard: window ${smallest.window}, seen ${smallest.seen}`,
        navigator.userAgent,
        wheelReport(),
      ].join("\n"),
    onCopyReport: (text) => void copyText(text, "Report copied."),
    onAppearanceChange: async (patch) => {
      ui = { ...ui, ...patch };
      applyAppearance(ui);
      renderFormatState();
      await saveUiState(ui);
    },
    onClose: () => closeSettings(),
    devices: devicesPanel,
    backup: {
      exportAll: async (onProgress) => {
        if (paneWriter !== null) flushPaneSync();
        if (!(await flushCurrentPage())) {
          throw new Error("The current page could not be saved.");
        }
        const outcome = await exportEverything(pagesClient, (progress) =>
          onProgress(progress.done, progress.total),
        );
        showToast(
          `Exported ${outcome.pages} ${outcome.pages === 1 ? "page" : "pages"}${IOS_PLACE}`,
          isTauri && !isIos ? { action: revealAction(outcome.path) } : {},
        );
        return outcome.pages;
      },
      exportPageCount: () => pageRows.length,
      importPreview: async (file) => {
        if (paneWriter !== null) flushPaneSync();
        if (!(await flushCurrentPage())) {
          throw new Error("The current page could not be saved.");
        }
        return previewImport(pagesClient, file);
      },
      importApply: async (plan, onProgress) => {
        const result = await applyImport(pagesClient, plan, onProgress);
        await refreshPages();
        if (result.added > 0) {
          showToast(`Imported ${result.added} ${result.added === 1 ? "page" : "pages"}`);
        }
        return result;
      },
    },
  });

  bindShell();
  applyLayout();

  bridge = await loadBridge();
  client = new OrgClient(bridge);
  source = keptNote();
  model = client.parse(source);
  mountEditor();
  // A paired device takes its pages from the hub before anything decides
  // the store is empty. A hub that is slow or away must not hold up the
  // start; whatever it has arrives afterwards.
  if (space) {
    await Promise.race([
      space.reconcile(),
      new Promise((resolve) => window.setTimeout(resolve, 3000)),
    ]);
  }
  await loadPagesOnBoot();
  await openTodayJournal();
  refresh();
  if (!journalError) setSaveState("saved");
  openSourceIfPageIsBroken();
}

async function loadPagesOnBoot(): Promise<void> {
  try {
    journalError = false;
    pageRows = await pagesClient.listPages();
    if (ui.activePageId && !pageRows.some((row) => row.noteId === ui.activePageId)) {
      ui.activePageId = null;
      ui.pageHistory = [];
      ui.historyIndex = -1;
      void persistUi();
    }
    // The browser preview has no durable page store: the note it kept from
    // the last run becomes one ordinary page again. Not on a paired device,
    // which gets its pages from the sync service: the copy made here on every
    // reload would be sent to the other devices as one more page each time.
    if (!isTauri && !wasPaired() && pageRows.length === 0 && source.trim() !== "") {
      await pagesClient.createPage(source);
      pageRows = await pagesClient.listPages();
    }
  } catch (error) {
    journalError = true;
    setSaveState("error", message(error));
    showToast(`Pages could not be loaded: ${message(error)}`, { kind: "error" });
  }
}

async function refreshPages(): Promise<void> {
  try {
    pageRows = await pagesClient.listPages();
    journalError = false;
    await refreshOpenPageFromStore();
    renderPages();
    renderJournal();
  } catch (error) {
    journalError = true;
    renderJournal();
    showToast(`Pages could not be refreshed: ${message(error)}`, { kind: "error" });
  }
}

/**
 * Puts a day that now has a page in the place of the draft on screen. Text
 * typed in the draft is added to it. Returns false while text is being
 * composed, which must not be interrupted.
 */
function showArrivedDay(day: PageDoc): boolean {
  if (!pageEditor || !journalDate || pageEditor.editor.view.composing) return false;
  if (paneWriter !== null) flushPaneSync();
  const text = joinDraft(day.source, source, journalTemplate(journalDate));
  // Taken now: the note may move on before the editor follows it.
  const known = space?.knownFor(day.noteId);
  currentPage = day;
  activePageId = day.noteId;
  pageEditorKey = pageKey();
  journalDraft = false;
  pageHistory = [day.noteId];
  historyIndex = 0;
  ui.activePageId = day.noteId;
  ui.pageHistory = [...pageHistory];
  ui.historyIndex = historyIndex;
  if (text !== source) {
    source = text;
    model = client.parse(source);
    pageEditor.setText(text);
  }
  if (text === day.source) setSaveState("saved");
  else scheduleAutosave();
  refresh();
  void persistUi();
  void attachLive(
    day.noteId,
    known?.text === day.source
      ? { source: day.source, own: known.version, text: day.source, version: known.version }
      : undefined,
  );
  return true;
}

async function refreshOpenPageFromStore(): Promise<void> {
  if (journalDraft && journalDate && !savingPage) {
    const date = journalDate;
    const day = await pagesClient.journalPage(date);
    if (day && journalDraft && journalDate === date && !savingPage) showArrivedDay(day);
    return;
  }
  if (
    !activePageId ||
    savingPage ||
    paneWriter !== null ||
    status.dataset.state === "dirty" ||
    source !== currentPage?.source
  ) return;
  const noteId = activePageId;
  const previous = currentPage;
  const previousSource = source;
  const refreshed = await pagesClient.openPage(noteId);
  if (
    !refreshed ||
    activePageId !== noteId ||
    currentPage !== previous ||
    source !== previousSource ||
    paneWriter !== null ||
    status.dataset.state === "dirty" ||
    refreshed.source === previousSource
  ) return;
  currentPage = refreshed;
  source = refreshed.source;
  model = client.parse(source);
  mountEditor();
  setSaveState("saved");
  refresh();
}

async function openPage(noteId: string, recordVisit = true): Promise<void> {
  if (agendaOpen) closeAgendaView();
  if (paneWriter !== null) flushPaneSync();
  if (!(await flushCurrentPage())) return;
  try {
    const opened = await pagesClient.openPage(noteId);
    if (!opened) {
      showToast("This page is no longer here.", { kind: "error" });
      await refreshPages();
      return;
    }
    currentPage = opened;
    activePageId = opened.noteId;
    source = opened.source;
    model = client.parse(source);
    // The journal day is part of what identifies the open note, so it is
    // set before the editor is mounted: an editor mounted under the previous
    // note's day would be thrown away and rebuilt on the next change.
    const row = pageRows.find((page) => page.noteId === noteId);
    journalDate = row?.kind === "journal" ? row.journalDate : null;
    journalDraft = false;
    mountEditor();
    showNote();
    if (journalDate) {
      journalFocusDate = journalDate;
      journalMonthShown = journalDate.slice(0, 7);
    }
    if (recordVisit) {
      pageHistory = pageHistory.slice(0, historyIndex + 1);
      if (pageHistory.at(-1) !== opened.noteId) {
        pageHistory.push(opened.noteId);
        historyIndex = pageHistory.length - 1;
      }
    }
    ui.activePageId = opened.noteId;
    ui.pageHistory = [...pageHistory];
    ui.historyIndex = historyIndex;
    // A journal day is in no folder; the next new page keeps the last one.
    if (row?.kind !== "journal") selectFolder(folderPath(row?.folder));
    await persistUi();
    clearPaneSync();
    setSaveState("saved");
    refresh();
    void refreshPages();
    focusEditor("start");
    openSourceIfPageIsBroken();
  } catch (error) {
    showToast(`Page could not be opened: ${message(error)}`, { kind: "error" });
  }
}

async function navigateHistory(delta: -1 | 1): Promise<void> {
  const next = historyIndex + delta;
  if (next < 0 || next >= pageHistory.length) return;
  if (!(await flushCurrentPage())) return;
  historyIndex = next;
  const entry = pageHistory[historyIndex];
  if (entry === AGENDA_HISTORY) {
    showAgendaView(false);
    return;
  }
  await openPage(entry, false);
}

async function createPage(title = ""): Promise<void> {
  if (paneWriter !== null) flushPaneSync();
  if (!(await flushCurrentPage())) return;
  try {
    const folder = newPageFolder();
    const doc = await pagesClient.createPage(
      setPageFolder(`#+TITLE: ${title.trim() || "Untitled"}\n\n`, folder),
    );
    await refreshPages();
    await openPage(doc.noteId);
    await refreshPages();
    focusEditor("start");
  } catch (error) {
    showToast(`Page could not be created: ${message(error)}`, { kind: "error" });
  }
}

/**
 * Leaves a page that is about to be removed, without saving it, and shows
 * today's journal instead.
 */
async function leavePage(noteId: string): Promise<void> {
  pageHistory = pageHistory.filter((entry) => entry !== noteId);
  historyIndex = Math.min(historyIndex, pageHistory.length - 1);
  ui.pageHistory = [...pageHistory];
  ui.historyIndex = historyIndex;
  if (activePageId !== noteId) return;
  window.clearTimeout(autoSaveTimer);
  autoSaveTimer = 0;
  clearPaneSync();
  // Its last edits are not worth sending: the note is going away.
  liveNote?.close();
  liveNote = null;
  liveShare = null;
  currentPage = null;
  activePageId = null;
  journalDraft = false;
  ui.activePageId = null;
  setSaveState("saved");
  const [wasReading, tab] = [reading, phoneTab];
  await openTodayJournal();
  // Deleting a page in a list leaves the list on screen.
  if (wasReading) return;
  reading = false;
  phoneTab = tab;
  applyLayout();
}

async function deletePage(noteId: string): Promise<void> {
  const row = pageRows.find((page) => page.noteId === noteId);
  if (!row) return;
  const everywhere = space?.isBound(noteId)
    ? " and from your other paired devices"
    : "";
  const confirmed = await confirmDialog(
    "Delete this page?",
    `"${row.title}" will be removed from this device${everywhere}. This cannot be undone.`,
    "Delete",
  );
  if (!confirmed) return;
  try {
    await leavePage(noteId);
    if (live && !space?.isBound(noteId)) {
      // A page shared only by code: stop following it. Nothing to stop is fine.
      await live.request({ op: "stop", page: noteId }).catch(() => undefined);
    }
    await pagesClient.deletePage(noteId);
    await refreshPages();
  } catch (error) {
    showToast(`Page could not be deleted: ${message(error)}`, { kind: "error" });
    await refreshPages();
  }
}

async function renamePage(noteId: string): Promise<void> {
  const row = pageRows.find((page) => page.noteId === noteId);
  if (!row) return;
  if (noteId === activePageId && paneWriter !== null) flushPaneSync();
  if (noteId === activePageId && !(await saveCurrentPage())) return;
  const answer = await promptDialog(
    "Rename page",
    [{ name: "title", label: "Title", value: row.title }],
    "Rename",
  );
  if (!answer) return;
  try {
    // The open page may have been edited on another device meanwhile.
    if (noteId === activePageId && !(await saveCurrentPage())) return;
    showStored(await pagesClient.renamePage(noteId, answer.title));
    await refreshPages();
  } catch (error) {
    showToast(`Page could not be renamed: ${message(error)}`, { kind: "error" });
  }
}

/** Shows a page that was just changed in the store, if it is the open one. */
function showStored(doc: PageDoc): void {
  if (doc.noteId !== activePageId) return;
  currentPage = doc;
  source = doc.source;
  model = client.parse(source);
  mountEditor();
  refresh();
}

async function movePage(noteId: string): Promise<void> {
  const row = pageRows.find((page) => page.noteId === noteId);
  if (!row) return;
  const answer = await promptDialog(
    "Move page",
    [
      {
        name: "folder",
        label: "Folder",
        value: folderPath(row.folder),
        placeholder: "Work/Plans, or empty for none",
        suggestions: folders(),
        optional: true,
      },
    ],
    "Move",
  );
  if (!answer) return;
  try {
    const folder = folderPath(answer.folder);
    if (!(await putInFolder(noteId, folder))) return;
    selectFolder(folder);
    await refreshPages();
  } catch (error) {
    showToast(`Page could not be moved: ${message(error)}`, { kind: "error" });
  }
}

/** Writes the folder into the page. False when the page could not be saved. */
async function putInFolder(noteId: string, folder: string): Promise<boolean> {
  if (noteId === activePageId) {
    if (paneWriter !== null) flushPaneSync();
    if (!(await saveCurrentPage())) return false;
  }
  const before = await pagesClient.openPage(noteId);
  if (!before) return false;
  showStored(await pagesClient.savePage(noteId, setPageFolder(before.source, folder)));
  return true;
}

function folders(): string[] {
  return allFolders(
    pageRows.filter((page) => page.kind === "page"),
    ui.folders,
  );
}

/** Where a new page goes: the selected folder, as long as it exists. */
function newPageFolder(): string {
  const folder = ui.selectedFolder ?? "";
  return folders().includes(folder) ? folder : "";
}

/** Shows a field in the page list for the name of a folder. */
function nameFolder(parent: string, path: string | null = null): void {
  naming = { parent, path, value: path ? nameOf(path) : "", error: null };
  if (settingsOpen) closeSettings();
  if (isPhone()) showPhoneTab("pages");
  else if (sidebarFloats()) floatSidebar(true);
  else ui.sidebarVisible = true;
  ui.sections.pages = true;
  ui.collapsed.pages = false;
  if (parent) selectFolder(parent);
  applySectionState();
  applyLayout();
  renderPages();
  focusFolderName();
}

function focusFolderName(): void {
  const input = pagesList.querySelector<HTMLInputElement>(".folder-input");
  input?.focus();
  input?.select();
  input?.scrollIntoView({ block: "nearest" });
}

function focusFolder(path: string): void {
  pagesList.querySelector<HTMLElement>(`[data-folder="${CSS.escape(path)}"]`)?.focus();
}

async function finishNaming(refocus: boolean): Promise<void> {
  const asked = naming;
  if (!asked) return;
  const name = asked.value.trim().replace(/\s+/g, " ");
  const path = joinPath(asked.parent, name);
  if (path !== asked.path) {
    asked.error = nameProblem(name, asked.parent, folders(), asked.path ?? undefined);
    if (asked.error) {
      renderPages();
      if (refocus) focusFolderName();
      return;
    }
  }
  naming = null;
  if (asked.path === null) {
    ui.folders = [...ui.folders, path];
    selectFolder(path);
    void persistUi();
    void space?.setFolders({ [path]: true });
  } else if (path !== asked.path) {
    await changeFolder(asked.path, path);
  }
  renderPages();
  if (refocus) focusFolder(path);
}

/** Renames a folder, or deletes it when `to` is null: its pages move up. */
async function changeFolder(from: string, to: string | null): Promise<void> {
  const target = to ?? parentOf(from);
  const moving = pageRows.filter((page) => page.kind === "page" && isWithin(folderPath(page.folder), from));
  let failed = 0;
  for (const page of moving) {
    try {
      if (!(await putInFolder(page.noteId, movedPath(folderPath(page.folder), from, target) ?? ""))) failed += 1;
    } catch {
      failed += 1;
    }
  }
  const { made, set } = changedFolders(ui.folders, from, to);
  ui.folders = made;
  ui.openFolders = [...new Set(ui.openFolders.map((path) => movedPath(path, from, target) ?? path))].filter(Boolean);
  ui.selectedFolder = movedPath(ui.selectedFolder ?? "", from, target) ?? ui.selectedFolder;
  void persistUi();
  void space?.setFolders(set);
  await refreshPages();
  if (failed > 0) {
    showToast(`${failed} of ${moving.length} pages could not be moved and are still in “${nameOf(from)}”.`, { kind: "error" });
  }
}

async function deleteFolder(path: string): Promise<void> {
  const inside = pageRows.filter((page) => page.kind === "page" && isWithin(folderPath(page.folder), path)).length;
  const parent = parentOf(path);
  const place = parent ? `“${nameOf(parent)}”` : "the top level";
  const confirmed = await confirmDialog(
    `Delete “${nameOf(path)}”?`,
    inside === 0
      ? "There are no pages in this folder."
      : `${inside} ${inside === 1 ? "page" : "pages"} inside will move to ${place}. No pages are deleted.`,
    "Delete folder",
  );
  if (confirmed) await changeFolder(path, null);
}

function openFolderMenu(path: string, anchor: HTMLElement): void {
  openMenu(anchor, `Actions for the folder ${nameOf(path)}`, [
    {
      label: "New page here",
      icon: "plus",
      run: () => {
        selectFolder(path);
        if (settingsOpen) closeSettings();
        if (agendaOpen) closeAgendaView();
        void createPage();
      },
    },
    { label: "New folder here", icon: "folderplus", run: () => nameFolder(path) },
    { label: "Rename", icon: "pencil", run: () => nameFolder(parentOf(path), path) },
    { label: "Delete folder", icon: "trash", danger: true, run: () => void deleteFolder(path) },
  ]);
}

/** Selects a folder and unfolds it and everything above it. */
function selectFolder(path: string): void {
  ui.selectedFolder = path;
  const parts = path.split("/").filter(Boolean);
  ui.openFolders = [
    ...new Set([...ui.openFolders, ...parts.map((_, index) => parts.slice(0, index + 1).join("/"))]),
  ];
}

/** Saves one page as an `.org` file of its own. */
async function downloadPage(): Promise<void> {
  if (paneWriter !== null) flushPaneSync();
  try {
    const path = await exportPage(breadcrumbTitle(), source);
    if (!path) return;
    showToast(`Saved the page${IOS_PLACE}`, isTauri && !isIos ? { action: revealAction(path) } : {});
  } catch (error) {
    showToast(`The page could not be saved as a file: ${message(error)}`, { kind: "error" });
  }
}

async function importCurrentNote(): Promise<void> {
  if (paneWriter !== null) flushPaneSync();
  const picker = element<HTMLInputElement>("page-import-file");
  picker.value = "";
  picker.click();
}

async function importLocalNote(file: File): Promise<void> {
  try {
    if (!(await flushCurrentPage())) return;
    const importedSource = await file.text();
    if (!importedSource.trim()) {
      showToast("The selected note is empty.", { kind: "error" });
      return;
    }
    const doc = await pagesClient.createPage(importedSource);
    await refreshPages();
    await openPage(doc.noteId);
    showToast(`Imported ${file.name} as a separate page.`);
  } catch (error) {
    showToast(`Note could not be imported: ${message(error)}`, { kind: "error" });
  }
}

async function saveCurrentPage(): Promise<boolean> {
  if (currentPage?.noteId === activePageId && source === currentPage.source) {
    if (paneWriter === null) setSaveState("saved");
    return true;
  }
  if (journalDraft && journalDate) {
    // Opening a day alone creates nothing: its page is made on the first edit.
    // Paired devices match days by date, so each may make its own.
    if (source === journalTemplate(journalDate)) {
      setSaveState("saved");
      return true;
    }
    if (savingPage) {
      saveAgain = true;
      return false;
    }
    const date = journalDate;
    const value = source;
    savingPage = true;
    window.clearTimeout(autoSaveTimer);
    autoSaveTimer = 0;
    try {
      const day = await pagesClient.createJournal(date, value);
      if (day.source !== value) {
        // The day was made meanwhile, by another device or an import.
        savingPage = false;
        if (!showArrivedDay(day)) {
          saveAgain = true;
          return false;
        }
        return await saveCurrentPage();
      }
      currentPage = day;
      activePageId = currentPage.noteId;
      // Still the same note: the draft just received its id.
      if (pageEditor && journalDate === date) pageEditorKey = pageKey();
      journalDraft = false;
      pageHistory = [currentPage.noteId];
      historyIndex = 0;
      ui.activePageId = currentPage.noteId;
      ui.pageHistory = [...pageHistory];
      ui.historyIndex = historyIndex;
      writeBrowserNote(value, date);
      if (journalDate === date && source === value) setSaveState("saved");
      pageRows = await pagesClient.listPages();
      renderPages();
      renderJournal();
      // The draft only enters the local index now, so an agenda refresh before
      // this save would miss today's rows. Reload both agenda views here.
      await agenda.refresh();
      await persistUi();
      if (journalDate === date && source !== value) saveAgain = true;
      return true;
    } catch (error) {
      setSaveState("error", `Journal save failed: ${message(error)}`);
      showToast(`Journal save failed: ${message(error)}`, { kind: "error" });
      return false;
    } finally {
      savingPage = false;
      if (saveAgain) {
        saveAgain = false;
        scheduleAutosave();
      }
    }
  }
  if (!activePageId || savingPage) {
    if (savingPage) saveAgain = true;
    return !savingPage;
  }
  const noteId = activePageId;
  const value = source;
  savingPage = true;
  window.clearTimeout(autoSaveTimer);
  autoSaveTimer = 0;
  try {
    currentPage = await pagesClient.savePage(noteId, value);
    // A browser on its own has no durable page store: keep this one page, so
    // a reload still opens it.
    writeBrowserNote(value, null);
    if (activePageId === noteId && source === value) {
      setSaveState("saved");
      pageRows = await pagesClient.listPages();
      renderPages();
    }
    // Keep the sidebar in step with the saved source, including the 450 ms
    // autosave that lands after the edit-time refresh.
    void agenda.refresh();
    if (activePageId === noteId && source !== value) saveAgain = true;
    return true;
  } catch (error) {
    setSaveState("error", `Page save failed: ${message(error)}`);
    showToast(`Page save failed: ${message(error)}`, { kind: "error" });
    return false;
  } finally {
    savingPage = false;
    if (saveAgain) {
      saveAgain = false;
      scheduleAutosave();
    }
  }
}

function scheduleAutosave(): void {
  if (!activePageId && !journalDraft) return;
  window.clearTimeout(autoSaveTimer);
  setSaveState("dirty");
  autoSaveTimer = window.setTimeout(() => {
    void saveCurrentPage();
  }, 450);
}

function focusEditor(where?: "start"): void {
  pageEditor?.focus(where);
}

/** Identifies the open note for the continuous editor. */
function pageKey(): string {
  return `${activePageId ?? ""}|${journalDate ?? ""}`;
}

/**
 * Mounts the continuous editor on `source`. The same note keeps its editor
 * (and with it the caret, folds and undo history) and only takes the new
 * text; a different note gets a fresh one.
 */
function mountPageEditor(): void {
  const key = pageKey();
  if (pageEditor && pageEditorKey === key) {
    pageEditor.setText(source);
    // A change that did not come from typing (the source panel, a
    // schedule) is still an edit to a shared page.
    noteTyping();
    liveNote?.touch();
    return;
  }
  detachLive();
  detachSlash?.();
  detachSelectionBar?.();
  dropHeadingOffer?.();
  pageEditor?.destroy();
  editorHost.replaceChildren();
  pageEditorKey = key;
  pageEditor = createDocEditor(editorHost, bridge, source, {
    currentKeywords: () => model.todoKeywords,
    today: todayIso,
    onChange: onPageEdited,
    onHeading: (index) => setActiveHeading(index),
    onSchedule: schedulePageHeading,
    onStamp: askForOtherDate,
    onOpenLink: (target) => void openLink(target),
    onNewLinks: (targets) => void makeLinkedPages(targets),
    onCopyBlock: (text) => void copyText(text, "Code copied."),
  });
  const slash = attachSlashMenu(pageEditor.editor, slashItems(pageEditor));
  const links = attachLinkMenu(
    pageEditor.editor,
    () => pageRows.filter((row) => row.noteId !== activePageId).map((row) => row.title),
    (title) => pageEditor?.insertLink(title, ""),
  );
  detachSlash = () => {
    slash();
    links();
  };
  detachSelectionBar = attachSelectionBar(
    pageEditor.editor,
    element("editor-region"),
    selectionActions(pageEditor),
  );
  pageEditor.editor.on("transaction", renderFormatState);
  pageEditor.editor.on("selectionUpdate", () => {
    // Moving about while editing is part of it; reading with the caret is not.
    if (Date.now() - typedAt < EDITING_MS) noteTyping();
    hereTeller?.poke();
  });
  pageEditor.editor.on("focus", () => hereTeller?.poke());
  pageEditor.editor.on("blur", () => hereTeller?.poke());
  activeHeading = null;
  void attachLive();
}

const LIVE_PORT_KEY = "inkeri:live-port";
const PAIRED_KEY = "inkeri:paired";

/** Whether this browser was paired when it last heard from the service. */
function wasPaired(): boolean {
  if (space?.info.paired) return true;
  try {
    return window.localStorage.getItem(PAIRED_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * How this copy of the app reaches the hub, if it has one. The desktop app
 * always does. A browser tries the port `startPort` picks; a service that
 * is not running just leaves the app as it is without one.
 */
function knownLiveLink(): LiveLink | null {
  if (isTauri) return tauriLink();
  let remembered: string | null = null;
  try {
    remembered = window.localStorage.getItem(LIVE_PORT_KEY);
  } catch {
    // Storage can be unavailable; the panel still works.
  }
  const port = startPort({
    search: window.location.search,
    hostname: window.location.hostname,
    remembered,
    automated: navigator.webdriver === true,
  });
  return port ? webSocketLink(`ws://127.0.0.1:${port}`) : null;
}

function useLiveLink(link: LiveLink): void {
  live = link;
  hereTeller = new HereTeller(link, whatIsOpen);
  void askVisitors();
  link.onEvent((event) => {
    if (event.event === "here") setVisitors((event.pages as Visitors | undefined) ?? {});
    else if (event.event === "closed") setVisitors({});
    else if (event.event === "peers" && event.page === liveNote?.page && liveShare) {
      liveShare = { ...liveShare, peers: event.peers ?? 0 };
      hereTeller?.poke();
      renderLive();
    } else if (event.event === "pair-ask" && event.device) {
      devicesPanel.asked({
        device: event.device,
        name: event.name ?? "",
        number: event.number ?? "",
      });
    } else if (event.event === "pair-gone") {
      devicesPanel.asked(null);
    } else if (event.event === "changed" && !liveNote && event.page === activePageId) {
      // A joined page whose text had not arrived when it was opened.
      void attachLive();
    }
  });
  space = new SpaceSync(link, rawPages, {
    isOpen: (page) => page === activePageId && pageEditor !== null,
    followedVersion: (page, text) => (liveNote?.page === page ? liveNote.versionOf(text) : undefined),
    onPagesChanged: () => {
      void refreshPages();
      void attachLive();
    },
    onBound: (page, bound) => void attachLive(page, bound),
    onGone: leavePage,
    onInfo: (info) => {
      // Paired by an earlier version, which had no names.
      if (info.paired && info.devices > 0 && info.name === null) {
        void space?.rename(defaultDeviceName()).catch(() => undefined);
      }
      if (!isTauri) {
        try {
          if (info.paired) window.localStorage.setItem(PAIRED_KEY, "1");
          else window.localStorage.removeItem(PAIRED_KEY);
        } catch {
          // Not remembered: the kept note may be added as a page once more.
        }
      }
      renderLive();
    },
    journalSeed: journalTemplate,
    folders: () => ui.folders,
    onFolders: (paths) => {
      ui.folders = paths;
      void persistUi();
      renderPages();
    },
  });
  activePages = space.wrap();
}

/** Makes sure the hub answers; in a browser this is the first contact. */
async function reachLive(): Promise<LiveLink | null> {
  const candidate =
    live ?? (isTauri ? tauriLink() : webSocketLink(`ws://127.0.0.1:${LIVE_DEFAULT_PORT}`));
  try {
    const info = await candidate.request({ op: "info" });
    if (!info.ok) throw new Error(info.error);
  } catch {
    liveAvailable = false;
    renderLive();
    return null;
  }
  liveAvailable = true;
  if (!live) {
    useLiveLink(candidate);
    if (!isTauri) {
      try {
        window.localStorage.setItem(LIVE_PORT_KEY, LIVE_DEFAULT_PORT);
      } catch {
        // Not remembered; the panel reaches the service again next time.
      }
    }
  }
  return live;
}

function renderLive(): void {
  const info = space?.info;
  livePanel?.render({
    available: liveAvailable,
    hasPage: activePageId !== null,
    journal: journalDate !== null,
    share: liveShare,
  });
  devicesPanel.render({
    available: liveAvailable,
    name: info?.name ?? defaultDeviceName(),
    space: info ?? UNPAIRED,
  });
  renderSync();
}

/** How long one's own relay may take to answer before that is worth a word. */
const RELAY_PATIENCE_MS = 8000;
let relayLost = false;
let relayTimer = 0;
let lastSynced: Date | null = null;

function renderSync(): void {
  const info = space?.info ?? UNPAIRED;
  const { sync } = info;
  if (sync.relay.own === null || sync.relay.connected || sync.offline) {
    window.clearTimeout(relayTimer);
    relayTimer = 0;
    relayLost = false;
  } else if (!relayTimer) {
    relayTimer = window.setTimeout(() => {
      relayLost = true;
      renderSync();
    }, RELAY_PATIENCE_MS);
  }
  const save = (status.dataset.state as SaveState | undefined) ?? "saved";
  if (save === "saved" && info.reachable && sync.reach > 0 && sync.waiting === 0) lastSynced = new Date();
  syncButton?.render({
    save,
    saveDetail: status.title,
    space: info,
    shared: liveShare !== null && !liveShare.personal,
    relayLost,
    lastSynced,
  });
}

/** The open page stops being followed; its last edits are sent first. */
function detachLive(): void {
  if (liveNote && pageEditor) void liveNote.finish(pageEditor.getText());
  liveNote = null;
  liveShare = null;
  typedAt = 0;
  hereTeller?.poke();
  renderLive();
  renderVisitors();
}

/** What this device tells the others about itself; see `HereTeller`. */
function whatIsOpen(): Here | null | undefined {
  // With nobody connected there is nobody to tell.
  if (!liveNote || !pageEditor || document.hidden || !liveShare?.peers) return null;
  const version = liveNote.versionOf(pageEditor.getText());
  // Told when what was typed has been sent.
  if (version === null) return undefined;
  const editing = Date.now() - typedAt < EDITING_MS;
  // Others see where this person types, and what is selected, but not where
  // a caret was left while reading.
  const place = pageEditor.editor.isFocused ? pageEditor.selectionOffsets() : null;
  const selects = place !== null && place.anchor !== place.head;
  const at = place && (editing || selects) ? place.head : null;
  return { page: liveNote.page, version, at, anchor: selects ? place.anchor : null, editing };
}

/** The person typed: others see that for a while. */
function noteTyping(): void {
  typedAt = Date.now();
  window.clearTimeout(typingTimer);
  typingTimer = window.setTimeout(() => hereTeller?.poke(), EDITING_MS + 50);
}

async function askVisitors(): Promise<void> {
  try {
    const answer = await live?.request({ op: "visitors" });
    if (answer?.ok) setVisitors((answer.pages as Visitors | undefined) ?? {});
  } catch {
    // The hub is away, and so is everyone it knew of.
  }
}

function setVisitors(next: Visitors): void {
  // Carets move all the time; the page list only shows who is where.
  const who = (all: Visitors) =>
    JSON.stringify(Object.entries(all).map(([page, { visitors }]) =>
      [page, visitors.map(({ device, name, editing }) => [device, name, editing])]));
  const changed = who(next) !== who(visitors);
  visitors = next;
  if (changed && !naming) renderPages();
  renderVisitors();
}

function renderVisitors(): void {
  visitorsButton?.render((liveNote && visitors[liveNote.page]?.visitors) || []);
  drawCarets();
}

/** Draws where others type, once the text here is the one it was told for. */
function drawCarets(): void {
  if (!pageEditor) return;
  const there = liveNote ? visitors[liveNote.page] : undefined;
  const carets = (there?.visitors ?? []).flatMap((visitor) =>
    visitor.at !== null
      ? [{
          id: visitor.device,
          name: shortName(visitor),
          colour: colourOf(visitor.device),
          at: visitor.at,
          anchor: visitor.anchor ?? visitor.at,
        }]
      : [],
  );
  if (carets.length > 0 && liveNote?.versionOf(pageEditor.getText()) !== there?.version) return;
  pageEditor.setVisitors(carets);
}

/** Shows text that includes other devices' edits. */
function applyLiveText(text: string): void {
  if (!pageEditor || text === source) return;
  source = text;
  pageEditor.setText(text);
  // At once: the next letter may be typed in the panel.
  showInSourcePanel();
  schedulePaneSync("editor");
  if (activePageId || journalDraft) scheduleAutosave();
}

/**
 * Starts following the note behind the open page.
 *
 * `agreed` is a text the editor's text descends from, with the version it
 * stands for: what the page store held, or what was just put on the list.
 * Whatever the editor has beyond it is sent as the user's edit. Without it
 * the note is the truth and its text replaces the editor's: the page may
 * have been edited on other devices while it was closed here.
 */
function followLive(
  link: LiveLink,
  page: string,
  opened: LiveResponse,
  agreed?: { text: string; version: string },
): void {
  if (!pageEditor) return;
  liveShare = {
    code: String(opened.code ?? ""),
    peers: Number(opened.peers ?? 0),
    offline: false,
    personal: opened.personal === true,
  };
  const text = String(opened.text ?? "");
  liveNote = new LiveNote(
    link,
    page,
    {
      getText: () => pageEditor?.getText() ?? source,
      applyText: applyLiveText,
      // The source panel is being typed in, or text is being composed.
      busy: () => paneWriter === "source" || (pageEditor?.editor.view.composing ?? false),
      onState: (state) => {
        const offline = state === "offline";
        if (liveShare && liveShare.offline !== offline) {
          liveShare = { ...liveShare, offline };
          renderLive();
          if (!offline) void askVisitors();
        }
      },
      onSettled: () => {
        hereTeller?.poke();
        drawCarets();
      },
    },
    agreed ?? { text, version: String(opened.version ?? "") },
  );
  if (agreed) liveNote.refresh();
  else applyLiveText(text);
  renderLive();
  renderVisitors();
  hereTeller?.poke();
}

/**
 * Starts following the open page if it is synced. `bound` is given when the
 * page was just put on the list of the person's pages.
 */
async function attachLive(boundPage?: string, bound?: Bound): Promise<void> {
  renderLive();
  const key = pageEditorKey;
  const page = activePageId;
  if (!live || !page || liveNote) return;
  if (boundPage !== undefined && boundPage !== page) return;
  let opened: LiveResponse;
  try {
    opened = await live.request({ op: "open", page });
  } catch {
    return;
  }
  if (pageEditorKey !== key || activePageId !== page || liveNote) return;
  if (!opened.ok || !opened.live) return;
  if (opened.waiting) {
    // Joined, but the text has not arrived; a `changed` event follows.
    liveShare = { code: "", peers: 0, offline: false, personal: false };
    renderLive();
    return;
  }
  // What the editor's text is known to descend from, if anything.
  const agreed =
    bound?.own != null
      ? { text: bound.source, version: bound.own }
      : bound
        ? undefined
        : (space?.knownFor(page) ?? undefined);
  followLive(live, page, opened, agreed);
}

async function shareLivePage(): Promise<void> {
  const link = await reachLive();
  if (!link) return;
  if (paneWriter !== null) flushPaneSync();
  const page = activePageId;
  if (!page || !pageEditor) throw new Error("Open a saved page to share it.");
  if (journalDate !== null) throw new Error("A journal day can't be shared. Copy it to a page first.");
  const shared = await link.request({ op: "share", page, source: pageEditor.getText() });
  if (!shared.ok) throw new Error(shared.error ?? "The page could not be shared.");
  if (activePageId !== page || liveNote) return;
  followLive(link, page, shared);
}

async function joinLivePage(code: string): Promise<void> {
  const link = await reachLive();
  if (!link) return;
  const joined = await link.request({ op: "join", code });
  if (!joined.ok) throw new Error(joined.error ?? "The page could not be joined.");
  let page = typeof joined.page === "string" ? joined.page : null;
  // Joined before, but this copy of the app no longer has that page.
  if (page && !(await rawPages.openPage(page))) page = null;
  if (!page) {
    // A new page on this device holds the shared note from now on. It is
    // made in the store directly and given its note before anything else
    // can put it on the list of the person's own pages as a new note.
    const created = await rawPages.createPage(String(joined.text ?? ""));
    const bound = await link.request({ op: "bind", page: created.noteId, doc: joined.doc });
    if (!bound.ok) throw new Error(bound.error ?? "The page could not be joined.");
    page = created.noteId;
    void space?.track(page);
    await refreshPages();
  }
  livePanel?.close();
  await openPage(page);
}

async function stopLivePage(): Promise<void> {
  const page = liveNote?.page ?? activePageId;
  if (!live || !page) return;
  const stopped = await live.request({ op: "stop", page });
  if (!stopped.ok) throw new Error(stopped.error ?? "Sharing could not be stopped.");
  if (liveNote && pageEditor) await liveNote.finish(pageEditor.getText());
  liveNote = null;
  liveShare = null;
  renderLive();
  hereTeller?.poke();
  renderVisitors();
}

/** Makes this device ready for another of the person's devices to pair. */
/** What this device is called until the person names it. */
function defaultDeviceName(): string {
  if (isIos) return /iPhone/.test(navigator.userAgent) ? "iPhone" : "iPad";
  if (!isTauri) return "Browser";
  return isMac ? "Mac" : "Computer";
}

async function reachSpace(): Promise<SpaceSync> {
  if (!(await reachLive()) || !space) throw new Error("The sync service is not answering.");
  return space;
}

async function offerPairing(): Promise<{ code: string; seconds: number }> {
  const sync = await reachSpace();
  if (paneWriter !== null) flushPaneSync();
  await flushCurrentPage();
  return sync.offer(sync.info.name ?? defaultDeviceName());
}

async function joinPairing(code: string, onNumber: (number: string) => void): Promise<void> {
  const sync = await reachSpace();
  if (paneWriter !== null) flushPaneSync();
  await flushCurrentPage();
  // The open page may be on a list this device is about to leave.
  detachLive();
  try {
    await sync.join(code, sync.info.name ?? defaultDeviceName(), onNumber);
  } finally {
    await refreshPages();
    void attachLive();
  }
}

/** A journal can't be shared; an ordinary page holding the day can. */
async function copyJournalDayToPage(): Promise<void> {
  if (paneWriter !== null) flushPaneSync();
  const text = pageEditor?.getText() ?? source;
  const title = journalDate ? `Journal ${journalDate}` : "Journal copy";
  const body = text.replace(/^#\+TITLE:.*\n?/m, "");
  const copy = await pagesClient.createPage(`#+TITLE: ${title}\n${body}`);
  await refreshPages();
  livePanel?.close();
  await openPage(copy.noteId);
}

/** The continuous editor changed the text. */
function onPageEdited(next: string): void {
  if (next === source) return;
  source = next;
  noteTyping();
  liveNote?.touch();
  // The sidebar, file map and source panel catch up after a short pause.
  schedulePaneSync("editor");
  if (activePageId || journalDraft) scheduleAutosave();
  else setSaveState("dirty");
}

function schedulePageHeading(request: ScheduleRequest): void {
  openSchedule({
    anchor: request.anchor,
    title: request.title || "Untitled",
    mode: "heading",
    scheduled: request.scheduled,
    deadline: request.deadline,
    onSave: (result) => {
      try {
        pageEditor?.setPlanning(request.position, result.kind, result.date);
      } catch (error) {
        showToast(`Schedule could not be saved: ${message(error)}`, {
          kind: "error",
        });
      }
    },
  });
}

function mountEditor(): void {
  mountPageEditor();
}

/** The note a browser kept from the last run; nothing on a first run. */
function keptNote(): string {
  return isTauri ? "" : (window.localStorage.getItem("inkeri:note") ?? "");
}

/**
 * Mirror the open note in the browser preview. The journal marker keeps the
 * day's page a journal day across a reload; ordinary pages clear it.
 */
function writeBrowserNote(value: string, journal: string | null): void {
  if (isTauri) return;
  window.localStorage.setItem("inkeri:note", value);
  if (journal) window.localStorage.setItem("inkeri:journal", journal);
  else window.localStorage.removeItem("inkeri:journal");
}

async function persistUi(): Promise<void> {
  try {
    await saveUiState(ui);
  } catch (error) {
    showToast(`Could not save settings: ${message(error)}`, { kind: "error" });
  }
}

function breadcrumbTitle(): string {
  return journalDate ? journalTitle(journalDate) : pageTitle(source);
}

function renderBreadcrumb(): void {
  const title = settingsOpen ? "Settings" : agendaOpen ? "Agenda" : breadcrumbTitle();
  const row = pageRows.find((page) => page.noteId === activePageId);
  const folder =
    settingsOpen || agendaOpen ? "" : journalDate ? "Journal" : folderPath(row?.folder);
  breadcrumb.replaceChildren();
  if (folder) {
    breadcrumb.append(create("span", "breadcrumb-folder", `${folder.split("/").join(" / ")} / `));
  }
  breadcrumb.append(create("b", "", title));
}

function refresh(): void {
  renderSource();
  void agenda.refresh();
  renderPages();
  renderJournal();
  renderMap();
  void refreshNetwork();
  renderBreadcrumb();
}

/**
 * Puts the page's text in the source panel, also while it is being used: text
 * typed there is taken as the whole page, so what another device added must
 * be in it by then. Only what was just typed and not taken yet stays.
 */
function showInSourcePanel(): void {
  if (sourcePending || canonical.value === source) return;
  if (document.activeElement !== canonical) {
    canonical.value = source;
    return;
  }
  const { selectionStart, selectionEnd, selectionDirection, scrollTop } = canonical;
  const change = spliceBetween(canonical.value, source);
  canonical.value = source;
  const moved = (at: number) => {
    if (!change || at <= change.start) return at;
    const end = change.start + change.delete;
    return at >= end ? at - change.delete + change.insert.length : change.start + change.insert.length;
  };
  canonical.setSelectionRange(moved(selectionStart), moved(selectionEnd), selectionDirection);
  canonical.scrollTop = scrollTop;
}

function renderSource(): void {
  showInSourcePanel();
  updateSourceMeta();
  renderDiagnostics(model.diagnostics);
}

function updateSourceMeta(): void {
  const value = document.activeElement === canonical ? canonical.value : source;
  const lines = lineCount(value);
  sourceMeta.textContent = `${lines} ${lines === 1 ? "line" : "lines"} · ${
    sourcePending ? "saving…" : "saved"
  }`;
}

function renderMap(): void {
  if (!client) return;
  renderFileMap(mapBody, {
    model,
    agenda: client.agenda(source),
    activeHeading,
    onJump: focusHeading,
  });
}

let networkGeneration = 0;

/** Redraws the Network panel if it is open. */
async function refreshNetwork(): Promise<void> {
  if (ui.pane !== "network") return;
  const current = ++networkGeneration;
  if (!activePageId) {
    networkBody.replaceChildren(empty("This day has no entry yet."));
    return;
  }
  try {
    const data = await loadNetwork(pagesClient, pageRows, activePageId, breadcrumbTitle(), source);
    if (current !== networkGeneration) return;
    renderNetwork(
      networkBody,
      data,
      (noteId, headingPos) => void openPageAt(noteId, headingPos),
      (title) => void createPage(title),
    );
  } catch (error) {
    if (current !== networkGeneration) return;
    networkBody.replaceChildren(empty(`Links could not be loaded: ${message(error)}`));
  }
}

async function openPageAt(noteId: string, headingPos: number | null): Promise<void> {
  if (settingsOpen) closeSettings();
  if (noteId !== activePageId || agendaOpen) await openPage(noteId);
  else showNote();
  if (headingPos !== null) window.requestAnimationFrame(() => focusHeading(headingPos));
}

/** Opens what a link in the page points to. */
async function openLink(target: string): Promise<void> {
  try {
    if (/^(https?|mailto):/i.test(target)) {
      if (isTauri) {
        const { invoke } = await import("@tauri-apps/api/core");
        await invoke("open_link", { url: target });
      } else {
        window.open(target, "_blank", "noopener");
      }
      return;
    }
    const link = await pagesClient.resolveLink(target);
    if (link.kind === "page") {
      await openPageAt(link.noteId, link.headingPos);
    } else if (link.kind === "missing" && namesPage(target)) {
      // A link written before pages were made for them, or in another app.
      await createPage(target);
    } else {
      showToast(`Inkeri can't open this link: ${target}`, { kind: "error" });
    }
  } catch (error) {
    showToast(`Link could not be opened: ${message(error)}`, { kind: "error" });
  }
}

/**
 * Makes the pages that links just written point to, where there are none yet.
 * The page that is open stays open.
 */
async function makeLinkedPages(targets: string[]): Promise<void> {
  for (const target of targets) {
    try {
      if ((await pagesClient.resolveLink(target)).kind !== "missing") continue;
      const doc = await pagesClient.createPage(
        setPageFolder(`#+TITLE: ${target}\n\n`, newPageFolder()),
      );
      await refreshPages();
      showToast(`Made the page "${target}".`, {
        action: { label: "Open", run: () => void openPageAt(doc.noteId, null) },
      });
    } catch (error) {
      showToast(`The page "${target}" could not be made: ${message(error)}`, { kind: "error" });
    }
  }
}

async function copyText(text: string, done: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    showToast(done);
  } catch {
    showToast("Could not copy.", { kind: "error" });
  }
}

/** Lights up the styles the caret is in. Runs on every editor change. */
function renderFormatState(): void {
  for (const button of formatBar.querySelectorAll<HTMLButtonElement>("[aria-pressed]")) {
    const format = button.dataset.format ?? "";
    const on =
      format === "properties"
        ? ui.showMetadata
        : format in LISTS
          ? (pageEditor?.inList(LISTS[format]) ?? false)
          : format === "block"
            ? (pageEditor?.inBlock() ?? false)
            : (pageEditor?.hasStyle(format as TextStyle) ?? false);
    button.setAttribute("aria-pressed", on ? "true" : "false");
  }
}

async function runFormat(format: string): Promise<void> {
  if (format === "keyboard") {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    return;
  }
  if (format === "properties") {
    ui.showMetadata = !ui.showMetadata;
    applyAppearance(ui);
    renderFormatState();
    await persistUi();
    return;
  }
  if (!pageEditor) return;
  switch (format) {
    case "bold":
    case "italic":
    case "strike":
    case "code":
      pageEditor.toggleStyle(format);
      break;
    case "link":
      await askForLink();
      break;
    case "status":
      if (!pageEditor.cycleStatus()) showToast("Put the cursor in a heading first.");
      break;
    case "bullets":
    case "numbers":
    case "checkbox":
      if (!pageEditor.toggleList(LISTS[format])) showToast("Only lines of text can be a list.");
      break;
    case "block":
      pageEditor.toggleBlock();
      break;
    case "schedule":
      if (!pageEditor.scheduleHeading()) showToast("Put the cursor in a heading first.");
      break;
    case "move-up":
    case "move-down":
      if (!pageEditor.moveLine(format === "move-up" ? -1 : 1)) {
        showToast(format === "move-up" ? "This is the first one here." : "This is the last one here.");
      }
      break;
    case "collapse":
    case "expand":
      pageEditor.foldAll(format === "collapse");
      break;
    case "copy":
      if (paneWriter !== null) flushPaneSync();
      await copyText(source, "Page copied as org.");
      break;
    case "download":
      await downloadPage();
      break;
  }
}

async function askForLink(): Promise<void> {
  const editor = pageEditor;
  if (!editor) return;
  const selected = editor.selectedText();
  const address = /^https?:\/\/\S+$/.test(selected) ? selected : "";
  const answer = await promptDialog(
    "Add a link",
    [
      {
        name: "target",
        label: "Page title or web address",
        value: address,
        suggestions: pageRows.filter((page) => page.kind === "page").map((page) => page.title),
      },
      { name: "label", label: "Text to show", value: address ? "" : selected, optional: true },
    ],
    "Add link",
  );
  if (answer && editor === pageEditor) editor.insertLink(answer.target, answer.label);
}

/** Writes a date at the caret, as org's own command for it does. */
function askForDate(editor: DocEditor): void {
  openSchedule({
    anchor: editor.currentLine(),
    title: "Insert a date",
    mode: "date",
    scheduled: todayIso(),
    deadline: null,
    onSave: ({ date }) => {
      if (!date || editor !== pageEditor) return;
      const makeHeading = editor.insertStamp(`<${date} ${weekdayShort(date)}>`);
      // In org an agenda entry is always a heading.
      dropHeadingOffer?.();
      if (!makeHeading) return;
      dropHeadingOffer = showToast("Not in the agenda: there is no heading above this date.", {
        duration: 12_000,
        action: {
          label: "Make this line a heading",
          run: () => {
            if (editor === pageEditor) makeHeading();
          },
        },
      });
    },
    onCancel: () => editor.focus(),
  });
}

function askForOtherDate({ date, anchor, move }: StampRequest): void {
  const editor = pageEditor;
  openSchedule({
    anchor,
    title: "Change the date",
    mode: "date",
    confirm: "Save",
    scheduled: date,
    deadline: null,
    onSave: (result) => {
      if (result.date && editor === pageEditor) move(result.date);
      pageEditor?.focus();
    },
    onCancel: () => editor?.focus(),
  });
}

function slashItems(editor: DocEditor): SlashItem[] {
  const heading = (level: number): SlashItem => ({
    mark: "*".repeat(level),
    label: `Heading ${level}`,
    words: "title section",
    run: () => editor.setLine({ type: "heading", level }),
  });
  return [
    heading(1),
    heading(2),
    heading(3),
    { mark: "TODO", label: "Task", words: "todo", run: () => editor.setLine({ type: "task" }) },
    {
      mark: "-",
      label: "Bullet list",
      words: "item",
      run: () => editor.setLine({ type: "item", bullet: "-", checkbox: false }),
    },
    {
      mark: "1.",
      label: "Numbered list",
      words: "item ordered",
      run: () => editor.setLine({ type: "item", bullet: "1.", checkbox: false }),
    },
    {
      mark: "[ ]",
      label: "Checkbox",
      words: "item todo",
      run: () => editor.setLine({ type: "item", bullet: "-", checkbox: true }),
    },
    { mark: "“”", label: "Quote", run: () => editor.setLine({ type: "block", name: "quote" }) },
    {
      mark: "</>",
      label: "Code block",
      words: "source",
      run: () => editor.setLine({ type: "block", name: "src" }),
    },
    { mark: "[[", label: "Link", words: "page web url", run: () => void askForLink() },
    {
      mark: "<>",
      label: "Date",
      words: "today timestamp calendar day",
      run: () => askForDate(editor),
    },
  ];
}

function selectionActions(editor: DocEditor): SelectionAction[] {
  const style = (name: TextStyle, label: string, icon: IconName): SelectionAction => ({
    label,
    icon,
    style: name,
    run: () => editor.toggleStyle(name),
  });
  return [
    style("bold", "Bold", "bold"),
    style("italic", "Italic", "italic"),
    style("strike", "Strikethrough", "strike"),
    style("code", "Inline code", "code"),
    { label: "Link", icon: "link", oneLine: true, run: () => void askForLink() },
    {
      label: "Link to the page of this name",
      icon: "net",
      oneLine: true,
      run: () => editor.insertLink(editor.selectedText(), ""),
    },
    { label: "Bullet list", icon: "bullets", apart: true, on: () => editor.inList("bullet"), run: () => void editor.toggleList("bullet") },
    { label: "Numbered list", icon: "numbers", on: () => editor.inList("number"), run: () => void editor.toggleList("number") },
    { label: "Checkbox", icon: "checklist", on: () => editor.inList("checkbox"), run: () => void editor.toggleList("checkbox") },
  ];
}

/** ⌘K. */
function openSearch(): void {
  if (dialogOpen()) return;
  openPalette({
    api: pagesClient,
    pages: () => pageRows,
    commands: paletteCommands,
    openPage: (noteId, headingPos) => void openPageAt(noteId, headingPos),
  });
}

function paletteCommands(): PaletteCommand[] {
  const leaveViews = () => {
    if (settingsOpen) closeSettings();
    if (agendaOpen) closeAgendaView();
  };
  return [
    { label: "New page", icon: "plus", run: () => { leaveViews(); void createPage(); } },
    { label: "New folder", icon: "folderplus", run: () => { leaveViews(); nameFolder(newPageFolder()); } },
    { label: "Today's journal", icon: "book", run: () => { leaveViews(); void openTodayJournal(); } },
    { label: "Agenda", icon: "agenda", run: () => { if (settingsOpen) closeSettings(); openAgendaView(); } },
    { label: "Import a file", icon: "file", run: () => { leaveViews(); void importCurrentNote(); } },
    { label: "Settings", hint: "⌘,", icon: "sliders", run: () => { if (!settingsOpen) openSettings(); } },
  ];
}

function setActiveHeading(headingIndex: number | null): void {
  if (activeHeading === headingIndex) return;
  activeHeading = headingIndex;
  setActiveHeadingRow(mapBody, headingIndex);
}

function focusHeading(headingIndex: number, atEnd = false): void {
  if (pageEditor) {
    const target = pageEditor.focusHeading(headingIndex, atEnd);
    if (!target) return;
    setActiveHeading(headingIndex);
    const reduceMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    target.scrollIntoView({
      block: "center",
      behavior: reduceMotion ? "auto" : "smooth",
    });
    target.classList.remove("odoc-flash");
    void target.offsetWidth;
    target.classList.add("odoc-flash");
    window.setTimeout(() => target.classList.remove("odoc-flash"), 1200);
    return;
  }
}

function hasParseWarnings(document: OrgDocument): boolean {
  return document.diagnostics.some((item) => item.severity === "Warning");
}

function openSourceIfPageIsBroken(): void {
  if (ui.pane !== "none" || !hasParseWarnings(model)) return;
  ui.pane = "source";
  paneOpener = sourceToggle;
  applyLayout();
  if (!isDockedPane()) sourceTab.focus();
  void persistUi();
}

function schedulePaneSync(direction: "editor" | "source"): void {
  paneWriter = direction;
  sourcePending = direction === "source";
  window.clearTimeout(paneTimer);
  paneTimer = window.setTimeout(flushPaneSync, PANE_IDLE_MS);
  updateSourceMeta();
}

function clearPaneSync(): void {
  window.clearTimeout(paneTimer);
  paneTimer = 0;
  paneWriter = null;
  sourcePending = false;
  updateSourceMeta();
}

function flushPaneSync(): void {
  window.clearTimeout(paneTimer);
  paneTimer = 0;
  const direction = paneWriter;
  paneWriter = null;
  sourcePending = false;
  if (direction === "source") applySourceToEditor();
  else if (direction === "editor") refreshSourceFromEditor();
  updateSourceMeta();
}

function applySourceToEditor(): void {
  if (!client || canonical.value === source) return;
  try {
    const parsed = client.parse(canonical.value);
      source = canonical.value;
    model = parsed;
    mountEditor();
    refresh();
    scheduleAutosave();
  } catch (error) {
    setSaveState("error", `Source did not apply: ${message(error)}`);
  }
}

function refreshSourceFromEditor(): void {
  if (pageEditor) {
    // `source` is already current (see onPageEdited); reparse for the
    // sidebar, file map and source panel.
    try {
      model = client.parse(source);
      refresh();
    } catch (error) {
      setSaveState("error", `Source did not refresh: ${message(error)}`);
    }
  }
}

function renderDiagnostics(diagnostics: Diagnostic[]): void {
  sourceDiagnostics.replaceChildren();
  if (diagnostics.length === 0) {
    sourceDiagnostics.classList.add("hidden");
    return;
  }
  sourceDiagnostics.classList.remove("hidden");
  for (const item of diagnostics) {
    const row = create("p", "source-diagnostic");
    if (item.severity === "Warning") row.dataset.kind = "warning";
    row.textContent = `Line ${item.line}: ${item.message}`;
    sourceDiagnostics.append(row);
  }
}

function empty(text: string): HTMLElement {
  const node = create("p", "empty", text);
  return node;
}

function renderPages(): void {
  const list = pageRows.filter((page) => page.kind === "page");
  const paths = folders();
  if (paths.length > 0 && !ui.openFoldersInitialised) {
    ui.openFolders = paths;
    ui.openFoldersInitialised = true;
    void persistUi();
  }
  const folder = newPageFolder();
  const add = element("new-page");
  add.title = folder ? `New page in ${folder}` : "New page";
  add.setAttribute("aria-label", add.title);
  const addFolder = element("new-folder");
  addFolder.title = folder ? `New folder in ${folder}` : "New folder";
  addFolder.setAttribute("aria-label", addFolder.title);
  if (list.length === 0 && paths.length === 0 && !naming) {
    pagesList.replaceChildren(empty("No pages yet. Create one to get started."));
  } else {
    renderPageTree(pagesList, {
      pages: list,
      folders: ui.folders,
      naming,
      onName: (refocus) => void finishNaming(refocus),
      onNameCancel: () => {
        const back = naming?.path ?? naming?.parent ?? "";
        naming = null;
        renderPages();
        if (back) focusFolder(back);
        else element("new-folder").focus();
      },
      onFolderMenu: openFolderMenu,
      activePageId: agendaOpen || settingsOpen ? null : activePageId,
      openFolders: ui.openFolders,
      selectedFolder: folder,
      onFolder: toggleFolder,
      onPage: (noteId) => {
        if (settingsOpen) closeSettings();
        void openPage(noteId);
      },
      onMenu: openPageMenu,
      visitors: (noteId) => visitorDots(visitors[noteId]?.visitors ?? []),
    });
  }
  renderBreadcrumb();
  renderPageHistoryButtons();
}

function toggleFolder(path: string): void {
  ui.selectedFolder = path;
  ui.openFolders = ui.openFolders.includes(path)
    ? ui.openFolders.filter((value) => value !== path)
    : [...ui.openFolders, path];
  void persistUi();
  renderPages();
  // The rows were drawn anew; the keyboard stays on the folder.
  focusFolder(path);
}

function openPageMenu(page: PageSummary, anchor: HTMLElement): void {
  openMenu(anchor, `Actions for ${page.title}`, [
    { label: "Rename", icon: "pencil", run: () => void renamePage(page.noteId) },
    { label: "Move to folder", icon: "folder", run: () => void movePage(page.noteId) },
    { label: "Delete", icon: "trash", danger: true, run: () => void deletePage(page.noteId) },
  ]);
}

function isPhone(): boolean {
  return window.innerWidth < PHONE_BELOW;
}

/** Too narrow for the sidebar beside the note, as on an iPad held upright. */
function sidebarFloats(): boolean {
  return !isPhone() && window.innerWidth < FLOAT_BELOW;
}

function sidebarShown(): boolean {
  return sidebarFloats() ? sidebarOver : ui.sidebarVisible;
}

/** Shows or puts away the sidebar over the note. */
function floatSidebar(open: boolean, refocus = true): void {
  if (sidebarOver === open) return;
  sidebarOver = open;
  if (open && ui.pane !== "none") togglePane("none");
  applyLayout();
  if (!sidebarFloats()) return;
  if (open) (sidebar.querySelector<HTMLElement>('[aria-current="page"]') ?? element("search-button")).focus();
  else if (refocus) sidebarToggle.focus();
}

/** What has the screen on a phone. */
function phoneScreen(): PhoneTab | "note" | "settings" {
  if (settingsOpen) return "settings";
  if (agendaOpen) return "agenda";
  if (reading) return "note";
  return phoneTab === "agenda" ? "pages" : phoneTab;
}

/** The open note gets the screen; its list is where Back leads to. */
function showNote(): void {
  sidebarOver = false;
  reading = true;
  phoneTab = journalDate ? "journal" : "pages";
  applyLayout();
}

function showPhoneTab(tab: PhoneTab): void {
  // What was typed is kept, and a keyboard goes away with the note.
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  if (settingsOpen) closeSettings();
  if (ui.pane !== "none") togglePane("none");
  if (tab === "agenda") {
    openAgendaView();
    return;
  }
  if (agendaOpen) closeAgendaView();
  reading = false;
  phoneTab = tab;
  applyLayout();
}

/** The button at the top left of a phone's screen. */
function goBack(): void {
  if (settingsOpen) {
    if (!settings.back()) closeSettings();
  } else {
    showPhoneTab(agendaOpen ? "pages" : phoneTab);
  }
}

function renderPageHistoryButtons(): void {
  const back = element<HTMLButtonElement>("page-back");
  const forward = element<HTMLButtonElement>("page-forward");
  back.disabled = historyIndex <= 0;
  forward.disabled = historyIndex < 0 || historyIndex >= pageHistory.length - 1;
}

function renderJournal(): void {
  journalList.replaceChildren();
  const mode = element<HTMLButtonElement>("journal-mode");
  mode.textContent = ui.journalMonth ? "Week" : "Month";
  if (journalError) {
    journalList.append(empty("Journal could not be loaded."));
    return;
  }
  journalList.append(ui.journalMonth ? renderMonthCalendar() : renderWeekStrip());
  renderRecentEntries();
}

function renderWeekStrip(): HTMLElement {
  const strip = create("div", "week-strip");
  const dates = journalEntryDates();
  const today = todayIso();
  const monday = startOfWeek(journalFocusDate);
  const letters = ["M", "T", "W", "T", "F", "S", "S"];
  for (let index = 0; index < 7; index += 1) {
    const date = addDays(monday, index);
    const day = parseDay(date);
    const cell = create("button", "week-day");
    cell.type = "button";
    cell.dataset.date = date;
    if (date === today) cell.dataset.today = "true";
    if (date === journalDate) cell.dataset.open = "true";
    if (dates.has(date)) cell.dataset.entry = "true";
    cell.setAttribute("aria-pressed", date === journalDate ? "true" : "false");
    cell.append(
      create("span", "week-letter", letters[index]),
      create("span", "week-number", String(day.getDate())),
    );
    if (dates.has(date)) cell.append(create("span", "week-dot"));
    cell.setAttribute(
      "aria-label",
      `${journalTitle(date)}, ${dates.has(date) ? "has entry" : "no entry yet"}`,
    );
    cell.addEventListener("click", () => void openJournal(date));
    strip.append(cell);
  }
  return strip;
}

function renderMonthCalendar(): HTMLElement {
  const calendar = create("div", "month-calendar");
  const head = create("div", "month-head");
  const previous = create("button", "month-nav", "‹");
  previous.type = "button";
  previous.setAttribute("aria-label", "Previous month");
  previous.addEventListener("click", () => {
    journalMonthShown = shiftMonth(journalMonthShown, -1);
    renderJournal();
  });
  const next = create("button", "month-nav", "›");
  next.type = "button";
  next.setAttribute("aria-label", "Next month");
  next.addEventListener("click", () => {
    journalMonthShown = shiftMonth(journalMonthShown, 1);
    renderJournal();
  });
  const title = create("span", "month-title", monthLabel(journalMonthShown));
  title.setAttribute("aria-live", "polite");
  head.append(previous, title, next);
  calendar.append(head);

  const weekdays = create("div", "month-weekdays");
  weekdays.setAttribute("aria-hidden", "true");
  for (const letter of ["M", "T", "W", "T", "F", "S", "S"]) {
    weekdays.append(create("span", "month-weekday", letter));
  }
  calendar.append(weekdays);

  const grid = create("div", "month-grid");
  grid.setAttribute("role", "grid");
  grid.setAttribute("aria-label", monthLabel(journalMonthShown));
  const dates = journalEntryDates();
  const today = todayIso();
  const [year, month] = journalMonthShown.split("-").map(Number);
  const first = new Date(year, month - 1, 1);
  const offset = (first.getDay() + 6) % 7;
  const daysInMonth = new Date(year, month, 0).getDate();
  const cells = Math.ceil((offset + daysInMonth) / 7) * 7;
  for (let cell = 0; cell < cells; cell += 1) {
    const day = cell - offset + 1;
    if (day < 1 || day > daysInMonth) {
      const blank = create("span", "month-day month-day-blank");
      blank.setAttribute("aria-hidden", "true");
      grid.append(blank);
      continue;
    }
    const date = `${journalMonthShown}-${String(day).padStart(2, "0")}`;
    const button = create("button", "month-day");
    button.type = "button";
    button.dataset.date = date;
    button.setAttribute("role", "gridcell");
    button.tabIndex = date === journalFocusDate ? 0 : -1;
    if (date === today) button.dataset.today = "true";
    if (date === journalDate) button.dataset.open = "true";
    if (dates.has(date)) button.dataset.entry = "true";
    button.append(create("span", "month-number", String(day)));
    if (dates.has(date)) button.append(create("span", "month-dot"));
    button.setAttribute(
      "aria-label",
      `${journalTitle(date)}, ${dates.has(date) ? "has entry" : "no entry yet"}`,
    );
    button.addEventListener("click", () => void openJournal(date));
    button.addEventListener("focus", () => {
      journalFocusDate = date;
    });
    grid.append(button);
  }
  grid.addEventListener("keydown", (event) => {
    let target: string | null = null;
    if (event.key === "ArrowLeft") target = addDays(journalFocusDate, -1);
    else if (event.key === "ArrowRight") target = addDays(journalFocusDate, 1);
    else if (event.key === "ArrowUp") target = addDays(journalFocusDate, -7);
    else if (event.key === "ArrowDown") target = addDays(journalFocusDate, 7);
    else if (event.key === "Home") target = startOfWeek(journalFocusDate);
    else if (event.key === "End") target = addDays(startOfWeek(journalFocusDate), 6);
    else if (event.key === "PageUp") {
      target = addMonths(journalFocusDate, event.shiftKey ? -12 : -1);
    } else if (event.key === "PageDown") {
      target = addMonths(journalFocusDate, event.shiftKey ? 12 : 1);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      void openJournal(journalFocusDate);
      return;
    }
    if (target === null) return;
    event.preventDefault();
    journalFocusDate = target;
    if (target.slice(0, 7) !== journalMonthShown) {
      journalMonthShown = target.slice(0, 7);
      renderJournal();
      window.requestAnimationFrame(() => focusMonthDay(target));
    } else {
      for (const cell of grid.querySelectorAll<HTMLButtonElement>(".month-day")) {
        cell.tabIndex = cell.dataset.date === target ? 0 : -1;
      }
      focusMonthDay(target);
    }
  });
  calendar.append(grid);
  return calendar;
}

function focusMonthDay(date: string): void {
  const button = journalList.querySelector<HTMLButtonElement>(`[data-date="${date}"]`);
  button?.focus();
}

function renderRecentEntries(): void {
  const entries = pageRows
    .filter((page) => page.kind === "journal" && page.journalDate)
    .sort((a, b) => (b.journalDate ?? "").localeCompare(a.journalDate ?? ""));
  const list = create("div", "recent-entries");
  list.setAttribute("aria-label", "Recent journal entries");
  if (entries.length === 0) {
    list.append(empty("No entries yet."));
    journalList.append(list);
    return;
  }
  for (const page of entries.slice(0, pagesShown() ? 3 : 10)) {
    const date = page.journalDate as string;
    const row = create("button", "journal-entry");
    row.type = "button";
    row.dataset.date = date;
    if (date === journalDate) row.dataset.open = "true";
    row.append(
      create("span", "journal-entry-day", String(parseDay(date).getDate())),
      create("span", "journal-entry-label", journalShort(date)),
    );
    row.setAttribute("aria-label", journalTitle(date));
    row.addEventListener("click", () => void openJournal(date));
    list.append(row);
  }
  journalList.append(list);
}

async function openJournal(date: string): Promise<void> {
  if (settingsOpen) closeSettings();
  if (paneWriter !== null) flushPaneSync();
  if (!(await flushCurrentPage())) return;
  if (agendaOpen) closeAgendaView();
  journalMonthShown = date.slice(0, 7);
  journalFocusDate = date;
  try {
    const doc = await pagesClient.journalPage(date);
    if (doc) {
      currentPage = doc;
      activePageId = doc.noteId;
      journalDate = date;
      journalDraft = false;
      source = doc.source;
      model = client.parse(source);
      mountEditor();
      pageHistory = [doc.noteId];
      historyIndex = 0;
      ui.activePageId = doc.noteId;
      ui.pageHistory = [...pageHistory];
      ui.historyIndex = historyIndex;
      setSaveState("saved");
    } else {
      currentPage = null;
      activePageId = null;
      journalDate = date;
      journalDraft = true;
      source = journalTemplate(date);
      model = client.parse(source);
      mountEditor();
      pageHistory = [];
      historyIndex = -1;
      ui.activePageId = null;
      ui.pageHistory = [];
      ui.historyIndex = -1;
      setSaveState("saved");
    }
    showNote();
    await persistUi();
    clearPaneSync();
    refresh();
    void refreshPages();
    focusEditor("start");
  } catch (error) {
    showToast(`Journal could not be opened: ${message(error)}`, { kind: "error" });
  }
}

async function openTodayJournal(): Promise<void> {
  await openJournal(todayIso());
}

async function save(): Promise<void> {
  if (!pageEditor) return;
  if (paneWriter !== null) flushPaneSync();
  if (!activePageId && !journalDraft) {
    setSaveState("error", "No page is open, so this text is not saved.");
    return;
  }
  if (await saveCurrentPage()) await refreshPages();
}

function bindShell(): void {
  livePanel = createLivePanel(element<HTMLButtonElement>("toggle-live"), {
    onOpen: async () => {
      if (!(await reachLive())) return;
      await space?.reconcile();
      await attachLive();
    },
    onShare: shareLivePage,
    onJoin: joinLivePage,
    onStop: stopLivePage,
    onCopyDay: copyJournalDayToPage,
  });
  visitorsButton = createVisitorsButton(element<HTMLButtonElement>("visitors-button"));
  syncButton = createSyncButton(element<HTMLButtonElement>("sync-button"), {
    onOpen: () => void space?.reconcile(),
    onSyncNow: async () => (await reachSpace()).syncNow(),
    onOffline: async (offline) => (await reachSpace()).setOffline(offline),
    onSettings: () => openSettings("devices"),
  });
  const known = knownLiveLink();
  if (known) useLiveLink(known);
  renderLive();
  const sectionButtons: Record<SidebarSection, HTMLButtonElement> = {
    pages: element("toggle-pages"),
    agenda: element("toggle-agenda"),
    journal: element("toggle-journal"),
  };
  const collapseButtons: Record<SidebarSection, HTMLButtonElement> = {
    pages: element("collapse-pages"),
    agenda: element("collapse-agenda"),
    journal: element("collapse-journal"),
  };

  for (const section of ["pages", "agenda", "journal"] as SidebarSection[]) {
    sectionButtons[section].addEventListener("click", () => {
      ui.sections[section] = !ui.sections[section];
      applySectionState();
      void persistUi();
    });
    collapseButtons[section].addEventListener("click", () => {
      ui.collapsed[section] = !ui.collapsed[section];
      applySectionState();
      void persistUi();
    });
  }

  element<HTMLButtonElement>("new-folder").addEventListener("click", () => {
    if (naming) focusFolderName();
    else nameFolder(newPageFolder());
  });
  element<HTMLButtonElement>("new-page").addEventListener("click", () => void createPage());
  element("search-button").addEventListener("click", openSearch);
  element<HTMLInputElement>("page-import-file").addEventListener("change", (event) => {
    const file = (event.currentTarget as HTMLInputElement).files?.[0];
    if (file) void importLocalNote(file);
  });
  element<HTMLButtonElement>("page-back").addEventListener("click", () => void navigateHistory(-1));
  element<HTMLButtonElement>("page-forward").addEventListener("click", () => void navigateHistory(1));

  element<HTMLButtonElement>("journal-mode").addEventListener("click", () => {
    ui.journalMonth = !ui.journalMonth;
    void persistUi();
    renderJournal();
  });
  element<HTMLButtonElement>("journal-today").addEventListener("click", () => {
    const today = todayIso();
    journalFocusDate = today;
    journalMonthShown = today.slice(0, 7);
    void openTodayJournal();
  });

  sidebarToggle.addEventListener("click", () => {
    // ⌘\ with a keyboard on a phone.
    if (isPhone()) {
      goBack();
      return;
    }
    if (sidebarFloats()) {
      floatSidebar(!sidebarOver);
      return;
    }
    ui.sidebarVisible = !ui.sidebarVisible;
    void persistUi();
    applyLayout();
  });
  phoneBack.addEventListener("click", goBack);
  phoneBar.addEventListener("click", (event) => {
    const button = (event.target as Element).closest<HTMLElement>("[data-tab]");
    if (!button) return;
    if (button.dataset.tab === "search") openSearch();
    else showPhoneTab(button.dataset.tab as PhoneTab);
  });

  for (const id of PANE_IDS) {
    const { toggle, tab } = PANES[id];
    toggle.addEventListener("click", () => togglePane(ui.pane === id ? "none" : id, toggle));
    tab.addEventListener("click", () => {
      tab.focus();
      switchPane(id);
    });
  }
  sourceClose.addEventListener("click", () => togglePane("none"));
  paneTabs.addEventListener("keydown", (event) => {
    if (ui.pane === "none") return;
    const count = PANE_IDS.length;
    const current = PANE_IDS.indexOf(ui.pane);
    let next: number | null = null;
    if (event.key === "ArrowLeft") next = (current + count - 1) % count;
    else if (event.key === "ArrowRight") next = (current + 1) % count;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = count - 1;
    if (next === null) return;
    event.preventDefault();
    const id = PANE_IDS[next];
    PANES[id].tab.focus();
    switchPane(id);
  });
  copySource.addEventListener("click", () => {
    const value =
      document.activeElement === canonical ? canonical.value : source;
    void copyText(value, "Source copied.");
  });
  canonical.addEventListener("input", () => {
    setSaveState("dirty");
    schedulePaneSync("source");
  });
  canonical.addEventListener("blur", () => {
    if (paneWriter === "source") flushPaneSync();
  });
  scrim.addEventListener("click", () => {
    if (sidebarFloats() && sidebarOver) {
      floatSidebar(false);
      return;
    }
    if (ui.pane !== "none") togglePane("none");
  });

  settingsButton.addEventListener("click", () => {
    if (settingsOpen) closeSettings();
    else openSettings();
  });
  agendaFullView.addEventListener("click", () => {
    if (agendaOpen) closeAgendaView();
    else openAgendaView();
  });
  // Keeping the editor's selection: the buttons act on it.
  formatBar.addEventListener("mousedown", (event) => event.preventDefault());
  formatBar.addEventListener("click", (event) => {
    const button = (event.target as Element).closest<HTMLElement>("[data-format]");
    if (button) void runFormat(button.dataset.format ?? "");
  });
  renderFormatState();
  // The empty space under the text belongs to the page.
  element("below-page").addEventListener("click", () => pageEditor?.writeAtEnd());
  editorHost.addEventListener("input", () => {
    if (activePageId || journalDraft) scheduleAutosave();
    else setSaveState("dirty");
  });
  editorHost.addEventListener("change", () => {
    if (activePageId || journalDraft) scheduleAutosave();
    else setSaveState("dirty");
  });
  editorHost.addEventListener("focusout", () => {
    if (paneWriter === "editor") flushPaneSync();
  });

  window.addEventListener("keydown", (event) => {
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.key === "[") {
      event.preventDefault();
      void navigateHistory(-1);
      return;
    }
    if (mod && event.key === "]") {
      event.preventDefault();
      void navigateHistory(1);
      return;
    }
    // ⌘⇧S is the Schedule shortcut; the editor's own handler owns it.
    if (mod && event.shiftKey && event.key.toLowerCase() === "s") return;
    if (mod && event.key.toLowerCase() === "s") {
      event.preventDefault();
      void save();
      return;
    }
    if (mod && event.key.toLowerCase() === "k") {
      event.preventDefault();
      openSearch();
      return;
    }
    if (mod && event.key === ",") {
      event.preventDefault();
      if (settingsOpen) closeSettings();
      else openSettings();
      return;
    }
    if (mod && event.key === "\\") {
      event.preventDefault();
      sidebarToggle.click();
      return;
    }
    if (event.key === "Tab" && overlayPaneOpen() && !dialogOpen()) {
      trapPaneTab(event);
      return;
    }
    if (event.key === "Escape") {
      if (dialogOpen()) return;
      if (sidebarFloats() && sidebarOver) {
        event.preventDefault();
        floatSidebar(false);
        return;
      }
      if (settingsOpen) {
        event.preventDefault();
        closeSettings();
        return;
      }
      if (agendaOpen) {
        event.preventDefault();
        if (isPhone()) goBack();
        else closeAgendaView();
        return;
      }
      if (ui.pane !== "none") {
        event.preventDefault();
        togglePane("none");
      }
    }
  });

  document.addEventListener("focusin", (event) => {
    if (!overlayPaneOpen() || dialogOpen()) return;
    if (event.target instanceof Node && rightPane.contains(event.target)) return;
    paneTab().focus();
  });

  window.addEventListener("resize", () => {
    applyLayout();
  });

  // WebKit on iOS only marks what is touched as `:active` when someone listens.
  if (isIos) followWheel();
  attachSwipes({
    back: () => {
      if (!isPhone() || dialogOpen() || !centre) return null;
      const screen = phoneScreen();
      if (screen !== "note" && screen !== "settings" && screen !== "agenda") return null;
      return {
        element: centre,
        // The list is shown under the note while it slides off.
        begin: () => {
          if (screen === "note") app.dataset.under = phoneTab === "agenda" ? "pages" : phoneTab;
          app.dataset.sliding = "true";
          // The finger has it now, not the move it came in with.
          app.dataset.move = "none";
        },
        cancel: () => {
          delete app.dataset.under;
          delete app.dataset.sliding;
        },
        finish: () => {
          arrived = true;
          goBack();
          arrived = false;
          delete app.dataset.under;
          delete app.dataset.sliding;
        },
      };
    },
    open: () => {
      if (isPhone() || dialogOpen() || sidebarShown()) return false;
      sidebarToggle.click();
      return true;
    },
    close: (target) => {
      // On a phone the other way from a list: to the note it was left for.
      if (isPhone()) {
        const screen = phoneScreen();
        if (dialogOpen() || (screen !== "pages" && screen !== "journal")) return false;
        showNote();
        return true;
      }
      if (dialogOpen() || !sidebarShown() || !target.closest(".sidebar, .scrim")) return false;
      if (sidebarFloats()) floatSidebar(false, false);
      else sidebarToggle.click();
      return true;
    },
  });
  if (isIos) document.addEventListener("touchstart", () => undefined, { passive: true });

  const showWhatIsTyped = () => {
    const focused = document.activeElement;
    if (pageEditor?.editor.isFocused) pageEditor.revealCaret();
    else if (focused instanceof HTMLElement && focused.matches("input, textarea")) {
      focused.scrollIntoView({ block: "nearest" });
    }
  };
  followVisibleArea(showWhatIsTyped);
  // A tap brings the keyboard up over the line that was tapped. When it is
  // told that there is less room differs between versions of iOS, and the
  // caret may not be where it was tapped yet, so it is looked at a few times.
  if (isIos || navigator.maxTouchPoints > 0) {
    let taps = 0;
    const watch = () => {
      taps += 1;
      const tap = taps;
      for (let after = 100; after <= 1500; after += 100) {
        window.setTimeout(() => {
          if (tap === taps && pageEditor?.editor.isFocused) pageEditor.showCaret();
        }, after);
      }
    };
    // Not against somebody who scrolls away meanwhile.
    let moved = false;
    document.addEventListener("touchstart", () => void (moved = false), { passive: true });
    for (const moving of ["touchmove", "wheel"]) {
      document.addEventListener(
        moving,
        () => {
          moved = true;
          taps += 1;
        },
        { passive: true },
      );
    }
    // The keyboard also comes up for a tap into text that had the caret
    // already, and the caret is where it was tapped only a moment later.
    editorHost.addEventListener("focusin", watch);
    editorHost.addEventListener("touchend", () => void (moved || watch()), { passive: true });
    window.visualViewport?.addEventListener("resize", watch);
    // iOS may make the window itself smaller for the keyboard instead.
    window.addEventListener("resize", watch);
  }
  const sizes = () => {
    smallest.window = Math.min(smallest.window, window.innerHeight);
    smallest.seen = Math.min(smallest.seen, Math.round(window.visualViewport?.height ?? window.innerHeight));
  };
  window.addEventListener("resize", sizes);
  window.visualViewport?.addEventListener("resize", sizes);

  // An iPad may end the app without a word once it is in the background, so
  // what was typed in the last half second is stored on the way out.
  const keepEdits = () => {
    if (paneWriter !== null) flushPaneSync();
    void flushCurrentPage();
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") keepEdits();
    hereTeller?.now();
  });
  window.addEventListener("pagehide", keepEdits);
}

/** The tab of the open panel. */
function paneTab(): HTMLButtonElement {
  return PANES[ui.pane === "none" ? "source" : ui.pane].tab;
}

function togglePane(
  pane: PaneId,
  opener?: HTMLButtonElement,
): void {
  const wasOpen = ui.pane !== "none";
  const activePane = ui.pane;
  const nextPane = pane === "none" || (wasOpen && ui.pane === pane)
    ? "none"
    : pane;
  const switchingPanels = wasOpen && nextPane !== "none" && nextPane !== activePane;
  if (!wasOpen && nextPane !== "none") {
    paneOpener = opener ?? (document.activeElement instanceof HTMLButtonElement
      ? document.activeElement
      : PANES[nextPane].toggle);
  }
  if (wasOpen && (nextPane === "none" || switchingPanels)) flushPaneSync();
  ui.pane = nextPane;
  if (switchingPanels) resetPaneScroll(nextPane);
  if (ui.pane !== "none") closeSettings();
  applyLayout();
  void persistUi();
  void refreshNetwork();
  if (activePane !== "none" && ui.pane === "none") {
    const opener = paneOpener;
    paneOpener = null;
    (opener ?? PANES[activePane].toggle).focus();
  } else if (!wasOpen && ui.pane !== "none" && !isDockedPane()) {
    paneTab().focus();
  }
}

function switchPane(pane: OpenPane): void {
  if (ui.pane === pane) return;
  flushPaneSync();
  ui.pane = pane;
  resetPaneScroll(pane);
  applyLayout();
  void persistUi();
  void refreshNetwork();
}

function resetPaneScroll(pane: OpenPane): void {
  PANES[pane].scroller.scrollTop = 0;
}

function isDockedPane(): boolean {
  return window.innerWidth >= 1208;
}

function overlayPaneOpen(): boolean {
  return ui.pane !== "none" && !isDockedPane() && !settingsOpen;
}

function paneTabStops(): HTMLElement[] {
  const { tab: selectedTab, panel } = PANES[ui.pane === "none" ? "source" : ui.pane];
  const focusable = [...panel.querySelectorAll<HTMLElement>(
    'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
  )].filter((node) => !node.closest("[inert], .hidden"));
  return [selectedTab, ...focusable, sourceClose];
}

function trapPaneTab(event: KeyboardEvent): void {
  const stops = paneTabStops();
  const current = stops.indexOf(document.activeElement as HTMLElement);
  const next = event.shiftKey
    ? current <= 0 ? stops.length - 1 : current - 1
    : current < 0 || current === stops.length - 1 ? 0 : current + 1;
  event.preventDefault();
  stops[next]?.focus();
}

function applySectionState(): void {
  // On a phone each list has the screen to itself.
  const phone = isPhone();
  const emptyNote = document.getElementById("sections-empty");
  let visible = 0;
  for (const section of ["pages", "agenda", "journal"] as SidebarSection[]) {
    const node = element(`section-${section}`);
    const toggle = element(`toggle-${section}`);
    const shown = phone || ui.sections[section];
    const collapsed = !phone && ui.collapsed[section];
    node.classList.toggle("hidden", !shown);
    toggle.setAttribute("aria-pressed", shown ? "true" : "false");
    toggle.title = `${shown ? "Hide" : "Show"} ${section[0].toUpperCase()}${section.slice(1)}`;
    toggle.setAttribute("aria-label", `${toggle.title} section`);
    node.classList.toggle("collapsed", collapsed);
    const header = element<HTMLButtonElement>(`collapse-${section}`);
    header.setAttribute("aria-expanded", collapsed ? "false" : "true");
    header.disabled = phone;
    if (shown) visible += 1;
  }
  if (emptyNote) emptyNote.hidden = visible !== 0;
  // The other sections show more rows while the page list is away.
  app.dataset.pagesShown = pagesShown() ? "true" : "false";
  if (pageRows.length > 0) renderJournal();
  agenda.render();
}

function applyLayout(): void {
  const phone = isPhone();
  const screen = phoneScreen();
  const listShown = phone && (screen === "journal" || screen === "pages");
  const dockPane = isDockedPane();
  const paneVisible = ui.pane !== "none" && !settingsOpen && !agendaOpen && !listShown;
  const modalPane = !dockPane && paneVisible;
  const title = PANES[ui.pane === "none" ? "source" : ui.pane].title;
  const previousMode = rightPane.dataset.wasDocked;
  const wasVisible = rightPane.dataset.wasVisible === "true";
  const paneTabHadFocus = paneTabs.contains(document.activeElement);
  const paneTitleHadFocus = document.activeElement === paneTitle;

  const phoneChanged = app.dataset.phone !== (phone ? "true" : "false");
  app.dataset.phone = phone ? "true" : "false";
  app.dataset.screen = screen;
  // A phone's screens come in from the side they are on: lists on the left.
  if (phone && shownScreen !== "" && screen !== shownScreen && !arrived) {
    const deep = (name: string) => name === "note" || name === "settings";
    app.dataset.move = deep(screen) && !deep(shownScreen) ? "forward" : deep(shownScreen) && !deep(screen) ? "back" : "none";
  } else {
    app.dataset.move = "none";
  }
  arrived = false;
  shownScreen = phone ? screen : "";
  for (const button of phoneBar.querySelectorAll<HTMLElement>("[data-tab]")) {
    button.setAttribute("aria-current", button.dataset.tab === screen ? "page" : "false");
  }
  const floats = sidebarFloats();
  if (!floats) sidebarOver = false;
  const modalSidebar = floats && sidebarOver;
  app.dataset.sidebar = sidebarShown() ? "visible" : "hidden";
  app.dataset.float = floats ? "true" : "false";
  app.dataset.dockPane = dockPane ? "true" : "false";
  app.dataset.pane = paneVisible ? "open" : "closed";
  app.dataset.settings = settingsOpen ? "open" : "closed";
  app.dataset.agenda = agendaOpen ? "open" : "closed";
  rightPane.dataset.wasDocked = dockPane ? "true" : "false";
  rightPane.dataset.wasVisible = paneVisible ? "true" : "false";
  rightPane.setAttribute("role", modalPane ? "dialog" : "complementary");
  if (modalPane) rightPane.setAttribute("aria-modal", "true");
  else rightPane.removeAttribute("aria-modal");
  rightPane.setAttribute("aria-hidden", paneVisible ? "false" : "true");

  sidebar.toggleAttribute("inert", modalPane);
  sidebar.setAttribute("aria-hidden", modalPane ? "true" : "false");
  centre?.toggleAttribute("inert", modalPane || modalSidebar);
  centre?.setAttribute("aria-hidden", modalPane || modalSidebar ? "true" : "false");
  for (const id of PANE_IDS) {
    const { toggle, tab, panel } = PANES[id];
    const active = ui.pane === id;
    toggle.setAttribute("aria-pressed", active ? "true" : "false");
    panel.dataset.active = active ? "true" : "false";
    panel.toggleAttribute("inert", !active);
    tab.setAttribute("aria-selected", active ? "true" : "false");
    tab.tabIndex = active ? 0 : -1;
    tab.classList.toggle("is-active", active);
  }
  paneTitle.textContent = title;
  paneTabs.classList.toggle("hidden", dockPane);
  paneTitle.classList.toggle("hidden", !dockPane);
  paneContent.setAttribute(
    "aria-labelledby",
    dockPane ? paneTitle.id : paneTab().id,
  );
  paneContent.setAttribute("role", dockPane ? "region" : "tabpanel");
  rightPane.setAttribute("aria-label", title);
  rightPane.toggleAttribute("inert", !paneVisible);
  sourceClose.setAttribute("aria-label", "Close panel");
  sourceClose.title = "Close · Esc";
  rightPane.classList.toggle("hidden", !paneVisible);
  if (
    paneVisible && previousMode !== undefined &&
    (previousMode === "true") !== dockPane
  ) {
    if (dockPane && paneTabHadFocus) paneTitle.focus();
    else if (!dockPane && (previousMode === "true" || paneTitleHadFocus)) {
      paneTab().focus();
    }
  }
  if (paneVisible && !dockPane && !wasVisible) {
    paneTab().focus();
  } else if (wasVisible && !paneVisible && paneOpener) {
    paneOpener.focus();
  }
  scrim.classList.toggle("hidden", !modalPane && !modalSidebar);
  sidebarToggle.setAttribute("aria-label", sidebarShown() ? "Hide sidebar" : "Show sidebar");
  settingsButton.setAttribute("aria-pressed", settingsOpen ? "true" : "false");
  renderBreadcrumb();
  if (phoneChanged) applySectionState();
}

function openAgendaView(): void {
  if (agendaOpen) return;
  showAgendaView(true);
}

function showAgendaView(recordVisit: boolean): void {
  sidebarOver = false;
  phoneTab = "agenda";
  if (!agendaOpen) {
    agendaOpen = true;
    agendaView.classList.remove("hidden");
    agendaFullView.setAttribute("aria-current", "page");
  }
  if (recordVisit) {
    pageHistory = pageHistory.slice(0, historyIndex + 1);
    if (pageHistory.at(-1) !== AGENDA_HISTORY) {
      pageHistory.push(AGENDA_HISTORY);
      historyIndex = pageHistory.length - 1;
      ui.pageHistory = [...pageHistory];
      ui.historyIndex = historyIndex;
      void persistUi();
      renderPages();
    }
  }
  agenda.open();
  applyLayout();
  void agenda.refresh();
}

function closeAgendaView(): void {
  if (!agendaOpen) return;
  agendaOpen = false;
  reading = true;
  agenda.close();
  agendaView.classList.add("hidden");
  agendaFullView.setAttribute("aria-current", "false");
  applyLayout();
}

async function toggleAgendaDone(item: AgendaItem, done: boolean): Promise<void> {
  try {
    if (item.noteId === activePageId) {
      if (paneWriter !== null) flushPaneSync();
      if (!(await saveCurrentPage())) return;
    }
    const before =
      item.noteId === activePageId
        ? source
        : (await pagesClient.openPage(item.noteId))?.source;
    if (before === undefined) {
      showToast("This page is no longer here.", { kind: "error" });
      return;
    }
    const next = client.todoUpdate(
      before,
      item.headingPos,
      done ? "done" : "open",
      todayIso(),
    );
    const saved = await pagesClient.savePage(item.noteId, next.source);
    if (item.noteId === activePageId) {
      currentPage = saved;
      source = saved.source;
      model = client.parse(source);
      mountEditor();
      refresh();
    } else {
      pageRows = await pagesClient.listPages();
      renderPages();
    }
    await agenda.refresh();
    showToast(done ? "Marked done" : "Reopened", {
      action: {
        label: "Undo",
        run: async () => {
          const current = await pagesClient.openPage(item.noteId);
          if (!current || current.source !== next.source) {
            showToast("Undo is no longer possible; the page changed.", { kind: "error" });
            return;
          }
          const restored = await pagesClient.savePage(item.noteId, before);
          if (item.noteId === activePageId) {
            currentPage = restored;
            source = restored.source;
            model = client.parse(source);
            mountEditor();
            refresh();
          }
          await agenda.refresh();
        },
      },
    });
  } catch (error) {
    showToast(`Task could not be updated: ${message(error)}`, { kind: "error" });
  }
}

function openSettings(section?: string): void {
  if (agendaOpen) {
    closeAgendaView();
    // On a phone there is a list behind the settings, not the note.
    reading = false;
  }
  settingsOpen = true;
  sidebarOver = false;
  settings.open(section);
  app.dataset.settings = "open";
  settingsButton.setAttribute("aria-pressed", "true");
  applyLayout();
}

function closeSettings(): void {
  if (!settingsOpen) return;
  settingsOpen = false;
  settings.close();
  app.dataset.settings = "closed";
  settingsButton.setAttribute("aria-pressed", "false");
  applyLayout();
}

function renderShell(): void {
  applySectionState();
  applyLayout();
}

async function init(): Promise<void> {
  await boot();
  renderShell();
  const empty = create(
    "p",
    "sections-empty",
    "All sections are hidden. Use the buttons above to bring one back.",
  );
  empty.id = "sections-empty";
  empty.hidden = true;
  element("sidebar-sections").append(empty);
  applySectionState();
}

void init().catch((error) => setSaveState("error", `Startup failed: ${message(error)}`));
