// Calendar-day helpers shared by the agenda views.
//
// Dates are plain `YYYY-MM-DD` calendar days without a time zone,
// so every calculation runs in UTC to avoid daylight-saving shifts and the
// labels are built from the same parts.

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const WEEKDAYS_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const MONTHS_SHORT = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

export function todayIso(now = new Date()): string {
  return `${String(now.getFullYear()).padStart(4, "0")}-${String(now.getMonth() + 1).padStart(
    2,
    "0",
  )}-${String(now.getDate()).padStart(2, "0")}`;
}

function parts(iso: string): [number, number, number] {
  const [year, month, day] = iso.split("-").map(Number);
  return [year, month, day];
}

function utc(iso: string): Date {
  const [year, month, day] = parts(iso);
  return new Date(Date.UTC(year, month - 1, day));
}

export function addDays(iso: string, days: number): string {
  const value = utc(iso);
  value.setUTCDate(value.getUTCDate() + days);
  return todayIso(new Date(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()));
}

/** Whole days from `from` to `to`; negative when `to` is in the past. */
export function daysBetween(from: string, to: string): number {
  return Math.round((utc(to).getTime() - utc(from).getTime()) / 86_400_000);
}

export function weekdayShort(iso: string): string {
  return WEEKDAYS_SHORT[utc(iso).getUTCDay()];
}

export function fullDateLabel(iso: string): string {
  const value = utc(iso);
  return `${WEEKDAYS[value.getUTCDay()]} ${value.getUTCDate()} ${MONTHS[value.getUTCMonth()]} ${value.getUTCFullYear()}`;
}

/** `Mon 12 Oct`, the compact form used in date chips. */
export function shortDateLabel(iso: string): string {
  const value = utc(iso);
  return `${WEEKDAYS_SHORT[value.getUTCDay()]} ${value.getUTCDate()} ${MONTHS_SHORT[value.getUTCMonth()]}`;
}

/** A date as the agenda speaks about it: Today, Tomorrow, `Mon 12 Oct`, `2d late`. */
export function relativeDateLabel(iso: string, today: string): string {
  const offset = daysBetween(today, iso);
  if (offset === 0) return "Today";
  if (offset === 1) return "Tomorrow";
  if (offset === -1) return "1d late";
  if (offset < 0) return `${-offset}d late`;
  return shortDateLabel(iso);
}

export interface DateChip {
  kind: "scheduled" | "deadline";
  label: string;
  state: "done" | "late" | "today" | "";
}

/** The chips under a heading: `Sched tomorrow`, `Due Mon 14 Dec · 2d late`. */
export function dateChips(
  scheduled: string | null,
  deadline: string | null,
  today: string,
  done: boolean,
): DateChip[] {
  const chips: DateChip[] = [];
  for (const [kind, iso] of [
    ["scheduled", scheduled],
    ["deadline", deadline],
  ] as const) {
    if (!iso) continue;
    const offset = daysBetween(today, iso);
    const day =
      offset === 0 && !done ? "today" : offset === 1 && !done ? "tomorrow" : shortDateLabel(iso);
    const late = offset < 0 && !done;
    chips.push({
      kind,
      label: `${kind === "scheduled" ? "Sched" : "Due"} ${day}${late ? ` · ${-offset}d late` : ""}`,
      state: done ? "done" : late ? "late" : offset === 0 ? "today" : "",
    });
  }
  return chips;
}
