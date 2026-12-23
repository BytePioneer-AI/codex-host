/** Tree archive coordination and open-view protection for Workspace navigation. */

import type { ISessions } from "@deepseek-ai/dsh-api-session-controller/client";
import type {
  IWorkspaces,
  WorkspaceArchiveError,
} from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { archiveParentOutcome } from "./thread-tree-catalog.ts";

/**
 * Clone a partial archive failure without the stale Host confirmation of an archived
 * parent, keeping the error class, message, code, and failed descendants intact.
 */
function withoutParentArchivedConfirmation(error: WorkspaceArchiveError): WorkspaceArchiveError {
  const rpcError = error.rpcError as { code: string; message?: string; details?: unknown };
  const { parentArchived: _parentArchived, ...details } = (rpcError.details ?? {}) as Record<
    string,
    unknown
  >;
  const clone = Object.assign(
    Object.create(Object.getPrototypeOf(error) as object) as Error,
    error,
    {
      rpcError: { ...rpcError, details },
    },
  );
  Object.defineProperty(clone, "message", {
    value: error.message,
    writable: true,
    configurable: true,
  });
  return clone as WorkspaceArchiveError;
}

export interface WorkspaceArchiveOptions {
  readonly stopActivity?: boolean;
  readonly scope?: "single" | "tree";
}

export interface TreeArchiveHost {
  readonly workspaces: Pick<IWorkspaces, "archiveSession" | "unarchiveSession" | "list">;
  readonly sessions: Pick<ISessions, "list" | "syncList">;
  readonly currentSessionId: () => SessionId | undefined;
  readonly clearMain: () => void;
  readonly replacing: (action: () => void) => void;
}

/**
 * Coordinates single and tree archive mutations with the currently open Session view so
 * optimistic root overlays do not close the root mid-cascade and explicit restores
 * supersede stale partial-archive confirmations.
 */
export class TreeArchiveCoordinator {
  /**
   * Tree archive calls in flight per root. While any is pending, the optimistic root
   * overlay must not close the open root view.
   */
  private readonly pendingTreeArchives = new Map<SessionId, number>();
  /** Restore sequence when each Session was last restored by an explicit unarchive. */
  private restoreRequestSeq = 0;
  private readonly restoredSessionSeq = new Map<SessionId, number>();

  constructor(private readonly host: TreeArchiveHost) {}

  async archiveSession(sessionId: SessionId, options: WorkspaceArchiveOptions = {}): Promise<void> {
    const tree = options.scope === "tree";
    const restoreSeq = this.restoreRequestSeq;
    if (tree) this.holdTreeArchive(sessionId);
    try {
      await this.host.workspaces.archiveSession(sessionId, options);
    } catch (reason: unknown) {
      const partial =
        reason instanceof Error &&
        reason.name === "WorkspaceArchiveError" &&
        (reason as WorkspaceArchiveError).rpcError.code === "session/archive-partial";
      const restored = this.restoredSince(sessionId, restoreSeq);
      // A tree cascade can confirm the parent while some descendants fail; the
      // parent is still archived, so its open view clears before the partial error surfaces.
      // That confirmation is stale once the parent was restored after this write began, and
      // a newer tree archive still protecting the root owns its view.
      if (
        this.host.currentSessionId() === sessionId &&
        partial &&
        !restored &&
        archiveParentOutcome(
          reason,
          sessionId,
          this.host.sessions.syncList?.() ?? this.host.sessions.list.getSnapshot(),
          this.host.workspaces.list.getSnapshot().archivedSessionIds.includes(sessionId),
        ) !== "restored" &&
        this.pendingTreeArchives.get(sessionId) === 1
      ) {
        // The partial response confirms the parent before the archive push lands, so
        // leaving the unavailable view replaces the entry instead of adding one.
        this.host.replacing(this.host.clearMain);
      }
      // A restore that settled after this write began supersedes the Host's parent
      // confirmation; dropping it lets callers judge the parent from their own snapshot.
      throw partial && restored
        ? withoutParentArchivedConfirmation(reason as WorkspaceArchiveError)
        : reason;
    } finally {
      if (tree) this.releaseTreeArchive(sessionId);
    }
    // A tree archive that settled while a newer one still protects the root leaves
    // the view to that newer request.
    if (
      this.host.currentSessionId() === sessionId &&
      (!tree ||
        (archiveParentOutcome(
          undefined,
          sessionId,
          this.host.sessions.syncList?.() ?? this.host.sessions.list.getSnapshot(),
          this.host.workspaces.list.getSnapshot().archivedSessionIds.includes(sessionId),
        ) !== "restored" &&
          !this.pendingTreeArchives.has(sessionId)))
    ) {
      this.host.clearMain();
    }
  }

  async unarchiveSession(sessionId: SessionId): Promise<void> {
    await this.host.workspaces.unarchiveSession(sessionId);
    this.restoredSessionSeq.set(sessionId, ++this.restoreRequestSeq);
  }

  /** @returns true when an archived current selection was cleared. */
  clearArchivedCurrent(): boolean {
    const current = this.host.currentSessionId();
    if (
      current === undefined ||
      this.pendingTreeArchives.has(current) ||
      !this.host.workspaces.list.getSnapshot().archivedSessionIds.includes(current)
    )
      return false;
    this.host.replacing(this.host.clearMain);
    return true;
  }

  /** Count one in-flight tree archive that protects the open view of `sessionId`. */
  private holdTreeArchive(sessionId: SessionId): void {
    this.pendingTreeArchives.set(sessionId, (this.pendingTreeArchives.get(sessionId) ?? 0) + 1);
  }

  /** Drop one in-flight tree archive; the last to settle reconciles the open view. */
  private releaseTreeArchive(sessionId: SessionId): void {
    const remaining = (this.pendingTreeArchives.get(sessionId) ?? 0) - 1;
    if (remaining > 0) {
      this.pendingTreeArchives.set(sessionId, remaining);
      return;
    }
    this.pendingTreeArchives.delete(sessionId);
    this.clearArchivedCurrent();
  }

  /** @returns true when an explicit unarchive of `sessionId` settled after `restoreSeq`. */
  private restoredSince(sessionId: SessionId, restoreSeq: number): boolean {
    return (this.restoredSessionSeq.get(sessionId) ?? 0) > restoreSeq;
  }
}
