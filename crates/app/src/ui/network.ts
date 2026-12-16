// The Network panel: which pages link here, where this page links to, and
// which pages mention its title without a link.

import type { PagesApi, PageSummary } from "../pages";
import { create } from "./dom";

interface Connected {
  noteId: string;
  title: string;
  headingPos: number | null;
  context: string;
}

export interface NetworkData {
  title: string;
  from: Connected[];
  to: Connected[];
  mentions: Connected[];
  /** Links whose page does not exist yet. */
  missing: string[];
}

const SVG = "http://www.w3.org/2000/svg";
const GRAPH_LIMIT = 10;
const LINK_LIMIT = 100;

/** The targets of the `[[…]]` links in `source`, each once. */
export function linkTargets(source: string): string[] {
  const targets = new Set<string>();
  for (const match of source.matchAll(/\[\[([^\]\n]+)\](?:\[[^\]\n]*\])?\]/g)) {
    targets.add(match[1].trim());
  }
  return [...targets].slice(0, LINK_LIMIT);
}

export async function loadNetwork(
  api: PagesApi,
  pages: PageSummary[],
  noteId: string,
  title: string,
  source: string,
): Promise<NetworkData> {
  const titles = new Map(pages.map((page) => [page.noteId, page.title]));
  const [backlinks, hits, resolved] = await Promise.all([
    api.backlinks(noteId),
    title.length >= 4 ? api.search(title, 30) : Promise.resolve([]),
    Promise.all(
      linkTargets(source).map(async (target) => ({
        target,
        link: await api.resolveLink(target),
      })),
    ),
  ]);
  const from = new Map<string, Connected>();
  for (const link of backlinks) {
    if (link.noteId === noteId || from.has(link.noteId)) continue;
    from.set(link.noteId, {
      noteId: link.noteId,
      title: link.pageTitle,
      headingPos: link.headingPos,
      context: link.headingTitle ?? "",
    });
  }
  const to = new Map<string, Connected>();
  const missing: string[] = [];
  for (const { target, link } of resolved) {
    if (link.kind === "missing") missing.push(target);
    if (link.kind !== "page" || link.noteId === noteId || to.has(link.noteId)) continue;
    to.set(link.noteId, {
      noteId: link.noteId,
      title: titles.get(link.noteId) ?? target,
      headingPos: link.headingPos,
      context: "",
    });
  }
  const mentions = new Map<string, Connected>();
  for (const hit of hits) {
    if (hit.noteId === noteId || from.has(hit.noteId) || mentions.has(hit.noteId)) continue;
    mentions.set(hit.noteId, {
      noteId: hit.noteId,
      title: hit.pageTitle,
      headingPos: hit.headingPos,
      context: hit.headingTitle ?? "",
    });
  }
  return {
    title,
    from: [...from.values()],
    to: [...to.values()],
    mentions: [...mentions.values()],
    missing,
  };
}

function svg(name: string, attributes: Record<string, string | number>, text?: string): SVGElement {
  const node = document.createElementNS(SVG, name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
  if (text !== undefined) node.textContent = text;
  return node;
}

function cut(text: string, length: number): string {
  return text.length > length ? `${text.slice(0, length - 1)}…` : text;
}

function graph(data: NetworkData, open: (noteId: string) => void): SVGElement | null {
  const around = new Map<string, { title: string; out: boolean; in: boolean }>();
  for (const page of data.to) around.set(page.noteId, { title: page.title, out: true, in: false });
  for (const page of data.from) {
    const known = around.get(page.noteId);
    around.set(page.noteId, { title: page.title, out: known?.out ?? false, in: true });
  }
  const list = [...around.entries()].slice(0, GRAPH_LIMIT);
  if (list.length === 0) return null;
  const [cx, cy, radius] = [174, 130, 78];
  const root = svg("svg", {
    class: "graph",
    viewBox: "0 0 348 260",
    role: "img",
    "aria-label": `${list.length} connected ${list.length === 1 ? "page" : "pages"}`,
  });
  const marker = svg("marker", {
    id: "graph-arrow",
    viewBox: "0 0 8 8",
    refX: 6,
    refY: 4,
    markerWidth: 6,
    markerHeight: 6,
    orient: "auto-start-reverse",
  });
  marker.append(svg("path", { d: "M0 0L8 4L0 8z", class: "graph-arrow" }));
  const defs = svg("defs", {});
  defs.append(marker);
  root.append(defs);
  const nodes: SVGElement[] = [];
  list.forEach(([noteId, page], index) => {
    const angle = -Math.PI / 2 + (2 * Math.PI * index) / list.length;
    const [dx, dy] = [Math.cos(angle), Math.sin(angle)];
    const line = svg("line", {
      class: "graph-edge",
      x1: cx + 14 * dx,
      y1: cy + 14 * dy,
      x2: cx + (radius - 10) * dx,
      y2: cy + (radius - 10) * dy,
    });
    if (page.out) line.setAttribute("marker-end", "url(#graph-arrow)");
    if (page.in) line.setAttribute("marker-start", "url(#graph-arrow)");
    root.append(line);
    const node = svg("g", { class: "graph-node" });
    const [x, y] = [cx + radius * dx, cy + radius * dy];
    const right = dx >= -0.01;
    node.append(
      svg("title", {}, page.title),
      // A wider invisible circle, so a finger can hit it.
      svg("circle", { class: "graph-hit", cx: x, cy: y, r: 20 }),
      svg("circle", { cx: x, cy: y, r: 6 }),
      svg(
        "text",
        { x: x + (right ? 11 : -11), y: y + 4, "text-anchor": right ? "start" : "end" },
        cut(page.title, 14),
      ),
    );
    node.addEventListener("click", () => open(noteId));
    nodes.push(node);
  });
  const centre = svg("g", { class: "graph-centre" });
  centre.append(
    svg("circle", { cx, cy, r: 10 }),
    svg("text", { x: cx, y: cy + 28, "text-anchor": "middle" }, cut(data.title, 24)),
  );
  root.append(...nodes, centre);
  return root;
}

export function renderNetwork(
  host: HTMLElement,
  data: NetworkData,
  open: (noteId: string, headingPos: number | null) => void,
  createPage: (title: string) => void,
): void {
  host.replaceChildren();
  const summary = create("p", "network-summary", "Pages connected to ");
  summary.append(create("b", "", data.title));
  host.append(summary);
  const drawing = graph(data, (noteId) => open(noteId, null));
  if (drawing) host.append(drawing);

  const section = (title: string, rows: Connected[], empty: string) => {
    const heading = create("h3", "network-heading", title);
    heading.append(create("span", "", String(rows.length)));
    host.append(heading);
    if (rows.length === 0) host.append(create("p", "network-empty", empty));
    for (const row of rows) {
      const button = create("button", "network-row");
      button.type = "button";
      button.append(create("span", "network-title", row.title));
      if (row.context) button.append(create("span", "network-context", row.context));
      button.addEventListener("click", () => open(row.noteId, row.headingPos));
      host.append(button);
    }
  };
  section(
    "Linked from",
    data.from,
    `No page links here yet. Write [[${data.title}]] on another page to link to this one.`,
  );
  section("Links to", data.to, "This page links to no other page yet. Type [[Page title]] to link one.");
  if (data.missing.length > 0) {
    const heading = create("h3", "network-heading", "Not created yet");
    heading.append(create("span", "", String(data.missing.length)));
    host.append(heading);
    for (const target of data.missing) {
      const button = create("button", "network-row");
      button.type = "button";
      button.append(
        create("span", "network-title", target),
        create("span", "network-context", "Create this page"),
      );
      button.disabled = /^id:/i.test(target);
      button.addEventListener("click", () => createPage(target));
      host.append(button);
    }
  }
  section("Unlinked mentions", data.mentions, "No other page mentions this title without a link.");
}
