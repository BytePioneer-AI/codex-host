/** Lightweight observable store bridge feeding Web Group Chat & Roles UI from Codex Desktop Host IPC. */
import { createSnapshotStore, type SnapshotStore } from "@deepseek-ai/dsh-client-store";
import {
  GROUPS_LIST_WORKSPACE_FILES_METHOD,
  GROUPS_READ_WORKSPACE_FILE_METHOD,
} from "@codexhost/shared-contracts";
import type {
  AgentRole,
  GroupsListInteractionsResult,
  GroupsRespondInteractionResult,
  HarnessId,
  HarnessPluginDescriptor,
  HostThreadId,
  RolesCatalogResult,
  RolesLikeResult,
  RolesListResult,
  SaveAgentRoleInput,
} from "@codexhost/shared-contracts";
import {
  GROUPS_LIST_INTERACTIONS_METHOD,
  GROUPS_RESPOND_INTERACTION_METHOD,
} from "@codexhost/shared-contracts/group-chat";
import {
  ROLES_CATALOG_METHOD,
  ROLES_DELETE_METHOD,
  ROLES_LIKE_METHOD,
  ROLES_LIST_METHOD,
  ROLES_SAVE_METHOD,
} from "@codexhost/shared-contracts/roles";
import { isKnownHarnessDefaultModel } from "@codexhost/shared-contracts";
import type { ModelCatalog, ModelProviderGroup } from "@deepseek-ai/dsh-api-remotes/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type {
  WorkspaceId,
  WorkspaceSnapshot,
  WorkspaceView,
} from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import {
  notifyHarnessIconSourcesChanged,
  publishRoleAvatars,
  setGroupAvatarUrlResolver,
  setHarnessIconSourceResolver,
  setRoleAvatarUrlResolver,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  isAbsoluteWorkspacePath,
  resolveWorkspacePath,
  workspaceTitleOf,
} from "@deepseek-ai/dsh-util-workspace-path";
import { groupsApi, setGroupAttachmentsEnabled, setGroupRpcTransport } from "../groups/api.ts";
import { memberRemoteHostIdOf, remoteSessionHostIdOf } from "../groups/derive.ts";
import { isSafeGroupFilePath, type GroupOpenFileHandler } from "../groups/GroupMessageMarkdown.tsx";
import type {
  GroupMemberHandoffSubmitInput,
  GroupMemberHandoffSubmitResult,
} from "../groups/GroupMemberHandoffModal.tsx";
import type { GroupStopMemberTurnInput } from "../groups/GroupChatPage.tsx";
import { GroupStore } from "../groups/store.ts";
import {
  createWorkspaceDrawerController,
  relativeWorkspacePath,
  type WorkspaceDrawerController,
} from "./workspace-drawer.ts";
import { setRoleAvatarUploadEnabled } from "../roles/api.ts";
import type { RolesPageCatalogState, RolesPageStoreState } from "../roles/RolesPage.tsx";
import type { PendingQuestionLike } from "../shared/PendingInteractionBody.tsx";
import {
  desktopInteractionKey,
  isUnsupportedGroupInteractionsError,
  toDesktopPendingInteraction,
} from "./interactions.ts";
import type {
  DesktopHarnessIcon,
  DesktopHarnessOption,
  DesktopSurfacesAdapter,
  DesktopThreadSummary,
} from "./types.ts";

declare const __DESKTOP_BUILTIN_ROLE_AVATARS__: Readonly<Record<string, string>>;
declare const __DESKTOP_BUILTIN_GROUP_AVATARS__: Readonly<Record<string, string>>;
declare const __DESKTOP_CODEX_ICON_DATA_URL__: string;

export interface DesktopStores {
  readonly groupStore: GroupStore;
  readonly sessionsList: SnapshotStore<SessionListState>;
  readonly sessionStatus: SnapshotStore<SessionStatusSnapshot>;
  readonly workspacesList: SnapshotStore<WorkspaceSnapshot>;
  readonly rolesStore: SnapshotStore<RolesPageStoreState>;
  readonly harnessCatalog: SnapshotStore<RolesPageCatalogState>;
  loadRoles(): Promise<readonly AgentRole[]>;
  refreshRoles(): Promise<readonly AgentRole[]>;
  loadRoleCatalog(refresh?: boolean): Promise<RolesCatalogResult>;
  likeRoleCatalog(slug: string): Promise<RolesLikeResult>;
  saveRole(input: SaveAgentRoleInput): Promise<AgentRole>;
  deleteRole(slug: string): Promise<void>;
  loadModelCatalog(): Promise<ModelCatalog>;
  readonly handoffMember?:
    ((input: GroupMemberHandoffSubmitInput) => Promise<GroupMemberHandoffSubmitResult>) | undefined;
  readonly openFile: GroupOpenFileHandler;
  /** Right-side workspace file browser and preview of the active local room. */
  readonly workspaceDrawer: WorkspaceDrawerController;
  stopMemberTurn(input: GroupStopMemberTurnInput): Promise<boolean>;
  setGroupPanelActive(active: boolean): void;
  refreshThreadsAndWorkspaces(): Promise<void>;
  enterInteractiveSurface(): () => void;
  retainHarnessCatalog(): () => void;
  dispose(): void;
}

type DesktopStatusEntry = {
  running: boolean;
  completed: boolean;
  pendingInteraction?:
    | PendingQuestionLike
    | {
        readonly key: string;
        readonly kind: "approval" | "plan-review" | "question";
        readonly sessionId: SessionId;
      }
    | undefined;
};

type DesktopStubSuppressionMode = "all" | "question-only";

function buildSessionSnapshots(
  threads: readonly DesktopThreadSummary[],
  options?: {
    readonly interactionsByThread?: ReadonlyMap<string, PendingQuestionLike> | undefined;
    readonly authoritativeStubSuppression?:
      ReadonlyMap<string, DesktopStubSuppressionMode> | undefined;
  },
): {
  readonly list: SessionListState;
  readonly status: SessionStatusSnapshot;
} {
  const interactionsByThread = options?.interactionsByThread;
  const authoritativeStubSuppression = options?.authoritativeStubSuppression;
  const ids: SessionId[] = [];
  const byId: Record<string, SessionSummary> = {};
  const statusMap = new Map<SessionId, DesktopStatusEntry>();
  for (const thread of threads) {
    const id = thread.id as SessionId;
    ids.push(id);
    byId[id] = {
      id,
      cwd: thread.cwd,
      displayTitle: thread.title,
      updatedAt: thread.updatedAt,
      running: thread.running,
      blank: false,
      retainedBy: {},
      projectionValues: {
        threadTreeParent: thread.parentThreadId ?? null,
        ...(thread.harnessId !== undefined ? { harnessId: thread.harnessId } : {}),
        ...(thread.failed ? { threadFailed: true } : {}),
      },
    } as unknown as SessionSummary;
    const realPending = interactionsByThread?.get(thread.id);
    const suppression = authoritativeStubSuppression?.get(thread.id);
    const suppressStub =
      suppression === "all" ||
      (suppression === "question-only" && thread.pendingInteractionKind === "question");
    const stubKind =
      realPending === undefined && !suppressStub ? thread.pendingInteractionKind : undefined;
    if (thread.running || realPending !== undefined || stubKind !== undefined) {
      statusMap.set(id, {
        running: thread.running,
        completed: false,
        ...(realPending !== undefined
          ? { pendingInteraction: realPending }
          : stubKind !== undefined
            ? {
                pendingInteraction: {
                  key: `desktop:${id}:${stubKind}`,
                  kind: stubKind,
                  sessionId: id,
                },
              }
            : {}),
      });
    }
  }
  if (interactionsByThread !== undefined) {
    for (const [threadId, pendingInteraction] of interactionsByThread) {
      const id = threadId as SessionId;
      if (statusMap.has(id)) continue;
      statusMap.set(id, {
        running: false,
        completed: false,
        pendingInteraction,
      });
    }
  }
  const list = {
    ids,
    byId,
    phase: "ready",
    loading: false,
    hasMore: false,
  } as unknown as SessionListState;
  return { list, status: statusMap as unknown as SessionStatusSnapshot };
}

function buildWorkspaceSnapshot(
  roots: readonly string[],
  threads: readonly DesktopThreadSummary[],
): WorkspaceSnapshot {
  const seen = new Set<string>();
  const orderedPaths: string[] = [];
  const addPath = (raw: string): void => {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    orderedPaths.push(trimmed);
  };
  for (const root of roots) addPath(root);
  for (const thread of threads) addPath(thread.cwd);

  const nowIso = new Date().toISOString();
  const items: WorkspaceView[] = orderedPaths.map((dir) => ({
    workspaceId: dir as WorkspaceId,
    path: dir,
    title: workspaceTitleOf(dir) || dir,
    sessionIds: threads.filter((t) => t.cwd === dir).map((t) => t.id as SessionId),
    createdAt: nowIso,
    updatedAt: nowIso,
  }));

  return {
    items,
    archivedSessionIds: [],
    pinnedSessionIds: [],
    state: "idle",
    phase: "ready",
    error: null,
  };
}

function buildModelCatalog(harnesses: readonly DesktopHarnessOption[]): ModelCatalog {
  const groups: ModelProviderGroup[] = [];
  const notInstalled: { readonly id: string; readonly name: string }[] = [];
  for (const item of harnesses) {
    if (item.installed === false) {
      notInstalled.push({ id: item.id, name: item.name });
      continue;
    }
    const defaultModel = item.models?.find((model) => model.isDefault);
    const hasKnownDefault =
      defaultModel !== undefined && isKnownHarnessDefaultModel(item.id, defaultModel.id);
    groups.push({
      id: item.id,
      name: item.name,
      ...(hasKnownDefault
        ? { defaultModelId: defaultModel.id, defaultModelLabel: defaultModel.label }
        : {}),
      models: (item.models ?? []).map((model) => {
        const efforts = (model.thinkingOptions ?? []).map((option) => ({
          id: option.id,
          name: option.label,
        }));
        const defaultEffort = model.thinkingOptions?.find((option) => option.isDefault)?.id;
        return {
          id: model.id,
          name: model.label,
          ...(model.description !== undefined ? { description: model.description } : {}),
          ...(model.fastModel !== undefined ? { fastModel: model.fastModel } : {}),
          ...(model.ultrafastModel !== undefined ? { ultrafastModel: model.ultrafastModel } : {}),
          ...(efforts.length > 0
            ? {
                reasoning: {
                  efforts,
                  ...(defaultEffort !== undefined ? { defaultEffort } : {}),
                },
              }
            : {}),
        };
      }),
    } as unknown as ModelProviderGroup);
  }
  return {
    groups,
    failures: [],
    notInstalled,
  } as unknown as ModelCatalog;
}

export function resolveBuiltinRoleAvatarUrl(avatar: string): string {
  if (avatar.startsWith("custom:")) {
    const customMap = (
      globalThis as { __codexhostCustomRoleAvatarsV1?: Readonly<Record<string, string>> }
    ).__codexhostCustomRoleAvatarsV1;
    return customMap?.[avatar] ?? "";
  }
  if (!avatar.startsWith("builtin:")) return "";
  const id = avatar.slice("builtin:".length);
  const sharedAvatars = (
    globalThis as { __codexhostBuiltinRoleAvatarsV1?: Readonly<Record<string, string>> }
  ).__codexhostBuiltinRoleAvatarsV1;
  if (sharedAvatars?.[id]) return sharedAvatars[id];
  const rawBuiltinAvatars: unknown = __DESKTOP_BUILTIN_ROLE_AVATARS__;
  const builtinAvatars: Readonly<Record<string, string>> =
    typeof rawBuiltinAvatars === "object" && rawBuiltinAvatars !== null
      ? (rawBuiltinAvatars as Readonly<Record<string, string>>)
      : {};
  return builtinAvatars[id] ?? "";
}

export function resolveBuiltinGroupAvatarUrl(avatar: string): string {
  if (!avatar.startsWith("builtin:")) return "";
  const id = avatar.slice("builtin:".length);
  const sharedAvatars = (
    globalThis as { __codexhostBuiltinGroupAvatarsV1?: Readonly<Record<string, string>> }
  ).__codexhostBuiltinGroupAvatarsV1;
  if (sharedAvatars?.[id]) return sharedAvatars[id];
  const rawBuiltinAvatars: unknown =
    typeof __DESKTOP_BUILTIN_GROUP_AVATARS__ === "undefined"
      ? undefined
      : __DESKTOP_BUILTIN_GROUP_AVATARS__;
  const builtinAvatars: Readonly<Record<string, string>> =
    typeof rawBuiltinAvatars === "object" && rawBuiltinAvatars !== null
      ? (rawBuiltinAvatars as Readonly<Record<string, string>>)
      : {};
  return builtinAvatars[id] ?? "";
}

export function createDesktopStores(
  adapter: DesktopSurfacesAdapter,
  options: { readonly enablePolling: boolean; readonly isGroupPanelActive?: () => boolean },
): DesktopStores {
  setGroupRpcTransport((method, args) => adapter.rpc(method, args));
  const workspaceDrawer = createWorkspaceDrawerController({
    list: (params) => adapter.rpc(GROUPS_LIST_WORKSPACE_FILES_METHOD, params),
    read: (params) => adapter.rpc(GROUPS_READ_WORKSPACE_FILE_METHOD, params),
  });
  setGroupAttachmentsEnabled(true);
  setRoleAvatarUploadEnabled(false);

  const rawCodexIcon: unknown = __DESKTOP_CODEX_ICON_DATA_URL__;
  const codexDefaultIcon =
    typeof rawCodexIcon === "string" && rawCodexIcon.length > 0 ? rawCodexIcon : undefined;

  setRoleAvatarUrlResolver((avatar) => resolveBuiltinRoleAvatarUrl(avatar));
  setGroupAvatarUrlResolver((avatar) => resolveBuiltinGroupAvatarUrl(avatar));

  type StoredHarnessIcon = {
    readonly iconDataUrl?: string | undefined;
    readonly iconStyle?: HarnessPluginDescriptor["iconStyle"] | undefined;
  };
  const pluginIconsByHarness = new Map<string, StoredHarnessIcon>();
  const catalogIconsByHarness = new Map<string, StoredHarnessIcon>();
  const populateHarnessIconMap = (
    target: Map<string, StoredHarnessIcon>,
    items: readonly DesktopHarnessIcon[],
  ): void => {
    target.clear();
    for (const item of items) {
      if (item.iconDataUrl || item.iconStyle !== undefined) {
        target.set(item.id, {
          ...(item.iconDataUrl !== undefined ? { iconDataUrl: item.iconDataUrl } : {}),
          ...(item.iconStyle !== undefined ? { iconStyle: item.iconStyle } : {}),
        });
      }
    }
  };
  const syncPluginIcons = (): void => {
    populateHarnessIconMap(pluginIconsByHarness, adapter.getHarnessIcons?.() ?? []);
    notifyHarnessIconSourcesChanged();
  };
  populateHarnessIconMap(pluginIconsByHarness, adapter.getHarnessIcons?.() ?? []);
  setHarnessIconSourceResolver((harnessId) => {
    const entry = pluginIconsByHarness.get(harnessId) ?? catalogIconsByHarness.get(harnessId);
    if (entry !== undefined) {
      return {
        src: entry.iconDataUrl ?? "",
        presentationUrl: "",
        ...(entry.iconStyle !== undefined ? { presentation: entry.iconStyle } : {}),
      };
    }
    if (harnessId === "codex" && codexDefaultIcon) {
      return { src: codexDefaultIcon, presentationUrl: "" };
    }
    return undefined;
  });
  const unsubscribeHarnessIcons = adapter.subscribeHarnessIcons?.(syncPluginIcons) ?? (() => {});

  const sessionsList = createSnapshotStore<SessionListState>(buildSessionSnapshots([]).list);
  const sessionStatus = createSnapshotStore<SessionStatusSnapshot>(
    new Map() as unknown as SessionStatusSnapshot,
  );
  const workspacesList = createSnapshotStore<WorkspaceSnapshot>(
    buildWorkspaceSnapshot(adapter.getWorkspaceRoots(), []),
  );
  const rolesStore = createSnapshotStore<RolesPageStoreState>({
    roles: [],
    status: "idle",
    error: null,
  });
  const CODEX_FALLBACK_OPTION: DesktopHarnessOption = {
    id: "codex",
    name: "Codex",
    installed: true,
    models: [],
  };
  const harnessCatalog = createSnapshotStore<RolesPageCatalogState>({
    value: buildModelCatalog([CODEX_FALLBACK_OPTION]),
    status: "loading",
    error: null,
  });

  let groupPanelActive = options.isGroupPanelActive?.() ?? false;
  const groupStore = new GroupStore({
    selectGroupPanel: () => {
      const activeId = groupStore.store.getSnapshot().activeRoomId;
      if (activeId) adapter.onOpenGroup?.(activeId);
    },
    closeGroupPanelIfActive: () => {
      adapter.onClose?.();
    },
    openNativeThread: (threadId) => {
      const snap = groupStore.store.getSnapshot();
      const origin = snap.rooms.find((r) => r.roomId === snap.returnToGroupRoomId);
      const returnTarget =
        origin !== undefined && snap.returnToGroupThreadId === threadId
          ? { roomId: origin.roomId, title: origin.title, threadId }
          : undefined;
      void adapter.openNativeThread(threadId, returnTarget).catch((error: unknown) => {
        if (error instanceof Error && error.name === "AbortError") return;
        const state = groupStore.store.getSnapshot();
        if (
          state.returnToGroupThreadId === threadId &&
          state.returnToGroupRoomId === returnTarget?.roomId
        ) {
          groupStore.clearReturnToGroup();
        }
        console.warn("Could not open the Group Chat Thread in Codex Desktop", {
          threadId,
          roomId: returnTarget?.roomId,
          error,
        });
      });
    },
    isGroupPanelActive: () => groupPanelActive,
    markMemberSessionsRead: () => undefined,
    onShowInSidebarChange: (visible) => {
      void adapter.setShowGroupsInSidebar?.(visible).catch(() => undefined);
    },
  });
  const setGroupPanelActive = (active: boolean): void => {
    if (groupPanelActive === active) return;
    groupPanelActive = active;
    groupStore.handleGroupPanelActive(active);
    if (active) {
      void refreshRoomInteractions();
    } else if (interactiveSurfaceCount === 0) {
      clearRoomInteractions();
    }
  };
  if (typeof adapter.showGroupsInSidebar === "boolean") {
    groupStore.setShowInSidebar(adapter.showGroupsInSidebar, { fromSync: true });
  }
  const unsubShowGroups =
    adapter.subscribeShowGroupsInSidebar?.((visible) => {
      groupStore.setShowInSidebar(visible, { fromSync: true });
    }) ?? (() => {});

  let disposed = false;
  let rolesRefreshSeq = 0;

  const applyRoles = (roles: readonly AgentRole[]): readonly AgentRole[] => {
    publishRoleAvatars(roles);
    rolesStore.set({ roles, status: "ready", error: null });
    return roles;
  };

  const refreshRoles = async (): Promise<readonly AgentRole[]> => {
    const requestSeq = ++rolesRefreshSeq;
    const current = rolesStore.getSnapshot();
    if (current.status !== "ready" || current.error !== null) {
      rolesStore.set({
        ...current,
        status: current.status === "ready" ? "ready" : "loading",
        error: null,
      });
    }
    try {
      const result = await adapter.rpc<RolesListResult>(ROLES_LIST_METHOD, {
        locale: adapter.locale,
      });
      if (disposed || requestSeq !== rolesRefreshSeq) {
        return rolesStore.getSnapshot().roles;
      }
      return applyRoles(result.roles);
    } catch (error: unknown) {
      if (disposed || requestSeq !== rolesRefreshSeq) {
        throw error;
      }
      rolesStore.set({
        roles: rolesStore.getSnapshot().roles,
        status: "error",
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  };

  const loadRoles = async (): Promise<readonly AgentRole[]> => {
    const snap = rolesStore.getSnapshot();
    if (snap.status === "ready") return snap.roles;
    return refreshRoles();
  };

  const loadRoleCatalog = async (refresh?: boolean): Promise<RolesCatalogResult> =>
    adapter.rpc<RolesCatalogResult>(ROLES_CATALOG_METHOD, refresh ? { refresh: true } : {});

  const likeRoleCatalog = async (slug: string): Promise<RolesLikeResult> =>
    adapter.rpc<RolesLikeResult>(ROLES_LIKE_METHOD, { slug });

  const saveRole = async (input: SaveAgentRoleInput): Promise<AgentRole> => {
    const result = await adapter.rpc<{ role: AgentRole }>(
      ROLES_SAVE_METHOD,
      input as unknown as Record<string, unknown>,
    );
    await refreshRoles().catch(() => undefined);
    adapter.onRolesUpdated?.();
    return result.role;
  };

  const deleteRole = async (slug: string): Promise<void> => {
    await adapter.rpc(ROLES_DELETE_METHOD, { slug });
    await refreshRoles().catch(() => undefined);
    adapter.onRolesUpdated?.();
  };

  const ACTIVE_POLL_INTERVAL_MS = 5_000;
  const SIDEBAR_IDLE_POLL_INTERVAL_MS = 15_000;

  let interactiveSurfaceCount = 0;
  let inFlightThreadRefresh: Promise<void> | null = null;
  let pollTimer: number | null = null;
  let latestThreads: readonly DesktopThreadSummary[] = [];
  let threadRefreshVersion = 0;
  let interactionsRoomId: string | null = null;
  let interactionsLoadedRoomId: string | null = null;
  let interactionsByThread = new Map<string, PendingQuestionLike>();
  let interactionsUnsupported = false;
  let interactionsRequestSeq = 0;
  let inFlightInteractions: { readonly roomId: string; readonly promise: Promise<void> } | null =
    null;

  const isInteractionsActive = (): boolean => groupPanelActive || interactiveSurfaceCount > 0;

  const currentInteractionRoomId = (): string | null =>
    isInteractionsActive() ? groupStore.store.getSnapshot().activeRoomId : null;

  const authoritativeStubSuppression = ():
    ReadonlyMap<string, DesktopStubSuppressionMode> | undefined => {
    if (interactionsUnsupported || interactionsLoadedRoomId === null) return undefined;
    const snap = groupStore.store.getSnapshot();
    if (snap.activeRoomId !== interactionsLoadedRoomId) return undefined;
    const room = snap.rooms.find((item) => item.roomId === interactionsLoadedRoomId);
    if (room === undefined) return undefined;
    const modes = new Map<string, DesktopStubSuppressionMode>();
    for (const member of room.members) {
      if (
        member.status === "removed" ||
        member.hostId !== undefined ||
        member.remote !== undefined
      ) {
        continue;
      }
      const mode: DesktopStubSuppressionMode =
        member.harnessId === "codex" ? "question-only" : "all";
      const existing = modes.get(member.threadId);
      if (existing === undefined || (existing === "all" && mode === "question-only")) {
        modes.set(member.threadId, mode);
      }
    }
    return modes;
  };

  const publishSessionSnapshots = (threads: readonly DesktopThreadSummary[]): void => {
    const { list, status } = buildSessionSnapshots(threads, {
      interactionsByThread: interactionsByThread.size > 0 ? interactionsByThread : undefined,
      authoritativeStubSuppression: authoritativeStubSuppression(),
    });
    sessionsList.set(list);
    sessionStatus.set(status);
    groupStore.reconcileSessionList(list);
  };

  const clearRoomInteractions = (republish = true): void => {
    interactionsRequestSeq += 1;
    inFlightInteractions = null;
    const hadState = interactionsByThread.size > 0 || interactionsLoadedRoomId !== null;
    interactionsRoomId = null;
    interactionsLoadedRoomId = null;
    interactionsByThread = new Map();
    if (republish && hadState && !disposed) {
      publishSessionSnapshots(latestThreads);
    }
  };

  const refreshRoomInteractions = (force = false): Promise<void> => {
    if (disposed || interactionsUnsupported) return Promise.resolve();
    const roomId = currentInteractionRoomId();
    if (roomId === null) {
      clearRoomInteractions();
      return Promise.resolve();
    }
    if (!force && inFlightInteractions !== null && inFlightInteractions.roomId === roomId) {
      return inFlightInteractions.promise;
    }
    if (interactionsRoomId !== null && interactionsRoomId !== roomId) {
      interactionsByThread = new Map();
      interactionsLoadedRoomId = null;
      publishSessionSnapshots(latestThreads);
    }
    interactionsRoomId = roomId;
    const requestSeq = ++interactionsRequestSeq;
    const work = (async (): Promise<void> => {
      let result: GroupsListInteractionsResult | undefined;
      try {
        result = await adapter.rpc<GroupsListInteractionsResult>(GROUPS_LIST_INTERACTIONS_METHOD, {
          roomId,
        });
      } catch (error: unknown) {
        if (disposed || requestSeq !== interactionsRequestSeq) return;
        if (isUnsupportedGroupInteractionsError(error)) {
          interactionsUnsupported = true;
          clearRoomInteractions();
        }
        return;
      }
      if (
        disposed ||
        requestSeq !== interactionsRequestSeq ||
        currentInteractionRoomId() !== roomId
      ) {
        return;
      }
      if (!result || !Array.isArray(result.interactions)) return;

      const nextByThread = new Map<string, PendingQuestionLike>();
      for (const entry of result.interactions) {
        if (nextByThread.has(entry.threadId)) continue;
        const pendingKey = desktopInteractionKey(entry);
        nextByThread.set(
          entry.threadId,
          toDesktopPendingInteraction(entry, async (encodedResult) => {
            const startedThreadVersion = threadRefreshVersion;
            await adapter.rpc<GroupsRespondInteractionResult>(GROUPS_RESPOND_INTERACTION_METHOD, {
              roomId,
              memberId: entry.memberId,
              requestId: entry.interaction.requestId,
              epoch: entry.epoch,
              result: encodedResult,
            });
            if (disposed) return;
            interactionsRequestSeq += 1;
            inFlightInteractions = null;
            const stillCurrent = interactionsByThread.get(entry.threadId)?.key === pendingKey;
            if (stillCurrent) {
              const updated = new Map(interactionsByThread);
              updated.delete(entry.threadId);
              interactionsByThread = updated;
            }
            if (stillCurrent && threadRefreshVersion === startedThreadVersion) {
              latestThreads = latestThreads.map((thread) =>
                thread.id === entry.threadId &&
                thread.pendingInteractionKind === entry.interaction.kind
                  ? { ...thread, pendingInteractionKind: undefined }
                  : thread,
              );
            }
            publishSessionSnapshots(latestThreads);
            void refreshRoomInteractions(true);
            void refreshThreadsAndWorkspaces();
          }),
        );
      }
      interactionsRoomId = roomId;
      interactionsLoadedRoomId = roomId;
      interactionsByThread = nextByThread;
      publishSessionSnapshots(latestThreads);
    })().finally(() => {
      if (inFlightInteractions?.promise === work) inFlightInteractions = null;
    });
    inFlightInteractions = { roomId, promise: work };
    return work;
  };

  const refreshThreadsAndWorkspaces = (): Promise<void> => {
    if (disposed) return Promise.resolve();
    if (inFlightThreadRefresh) return inFlightThreadRefresh;
    const work = (async (): Promise<void> => {
      try {
        const threads = await adapter.listThreads();
        if (disposed) return;
        threadRefreshVersion += 1;
        latestThreads = threads;
        publishSessionSnapshots(threads);
        workspacesList.set(buildWorkspaceSnapshot(adapter.getWorkspaceRoots(), threads));
      } catch {
        // Keep prior snapshot when thread/list is momentarily busy.
      }
      if (!disposed && currentInteractionRoomId() !== null) {
        void refreshRoomInteractions();
      }
    })().finally(() => {
      if (inFlightThreadRefresh === work) inFlightThreadRefresh = null;
    });
    inFlightThreadRefresh = work;
    return work;
  };

  let harnessCatalogSurfaceCount = 0;
  let unsubscribeHarnessCatalog: (() => void) | null = null;
  let harnessCatalogRequest: Promise<readonly DesktopHarnessOption[]> | undefined;
  const publishHarnessCatalog = (
    harnesses: readonly DesktopHarnessOption[],
    status: "loading" | "ready",
  ): void => {
    populateHarnessIconMap(catalogIconsByHarness, harnesses);
    notifyHarnessIconSourcesChanged();
    harnessCatalog.set({ value: buildModelCatalog(harnesses), status, error: null });
  };
  const refreshHarnesses = async (
    request: Promise<readonly DesktopHarnessOption[]>,
  ): Promise<void> => {
    harnessCatalogRequest = request;
    harnessCatalog.set({ ...harnessCatalog.getSnapshot(), status: "loading", error: null });
    try {
      const harnesses = await request;
      if (disposed || harnessCatalogRequest !== request) return;
      publishHarnessCatalog(harnesses, "ready");
    } catch (error: unknown) {
      if (disposed || harnessCatalogRequest !== request) return;
      harnessCatalog.set({
        value: harnessCatalog.getSnapshot().value,
        status: "error",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  const harnessCatalogListener = {
    onRequest(request: Promise<readonly DesktopHarnessOption[]>) {
      void refreshHarnesses(request);
    },
    onProgress(
      request: Promise<readonly DesktopHarnessOption[]>,
      harnesses: readonly DesktopHarnessOption[],
    ) {
      if (disposed || harnessCatalogRequest !== request) return;
      publishHarnessCatalog(harnesses, "loading");
    },
    onReset() {
      if (disposed) return;
      harnessCatalogRequest = undefined;
      publishHarnessCatalog([CODEX_FALLBACK_OPTION], "loading");
    },
  };
  const refreshHarnessCatalogSubscription = (): void => {
    if (disposed) return;
    unsubscribeHarnessCatalog?.();
    unsubscribeHarnessCatalog = adapter.subscribeHarnessCatalog(harnessCatalogListener);
  };
  const retainHarnessCatalog = (): (() => void) => {
    if (disposed) return () => {};
    harnessCatalogSurfaceCount += 1;
    if (harnessCatalogSurfaceCount === 1) {
      refreshHarnessCatalogSubscription();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      harnessCatalogSurfaceCount = Math.max(0, harnessCatalogSurfaceCount - 1);
      if (harnessCatalogSurfaceCount === 0) {
        unsubscribeHarnessCatalog?.();
        unsubscribeHarnessCatalog = null;
      }
    };
  };

  let prevModalOpen = false;
  let prevCreateModalOpen = false;
  const unsubModalWatch = groupStore.store.subscribe(() => {
    const snap = groupStore.store.getSnapshot();
    const modalOpen =
      snap.createModalOpen || snap.renameRoomId !== null || snap.deleteRoomId !== null;
    const wasRetained = harnessCatalogSurfaceCount > 0;
    if (modalOpen && !prevModalOpen) {
      adapter.onOpenGroupModal?.();
    }
    if (snap.createModalOpen && !prevCreateModalOpen && wasRetained) {
      refreshHarnessCatalogSubscription();
    }
    prevModalOpen = modalOpen;
    prevCreateModalOpen = snap.createModalOpen;
  });

  const desiredPollIntervalMs = (): number | null => {
    if (!options.enablePolling || disposed) return null;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return null;
    const snap = groupStore.store.getSnapshot();
    const hasOpenModal =
      snap.createModalOpen || snap.renameRoomId !== null || snap.deleteRoomId !== null;
    if (interactiveSurfaceCount > 0 || hasOpenModal) {
      return ACTIVE_POLL_INTERVAL_MS;
    }
    if (snap.showInSidebar && snap.rooms.length > 0) {
      return SIDEBAR_IDLE_POLL_INTERVAL_MS;
    }
    return null;
  };

  const clearPollTimer = (): void => {
    if (pollTimer !== null) {
      window.clearTimeout(pollTimer);
      pollTimer = null;
    }
  };

  let scheduledIntervalMs: number | null = null;
  const reschedulePoll = (): void => {
    const nextInterval = desiredPollIntervalMs();
    if (nextInterval === null) {
      clearPollTimer();
      scheduledIntervalMs = null;
      return;
    }
    if (pollTimer !== null && scheduledIntervalMs === nextInterval) return;
    clearPollTimer();
    scheduledIntervalMs = nextInterval;
    pollTimer = window.setTimeout(() => {
      pollTimer = null;
      scheduledIntervalMs = null;
      if (disposed) return;
      void refreshThreadsAndWorkspaces().finally(() => {
        reschedulePoll();
      });
    }, nextInterval);
  };

  let hadRooms = groupStore.store.getSnapshot().rooms.length > 0;
  let prevActiveRoomId = groupStore.store.getSnapshot().activeRoomId;
  const unsubPollState = groupStore.store.subscribe(() => {
    const snap = groupStore.store.getSnapshot();
    const hasRooms = snap.rooms.length > 0;
    if (!hadRooms && hasRooms && snap.showInSidebar) {
      void refreshThreadsAndWorkspaces();
    }
    hadRooms = hasRooms;
    if (snap.activeRoomId !== prevActiveRoomId) {
      prevActiveRoomId = snap.activeRoomId;
      if (isInteractionsActive()) {
        void refreshRoomInteractions();
      }
    }
    reschedulePoll();
  });
  const onVisibilityChange = (): void => {
    if (disposed) return;
    if (document.visibilityState === "visible" && desiredPollIntervalMs() !== null) {
      void refreshThreadsAndWorkspaces();
    }
    reschedulePoll();
  };
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  const unsubscribeGroups = adapter.subscribeGroupsChanged((event) => {
    if (disposed) return;
    groupStore.handleGroupsChanged(event.roomId);
    const snap = groupStore.store.getSnapshot();
    if (interactiveSurfaceCount > 0 || snap.rooms.length > 0) {
      void refreshThreadsAndWorkspaces();
    }
  });
  const unsubscribeRoles =
    adapter.subscribeRolesChanged?.(() => {
      if (!disposed) void refreshRoles().catch(() => undefined);
    }) ?? (() => {});
  const unsubscribeThreadTree =
    adapter.subscribeThreadTreeChanged?.(() => {
      if (disposed) return;
      const snap = groupStore.store.getSnapshot();
      if (interactiveSurfaceCount > 0 || snap.rooms.length > 0) {
        void refreshThreadsAndWorkspaces();
      }
    }) ?? (() => {});
  const unsubscribeLocale = adapter.subscribeLocale(() => {
    if (!disposed) void refreshRoles().catch(() => undefined);
  });

  const enterInteractiveSurface = (): (() => void) => {
    interactiveSurfaceCount += 1;
    void refreshThreadsAndWorkspaces();
    void refreshRoomInteractions();
    reschedulePoll();
    let exited = false;
    return () => {
      if (exited) return;
      exited = true;
      interactiveSurfaceCount = Math.max(0, interactiveSurfaceCount - 1);
      if (!isInteractionsActive()) {
        clearRoomInteractions();
      }
      reschedulePoll();
    };
  };

  const loadModelCatalog = async (): Promise<ModelCatalog> => {
    if (disposed) throw new Error("Desktop stores are disposed");
    const release = retainHarnessCatalog();
    const initial = harnessCatalog.getSnapshot();
    if (initial.status === "ready" && initial.value !== null) {
      release();
      return initial.value;
    }
    if (initial.status === "error") {
      refreshHarnessCatalogSubscription();
    }
    return new Promise<ModelCatalog>((resolve, reject) => {
      let settled = false;
      let unsubscribe: (() => void) | undefined;
      const finish = (cb: () => void): void => {
        if (settled) return;
        settled = true;
        unsubscribe?.();
        release();
        cb();
      };
      const check = (): void => {
        if (disposed) {
          finish(() => reject(new Error("Desktop stores are disposed")));
          return;
        }
        const current = harnessCatalog.getSnapshot();
        if (current.status === "ready" && current.value !== null) {
          finish(() => resolve(current.value!));
        } else if (current.status === "error") {
          finish(() => reject(new Error(current.error ?? "Could not load model catalog")));
        }
      };
      unsubscribe = harnessCatalog.subscribe(check);
      check();
    });
  };

  const handoffMember: DesktopStores["handoffMember"] =
    adapter.handoffThread === undefined
      ? undefined
      : async ({ roomId, member, targetHarnessId, targetModel, targetThinkingOptionId }) => {
          const result = await adapter.handoffThread!({
            sourceThreadId: member.threadId as HostThreadId,
            targetHarnessId: targetHarnessId as HarnessId,
            ...(targetModel === undefined ? {} : { targetModel }),
            ...(targetThinkingOptionId === undefined ? {} : { targetThinkingOptionId }),
            rebindGroupMembers: true,
            expectedGroupMember: {
              roomId,
              memberId: member.memberId,
            },
          });
          groupStore.handleThreadHandoff(
            member.threadId,
            result.threadId,
            result.reboundGroups,
            result.handoff.targetHarnessId,
          );
          void refreshThreadsAndWorkspaces().catch(() => undefined);
          const rebound = Boolean(
            result.reboundGroups?.some(
              (entry) => entry.roomId === roomId && entry.memberId === member.memberId,
            ),
          );
          const matchingFailure =
            result.groupRebindFailures?.find(
              (failure) => failure.roomId === roomId && failure.memberId === member.memberId,
            ) ??
            result.groupRebindFailures?.find((failure) => failure.roomId === roomId) ??
            result.groupRebindFailures?.[0];
          if (rebound && result.groupRebindFailures && result.groupRebindFailures.length > 0) {
            const otherFailures = result.groupRebindFailures.filter(
              (failure) => !(failure.roomId === roomId && failure.memberId === member.memberId),
            );
            if (otherFailures.length > 0) {
              const detail = otherFailures
                .map((failure) =>
                  failure.roomTitle ? `${failure.roomTitle}: ${failure.message}` : failure.message,
                )
                .join("; ");
              const noticeText = adapter.locale.trim().toLowerCase().startsWith("zh")
                ? `当前群席位已切换，但其他绑定该会话的群聊未能自动更新：${detail}`
                : `Updated this group seat, but other Group Chats bound to this session could not be updated automatically: ${detail}`;
              groupStore.showNotice(noticeText);
            }
          }
          return {
            targetSessionId: result.threadId,
            rebound,
            ...(matchingFailure !== undefined ? { rebindError: matchingFailure.message } : {}),
          };
        };

  const findActiveTurnId = (turns: unknown): string | undefined => {
    if (!Array.isArray(turns)) return undefined;
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      const turn = turns[index];
      if (!turn || typeof turn !== "object") continue;
      const record = turn as Record<string, unknown>;
      const id = typeof record.id === "string" && record.id.length > 0 ? record.id : undefined;
      const status = typeof record.status === "string" ? record.status : undefined;
      if (id !== undefined && (status === "inProgress" || status === "running")) {
        return id;
      }
    }
    return undefined;
  };

  const resolveActiveTurnId = async (
    threadId: string,
    expectedTurnId?: string,
  ): Promise<string | undefined> => {
    if (expectedTurnId !== undefined && expectedTurnId.trim().length > 0) {
      return expectedTurnId;
    }
    try {
      const readResult = await adapter.rpc<{ thread?: { turns?: unknown } }>("thread/read", {
        threadId,
        includeTurns: true,
      });
      const turnId = findActiveTurnId(readResult?.thread?.turns);
      if (turnId !== undefined) return turnId;
    } catch {
      // Paginated external Threads require `thread/turns/list` instead of `thread/read`.
    }
    try {
      const listResult = await adapter.rpc<{ data?: unknown; turns?: unknown }>(
        "thread/turns/list",
        { threadId, limit: 1 },
      );
      return findActiveTurnId(listResult?.data ?? listResult?.turns);
    } catch {
      return undefined;
    }
  };

  const stopMemberTurn = async ({
    threadId,
    expectedTurnId,
  }: GroupStopMemberTurnInput): Promise<boolean> => {
    if (disposed) return false;
    const turnId = await resolveActiveTurnId(threadId, expectedTurnId);
    if (turnId === undefined) return false;
    try {
      await adapter.rpc("turn/interrupt", { threadId, turnId });
      void refreshThreadsAndWorkspaces().catch(() => undefined);
      return true;
    } catch {
      return false;
    }
  };

  const openFile: GroupOpenFileHandler = async (rawPath, openOptions) => {
    if (disposed) throw new Error("Desktop stores are disposed");
    if (!isSafeGroupFilePath(rawPath)) {
      throw new Error("Unsupported file path.");
    }
    const snap = groupStore.store.getSnapshot();
    const room = snap.rooms.find((r) => r.roomId === snap.activeRoomId);
    if (room === undefined) {
      throw new Error("No active Group Chat room.");
    }
    if (room.remote !== undefined) {
      throw new Error("Opening Host files requires a local room.");
    }
    if (openOptions?.threadId !== undefined) {
      if (remoteSessionHostIdOf(openOptions.threadId) !== undefined) {
        throw new Error("Opening Host files requires a local member.");
      }
      const member = room.members.find((m) => m.threadId === openOptions.threadId);
      if (member !== undefined && memberRemoteHostIdOf(member, room) !== undefined) {
        throw new Error("Opening Host files requires a local member.");
      }
    }
    const sessionCwd =
      openOptions?.threadId !== undefined
        ? sessionsList.getSnapshot().byId[openOptions.threadId]?.cwd
        : undefined;
    const effectiveCwd = openOptions?.cwd ?? sessionCwd ?? room.defaultCwd;
    const absolutePath = resolveWorkspacePath(effectiveCwd, rawPath);
    if (!isSafeGroupFilePath(absolutePath) || !isAbsoluteWorkspacePath(absolutePath)) {
      throw new Error("Unsupported file path.");
    }
    const line =
      openOptions?.line !== undefined &&
      Number.isSafeInteger(openOptions.line) &&
      openOptions.line > 0
        ? openOptions.line
        : undefined;
    // Files below the room workspace preview in the right-side drawer; reveal, explicit
    // external-open and paths outside the workspace keep using the system application.
    const workspaceRelativePath = relativeWorkspacePath(room.defaultCwd, absolutePath);
    if (
      openOptions?.reveal !== true &&
      openOptions?.external !== true &&
      workspaceRelativePath !== undefined &&
      workspaceRelativePath !== ""
    ) {
      await workspaceDrawer.openPath(room.roomId, workspaceRelativePath);
      return;
    }
    await groupsApi.openLocalFile({
      roomId: room.roomId,
      path: absolutePath,
      mode: openOptions?.reveal === true ? "reveal" : "open",
      ...(line !== undefined ? { line } : {}),
    });
  };

  void loadRoles().catch(() => undefined);
  reschedulePoll();

  return {
    groupStore,
    sessionsList,
    sessionStatus,
    workspacesList,
    rolesStore,
    harnessCatalog,
    loadRoles,
    refreshRoles,
    loadRoleCatalog,
    likeRoleCatalog,
    saveRole,
    deleteRole,
    loadModelCatalog,
    ...(handoffMember !== undefined ? { handoffMember } : {}),
    openFile,
    workspaceDrawer,
    stopMemberTurn,
    setGroupPanelActive,
    refreshThreadsAndWorkspaces,
    enterInteractiveSurface,
    retainHarnessCatalog,
    dispose(): void {
      disposed = true;
      interactionsRequestSeq += 1;
      inFlightInteractions = null;
      interactionsByThread = new Map();
      interactionsRoomId = null;
      interactionsLoadedRoomId = null;
      clearPollTimer();
      scheduledIntervalMs = null;
      unsubPollState();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      unsubShowGroups();
      unsubModalWatch();
      unsubscribeGroups();
      unsubscribeRoles();
      unsubscribeThreadTree();
      unsubscribeLocale();
      unsubscribeHarnessIcons();
      unsubscribeHarnessCatalog?.();
      unsubscribeHarnessCatalog = null;
      harnessCatalogSurfaceCount = 0;
      groupStore.dispose();
      setGroupRpcTransport(undefined);
      setGroupAttachmentsEnabled(true);
      setRoleAvatarUploadEnabled(true);
      setRoleAvatarUrlResolver(undefined);
      setGroupAvatarUrlResolver(undefined);
      setHarnessIconSourceResolver(undefined);
    },
  };
}
