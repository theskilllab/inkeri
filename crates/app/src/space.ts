// "My devices": keeps this device's pages the same as the paired devices'.
//
// The hub (`crates/p2p/src/live.rs`) holds the list of one person's pages
// and syncs every note on it. This file is the app's side: it puts the
// app's pages on the list, makes pages for notes that arrive from other
// devices, and carries changes between the page store and the hub for pages
// that are not open in an editor. A page that is open is the editor's job
// (`live.ts`).
//
// Nothing here touches the DOM, so the logic runs in Node for tests.

import type { LiveLink, LiveResponse } from "./live";
import type { PageDoc, PageKind, PagesApi } from "./pages";

/** How syncing is going; see `crates/p2p/src/live.rs`. */
export interface SyncInfo {
  /** The person chose to work offline. */
  offline: boolean;
  /** How many devices and always-on peers are connected. */
  reach: number;
  /** How many notes one of those is not known to have as they are here. */
  waiting: number;
  relay: { own: string | null; connected: boolean };
}

export interface SpaceInfo {
  /** False once the hub went away, until it answers again. */
  reachable: boolean;
  sync: SyncInfo;
  paired: boolean;
  /** What this device is called; `null` until it was given a name. */
  name: string | null;
  /** What the person calls themself, for people they share a page with. */
  person: string | null;
  /** Your other devices. */
  devices: number;
  others: { id: string; name: string | null; linked: boolean; /** Seconds since 1970. */ seen?: number | null }[];
  /** How many of them are connected now. */
  linked: number;
  /** Always-on peers: they keep changes for devices that are away. */
  peers: number;
  /** How many of them are connected now. */
  peersLinked: number;
  pages: number;
}

/** What the hub answered when a page was put on the list. */
export interface Bound {
  /** The text the app gave. */
  source: string;
  /** The version `source` stands for, when it stands for one. */
  own: string | null;
  /** The note's text, which may hold more than `source`. */
  text: string;
  version: string;
}

export interface SpaceHooks {
  /** The page is open in the editor; its text is the editor's to change. */
  isOpen(page: string): boolean;
  /**
   * For an open page whose editor is following the note: the version
   * `source` stands for, or `null` when the editor is ahead of what the hub
   * has confirmed.
   */
  followedVersion(page: string, source: string): string | null | undefined;
  /** Pages were made or changed by other devices. */
  onPagesChanged(): void;
  /** A page that is open was put on the list. */
  onBound(page: string, bound: Bound): void;
  /** The pairing or its devices changed. */
  onInfo(info: SpaceInfo): void;
  /**
   * A page that is open was deleted on another device. The app leaves it;
   * the page itself is removed right after.
   */
  onGone(page: string): Promise<void>;
  /** The folders that were made by hand here. */
  folders(): string[];
  /** Folders were made or deleted on another device; these are left. */
  onFolders(paths: string[]): void;
  /** The text a journal day starts from, the same on every device. */
  journalSeed(date: string): string;
}

interface Listed {
  doc: string;
  kind: PageKind;
  date: string | null;
  page: string | null;
}

/** A text in the page store and the version of the note it stands for. */
interface Known {
  text: string;
  version: string;
}

export const UNPAIRED: SpaceInfo = {
  reachable: true,
  sync: { offline: false, reach: 0, waiting: 0, relay: { own: null, connected: false } },
  paired: false,
  name: null,
  person: null,
  devices: 0,
  others: [],
  linked: 0,
  peers: 0,
  peersLinked: 0,
  pages: 0,
};

const RECONCILE_DELAY_MS = 150;
const PULL_DELAY_MS = 120;
/** A note that was listed but has not arrived yet is looked at again. */
const RETRY_MS = 1500;

export class SpaceSync {
  info: SpaceInfo = UNPAIRED;
  private readonly link: LiveLink;
  /** The page store itself, not the wrapped one, so sync does not loop. */
  private readonly pages: PagesApi;
  private readonly hooks: SpaceHooks;
  /** Pages on the list. */
  private readonly bound = new Set<string>();
  /**
   * For each bound page: the store's text and the version it stands for.
   * Kept exact: every write to the store sets or removes the entry. Without
   * an entry the store's text is not known to match any version.
   */
  private readonly known = new Map<string, Known>();
  /** Pages deleted on another device that this one has yet to remove. */
  private gone: string[] = [];
  /** Everything that talks to the hub or writes the store runs in turn. */
  private queue: Promise<void> = Promise.resolve();
  private reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pullTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly unsubscribe: () => void;
  private closed = false;
  /** Ends the wait of a running `join`. */
  private leaving: (() => void) | null = null;

  constructor(link: LiveLink, pages: PagesApi, hooks: SpaceHooks) {
    this.link = link;
    this.pages = pages;
    this.hooks = hooks;
    this.unsubscribe = link.onEvent((event) => {
      if (this.closed) return;
      if (event.event === "space-page" || event.event === "space" || event.event === "space-gone") {
        this.reconcileSoon(RECONCILE_DELAY_MS);
      } else if (event.event === "changed" && event.page && this.bound.has(event.page)) {
        this.pullSoon(event.page);
      } else if (event.event === "sync" && event.sync) {
        this.setInfo({ ...this.info, reachable: true, sync: event.sync as SyncInfo });
      } else if (event.event === "closed") {
        this.setInfo({ ...this.info, reachable: false });
        // The hub went away and may come back with changes.
        this.reconcileSoon(RETRY_MS);
      }
    });
  }

  close(): void {
    this.closed = true;
    this.unsubscribe();
    if (this.reconcileTimer !== null) clearTimeout(this.reconcileTimer);
    for (const timer of this.pullTimers.values()) clearTimeout(timer);
    this.pullTimers.clear();
  }

  /** The store's text for a bound page and the version it stands for. */
  knownFor(page: string): Known | null {
    return this.known.get(page) ?? null;
  }

  isBound(page: string): boolean {
    return this.bound.has(page);
  }

  /** Resolves when everything asked so far is done. */
  settled(): Promise<void> {
    return this.queue;
  }

  private run(task: () => Promise<void>): Promise<void> {
    const next = this.queue.then(async () => {
      if (this.closed) return;
      try {
        await task();
      } catch {
        // The hub is unreachable or a page went away. Everything here is
        // repeated by the next reconcile.
      }
    });
    this.queue = next;
    return next;
  }

  private async ask(message: Record<string, unknown>): Promise<LiveResponse> {
    const answer = await this.link.request(message);
    if (!answer.ok) throw new Error(answer.error ?? "the request failed");
    return answer;
  }

  private takeInfo(answer: LiveResponse): Listed[] {
    const listed = answer.paired ? ((answer.pages as Listed[] | undefined) ?? []) : [];
    this.gone = answer.paired ? ((answer.gone as string[] | undefined) ?? []) : [];
    const sync = (answer.sync as SyncInfo | undefined) ?? UNPAIRED.sync;
    const person = typeof answer.person === "string" ? answer.person : null;
    this.setInfo(answer.paired
      ? {
          reachable: true,
          sync,
          paired: true,
          name: typeof answer.name === "string" ? answer.name : null,
          person,
          devices: Number(answer.devices ?? 0),
          others: (answer.others as SpaceInfo["others"] | undefined) ?? [],
          linked: Number(answer.linked ?? 0),
          peers: Number(answer.peers ?? 0),
          peersLinked: Number(answer.peers_linked ?? 0),
          pages: listed.length,
        }
      : { ...UNPAIRED, person, sync });
    return listed;
  }

  private setInfo(info: SpaceInfo): void {
    if (JSON.stringify(info) === JSON.stringify(this.info)) return;
    this.info = info;
    this.hooks.onInfo(info);
  }

  /** Looks for the other devices at once. */
  async syncNow(): Promise<void> {
    this.takeInfo(await this.ask({ op: "sync-now" }));
  }

  /** Stops syncing, or goes on. */
  async setOffline(offline: boolean): Promise<void> {
    this.takeInfo(await this.ask({ op: "sync-offline", offline }));
  }

  /** Uses this relay, or the public ones when it is empty. */
  async setRelay(address: string): Promise<void> {
    this.takeInfo(await this.ask({ op: "sync-relay", address }));
  }

  /**
   * Makes a code that lets one other device ask to be added. This device
   * becomes a space of its own first if it is not in one.
   */
  async offer(name: string): Promise<{ code: string; seconds: number }> {
    const answer = await this.ask({ op: "pair-offer", name });
    await this.reconcile();
    return { code: String(answer.code), seconds: Number(answer.seconds) };
  }

  /** The person's answer to a device that asked to be added. */
  async answer(device: string, allow: boolean): Promise<void> {
    await this.ask({ op: "pair-answer", device, allow });
  }

  /** Takes the code back; a device that is asking is turned away. */
  async shut(): Promise<void> {
    await this.ask({ op: "pair-shut" });
  }

  /**
   * Pairs this device with the one that showed `code`: asks to be let in,
   * reports the number both devices show, and waits for the answer.
   */
  async join(code: string, name: string, onNumber?: (number: string) => void): Promise<SpaceInfo> {
    let stop = () => {};
    const done = new Promise<void>((resolve, reject) => {
      const unsubscribe = this.link.onEvent((event) => {
        if (event.event === "closed") reject(new Error("the sync service went away"));
        else if (event.event !== "pair-done") return;
        else if (event.ok) resolve();
        else reject(new Error(event.error ?? "the devices were not paired"));
      });
      this.leaving = () => reject(new Error("Pairing was cancelled."));
      stop = () => {
        unsubscribe();
        this.leaving = null;
      };
    });
    // Also when the request below fails first.
    done.catch(() => undefined);
    try {
      const asked = await this.ask({ op: "pair-join", code, name });
      onNumber?.(String(asked.number));
      await done;
    } finally {
      stop();
    }
    // Pages that were on a list this device left are put on the new one.
    this.bound.clear();
    this.known.clear();
    await this.reconcile();
    return this.info;
  }

  /** Stops waiting to be let in. */
  async leave(): Promise<void> {
    await this.ask({ op: "pair-leave" });
    this.leaving?.();
  }

  /** Gives this device a name the others show. */
  async rename(name: string): Promise<void> {
    this.takeInfo(await this.ask({ op: "space-name", name }));
  }

  /** What the person is called for people they share a page with. */
  async introduce(name: string): Promise<void> {
    this.takeInfo(await this.ask({ op: "person-name", name }));
  }

  /** Starts using the always-on peer that printed `code`. */
  async addPeer(code: string): Promise<SpaceInfo> {
    this.takeInfo(await this.ask({ op: "space-peer-add", code }));
    return this.info;
  }

  private reconcileSoon(delay: number): void {
    if (this.closed) return;
    if (this.reconcileTimer !== null) clearTimeout(this.reconcileTimer);
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = null;
      void this.reconcile();
    }, delay);
  }

  /**
   * Makes the app's pages and the list agree: every note on the list has a
   * page here, and every page here is on the list.
   */
  reconcile(): Promise<void> {
    return this.run(async () => {
      const answer = await this.ask({ op: "space" });
      const listed = this.takeInfo(answer);
      if (!this.info.paired) return;
      // Pages matter more: they go on whatever is wrong with a folder.
      await this.agreeOnFolders(answer).catch(() => undefined);
      let changed = await this.removeGone();
      const rows = await this.pages.listPages();
      const byId = new Map(rows.map((row) => [row.noteId, row]));
      const journals = new Map(
        rows.filter((row) => row.kind === "journal" && row.journalDate).map((row) => [row.journalDate!, row]),
      );
      // A page that could not be removed is at least not put back.
      const handled = new Set<string>(this.gone);
      let waiting = false;
      try {
        for (const entry of listed) {
          if (entry.page && byId.has(entry.page)) {
            // The note has its page. Bring the store up to date unless the
            // page is open, where the editor does that.
            handled.add(entry.page);
            this.bound.add(entry.page);
            if (!this.hooks.isOpen(entry.page)) changed = (await this.pull(entry.page)) || changed;
            continue;
          }
          const sameDay = entry.kind === "journal" && entry.date ? journals.get(entry.date) : undefined;
          if (sameDay) {
            // This device has that day too: the hub puts the two together.
            handled.add(sameDay.noteId);
            changed = (await this.add(sameDay.noteId, "journal", entry.date)) || changed;
            continue;
          }
          const arrived = await this.ask({ op: "space-text", doc: entry.doc });
          if (!arrived.ready) {
            waiting = true;
            continue;
          }
          const text = String(arrived.text ?? "");
          const journal = entry.kind === "journal" ? entry.date : null;
          const created = journal
            ? await this.pages.createJournal(journal, text)
            : await this.pages.createPage(text);
          changed = true;
          if (journal && created.source !== text) {
            // The day was begun here since the pages were listed.
            handled.add(created.noteId);
            await this.add(created.noteId, "journal", journal);
            continue;
          }
          const adopted = await this.ask({ op: "space-adopt", page: created.noteId, doc: entry.doc });
          handled.add(created.noteId);
          this.bound.add(created.noteId);
          await this.store(created.noteId, text, String(adopted.text ?? ""), String(adopted.version));
        }
        for (const row of rows) {
          if (handled.has(row.noteId)) continue;
          try {
            changed = (await this.add(row.noteId, row.kind, row.journalDate)) || changed;
          } catch {
            // One page the hub refuses must not hold back the rest.
          }
        }
      } finally {
        // Also when the hub went away halfway: what arrived is in the store.
        if (changed) this.hooks.onPagesChanged();
      }
      if (waiting) this.reconcileSoon(RETRY_MS);
    });
  }

  /**
   * Makes the folders here and on the list agree. One the list has never heard
   * of was made here before pairing, or while the hub was away.
   */
  private async agreeOnFolders(answer: LiveResponse): Promise<void> {
    let listed = (answer.folders as Record<string, boolean> | undefined) ?? {};
    const here = this.hooks.folders();
    const fresh = here.filter((path) => !(path in listed));
    if (fresh.length > 0) {
      const added = await this.ask({
        op: "space-folders",
        set: Object.fromEntries(fresh.map((path) => [path, true])),
      });
      listed = (added.folders as Record<string, boolean> | undefined) ?? {};
    }
    const agreed = Object.keys(listed).filter((path) => listed[path]).sort();
    if (JSON.stringify(agreed) !== JSON.stringify([...here].sort())) this.hooks.onFolders(agreed);
  }

  /** Folders were made (`true`) or deleted here; the hook has them already. */
  setFolders(set: Record<string, boolean>): Promise<void> {
    if (!this.info.paired || Object.keys(set).length === 0) return Promise.resolve();
    return this.run(async () => this.agreeOnFolders(await this.ask({ op: "space-folders", set })));
  }

  /** Removes the pages whose notes were deleted on another device. */
  private async removeGone(): Promise<boolean> {
    const removed: string[] = [];
    for (const page of this.gone) {
      try {
        if (this.hooks.isOpen(page)) await this.hooks.onGone(page);
        await this.pages.deletePage(page);
        this.bound.delete(page);
        this.known.delete(page);
        removed.push(page);
      } catch {
        // A store that cannot delete keeps the page; it stays reported.
      }
    }
    if (removed.length === 0) return false;
    await this.ask({ op: "space-forget", pages: removed });
    this.gone = this.gone.filter((page) => !removed.includes(page));
    return true;
  }

  /**
   * Deletes a page here and on every paired device. The hub is told first:
   * a page removed only here would be sent back by the others.
   */
  private async remove(page: string): Promise<void> {
    if (this.info.paired && this.bound.has(page)) {
      await this.ask({ op: "space-remove", page });
      this.bound.delete(page);
      this.known.delete(page);
      const pending = this.pullTimers.get(page);
      if (pending) clearTimeout(pending);
      this.pullTimers.delete(page);
    }
    await this.pages.deletePage(page);
  }

  /**
   * Records `text` as the store's text for `page`, writing it when the
   * store holds `current` instead.
   */
  private async store(page: string, current: string, text: string, version: string): Promise<boolean> {
    if (current !== text) await this.pages.savePage(page, text);
    this.known.set(page, { text, version });
    return current !== text;
  }

  /** Puts one of the app's pages on the list. Returns whether its text changed. */
  private async add(page: string, kind: PageKind, date: string | null): Promise<boolean> {
    const local = await this.pages.openPage(page);
    if (!local) return false;
    const source = local.source;
    const answer = await this.ask({
      op: "space-add",
      page,
      kind,
      date,
      source,
      seed: kind === "journal" && date ? this.hooks.journalSeed(date) : "",
    });
    this.bound.add(page);
    const text = String(answer.text ?? "");
    const version = String(answer.version);
    if (this.hooks.isOpen(page)) {
      // The editor may be ahead of `source`; it takes it from here.
      this.known.delete(page);
      this.hooks.onBound(page, {
        source,
        own: typeof answer.own === "string" ? answer.own : null,
        text,
        version,
      });
      return false;
    }
    return this.store(page, source, text, version);
  }

  private pullSoon(page: string): void {
    const pending = this.pullTimers.get(page);
    if (pending) clearTimeout(pending);
    this.pullTimers.set(
      page,
      setTimeout(() => {
        this.pullTimers.delete(page);
        void this.run(async () => {
          if (this.hooks.isOpen(page)) return;
          if (await this.pull(page)) this.hooks.onPagesChanged();
        });
      }, PULL_DELAY_MS),
    );
  }

  /** Brings the store's text for a page up to the note's. */
  private async pull(page: string): Promise<boolean> {
    const opened = await this.ask({ op: "open", page });
    if (!opened.live || typeof opened.text !== "string") return false;
    const local = await this.pages.openPage(page);
    if (!local) return false;
    return this.store(page, local.source, opened.text, String(opened.version));
  }

  /**
   * The app saved a page. `before` is what the store held until then, when
   * it was read.
   */
  private saved(doc: PageDoc, before: string | null): void {
    const page = doc.noteId;
    const source = doc.source;
    if (!this.info.paired) return;
    if (this.hooks.isOpen(page)) {
      // The editor reports its own edits. Remember the pair only when the
      // editor says this text stands for a version.
      const version = this.hooks.followedVersion(page, source);
      if (version) this.known.set(page, { text: source, version });
      else this.known.delete(page);
      return;
    }
    void this.run(async () => {
      // Checked here, in turn: a page saved right after it was made is
      // still being put on the list when the save arrives.
      if (!this.bound.has(page)) return;
      let base = this.known.get(page);
      if (!base || (before !== null && base.text !== before)) {
        // Not known which version the store's text stood for. If it is the
        // note's text, it stood for the note's version.
        const opened = await this.ask({ op: "open", page });
        if (typeof opened.text !== "string") return;
        base = { text: opened.text, version: String(opened.version) };
      }
      const answer = await this.ask({ op: "space-put", page, base: base.version, source });
      const merged = typeof answer.text === "string" ? answer.text : source;
      if (await this.store(page, source, merged, String(answer.version))) {
        this.hooks.onPagesChanged();
      }
    });
  }

  /** The app made a page. */
  private created(doc: PageDoc, kind: PageKind, date: string | null): void {
    if (!this.info.paired) return;
    void this.run(async () => {
      if (this.bound.has(doc.noteId)) return;
      if (await this.add(doc.noteId, kind, date)) this.hooks.onPagesChanged();
    });
  }

  /** Puts a page on the list that the app made through the unwrapped store. */
  track(page: string): Promise<void> {
    if (!this.info.paired) return Promise.resolve();
    return this.run(async () => {
      const row = (await this.pages.listPages()).find((candidate) => candidate.noteId === page);
      if (row && (await this.add(page, row.kind, row.journalDate))) this.hooks.onPagesChanged();
    });
  }

  /**
   * The page store as the rest of the app should use it: the same store,
   * with every page it makes or saves carried to the paired devices.
   */
  wrap(): PagesApi {
    const pages = this.pages;
    const before = async (page: string): Promise<string | null> => {
      if (!this.info.paired || this.hooks.isOpen(page) || this.known.has(page)) return null;
      return (await pages.openPage(page))?.source ?? null;
    };
    return {
      ...pages,
      listPages: () => pages.listPages(),
      openPage: (noteId) => pages.openPage(noteId),
      journalPage: (date) => pages.journalPage(date),
      agenda: (query) => pages.agenda(query),
      openTodos: (limit, today) => pages.openTodos(limit, today),
      recentlyDone: (limit) => pages.recentlyDone(limit),
      search: (query, limit) => pages.search(query, limit),
      backlinks: (noteId) => pages.backlinks(noteId),
      resolveLink: (target) => pages.resolveLink(target),
      savePage: async (noteId, source) => {
        const previous = await before(noteId);
        const doc = await pages.savePage(noteId, source);
        this.saved(doc, previous);
        return doc;
      },
      renamePage: async (noteId, title) => {
        const previous = await before(noteId);
        const doc = await pages.renamePage(noteId, title);
        this.saved(doc, previous);
        return doc;
      },
      createJournal: async (date, source) => {
        const doc = await pages.createJournal(date, source);
        // Does nothing for a day that is on the list already.
        this.created(doc, "journal", date);
        return doc;
      },
      createPage: async (source) => {
        const doc = await pages.createPage(source);
        this.created(doc, "page", null);
        return doc;
      },
      // After whatever is still on its way for this page.
      deletePage: (noteId) => this.queue.then(() => this.remove(noteId)),
    };
  }
}
