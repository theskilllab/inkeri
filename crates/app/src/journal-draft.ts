/**
 * The text of a day that turned out to exist, with what was typed here in a
 * draft of it added at the end. `template` is what the draft started from.
 */
export function joinDraft(day: string, draft: string, template: string): string {
  const typed = draft.startsWith(template) ? draft.slice(template.length) : draft;
  if (draft === day || typed.trim() === "") return day;
  return `${day}${day === "" || day.endsWith("\n") ? "" : "\n"}${typed}`;
}
