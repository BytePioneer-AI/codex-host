/** React-free Client Workspace service and command facade. */

import { Service, type Context } from "@deepseek-ai/cordis";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { RemoteFailure, RemoteResult } from "@deepseek-ai/dsh-typert-protocol";
import type { WorkspaceId } from "@deepseek-ai/dsh-workspace/types";
import type {
  WorkspaceArchiveSessionRequest,
  WorkspaceArchiveValue,
  WorkspaceCreateRequest,
  WorkspaceCreateThreadSectionValue,
  WorkspaceDeleteThreadSectionValue,
  WorkspaceReorderPinnedSessionRequest,
  WorkspaceThreadSectionMutationValue,
  WorkspaceUpdateThreadSectionValue,
  WorkspaceView,
} from "../types.ts";
import type { ClientWorkspaceModel, WorkspaceSnapshot } from "./model.ts";

/** Structured create failure for callers that distinguish Host business errors. */
export class WorkspaceCreateError extends Error {
  override readonly name = "WorkspaceCreateError";

  /** @param rpcError - Host business or folded carrier failure. */
  constructor(readonly rpcError: RemoteFailure) {
    super(`workspace create failed: ${rpcError.code}: ${rpcError.message}`);
  }
}

/**
 * Archive failed on the Host. `rpcError.code` distinguishes the active-session
 * refusal (`workspace/session-active`, whose details name what still runs)
 * from a missing session or a carrier fault.
 */
export class WorkspaceArchiveError extends Error {
  override readonly name = "WorkspaceArchiveError";

  /** @param rpcError - Host business or folded carrier failure. */
  constructor(readonly rpcError: RemoteFailure) {
    super(`workspace session archive failed: ${rpcError.code}: ${rpcError.message}`);
  }
}

/**
 * Open a registered local Workspace root directory failed on the Host.
 * `rpcError.code` distinguishes missing/invalid directories from unavailable environments.
 */
export class WorkspaceOpenDirectoryError extends Error {
  override readonly name = "WorkspaceOpenDirectoryError";

  /** @param rpcError - Host business or folded carrier failure. */
  constructor(readonly rpcError: RemoteFailure) {
    super(`workspace open directory failed: ${rpcError.code}: ${rpcError.message}`);
  }
}

/** Bare observable source for the Workspace Controller snapshot. */
export interface WorkspaceSource {
  /** Read the identity-stable current snapshot. */
  getSnapshot(): WorkspaceSnapshot;
  /**
   * Subscribe to snapshot changes.
   * @param listener - invalidation callback.
   * @returns unsubscribe function.
   */
  subscribe(listener: () => void): () => void;
}

/** Workspace Controller's Client service face. */
export interface IWorkspaces {
  /** Host-authoritative Workspace rows, order, archive set, and follow lifecycle. */
  readonly list: WorkspaceSource;
  /**
   * Register an existing path as a Workspace.
   * @param input - Host create payload.
   * @returns the created or idempotently resolved Workspace.
   */
  create(input: WorkspaceCreateRequest): Promise<WorkspaceView>;
  /**
   * Initialize or reuse the default Workspace.
   * @param signal - caller lifetime.
   * @returns the prepared Workspace, or undefined when first-use initialization is ineligible; rejects on preparation failure.
   */
  initializeDefault(signal?: AbortSignal): Promise<WorkspaceView | undefined>;
  /**
   * Rename a Workspace.
   * @param workspaceId - target Workspace.
   * @param title - new display title.
   * @returns the renamed Workspace.
   */
  rename(workspaceId: WorkspaceId, title: string): Promise<WorkspaceView>;
  /**
   * Delete a Workspace registration without deleting Sessions or files.
   * @param workspaceId - target Workspace.
   */
  delete(workspaceId: WorkspaceId): Promise<void>;
  /**
   * Move a Workspace within the Host registry order.
   * @param workspaceId - Workspace to move.
   * @param beforeWorkspaceId - anchor Workspace; omitted appends.
   */
  insertBefore(workspaceId: WorkspaceId, beforeWorkspaceId?: WorkspaceId): Promise<void>;
  /**
   * Archive a Session from Workspace grouping surfaces.
   * @param sessionId - Session to archive.
   * @param options - `stopActivity` asks the Host to stop the Session's running work instead of refusing;
   *   `scope: "tree"` archives the delegation tree in one write.
   * @returns the Host archive set; `failedSessionIds` names the descendants a tree archive left unarchived.
   * @throws {WorkspaceArchiveError} when the Host refuses; without `stopActivity` a Session with
   *   running work fails as `workspace/session-active`, its details naming what runs.
   */
  archiveSession(
    sessionId: SessionId,
    options?: Pick<WorkspaceArchiveSessionRequest, "stopActivity" | "scope">,
  ): Promise<WorkspaceArchiveValue>;
  /**
   * Unarchive a Session from the archived Session list.
   * @param sessionId - Session to unarchive.
   */
  unarchiveSession(sessionId: SessionId): Promise<void>;
  /** Delete a Session from the Host. */
  deleteSession?(sessionId: SessionId): Promise<void>;
  /**
   * Pin a Session ahead of unpinned Sessions on Workspace grouping surfaces.
   * @param sessionId - Session to pin.
   */
  pinSession(sessionId: SessionId): Promise<void>;
  /** Move a pinned Session relative to another pin without changing membership. */
  reorderPinnedSession?(request: WorkspaceReorderPinnedSessionRequest): Promise<void>;
  /**
   * Remove a Session's pin without changing its saved Session order.
   * @param sessionId - Session to unpin.
   */
  unpinSession(sessionId: SessionId): Promise<void>;
  /** Pin or unpin a Workspace in the shared sidebar projection. */
  setWorkspacePinned?(workspaceId: WorkspaceId, pinned: boolean): Promise<void>;
  /** Open a registered local Workspace root directory in the Host file manager. */
  openDirectory?(workspaceId: WorkspaceId, path?: string): Promise<void>;
  /** Place a local project in a sidebar section, or return it to Workspaces. */
  moveWorkspaceToSection?(
    workspaceId: WorkspaceId,
    sectionId: string | null,
    beforeWorkspaceId?: WorkspaceId | null,
  ): Promise<void>;
  moveSessionToSection?(
    sessionId: SessionId,
    sectionId: string | null,
    beforeSessionId?: SessionId | null,
    expectedSourceSectionId?: string,
  ): Promise<void | { status: "unknown" }>;
  /** Target section for a blank draft's Thread once its first prompt starts it; `null` clears it. */
  setDraftSection?(sessionId: SessionId, sectionId: string | null): Promise<void>;
  /** Create a custom Thread section with a non-empty name. */
  createThreadSection?(name: string): Promise<WorkspaceCreateThreadSectionValue>;
  /** Rename a custom Thread section while omitting appearance to preserve existing styling. */
  updateThreadSection?(sectionId: string, name: string): Promise<WorkspaceUpdateThreadSectionValue>;
  /** Delete a custom Thread section without deleting or archiving its Threads. */
  deleteThreadSection?(sectionId: string): Promise<WorkspaceDeleteThreadSectionValue>;
  /**
   * Move a Session within one Workspace account.
   * @param workspaceId - owning Workspace.
   * @param sessionId - Session to move.
   * @param beforeSessionId - anchor Session; omitted appends.
   * @returns the changed Workspace.
   */
  insertSessionBefore(
    workspaceId: WorkspaceId,
    sessionId: SessionId,
    beforeSessionId?: SessionId,
  ): Promise<WorkspaceView>;
}

/** Owns the bare Workspace snapshot and Workspace-only commands. */
export class WorkspaceController extends Service implements IWorkspaces {
  readonly list: WorkspaceSource;

  /**
   * @param ctx - Client root Context.
   * @param model - Remote-backed Workspace state model.
   */
  constructor(
    ctx: Context,
    private readonly model: ClientWorkspaceModel,
  ) {
    super(ctx, "workspaces");
    this.list = model;
  }

  async create(input: WorkspaceCreateRequest): Promise<WorkspaceView> {
    const result = await this.model.create(input);
    if (!result.ok) throw new WorkspaceCreateError(result.error);
    return result.value.workspace;
  }

  async initializeDefault(signal?: AbortSignal): Promise<WorkspaceView | undefined> {
    const result = await this.model.initializeDefault(signal);
    if (!result.ok) throw new WorkspaceCreateError(result.error);
    return result.value?.workspace;
  }

  async rename(workspaceId: WorkspaceId, title: string): Promise<WorkspaceView> {
    const result = await this.model.rename(workspaceId, title);
    if (!result.ok) throw commandError("rename", result.error);
    return result.value.workspace;
  }

  async delete(workspaceId: WorkspaceId): Promise<void> {
    const result = await this.model.delete(workspaceId);
    if (!result.ok) throw commandError("delete", result.error);
  }

  async insertBefore(workspaceId: WorkspaceId, beforeWorkspaceId?: WorkspaceId): Promise<void> {
    const result = await this.model.insertBefore(workspaceId, beforeWorkspaceId);
    if (!result.ok) throw commandError("reorder", result.error);
  }

  async archiveSession(
    sessionId: SessionId,
    options: Pick<WorkspaceArchiveSessionRequest, "stopActivity" | "scope"> = {},
  ): Promise<WorkspaceArchiveValue> {
    const result = await this.model.archiveSession(sessionId, options);
    if (!result.ok) throw new WorkspaceArchiveError(result.error);
    return result.value;
  }

  async unarchiveSession(sessionId: SessionId): Promise<void> {
    const result = await this.model.unarchiveSession(sessionId);
    if (!result.ok) throw commandError("session unarchive", result.error);
  }

  async deleteSession(sessionId: SessionId): Promise<void> {
    const result = await this.model.deleteSession(sessionId);
    if (!result.ok) throw commandError("session delete", result.error);
  }

  async pinSession(sessionId: SessionId): Promise<void> {
    const result = await this.model.pinSession(sessionId);
    if (!result.ok) throw commandError("session pin", result.error);
  }

  async reorderPinnedSession(request: WorkspaceReorderPinnedSessionRequest): Promise<void> {
    const result = await this.model.reorderPinnedSession(request);
    if (!result.ok) throw commandError("pinned session reorder", result.error);
  }

  async moveSessionToSection(
    sessionId: SessionId,
    sectionId: string | null,
    beforeSessionId?: SessionId | null,
    expectedSourceSectionId?: string,
  ): Promise<void | { status: "unknown" }> {
    const result = await this.model.moveSessionToSection({
      sessionId,
      sectionId,
      ...(beforeSessionId === undefined ? {} : { beforeSessionId }),
      ...(expectedSourceSectionId === undefined ? {} : { expectedSourceSectionId }),
    });
    if (!result.ok) {
      // The Web gateway also forwards Host codes that aren't declared in this client package.
      const code: string = result.error.code;
      const details = result.error.details;
      const hostCode = "hostCode" in details ? details.hostCode : undefined;
      if (
        code === "gateway/internal" ||
        code === "gateway/cancelled" ||
        code === "host/disconnected" ||
        code === "host/resync" ||
        code === "remote/offline" ||
        (code === "host/rejected" && (hostCode === -32093 || hostCode === -32094))
      )
        return { status: "unknown" };
      throw commandError("move to section", result.error);
    }
    if (result.value.sectionId !== sectionId)
      throw new Error("The requested section change was not confirmed.");
  }

  async moveWorkspaceToSection(
    workspaceId: WorkspaceId,
    sectionId: string | null,
    beforeWorkspaceId?: WorkspaceId | null,
  ): Promise<void> {
    const result = await this.model.moveWorkspaceToSection({
      workspaceId,
      sectionId,
      ...(beforeWorkspaceId !== undefined && { beforeWorkspaceId }),
    });
    if (!result.ok) throw commandError("move project to section", result.error);
    if (result.value.sectionId !== sectionId)
      throw new Error("The requested section change was not confirmed.");
  }

  async setDraftSection(sessionId: SessionId, sectionId: string | null): Promise<void> {
    const result = await this.model.setDraftSection({ sessionId, sectionId });
    if (!result.ok) throw commandError("set draft section", result.error);
    if (result.value.sectionId !== sectionId)
      throw new Error("The requested section change was not confirmed.");
  }

  async createThreadSection(name: string): Promise<WorkspaceCreateThreadSectionValue> {
    return sectionMutationValue(
      "create thread section",
      await this.model.createThreadSection({ name }),
    );
  }

  async updateThreadSection(
    sectionId: string,
    name: string,
  ): Promise<WorkspaceUpdateThreadSectionValue> {
    return sectionMutationValue(
      "update thread section",
      await this.model.updateThreadSection({ sectionId, name }),
    );
  }

  async deleteThreadSection(sectionId: string): Promise<WorkspaceDeleteThreadSectionValue> {
    return sectionMutationValue(
      "delete thread section",
      await this.model.deleteThreadSection({ sectionId }),
    );
  }

  async unpinSession(sessionId: SessionId): Promise<void> {
    const result = await this.model.unpinSession(sessionId);
    if (!result.ok) throw commandError("session unpin", result.error);
  }

  async setWorkspacePinned(workspaceId: WorkspaceId, pinned: boolean): Promise<void> {
    const result = await this.model.setWorkspacePinned({ workspaceId, pinned });
    if (!result.ok) throw commandError(pinned ? "pin" : "unpin", result.error);
  }

  async openDirectory(workspaceId: WorkspaceId, path?: string): Promise<void> {
    const result = await this.model.openDirectory({
      workspaceId,
      ...(path === undefined ? {} : { path }),
    });
    if (!result.ok) throw new WorkspaceOpenDirectoryError(result.error);
  }

  async insertSessionBefore(
    workspaceId: WorkspaceId,
    sessionId: SessionId,
    beforeSessionId?: SessionId,
  ): Promise<WorkspaceView> {
    const result = await this.model.insertSessionBefore(workspaceId, sessionId, beforeSessionId);
    if (!result.ok) throw commandError("move", result.error);
    return result.value.workspace;
  }
}

function sectionMutationValue(
  operation: string,
  result: RemoteResult<WorkspaceThreadSectionMutationValue>,
): WorkspaceThreadSectionMutationValue {
  if (result.ok) return result.value;
  if (result.error.code === "gateway/internal" || result.error.code === "gateway/cancelled")
    return { status: "unknown" };
  throw commandError(operation, result.error);
}

function commandError(operation: string, failure: RemoteFailure): Error {
  return new Error(`workspace ${operation} failed: ${failure.code}: ${failure.message}`);
}
