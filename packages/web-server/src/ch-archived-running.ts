/** Reconcile and clear stale `running` status for archived Threads across catalog and realtime paths. */
import { threadSidebar } from "./ch-thread-time.ts";

interface ArchivedRunningRow {
  readonly id: string;
  readonly status: { readonly type: string };
  readonly showInSidebar?: boolean | undefined;
  readonly scheduleRef?: unknown;
}

interface SidebarVisibility {
  readonly hiddenIds: ReadonlySet<string>;
  readonly visibleIds: ReadonlySet<string>;
}

export interface ChArchivedRunningDeps<TRow extends ArchivedRunningRow> {
  readonly getRows: () => ReadonlyMap<string, TRow>;
  readonly publishedRunning: Map<string, boolean>;
  readonly canRead: () => boolean;
  readonly getVisibility: () => SidebarVisibility | undefined;
  readonly readThread: (
    id: string,
  ) => Promise<{ readonly thread: TRow; readonly harnessId: string }>;
  readonly reconcileBackground: (id: string) => void;
  readonly emitStatus: (id: string, running: boolean) => void;
  readonly emitAdded: (summary: unknown) => void;
}

/**
 * Keeps archived Threads from retaining stale `running: true` state across catalog refreshes and
 * realtime `thread/archived` events while preserving live status when a running Thread is archived.
 */
export class ChArchivedRunning<TRow extends ArchivedRunningRow> {
  constructor(private readonly deps: ChArchivedRunningDeps<TRow>) {}

  /** Refresh cached archived rows preserved with a stale `active` status on unarchived pages. */
  async refreshStaleActive(
    rows: Map<string, TRow>,
    found: ReadonlyMap<string, unknown>,
    archivedIds: ReadonlySet<string>,
    deletedIds: ReadonlySet<string>,
    ownership: Map<string, string>,
  ): Promise<void> {
    if (!this.deps.canRead()) return;
    const staleIds: string[] = [];
    for (const [id, row] of rows) {
      if (!found.has(id) && archivedIds.has(id) && row.status.type === "active") {
        staleIds.push(id);
      }
    }
    if (staleIds.length === 0) return;
    const visibility = this.deps.getVisibility();
    await Promise.all(
      staleIds.map(async (id) => {
        try {
          const { thread, harnessId } = await this.deps.readThread(id);
          if (this.deps.canRead() && !deletedIds.has(id) && rows.has(id)) {
            const previous = rows.get(id);
            rows.set(id, previous ? threadSidebar.preserve(thread, previous, visibility) : thread);
            ownership.set(id, harnessId);
          }
        } catch {
          // Keep prior cached row if host read fails transiently.
        }
      }),
    );
  }

  /** Emit `api-session/added` and `api-session/status` updates across catalog refreshes, including archived `true -> false`. */
  emitCatalogStatus<TSummary extends { readonly sessionId: string; readonly running: boolean }>(
    summaries: readonly TSummary[],
    next: ReadonlyMap<string, unknown>,
    previousRows: ReadonlyMap<string, ArchivedRunningRow>,
    deletedIds: ReadonlySet<string>,
    archivedIds: ReadonlySet<string>,
  ): void {
    const rows = this.deps.getRows();
    const { publishedRunning, emitStatus, emitAdded } = this.deps;
    const emittedAddedIds = new Set<string>();
    for (const row of summaries) {
      if (!next.has(row.sessionId)) continue;
      emittedAddedIds.add(row.sessionId);
      const previousRow = previousRows.get(row.sessionId);
      const previousRunning =
        publishedRunning.get(row.sessionId) ??
        (previousRow ? previousRow.status.type === "active" : undefined);
      publishedRunning.set(row.sessionId, row.running);
      emitAdded(row);
      if (previousRunning !== undefined && previousRunning !== row.running) {
        emitStatus(row.sessionId, row.running);
      }
    }
    for (const [id, row] of rows) {
      if (emittedAddedIds.has(id) || deletedIds.has(id)) continue;
      const running = row.status.type === "active";
      if (archivedIds.has(id) && running) continue;
      const previousRunning =
        publishedRunning.get(id) ??
        (previousRows.has(id) ? previousRows.get(id)!.status.type === "active" : undefined);
      if (previousRunning !== undefined && previousRunning !== running) {
        publishedRunning.set(id, running);
        emitStatus(id, running);
      }
    }
    for (const id of archivedIds) {
      if (deletedIds.has(id) || rows.has(id)) continue;
      const previousRunning =
        publishedRunning.get(id) ??
        (previousRows.has(id) ? previousRows.get(id)!.status.type === "active" : undefined);
      if (previousRunning === true) {
        publishedRunning.set(id, false);
        emitStatus(id, false);
      }
    }
  }

  /** Clear published `running` state when a background status read sees a non-active evicted Thread. */
  clearMissingRow(threadId: string, statusType: string): void {
    if (statusType !== "active" && this.deps.publishedRunning.get(threadId) === true) {
      this.deps.publishedRunning.set(threadId, false);
      this.deps.emitStatus(threadId, false);
    }
  }

  /** When a realtime `thread/archived` arrives for a previously running Thread, reconcile or clear it. */
  reconcileOnArchive(id: string, archived: boolean): void {
    const row = this.deps.getRows().get(id);
    const wasRunning =
      this.deps.publishedRunning.get(id) ?? (row ? row.status.type === "active" : undefined);
    if (!archived || wasRunning !== true) return;
    if (row?.status.type === "active") {
      this.deps.reconcileBackground(id);
    } else {
      this.deps.publishedRunning.set(id, false);
      this.deps.emitStatus(id, false);
    }
  }
}
