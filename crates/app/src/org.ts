import type {
  AgendaResponse,
  OrgDocument,
  ParseResponse,
  PlanningUpdateResponse,
  TodoUpdateResponse,
} from "./types";
import { DEFAULT_KEYWORDS } from "./types";
import type { WasmBridge } from "./wasm";

export class OrgClient {
  constructor(private readonly bridge: WasmBridge) {}

  parse(source: string): OrgDocument {
    return this.expect<ParseResponse>({
      op: "parse",
      source,
      keywords: DEFAULT_KEYWORDS,
    }).document;
  }

  agenda(source: string, from?: string, to?: string): AgendaResponse {
    return this.expect<AgendaResponse>({
      op: "agenda",
      source,
      from,
      to,
      keywords: DEFAULT_KEYWORDS,
    });
  }

  planningUpdate(
    planningLine: string | null,
    kind: "scheduled" | "deadline" | "closed",
    date: string | null,
  ): PlanningUpdateResponse {
    return this.expect<PlanningUpdateResponse>({
      op: "planning_update",
      planning_line: planningLine,
      kind,
      date,
    });
  }

  todoUpdate(
    source: string,
    heading: number,
    state: "done" | "open",
    date: string,
  ): TodoUpdateResponse {
    return this.expect<TodoUpdateResponse>({
      op: "todo_update",
      source,
      heading,
      state,
      date,
      keywords: DEFAULT_KEYWORDS,
    });
  }

  private expect<T extends { ok: true }>(payload: unknown): T {
    const response = this.bridge.request(payload);
    if (!response.ok) {
      const error = new Error(response.error) as Error & { reason?: string };
      error.reason = response.reason;
      throw error;
    }
    return response as unknown as T;
  }
}
