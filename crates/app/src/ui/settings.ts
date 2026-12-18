import type { ImportPlan, ImportResult } from "../import";
import { create } from "./dom";
import { icon } from "./icons";
import type { TextSize } from "./state";
import { THEMES, type ThemeMode } from "./themes";

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export interface SettingsAppearance {
  theme: ThemeMode;
  textSize: TextSize;
  showMetadata: boolean;
}

export interface BackupHandlers {
  /** Export every saved page as a local zip; resolves to the page count. */
  exportAll: (onProgress: (done: number, total: number) => void) => Promise<number>;
  /** How many saved pages exist; zero disables the export button. */
  exportPageCount: () => number;
  /** Reads an export zip and reports what an import would do. Writes nothing. */
  importPreview: (file: File) => Promise<ImportPlan>;
  /** Adds the plan's new pages. Never edits an existing page. */
  importApply: (
    plan: ImportPlan,
    onProgress: (done: number, total: number) => void,
  ) => Promise<ImportResult>;
}

export interface SettingsCallbacks {
  appearance: () => SettingsAppearance;
  onAppearanceChange: (patch: Partial<SettingsAppearance>) => Promise<void>;
  onClose: () => void;
  backup: BackupHandlers;
  /** The Devices section; it is told when it is shown and when it is left. */
  devices: { element: HTMLElement; open(): void; close(): void };
  /** What to send along when something does not work; nothing from the notes. */
  report: () => string;
  onCopyReport: (text: string) => void;
}

export interface SettingsController {
  /** Shows the settings, at `section` when given. */
  open: (section?: string) => void;
  /** On a phone, from a section to the list of them; false when already there. */
  back: () => boolean;
  close: () => void;
}

interface Section {
  id: string;
  title: string;
  lead: string;
}

const SECTIONS: Section[] = [
  { id: "appearance", title: "Appearance", lead: "How Inkeri looks on this device." },
  { id: "devices", title: "Sync and devices", lead: "Keep your notes the same on all your devices. They sync directly with each other." },
  { id: "backup", title: "Backup", lead: "Take your pages out, or bring them in. No network needed." },
];

let flashTimer: number | null = null;

export function initSettings(
  host: HTMLElement,
  callbacks: SettingsCallbacks,
): SettingsController {
  /** The section shown last stays chosen until the app is closed. */
  let active = SECTIONS[0];
  let exporting = false;
  let exportDone = 0;
  let exportTotal = 0;
  let exportError = "";
  type ImportState =
    | { step: "idle" }
    | { step: "reading" }
    | { step: "preview"; plan: ImportPlan; fileName: string }
    | { step: "importing"; plan: ImportPlan; done: number; total: number }
    | { step: "done"; message: string; failed: boolean }
    | { step: "error"; message: string };
  let importState: ImportState = { step: "idle" };

  function clearFlash(): void {
    if (flashTimer !== null) {
      window.clearTimeout(flashTimer);
      flashTimer = null;
    }
  }

  function flashSaved(): void {
    const saved = host.querySelector<HTMLElement>(".settings-saved");
    if (!saved) return;
    clearFlash();
    saved.textContent = "Saved";
    saved.dataset.kind = "ok";
    saved.dataset.visible = "true";
    flashTimer = window.setTimeout(() => {
      saved.dataset.visible = "false";
    }, 1600);
  }

  function flashError(): void {
    const saved = host.querySelector<HTMLElement>(".settings-saved");
    if (!saved) return;
    clearFlash();
    saved.dataset.kind = "error";
    saved.dataset.visible = "true";
    saved.replaceChildren("Not saved ");
    const retry = create("button", "link-button", "Try again");
    retry.type = "button";
    retry.addEventListener("click", () => {
      void persistAppearance(callbacks.appearance());
    });
    saved.append(retry);
  }

  async function persistAppearance(patch: Partial<SettingsAppearance>): Promise<void> {
    try {
      await callbacks.onAppearanceChange(patch);
      flashSaved();
    } catch {
      flashError();
    }
  }

  function row(
    label: string,
    help: string | null,
    control: HTMLElement,
    stacked = false,
  ): HTMLElement {
    const node = create("div", "settings-row");
    if (stacked) node.dataset.layout = "stacked";
    const text = create("div", "settings-row-text");
    text.append(create("span", "settings-row-label", label));
    if (help) text.append(create("span", "settings-row-help", help));
    const cell = create("div", "settings-row-control");
    cell.append(control);
    node.append(text, cell);
    return node;
  }

  function block(title: string, rows: HTMLElement[]): HTMLElement {
    const section = create("section", "settings-block");
    section.append(create("h2", "settings-block-title", title));
    for (const item of rows) section.append(item);
    return section;
  }

  function segmented(
    options: { id: string; label: string }[],
    current: string,
    onSelect: (id: string) => void,
  ): HTMLElement {
    const group = create("div", "segmented");
    group.setAttribute("role", "radiogroup");
    for (const option of options) {
      const button = create("button", "segment", option.label);
      button.type = "button";
      button.setAttribute("role", "radio");
      const checked = option.id === current;
      button.setAttribute("aria-checked", checked ? "true" : "false");
      button.addEventListener("click", () => {
        if (button.getAttribute("aria-checked") === "true") return;
        for (const sibling of group.querySelectorAll(".segment")) {
          sibling.setAttribute("aria-checked", "false");
        }
        button.setAttribute("aria-checked", "true");
        onSelect(option.id);
      });
      group.append(button);
    }
    return group;
  }

  function themePicker(current: ThemeMode, onSelect: (id: ThemeMode) => void): HTMLElement {
    const picker = create("div", "themes");
    picker.setAttribute("role", "radiogroup");
    picker.setAttribute("aria-label", "Theme");
    const buttons: HTMLButtonElement[] = [];
    const choose = (index: number) => {
      buttons.forEach((button, at) => {
        button.setAttribute("aria-checked", at === index ? "true" : "false");
        button.tabIndex = at === index ? 0 : -1;
      });
      onSelect(THEMES[index].id);
    };
    for (const name of new Set(THEMES.map((theme) => theme.group))) {
      const row = create("div", "theme-row");
      THEMES.forEach((theme, index) => {
        if (theme.group !== name) return;
        const button = create("button", "theme");
        button.type = "button";
        button.dataset.theme = theme.id;
        button.setAttribute("role", "radio");
        button.setAttribute("aria-checked", theme.id === current ? "true" : "false");
        button.tabIndex = theme.id === current ? 0 : -1;
        const picture = create("span", "theme-picture");
        picture.setAttribute("aria-hidden", "true");
        ["--p-bg", "--p-side", "--p-ink", "--p-accent"].forEach((property, at) =>
          picture.style.setProperty(property, theme.colours[at]),
        );
        picture.append(create("span", "theme-side"), create("span", "theme-text"));
        const label = create("span", "theme-name", theme.name);
        label.append(icon("check"));
        button.append(picture, label);
        button.addEventListener("click", () => {
          if (button.getAttribute("aria-checked") !== "true") choose(index);
        });
        button.addEventListener("keydown", (event) => {
          const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
          if (!step) return;
          event.preventDefault();
          const next = (index + step + THEMES.length) % THEMES.length;
          choose(next);
          buttons[next].focus();
        });
        buttons[index] = button;
        row.append(button);
      });
      const group = create("div", "theme-group");
      group.append(create("span", "theme-group-name", name), row);
      picker.append(group);
    }
    return picker;
  }

  function toggleSwitch(checked: boolean, label: string, onToggle: (value: boolean) => void): HTMLElement {
    const button = create("button", "switch");
    button.type = "button";
    button.setAttribute("role", "switch");
    button.setAttribute("aria-checked", checked ? "true" : "false");
    button.setAttribute("aria-label", label);
    button.append(create("span", "switch-knob"));
    button.addEventListener("click", () => {
      const next = button.getAttribute("aria-checked") !== "true";
      button.setAttribute("aria-checked", next ? "true" : "false");
      onToggle(next);
    });
    return button;
  }

  function actionButton(
    label: string,
    kind: "primary" | "ghost",
    onClick: () => void,
  ): HTMLButtonElement {
    const button = create("button", kind, label);
    button.type = "button";
    button.addEventListener("click", onClick);
    return button;
  }

  function renderBackupSection(content: HTMLElement): void {
    const pageCount = callbacks.backup.exportPageCount();
    const backup = create("section", "settings-block");
    backup.append(create("h2", "settings-block-title", "All pages"));
    const backupRow = create("div", "settings-row");
    const backupText = create("div", "settings-row-text");
    backupText.append(create("span", "settings-row-label", "Export everything"));
    const backupHelp = create(
      "span",
      "settings-row-help settings-export-help",
      exporting
        ? `Exporting ${exportDone} of ${exportTotal} pages`
        : pageCount === 0
          ? "There are no pages to export yet."
          : "One zip file with every page as an .org file. Works offline.",
    );
    if (exporting) backupHelp.setAttribute("role", "status");
    backupText.append(backupHelp);
    const backupControl = create("div", "settings-row-control");
    const exportButton = actionButton(
      exporting ? "Exporting…" : "Export everything as .org",
      "ghost",
      () => void runExport(),
    );
    exportButton.disabled = exporting || pageCount === 0;
    backupControl.append(exportButton);
    backupRow.append(backupText, backupControl);
    backup.append(backupRow);
    if (exportError) {
      const error = create(
        "p",
        "settings-error",
        `Export failed: ${exportError}. Try again.`,
      );
      error.dataset.kind = "error";
      backup.append(error);
    }
    backup.append(renderImportRow());
    content.append(backup);
    content.append(
      block("When something does not work", [
        row(
          "Copy a report",
          "What this device is and how scrolling went. Nothing from your notes is in it.",
          actionButton("Copy report", "ghost", () => callbacks.onCopyReport(callbacks.report())),
        ),
      ]),
    );
  }

  function renderImportRow(): HTMLElement {
    const row = create("div", "settings-row settings-import");
    const text = create("div", "settings-row-text");
    text.append(create("span", "settings-row-label", "Import from export zip"));
    const state = importState;
    const busy = state.step === "reading" || state.step === "importing";
    const help = create(
      "span",
      "settings-row-help settings-import-help",
      state.step === "reading"
        ? "Reading the zip…"
        : state.step === "importing"
          ? `Importing ${state.done} of ${state.total} pages`
          : "Choose a zip made by “Export everything”. You see a preview first. Nothing already here is changed.",
    );
    if (busy) help.setAttribute("role", "status");
    text.append(help);
    const control = create("div", "settings-row-control");
    const input = create("input") as HTMLInputElement;
    input.type = "file";
    input.accept = ".zip,application/zip";
    input.className = "settings-import-input";
    input.hidden = true;
    input.addEventListener("change", () => {
      const file = input.files?.[0];
      input.value = "";
      if (file) void runImportPreview(file);
    });
    const choose = actionButton("Choose zip…", "ghost", () => input.click());
    choose.disabled = busy;
    control.append(input, choose);
    row.append(text, control);
    if (state.step === "preview" || state.step === "importing") {
      row.append(renderImportPreview(state));
    }
    if (state.step === "done" || state.step === "error") {
      const note = create("p", "settings-error", state.message);
      note.dataset.kind = state.step === "error" || state.failed ? "error" : "ok";
      note.setAttribute("role", "status");
      row.append(note);
    }
    return row;
  }

  function renderImportPreview(
    state: Extract<ImportState, { step: "preview" | "importing" }>,
  ): HTMLElement {
    const { plan } = state;
    const box = create("div", "settings-import-preview");
    const summary = create(
      "p",
      "settings-import-summary",
      `${plural(plan.counts.new, "page")} would be added. ` +
        `${plan.counts.present} already here, ${plan.counts.differs} kept as they are, ` +
        `${plan.counts.skipped} skipped.`,
    );
    box.append(summary);
    box.append(
      create("p", "settings-row-help", "Preview only. Nothing has been imported yet."),
    );
    const interesting = plan.items.filter((item) => item.status !== "present");
    if (interesting.length > 0) {
      const details = create("details", "settings-import-details");
      details.append(create("summary", "", "Show files"));
      const list = create("ul", "settings-import-list");
      for (const item of interesting.slice(0, 200)) {
        const label =
          item.status === "new"
            ? "add"
            : item.status === "differs"
              ? "keep existing"
              : "skip";
        const entry = create("li", "", `${label}: ${item.path}`);
        if (item.reason) entry.title = item.reason;
        if (item.reason && item.status !== "new") entry.textContent += ` (${item.reason})`;
        list.append(entry);
      }
      if (interesting.length > 200) {
        list.append(create("li", "", `…and ${interesting.length - 200} more`));
      }
      details.append(list);
      box.append(details);
    }
    const actions = create("div", "settings-import-actions");
    const importing = state.step === "importing";
    const go = actionButton(
      importing ? "Importing…" : `Import ${plural(plan.counts.new, "page")}`,
      "primary",
      () => void runImportApply(plan),
    );
    go.disabled = importing || plan.counts.new === 0;
    const cancel = actionButton("Cancel", "ghost", () => {
      importState = { step: "idle" };
      renderContent();
    });
    cancel.disabled = importing;
    actions.append(go, cancel);
    box.append(actions);
    return box;
  }

  async function runImportPreview(file: File): Promise<void> {
    importState = { step: "reading" };
    renderContent();
    try {
      const plan = await callbacks.backup.importPreview(file);
      importState =
        plan.items.length === 0
          ? { step: "error", message: "No .org pages were found in that zip." }
          : { step: "preview", plan, fileName: file.name };
    } catch (error) {
      importState = {
        step: "error",
        message: `Could not read the zip: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    renderContent();
  }

  async function runImportApply(plan: ImportPlan): Promise<void> {
    if (importState.step !== "preview") return;
    const total = plan.counts.new;
    importState = { step: "importing", plan, done: 0, total };
    renderContent();
    try {
      const result = await callbacks.backup.importApply(plan, (done) => {
        const status = host.querySelector<HTMLElement>(".settings-import-help");
        if (status) status.textContent = `Importing ${done} of ${total} pages`;
      });
      importState = {
        step: "done",
        failed: result.failure !== null,
        message:
          result.failure !== null
            ? `Imported ${plural(result.added, "page")}, then stopped at ${result.failure}. Choose the zip again to continue; pages already added are skipped.`
            : `Imported ${plural(result.added, "page")}.` +
              (result.leftAlone > 0
                ? ` ${plural(result.leftAlone, "journal day")} appeared meanwhile and was left alone.`
                : ""),
      };
    } catch (error) {
      importState = {
        step: "done",
        failed: true,
        message: `Import failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    renderContent();
  }

  async function runExport(): Promise<void> {
    if (exporting) return;
    exporting = true;
    exportError = "";
    exportDone = 0;
    exportTotal = callbacks.backup.exportPageCount();
    renderContent();
    try {
      await callbacks.backup.exportAll((done, total) => {
        exportDone = done;
        exportTotal = total;
        const status = host.querySelector<HTMLElement>(".settings-export-help");
        if (status) status.textContent = `Exporting ${done} of ${total} pages`;
      });
      exporting = false;
      renderContent();
    } catch (error) {
      exporting = false;
      if (error instanceof Error && error.name === "ExportCancelled") {
        renderContent();
        return;
      }
      exportError = error instanceof Error ? error.message : String(error);
      renderContent();
    }
  }

  function renderAppearanceSection(content: HTMLElement): void {
    const appearance = callbacks.appearance();
    const themeRow = row(
      "Theme",
      "System follows your device and changes with it.",
      themePicker(appearance.theme, (theme) => void persistAppearance({ theme })),
      true,
    );
    const sizeRow = row(
      "Text size",
      "Scales the interface and the editor.",
      segmented(
        [
          { id: "small", label: "Small" },
          { id: "default", label: "Default" },
          { id: "large", label: "Large" },
        ],
        appearance.textSize,
        (id) => void persistAppearance({ textSize: id as TextSize }),
      ),
    );
    content.append(block("Theme", [themeRow, sizeRow]));

    const metadata = row(
      "Show properties and keywords",
      "Shows :PROPERTIES: drawers and #+ lines in the page.",
      toggleSwitch(appearance.showMetadata, "Show properties and keywords", (value) =>
        void persistAppearance({ showMetadata: value }),
      ),
    );
    content.append(block("Page", [metadata]));
  }

  function renderContent(): void {
    const content = host.querySelector<HTMLElement>(".settings-content");
    if (!content) return;
    if (active.id !== "devices") callbacks.devices.close();
    content.replaceChildren();

    const head = create("div", "settings-page-head");
    const heading = create("h1", "settings-title", active.title);
    heading.id = "settings-title";
    const saved = create("span", "settings-saved", "Saved");
    saved.setAttribute("role", "status");
    saved.dataset.visible = "false";
    const close = create("button", "icon-button settings-close", "");
    close.type = "button";
    close.setAttribute("aria-label", "Close settings");
    close.title = "Close settings · Esc";
    close.append(icon("close"));
    close.addEventListener("click", () => callbacks.onClose());
    head.append(heading, saved, close);
    content.append(head);

    content.append(create("p", "settings-lead", active.lead));

    if (active.id === "devices") {
      content.append(callbacks.devices.element);
      callbacks.devices.open();
    } else if (active.id === "backup") renderBackupSection(content);
    else renderAppearanceSection(content);

    for (const item of host.querySelectorAll<HTMLElement>(".settings-nav-item")) {
      const current = item.dataset.section === active.id;
      if (current) item.setAttribute("aria-current", "page");
      else item.removeAttribute("aria-current");
    }
  }

  function build(): void {
    host.replaceChildren();
    const layout = create("div", "settings-layout");

    const nav = create("nav", "settings-nav");
    nav.setAttribute("aria-label", "Settings sections");
    nav.append(create("span", "settings-nav-title", "Settings"));
    for (const section of SECTIONS) {
      const button = create("button", "settings-nav-item", section.title);
      button.type = "button";
      button.dataset.section = section.id;
      button.addEventListener("click", () => {
        active = section;
        layout.dataset.level = "section";
        renderContent();
      });
      nav.append(button);
    }

    const content = create("div", "settings-content");
    layout.append(nav, content);
    host.append(layout);
    renderContent();
  }

  function open(section?: string): void {
    active = SECTIONS.find((candidate) => candidate.id === section) ?? active;
    build();
    // A phone shows the list of sections first, then one of them.
    host.firstElementChild?.setAttribute("data-level", section ? "section" : "list");
    host.classList.remove("hidden");
  }

  function back(): boolean {
    const layout = host.querySelector<HTMLElement>(".settings-layout");
    if (layout?.dataset.level !== "section") return false;
    layout.dataset.level = "list";
    callbacks.devices.close();
    return true;
  }

  function close(): void {
    clearFlash();
    callbacks.devices.close();
    host.classList.add("hidden");
  }

  return { open, back, close };
}
