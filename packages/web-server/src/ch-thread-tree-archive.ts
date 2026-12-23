/** Local Thread archive counts, Host archive confirmation, descendant checks, and archive mutations. */

import {
  THREAD_ARCHIVE_CONFIRM_METHOD,
  threadArchiveConfirmResultSchema,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import type { ChThreadTree } from "./ch-thread-tree.ts";
import type { ChThread } from "./ch-thread-view.ts";
import { requestOf } from "./store.ts";
import {
  computeThreadTreeArchiveDescendantCounts,
  type ThreadTreeCountNode,
} from "./thread-tree-counts.ts";
import { RpcError } from "./transport.ts";
import type { WebThreadStates } from "./web-thread-state.ts";
import type { Workspaces } from "./workspaces.ts";

export interface ChThreadOwnership {
  readonly owner: string;
  readonly harnessId: string;
}

export interface ChSessionArchiveHost {
  readonly host: ChHostClient;
  readonly workspaces: Workspaces;
  readonly tree: ChThreadTree;
  readonly threads: WebThreadStates;
  readonly archiveOperations: Map<string, symbol>;
  readonly getRows: () => ReadonlyMap<string, ChThread>;
  readonly hasDraft: (id: string) => boolean;
  readonly isClosed: () => boolean;
  readonly hasControls: () => boolean;
  readonly getPublishedCatalog: () => Map<string, string> | undefined;
  readonly resolveId: (id: string) => string;
  readonly setRow: (id: string, row: ChThread) => void;
  readonly readThread: (id: string) => Promise<{
    thread: ChThread & { archived?: boolean };
    harnessId: string;
    ownership: ChThreadOwnership;
  }>;
  readonly readOwnership: (id: string) => Promise<ChThreadOwnership>;
  readonly archiveForkParent: (row: ChThread, harnessId?: string) => string | null;
  readonly computeDescendantCounts: (
    archivedOverride?: ReadonlySet<string>,
    sectionedOverride?: ReadonlySet<string>,
  ) => Map<string, number>;
  readonly catalogKey: (
    row: ChThread,
    descendantCounts?: ReadonlyMap<string, number>,
    archiveCounts?: ReadonlyMap<string, number>,
  ) => string;
  readonly publishDroppedCatalog: (
    row: ChThread,
    descendantCounts?: ReadonlyMap<string, number>,
    archiveCounts?: ReadonlyMap<string, number>,
  ) => number | undefined;
  readonly summary: (
    row: ChThread,
    harnessId?: string,
    descendantCounts?: ReadonlyMap<string, number>,
    archiveCounts?: ReadonlyMap<string, number>,
  ) => Promise<unknown>;
  readonly emitSessionAdded: (summary: unknown) => void;
  readonly waitForRefreshing: () => Promise<void>;
  readonly refresh: () => Promise<void>;
  readonly updateArchive: (id: string, archived: boolean) => void;
  readonly forgetDeleted: (id: string) => void;
}

/**
 * Owns complete-tree archive reachability counts, on-demand Host archive confirmation,
 * active-descendant checks, and single/tree archive RPC execution for `ChSessions`.
 */
export class ChSessionArchiveCoordinator {
  /** Complete Host archived-ID set once confirmed for unloaded archive-count members. */
  private confirmedArchivedIds: Set<string> | undefined;
  private confirmingArchivedIds: Promise<void> | undefined;
  private readonly archiveChangesDuringConfirmation = new Map<string, boolean>();
  private readonly knownArchiveStateIds = new Set<string>();
  private archiveStateGeneration = 0;

  constructor(private readonly ctx: ChSessionArchiveHost) {}

  deleteOperation(id: string): void {
    this.ctx.archiveOperations.delete(id);
  }

  clearOperations(): void {
    this.ctx.archiveOperations.clear();
  }

  invalidateConfirmed(): void {
    this.archiveStateGeneration += 1;
    this.confirmedArchivedIds = undefined;
    this.knownArchiveStateIds.clear();
    this.archiveChangesDuringConfirmation.clear();
  }

  recordDeleted(id: string): void {
    if (this.confirmedArchivedIds !== undefined) this.confirmedArchivedIds.delete(id);
    else if (this.confirmingArchivedIds !== undefined)
      this.archiveChangesDuringConfirmation.set(id, false);
    this.knownArchiveStateIds.delete(id);
  }

  recordArchiveUpdate(id: string, archived: boolean): void {
    this.knownArchiveStateIds.add(id);
    if (this.confirmedArchivedIds !== undefined) {
      if (archived) this.confirmedArchivedIds.add(id);
      else this.confirmedArchivedIds.delete(id);
    } else if (this.confirmingArchivedIds !== undefined) {
      this.archiveChangesDuringConfirmation.set(id, archived);
    }
  }

  /**
   * Merge a catalog snapshot into the confirmed archive cache. Notifications received while
   * the snapshot read was in flight supersede its archived/live evidence and are applied last.
   */
  syncConfirmed(
    archived: Iterable<string>,
    live: Iterable<string>,
    archiveChanges: ReadonlyMap<string, boolean>,
    deletedIds: ReadonlySet<string>,
  ): void {
    const confirmed = this.confirmedArchivedIds;
    if (confirmed === undefined) return;
    for (const id of archived) {
      if (!archiveChanges.has(id) && !deletedIds.has(id)) confirmed.add(id);
    }
    for (const id of live) {
      if (!archiveChanges.has(id) && !deletedIds.has(id)) confirmed.delete(id);
    }
    for (const [id, isArchived] of archiveChanges) {
      if (isArchived) confirmed.add(id);
      else confirmed.delete(id);
    }
    for (const id of deletedIds) confirmed.delete(id);
  }

  /** Discovered local Codex Fork edges merged into the complete tree cascade. */
  forkParents(): Record<string, string> {
    const parents: Record<string, string> = {};
    for (const row of this.ctx.getRows().values()) {
      const parent = this.ctx.archiveForkParent(row);
      if (parent && parent !== row.id) parents[row.id] = parent;
    }
    return parents;
  }

  computeArchiveDescendantCounts(archivedOverride?: ReadonlySet<string>): Map<string, number> {
    return computeThreadTreeArchiveDescendantCounts(this.buildArchiveCountNodes(archivedOverride));
  }

  /**
   * Confirm complete Host archive state before publishing archive descendant counts. Ordinary
   * catalog pages omit archived native rows, so an unloaded Codex descendant archived before
   * this process started would otherwise look live. The complete read runs only while the count
   * graph contains an unloaded member with unknown archive state; its result stays cached until
   * local mutations and archive notifications update it or a Host reset invalidates it.
   */
  async confirmUnloadedMembers(archivedOverride?: ReadonlySet<string>): Promise<void> {
    if (this.confirmedArchivedIds !== undefined) return;
    const archived = archivedOverride ?? new Set(this.ctx.workspaces.localArchivedSessionIds());
    if (!this.needsArchiveConfirmation(archived)) return;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const generation = this.archiveStateGeneration;
      let pending = this.confirmingArchivedIds;
      if (pending === undefined) {
        pending = this.readConfirmedArchivedIds(generation).finally(() => {
          if (this.confirmingArchivedIds === pending) this.confirmingArchivedIds = undefined;
        });
        this.confirmingArchivedIds = pending;
      }
      await pending;
      if (this.confirmedArchivedIds !== undefined || this.archiveStateGeneration === generation)
        return;
    }
  }

  /**
   * Refresh catalog projections for rows whose archive reachability changed,
   * walking delegation and discovered Fork parents so already-sent Fork-parent
   * counts (including a cached 0) advance when a new row is discovered.
   */
  async publishArchiveCountUpdates(
    seedIds: Iterable<string>,
    archivedOverride?: ReadonlySet<string>,
  ): Promise<void> {
    await this.confirmUnloadedMembers(archivedOverride);
    const counts = this.ctx.computeDescendantCounts(archivedOverride);
    const archiveCounts = this.computeArchiveDescendantCounts(archivedOverride);
    const forkParents = this.forkParents();
    const rows = this.ctx.getRows();
    const publishedCatalog = this.ctx.getPublishedCatalog();
    const seeds = new Set(seedIds);
    const stack = [...seeds];
    const visited = new Set<string>();
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (visited.has(id)) continue;
      visited.add(id);
      const delegationParent = this.ctx.tree.parent(id);
      const forkParent = forkParents[id];
      const parent =
        delegationParent && delegationParent !== id
          ? delegationParent
          : forkParent && forkParent !== id
            ? forkParent
            : null;
      if (parent !== null && !visited.has(parent)) stack.push(parent);
      const row = rows.get(id);
      if (!row) continue;
      const published = publishedCatalog?.get(id);
      const key = this.ctx.catalogKey(row, counts, archiveCounts);
      if (published === key) continue;
      this.ctx.threads
        .view(id)
        ?.log.setProjection("threadTreeArchiveDescendantCount", archiveCounts.get(id) ?? 0);
      if (this.ctx.hasControls()) this.ctx.publishDroppedCatalog(row, counts, archiveCounts);
      // Only refresh already-published parents/ancestors; newly discovered seed rows stay local.
      if (
        published !== undefined &&
        !seeds.has(id) &&
        !this.ctx.isClosed() &&
        row.archived !== true
      )
        this.ctx.emitSessionAdded(await this.ctx.summary(row, undefined, counts, archiveCounts));
      if (published !== undefined && !seeds.has(id)) publishedCatalog?.set(id, key);
    }
  }

  async handleArchiveRpc(
    method: string,
    archived: boolean,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const { sessionId, scope } = requestOf<{
      sessionId: string;
      scope?: "single" | "tree";
    }>(args);
    const id = this.ctx.resolveId(sessionId);
    if (scope !== undefined && scope !== "single" && scope !== "tree")
      throw new RpcError("session/archive-invalid", "Invalid archive scope.");
    this.ctx.archiveOperations.delete(id);
    let partialError: RpcError | undefined;
    try {
      if (scope === "single") {
        const outcome = await this.setArchived(id, archived);
        if (
          outcome !== "deleted" &&
          this.ctx.workspaces.localArchivedSessionIds().includes(id) !== archived
        )
          throw new RpcError(
            "session/archive-unconfirmed",
            "The requested archive state was not confirmed.",
          );
      } else {
        try {
          await this.ctx.tree.archive(
            id,
            archived,
            new Set(this.ctx.workspaces.localArchivedSessionIds()),
            (member) => this.setArchived(member, archived, archived && member !== id),
            this.forkParents(),
            // A restore or newer root operation can supersede the root outcome while
            // descendants are still running; omit it so the client falls back to its snapshot.
            (outcome) =>
              outcome === "deleted" ||
              (this.ctx.workspaces.localArchivedSessionIds().includes(id) &&
                !this.ctx.archiveOperations.has(id)),
          );
        } catch (error) {
          if (!(error instanceof RpcError) || error.code !== "session/archive-partial") throw error;
          partialError = error;
        }
      }
    } finally {
      await this.ctx.refresh();
    }
    if (partialError !== undefined) {
      const details = partialError.details as Record<string, unknown>;
      if (
        details.parentArchived === true &&
        !(
          this.ctx.workspaces.localArchivedSessionIds().includes(id) &&
          !this.ctx.archiveOperations.has(id)
        )
      ) {
        const rest = { ...details };
        delete rest.parentArchived;
        throw new RpcError(partialError.code, partialError.message, rest);
      }
      throw partialError;
    }
    return method.startsWith("workspace/")
      ? { archivedSessionIds: this.ctx.workspaces.archivedSessionIds() }
      : {};
  }

  /**
   * Reachability graph of the whole-tree archive cascade: delegation edges plus discovered Fork edges.
   * Known archive state (the supplied/local archive set and a cached row's flag) wins; confirmed
   * Host archive IDs only fill in unloaded members the local catalog has never loaded.
   */
  private buildArchiveCountNodes(archivedOverride?: ReadonlySet<string>): ThreadTreeCountNode[] {
    const rows = this.ctx.getRows();
    const forkParents = this.forkParents();
    const ids = new Set<string>(rows.keys());
    for (const [child, parent] of this.ctx.tree.parentEntries()) {
      ids.add(child);
      ids.add(parent);
    }
    for (const [child, parent] of Object.entries(forkParents)) {
      ids.add(child);
      ids.add(parent);
    }
    const archived = archivedOverride ?? new Set(this.ctx.workspaces.localArchivedSessionIds());
    const pinned = new Set(this.ctx.workspaces.localPinnedSessionIds());
    const nodes: ThreadTreeCountNode[] = [];
    for (const id of ids) {
      const row = rows.get(id);
      const delegationParent = this.ctx.tree.parent(id);
      const forkParent = forkParents[id];
      const parentId =
        delegationParent && delegationParent !== id
          ? delegationParent
          : forkParent && forkParent !== id
            ? forkParent
            : null;
      const confirmedArchived =
        this.confirmedArchivedIds?.has(id) === true && row?.archived !== false;
      nodes.push({
        id,
        parentId,
        archived: archived.has(id) || row?.archived === true || confirmedArchived,
        pinned: pinned.has(id),
        sectioned: false,
        subagent: Boolean(row?.parentThreadId),
      });
    }
    return nodes;
  }

  private needsArchiveConfirmation(archived: ReadonlySet<string>): boolean {
    if (this.confirmedArchivedIds !== undefined) return false;
    const rows = this.ctx.getRows();
    const unloaded = (id: string) =>
      !rows.has(id) && !archived.has(id) && !this.knownArchiveStateIds.has(id);
    for (const [child, parent] of this.ctx.tree.parentEntries()) {
      if (unloaded(child) || unloaded(parent)) return true;
    }
    for (const [child, parent] of Object.entries(this.forkParents())) {
      if (unloaded(child) || unloaded(parent)) return true;
    }
    return false;
  }

  private async readConfirmedArchivedIds(generation: number): Promise<void> {
    try {
      const archivedIds = await this.ctx.tree.readArchivedIds();
      if (this.archiveStateGeneration !== generation) {
        this.archiveChangesDuringConfirmation.clear();
        return;
      }
      const confirmed = new Set(archivedIds);
      // Local mutations that landed during the read win over its older snapshot.
      for (const [id, archived] of this.archiveChangesDuringConfirmation) {
        if (archived) confirmed.add(id);
        else confirmed.delete(id);
      }
      this.archiveChangesDuringConfirmation.clear();
      this.confirmedArchivedIds = confirmed;
    } catch {
      // Best effort: a failed complete read keeps the previous archive-count behavior.
      this.archiveChangesDuringConfirmation.clear();
    }
  }

  /** Whether an archive cascade must skip this descendant because it or its native subagents run. */
  private async archiveDescendantActive(memberId: string): Promise<boolean> {
    if (this.ctx.getRows().get(memberId)?.status.type === "active") return true;
    const stack = [memberId];
    const seen = new Set<string>();
    const confirmedIdle = new Set<string>();
    while (stack.length > 0) {
      const parentId = stack.pop()!;
      if (seen.has(parentId)) continue;
      seen.add(parentId);
      if (
        parentId !== memberId &&
        !confirmedIdle.has(parentId) &&
        (await this.descendantActive(parentId))
      )
        return true;
      const raw = this.ctx.threads.view(parentId)?.log.projections.subagentCatalog;
      if (Array.isArray(raw)) {
        for (const entry of raw) {
          if (typeof entry !== "object" || entry === null) continue;
          const childId = (entry as { id?: unknown }).id;
          if (typeof childId !== "string") continue;
          if (this.ctx.getRows().get(childId)?.status.type === "active") return true;
          stack.push(childId);
        }
        continue;
      }
      // An unloaded member has no subagentCatalog projection, so read its direct native
      // subagents from the Host before deciding the descendant is idle.
      for (const child of await this.listNativeSubagentChildren(parentId)) {
        if (child.active || this.ctx.getRows().get(child.id)?.status.type === "active") return true;
        confirmedIdle.add(child.id);
        stack.push(child.id);
      }
    }
    return false;
  }

  /**
   * Confirm one descendant's own status through the Host. Catalog entries carry no status, and
   * a cached idle row may predate a status event for a just-started subagent, so tree archive
   * reads the current status instead of trusting the cache.
   */
  private async descendantActive(id: string): Promise<boolean> {
    try {
      const reply = await this.ctx.host.request<{ thread?: { status?: { type?: unknown } } }>(
        "thread/read",
        { threadId: id, includeTurns: false },
      );
      return reply?.thread?.status?.type === "active";
    } catch {
      // Best effort: an unreadable subagent keeps the existing idle behavior.
      return false;
    }
  }

  /**
   * Direct native subagent children of an unloaded member via Host `thread/list`.
   * A Host failure keeps the previous behavior (treat the member as having no known
   * active subagent) instead of failing the whole archive cascade.
   */
  private async listNativeSubagentChildren(
    parentId: string,
  ): Promise<Array<{ id: string; active: boolean }>> {
    const children: Array<{ id: string; active: boolean }> = [];
    const seenCursors = new Set<string>();
    const maxPages = 5;
    let cursor: string | undefined;
    try {
      for (let page = 0; page < maxPages; page += 1) {
        const reply = await this.ctx.host.request<{ data?: unknown; nextCursor?: unknown }>(
          "thread/list",
          {
            parentThreadId: parentId,
            sourceKinds: ["subAgentThreadSpawn"],
            archived: false,
            limit: 100,
            sortKey: "recency_at",
            sortDirection: "desc",
            modelProviders: [],
            ...(cursor === undefined ? {} : { cursor }),
          },
        );
        if (!Array.isArray(reply?.data)) break;
        for (const entry of reply.data) {
          if (typeof entry !== "object" || entry === null) continue;
          const id = (entry as { id?: unknown }).id;
          if (typeof id !== "string") continue;
          const status = (entry as { status?: unknown }).status;
          const type =
            typeof status === "object" && status !== null
              ? (status as { type?: unknown }).type
              : undefined;
          children.push({ id, active: type === "active" });
        }
        const next = reply.nextCursor;
        if (typeof next !== "string" || next.length === 0 || seenCursors.has(next)) break;
        seenCursors.add(next);
        cursor = next;
      }
    } catch {
      // Best-effort fallback; see the method comment.
    }
    return children;
  }

  private async setArchived(
    sessionId: string,
    archived: boolean,
    rejectActive = false,
  ): Promise<"archived" | "deleted" | "superseded"> {
    const id = this.ctx.resolveId(sessionId);
    const operation = Symbol();
    this.ctx.archiveOperations.set(id, operation);
    try {
      if (this.ctx.hasDraft(id))
        throw new RpcError(
          "session/not-started",
          "Send the first message before archiving this Thread.",
        );
      // Registered descendants may have become active since their cached row; both
      // unloaded rows and registered descendants refresh from the Host before the check.
      const read =
        !this.ctx.threads.hasHarness(id) || rejectActive
          ? await this.ctx.readThread(id)
          : undefined;
      if (read) {
        this.ctx.setRow(id, read.thread);
        if (!this.ctx.threads.hasHarness(id)) this.ctx.threads.setHarness(id, read.harnessId);
      }
      if (rejectActive && (await this.archiveDescendantActive(id)))
        throw new RpcError("workspace/session-active", "Session is still running.", {
          activity: [],
        });
      const owner = read?.ownership ?? (await this.ctx.readOwnership(id));
      if (this.ctx.archiveOperations.get(id) !== operation) {
        return archived && !this.ctx.threads.hasHarness(id) ? "deleted" : "superseded";
      }
      let reply: unknown;
      try {
        reply = await this.ctx.host.request(archived ? "thread/archive" : "thread/unarchive", {
          threadId: id,
        });
      } catch (error) {
        if (
          !archived ||
          owner.owner !== "codex" ||
          !(error instanceof RpcError) ||
          error.code !== "host/rejected" ||
          !("hostCode" in error.details) ||
          error.details.hostCode !== -32600
        )
          throw error;
        if (error.message === `no rollout found for thread id ${id}`) {
          // Drain older catalog merges before the final, native-only confirmation.
          await this.ctx.waitForRefreshing();
          if (this.ctx.archiveOperations.get(id) !== operation) throw error;
          const confirmation = await this.ctx.host
            .request(THREAD_ARCHIVE_CONFIRM_METHOD, { threadId: id })
            .then((value) => threadArchiveConfirmResultSchema.safeParse(value))
            .catch(() => undefined);
          if (
            !confirmation?.success ||
            !confirmation.data.confirmed ||
            this.ctx.archiveOperations.get(id) !== operation
          )
            throw error;
          this.ctx.updateArchive(id, true);
          return "archived";
        }
        if (error.message !== `thread not loaded: ${id}`) throw error;
        // The Host owns this Thread but cannot load it, so the row may be stale. Archive
        // counts as "nothing to archive" only when read-only probes agree the Thread is
        // gone from every catalog branch; anything unconfirmed keeps surfacing the rejection.
        if (!(await this.confirmedVanishedRow(id, operation))) throw error;
        this.ctx.forgetDeleted(id);
        return "deleted";
      }
      if (
        archived &&
        typeof reply === "object" &&
        reply !== null &&
        "deleted" in reply &&
        (reply as { deleted?: unknown }).deleted === true
      ) {
        this.ctx.forgetDeleted(id);
        return "deleted";
      }
      // A failed read cannot reject an acknowledged mutation. Newer operations
      // and realtime notifications, however, supersede this completion.
      await this.ctx.waitForRefreshing();
      if (this.ctx.archiveOperations.get(id) === operation) {
        this.ctx.updateArchive(id, archived);
        return "archived";
      }
      return archived && !this.ctx.threads.hasHarness(id) ? "deleted" : "superseded";
    } finally {
      if (this.ctx.archiveOperations.get(id) === operation) this.ctx.archiveOperations.delete(id);
    }
  }

  /**
   * Read-only absence check for a `thread not loaded` archive rejection: the Host must reject
   * the read with that same shape and both official catalog branches must be scanned to their
   * end without listing the Thread before a stale row may be forgotten. A successful read, a
   * partial scan, or any other failure keeps the row.
   */
  private async confirmedVanishedRow(id: string, operation: symbol): Promise<boolean> {
    const absent = await this.ctx.host
      .request("thread/read", { threadId: id, includeTurns: false })
      .then(
        () => false,
        (error: unknown) =>
          error instanceof RpcError &&
          error.code === "host/rejected" &&
          "hostCode" in error.details &&
          error.details.hostCode === -32600 &&
          error.message === `thread not loaded: ${id}`,
      );
    if (!absent || this.ctx.archiveOperations.get(id) !== operation) return false;
    // Drain older catalog merges, then re-check the operation identity before concluding.
    await this.ctx.waitForRefreshing();
    if (this.ctx.archiveOperations.get(id) !== operation) return false;
    try {
      const listed = await this.catalogBeyondFirstPageLists(id);
      // The scan is unbounded, so the operation identity is checked again after the last wait.
      return !listed && this.ctx.archiveOperations.get(id) === operation;
    } catch {
      return false;
    }
  }

  /**
   * Full scan of both official catalog branches; absence only holds once neither branch lists
   * the Thread. Repeated cursors and incomplete scans fail closed (like archive IDs in the
   * thread tree).
   */
  private async catalogBeyondFirstPageLists(id: string): Promise<boolean> {
    const seen: { live: Set<string>; archived: Set<string> } = {
      live: new Set(),
      archived: new Set(),
    };
    let cursors: { live: string | null; archived: string | null } | undefined;
    for (;;) {
      const params =
        cursors === undefined
          ? { includeArchived: true }
          : {
              includeArchived: true,
              officialCursor: { live: cursors.live, archived: cursors.archived },
            };
      const page = await this.ctx.host.request<{
        threads: Array<{ id: unknown }>;
        officialCursor?: { live: string | null; archived?: string | null };
      }>("codexhost/thread/catalog/read", params);
      if (page.threads.some((row) => row.id === id)) return true;
      if (page.officialCursor === undefined)
        throw new RpcError("host/catalog-invalid", "Host catalog cursor is missing.");
      const live = page.officialCursor.live ?? null;
      const archived = page.officialCursor.archived ?? null;
      for (const branch of ["live", "archived"] as const) {
        const next = branch === "live" ? live : archived;
        if (next == null) continue;
        if (seen[branch].has(next))
          throw new RpcError("host/catalog-invalid", "Host catalog cursor did not advance.");
        seen[branch].add(next);
      }
      cursors = { live, archived };
      if (live === null && archived === null) return false;
    }
  }
}
