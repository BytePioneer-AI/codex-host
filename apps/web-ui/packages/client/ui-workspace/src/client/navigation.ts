/** Workspace archive and directory UI capability. */

import { Service, type Context } from "@deepseek-ai/cordis";
import type {
  ClientRemote,
  DirectoryListing,
  ModelSelection,
  RemoteFailure,
} from "@deepseek-ai/dsh-api-remotes/client";
import type {
  ISessions,
  SessionCreateError,
  SessionReference,
  SessionTarget,
  SessionListState,
} from "@deepseek-ai/dsh-api-session-controller/client";
import {
  createSnapshotStore,
  scopeRelayV2StorageKey,
  type ObservableSnapshot,
} from "@deepseek-ai/dsh-client-store";
import type { SubagentAddress } from "@deepseek-ai/dsh-subagent/client";
import type {
  IWorkspaces,
  WorkspaceArchiveError,
  WorkspaceCreateError,
  WorkspaceId,
  WorkspaceSnapshot,
  WorkspaceView,
} from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { MainPanelId } from "@deepseek-ai/dsh-client-ui-layout/client";
import type { DraftInitializationOptions } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { RowToast, SidebarGroupListStatus, SidebarGroupRoomItem } from "./contract/slots.ts";
import type { HostObservable } from "@deepseek-ai/dsh-client-ui-slots";
import { pinOrderAccounts, pinOrderSource } from "./pin-order.ts";
import type { WorkspaceViewStoreActions } from "./stores.ts";
import { SessionKeepalive } from "./session-keepalive.ts";
import { RecentVisits } from "./recent-visits.ts";
import { NavigationHistoryController, type PanelSubView } from "./navigation-history-controller.ts";
import type { NavigationHistoryState } from "./navigation-history.ts";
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

type HiddenRelatedThread =
  | {
      readonly hostId: string;
      readonly parentId: string;
      readonly childId: string;
      readonly kind: "subagent" | "sidechat";
    }
  | { readonly kind: "unavailable"; readonly childId: string; readonly reason?: string };

type RelatedThreadRedirect = (
  target: HiddenRelatedThread,
  navigation: AbortSignal,
  onUnavailable?: (offline?: { message: string }) => void,
) => void;

interface MainSelection {
  readonly sessionId?: SessionId;
  readonly subagentAddress?: SubagentAddress;
}

interface CarriedDraftSelection {
  readonly currentId: SessionId;
  readonly roleSlug?: string;
  readonly selection?: ModelSelection;
}

function readDraftRoleSlug(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readDraftModelSelection(value: unknown): ModelSelection | undefined {
  if (typeof value !== "object" || value === null || !("next" in value)) return undefined;
  const next = (value as { next?: unknown }).next;
  if (typeof next !== "object" || next === null) return undefined;
  const candidate = next as { provider?: unknown; model?: unknown; reasoningEffort?: unknown };
  if (typeof candidate.provider !== "string" || typeof candidate.model !== "string")
    return undefined;
  return {
    provider: candidate.provider,
    model: candidate.model,
    ...(typeof candidate.reasoningEffort === "string"
      ? { reasoningEffort: candidate.reasoningEffort }
      : {}),
  };
}

/**
 * Optional content preparation for the resolved target Session. `sectionId`
 * starts the conversation from a custom Thread section: the blank remembers it
 * and the Host appends the Thread to that section once the first prompt starts it.
 */
type InitialModel = NonNullable<Parameters<ISessions["create"]>[0]>["initialModel"];

export type StartSessionOptions = DraftInitializationOptions & {
  readonly sectionId?: string;
  readonly initialModel?: InitialModel;
};

/** Local target resolution; it is independent of sidebar and configuration loading. */
export type SessionOpeningState =
  | { readonly state: "idle" }
  | { readonly state: "loading"; readonly sessionId: SessionId }
  | { readonly state: "error"; readonly sessionId: SessionId; readonly message: string };

/** Classified failure categories for New Session creation on the Hero surface. */
export type SessionCreationFailureReason = "no-harness" | "workspace-required" | "unknown";

/** Pending or failed New Session creation displayed immediately on the Hero surface. */
export type SessionCreationState =
  | { readonly state: "idle" }
  | {
      readonly state: "creating";
      readonly workspaceId: WorkspaceId | null;
      readonly token: number;
      readonly initialPrompt?: string;
    }
  | {
      readonly state: "error";
      readonly workspaceId: WorkspaceId | null;
      readonly reason: SessionCreationFailureReason;
      readonly message?: string;
      readonly token: number;
      readonly initialPrompt?: string;
    };

/** Workspace archive and directory operations consumed by Client UI domains. */
export interface UiWorkspace {
  /**
   * Select a Session and show its Conversation as one UI navigation action.
   * Unknown IDs resolve through their own summary read; failures surface in `opening`.
   * @param target - Session identity or durable direct-parent subagent address to display.
   * @param continuation - existing layout navigation when revealing the verified parent of a related Thread.
   */
  openSession(target: SessionTarget, continuation?: AbortSignal): void;
  /** Replace the selected conversation tab after a confirmed handoff. */
  continueSession?(sourceId: SessionId, targetId: SessionId): Promise<void>;
  /** Read-only single-slot speculative prewarm for pointerdown/hover; never alters selection. */
  prewarmSession?(target: SessionTarget): void;
  /** Cancel any active speculative prewarm lease (e.g. on dragstart). */
  cancelPrewarmSession?(): void;
  /** Current ID-resolution progress or failure, not conversation-history readiness. */
  readonly opening: ObservableSnapshot<SessionOpeningState>;
  /** Retry only the current failed target; never resubmit a write. */
  retryOpening(): void;
  /** Current New Session creation progress or failure on the Hero surface. */
  readonly creating: ObservableSnapshot<SessionCreationState>;
  /** Retry the current failed New Session creation while keeping the user's draft. */
  retryCreating(): void;
  /**
   * Connect a Workspace and open its Session unless a later navigation supersedes it.
   * @param workspaceId - target Workspace.
   * @param beforeOpen - optional synchronous preparation for the selected Session,
   * skipped after supersession; a throw aborts the open and releases the retained reference.
   * @returns completion; a superseded request may create a Session but does not open it.
   * @throws on failure; a refused creation is also shown through the Workspace
   * notice unless a later navigation or disposal superseded the request.
   */
  openWorkspace(
    workspaceId: WorkspaceId | null,
    beforeOpen?: (sessionId: SessionId) => void,
  ): Promise<void>;
  /**
   * Fork a Session without changing the current selection.
   * @param sessionId - source Session.
   * @param onCreated - observer before the optional child-title update.
   * @returns the child SessionId after creation and inherited-title increment.
   */
  forkSession(sessionId: SessionId, onCreated?: (childId: SessionId) => void): Promise<SessionId>;
  /**
   * Resolve the reusable or newly created blank Session for a Workspace.
   * @param workspaceId - target Workspace.
   * @returns a Session already addressable through the Session Controller.
   */
  connectWorkspace(workspaceId: WorkspaceId): Promise<SessionId>;
  /**
   * Start a New Session flow and navigate to its Session; a creation the Host
   * refuses is shown through the Workspace notice and leaves the selection as it was.
   * @param workspaceId - explicit target; shared mode defaults to no project, standalone inherits a Workspace.
   * @param options - initial content; existing text or attachments are preserved unless clearPreviousDraft is true.
   */
  startSession(workspaceId?: WorkspaceId, options?: StartSessionOptions): void;
  /** Open a local folder from a link and show a notice if its Workspace cannot be resolved. */
  startSessionInFolder(path: string, options?: StartSessionOptions): Promise<void>;
  /**
   * Archive a Session and clear it when it is the current selection.
   * @param sessionId - Session to archive.
   * @param options - `stopActivity` asks the Host to stop the Session's running work instead of
   *   refusing; `scope` defaults to `"single"` and `"tree"` archives the complete descendant tree
   *   on Hosts that support it.
   */
  archiveSession(
    sessionId: SessionId,
    options?: {
      readonly stopActivity?: boolean;
      readonly scope?: "single" | "tree";
    },
  ): Promise<void>;
  /**
   * Unarchive a Session, restoring it to its recorded Workspace position.
   * @param sessionId - Session to unarchive.
   */
  unarchiveSession(sessionId: SessionId): Promise<void>;
  /**
   * Delete a Session on the Host and clear it when it is the current selection.
   * @param sessionId - Session to delete.
   */
  deleteSession?(sessionId: SessionId): Promise<void>;
  /**
   * Pin a Session on the Host, then lead it in its accounts' saved orders
   * (its Workspace group or Ungrouped, and the flat list). The order write
   * reads the memberships current at completion, so reorders that landed
   * while the Host call was pending keep their positions.
   * @param sessionId - Session to pin.
   */
  pinSession(sessionId: SessionId): Promise<void>;
  /**
   * Unpin a Session on the Host; saved positions stay as they are.
   * @param sessionId - Session to unpin.
   */
  unpinSession(sessionId: SessionId): Promise<void>;
  /**
   * Open the Host-native directory picker.
   * @returns the selected directory, or null when cancelled.
   */
  pickDirectory(): Promise<string | null>;
  /**
   * List one Host directory level.
   * @param path - directory path; absent selects the Host home.
   * @param signal - cancellation for a superseded scan.
   * @returns directory entries and breadcrumb ancestry.
   */
  listDirectory(path?: string, signal?: AbortSignal): Promise<DirectoryListing>;
  /**
   * Create a child directory.
   * @param path - existing parent directory.
   * @param name - child directory name.
   * @returns created absolute path.
   */
  createDirectory(path: string, name: string): Promise<string>;
  /**
   * Bind an external Group Chat room summary source for Pinned and Recent sidebar projection.
   * Returns a disposer that unbinds the source.
   */
  setGroupSidebarSource(
    source: HostObservable<readonly SidebarGroupRoomItem[]>,
    statusSource?: HostObservable<SidebarGroupListStatus>,
    onOpenMemberThread?: (roomId: string, threadId: SessionId) => void,
    onMarkGroupRoomsRead?: (roomIds: readonly string[]) => void,
  ): () => void;
  /** Open a Group Chat member Thread via the bound group sidebar opener, falling back to `openSession`. */
  openGroupMemberThread(roomId: string, threadId: SessionId): void;
  /** Advance the Group Chat read cursor of the given rooms via the bound group sidebar source. */
  markGroupRoomsRead(roomIds: readonly string[]): void;
  /**
   * Register a redirect handler for hidden related Threads (direct subagents & persistent Side Chats)
   * intercepted before `replaceMain()` on cached, sync, or cold `openSession()` paths.
   */
  setRelatedThreadRedirect?(handler: RelatedThreadRedirect): () => void;
  /**
   * Register a global search overlay handler invoked by the sidebar search button
   * (falls back to inline sidebar search when unregistered). Returns a disposer.
   */
  setGlobalSearchHandler?(handler: () => void): () => void;
  /** Whether global Back and Forward have a target. */
  readonly navigationHistory?: ObservableSnapshot<NavigationHistoryState>;
  /** Show the previous main-view location (Thread, draft, or global panel). */
  goBack?(): void;
  /** Show the next main-view location after a Back. */
  goForward?(): void;
  /**
   * Make Back/Forward revisit locations inside a main panel, such as the page
   * selected in the Plugins workspace.
   * @returns a disposer for the registration.
   */
  registerPanelSubView?(panelId: MainPanelId, view: PanelSubView): () => void;
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    /** Cross-Controller Workspace navigation and directory UI capability. */
    uiWorkspace: UiWorkspace;
  }
}

/** Structured directory failure exposed to directory UI consumers. */
export class DirectoryBrowseError extends Error {
  override readonly name = "DirectoryBrowseError";

  /** @param rpcError - Host directory business failure. */
  constructor(readonly rpcError: RemoteFailure) {
    super(`directory browse failed: ${rpcError.code}: ${rpcError.message}`);
  }
}

/** Implements Workspace archive and directory UI operations. */
class UiWorkspaceService extends Service implements UiWorkspace {
  private readonly connecting = new Map<WorkspaceId, Promise<SessionId>>();
  private readonly lifetime = new AbortController();
  private relatedThreadRedirect?: RelatedThreadRedirect;
  private globalSearchHandler?: () => void;
  private readonly selection = createSnapshotStore<MainSelection>(
    {},
    { persist: { name: scopeRelayV2StorageKey("dsh.sessions.current") } },
  );
  private mainReference: SessionReference | undefined;
  private mainIsRemote = false;
  /**
   * Tree archive calls in flight per root. While any is pending, the optimistic root
   * overlay must not close the open root view.
   */
  private readonly pendingTreeArchives = new Map<SessionId, number>();
  /** Restore sequence when each Session was last restored by an explicit unarchive. */
  private restoreRequestSeq = 0;
  private readonly restoredSessionSeq = new Map<SessionId, number>();
  private disposeMainSessionWatch: (() => void) | undefined;
  readonly opening = createSnapshotStore<SessionOpeningState>({ state: "idle" });
  private retryOpen: (() => void) | undefined;
  private openingLoad: { readonly stop: () => void } | undefined;
  readonly creating = createSnapshotStore<SessionCreationState>({ state: "idle" });
  private retryCreate: (() => void) | undefined;
  private creatingLoad: { readonly stop: () => void } | undefined;
  private creationToken = 0;
  /** The projectless blank last opened in the main view; abandoned creations never set it. */
  private openedProjectlessBlank: SessionId | undefined;
  private readonly keepalive: SessionKeepalive;
  /** Stable browser tab order; does not own Session references. */
  readonly recentVisits: RecentVisits;
  private readonly history: NavigationHistoryController;
  /** Sessions the Host reported removed during this page's lifetime. */
  private readonly removedSessionIds = new Set<SessionId>();
  /** Whether startup restoration may still change the selection. */
  private startupSettling: () => boolean = () => true;
  /** Group Chat rooms projected into Pinned and Recent sidebar sections. */
  readonly groupRooms = createSnapshotStore<readonly SidebarGroupRoomItem[]>([]);
  /** Group Chat list loading, error, and remote peer failure status. */
  readonly groupListStatus = createSnapshotStore<SidebarGroupListStatus>({
    loading: false,
    listError: false,
    failedHostIds: [],
  });
  private disposeGroupRoomsSource: (() => void) | undefined;
  private groupMemberOpener: ((roomId: string, threadId: SessionId) => void) | undefined;
  private groupRoomsReadMarker: ((roomIds: readonly string[]) => void) | undefined;
  /** Blanks this client pointed at a section, keyed to their target sectionId for draft handoffs. */
  private readonly sectionTargetedDrafts = new Map<SessionId, string>();
  /** Pending sectionId for an in-flight or failed creation before mainReference is established. */
  private pendingCreationSection:
    { readonly token: number; readonly sectionId: string } | undefined;

  /**
   * @param ctx - Client root Context.
   * @param directoryPicker - the directory-picking Remote namespace.
   * @param workspaces - pure Workspace Controller.
   * @param sessions - pure Session Controller.
   * @param view - the browser's viewing-store write set (one instance shared with its registration).
   * @param notify - show one notice through the Workspace notice channel.
   */
  constructor(
    ctx: Context,
    private readonly directoryPicker: ClientRemote["directoryPicker"],
    private readonly workspaces: IWorkspaces,
    private readonly sessions: ISessions,
    private readonly view: Pick<WorkspaceViewStoreActions, "pinSessionOrder">,
    private readonly notify: (toast: RowToast) => void,
    private readonly sessionRemote?: Pick<ClientRemote["session"], "selectModel">,
  ) {
    super(ctx, "uiWorkspace");
    this.keepalive = new SessionKeepalive(sessions, workspaces);
    const remote = ctx.get("remote");
    this.recentVisits = new RecentVisits(
      sessions,
      workspaces,
      remote === undefined ? undefined : (listener) => remote.$on("api-session/removed", listener),
      () => notify({ kind: "recentVisitsStorageFailed" }),
    );
    this.history = new NavigationHistoryController({
      panelInfo: ctx.layout.panelInfo,
      selection: this.selection,
      opening: this.opening,
      creating: this.creating,
      isReconciling: () => this.startupSettling() || ctx.layout.reconciling === true,
      hasMainPanel: (panelId) =>
        ctx
          .get("slots")
          ?.entries("main")
          .some((entry) => entry.options.key === panelId) ?? true,
      isSessionAvailable: (sessionId) =>
        !this.removedSessionIds.has(sessionId) &&
        !this.workspaces.list.getSnapshot().archivedSessionIds.includes(sessionId),
      selectPanel: (panelId) => {
        ctx.layout.selectPanel(panelId);
      },
      openSession: (target, cancelSignal) => this.startOpen(target, undefined, cancelSignal),
      showHome: () => {
        this.ctx.layout.beginNavigation();
        this.clearMain();
      },
    });
    ctx.effect(() => {
      const saved = this.selection.getSnapshot();
      const stopVisits = this.recentVisits.start(
        saved.subagentAddress?.childSessionId ?? saved.sessionId,
      );
      const stopKeepalive = this.keepalive.start();
      const stop = this.watchNavigation();
      const stopHistory = this.history.start();
      const prune = (): void => {
        this.history.prune();
      };
      const stopHistoryPruning = [
        this.workspaces.list.subscribe(prune),
        ctx.get("slots")?.subscribe("main", prune),
        remote?.$on("api-session/removed", (sessionId: SessionId) => {
          // Withdrawing a subagent's live Agent is not deleting its readable
          // history (SessionManager.handleSessionRemoved, RecentVisits).
          if (
            this.sessions.subagentAddress(sessionId) !== undefined ||
            this.sessions.list.getSnapshot().byId[sessionId]?.origin === "subagent" ||
            this.history.holdsSubagent(sessionId)
          )
            return;
          this.removedSessionIds.add(sessionId);
          prune();
        }),
      ];
      return () => {
        for (const dispose of stopHistoryPruning) dispose?.();
        stopHistory();
        stop();
        this.lifetime.abort();
        stopKeepalive();
        stopVisits();
        this.disposeMainSessionWatch?.();
        this.disposeMainSessionWatch = undefined;
        this.disposeGroupRoomsSource?.();
        this.disposeGroupRoomsSource = undefined;
        const reference = this.mainReference;
        this.mainReference = undefined;
        this.mainIsRemote = false;
        reference?.release();
      };
    }, "ui-workspace: Workspace navigation policy");
  }

  setGroupSidebarSource(
    source: HostObservable<readonly SidebarGroupRoomItem[]>,
    statusSource?: HostObservable<SidebarGroupListStatus>,
    onOpenMemberThread?: (roomId: string, threadId: SessionId) => void,
    onMarkGroupRoomsRead?: (roomIds: readonly string[]) => void,
  ): () => void {
    this.disposeGroupRoomsSource?.();
    this.groupMemberOpener = onOpenMemberThread;
    this.groupRoomsReadMarker = onMarkGroupRoomsRead;
    const syncRooms = (): void => {
      this.groupRooms.set(source.getSnapshot());
    };
    const syncStatus = (): void => {
      this.groupListStatus.set(
        statusSource?.getSnapshot() ?? { loading: false, listError: false, failedHostIds: [] },
      );
    };
    syncRooms();
    syncStatus();
    const unsubRooms = source.subscribe(syncRooms);
    const unsubStatus = statusSource?.subscribe(syncStatus);
    let disposed = false;
    const dispose = (): void => {
      if (disposed) return;
      disposed = true;
      unsubRooms();
      unsubStatus?.();
      if (this.disposeGroupRoomsSource === dispose) {
        this.disposeGroupRoomsSource = undefined;
        this.groupMemberOpener = undefined;
        this.groupRoomsReadMarker = undefined;
        this.groupRooms.set([]);
        this.groupListStatus.set({ loading: false, listError: false, failedHostIds: [] });
      }
    };
    this.disposeGroupRoomsSource = dispose;
    return dispose;
  }

  openGroupMemberThread(roomId: string, threadId: SessionId): void {
    if (this.groupMemberOpener !== undefined) {
      this.groupMemberOpener(roomId, threadId);
      return;
    }
    this.openSession(threadId);
  }

  markGroupRoomsRead(roomIds: readonly string[]): void {
    this.groupRoomsReadMarker?.(roomIds);
  }

  async connectWorkspace(workspaceId: WorkspaceId): Promise<SessionId> {
    const workspace = this.workspaces.list
      .getSnapshot()
      .items.find((item) => item.workspaceId === workspaceId);
    if (workspace === undefined) {
      throw new Error(`uiWorkspace.connectWorkspace: unknown workspace ${workspaceId}`);
    }
    const inflight = this.connecting.get(workspaceId);
    if (inflight !== undefined) return inflight;

    const attempt = this.reuseOrCreateBlank(workspace).finally(() => {
      this.connecting.delete(workspaceId);
    });
    this.connecting.set(workspaceId, attempt);
    return attempt;
  }

  private async reuseOrCreateBlank(
    workspace: WorkspaceView,
    roleSlug?: string,
  ): Promise<SessionId> {
    const archived = this.workspaces.list.getSnapshot().archivedSessionIds;
    const sessions = this.sessions.list.getSnapshot();
    for (const id of sessions.ids) {
      const summary = sessions.byId[id];
      if (
        summary === undefined ||
        !summary.blank ||
        summary.cwd !== workspace.path ||
        !workspace.sessionIds.includes(id) ||
        archived.includes(id)
      )
        continue;
      const reused = await this.tryReuseBlank(workspace.workspaceId, id, {
        ...(roleSlug === undefined ? {} : { roleSlug }),
      });
      if (reused !== undefined) return reused;
    }
    return this.sessions.create({
      workspaceId: workspace.workspaceId,
      ...(roleSlug === undefined ? {} : { roleSlug }),
    });
  }

  /**
   * Resolve the blank Session for a New Session without a project. Reusing the
   * existing projectless blank keeps its unsent composer draft, which is
   * persisted per Session and unreachable once a fresh blank replaces it.
   */
  private async reuseOrCreateProjectlessBlank(roleSlug?: string): Promise<SessionId> {
    const workspaces = this.workspaces.list.getSnapshot();
    const sessions = this.sessions.list.getSnapshot();
    const reusable = (id: SessionId): boolean => {
      const summary = sessions.byId[id];
      if (
        summary === undefined ||
        !summary.blank ||
        summary.cwd !== undefined ||
        summary.parentId !== undefined ||
        summary.origin !== undefined ||
        this.isRemoteSession(id) ||
        workspaces.archivedSessionIds.includes(id) ||
        workspaces.items.some((workspace) => workspace.sessionIds.includes(id))
      )
        return false;
      const candidateRole = readDraftRoleSlug(
        (summary.projectionValues as { draftRoleSlug?: unknown } | undefined)?.draftRoleSlug,
      );
      return roleSlug === undefined ? candidateRole === undefined : candidateRole === roleSlug;
    };
    // An abandoned concurrent creation can leave an earlier-listed blank; the opened one holds the draft.
    const opened = this.openedProjectlessBlank;
    const id = opened !== undefined && reusable(opened) ? opened : sessions.ids.find(reusable);
    return (
      (id === undefined
        ? undefined
        : await this.tryReuseBlank(undefined, id, {
            ...(roleSlug === undefined ? {} : { roleSlug }),
          })) ?? this.sessions.create(roleSlug === undefined ? undefined : { roleSlug })
    );
  }

  /** Open a projectless blank in the main view and remember it for the next New Session. */
  private openProjectlessBlank(
    sessionId: SessionId,
    navigation: AbortSignal,
    panel: "reveal" | "preserve",
    beforeOpen?: (sessionId: SessionId) => void,
    preserveSavedSelection = false,
  ): void {
    this.replaceMain(sessionId, navigation, panel, beforeOpen, preserveSavedSelection);
    if (this.mainReference?.sessionId === sessionId) this.openedProjectlessBlank = sessionId;
  }

  private async tryReuseBlank(
    workspaceId: WorkspaceId | undefined,
    sessionId: SessionId,
    { restore = false, roleSlug }: { restore?: boolean; roleSlug?: string } = {},
  ): Promise<SessionId | undefined> {
    const scope = workspaceId === undefined ? {} : { workspaceId };
    try {
      return await this.sessions.create({
        ...scope,
        sessionId,
        ...(!restore && workspaceId !== undefined && roleSlug === undefined
          ? { matchProjectDefault: true }
          : {}),
        ...(roleSlug === undefined ? {} : { roleSlug }),
      });
    } catch (error: unknown) {
      // The CH Host's `session/busy` is not in the client's declared error map; compare as text.
      const code: string | undefined = sessionCreateErrorOf(error)?.rpcError.code;
      // Non-restore blank candidate scans treat `session/busy` as a stale draft; restore keeps conflicts.
      if (code !== "session/writer-held" && !(!restore && code === "session/busy")) throw error;
      return undefined;
    }
  }

  /**
   * Read an explicit Role or Harness/Model choice on the currently open local
   * blank draft so picking a local project preserves it instead of resetting to
   * the project's default Harness.
   */
  private carriedDraftSelection(
    targetWorkspaceId: WorkspaceId | null,
  ): CarriedDraftSelection | undefined {
    const currentId = this.mainReference?.sessionId;
    if (currentId === undefined || this.isRemoteSession(currentId)) return undefined;
    const summary = this.sessions.list.getSnapshot().byId[currentId];
    if (summary?.blank !== true) return undefined;
    if (targetWorkspaceId !== null) {
      const target = this.workspaces.list
        .getSnapshot()
        .items.find((item) => item.workspaceId === targetWorkspaceId);
      if (target === undefined || target.remote !== undefined) return undefined;
    }
    const projections = this.sessions.binding(currentId)?.session.projections;
    const roleSlug =
      readDraftRoleSlug(projections?.faceOf("draftRoleSlug").getSnapshot()) ??
      readDraftRoleSlug(
        (summary.projectionValues as { draftRoleSlug?: unknown } | undefined)?.draftRoleSlug,
      );
    const explicitSelection = projections?.faceOf("draftSelectionExplicit").getSnapshot() === true;
    const selection =
      readDraftModelSelection(projections?.faceOf("modelSelection").getSnapshot()) ??
      readDraftModelSelection(
        (summary.projectionValues as { modelSelection?: unknown } | undefined)?.modelSelection,
      );
    if (roleSlug !== undefined) {
      return {
        currentId,
        roleSlug,
        ...(selection === undefined ? {} : { selection }),
      };
    }
    if (explicitSelection && selection !== undefined) {
      return { currentId, selection };
    }
    return undefined;
  }

  private draftMatchesWorkspace(
    sessionId: SessionId,
    targetWorkspaceId: WorkspaceId | null,
  ): boolean {
    const workspaces = this.workspaces.list.getSnapshot().items;
    if (targetWorkspaceId === null) {
      const summary = this.sessions.list.getSnapshot().byId[sessionId];
      return (
        summary?.cwd === undefined &&
        !workspaces.some((workspace) => workspace.sessionIds.includes(sessionId))
      );
    }
    const target = workspaces.find((workspace) => workspace.workspaceId === targetWorkspaceId);
    return target?.sessionIds.includes(sessionId) === true;
  }

  private async resolveWorkspaceDraftWithSelection(
    workspaceId: WorkspaceId | null,
    carried: CarriedDraftSelection,
  ): Promise<SessionId> {
    const selectModel =
      this.sessionRemote?.selectModel ??
      (
        this.ctx.get("remote.session" as never) as
          Pick<ClientRemote["session"], "selectModel"> | undefined
      )?.selectModel;
    if (carried.roleSlug !== undefined) {
      let sessionId: SessionId;
      if (workspaceId === null) {
        sessionId = await this.reuseOrCreateProjectlessBlank(carried.roleSlug);
      } else {
        const workspace = this.workspaces.list
          .getSnapshot()
          .items.find((item) => item.workspaceId === workspaceId);
        if (workspace === undefined) {
          throw new Error(`uiWorkspace.openWorkspace: unknown workspace ${workspaceId}`);
        }
        sessionId = await this.reuseOrCreateBlank(workspace, carried.roleSlug);
      }
      if (carried.selection !== undefined && selectModel !== undefined) {
        await selectModel({
          sessionId,
          ...carried.selection,
          roleSlug: carried.roleSlug,
        }).catch(() => undefined);
      }
      return sessionId;
    }
    const sessionId =
      workspaceId === null
        ? await this.sessions.create()
        : await this.sessions.create({ workspaceId });
    if (carried.selection !== undefined && selectModel !== undefined) {
      await selectModel({
        sessionId,
        ...carried.selection,
        roleSlug: null,
      }).catch(() => undefined);
    }
    return sessionId;
  }

  setRelatedThreadRedirect(handler: RelatedThreadRedirect): () => void {
    this.relatedThreadRedirect = handler;
    return () => {
      if (this.relatedThreadRedirect === handler) this.relatedThreadRedirect = undefined;
    };
  }

  setGlobalSearchHandler(handler: () => void): () => void {
    this.globalSearchHandler = handler;
    return () => {
      if (this.globalSearchHandler === handler) this.globalSearchHandler = undefined;
    };
  }

  get navigationHistory(): ObservableSnapshot<NavigationHistoryState> {
    return this.history.state;
  }

  goBack(): void {
    this.history.goBack();
  }

  goForward(): void {
    this.history.goForward();
  }

  registerPanelSubView(panelId: MainPanelId, view: PanelSubView): () => void {
    return this.history.registerSubView(panelId, view);
  }

  openGlobalSearch(): boolean {
    if (this.globalSearchHandler === undefined) return false;
    this.globalSearchHandler();
    return true;
  }

  openSession(target: SessionTarget, continuation?: AbortSignal): void {
    this.startOpen(target, continuation);
  }

  /**
   * Open a Session in the main view.
   * @returns the open's navigation signal, which aborts when a later navigation
   * supersedes it; undefined when nothing was started.
   */
  private startOpen(
    target: SessionTarget,
    continuation?: AbortSignal,
    cancelSignal?: AbortSignal,
  ): AbortSignal | undefined {
    if (continuation?.aborted || cancelSignal?.aborted) return undefined;
    if (
      typeof target === "string" &&
      this.workspaces.list.getSnapshot().archivedSessionIds.includes(target)
    ) {
      this.notify({ kind: "archivedNotOpenable" });
      return undefined;
    }
    const navigation = AbortSignal.any(
      cancelSignal === undefined
        ? [continuation ?? this.ctx.layout.beginNavigation(), this.lifetime.signal]
        : [continuation ?? this.ctx.layout.beginNavigation(), this.lifetime.signal, cancelSignal],
    );
    const openInMain = (): void => {
      this.replaceMain(target, navigation, continuation === undefined ? "reveal" : "preserve");
      if (continuation !== undefined) this.ctx.layout.selectPanel(null, navigation);
    };
    this.clearOpening();
    if (
      typeof target !== "string" ||
      this.sessions.list.getSnapshot().byId[target] !== undefined ||
      this.sessions.syncSummary?.(target) === true
    ) {
      if (
        typeof target === "string" &&
        !target.startsWith("web-remote:") &&
        this.relatedThreadRedirect !== undefined
      ) {
        const cached = this.sessions.list.getSnapshot().byId[target];
        if (cached?.origin === "subagent") {
          const parentId = cached.parentId;
          if (typeof parentId === "string" && parentId.length > 0 && parentId !== target) {
            this.relatedThreadRedirect(
              { hostId: "local", parentId, childId: target, kind: "subagent" },
              navigation,
            );
          } else {
            this.relatedThreadRedirect(
              { kind: "unavailable", childId: target, reason: "missing-parent" },
              navigation,
            );
          }
          return navigation;
        }
      }
      openInMain();
      return navigation;
    }
    void this.resolveSession(
      target,
      navigation,
      () => {
        if (this.workspaces.list.getSnapshot().archivedSessionIds.includes(target)) {
          this.notify({ kind: "archivedNotOpenable" });
          return;
        }
        openInMain();
      },
      () => this.openSession(target),
    );
    return navigation;
  }

  async continueSession(sourceId: SessionId, targetId: SessionId): Promise<void> {
    const isCurrent = () =>
      this.mainReference?.sessionId === sourceId &&
      this.ctx.layout.panelInfo.getSnapshot().activePanelId === null;
    if (!isCurrent() || sourceId === targetId) return;
    const navigation = AbortSignal.any([this.ctx.layout.beginNavigation(), this.lifetime.signal]);
    const open = (): void => {
      if (navigation.aborted || !isCurrent()) return;
      if (this.workspaces.list.getSnapshot().archivedSessionIds.includes(targetId)) {
        this.notify({ kind: "archivedNotOpenable" });
        return;
      }
      // The successor stands in for the source's history entry, as it does for its tab.
      this.history.replacing(() => {
        this.replaceMain(targetId, navigation, "preserve", undefined, false, sourceId);
      });
    };
    if (
      this.sessions.list.getSnapshot().byId[targetId] !== undefined ||
      this.sessions.syncSummary?.(targetId) === true
    ) {
      open();
      return;
    }
    await this.resolveSession(targetId, navigation, open, () => {
      void this.continueSession(sourceId, targetId);
    });
  }

  prewarmSession(target: SessionTarget): void {
    if (this.lifetime.signal.aborted) return;
    this.keepalive.speculativeWarm(target);
  }

  cancelPrewarmSession(): void {
    this.keepalive.cancelSpeculativeWarm();
  }

  /** Remove only the tab entry; keep the current conversation and navigation unchanged. */
  closeSessionTab(sessionId: SessionId): void {
    this.recentVisits.close(sessionId);
  }

  /** Remove all tab entries without changing the current conversation or navigation. */
  closeAllSessionTabs(): void {
    this.recentVisits.closeAll();
  }

  retryOpening(): void {
    // A failed Back/Forward retries as that traversal, keeping Forward entries.
    if (this.retryOpen !== undefined && this.history.retryFailedTraversal()) return;
    this.retryOpen?.();
  }

  retryCreating(): void {
    this.retryCreate?.();
  }

  private clearOpening(): void {
    this.openingLoad?.stop();
    this.openingLoad = undefined;
    this.retryOpen = undefined;
    this.opening.set({ state: "idle" });
  }

  private async resolveSession(
    sessionId: SessionId,
    signal: AbortSignal,
    resolved: () => void,
    retry: () => void,
    onMissing?: (offline?: { readonly message: string }) => void,
  ): Promise<void> {
    if (signal.aborted) return;
    this.openingLoad?.stop();
    this.retryOpen = undefined;
    // Cordis traces function-valued service properties; a plain holder preserves request identity.
    const load = { stop: (): void => signal.removeEventListener("abort", clear) };
    const clear = (): void => {
      load.stop();
      if (this.openingLoad !== load) return;
      this.openingLoad = undefined;
      this.opening.set({ state: "idle" });
      this.retryOpen = undefined;
    };
    signal.addEventListener("abort", clear, { once: true });
    this.openingLoad = load;
    this.opening.set({ state: "loading", sessionId });
    try {
      if (signal.aborted || this.openingLoad !== load) return;
      await this.sessions.loadSummary(sessionId);
      if (signal.aborted || this.openingLoad !== load) return;
      if (this.sessions.list.getSnapshot().byId[sessionId] === undefined) {
        if (onMissing !== undefined) {
          clear();
          onMissing();
          return;
        }
        throw new Error(`Session not found: ${sessionId}`);
      }
      resolved();
      clear();
    } catch (error: unknown) {
      if (signal.aborted || this.openingLoad !== load) return;
      const hiddenOutcome = hiddenRelatedThreadOf(error, sessionId);
      if (hiddenOutcome !== undefined && this.relatedThreadRedirect !== undefined) {
        clear();
        if (hiddenOutcome.kind === "unavailable") {
          onMissing?.();
          this.relatedThreadRedirect(hiddenOutcome, signal);
          return;
        }
        this.relatedThreadRedirect(
          hiddenOutcome,
          signal,
          onMissing === undefined
            ? undefined
            : (offline) => {
                if (!signal.aborted) onMissing(offline);
              },
        );
        return;
      }
      const offline = remoteFailureCode(error) === "remote/offline";
      if (onMissing !== undefined && (offline || isMissingSessionError(error))) {
        clear();
        onMissing(offline ? { message: creationFailureMessage(error) } : undefined);
        return;
      }
      this.retryOpen = retry;
      this.opening.set({ state: "error", sessionId, message: creationFailureMessage(error) });
    }
  }

  async openWorkspace(
    workspaceId: WorkspaceId | null,
    beforeOpen?: (sessionId: SessionId) => void,
  ): Promise<void> {
    if (this.mainReference === undefined) {
      const current = this.creating.getSnapshot();
      const token = current.state === "idle" ? ++this.creationToken : current.token;
      const initialPrompt = current.state === "idle" ? undefined : current.initialPrompt;
      const sectionId =
        current.state !== "idle" && this.pendingCreationSection?.token === current.token
          ? this.pendingCreationSection.sectionId
          : undefined;
      await this.runCreation({
        workspaceId,
        token,
        ...(initialPrompt === undefined ? {} : { initialPrompt }),
        ...(sectionId === undefined ? {} : { sectionId }),
        ...(beforeOpen === undefined ? {} : { beforeOpen }),
      });
      return;
    }
    const sourceSessionId = this.mainReference.sessionId;
    const carried = this.carriedDraftSelection(workspaceId);
    if (carried !== undefined && this.draftMatchesWorkspace(carried.currentId, workspaceId)) {
      return;
    }
    const sourceSummary = this.sessions.list.getSnapshot().byId[sourceSessionId];
    const inheritedSectionId =
      sourceSummary?.blank === true ? this.sectionTargetedDrafts.get(sourceSessionId) : undefined;
    const navigation = AbortSignal.any([this.ctx.layout.beginNavigation(), this.lifetime.signal]);
    let sessionId: SessionId;
    try {
      if (workspaceId === null && !this.workspaces.list.getSnapshot().canStartProjectless)
        throw new WorkspaceRequiredError();
      sessionId =
        carried !== undefined
          ? await this.resolveWorkspaceDraftWithSelection(workspaceId, carried)
          : workspaceId === null
            ? await this.reuseOrCreateProjectlessBlank()
            : await this.connectWorkspace(workspaceId);
    } catch (error: unknown) {
      // Reported here, not in connectWorkspace: startup restoration calls that
      // directly and stays console-only.
      if (!navigation.aborted)
        this.notify({ kind: "createFailed", message: creationFailureMessage(error) });
      throw error;
    }
    if (navigation.aborted) return;
    if (
      sourceSessionId !== sessionId &&
      (inheritedSectionId !== undefined || this.sectionTargetedDrafts.has(sessionId))
    ) {
      await this.targetDraftSection(sessionId, inheritedSectionId);
      if (navigation.aborted) return;
      if (inheritedSectionId !== undefined) {
        await this.targetDraftSection(sourceSessionId, undefined);
        if (navigation.aborted) return;
      }
    }
    if (workspaceId === null)
      this.openProjectlessBlank(sessionId, navigation, "reveal", beforeOpen);
    else this.replaceMain(sessionId, navigation, "reveal", beforeOpen);
  }

  async forkSession(
    sessionId: SessionId,
    onCreated?: (childId: SessionId) => void,
  ): Promise<SessionId> {
    return this.sessions.fork({
      sessionId,
      increaseTitle: true,
      ...(onCreated === undefined ? {} : { onCreated }),
    });
  }

  async startSessionInFolder(path: string, options?: StartSessionOptions): Promise<void> {
    let workspace: WorkspaceView;
    try {
      workspace = await this.workspaces.create({ path });
    } catch (error) {
      if (this.lifetime.signal.aborted) return;
      const failure =
        error instanceof Error && error.name === "WorkspaceCreateError"
          ? (error as WorkspaceCreateError).rpcError.code
          : remoteFailureCode(error);
      const t = this.ctx.locale.bind("workspace");
      const guidance =
        failure === "workspace/invalid-path"
          ? t("folderLink.invalidPath")
          : failure === "workspace/legacy-project-conflict"
            ? t("folderLink.projectNotSynced")
            : failure === "workspace/refresh-failed"
              ? t("folderLink.refreshFailed")
              : t("folderLink.unavailable");
      const folder = path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path;
      this.notify({ kind: "folderOpenFailed", folder, message: guidance });
      console.error("Opening a folder from a link failed:", error);
      return;
    }
    if (!this.lifetime.signal.aborted) this.startSession(workspace.workspaceId, options);
  }

  startSession(workspaceId?: WorkspaceId, options?: StartSessionOptions): void {
    const { sectionId, initialModel, ...contentOptions } = options ?? {};
    const draftOptions = options === undefined ? undefined : contentOptions;
    const initializeDraft =
      draftOptions !== undefined &&
      (draftOptions.prompt !== undefined || draftOptions.clearPreviousDraft === true);
    const workspace = this.workspaces.list.getSnapshot();
    const sessions = this.sessions.list.getSnapshot();
    const current = this.mainReference?.sessionId;
    const currentWorkspaceId =
      current === undefined
        ? undefined
        : workspace.items.find((item) => item.sessionIds.includes(current))?.workspaceId;
    const recent =
      workspace.phase === "ready" && sessions.phase === "ready"
        ? recentWorkspace(workspace.items, sessions.byId)
        : undefined;
    const target =
      workspaceId ?? (workspace.canStartProjectless ? null : (currentWorkspaceId ?? recent));
    if (target === undefined) {
      // An explicit New Session supersedes an ID lookup even when no project can be chosen yet.
      this.ctx.layout.beginNavigation();
      if (initializeDraft) {
        this.notify({
          kind: "createFailed",
          message: this.ctx.locale.bind("workspace")("draft.workspaceRequired"),
        });
        return;
      }
      this.clearMain();
      return;
    }
    // Release the previous main session before the panel stops covering it, so the session
    // leaving the main view is not treated as seen.
    this.releaseMainSelection();
    // Reveal the Conversation Hero immediately before creating the navigation signal;
    // selectPanel aborts any earlier pending navigation.
    this.ctx.layout.selectPanel(null);
    const token = ++this.creationToken;
    void this.runCreation({
      workspaceId: target,
      token,
      ...(draftOptions?.prompt === undefined ? {} : { initialPrompt: draftOptions.prompt }),
      ...(initializeDraft ? { draftOptions } : {}),
      ...(sectionId === undefined ? {} : { sectionId }),
      ...(initialModel === undefined ? {} : { initialModel }),
    }).catch((reason: unknown) => {
      console.warn("new session failed:", reason);
    });
  }

  private async runCreation(request: {
    readonly workspaceId: WorkspaceId | null;
    readonly token: number;
    readonly initialPrompt?: string;
    readonly draftOptions?: DraftInitializationOptions;
    readonly sectionId?: string;
    readonly initialModel?: InitialModel;
    readonly beforeOpen?: (sessionId: SessionId) => void;
  }): Promise<void> {
    // Disarm any prior creation abort listener before beginNavigation so a retry
    // or in-place workspace switch transitions directly without flashing `idle`
    // and discarding the user's pending draft.
    this.creatingLoad?.stop();
    this.creatingLoad = undefined;
    this.retryCreate = undefined;
    const navigation = AbortSignal.any([this.ctx.layout.beginNavigation(), this.lifetime.signal]);
    this.openingLoad?.stop();
    this.openingLoad = undefined;
    this.opening.set({ state: "idle" });
    this.retryOpen = undefined;

    const load = { stop: (): void => navigation.removeEventListener("abort", clear) };
    const clear = (): void => {
      load.stop();
      if (this.creatingLoad !== load) return;
      this.creatingLoad = undefined;
      this.retryCreate = undefined;
      this.pendingCreationSection = undefined;
      this.creating.set({ state: "idle" });
    };
    navigation.addEventListener("abort", clear, { once: true });
    this.creatingLoad = load;
    this.pendingCreationSection =
      request.sectionId === undefined
        ? undefined
        : { token: request.token, sectionId: request.sectionId };
    this.creating.set({
      state: "creating",
      workspaceId: request.workspaceId,
      token: request.token,
      ...(request.initialPrompt === undefined ? {} : { initialPrompt: request.initialPrompt }),
    });

    try {
      if (request.workspaceId === null && !this.workspaces.list.getSnapshot().canStartProjectless) {
        throw new WorkspaceRequiredError();
      }
      const sessionId =
        request.initialModel !== undefined
          ? await this.sessions.create({
              ...(request.workspaceId === null ? {} : { workspaceId: request.workspaceId }),
              initialModel: request.initialModel,
            })
          : request.workspaceId === null
            ? await this.reuseOrCreateProjectlessBlank()
            : await this.connectWorkspace(request.workspaceId);
      if (navigation.aborted || this.creatingLoad !== load) return;
      await this.targetDraftSection(sessionId, request.sectionId);
      if (navigation.aborted || this.creatingLoad !== load) return;
      const beforeOpen = (id: SessionId): void => {
        request.beforeOpen?.(id);
        this.handoffPendingDraft(id, request.draftOptions);
      };
      if (request.workspaceId === null)
        this.openProjectlessBlank(sessionId, navigation, "preserve", beforeOpen);
      else this.replaceMain(sessionId, navigation, "preserve", beforeOpen);
      clear();
    } catch (error: unknown) {
      if (navigation.aborted || this.creatingLoad !== load) return;
      this.retryCreate = () => {
        void this.runCreation(request).catch((reason: unknown) => {
          console.warn("new session retry failed:", reason);
        });
      };
      const reason = classifyCreationFailure(error);
      const message = reason === "unknown" ? creationFailureDetail(error) : undefined;
      this.creating.set({
        state: "error",
        workspaceId: request.workspaceId,
        reason,
        ...(message === undefined ? {} : { message }),
        token: request.token,
        ...(request.initialPrompt === undefined ? {} : { initialPrompt: request.initialPrompt }),
      });
      throw error;
    }
  }

  /**
   * Point a resolved blank at the section it was started from, or clear a target
   * an earlier section start left on a reused blank. Only blanks this client
   * targeted are cleared, so ordinary New Session costs no extra request. A
   * refused target still opens the blank, unsectioned, with a notice.
   */
  private async targetDraftSection(sessionId: SessionId, sectionId?: string): Promise<void> {
    if (sectionId === undefined && !this.sectionTargetedDrafts.has(sessionId)) return;
    const setDraftSection = this.workspaces.setDraftSection?.bind(this.workspaces);
    if (setDraftSection === undefined) return;
    try {
      await setDraftSection(sessionId, sectionId ?? null);
      if (sectionId === undefined) this.sectionTargetedDrafts.delete(sessionId);
      else this.sectionTargetedDrafts.set(sessionId, sectionId);
    } catch (error: unknown) {
      if (sectionId !== undefined)
        this.notify({
          kind: "sectionMoveFailed",
          message: error instanceof Error ? error.message : String(error),
        });
      else console.warn("clearing a draft section failed:", error);
    }
  }

  private handoffPendingDraft(
    sessionId: SessionId,
    draftOptions?: DraftInitializationOptions,
  ): void {
    const binding = this.sessions.binding(sessionId);
    const conversation = this.ctx.get("conversation");
    if (draftOptions !== undefined) {
      if (binding === undefined || conversation === undefined) this.draftPreparationFailed();
      if (conversation.input.adoptPendingDraft(binding, draftOptions) === "blocked") {
        this.draftPreparationFailed();
      }
      return;
    }
    if (binding !== undefined && conversation !== undefined) {
      conversation.input.adoptPendingDraft(binding);
    }
  }

  private draftPreparationFailed(): never {
    const message = this.ctx.locale.bind("workspace")("draft.initializationFailed");
    this.notify({ kind: "createFailed", message });
    throw new Error(message);
  }

  async archiveSession(
    sessionId: SessionId,
    options: {
      readonly stopActivity?: boolean;
      readonly scope?: "single" | "tree";
    } = {},
  ): Promise<void> {
    const tree = options.scope === "tree";
    const restoreSeq = this.restoreRequestSeq;
    if (tree) this.holdTreeArchive(sessionId);
    try {
      await this.workspaces.archiveSession(sessionId, options);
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
        this.mainReference?.sessionId === sessionId &&
        partial &&
        !restored &&
        archiveParentOutcome(
          reason,
          sessionId,
          this.sessions.syncList?.() ?? this.sessions.list.getSnapshot(),
          this.workspaces.list.getSnapshot().archivedSessionIds.includes(sessionId),
        ) !== "restored" &&
        this.pendingTreeArchives.get(sessionId) === 1
      ) {
        // The partial response confirms the parent before the archive push lands, so
        // leaving the unavailable view replaces the entry instead of adding one.
        this.history.replacing(() => {
          this.clearMain();
        });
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
      this.mainReference?.sessionId === sessionId &&
      (!tree ||
        (archiveParentOutcome(
          undefined,
          sessionId,
          this.sessions.syncList?.() ?? this.sessions.list.getSnapshot(),
          this.workspaces.list.getSnapshot().archivedSessionIds.includes(sessionId),
        ) !== "restored" &&
          !this.pendingTreeArchives.has(sessionId)))
    ) {
      this.clearMain();
    }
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

  async unarchiveSession(sessionId: SessionId): Promise<void> {
    await this.workspaces.unarchiveSession(sessionId);
    this.restoredSessionSeq.set(sessionId, ++this.restoreRequestSeq);
  }

  /** @returns true when an explicit unarchive of `sessionId` settled after `restoreSeq`. */
  private restoredSince(sessionId: SessionId, restoreSeq: number): boolean {
    return (this.restoredSessionSeq.get(sessionId) ?? 0) > restoreSeq;
  }

  async deleteSession(sessionId: SessionId): Promise<void> {
    if (!this.workspaces.deleteSession) {
      throw new Error("Session deletion is unavailable");
    }
    await this.workspaces.deleteSession(sessionId);
    if (this.mainReference?.sessionId === sessionId) this.clearMain();
  }

  async pinSession(sessionId: SessionId): Promise<void> {
    await this.workspaces.pinSession(sessionId);
    const { items, pinnedSessionIds, archivedSessionIds } = this.workspaces.list.getSnapshot();
    this.view.pinSessionOrder(
      sessionId,
      pinOrderAccounts(items, sessionId),
      pinOrderSource(items, this.sessions.list.getSnapshot(), {
        pinnedSessionIds,
        archivedSessionIds,
      }),
    );
  }

  async unpinSession(sessionId: SessionId): Promise<void> {
    await this.workspaces.unpinSession(sessionId);
  }

  async pickDirectory(): Promise<string | null> {
    const result = await this.directoryPicker.pick();
    if (!result.ok) throw new Error(`directory picker failed: ${result.error.message}`);
    return result.value;
  }

  async listDirectory(path?: string, signal?: AbortSignal): Promise<DirectoryListing> {
    const result = await this.directoryPicker.list(path, signal);
    if (!result.ok) throw new DirectoryBrowseError(result.error);
    return result.value;
  }

  async createDirectory(path: string, name: string): Promise<string> {
    const result = await this.directoryPicker.createDirectory(path, name);
    if (!result.ok) throw new DirectoryBrowseError(result.error);
    return result.value;
  }

  private watchNavigation(): () => void {
    let initial: "waiting" | "connecting" | "done" = "waiting";
    this.startupSettling = () => initial !== "done";
    let savedRemoteOffline:
      | { readonly sessionId: SessionId; readonly message: string; readonly retry: () => void }
      | undefined;
    const navigation = AbortSignal.any([this.ctx.layout.beginNavigation(), this.lifetime.signal]);
    // Explicit navigation supersedes startup, including an unresolved direct link.
    navigation.addEventListener(
      "abort",
      () => {
        initial = "done";
      },
      { once: true },
    );
    const showOfflineRecovery = (offline: {
      readonly sessionId: SessionId;
      readonly message: string;
      readonly retry: () => void;
    }): void => {
      this.retryOpen = offline.retry;
      this.opening.set({
        state: "error",
        sessionId: offline.sessionId,
        message: offline.message,
      });
    };
    const reconcile = (): void => {
      if (this.lifetime.signal.aborted) return;
      const current = this.mainReference?.sessionId;
      if (current !== undefined && !this.mainIsRemote && this.isRemoteSession(current)) {
        this.mainIsRemote = true;
      }
      if (this.clearArchivedCurrent() || this.clearRemovedRemoteCurrent()) return;
      if (initial !== "waiting") return;
      const workspace = this.workspaces.list.getSnapshot();
      const sessions = this.sessions.list.getSnapshot();
      if (this.mainReference !== undefined) {
        initial = "done";
        return;
      }
      if (workspace.phase !== "ready" || sessions.phase !== "ready") return;
      initial = "connecting";
      const offlineFallback = savedRemoteOffline;
      void this.restoreSelection(
        workspace,
        sessions,
        navigation,
        offlineFallback !== undefined,
      ).then(
        (restored) => {
          if (navigation.aborted) return;
          if (!restored && offlineFallback !== undefined && this.mainReference === undefined) {
            showOfflineRecovery(offlineFallback);
          }
          initial = "done";
        },
        (reason: unknown) => {
          if (navigation.aborted) return;
          if (offlineFallback !== undefined && this.mainReference === undefined) {
            showOfflineRecovery(offlineFallback);
            initial = "done";
            console.warn("initial Session restoration failed:", reason);
            return;
          }
          initial = "waiting";
          console.warn("initial Session restoration failed:", reason);
        },
      );
    };

    const disposeWorkspaces = this.workspaces.list.subscribe(reconcile);
    const disposeSessions = this.sessions.list.subscribe(reconcile);
    const remote = this.ctx.get("remote");
    const disposeRemoved = remote?.$on("api-session/removed", (sessionId: SessionId) => {
      if (this.lifetime.signal.aborted) return;
      this.sectionTargetedDrafts.delete(sessionId);
      this.clearRemovedRemoteCurrent(sessionId);
    });
    const saved = this.selection.getSnapshot();
    if (saved.sessionId !== undefined || saved.subagentAddress !== undefined) {
      initial = "connecting";
      if (saved.subagentAddress !== undefined) {
        this.replaceMain(saved.subagentAddress, navigation, "preserve");
        initial = "done";
      } else if (saved.sessionId !== undefined) {
        const id = saved.sessionId;
        const restore = (): void => {
          void this.resolveSession(
            id,
            navigation,
            () => {
              savedRemoteOffline = undefined;
              if (this.sessions.list.getSnapshot().byId[id]?.blank === true) {
                // Reusing a draft still needs authoritative Workspace membership/writer checks.
                initial = "waiting";
                reconcile();
              } else if (this.workspaces.list.getSnapshot().archivedSessionIds.includes(id)) {
                if (this.selection.getSnapshot().sessionId === id) this.selection.set({});
                initial = "waiting";
                reconcile();
              } else {
                this.replaceMain(id, navigation, "preserve");
                initial = "done";
              }
            },
            restore,
            (offline) => {
              if (navigation.aborted) return;
              if (offline === undefined && this.selection.getSnapshot().sessionId === id) {
                this.selection.set({});
              }
              savedRemoteOffline =
                offline === undefined
                  ? undefined
                  : { sessionId: id, message: offline.message, retry: restore };
              initial = "waiting";
              reconcile();
            },
          );
        };
        restore();
      }
    }
    reconcile();
    return () => {
      this.lifetime.abort();
      disposeRemoved?.();
      disposeSessions();
      disposeWorkspaces();
    };
  }

  private async restoreSelection(
    workspaces: WorkspaceSnapshot,
    sessions: SessionListState,
    navigation: AbortSignal,
    savedRemoteOffline: boolean,
  ): Promise<boolean> {
    const saved: MainSelection = savedRemoteOffline ? {} : this.selection.getSnapshot();
    const workspaceItems = savedRemoteOffline
      ? workspaces.items.filter((item) => item.remote === undefined)
      : workspaces.items;
    if (saved.subagentAddress !== undefined) {
      this.replaceMain(saved.subagentAddress, navigation, "preserve");
      return true;
    }
    const summary = saved.sessionId === undefined ? undefined : sessions.byId[saved.sessionId];
    const workspace =
      summary === undefined
        ? undefined
        : workspaceItems.find((item) => item.sessionIds.includes(summary.id));
    if (
      summary !== undefined &&
      !workspaces.archivedSessionIds.includes(summary.id) &&
      (!summary.blank || workspace === undefined)
    ) {
      if (summary.blank) this.openProjectlessBlank(summary.id, navigation, "preserve");
      else this.replaceMain(summary.id, navigation, "preserve");
      return true;
    }
    let sessionId: SessionId | undefined;
    if (
      summary !== undefined &&
      workspace !== undefined &&
      summary.cwd === workspace.path &&
      !workspaces.archivedSessionIds.includes(summary.id)
    ) {
      sessionId = await this.tryReuseBlank(workspace.workspaceId, summary.id, { restore: true });
    }
    if (sessionId === undefined && workspaces.canStartProjectless && summary === undefined) {
      sessionId = await this.reuseOrCreateProjectlessBlank();
      if (!navigation.aborted) {
        this.openProjectlessBlank(sessionId, navigation, "preserve", undefined, savedRemoteOffline);
        return true;
      }
      return false;
    }
    let target = workspace?.workspaceId ?? recentWorkspace(workspaceItems, sessions.byId);
    const hasLocalSessions = sessions.ids.some(
      (id) => !workspaces.archivedSessionIds.includes(id) && !this.isRemoteSession(id),
    );
    if (
      target === undefined &&
      workspaceItems.length === 0 &&
      (savedRemoteOffline ? !hasLocalSessions : sessions.ids.length === 0)
    ) {
      const prepared = await this.initializeDefaultWorkspace(navigation);
      if (navigation.aborted) return false;
      target = prepared?.workspaceId;
    }
    if (sessionId === undefined && target !== undefined)
      sessionId = await this.connectWorkspace(target);
    if (sessionId !== undefined && !navigation.aborted) {
      this.replaceMain(sessionId, navigation, "preserve", undefined, savedRemoteOffline);
      return true;
    }
    return false;
  }

  private async initializeDefaultWorkspace(
    signal: AbortSignal,
  ): Promise<WorkspaceView | undefined> {
    try {
      return await this.workspaces.initializeDefault(signal);
    } catch (_error: unknown) {
      if (!signal.aborted) this.notify({ kind: "defaultWorkspaceFailed" });
      return undefined;
    }
  }

  /** @returns true when an archived current selection was cleared. */
  private clearArchivedCurrent(): boolean {
    const current = this.mainReference?.sessionId;
    if (
      current === undefined ||
      this.pendingTreeArchives.has(current) ||
      !this.workspaces.list.getSnapshot().archivedSessionIds.includes(current)
    )
      return false;
    this.history.replacing(() => {
      this.clearMain();
    });
    return true;
  }

  private isDurableSubagent(sessionId: SessionId): boolean {
    return (
      this.sessions.subagentAddress(sessionId) !== undefined ||
      this.sessions.list.getSnapshot().byId[sessionId]?.origin === "subagent"
    );
  }

  private isRemoteSession(sessionId: SessionId): boolean {
    const list = this.sessions.list.getSnapshot();
    const workspaces = this.workspaces.list.getSnapshot().items;
    const seen = new Set<SessionId>();
    let cursor: SessionId | undefined = sessionId;
    while (cursor !== undefined && !seen.has(cursor)) {
      const id: SessionId = cursor;
      seen.add(id);
      if (
        id.startsWith("web-remote:") ||
        list.byId[id]?.projectionValues?.remoteHost != null ||
        list.projectionsBySession[id]?.values.remoteHost != null ||
        workspaces.some(
          (workspace) => workspace.remote !== undefined && workspace.sessionIds.includes(id),
        )
      ) {
        return true;
      }
      cursor = this.sessions.subagentAddress(id)?.parentSessionId;
    }
    return false;
  }

  /** @returns true when an explicitly removed remote current selection was cleared. */
  private clearRemovedRemoteCurrent(explicitRemovedId?: SessionId): boolean {
    const current = this.mainReference;
    if (current === undefined) return false;
    if (explicitRemovedId !== undefined && this.isDurableSubagent(explicitRemovedId)) {
      return false;
    }

    const seen = new Set<SessionId>();
    let cursor: SessionId | undefined = current.sessionId;
    let matchedRemoval = false;
    while (cursor !== undefined && !seen.has(cursor)) {
      const id: SessionId = cursor;
      seen.add(id);
      const binding = id === current.sessionId ? current.binding : this.sessions.binding(id);
      if (
        (explicitRemovedId !== undefined && id === explicitRemovedId) ||
        binding?.session.getSnapshot().removed === true
      ) {
        matchedRemoval = true;
        break;
      }
      cursor = this.sessions.subagentAddress(id)?.parentSessionId;
    }
    if (!matchedRemoval) return false;

    const isRemote =
      this.mainIsRemote ||
      this.isRemoteSession(current.sessionId) ||
      (explicitRemovedId !== undefined && this.isRemoteSession(explicitRemovedId));
    if (!isRemote) return false;

    this.history.replacing(() => {
      this.clearMain();
    });
    return true;
  }

  private releaseMainSelection(): void {
    const previous = this.mainReference;
    this.disposeMainSessionWatch?.();
    this.disposeMainSessionWatch = undefined;
    this.mainReference = undefined;
    this.mainIsRemote = false;
    this.recentVisits.clearCurrent();
    this.selection.set({});
    previous?.release();
  }

  private clearMain(): void {
    this.releaseMainSelection();
    this.ctx.layout.selectPanel(null);
  }

  private replaceMain(
    target: SessionTarget,
    signal: AbortSignal,
    panel: "reveal" | "preserve",
    beforeOpen?: (sessionId: SessionId) => void,
    preserveSavedSelection = false,
    replaceTab?: SessionId,
  ): void {
    signal.throwIfAborted();
    const reference = this.sessions.retain(target, { source: "mainView" });
    try {
      signal.throwIfAborted();
      beforeOpen?.(reference.sessionId);
      if (signal.aborted) {
        reference.release();
        return;
      }
      if (!preserveSavedSelection) {
        const subagentAddress =
          typeof target === "string" ? this.sessions.subagentAddress(reference.sessionId) : target;
        this.selection.set({
          sessionId: reference.sessionId,
          ...(subagentAddress === undefined ? {} : { subagentAddress }),
        });
      }
    } catch (error: unknown) {
      reference.release();
      throw error;
    }
    const previous = this.mainReference;
    this.disposeMainSessionWatch?.();
    this.disposeMainSessionWatch = undefined;
    this.mainReference = reference;
    this.mainIsRemote = this.isRemoteSession(reference.sessionId);
    this.disposeMainSessionWatch =
      typeof reference.binding.session.subscribe === "function"
        ? reference.binding.session.subscribe(() => {
            if (!this.lifetime.signal.aborted) this.clearRemovedRemoteCurrent();
          })
        : undefined;
    this.keepalive.visit(reference, target);
    if (replaceTab !== undefined) {
      this.recentVisits.replace(replaceTab, reference.sessionId);
    } else {
      this.recentVisits.visit(reference.sessionId, target);
    }
    previous?.release();
    // Pass the open's own signal: revealing its result must not abort it as if superseded.
    if (panel === "reveal") this.ctx.layout.selectPanel(null, signal);
  }
}

/**
 * `error` as the Session Controller's creation failure, or undefined when it
 * is not one. Client plugin bundles do not share error-class identity, so the
 * name decides.
 */
function sessionCreateErrorOf(error: unknown): SessionCreateError | undefined {
  return error instanceof Error && error.name === "SessionCreateError"
    ? (error as SessionCreateError)
    : undefined;
}

function hiddenRelatedThreadOf(error: unknown, sessionId: string): HiddenRelatedThread | undefined {
  if (remoteFailureCode(error) !== "session/related-thread-hidden") return undefined;
  const details =
    typeof error === "object" && error !== null && "details" in error
      ? (error as { details?: unknown }).details
      : undefined;
  const target =
    typeof details === "object" && details !== null && "relatedThread" in details
      ? (details as { relatedThread?: unknown }).relatedThread
      : undefined;
  const reason =
    typeof details === "object" &&
    details !== null &&
    "reason" in details &&
    typeof (details as { reason?: unknown }).reason === "string"
      ? (details as { reason: string }).reason
      : undefined;
  if (typeof target !== "object" || target === null) {
    return {
      kind: "unavailable",
      childId: sessionId,
      ...(reason ? { reason } : {}),
    };
  }
  const record = target as Record<string, unknown>;
  if (
    typeof record.hostId === "string" &&
    typeof record.parentId === "string" &&
    typeof record.childId === "string" &&
    (record.kind === "subagent" || record.kind === "sidechat")
  ) {
    return {
      hostId: record.hostId,
      parentId: record.parentId,
      childId: record.childId,
      kind: record.kind,
    };
  }
  return {
    kind: "unavailable",
    childId: sessionId,
    ...(reason ? { reason } : {}),
  };
}

function remoteFailureCode(error: unknown): unknown {
  if (
    typeof error === "object" &&
    error !== null &&
    "isDSHRemoteError" in error &&
    error.isDSHRemoteError === true &&
    "code" in error
  )
    return error.code;
}

function isMissingSessionError(error: unknown): boolean {
  const code = remoteFailureCode(error);
  return (
    code === "session/not-found" ||
    code === "session/related-thread-hidden" ||
    code === "remote/not-found" ||
    code === "remote/identity-invalid"
  );
}

class WorkspaceRequiredError extends Error {
  override readonly name = "WorkspaceRequiredError";

  constructor() {
    super("This Host requires a Workspace.");
  }
}

/** Map a creation failure to a product-facing failure category without leaking wire codes. */
function classifyCreationFailure(error: unknown): SessionCreationFailureReason {
  const refused = sessionCreateErrorOf(error);
  const code: string | undefined = refused?.rpcError.code;
  if (code === "host/no-harness") return "no-harness";
  if (error instanceof WorkspaceRequiredError) return "workspace-required";
  return "unknown";
}

/** Extract a clean failure detail without wire-code prefixes for unknown creation errors. */
function creationFailureDetail(error: unknown): string | undefined {
  const refused = sessionCreateErrorOf(error);
  const raw =
    refused !== undefined
      ? refused.rpcError.message
      : error instanceof Error
        ? error.message
        : String(error);
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * The words a failed Session creation is reported in: a Host refusal keeps its
 * stable code and message; any other failure keeps its own message.
 */
function creationFailureMessage(error: unknown): string {
  const refused = sessionCreateErrorOf(error);
  if (refused !== undefined) return `${refused.rpcError.code}: ${refused.rpcError.message}`;
  return error instanceof Error ? error.message : String(error);
}

/** Stable tie-breaking follows Host Workspace order. */
function recentWorkspace(
  workspaces: readonly WorkspaceView[],
  sessions: SessionListState["byId"],
): WorkspaceId | undefined {
  let selected: WorkspaceId | undefined;
  let selectedTime = Number.NEGATIVE_INFINITY;
  for (const workspace of workspaces) {
    let latest = Number.NEGATIVE_INFINITY;
    for (const sessionId of workspace.sessionIds) {
      const session = sessions[sessionId];
      if (session !== undefined) latest = Math.max(latest, session.updatedAt);
    }
    if (latest === Number.NEGATIVE_INFINITY) latest = Date.parse(workspace.createdAt);
    if (selected === undefined || latest > selectedTime) {
      selected = workspace.workspaceId;
      selectedTime = latest;
    }
  }
  return selected;
}

export { UiWorkspaceService };
