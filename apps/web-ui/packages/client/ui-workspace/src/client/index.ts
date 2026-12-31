/**
 * Workspace plugin, browser half. Two registrations: WorkspaceBrowser fills
 * the sidebar shell's `sidebar.workspaces` hole (the whole browsing region),
 * and WorkspacePicker fills the conversation hero's picker hole
 * (`conversation.hero.workspace` — both hero forms). Both read real Host
 * Workspaces through the global useWorkspaces hook, and each declares its
 * own `single` directory-flow child hole for the composed picker package's
 * client half. WorkspaceBrowser additionally declares the two Session row
 * action lists, and this apply registers the shipped actions — pin, rename,
 * fork, archive — into them the way any client plugin would, each with its
 * own behavior, plus the rename dialog and the row-action notice into
 * `shell.overlay` (see the contract module doc). It also declares two
 * Session-row seats: the leading decoration a row renders only while its own
 * primary state is idle, and the section the row's hover card renders between
 * its relative time and its trailing status line. Export discipline:
 * packages/client/AGENTS.md.
 */
import { WEB_DELETE_SESSION_SIDE_CHATS_METHOD } from "@codexhost/shared-contracts/constants";
import type { WebSessionSideChat } from "@codexhost/shared-contracts";
import type { ConnectionHandle } from "@deepseek-ai/dsh-client-connection/client";
import { isRemoteSessionSummary } from "./session-actions/capabilities.ts";
import { writeClipboard } from "@deepseek-ai/dsh-client-ui-primitives";
import type {} from "@deepseek-ai/dsh-client-product-analytics/client";
import type { Context } from "@deepseek-ai/cordis";
import type { RemoteHostFacts } from "@deepseek-ai/dsh-api-remotes/client";
import type { ISessions } from "@deepseek-ai/dsh-api-session-controller/client";
import type {
  IWorkspaces,
  SessionActivity,
  WorkspaceArchiveError,
  WorkspaceId,
  WorkspaceSnapshot,
} from "@deepseek-ai/dsh-api-workspace-controller/client";
import { allowNativeForegroundHandoff, createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import { resolveOpenLocalFolderFailureReason } from "./rows/workspace-open-folder.ts";
import type { HostObservable, SnapshotSelectorHook } from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
// Type-only: pulls the Controller service merges.
import type {} from "@deepseek-ai/dsh-api-session-controller/client";
import type {} from "@deepseek-ai/dsh-api-workspace-controller/client";
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from "@deepseek-ai/dsh-client-locale/client";
// Type-only: pulls the SlotRegistry service merge (ctx.slots).
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type {} from "@deepseek-ai/dsh-client-ui-layout/client";
// Type-only: pulls the Session root standard-hook merge.
import type {} from "@deepseek-ai/dsh-client-ui-session/client";
import {
  type ArchiveChildrenInjected,
  type ArchiveChildrenRequest,
  type ArchiveSessionInjected,
  type CopySessionLinkInjected,
  type CopyWorkingDirectoryInjected,
  type DeleteSessionDialogInjected,
  type DeleteSessionInjected,
  type DeleteSessionRequest,
  type ForkSessionInjected,
  type MarkSessionUnreadInjected,
  menuOpenStateFactory,
  type PinSessionInjected,
  type SessionArchiveConfirmInjected,
  type SessionArchiveConfirmRequest,
  type RenameSessionInjected,
  type RowToast,
  type RowToastInjected,
  type RowToastState,
  type SessionRenameDialogInjected,
  type WorkspaceBrowserInjected,
  type WorkspacePickerInjected,
} from "./contract/slots.ts";
import { createProjectLinkCopier } from "./project-link-copy.ts";
import { createWorkspaceShortcutControls, installWorkspaceShortcuts } from "./shortcuts.ts";
import { UiWorkspaceService } from "./navigation.ts";
import { registerDelegatedCompletionAutoAck } from "./delegated-completion-ack.ts";
import { registerRecentNavigation } from "./recent-navigation.ts";
import { registerNavigationHistoryInput } from "./navigation-history-input.ts";
import { registerWorkspacePreferences } from "./workspace-preferences.ts";
import { createWorkspaceViewStore } from "./stores.ts";
import { WorkspaceBrowser } from "./rows/WorkspaceBrowser.tsx";
import {
  emptySectionHiddenReason,
  loadHostScopeFilter,
  saveHostScopeFilter,
  selectHostScope,
  type HostScopeFilterState,
} from "./rows/host-scope-filter.ts";
import {
  ArchiveSessionMenuItem,
  ArchiveSessionRowButton,
  SessionArchiveConfirmDialog,
} from "./session-actions/ArchiveSession.tsx";
import { ArchiveChildrenDialog } from "./session-actions/ArchiveChildrenDialog.tsx";
import { DeleteSessionDialog, DeleteSessionMenuItem } from "./session-actions/DeleteSession.tsx";
import { derive } from "./session-actions/derived.ts";
import {
  MoveThreadSectionDialog,
  MoveThreadSectionDownMenuItem,
  MoveThreadSectionMenuItem,
  MoveThreadSectionUpMenuItem,
  RemoveFromThreadSectionMenuItem,
  type ThreadSectionMenuInjected,
  type ThreadSectionMoveInjected,
  type ThreadSectionMoveRequest,
} from "./session-actions/MoveThreadSection.tsx";
import { createSectionMoveCoordinator } from "./rows/section-dnd.ts";
import {
  MoveThreadProjectDialog,
  MoveThreadProjectMenuItem,
  type ThreadProjectMenuInjected,
  type ThreadProjectMoveInjected,
  type ThreadProjectMoveRequest,
} from "./session-actions/MoveThreadProject.tsx";
import {
  createProjectMoveCoordinator,
  ProjectMoveError,
  sessionHasThreadTreeParent,
} from "./session-actions/project-move.ts";
import {
  ManageThreadSectionDialog,
  type ThreadSectionManageInjected,
  type ThreadSectionManageRequest,
} from "./session-actions/ManageThreadSection.tsx";
import { ForkSessionMenuItem } from "./session-actions/ForkSession.tsx";
import {
  MarkChildThreadsReadMenuItem,
  MarkSessionUnreadMenuItem,
} from "./session-actions/MarkSessionUnread.tsx";
import { CopySessionLinkMenuItem } from "./session-actions/CopySessionLink.tsx";
import { CopyWorkingDirectoryMenuItem } from "./session-actions/CopyWorkingDirectory.tsx";
import {
  threadReferenceOf,
  threadReferenceUri,
} from "@deepseek-ai/dsh-client-ui-conversation/thread-reference";
import { PinSessionMenuItem, PinSessionRowButton } from "./session-actions/PinSession.tsx";
import { RenameSessionMenuItem, SessionRenameDialog } from "./session-actions/RenameSession.tsx";
import { RowActionToast } from "./session-actions/RowActionToast.tsx";
import { WorkspacePicker } from "./WorkspacePicker.tsx";
import { type WorkspaceKey, loaders as localeLoaders } from "./locales.ts";
import {
  archiveCandidates,
  deleteCandidates,
  runningSubagentsInThreadSubtree,
} from "./thread-tree-catalog.ts";
import { runArchiveSession } from "./archive-run.ts";

export { ReferenceSessionMenuItem } from "./session-actions/ReferenceSession.tsx";
export type {
  OpenSessionOptions,
  SessionCreationFailureReason,
  SessionCreationState,
  StartSessionOptions,
  UiWorkspace,
} from "./navigation.ts";
export type {
  DirectoryFlowOwnerProps,
  DirectoryFlowSlotName,
  DirectoryPickingHooks,
  DirectoryPickingInjected,
  MenuOpenState,
  RowToast,
  ReferenceSessionInjected,
  SessionDraftReference,
  SessionOpenOptions,
  SessionRenameTarget,
  SessionRowOwnerProps,
  UseMenuOpenState,
  WorkspaceBrowserInjected,
  SessionRowScheduleOwnerProps,
  SidebarGroupListStatus,
  SidebarGroupMemberExpand,
  SidebarGroupMemberItem,
  SidebarGroupRoomItem,
  SidebarGroupRowOwnerProps,
  SidebarGroupSectionOwnerProps,
  WorkspaceBrowserProps,
  WorkspacePickerInjected,
  WorkspacePickerProps,
} from "./contract/slots.ts";
export type { WorkspaceKey } from "./locales.ts";
export type { PanelSubView } from "./navigation-history-controller.ts";
export type { NavigationHistoryState } from "./navigation-history.ts";

declare module "@deepseek-ai/dsh-client-ui-slots" {
  interface GlobalStandardProps {
    /** Selector hook over the pure Workspace Controller snapshot. */
    useWorkspaces: SnapshotSelectorHook<WorkspaceSnapshot>;
  }

  interface LocaleNamespaceMap {
    /** The workspace browsing region and pick/create flow copy. */
    workspace: WorkspaceKey;
  }
}

declare module "@deepseek-ai/dsh-api-session-controller/client" {
  interface SessionReferenceSourceMap {
    workspaceOperation: unknown;
  }
}

/** Dictionary namespace owned by this plugin. */
const NS = "workspace";

/**
 * Required services (cordis fiber inject). The target slots are declared by
 * the ui-sidebar / ui-conversation applies, whose activation order relative
 * to this one is NOT constrained: dsh.client.inject edges are informational
 * (loading/prefetch metadata, never apply sequencing) and neither owner
 * provides a waitable service. apply therefore depends on each slot
 * declaration through `slots.inject()` instead of assuming order.
 */
export const inject = [
  "connection",
  "slots",
  "sessions",
  "uiSession",
  "workspaces",
  "locale",
  "remote",
  "remote.directoryPicker",
  "remote.session",
  "layout",
  "shortcuts",
  "configForms",
];

/**
 * Register the browser and picker once their slot declarations are on the
 * ledger. Inject factories return plain callbacks; data reads use the
 * framework's global hooks.
 * @param ctx - client root context.
 */
export function apply(ctx: Context): void {
  const sessions = ctx.get("sessions") as ISessions;
  const workspaces = ctx.get("workspaces") as IWorkspaces;
  // One viewing-store instance, created here as ui-layout does for its layout
  // store: the browser declares the handle, and the UiWorkspace service writes
  // view order through the same instance the renderer hands the browser.
  const viewHandle = createWorkspaceViewStore();
  const viewInstance = viewHandle.create();
  // Archive visibility starts hidden on each page load, independently of saved layout/order.
  viewInstance.actions.setArchivedFilter("default");
  ctx.effect(() => {
    const syncArchiveScope = (): void => {
      void sessions.setIncludeArchived(
        (viewInstance.getSnapshot().archivedFilter ?? "default") !== "default",
      );
    };
    const stop = viewInstance.subscribe(syncArchiveScope);
    syncArchiveScope();
    return stop;
  }, "ui-workspace: browser-local archive query scope");
  const viewStore: typeof viewHandle = { ...viewHandle, create: () => viewInstance };
  const rowToast = createSnapshotStore<RowToastState | null>(null);
  let toastSeq = 0;
  const notify = (toast: RowToast): void => {
    rowToast.set({ ...toast, seq: ++toastSeq });
  };
  const uiWorkspace = new UiWorkspaceService(
    ctx,
    ctx.remote.directoryPicker,
    workspaces,
    sessions,
    viewInstance.actions,
    notify,
    ctx.remote.session,
  );
  const workspacePreferences = registerWorkspacePreferences(ctx);
  ctx.effect(() => {
    const uiSession = ctx.get("uiSession");
    if (!uiSession?.onMainSessionVisible || !uiSession?.markAutomaticCompletionsRead) {
      return () => {};
    }
    return registerDelegatedCompletionAutoAck(
      {
        sessions,
        archivedSessionIds: () => workspaces.list.getSnapshot().archivedSessionIds,
        unreadSessionIds: () => {
          const unread = new Set<SessionId>();
          for (const [id, status] of uiSession.sessionStatus.getSnapshot()) {
            if (status.completionUnread) unread.add(id);
          }
          return unread;
        },
        markAutomaticCompletionsRead: (sessionIds) =>
          uiSession.markAutomaticCompletionsRead(sessionIds),
      },
      (listener) => uiSession.onMainSessionVisible(listener),
    );
  }, "ui-workspace: acknowledge completed delegated children");
  registerRecentNavigation(ctx, uiWorkspace, workspacePreferences);
  ctx.slots.provideRoot({ hooks: { workspaces: workspaces.list } });
  ctx.effect(() => ctx.locale.registerLazy(NS, localeLoaders), "ui-workspace: dictionaries");
  const shortcutControls = createWorkspaceShortcutControls();

  const searchSessions: WorkspaceBrowserInjected["searchSessions"] = async (query, signal) => {
    const result = await sessions.search(query, signal);
    if (!result.ok) throw new Error(result.error.message);
    return result.value;
  };

  // Stable per-surface occupancy sources (the renderer's hook cache keys by
  // source identity): true while the surface's directory-flow hole is filled.
  const flowSource = (
    hole: "sidebar.workspaces.directoryFlow" | "conversation.hero.workspace.directoryFlow",
  ): HostObservable<boolean> => ({
    getSnapshot: () => ctx.slots.entries(hole).length > 0,
    subscribe: (listener) => ctx.slots.subscribe(hole, listener),
  });
  const browserFlowSource = flowSource("sidebar.workspaces.directoryFlow");
  const hostInfo: HostObservable<RemoteHostFacts> = {
    getSnapshot: () => ctx.remote.$host,
    subscribe: (listener) => ctx.on("connection/reset", listener),
  };
  const pickerFlowSource = flowSource("conversation.hero.workspace.directoryFlow");
  const openSession: WorkspaceBrowserInjected["open"] = (sessionId, options) => {
    if (options?.split === true) {
      const conversation = ctx.get("conversation");
      const maxPanes = conversation?.splitMaxPanes?.getSnapshot() ?? 1;
      const session = sessions.list.getSnapshot().byId[sessionId];
      const archived = workspaces.list.getSnapshot().archivedSessionIds.includes(sessionId);
      const alreadyVisible =
        (session?.retainedBy.mainView ?? 0) > 0 ||
        ((session?.retainedBy as { readonly splitPane?: number } | undefined)?.splitPane ?? 0) > 0;
      if (
        conversation?.openSessionInSplit !== undefined &&
        maxPanes >= 2 &&
        !archived &&
        session !== undefined &&
        !session.blank &&
        !alreadyVisible
      ) {
        conversation.openSessionInSplit(sessionId, "split-right");
        return;
      }
    }
    uiWorkspace.openSession(sessionId);
    const opening = uiWorkspace.opening.getSnapshot();
    if (opening.state === "loading" && opening.sessionId === sessionId) return "pending";
  };
  // Registry-global sets as Sets, rebuilt only when the Workspace snapshot changes.
  const pinnedSet = derive(
    workspaces.list,
    (snapshot) => new Set<SessionId>(snapshot.pinnedSessionIds),
  );
  const archivedSet = derive(
    workspaces.list,
    (snapshot) => new Set<SessionId>(snapshot.archivedSessionIds),
  );
  // Plugin-private facts the row actions and their overlay surfaces share:
  // the pending rename request and the notice on display. Each business
  // writes through its own injected callback and the surface reads through
  // its bound hook.
  const renameRequest = derive(shortcutControls.state, (state) => state.renameTarget);
  const archiveRequest = createSnapshotStore<SessionArchiveConfirmRequest | null>(null);
  const archiveChildrenRequest = createSnapshotStore<ArchiveChildrenRequest | null>(null);
  const deleteRequest = createSnapshotStore<DeleteSessionRequest | null>(null);
  const requestSessionRename = shortcutControls.rename;
  const unarchiveSession = (sessionId: SessionId): void => {
    uiWorkspace.unarchiveSession(sessionId).catch((reason: unknown) => {
      notify({
        kind: "unarchiveFailed",
        message: reason instanceof Error ? reason.message : String(reason),
      });
    });
  };
  const renameSession: SessionRenameDialogInjected["renameSession"] = async (sessionId, title) => {
    const result = await sessions.using(sessionId, { source: "workspaceOperation" }, (reference) =>
      reference.binding.session.rename(title),
    );
    if (!result.ok) throw new Error(result.error.message);
  };
  const nativeThreadIds = derive(
    sessions.list,
    (snapshot) =>
      new Set(
        Object.values(snapshot.byId)
          .filter(
            (row) =>
              !row.blank &&
              row.origin !== "subagent" &&
              !row.projectionValues?.remoteHost &&
              Boolean(row.projectionValues?.harnessIdentity?.id),
          )
          .map((row) => row.id),
      ),
  );
  const threadSectionMove = createSnapshotStore<ThreadSectionMoveRequest | null>(null);
  const scopedSessionIdsStore = createSnapshotStore<ReadonlySet<SessionId> | null>(null);
  const hostScopeFilterStore = createSnapshotStore<HostScopeFilterState>(loadHostScopeFilter());
  const setHostScopeFilter: WorkspaceBrowserInjected["setHostScopeFilter"] = (next) => {
    const resolved = typeof next === "function" ? next(hostScopeFilterStore.getSnapshot()) : next;
    hostScopeFilterStore.set(resolved);
    saveHostScopeFilter(resolved);
  };
  const archivedFilterSource = derive(
    viewInstance,
    (snapshot) => snapshot.archivedFilter ?? "default",
  );
  const orderBySource = derive(viewInstance, (snapshot) =>
    snapshot.orderBy === "manual" ? "manual" : "updated",
  );
  const sectionMoveCoordinator = createSectionMoveCoordinator({
    execute: (sessionId, sectionId, beforeSessionId, expectedSourceSectionId) => {
      if (!workspaces.moveSessionToSection)
        return Promise.reject(new Error("Section moves are unavailable"));
      return workspaces.moveSessionToSection(
        sessionId,
        sectionId,
        beforeSessionId,
        expectedSourceSectionId,
      );
    },
    onError: (reason) => {
      notify({
        kind: "sectionMoveFailed",
        message: reason instanceof Error ? reason.message : String(reason),
      });
    },
    onUnknown: () => notify({ kind: "sectionMoveUnknown" }),
    isBusy: (sessionId) => projectMoveCoordinator.isMoving(sessionId),
  });
  const threadSectionMenu = (): ThreadSectionMenuInjected => ({
    hooks: {
      nativeThreads: nativeThreadIds,
      sectionWorkspace: workspaces.list,
      sectionSessions: sessions.list,
      scopedSessionIds: scopedSessionIdsStore,
      archivedFilter: archivedFilterSource,
      orderBy: orderBySource,
      movingSectionSessions: sectionMoveCoordinator.movingSessionIds,
    },
    requestMove: (request) => threadSectionMove.set(request),
    moveSession: (payload) => sectionMoveCoordinator.move(payload),
  });
  const threadSectionDialog = (): ThreadSectionMoveInjected => ({
    hooks: {
      threadSectionMove,
      sectionWorkspace: workspaces.list,
      movingSectionSessions: sectionMoveCoordinator.movingSessionIds,
    },
    dismiss: () => threadSectionMove.set(null),
    move: (payload) => sectionMoveCoordinator.move(payload, { notifyOnError: false }),
  });
  // A project move is the Thread's Codex `projectId`; the Host persists it before the
  // Workspace stream re-lists the Thread under its new project.
  const threadProjectMove = createSnapshotStore<ThreadProjectMoveRequest | null>(null);
  const projectMoveCoordinator = createProjectMoveCoordinator({
    placement: () => workspaces.list.getSnapshot(),
    assign: (sessionId, workspaceId) => workspaces.insertSessionBefore(workspaceId, sessionId),
    leaveSection: (sessionId, sectionId) => {
      if (!workspaces.moveSessionToSection)
        return Promise.reject(new Error("Section moves are unavailable"));
      return workspaces.moveSessionToSection(sessionId, null, undefined, sectionId);
    },
    isBusy: (sessionId) => sectionMoveCoordinator.isMoving(sessionId),
    isTreeChild: (sessionId) =>
      sessionHasThreadTreeParent(sessions.list.getSnapshot().byId[sessionId]?.projectionValues),
  });
  const moveProjectAndReport = async (sessionId: SessionId, workspaceId: WorkspaceId) => {
    const outcome = await projectMoveCoordinator.move(sessionId, workspaceId);
    if (outcome === "sectionUnknown")
      notify({ kind: "projectMoveFailed", stage: "unknown", message: "" });
    return outcome;
  };
  const moveSessionToProject = (sessionId: SessionId, workspaceId: WorkspaceId): void => {
    moveProjectAndReport(sessionId, workspaceId).catch((reason: unknown) => {
      notify({
        kind: "projectMoveFailed",
        stage: reason instanceof ProjectMoveError ? reason.stage : "assign",
        message: reason instanceof Error ? reason.message : String(reason),
      });
    });
  };
  const threadProjectMenu = (): ThreadProjectMenuInjected => ({
    hooks: {
      nativeThreads: nativeThreadIds,
      projectWorkspace: workspaces.list,
      projectSessions: sessions.list,
      movingProjectSessions: projectMoveCoordinator.movingSessionIds,
    },
    requestMove: (request) => threadProjectMove.set(request),
  });
  const threadProjectDialog = (): ThreadProjectMoveInjected => ({
    hooks: {
      threadProjectMove,
      projectWorkspace: workspaces.list,
      movingProjectSessions: projectMoveCoordinator.movingSessionIds,
    },
    dismiss: () => threadProjectMove.set(null),
    move: moveProjectAndReport,
  });
  const threadSectionManage = createSnapshotStore<ThreadSectionManageRequest | null>(null);
  const threadSectionManageDialog = (): ThreadSectionManageInjected => ({
    hooks: { threadSectionManage },
    dismiss: () => threadSectionManage.set(null),
    createSection: async (name) => {
      if (!workspaces.createThreadSection) throw new Error("Section management is unavailable");
      const result = await workspaces.createThreadSection(name);
      if (result.status !== "unknown" && !result.syncPending) {
        const reason = emptySectionHiddenReason(
          hostScopeFilterStore.getSnapshot(),
          workspaces.list.getSnapshot().items,
          viewInstance.getSnapshot().archivedFilter ?? "default",
        );
        if (reason !== null) {
          notify({ kind: "sectionCreatedHidden", name, reason });
        }
      }
      return result;
    },
    updateSection: async (sectionId, name) => {
      if (!workspaces.updateThreadSection) throw new Error("Section management is unavailable");
      return workspaces.updateThreadSection(sectionId, name);
    },
    deleteSection: async (sectionId) => {
      if (!workspaces.deleteThreadSection) throw new Error("Section management is unavailable");
      return workspaces.deleteThreadSection(sectionId);
    },
    notifySyncPending: () => notify({ kind: "sectionSyncPending" }),
  });
  const pinInjected = (): PinSessionInjected => ({
    hooks: { pinned: pinnedSet, archived: archivedSet },
    // Pin failures surface as a notice: nothing else on the surface moves, so
    // a silent failure would read as a dead action.
    pinSession: (sessionId) => {
      uiWorkspace.pinSession(sessionId).catch((error: unknown) => {
        notify({
          kind: "pinFailed",
          message: error instanceof Error ? error.message : String(error),
        });
      });
    },
    unpinSession: (sessionId) => {
      uiWorkspace.unpinSession(sessionId).catch((error: unknown) => {
        notify({
          kind: "unpinFailed",
          message: error instanceof Error ? error.message : String(error),
        });
      });
    },
  });
  const runArchive = (
    sessionId: SessionId,
    children: readonly SessionId[],
    stopActivity = false,
  ): Promise<void> =>
    runArchiveSession(
      {
        archiveSession: (id, options) => uiWorkspace.archiveSession(id, options),
        archivedSessionIds: () => workspaces.list.getSnapshot().archivedSessionIds,
        sessions: () => sessions.list.getSnapshot(),
        notify,
      },
      sessionId,
      children,
      stopActivity,
    );
  const requestArchive = (sessionId: SessionId, children: readonly SessionId[]): void => {
    const list = sessions.list.getSnapshot();
    const summary = list.byId[sessionId];
    const displayTitle = summary?.displayTitle ?? sessionId;
    const subagents = runningSubagentsInThreadSubtree(list, sessionId, []);
    if (summary?.running || subagents.length > 0) {
      archiveRequest.set({
        sessionId,
        displayTitle,
        children,
        activity: subagents.length ? [{ kind: "subagent", items: subagents }] : [],
        ...(summary?.running ? { runningThreads: [{ id: sessionId, title: displayTitle }] } : {}),
      });
      return;
    }
    void runArchive(sessionId, children).catch((reason: unknown) => {
      const activity = activeSessionRefusal(reason);
      if (activity !== undefined) {
        archiveRequest.set({ sessionId, displayTitle, activity, children });
      } else {
        notify({
          kind: "archiveFailed",
          message: reason instanceof Error ? reason.message : String(reason),
        });
      }
    });
  };
  const archiveInjected = (): ArchiveSessionInjected => ({
    hooks: { archived: archivedSet },
    archiveSession: (sessionId) => {
      const list = sessions.list.getSnapshot();
      const children = archiveCandidates(list, sessionId, archivedSet.getSnapshot());
      if (!children.length) {
        requestArchive(sessionId, []);
        return;
      }
      archiveChildrenRequest.set({
        sessionId,
        title: list.byId[sessionId]?.displayTitle ?? sessionId,
        children,
      });
    },
    unarchiveSession,
  });
  installWorkspaceShortcuts(ctx, uiWorkspace, shortcutControls, archiveInjected().archiveSession);
  registerNavigationHistoryInput(
    ctx,
    uiWorkspace,
    (direction) =>
      ctx.locale.bind(NS)(direction === "back" ? "navigation.back" : "navigation.forward"),
    // Mobile Web leaves Back to the system gesture (ui-layout use-mobile-web-back).
    () => ctx.get("mobileWebBack") !== true,
  );
  const chooseArchiveScope = (): ArchiveChildrenInjected => ({
    hooks: { archiveChildrenRequest },
    dismiss: () => archiveChildrenRequest.set(null),
    choose(request, includeChildren) {
      if (archiveChildrenRequest.getSnapshot() !== request) return;
      archiveChildrenRequest.set(null);
      requestArchive(
        request.sessionId,
        includeChildren ? request.children.map(({ id }) => id) : [],
      );
    },
  });
  const archiveConfirmInjected = (): SessionArchiveConfirmInjected => ({
    hooks: { archiveRequest },
    settleSessionArchive: () => {
      archiveRequest.set(null);
    },
    stopAndArchiveSession: (sessionId, children = []) => runArchive(sessionId, children, true),
  });
  const deleteInjected = (): DeleteSessionInjected => ({
    requestSessionDelete: (sessionId) => {
      const list = sessions.list.getSnapshot();
      const summary = list.byId[sessionId];
      deleteRequest.set({
        sessionId,
        title: summary?.displayTitle ?? sessionId,
        running: summary?.running === true,
        children: deleteCandidates(list, sessionId),
      });
    },
  });
  const deleteDialogInjected = (): DeleteSessionDialogInjected => ({
    hooks: { deleteRequest },
    dismiss: () => {
      deleteRequest.set(null);
    },
    deleteSession: async (request, includeChildren, confirmed) => {
      // Check the whole local selection before deleting even the first display-tree leaf.
      // Peers have their own deletion route; their IDs must never reach the local Host.
      const sessionsById = sessions.list.getSnapshot().byId;
      const selected = includeChildren
        ? [...request.children.map(({ id }) => id), request.sessionId]
        : [request.sessionId];
      const sessionIds = selected.filter(
        (id) => !id.startsWith("web-remote:") && !isRemoteSessionSummary(sessionsById[id]),
      );
      if (sessionIds.length) {
        const connection = ctx.get("connection") as ConnectionHandle;
        const reply = await connection.rpc.call("/api", WEB_DELETE_SESSION_SIDE_CHATS_METHOD, {
          args: { sessionIds, confirmed },
        });
        if (!reply.ok || !Array.isArray(reply.value)) {
          const t = ctx.locale.bind(NS);
          if (!reply.ok && reply.error.code === "side-chat/guard-unavailable")
            throw new Error(t("delete.session.side.updateHost"));
          if (!reply.ok && reply.error.code === "side-chat/busy")
            throw new Error(t("delete.session.side.busy"));
          throw new Error(t("delete.session.side.failed"));
        }
        if (reply.value.length) return reply.value as WebSessionSideChat[];
      }
      let failedChildren = 0;
      if (includeChildren) {
        for (const child of request.children) {
          try {
            await uiWorkspace.deleteSession(child.id);
          } catch {
            failedChildren++;
          }
        }
      }
      await uiWorkspace.deleteSession(request.sessionId);
      notify({
        kind: "deleted",
        ...(failedChildren > 0 ? { failedChildren } : {}),
      });
      return [];
    },
  });
  const markUnreadInjected = (): MarkSessionUnreadInjected => ({
    hooks: { archived: archivedSet },
    markCompletionUnread: (sessionId) => ctx.uiSession.markCompletionUnread(sessionId),
  });
  const forkInjected = (): ForkSessionInjected => ({
    forkSession: (sessionId) => {
      uiWorkspace
        .forkSession(sessionId, (childId) => {
          ctx.get("productAnalytics")?.track("branch_session_click", {
            session_id: childId,
            parent_session_id: sessionId,
            click_position: "sidebar",
          });
        })
        .then((childId) => uiWorkspace.openSession(childId))
        .catch((error: unknown) => {
          notify({
            kind: "forkFailed",
            message: error instanceof Error ? error.message : String(error),
          });
        });
    },
  });
  const copyWorkingDirectory = (cwd: string): void => {
    if (cwd.trim() === "") return;
    void writeClipboard(cwd).then((copied) => {
      notify({ kind: copied ? "workingDirectoryCopied" : "workingDirectoryCopyFailed" });
    });
  };
  const openWorkspaceDirectory =
    workspaces.openDirectory === undefined
      ? undefined
      : (workspaceId: WorkspaceId, path?: string): void => {
          void allowNativeForegroundHandoff()
            .then(() => workspaces.openDirectory!(workspaceId, path))
            .catch((error: unknown) => {
              notify({
                kind: "openWorkspaceDirectoryFailed",
                reason: resolveOpenLocalFolderFailureReason(error),
              });
            });
        };
  const copyWorkingDirectoryInjected = (): CopyWorkingDirectoryInjected => ({
    copyWorkingDirectory,
  });
  const copySessionLinkInjected = (): CopySessionLinkInjected => ({
    copySessionLink: (sessionId) => {
      const session = sessions.list.getSnapshot().byId[sessionId];
      const reference = session === undefined ? undefined : threadReferenceOf(session);
      if (reference === undefined) return;
      void writeClipboard(threadReferenceUri(reference)).then((copied) => {
        notify({ kind: copied ? "sessionLinkCopied" : "sessionLinkCopyFailed" });
      });
    },
  });
  const renameInjected = (): RenameSessionInjected => ({ requestSessionRename });
  const renameDialogInjected = (): SessionRenameDialogInjected => ({
    hooks: { renameRequest },
    settleSessionRename: shortcutControls.closeRename,
    renameSession,
  });
  const rowToastInjected = (): RowToastInjected => ({
    hooks: { toast: rowToast },
    dismissToast: () => {
      rowToast.set(null);
    },
    undoArchive: unarchiveSession,
    showArchived: () => {
      viewInstance.actions.setArchivedFilter("show");
    },
    revealCreatedSection: (reason) => {
      if (reason === "remoteHost" || reason === "remoteHostAndArchivedOnly") {
        setHostScopeFilter((prev) => selectHostScope(prev, "all"));
      }
      if (reason === "archivedOnly" || reason === "remoteHostAndArchivedOnly") {
        viewInstance.actions.setArchivedFilter("default");
      }
    },
  });
  const projectLinkCopier = createProjectLinkCopier({
    fetchProjectLink: async (workspaceId) => {
      const connection = ctx.get("connection") as ConnectionHandle;
      const reply = await connection.rpc.call("/api", "codexhost/projectLink", {
        args: { workspaceId },
      });
      const url = reply.ok ? (reply.value as { url?: unknown })?.url : undefined;
      return typeof url === "string" ? url : undefined;
    },
    notify: (copied) => {
      notify({ kind: copied ? "projectLinkCopied" : "projectLinkCopyFailed" });
    },
  });
  ctx.effect(() => () => projectLinkCopier.dispose());
  const browserInjected = (): WorkspaceBrowserInjected => ({
    // Explicit group actions keep their target; unscoped New Session inherits
    // the current Session Workspace before the recent-Workspace fallback.
    startSession: (workspaceId, options) => {
      uiWorkspace.startSession(workspaceId, options);
    },
    open: openSession,
    openGroupMemberThread: (roomId, threadId) => {
      uiWorkspace.openGroupMemberThread(roomId, threadId);
    },
    prewarmSession: (sessionId) => {
      uiWorkspace.prewarmSession(sessionId);
    },
    cancelPrewarmSession: () => {
      uiWorkspace.cancelPrewarmSession();
    },
    copyWorkingDirectory,
    copyProjectLink: (workspaceId) => {
      void projectLinkCopier.copy(workspaceId);
    },
    openWorkspaceDirectory,
    markCompletionsRead: (sessionIds) => {
      ctx.get("uiSession")?.markCompletionsRead(sessionIds);
    },
    markGroupRoomsRead: (roomIds) => {
      uiWorkspace.markGroupRoomsRead(roomIds);
    },
    searchSessions,
    refreshSessions: () => {
      void sessions.refresh();
    },
    loadMoreSessions: (workspaceId) => {
      void sessions.loadMore(workspaceId);
    },
    loadMoreChildren: (parentSessionId, limit) => {
      void sessions.loadMoreChildren?.(parentSessionId, limit);
    },
    searchResultLimit: sessions.searchResultLimit,
    requestSessionRename,
    notifyArchivedNotOpenable: () => {
      notify({ kind: "archivedNotOpenable" });
    },
    setWorkspacePinned: workspaces.setWorkspacePinned?.bind(workspaces),
    reorderPinnedSession: workspaces.reorderPinnedSession
      ? async (request) => {
          try {
            await workspaces.reorderPinnedSession?.(request);
          } catch {
            notify({ kind: "pinReorderFailed" });
            void sessions.refresh();
          }
        }
      : undefined,
    moveWorkspaceToSection: workspaces.moveWorkspaceToSection?.bind(workspaces),
    renameWorkspace: async (workspaceId, title) => {
      await workspaces.rename(workspaceId, title);
    },
    deleteWorkspace: async (workspaceId) => {
      await workspaces.delete(workspaceId);
    },
    insertWorkspaceBefore: async (workspaceId, beforeWorkspaceId) => {
      await workspaces.insertBefore(workspaceId, beforeWorkspaceId);
    },
    unarchiveSession: async (sessionId) => {
      await uiWorkspace.unarchiveSession(sessionId);
    },
    createWorkspace: (input) => workspaces.create(input),
    requestManageThreadSection:
      workspaces.createThreadSection &&
      workspaces.updateThreadSection &&
      workspaces.deleteThreadSection
        ? (request) => threadSectionManage.set(request)
        : undefined,
    moveSessionToSection: workspaces.moveSessionToSection
      ? (payload) => sectionMoveCoordinator.move(payload)
      : undefined,
    moveSessionToProject,
    attachSessionToParent: async (sessionId, parentSessionId) => {
      const outcome = await uiWorkspace.attachThreadParent(sessionId, parentSessionId);
      if (outcome === "attached") {
        notify({ kind: "threadAttached" });
        return true;
      }
      if (outcome === "unchanged") return false;
      notify({ kind: "threadAttachFailed", reason: outcome });
      return false;
    },
    setScopedSessionIds: (ids) => {
      scopedSessionIdsStore.set(ids);
    },
    setHostScopeFilter,
    requestSearch: () => {
      if (!uiWorkspace.openGlobalSearch()) shortcutControls.search();
    },
    requestAddWorkspace: shortcutControls.add,
    closeAddWorkspace: shortcutControls.closeAdd,
    setDirectoryBusy: shortcutControls.directoryBusy,
    dismissForkError: shortcutControls.dismissForkError,
    setThreadTreeCollapseStyle: (style) =>
      workspacePreferences.set("threadTreeCollapseStyle", style),
    hooks: {
      workspacePreferences,
      directoryFlow: browserFlowSource,
      hostInfo,
      workspaceShortcuts: shortcutControls.state,
      shortcuts: ctx.shortcuts.catalog,
      nativeThreads: nativeThreadIds,
      movingSectionSessions: sectionMoveCoordinator.movingSessionIds,
      groupRooms: uiWorkspace.groupRooms,
      groupListStatus: uiWorkspace.groupListStatus,
      hostScopeFilter: hostScopeFilterStore,
      sessionOpening: uiWorkspace.opening,
    },
  });
  const pickerInjected = (): WorkspacePickerInjected => ({
    createWorkspace: (input) => workspaces.create(input),
    hooks: { directoryFlow: pickerFlowSource },
  });
  // Each registration declares its owned children in the same call; slot
  // injection follows both the owner and declaration HMR lifetimes.
  ctx.slots.inject("sidebar.workspaces", () =>
    ctx.slots.register(
      {
        name: "sidebar.workspaces",
        children: {
          "sidebar.workspaces.directoryFlow": { kind: "single", scope: "root" },
          // Every row entry reads the menu's open state through a hook bound
          // from the row's render occurrence (the owner passes the state pair
          // as hookContext).
          "sidebar.workspaces.session.menu.item": {
            kind: "list",
            scope: "root",
            inject: {
              hooks: { menuOpenState: menuOpenStateFactory, shortcuts: ctx.shortcuts.catalog },
            },
          },
          "sidebar.workspaces.session.row.action": { kind: "list", scope: "root" },
          "sidebar.workspaces.groups.section": { kind: "single", scope: "root" },
          "sidebar.workspaces.groups.row": { kind: "single", scope: "root" },
          "sidebar.session.row.identity": { kind: "list", scope: "root" },
          "sidebar.session.row.titlePrefix": { kind: "list", scope: "root" },
          "sidebar.session.row.leading": { kind: "list", scope: "root" },
          "sidebar.session.row.hover": { kind: "list", scope: "root" },
        },
        store: viewStore,
        inject: browserInjected,
        locale: NS,
      },
      WorkspaceBrowser,
    ),
  );
  // The shipped row actions take the same route as a plugin's: `slots.inject`
  // waits for the browser registration above to declare each list, and the
  // entries leave with it. Orders step by 100 so a plugin entry can land
  // between them.
  ctx.slots.inject("sidebar.workspaces.session.menu.item", function* () {
    yield ctx.slots.register(
      {
        name: "sidebar.workspaces.session.menu.item",
        id: "pin",
        order: 100,
        locale: NS,
        inject: pinInjected,
      },
      PinSessionMenuItem,
    );
    yield ctx.slots.register(
      {
        name: "sidebar.workspaces.session.menu.item",
        id: "move-to-project",
        order: 140,
        locale: NS,
        inject: threadProjectMenu,
      },
      MoveThreadProjectMenuItem,
    );
    yield ctx.slots.register(
      {
        name: "sidebar.workspaces.session.menu.item",
        id: "move-to-section",
        order: 150,
        locale: NS,
        inject: threadSectionMenu,
      },
      MoveThreadSectionMenuItem,
    );
    yield ctx.slots.register(
      {
        name: "sidebar.workspaces.session.menu.item",
        id: "remove-from-section",
        order: 155,
        locale: NS,
        inject: threadSectionMenu,
      },
      RemoveFromThreadSectionMenuItem,
    );
    yield ctx.slots.register(
      {
        name: "sidebar.workspaces.session.menu.item",
        id: "move-section-up",
        order: 160,
        locale: NS,
        inject: threadSectionMenu,
      },
      MoveThreadSectionUpMenuItem,
    );
    yield ctx.slots.register(
      {
        name: "sidebar.workspaces.session.menu.item",
        id: "move-section-down",
        order: 165,
        locale: NS,
        inject: threadSectionMenu,
      },
      MoveThreadSectionDownMenuItem,
    );
    yield ctx.slots.register(
      {
        name: "sidebar.workspaces.session.menu.item",
        id: "rename",
        order: 200,
        locale: NS,
        inject: renameInjected,
      },
      RenameSessionMenuItem,
    );
    yield ctx.slots.register(
      {
        name: "sidebar.workspaces.session.menu.item",
        id: "mark-as-unread",
        order: 250,
        locale: NS,
        inject: markUnreadInjected,
      },
      MarkSessionUnreadMenuItem,
    );
    yield ctx.slots.register(
      {
        name: "sidebar.workspaces.session.menu.item",
        id: "mark-children-as-read",
        order: 260,
        locale: NS,
      },
      MarkChildThreadsReadMenuItem,
    );
    yield ctx.slots.register(
      {
        name: "sidebar.workspaces.session.menu.item",
        id: "fork",
        order: 300,
        locale: NS,
        inject: forkInjected,
      },
      ForkSessionMenuItem,
    );
    yield ctx.slots.register(
      {
        name: "sidebar.workspaces.session.menu.item",
        id: "copy-session-link",
        order: 350,
        locale: NS,
        inject: copySessionLinkInjected,
      },
      CopySessionLinkMenuItem,
    );
    yield ctx.slots.register(
      {
        name: "sidebar.workspaces.session.menu.item",
        id: "copy-working-directory",
        order: 360,
        locale: NS,
        inject: copyWorkingDirectoryInjected,
      },
      CopyWorkingDirectoryMenuItem,
    );
    yield ctx.slots.register(
      {
        name: "sidebar.workspaces.session.menu.item",
        id: "archive",
        order: 400,
        locale: NS,
        inject: archiveInjected,
      },
      ArchiveSessionMenuItem,
    );
    yield ctx.slots.register(
      {
        name: "sidebar.workspaces.session.menu.item",
        id: "delete",
        order: 500,
        locale: NS,
        inject: deleteInjected,
      },
      DeleteSessionMenuItem,
    );
  });
  ctx.slots.inject("sidebar.workspaces.session.row.action", function* () {
    yield ctx.slots.register(
      {
        name: "sidebar.workspaces.session.row.action",
        id: "archive",
        order: 100,
        locale: NS,
        inject: archiveInjected,
      },
      ArchiveSessionRowButton,
    );
    yield ctx.slots.register(
      {
        name: "sidebar.workspaces.session.row.action",
        id: "pin",
        order: 200,
        locale: NS,
        inject: pinInjected,
      },
      PinSessionRowButton,
    );
  });
  // The surfaces the actions raise live in the frame-wide layer: they must
  // outlive the row menu the action sat in.
  ctx.slots.inject("shell.overlay", function* () {
    yield ctx.slots.register(
      {
        name: "shell.overlay",
        id: "workspace.move-to-section",
        locale: NS,
        inject: threadSectionDialog,
      },
      MoveThreadSectionDialog,
    );
    yield ctx.slots.register(
      {
        name: "shell.overlay",
        id: "workspace.move-to-project",
        locale: NS,
        inject: threadProjectDialog,
      },
      MoveThreadProjectDialog,
    );
    yield ctx.slots.register(
      {
        name: "shell.overlay",
        id: "workspace.manage-thread-section",
        locale: NS,
        inject: threadSectionManageDialog,
      },
      ManageThreadSectionDialog,
    );
    yield ctx.slots.register(
      {
        name: "shell.overlay",
        id: "workspace.session-rename",
        locale: NS,
        inject: renameDialogInjected,
      },
      SessionRenameDialog,
    );
    yield ctx.slots.register(
      {
        name: "shell.overlay",
        id: "workspace.session-archive",
        locale: NS,
        inject: archiveConfirmInjected,
      },
      SessionArchiveConfirmDialog,
    );
    yield ctx.slots.register(
      {
        name: "shell.overlay",
        id: "workspace.archive-children",
        locale: NS,
        inject: chooseArchiveScope,
      },
      ArchiveChildrenDialog,
    );
    yield ctx.slots.register(
      {
        name: "shell.overlay",
        id: "workspace.delete-session",
        locale: NS,
        inject: deleteDialogInjected,
      },
      DeleteSessionDialog,
    );
    // The toast shares the browser's viewing store: it reads the archived
    // filter to drop the archived notice's filter action once rows are visible.
    yield ctx.slots.register(
      {
        name: "shell.overlay",
        id: "workspace.row-toast",
        locale: NS,
        store: viewStore,
        inject: rowToastInjected,
      },
      RowActionToast,
    );
  });
  ctx.slots.inject("conversation.hero.workspace", () =>
    ctx.slots.register(
      {
        name: "conversation.hero.workspace",
        children: {
          "conversation.hero.workspace.directoryFlow": { kind: "single", scope: "root" },
        },
        inject: pickerInjected,
        locale: NS,
      },
      WorkspacePicker,
    ),
  );
}

/**
 * The activity a Host `workspace/session-active` refusal reported, or nothing
 * for any other failure. The class identity check goes by name: client plugin
 * bundles do not share error-class identity.
 */
function activeSessionRefusal(reason: unknown): readonly SessionActivity[] | undefined {
  if (!(reason instanceof Error) || reason.name !== "WorkspaceArchiveError") return undefined;
  const { rpcError } = reason as WorkspaceArchiveError;
  return rpcError.code === "workspace/session-active" ? rpcError.details.activity : undefined;
}
