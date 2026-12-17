import { create } from "./dom";
import { addDays, todayIso } from "../dates";
import { visibleArea } from "./viewport";

export type ScheduleKind = "scheduled" | "deadline";

export interface ScheduleResult {
  kind: ScheduleKind;
  date: string | null;
}

export interface ScheduleOptions {
  anchor: HTMLElement;
  title: string;
  /** `date` only asks for a day, to write it in the text. */
  mode: "heading" | "line" | "date";
  /** What the button that saves says. */
  confirm?: string;
  scheduled: string | null;
  deadline: string | null;
  /** Segment to show first; defaults to whichever date exists. */
  initialKind?: ScheduleKind;
  /** Non-blank lines below a plain line, up to the next heading. */
  movedLines?: number;
  onSave: (result: ScheduleResult) => void;
  onCancel?: () => void;
}

let layer: HTMLElement | null = null;
let cleanup: (() => void) | null = null;

export function closeSchedule(): void {
  cleanup?.();
  cleanup = null;
  layer?.remove();
  layer = null;
}

function noticeText(movedLines: number): string {
  if (movedLines <= 0) return "This line becomes a task.";
  if (movedLines === 1) {
    return "This line becomes a task. The line below it becomes its notes.";
  }
  return `This line becomes a task. The ${movedLines} lines below it, up to the next heading, become its notes.`;
}

export function openSchedule(options: ScheduleOptions): void {
  closeSchedule();

  const initialKind: ScheduleKind =
    options.initialKind ??
    (options.scheduled
      ? "scheduled"
      : options.deadline
        ? "deadline"
        : "scheduled");

  const host = create("div", "schedule-layer");
  host.id = "schedule-layer";
  const popover = create("div", "schedule-popover");
  popover.setAttribute("role", "dialog");
  popover.setAttribute("aria-label", options.mode === "date" ? options.title : "Schedule");
  host.append(popover);

  const heading = create("p", "schedule-title", options.title || "Untitled");
  popover.append(heading);

  let notice: HTMLElement | null = null;
  if (options.mode === "line") {
    notice = create("div", "schedule-notice");
    notice.id = "schedule-notice";
    const icon = create("span", "schedule-notice-icon");
    icon.innerHTML =
      '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="6.5" /><path d="M10 8.5V14M10 6.2v.1" /></svg>';
    notice.append(icon, create("span", "", noticeText(options.movedLines ?? 0)));
    popover.append(notice);
    popover.setAttribute("aria-describedby", "schedule-notice");
  }

  const segment = create("div", "schedule-segment");
  segment.setAttribute("role", "group");
  segment.setAttribute("aria-label", "Date kind");
  const scheduledButton = create("button", "schedule-segment-button", "Scheduled");
  const deadlineButton = create("button", "schedule-segment-button", "Deadline");
  for (const button of [scheduledButton, deadlineButton]) {
    button.type = "button";
    button.setAttribute("aria-pressed", "false");
  }
  segment.append(scheduledButton, deadlineButton);
  if (options.mode !== "date") popover.append(segment);

  const dateLabel = create("label", "schedule-date-label", "Date");
  dateLabel.htmlFor = "schedule-date";
  const dateInput = create("input", "schedule-date");
  dateInput.type = "date";
  dateInput.id = "schedule-date";
  dateLabel.append(dateInput);
  popover.append(dateLabel);

  const quick = create("div", "schedule-quick");
  const quickDays: [string, number | null][] = [
    ["Today", 0],
    ["Tomorrow", 1],
    ["Next week", 7],
  ];
  for (const [label, days] of quickDays) {
    const button = create("button", "schedule-quick-button", label);
    button.type = "button";
    button.addEventListener("click", () => {
      dateInput.value = addDays(todayIso(), days ?? 0);
      updatePrimary();
    });
    quick.append(button);
  }
  if (options.mode === "heading") {
    const clear = create("button", "schedule-quick-button", "Clear");
    clear.type = "button";
    clear.addEventListener("click", () => {
      dateInput.value = "";
      updatePrimary();
    });
    quick.append(clear);
  }
  popover.append(quick);

  const footer = create("div", "schedule-footer");
  const cancel = create("button", "schedule-cancel", "Cancel");
  cancel.type = "button";
  const primary = create(
    "button",
    "schedule-primary",
    options.confirm ?? { line: "Schedule", heading: "Save", date: "Insert" }[options.mode],
  );
  primary.type = "button";
  footer.append(cancel, primary);
  popover.append(footer);

  let kind: ScheduleKind = initialKind;

  const existingFor = (value: ScheduleKind) =>
    value === "scheduled" ? options.scheduled : options.deadline;

  const setKind = (value: ScheduleKind) => {
    kind = value;
    scheduledButton.setAttribute("aria-pressed", String(value === "scheduled"));
    deadlineButton.setAttribute("aria-pressed", String(value === "deadline"));
    dateInput.value = existingFor(value) ?? "";
    updatePrimary();
  };

  function updatePrimary(): void {
    primary.disabled = options.mode !== "heading" && dateInput.value === "";
  }

  const save = () => {
    if (options.mode !== "heading" && dateInput.value === "") return;
    const result: ScheduleResult = {
      kind,
      date: dateInput.value || null,
    };
    closeSchedule();
    options.onSave(result);
  };

  scheduledButton.addEventListener("click", () => setKind("scheduled"));
  deadlineButton.addEventListener("click", () => setKind("deadline"));
  dateInput.addEventListener("input", updatePrimary);
  dateInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      save();
    }
  });
  cancel.addEventListener("click", () => {
    closeSchedule();
    options.onCancel?.();
    options.anchor.focus();
  });
  primary.addEventListener("click", save);

  setKind(kind);
  document.body.append(host);
  layer = host;

  const sheet =
    window.matchMedia("(pointer: coarse)").matches || window.innerWidth < 768;
  popover.classList.toggle("schedule-sheet", sheet);
  if (!sheet) {
    const rect = options.anchor.getBoundingClientRect();
    const width = 320;
    const left = Math.min(
      Math.max(8, rect.left),
      Math.max(8, window.innerWidth - width - 8),
    );
    popover.style.left = `${left}px`;
    popover.style.top = `${rect.bottom + 8}px`;
    const height = popover.getBoundingClientRect().height;
    const seen = visibleArea();
    if (rect.bottom + 8 + height > seen.bottom - 8) {
      popover.style.top = `${Math.max(seen.top + 8, rect.top - height - 8)}px`;
    }
  }

  const onKeydown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      closeSchedule();
      options.onCancel?.();
      options.anchor.focus();
    }
  };
  const onPointerDown = (event: PointerEvent) => {
    if (event.target === host) {
      closeSchedule();
      options.onCancel?.();
      options.anchor.focus();
    }
  };
  document.addEventListener("keydown", onKeydown);
  host.addEventListener("pointerdown", onPointerDown);
  cleanup = () => {
    document.removeEventListener("keydown", onKeydown);
    host.removeEventListener("pointerdown", onPointerDown);
  };

  dateInput.focus();
}
