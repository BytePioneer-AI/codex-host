import { z } from "zod";
import {
  harnessCommandCatalogSchema,
  REMOTE_PEER_ID_PATTERN,
  remotePeerHostId,
  skillsListResultSchema,
  threadCommandExecuteParamsSchema,
  threadCommandExecuteResultSchema,
  threadOwnershipSchema,
  type HarnessCommandCatalog,
  type SkillsListParams,
  type SkillsListResult,
  type WebThreadMarkdownResult,
} from "@codexhost/shared-contracts";
import { ChHarnessCatalog } from "./ch-harness-catalog.ts";
import { requireDirectCommand } from "./ch-harness-commands.ts";
import { ChRealtime } from "./ch-realtime.ts";
import { nextCatalogCursor, readSessionPage } from "./ch-session-page.ts";
import { ChThreadHistory } from "./ch-thread-history.ts";
import { readThreadMarkdown } from "./ch-thread-markdown.ts";
import type { ChThread } from "./ch-thread-view.ts";
import { ChThreadTree } from "./ch-thread-tree.ts";
import { harnessIconStyles } from "./harness-icon-styles.ts";
import type { ClientThreadPinReorder } from "@codexhost/shared-contracts";
import { reorderPins } from "./ch-pinned-threads.ts";
import type { PeerChHostClient } from "./peer-ch-host-client.ts";
import { remoteThreadRowSchema } from "./remote-session-history.ts";
import type { ProjectionListener } from "./session-log.ts";
import { SessionListTiming } from "./session-list-timing.ts";
import { EventHub, RpcError, isMethodUnavailableError } from "./transport.ts";
import { WebHarnessPreferences } from "./harness-preferences.ts";

const MAX_CATALOG_PAGES = 100;
const REMOTE_THREAD_DEBOUNCE_MS = 450;
const legacyListPageSchema = z.object({
  data: z.array(remoteThreadRowSchema),
  nextCursor: z.string().nullable(),
});

export interface PeerThreadProjector {
  projectInput(content: unknown[]): unknown[];
  projectImage(path: string, projectionKey: string): unknown;
  projectText?: (text: string) => string;
}

export interface PeerThreadSourceOptions {
  hostId: string;
  host: PeerChHostClient;
  onCatalogChanged(): unknown;
  onThreadChanged(threadId: string): unknown;
  onThreadInteraction?: (threadId: string) => unknown;
  onThreadStatusChanged?: (threadId: string) => unknown;
  onThreadConfigurationChanged?: (threadId: string) => void;
  onUsageChanged?: (threadId: string) => void;
  onCatalogInspectionChanged?: () => void;
  onSkillsChanged?: () => void;
  onConnection(online: boolean): void;
  onReset?: (epoch: string, full: boolean) => void;
  onProjection?: ProjectionListener;
  /** Optional attachment/image projector; when omitted, remote images are never read locally. */
  projector?: (threadId: string) => PeerThreadProjector;
}

export interface PeerThreadListResult {
  rows: ChThread[];
  harnessIds: ReadonlyMap<string, string>;
  archivedIds: ReadonlySet<string>;
  pinnedIds: readonly string[];
  parents: Readonly<Record<string, string>>;
  ownershipAvailable: boolean;
  /** Ancestor thread IDs whose archived/unarchived state was not confirmed by this read. */
  retainedAncestorIds?: ReadonlySet<string>;
  /** Thread IDs explicitly confirmed unarchived during or before this read. */
  unarchivedIds?: ReadonlySet<string>;
  /** True when this list was superseded by an epoch roll, reset, or close and must be discarded. */
  stale?: boolean;
  /** True when tree/read could not be confirmed for the current epoch (transient error or epoch roll). */
  treeStale?: boolean;
}

export interface PeerHistoryMeta {
  row?: ChThread;
  harnessId?: string;
  onProjection?: ProjectionListener;
}

/** Per-Peer composition root reusing local ChRealtime, ChThreadHistory, ChHarnessCatalog, and ChThreadTree. */
export class PeerThreadSource {
  readonly hostId: string;
  readonly host: PeerChHostClient;
  readonly catalog: ChHarnessCatalog;
  /** New-thread Harness/Model defaults saved on the Peer itself, never the local Host's. */
  readonly preferences: WebHarnessPreferences;
  readonly tree: ChThreadTree;
  readonly realtime: ChRealtime;

  private readonly histories = new Map<string, ChThreadHistory>();
  private readonly knownRows = new Map<string, ChThread>();
  private readonly knownHarnesses = new Map<string, string>();
  private readonly pendingCommands = new Set<string>();
  private readonly stopCatalogInvalidation: () => void;
  private epoch: string | undefined;
  private listedForEpoch: string | undefined;
  private inFlightListEpoch: string | undefined;
  private skillsListUnavailable = false;
  private threadCommandsUnavailable = false;
  private harnessCommandsUnavailable = false;
  private externalHarnessCommandsUnavailable = false;
  private pinsUnavailable = false;
  private treeUnavailable = false;
  private treeEpoch: string | undefined;
  private treeGeneration = 0;
  private treeConfirmedGeneration: number | undefined;
  private listGeneration = 0;
  private confirmedAncestors = new Map<
    string,
    { row: ChThread; harnessId?: string; archived: boolean }
  >();
  private archiveSeq = 0;
  private readonly knownArchived = new Map<string, { archived: boolean; seq: number }>();
  private readonly restoredSeq = new Map<string, number>();
  private readonly deletedSeq = new Map<string, number>();
  private pinSeq = 0;
  private pinnedIds: string[] = [];
  private pinWrites: Promise<unknown> = Promise.resolve();
  private closed = false;

  get generation(): number {
    return this.listGeneration;
  }

  cachedPinnedIds(): readonly string[] {
    return [...this.pinnedIds];
  }

  /** Archive state confirmed by the catalog or a realtime archive notification. */
  archiveState(threadId: string): { readonly archived: boolean; readonly seq: number } | undefined {
    const known = this.knownArchived.get(threadId);
    return known ? { archived: known.archived, seq: known.seq } : undefined;
  }

  lastRestoredSeq(threadId: string): number | undefined {
    return this.restoredSeq.get(threadId);
  }

  lastDeletedSeq(threadId: string): number | undefined {
    return this.deletedSeq.get(threadId);
  }

  setArchived(threadId: string, archived: boolean): void {
    const seq = ++this.archiveSeq;
    this.knownArchived.set(threadId, { archived, seq });
    if (archived) this.restoredSeq.delete(threadId);
    else this.restoredSeq.set(threadId, seq);
    const cached = this.confirmedAncestors.get(threadId);
    if (cached) cached.archived = archived;
    if (archived && this.pinnedIds.includes(threadId)) {
      this.pinnedIds = this.pinnedIds.filter((id) => id !== threadId);
      this.pinSeq++;
    }
  }

  forgetDeleted(threadId: string): void {
    this.deletedSeq.set(threadId, ++this.archiveSeq);
    this.knownArchived.delete(threadId);
    this.restoredSeq.delete(threadId);
    this.confirmedAncestors.delete(threadId);
    this.tree.forget(threadId);
    if (this.pinnedIds.includes(threadId)) {
      this.pinnedIds = this.pinnedIds.filter((id) => id !== threadId);
      this.pinSeq++;
    }
  }

  async deleteSession(threadId: string): Promise<void> {
    if (this.closed) {
      throw new RpcError("remote/offline", "Remote peer host client is closed");
    }
    await this.host.request("thread/delete", { threadId });
    if (!this.closed) this.forgetDeleted(threadId);
  }

  private invalidateTree(nextEpoch: string | undefined, clearKnownArchived = false): void {
    this.treeGeneration++;
    this.listGeneration++;
    this.treeConfirmedGeneration = undefined;
    this.treeUnavailable = false;
    this.treeEpoch = nextEpoch;
    this.tree.clear();
    this.confirmedAncestors.clear();
    if (clearKnownArchived) {
      this.knownArchived.clear();
      this.pinnedIds = [];
      this.pinSeq++;
    }
  }

  constructor(private readonly options: PeerThreadSourceOptions) {
    this.hostId = options.hostId;
    this.host = options.host;
    // Isolated EventHub with no subscribers: never broadcasts local global harness-inspection-changed.
    const events = new EventHub("");
    this.preferences = new WebHarnessPreferences(options.host, events);
    this.catalog = new ChHarnessCatalog(
      options.host,
      events,
      undefined,
      this.preferences,
      undefined,
      () => options.host.manifestEpoch(),
    );
    this.stopCatalogInvalidation = options.host.realtime.subscribe((event) => {
      if (event.type === "harness-inspection-changed" || event.type === "hello") {
        options.onCatalogInspectionChanged?.();
      }
      if (
        event.type === "changed" &&
        (event.method === "codexhost/thread/configuration/updated" ||
          event.method === "thread/settings/updated")
      ) {
        options.onThreadConfigurationChanged?.(event.threadId);
      }
      if (event.type === "hello") {
        this.skillsListUnavailable = false;
        this.threadCommandsUnavailable = false;
        this.harnessCommandsUnavailable = false;
        this.externalHarnessCommandsUnavailable = false;
        this.pinsUnavailable = false;
        if (this.treeEpoch !== undefined && this.treeEpoch !== event.cursor.epoch) {
          this.invalidateTree(event.cursor.epoch, true);
        } else {
          this.treeEpoch = event.cursor.epoch;
          this.treeUnavailable = false;
        }
        options.onSkillsChanged?.();
      } else if (event.type === "skills-changed") {
        options.onSkillsChanged?.();
      }
    });
    this.tree = new ChThreadTree(options.host);
    this.realtime = new ChRealtime(
      options.host.realtime,
      {
        thread: async (threadId) => {
          await options.onThreadChanged(threadId);
        },
        interaction: async (threadId) => {
          await options.onThreadInteraction?.(threadId);
        },
        status: async (threadId) => {
          await options.onThreadStatusChanged?.(threadId);
        },
        usage: (threadId) => {
          options.onUsageChanged?.(threadId);
        },
        catalog: async (reason) => {
          if (
            reason === "hello" &&
            this.epoch !== undefined &&
            (this.listedForEpoch === this.epoch || this.inFlightListEpoch === this.epoch)
          ) {
            return;
          }
          await options.onCatalogChanged();
        },
        archived: (threadId, archived) => {
          this.setArchived(threadId, archived);
        },
        deleted: (threadId) => {
          this.forgetDeleted(threadId);
        },
        connection: (online) => {
          if (!online) {
            this.listedForEpoch = undefined;
            this.inFlightListEpoch = undefined;
            for (const view of this.histories.values()) view.invalidateRefresh();
          }
          options.onConnection(online);
        },
        reset: (epoch, full) => {
          if (full && this.epoch === epoch) {
            this.listedForEpoch = undefined;
            this.inFlightListEpoch = undefined;
            this.invalidateTree(epoch, false);
            for (const view of this.histories.values()) view.forgetKnownTurns();
          }
          if (this.epoch && this.epoch !== epoch) {
            this.listedForEpoch = undefined;
            this.inFlightListEpoch = undefined;
            this.invalidateTree(epoch, true);
            for (const view of this.histories.values()) {
              view.retire();
              view.log.reconnectFollowers();
            }
            this.histories.clear();
          } else if (this.treeEpoch === undefined) {
            this.treeEpoch = epoch;
          }
          this.epoch = epoch;
          options.onReset?.(epoch, full);
        },
        error: () => {},
      },
      { threadDebounceMs: REMOTE_THREAD_DEBOUNCE_MS },
    );
  }

  async listThreads(options?: {
    onPage?: (partial: PeerThreadListResult) => void;
  }): Promise<PeerThreadListResult> {
    const startEpoch = this.epoch ?? this.host.manifestEpoch();
    this.inFlightListEpoch = startEpoch;
    try {
      return await this.runListThreads(startEpoch, options?.onPage);
    } finally {
      if (this.inFlightListEpoch === startEpoch) {
        this.inFlightListEpoch = undefined;
      }
    }
  }

  private async runListThreads(
    startEpoch: string | undefined,
    onPage?: (partial: PeerThreadListResult) => void,
  ): Promise<PeerThreadListResult> {
    const rows = new Map<string, ChThread>();
    const harnessIds = new Map<string, string>();
    const archivedIds = new Set<string>();
    const timing = new SessionListTiming();
    if (startEpoch !== undefined && this.treeEpoch !== undefined && startEpoch !== this.treeEpoch) {
      this.invalidateTree(startEpoch, true);
    } else if (this.treeEpoch === undefined && startEpoch !== undefined) {
      this.treeEpoch = startEpoch;
    }
    const generation = this.treeGeneration;
    const listGeneration = this.listGeneration;
    const listStartArchiveSeq = this.archiveSeq;
    const listStartPinSeq = this.pinSeq;
    const newerArchiveUpdate = (id: string): boolean | undefined => {
      const known = this.knownArchived.get(id);
      return known && known.seq > listStartArchiveSeq ? known.archived : undefined;
    };
    const isCurrentTree = () => !this.closed && this.treeGeneration === generation;
    const isCurrentList = () =>
      !this.closed &&
      this.listGeneration === listGeneration &&
      (startEpoch === undefined || this.epoch === undefined || this.epoch === startEpoch);
    const isCurrent = () => isCurrentTree() && isCurrentList();
    const staleResult = (): PeerThreadListResult => ({
      rows: [],
      harnessIds: new Map(),
      archivedIds: new Set(),
      pinnedIds: [],
      parents: {},
      ownershipAvailable: false,
      stale: true,
      treeStale: true,
    });
    const pinsPromise = this.readPeerPins();
    const treePromise = this.treeUnavailable
      ? Promise.resolve("unavailable" as const)
      : this.tree.refresh(isCurrent).then(
          (applied) => {
            if (!applied || !isCurrent()) return "stale" as const;
            this.treeConfirmedGeneration = generation;
            return "ok" as const;
          },
          (error: unknown) => {
            if (!isCurrent()) return "stale" as const;
            if (isMethodUnavailableError(error)) {
              this.treeUnavailable = true;
              this.treeConfirmedGeneration = undefined;
              this.tree.clear();
              this.confirmedAncestors.clear();
              return "unavailable" as const;
            }
            return "error" as const;
          },
        );

    let ownershipAvailable = true;
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;

    try {
      for (;;) {
        if (pages >= MAX_CATALOG_PAGES) {
          throw new RpcError("remote/read-failed", "Remote catalog exceeds bounded traversal");
        }
        pages++;
        const { page } = await readSessionPage(this.host, timing, false, cursor, async () => []);
        if (!isCurrentList()) {
          await treePromise;
          return staleResult();
        }
        const pageById = new Map<string, ChThread>();
        const pageRows: ChThread[] = [];
        for (const rawRow of page.threads) {
          const row: ChThread = { ...rawRow, turns: [] };
          const existingHarness = harnessIds.get(row.id);
          if (cursor === undefined || !existingHarness || existingHarness === "codex") {
            rows.set(row.id, row);
            pageRows.push(row);
          }
          pageById.set(row.id, row);
        }
        for (const id of page.archivedThreadIds) archivedIds.add(id);
        for (const item of page.ownership) {
          const row = pageById.get(item.threadId) ?? rows.get(item.threadId);
          if (item.owner === "external" && item.harnessId && row?.modelProvider === "codexhost") {
            harnessIds.set(item.threadId, item.harnessId);
          } else if (item.owner === "codex" && !harnessIds.has(item.threadId)) {
            harnessIds.set(item.threadId, "codex");
          }
        }
        const next = nextCatalogCursor(page, false);
        if (onPage && pageRows.length > 0 && isCurrentList()) {
          const pageHarnessIds = new Map<string, string>();
          const pageArchivedIds = new Set(archivedIds);
          for (const row of pageRows) {
            const hid = harnessIds.get(row.id);
            if (hid) pageHarnessIds.set(row.id, hid);
            const newer = newerArchiveUpdate(row.id);
            if (newer === true) pageArchivedIds.add(row.id);
            else if (newer === false) pageArchivedIds.delete(row.id);
          }
          onPage({
            rows: pageRows,
            harnessIds: pageHarnessIds,
            archivedIds: pageArchivedIds,
            pinnedIds: [],
            parents: {},
            ownershipAvailable,
          });
        }
        if (next === null) break;
        if (seenCursors.has(next) || next === cursor) {
          throw new RpcError("remote/read-failed", "Remote catalog cursor did not advance");
        }
        seenCursors.add(next);
        cursor = next;
      }
    } catch (error) {
      if (pages !== 1 || !isMethodUnavailableError(error)) {
        await treePromise;
        if (!isCurrentList()) return staleResult();
        throw error;
      }
      ownershipAvailable = false;
      this.confirmedAncestors.clear();
      await this.listThreadsFallback(rows);
      if (!isCurrentList()) {
        await treePromise;
        return staleResult();
      }
    }

    const finalTreeState = await treePromise;
    if (!isCurrentList()) {
      return staleResult();
    }
    for (const id of [...archivedIds]) {
      const newer = newerArchiveUpdate(id);
      if (newer === false) {
        archivedIds.delete(id);
      } else if (newer === undefined) {
        this.knownArchived.set(id, { archived: true, seq: listStartArchiveSeq });
      }
    }
    for (const id of rows.keys()) {
      const newer = newerArchiveUpdate(id);
      if (newer === true) {
        archivedIds.add(id);
      } else if (newer === undefined && !archivedIds.has(id)) {
        this.knownArchived.delete(id);
      }
    }
    const parents: Record<string, string> = {};
    const retainedAncestorIds = new Set<string>();
    const unarchivedIds = new Set<string>();
    const markArchived = (id: string) => {
      archivedIds.add(id);
      unarchivedIds.delete(id);
      retainedAncestorIds.delete(id);
    };
    const markUnarchived = (id: string) => {
      archivedIds.delete(id);
      retainedAncestorIds.delete(id);
      unarchivedIds.add(id);
    };
    const applyNewerArchiveUpdates = () => {
      for (const [id, state] of this.knownArchived) {
        if (state.seq <= listStartArchiveSeq) continue;
        if (state.archived) markArchived(id);
        else markUnarchived(id);
      }
    };
    const sameGeneration = isCurrentTree();
    const treeStale =
      ownershipAvailable &&
      (finalTreeState === "error" || finalTreeState === "stale" || !sameGeneration);
    const canUseTree =
      ownershipAvailable &&
      sameGeneration &&
      (finalTreeState === "ok" ||
        (finalTreeState === "error" && this.treeConfirmedGeneration === generation));
    if (canUseTree) {
      if (finalTreeState === "ok") {
        await this.tree.supplement(rows, async (id) => {
          if (!isCurrent()) throw new Error("Stale peer catalog list");
          const [result, owner] = await Promise.all([
            this.host.request<{ thread: ChThread }>("thread/read", {
              threadId: id,
              includeTurns: false,
            }),
            this.host
              .request<{ threads: unknown[] }>("codexhost/thread/ownership/list", {
                threadIds: [id],
              })
              .then((value) => threadOwnershipSchema.parse(value.threads[0]))
              .catch(() => undefined),
          ]);
          if (!isCurrent()) throw new Error("Stale peer catalog list");
          if (result.thread.id !== id) throw new Error("Ancestor Thread identity mismatch");
          if (owner) {
            if (
              owner.owner === "external" &&
              owner.harnessId &&
              result.thread.modelProvider === "codexhost"
            ) {
              harnessIds.set(id, owner.harnessId);
            } else if (owner.owner === "codex" && !harnessIds.has(id)) {
              harnessIds.set(id, "codex");
            }
          } else if (result.thread.modelProvider !== "codexhost" && !harnessIds.has(id)) {
            harnessIds.set(id, "codex");
          }
          const newer = newerArchiveUpdate(id);
          const threadArchived = (result.thread as { archived?: unknown }).archived;
          if (newer === true) {
            markArchived(id);
          } else if (newer === false) {
            markUnarchived(id);
          } else if (threadArchived === true) {
            markArchived(id);
            this.knownArchived.set(id, { archived: true, seq: listStartArchiveSeq });
          } else if (threadArchived === false) {
            markUnarchived(id);
            this.knownArchived.delete(id);
          } else {
            const known = this.knownArchived.get(id)?.archived;
            if (known === true) {
              markArchived(id);
            } else if (known === false) {
              markUnarchived(id);
            } else {
              retainedAncestorIds.add(id);
            }
          }
          return { ...result.thread, turns: [] };
        });
        if (!isCurrent()) {
          return staleResult();
        }
        applyNewerArchiveUpdates();
        const nextAncestors = new Map<
          string,
          { row: ChThread; harnessId?: string; archived: boolean }
        >();
        for (const id of rows.keys()) {
          const parent = this.tree.parent(id);
          if (!parent || nextAncestors.has(parent)) continue;
          const parentRow = rows.get(parent);
          if (!parentRow) continue;
          const parentHarnessId = harnessIds.get(parent);
          nextAncestors.set(parent, {
            row: parentRow,
            ...(parentHarnessId ? { harnessId: parentHarnessId } : {}),
            archived: archivedIds.has(parent),
          });
        }
        this.confirmedAncestors = nextAncestors;
      } else {
        for (const ancestorId of this.tree.withAncestors(rows.keys())) {
          if (rows.has(ancestorId)) continue;
          const cached = this.confirmedAncestors.get(ancestorId);
          if (!cached) continue;
          rows.set(ancestorId, cached.row);
          if (cached.harnessId && !harnessIds.has(ancestorId)) {
            harnessIds.set(ancestorId, cached.harnessId);
          }
          const known = this.knownArchived.get(ancestorId)?.archived;
          if (known === true) {
            markArchived(ancestorId);
          } else if (known === false) {
            markUnarchived(ancestorId);
          } else if (cached.archived) {
            markArchived(ancestorId);
          } else {
            archivedIds.delete(ancestorId);
            unarchivedIds.delete(ancestorId);
            retainedAncestorIds.add(ancestorId);
          }
        }
      }
      if (isCurrent()) {
        for (const id of rows.keys()) {
          const parent = this.tree.parent(id);
          if (parent !== null) parents[id] = parent;
        }
      }
    }

    const listedPins = await pinsPromise;
    if (!isCurrentList()) {
      return staleResult();
    }
    applyNewerArchiveUpdates();
    const nextPinnedIds = [
      ...new Set(this.pinSeq === listStartPinSeq ? listedPins : this.pinnedIds),
    ].filter((id) => !archivedIds.has(id));
    this.pinnedIds = nextPinnedIds;
    this.knownRows.clear();
    for (const [id, row] of rows) this.knownRows.set(id, row);
    this.knownHarnesses.clear();
    for (const [id, harnessId] of harnessIds) this.knownHarnesses.set(id, harnessId);
    const finishedEpoch = this.epoch ?? this.host.manifestEpoch();
    if (startEpoch !== undefined && startEpoch === finishedEpoch && !treeStale) {
      this.listedForEpoch = finishedEpoch;
    }

    return {
      rows: [...rows.values()],
      harnessIds,
      archivedIds,
      pinnedIds: [...nextPinnedIds],
      parents,
      ownershipAvailable,
      ...(retainedAncestorIds.size > 0 ? { retainedAncestorIds } : {}),
      ...(unarchivedIds.size > 0 ? { unarchivedIds } : {}),
      ...(treeStale ? { treeStale: true } : {}),
    };
  }

  private async readPeerPins(): Promise<string[]> {
    if (this.closed || this.pinsUnavailable) return [];
    try {
      return await this.host.pins();
    } catch (error: unknown) {
      if (isMethodUnavailableError(error)) {
        this.pinsUnavailable = true;
      }
      return [];
    }
  }

  pinSession(threadId: string, pinned: boolean): Promise<string[]> {
    return this.writePins(() => this.host.pins({ threadId, pinned }));
  }

  reorderPinnedSession(move: ClientThreadPinReorder): Promise<string[]> {
    return this.writePins(() => reorderPins(this.host, move));
  }

  private writePins(write: () => Promise<string[]>): Promise<string[]> {
    const next = this.pinWrites.then(async () => {
      if (this.closed) {
        throw new RpcError("remote/offline", "Remote peer host client is closed");
      }
      const ids = await write();
      if (!this.closed) {
        this.pinsUnavailable = false;
        this.pinnedIds = [...ids];
        this.pinSeq++;
      }
      return [...ids];
    });
    this.pinWrites = next.catch(() => undefined);
    return next;
  }

  private async listThreadsFallback(rows: Map<string, ChThread>): Promise<void> {
    const seen = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    for (;;) {
      if (pages >= MAX_CATALOG_PAGES) {
        throw new RpcError("remote/read-failed", "Remote catalog exceeds bounded traversal");
      }
      pages++;
      const page = legacyListPageSchema.parse(
        await this.host.request("thread/list", { cursor, archived: false, limit: 100 }),
      );
      for (const row of page.data) {
        rows.set(row.id, { ...row, turns: [] } as ChThread);
      }
      if (page.nextCursor === null) break;
      if (seen.has(page.nextCursor) || page.nextCursor === cursor) {
        throw new RpcError("remote/read-failed", "Remote catalog cursor did not advance");
      }
      seen.add(page.nextCursor);
      cursor = page.nextCursor;
    }
  }

  history(
    threadId: string,
    sessionId: string,
    origin?: number,
    meta?: PeerHistoryMeta,
  ): ChThreadHistory {
    const existing = this.histories.get(threadId);
    if (existing) return existing;
    const baseRow: ChThread = meta?.row ??
      this.knownRows.get(threadId) ?? {
        id: threadId,
        cwd: "",
        modelProvider: "codexhost",
        createdAt: 0,
        updatedAt: 0,
        status: { type: "idle" },
        turns: [],
      };
    const harnessId =
      meta?.harnessId ??
      this.knownHarnesses.get(threadId) ??
      (baseRow.modelProvider !== "codexhost" ? "codex" : "remote");
    const projector = this.options.projector?.(threadId);
    const history = new ChThreadHistory(
      this.host,
      { ...baseRow, id: sessionId, cwd: "" },
      harnessId,
      (projectedSessionId, key, value, seq) => {
        history.log.pushProjection(key, value, seq);
        meta?.onProjection?.(projectedSessionId, key, value, seq);
        this.options.onProjection?.(projectedSessionId, key, value, seq);
      },
      origin,
      projector ? (content) => projector.projectInput(content) : undefined,
      projector ? (path, projectionKey) => projector.projectImage(path, projectionKey) : undefined,
      {
        hostThreadId: threadId,
        remoteHostId: this.hostId,
        ...(projector?.projectText ? { projectText: projector.projectText } : {}),
      },
    );
    this.histories.set(threadId, history);
    return history;
  }

  follow(threadId: string): () => void {
    return this.realtime.follow(threadId);
  }

  async listSkills(params: SkillsListParams): Promise<SkillsListResult> {
    if (this.skillsListUnavailable) {
      return { revision: 0, complete: true, skills: [] };
    }
    try {
      return skillsListResultSchema.parse(await this.host.request("codexhost/skills/list", params));
    } catch (error) {
      if (isMethodUnavailableError(error)) {
        this.skillsListUnavailable = true;
        return { revision: 0, complete: true, skills: [] };
      }
      throw error;
    }
  }

  async inspectThreadCommands(threadId: string): Promise<HarnessCommandCatalog> {
    if (this.threadCommandsUnavailable) {
      return { commands: [] };
    }
    try {
      return harnessCommandCatalogSchema.parse(
        await this.host.request("codexhost/thread/commands/inspect", { threadId }),
      );
    } catch (error) {
      if (isMethodUnavailableError(error)) {
        this.threadCommandsUnavailable = true;
        return { commands: [] };
      }
      throw error;
    }
  }

  async executeThreadCommand(
    threadId: string,
    input: { commandId?: unknown; arguments?: unknown },
  ) {
    const params = threadCommandExecuteParamsSchema.safeParse({
      threadId,
      commandId: input.commandId,
      ...(input.arguments === undefined ? {} : { arguments: input.arguments }),
    });
    if (!params.success)
      throw new RpcError("command/invalid", "Invalid Thread command parameters.");
    const busy = () =>
      new RpcError("session/busy", "The Thread is busy. Direct commands cannot be queued.");
    if (this.pendingCommands.has(threadId)) throw busy();
    const epoch = this.host.manifestEpoch();
    this.pendingCommands.add(threadId);
    try {
      const { thread } = await this.host.request<{ thread: ChThread }>("thread/read", {
        threadId,
        includeTurns: false,
      });
      if (thread.id !== threadId || thread.parentThreadId || thread.canAcceptDirectInput === false)
        throw new RpcError("command/unavailable", "Commands require an editable remote Thread.");
      if (thread.status.type === "active") throw busy();
      requireDirectCommand(await this.inspectThreadCommands(threadId), params.data.commandId);
      if (this.host.manifestEpoch() !== epoch)
        throw new RpcError("remote/connection-changed", "Remote peer changed before dispatch.");
      if (this.knownArchived.get(threadId)?.archived)
        throw new RpcError("command/unavailable", "Commands require an unarchived Thread.");
      const result = threadCommandExecuteResultSchema.safeParse(
        await this.host.request("codexhost/thread/command/execute", params.data),
      );
      if (!result.success)
        throw new RpcError("remote/read-failed", "Remote peer returned an invalid command result.");
      return result.data;
    } finally {
      this.pendingCommands.delete(threadId);
    }
  }

  async inspectHarnessCommands(harnessId: string, cwd?: string): Promise<HarnessCommandCatalog> {
    if (
      this.harnessCommandsUnavailable ||
      (harnessId !== "codex" && this.externalHarnessCommandsUnavailable)
    ) {
      return { commands: [] };
    }
    try {
      return harnessCommandCatalogSchema.parse(
        await this.host.request("codexhost/harness/commands/inspect", {
          harnessId,
          ...(cwd ? { cwd } : {}),
        }),
      );
    } catch (error) {
      if (isMethodUnavailableError(error)) {
        this.harnessCommandsUnavailable = true;
        return { commands: [] };
      }
      if (harnessId !== "codex" && isLegacyCodexOnlyDraftCommandsError(error)) {
        this.externalHarnessCommandsUnavailable = true;
        return { commands: [] };
      }
      throw error;
    }
  }

  readThreadMarkdown(threadId: string): Promise<WebThreadMarkdownResult> {
    return readThreadMarkdown(this.host, threadId);
  }

  discard(threadId: string): void {
    const existing = this.histories.get(threadId);
    if (!existing) return;
    this.histories.delete(threadId);
    existing.retire();
  }

  close(): void {
    this.closed = true;
    this.stopCatalogInvalidation();
    this.realtime.close();
    this.catalog.close();
    this.preferences.close();
    for (const view of this.histories.values()) {
      view.retire();
      view.log.reconnectFollowers();
    }
    this.histories.clear();
    this.knownRows.clear();
    this.knownHarnesses.clear();
    this.invalidateTree(undefined, true);
    this.host.close();
  }
}

export interface PeerHarnessIconProvider {
  client(hostId: string): { state: string } | undefined;
  source(hostId: string): Pick<PeerThreadSource, "catalog"> | undefined;
}

const PEER_HARNESS_ICON_PREFIX = "/harness-icons/peer/";

/** Resolve /harness-icons/peer/<peerId>/<id> and /harness-icons/peer/<peerId>/presentation.json
 * strictly from that Peer's cached ChHarnessCatalog; returns undefined (404) when unknown/offline. */
export async function resolvePeerHarnessIcon(
  peers: PeerHarnessIconProvider,
  pathname: string,
): Promise<{ contentType: string; body: Buffer; stale?: boolean } | undefined> {
  if (!pathname.startsWith(PEER_HARNESS_ICON_PREFIX)) return undefined;
  const rest = pathname.slice(PEER_HARNESS_ICON_PREFIX.length);
  const parts = rest.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return undefined;
  let peerId: string;
  let target: string;
  try {
    peerId = decodeURIComponent(parts[0]);
    target = decodeURIComponent(parts[1]);
  } catch {
    return undefined;
  }
  if (!REMOTE_PEER_ID_PATTERN.test(peerId) || !target) return undefined;
  const hostId = remotePeerHostId(peerId);
  const source = peers.source(hostId);
  if (!source) return undefined;
  const state = peers.client(hostId)?.state;
  if (state === "connecting") {
    // Serve previously cached plugin icons during transient reconnects instead of 404.
    const cached = source.catalog.cachedList();
    if (!cached) return undefined;
    if (target === "presentation.json") {
      return {
        contentType: "application/json",
        body: Buffer.from(JSON.stringify(harnessIconStyles(cached))),
        stale: true,
      };
    }
    const cachedAsset = source.catalog.cachedIcon(target);
    return cachedAsset ? { ...cachedAsset, stale: true } : undefined;
  }
  if (state !== "connected") return undefined;
  const cached = source.catalog.cachedList();
  const resolvedCurrent = source.catalog.hasResolvedCurrentList();
  if (cached) {
    if (!source.catalog.hasFreshList()) {
      void source.catalog.list().catch(() => undefined);
    }
    if (target === "presentation.json") {
      return {
        contentType: "application/json",
        body: Buffer.from(JSON.stringify(harnessIconStyles(cached))),
        ...(resolvedCurrent ? {} : { stale: true }),
      };
    }
    const cachedAsset = source.catalog.cachedIcon(target);
    if (cachedAsset) {
      return resolvedCurrent ? cachedAsset : { ...cachedAsset, stale: true };
    }
    // Only treat a missing icon as authoritative when the current generation's list has resolved;
    // otherwise wait for the in-flight refresh so newly installed plugins do not 404 prematurely.
    if (resolvedCurrent) return undefined;
  }
  const generationBefore = source.catalog.currentGeneration();
  try {
    if (target === "presentation.json") {
      const plugins = await source.catalog.list();
      const stale =
        source.catalog.currentGeneration() !== generationBefore ||
        !source.catalog.hasResolvedCurrentList();
      return {
        contentType: "application/json",
        body: Buffer.from(JSON.stringify(harnessIconStyles(plugins))),
        ...(stale ? { stale: true } : {}),
      };
    }
    const asset = await source.catalog.icon(target);
    if (!asset) return undefined;
    const stale =
      source.catalog.currentGeneration() !== generationBefore ||
      !source.catalog.hasResolvedCurrentList();
    return stale ? { ...asset, stale: true } : asset;
  } catch {
    const fallback = source.catalog.cachedList();
    if (!fallback) return undefined;
    if (target === "presentation.json") {
      return {
        contentType: "application/json",
        body: Buffer.from(JSON.stringify(harnessIconStyles(fallback))),
        stale: true,
      };
    }
    const cachedAsset = source.catalog.cachedIcon(target);
    return cachedAsset ? { ...cachedAsset, stale: true } : undefined;
  }
}

/** Older peer Hosts rejected non-Codex `codexhost/harness/commands/inspect` with -32602. */
function isLegacyCodexOnlyDraftCommandsError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  if (!message.includes('requires harnessId "codex"')) return false;
  if (error instanceof RpcError) {
    return (error.details as { hostCode?: unknown }).hostCode === -32602;
  }
  return typeof error === "object" && error !== null && "code" in error && error.code === -32602;
}
