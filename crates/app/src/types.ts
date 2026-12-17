// Wire types for the Rust bridge. These mirror `crates/core/src/bridge.rs`;
// the TypeScript side does not parse org source itself.

export interface DateValue {
  year: number;
  month: number;
  day: number;
}

export interface ClockValue {
  hour: number;
  minute: number;
}

export interface TimestampValue {
  kind: "Active" | "Inactive";
  date: DateValue;
  time: ClockValue | null;
  end: unknown | null;
  repeater: unknown | null;
  warning: unknown | null;
}

export interface Planning {
  scheduled: TimestampValue | null;
  deadline: TimestampValue | null;
  closed: TimestampValue | null;
}

export interface BodyLineState {
  line: number;
  eligible: boolean;
  reason: string | null;
}

export interface TodoKeywordList {
  open: string[];
  done: string[];
}

export interface Heading {
  level: number;
  keyword: string | null;
  priority: string | null;
  title: string;
  tags: string[];
  planning: Planning;
  planningLine: string | null;
  properties: Record<string, string>;
  content: string;
  raw: string;
  line: number;
  bodyLines: BodyLineState[];
}

export interface Diagnostic {
  line: number;
  severity: "Info" | "Warning";
  code: string;
  message: string;
}

export interface OrgDocument {
  preamble: string[];
  headings: Heading[];
  diagnostics: Diagnostic[];
  endsWithNewline: boolean;
  todoKeywords: TodoKeywordList;
}

// Position of the source heading this edit rebases, or null for a heading
// that was added in the editor and has no source counterpart. The ordered
// list of edits IS the new outline: a source heading left out of the list
// is deleted, and the list order is the remembered heading order.
export interface HeadingEdit {
  index: number | null;
  level: number;
  keyword: string | null;
  priority: string | null;
  title: string;
  tags: string[];
  planning: string | null;
  properties: Record<string, string>;
  content: string;
}

export interface AgendaEntry {
  headingIndex: number;
  kind: "SCHEDULED" | "DEADLINE" | "CLOSED" | "TIMESTAMP";
  date: string;
  time: string | null;
  title: string;
  keyword: string | null;
  state: "open" | "done" | "cancelled" | null;
}

export interface OpenTodo {
  headingIndex: number;
  title: string;
  keyword: string | null;
  scheduled: string | null;
  deadline: string | null;
}

export interface ParseResponse {
  ok: true;
  document: OrgDocument;
}

export interface RenderResponse {
  ok: true;
  source: string;
  document: OrgDocument;
}

export interface AgendaResponse {
  ok: true;
  entries: AgendaEntry[];
  openTodos: OpenTodo[];
}

export interface PlanningUpdateResponse {
  ok: true;
  planningLine: string | null;
  planning: Planning;
}

export interface PromoteLineResponse {
  ok: true;
  source: string;
  document: OrgDocument;
  heading: number;
  movedLines: number;
  title: string;
}

export interface TodoUpdateResponse {
  ok: true;
  source: string;
}

export interface ErrorResponse {
  ok: false;
  error: string;
  reason?: string;
}

export type BridgeResponse =
  | ParseResponse
  | RenderResponse
  | AgendaResponse
  | PlanningUpdateResponse
  | PromoteLineResponse
  | TodoUpdateResponse
  | ErrorResponse;

export const DEFAULT_KEYWORDS = {
  open: ["TODO", "NEXT", "WAIT"],
  done: ["DONE", "CANCELLED"],
};
