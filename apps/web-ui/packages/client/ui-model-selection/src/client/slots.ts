/**
 * ModelSelect's injected face. The target 'conversation.input.model' seat is
 * declared (children table) and typed by ui-conversation's composer-bar
 * entry; this package only contributes the single occupant, so no SlotMap
 * merge lives here.
 */
import type { RemoteResult } from "@deepseek-ai/dsh-typert-protocol";
import type { ModelSelection } from "@deepseek-ai/dsh-api-remotes/client";
import type { SnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { ModelDirectoryState } from "./directory.ts";
import type { AgentRoleState } from "./roles.ts";
import type { ThreadRoleSnapshot } from "@codexhost/shared-contracts";

/** Availability of cross-Harness context handoff for the current session. */
export type HarnessHandoffStatus = "ready" | "pending" | "unavailable" | "unsupported";

/** Host-scoped Role binding for this Session's Harness picker. */
export interface RoleSelectionControl {
  readonly store: Pick<SnapshotStore<AgentRoleState>, "subscribe" | "getSnapshot">;
  readonly load: (retryError?: boolean) => void;
  readonly subscribe: (listener: () => void) => () => void;
  /** Role a blank draft is bound to, or null. */
  readonly getDraftRoleSlug: () => string | null;
  /** Switch or clear the Role on an already-bound Session for subsequent turns. */
  readonly setThreadRole?: (roleSlug: string | null) => Promise<ThreadRoleSnapshot | null>;
}

/** Reactive session handoff trigger injected when Chat context handoff is available. */
export interface HarnessHandoffControl {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getStatus: () => HarnessHandoffStatus;
  readonly open: (targetHarnessId?: string) => void;
}

/** Injected business face of the composer model seat. */
export interface ModelSelectInjected {
  /** Whether this session supports Agent-bound model inspection and selection. */
  available: boolean;
  /** The session's shared directory store (same instance the /model popup reads). */
  directory: SnapshotStore<ModelDirectoryState>;
  /** Ensure the shared advisory catalog is loaded (errors land on the store). */
  load: () => void;
  /** Explicit model refresh is available on the local Host. */
  refreshModels?: (harnessId?: string) => Promise<void>;
  /**
   * Select a complete provider/model/reasoning selection.
   * @param selection - model selection and optional adapter-owned effort.
   * @param roleSlug - draft-only Role binding: a slug binds, null clears, omitted keeps it.
   * @returns the Host outcome, or undefined when this Session cannot select a model.
   */
  select: (
    selection: ModelSelection,
    roleSlug?: string | null,
  ) => Promise<RemoteResult<void> | undefined>;
  /** Roles offered beside native Harnesses for local and remote Peer Host Sessions. */
  roles?: RoleSelectionControl;
  /** Frozen Role identity of the owning Thread, including read-only remote Threads. */
  roleSnapshot?: {
    readonly subscribe: (listener: () => void) => () => void;
    readonly getRoleSnapshot: () => ThreadRoleSnapshot | null;
  };
  setFavorite?: (provider: string, modelId: string, enabled: boolean) => Promise<void>;
  /** Reactive remote host lookup used to resolve peer-scoped Harness icon URLs. */
  iconHost?: {
    readonly isRemoteSession: boolean;
    readonly subscribe: (listener: () => void) => () => void;
    readonly getHostId: () => string | undefined;
    readonly getHostOnline?: () => boolean;
  };
  /** Cross-Harness context handoff launcher for bound local sessions. */
  handoff?: HarnessHandoffControl;
  /** Open the Connections settings page (optionally focusing a specific Harness row). */
  openConnections?: (focusAgentId?: string) => void;
}
