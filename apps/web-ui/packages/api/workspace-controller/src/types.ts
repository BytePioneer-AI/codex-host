/**
 * Browser-safe request, result, and state-stream vocabulary for the Workspace
 * and directory-picking Remote namespaces this package owns. The picking seam
 * declares its own listing types, so they are re-exported here rather than
 * restated: a browser consumer reads the very declaration the backend answers.
 */

import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { SessionActivity, WorkspaceId } from "@deepseek-ai/dsh-workspace/types";

export type { WorkspaceId } from "@deepseek-ai/dsh-workspace/types";
export type {
  SessionActivity,
  SessionActivityItem,
  SessionActivityKind,
  SessionActivityKindMap,
} from "@deepseek-ai/dsh-workspace/types";
export type {
  DirectoryEntry,
  DirectoryListing,
} from "@deepseek-ai/dsh-host-directory-picker/types";

/** One durable Workspace projected for browser consumers. */
export interface WorkspaceView {
  readonly remote?: {
    readonly hostId: string;
    readonly displayName: string;
    readonly state: string;
    readonly color?: string;
  };
  readonly workspaceId: WorkspaceId;
  /** Canonical project identity when Codex owns the workspace. */
  readonly projectId?: string;
  /** Canonical host directory path (primary root). */
  readonly path: string;
  /** Ordered source folders for multi-root workspaces; first entry matches `path`. */
  readonly rootPaths?: readonly string[];
  /** User-visible title. */
  readonly title: string;
  /** Sessions accounted to this Workspace in manual order. */
  readonly sessionIds: readonly SessionId[];
  /** ISO-8601 creation instant. */
  readonly createdAt: string;
  /** ISO-8601 last-mutation instant. */
  readonly updatedAt: string;
}

declare module "@deepseek-ai/dsh-typert-protocol" {
  interface RemoteErrorDetailsMap {
    /** The requested directory cannot back a Workspace. */
    "workspace/invalid-path": { readonly path: string };
    /** Another Workspace already uses the requested name. */
    "workspace/name-conflict": { readonly name: string };
    /**
     * The Session still has running work — its own turn, a subagent, a
     * background job, or an active schedule — so archiving was refused
     * without a write; `activity` names what must stop first.
     */
    "workspace/session-active": {
      readonly sessionId: SessionId;
      readonly activity: readonly SessionActivity[];
    };
    /** The Session or its anchor is not in the Workspace's manual order. */
    "workspace/move-invalid": {
      readonly workspaceId: WorkspaceId;
      readonly sessionId: SessionId;
      readonly beforeSessionId?: SessionId;
    };
    /** The request names an archive scope this backend does not serve; nothing was written. */
    "session/archive-invalid": {};
    /** The verb needs an interaction the composed backend does not serve. */
    "directory-picker/unavailable": { readonly capability: string };
    /** The target is not fully qualified, or the backend cannot list it. */
    "directory-picker/unreadable": { readonly path: string };
    /** A child of that name is already there. */
    "directory-picker/exists": { readonly path: string };
    /** The parent is not fully qualified, the name is not one segment, or creation failed. */
    "directory-picker/create-failed": { readonly path: string };
  }
}

/** Existing directory requested for Workspace adoption. */
export interface WorkspaceCreateRequest {
  readonly path: string;
  readonly rootPaths?: readonly string[];
  readonly title?: string;
}

/** Created or previously registered Workspace. */
export interface WorkspaceCreateValue {
  readonly workspace: WorkspaceView;
  readonly created: boolean;
}

/** Workspace title mutation. */
export interface WorkspaceRenameRequest {
  readonly workspaceId: WorkspaceId;
  readonly title: string;
}

/** Workspace mutation returning the complete changed row. */
export interface WorkspaceValue {
  readonly workspace: WorkspaceView;
}

/** Workspace registration deletion. */
export interface WorkspaceDeleteRequest {
  readonly workspaceId: WorkspaceId;
}

/** Receipt after one Workspace registration is deleted. */
export interface WorkspaceDeleteValue {
  readonly deleted: true;
}

/** Local Workspace directory requested to open in the Host file manager. */
export interface WorkspaceOpenDirectoryRequest {
  readonly workspaceId: WorkspaceId;
  /** Registered root folder path; omitted opens the primary root. */
  readonly path?: string;
}

/** Receipt after opening a registered local Workspace folder. */
export interface WorkspaceOpenDirectoryValue {
  readonly opened: true;
}

/** DOM-insertBefore-like Workspace order mutation. */
export interface WorkspaceInsertBeforeRequest {
  readonly workspaceId: WorkspaceId;
  readonly beforeWorkspaceId?: WorkspaceId;
}

/** Complete Workspace registry order after a mutation. */
export interface WorkspaceOrderValue {
  readonly workspaceIds: readonly WorkspaceId[];
}

/** DOM-insertBefore-like Session membership order mutation. */
export interface WorkspaceInsertSessionBeforeRequest {
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly beforeSessionId?: SessionId;
}

/** Session requested for archival from Workspace grouping surfaces. */
export interface WorkspaceArchiveSessionRequest {
  readonly sessionId: SessionId;
  /** `"tree"` archives or restores the Session together with its delegation tree. */
  readonly scope?: "single" | "tree";
  /**
   * Stop the Session's running work — its turn, subagent descendants, owned
   * background jobs, and active schedules — instead of refusing the archive
   * as `workspace/session-active`. The stops are requested before the
   * archive write and are not awaited; the response arrives once the archive
   * set is durable.
   */
  readonly stopActivity?: boolean;
}

/** Session requested for restoration from the archived Session list. */
export interface WorkspaceUnarchiveSessionRequest {
  readonly sessionId: SessionId;
  readonly scope?: "single";
}

/** Session requested for deletion from Workspace grouping surfaces. */
export interface WorkspaceDeleteSessionRequest {
  readonly sessionId: SessionId;
}

/** Result returned after deleting a Session. */
export type WorkspaceDeleteSessionValue = Record<string, never>;

/** Complete archived Session set after a mutation. */
export interface WorkspaceArchiveValue {
  readonly archivedSessionIds: readonly SessionId[];
  /**
   * Descendants a `"tree"` archive left unarchived, such as running ones; omitted
   * when nothing was left behind.
   */
  readonly failedSessionIds?: readonly SessionId[];
}

/** Session requested for pinning ahead of unpinned Sessions on grouping surfaces. */
export interface WorkspacePinSessionRequest {
  readonly sessionId: SessionId;
}

/** One relative move within the visible pins of a single Host. */
export interface WorkspaceReorderPinnedSessionRequest {
  readonly sessionId: SessionId;
  readonly targetSessionId: SessionId;
  readonly position: "before" | "after";
  readonly expectedSessionIds: readonly SessionId[];
}

/** Session requested for removal from the pin set. */
export interface WorkspaceUnpinSessionRequest {
  readonly sessionId: SessionId;
}

/** Complete ordered pinned Session set after a mutation. */
export interface WorkspacePinValue {
  readonly pinnedSessionIds: readonly SessionId[];
}

/** Workspace requested for pinning or unpinning in the shared sidebar projection. */
export interface WorkspaceSetPinnedRequest {
  readonly workspaceId: WorkspaceId;
  readonly pinned: boolean;
}

/** Complete pinned Workspace set after a mutation, most recently pinned in Web first. */
export interface WorkspacePinnedWorkspacesValue {
  readonly pinnedWorkspaceIds: readonly WorkspaceId[];
}

export interface WorkspaceMoveSessionToSectionRequest {
  readonly sessionId: SessionId;
  readonly sectionId: string | null;
  /**
   * Optional positioning anchor within `sectionId`.
   * Omit for legacy behavior, pass `null` to append to the end, or pass a target
   * member `SessionId` to insert before it (rejected when `sectionId === null`).
   */
  readonly beforeSessionId?: SessionId | null;
  /** Compare the current section at the Owner before a drag removes the Thread. */
  readonly expectedSourceSectionId?: string;
}

export interface WorkspaceMoveWorkspaceToSectionRequest {
  readonly workspaceId: WorkspaceId;
  readonly sectionId: string | null;
  /** Reorder within the current section. A null anchor appends. */
  readonly beforeWorkspaceId?: WorkspaceId | null;
}

export interface WorkspaceMoveToSectionValue {
  readonly sectionId: string | null;
}

export type WorkspaceMoveSessionToSectionValue = WorkspaceMoveToSectionValue;

/**
 * Remember the section an unsent blank draft joins once its first prompt starts
 * the Thread. `null` clears an earlier target so a reused blank starts unsectioned.
 */
export interface WorkspaceSetDraftSectionRequest {
  readonly sessionId: SessionId;
  readonly sectionId: string | null;
}

export type WorkspaceSetDraftSectionValue = WorkspaceMoveToSectionValue;

/** Native section appearance supplied by Codex Desktop / official app-server. */
export interface WorkspaceThreadSectionAppearance {
  readonly icon: string | null;
  readonly color: string | null;
}

/** Definition of one custom Thread section returned by management RPCs. */
export interface WorkspaceThreadSectionDefinition {
  readonly id: string;
  readonly name: string;
  readonly appearance: WorkspaceThreadSectionAppearance | null;
}

/** Result of create/update/delete custom Thread section RPCs. */
export type WorkspaceThreadSectionMutationValue =
  | { readonly status: "unknown" }
  | {
      readonly status: "confirmed";
      readonly sectionId: string;
      readonly section: WorkspaceThreadSectionDefinition | null;
      readonly syncPending: boolean;
    };

export interface WorkspaceCreateThreadSectionRequest {
  readonly name: string;
}

export type WorkspaceCreateThreadSectionValue = WorkspaceThreadSectionMutationValue;

export interface WorkspaceUpdateThreadSectionRequest {
  readonly sectionId: string;
  readonly name: string;
  /** Omit to preserve existing appearance; pass null to clear. */
  readonly appearance?: WorkspaceThreadSectionAppearance | null;
}

export type WorkspaceUpdateThreadSectionValue = WorkspaceThreadSectionMutationValue;

export interface WorkspaceDeleteThreadSectionRequest {
  readonly sectionId: string;
}

export type WorkspaceDeleteThreadSectionValue = WorkspaceThreadSectionMutationValue;

/** Groups supplied by the native Codex app-server. */
export interface WorkspaceThreadSection {
  readonly id: string;
  readonly name: string;
  readonly appearance?: WorkspaceThreadSectionAppearance | null;
  readonly threadIds: readonly SessionId[];
  /** Workspaces of the Desktop projects placed in this section, in Desktop order. */
  readonly workspaceIds?: readonly WorkspaceId[];
}

/** Complete reconnect baseline for Workspace browser state. */
export interface WorkspaceBaseline {
  /** Shared owner allocates no-project cwd on first submission. */
  readonly canStartProjectless?: boolean;
  readonly projectAccess?: "owner" | "guest";
  readonly items: readonly WorkspaceView[];
  readonly archivedSessionIds: readonly SessionId[];
  /** Registry-global pin set, most recently pinned first. */
  readonly pinnedSessionIds: readonly SessionId[];
  /** Registry-global pinned Workspaces, recent Web pins first then Desktop order. */
  readonly pinnedWorkspaceIds?: readonly WorkspaceId[];
  readonly threadSections?: readonly WorkspaceThreadSection[];
  readonly threadSectionsV1?: true;
  /** The official catalog confirmed the currently published section IDs. */
  readonly threadSectionsComplete?: true;
}

/** One ordered Workspace change after a generation's baseline. */
export type WorkspaceFollowIncrement =
  | { readonly type: "projectSharing"; readonly enabled: boolean }
  | { readonly type: "upsert"; readonly workspace: WorkspaceView }
  | { readonly type: "remove"; readonly workspaceId: WorkspaceId }
  | { readonly type: "order"; readonly workspaceIds: readonly WorkspaceId[] }
  | { readonly type: "archived"; readonly archivedSessionIds: readonly SessionId[] }
  | { readonly type: "pinned"; readonly pinnedSessionIds: readonly SessionId[] }
  | { readonly type: "pinnedWorkspaces"; readonly pinnedWorkspaceIds: readonly WorkspaceId[] }
  | {
      readonly type: "threadSections";
      readonly threadSections: readonly WorkspaceThreadSection[];
      readonly threadSectionsV1?: true;
      readonly threadSectionsComplete?: true;
    };

/** Workspace state stream; every generation starts with exactly one baseline. */
export type WorkspaceFollowFrame =
  { readonly type: "baseline"; readonly value: WorkspaceBaseline } | WorkspaceFollowIncrement;
