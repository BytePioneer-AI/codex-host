/** Lightweight observable store bridge feeding Web Group Chat & Roles UI from Codex Desktop Host IPC. */
import { createSnapshotStore, type SnapshotStore } from "@deepseek-ai/dsh-client-store";
import type {
  AgentRole,
  RolesCatalogResult,
  RolesLikeResult,
  RolesListResult,
  SaveAgentRoleInput,
} from "@codexhost/shared-contracts";
import {
  ROLES_CATALOG_METHOD,
  ROLES_DELETE_METHOD,
  ROLES_LIKE_METHOD,
  ROLES_LIST_METHOD,
  ROLES_SAVE_METHOD,
} from "@codexhost/shared-contracts";
import type { ModelCatalog, ModelProviderGroup } from "@deepseek-ai/dsh-api-remotes/client";
import type {
  SessionId,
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
  publishRoleAvatars,
  setHarnessIconSourceResolver,
  setRoleAvatarUrlResolver,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { workspaceTitleOf } from "@deepseek-ai/dsh-util-workspace-path";
import { setGroupAttachmentsEnabled, setGroupRpcTransport } from "../groups/api.ts";
import { GroupStore } from "../groups/store.ts";
import { setRoleAvatarUploadEnabled } from "../roles/api.ts";
import type { RolesPageCatalogState, RolesPageStoreState } from "../roles/RolesPage.tsx";
import type {
  DesktopHarnessOption,
  DesktopSurfacesAdapter,
  DesktopThreadSummary,
} from "./types.ts";

declare const __DESKTOP_BUILTIN_ROLE_AVATARS__: Readonly<Record<string, string>>;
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
  refreshHostSnapshots(): Promise<void>;
  dispose(): void;
}

function buildSessionSnapshots(threads: readonly DesktopThreadSummary[]): {
  readonly list: SessionListState;
  readonly status: SessionStatusSnapshot;
} {
  const ids: SessionId[] = [];
  const byId: Record<string, SessionSummary> = {};
  const statusMap = new Map<
    SessionId,
    { running: boolean; completed: boolean; pendingInteraction?: undefined }
  >();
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
      projectionValues: {},
    } as unknown as SessionSummary;
    if (thread.running) {
      statusMap.set(id, { running: true, completed: false });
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
    groups.push({
      id: item.id,
      name: item.name,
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
  const rawBuiltinAvatars: unknown = __DESKTOP_BUILTIN_ROLE_AVATARS__;
  const builtinAvatars: Readonly<Record<string, string>> =
    typeof rawBuiltinAvatars === "object" && rawBuiltinAvatars !== null
      ? (rawBuiltinAvatars as Readonly<Record<string, string>>)
      : {};
  if (avatar.startsWith("builtin:")) {
    return builtinAvatars[avatar.slice("builtin:".length)] ?? "";
  }
  return "";
}

export function createDesktopStores(
  adapter: DesktopSurfacesAdapter,
  options: { readonly enablePolling: boolean; readonly isGroupPanelActive?: () => boolean },
): DesktopStores {
  setGroupRpcTransport((method, args) => adapter.rpc(method, args));
  setGroupAttachmentsEnabled(false);
  setRoleAvatarUploadEnabled(false);

  const rawCodexIcon: unknown = __DESKTOP_CODEX_ICON_DATA_URL__;
  const codexDefaultIcon =
    typeof rawCodexIcon === "string" && rawCodexIcon.length > 0 ? rawCodexIcon : undefined;

  setRoleAvatarUrlResolver((avatar) => resolveBuiltinRoleAvatarUrl(avatar));

  const iconByHarness = new Map<string, string>();
  if (codexDefaultIcon) iconByHarness.set("codex", codexDefaultIcon);
  setHarnessIconSourceResolver((harnessId) => {
    const dataUrl = iconByHarness.get(harnessId);
    if (!dataUrl) return undefined;
    return { src: dataUrl, presentationUrl: "" };
  });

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
  const harnessCatalog = createSnapshotStore<RolesPageCatalogState>({
    value: buildModelCatalog([{ id: "codex", name: "Codex", installed: true, models: [] }]),
    status: "loading",
    error: null,
  });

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
      const activeRoom = snap.rooms.find((r) => r.roomId === snap.activeRoomId);
      const returnTarget =
        activeRoom !== undefined
          ? { roomId: activeRoom.roomId, title: activeRoom.title, threadId }
          : undefined;
      void adapter.openNativeThread(threadId, returnTarget);
    },
    isGroupPanelActive: () => options.isGroupPanelActive?.() ?? true,
    markMemberSessionsRead: () => undefined,
    onShowInSidebarChange: (visible) => {
      void adapter.setShowGroupsInSidebar?.(visible).catch(() => undefined);
    },
  });
  if (typeof adapter.showGroupsInSidebar === "boolean") {
    groupStore.setShowInSidebar(adapter.showGroupsInSidebar, { fromSync: true });
  }
  const unsubShowGroups =
    adapter.subscribeShowGroupsInSidebar?.((visible) => {
      groupStore.setShowInSidebar(visible, { fromSync: true });
    }) ?? (() => {});

  let prevModalOpen = false;
  const unsubModalWatch = groupStore.store.subscribe(() => {
    const snap = groupStore.store.getSnapshot();
    const modalOpen =
      snap.createModalOpen || snap.renameRoomId !== null || snap.deleteRoomId !== null;
    if (modalOpen && !prevModalOpen) {
      adapter.onOpenGroupModal?.();
    }
    prevModalOpen = modalOpen;
  });

  const applyRoles = (roles: readonly AgentRole[]): readonly AgentRole[] => {
    publishRoleAvatars(roles);
    rolesStore.set({ roles, status: "ready", error: null });
    return roles;
  };

  const refreshRoles = async (): Promise<readonly AgentRole[]> => {
    rolesStore.set({ ...rolesStore.getSnapshot(), status: "loading", error: null });
    try {
      const result = await adapter.rpc<RolesListResult>(ROLES_LIST_METHOD, {
        locale: adapter.locale,
      });
      return applyRoles(result.roles);
    } catch (error: unknown) {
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

  let disposed = false;
  const refreshThreadsAndWorkspaces = async (): Promise<void> => {
    try {
      const threads = await adapter.listThreads();
      if (disposed) return;
      const { list, status } = buildSessionSnapshots(threads);
      sessionsList.set(list);
      sessionStatus.set(status);
      workspacesList.set(buildWorkspaceSnapshot(adapter.getWorkspaceRoots(), threads));
    } catch {
      // Keep prior snapshot when thread/list is momentarily busy.
    }
  };

  const refreshHarnesses = async (): Promise<void> => {
    harnessCatalog.set({ ...harnessCatalog.getSnapshot(), status: "loading", error: null });
    try {
      const harnesses = await adapter.listHarnesses();
      if (disposed) return;
      iconByHarness.clear();
      if (codexDefaultIcon) iconByHarness.set("codex", codexDefaultIcon);
      for (const item of harnesses) {
        if (item.iconDataUrl) iconByHarness.set(item.id, item.iconDataUrl);
      }
      harnessCatalog.set({
        value: buildModelCatalog(harnesses),
        status: "ready",
        error: null,
      });
    } catch (error: unknown) {
      if (disposed) return;
      harnessCatalog.set({
        value: harnessCatalog.getSnapshot().value,
        status: "error",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const refreshHostSnapshots = async (): Promise<void> => {
    await Promise.all([
      refreshThreadsAndWorkspaces(),
      refreshHarnesses(),
      loadRoles().catch(() => undefined),
    ]);
  };

  const unsubscribeGroups = adapter.subscribeGroupsChanged((event) => {
    if (disposed) return;
    groupStore.handleGroupsChanged(event.roomId);
    void refreshThreadsAndWorkspaces();
  });
  const unsubscribeLocale = adapter.subscribeLocale(() => {
    if (!disposed) void refreshRoles().catch(() => undefined);
  });

  const pollTimer = options.enablePolling
    ? window.setInterval(() => {
        if (!disposed) void refreshThreadsAndWorkspaces();
      }, 2500)
    : null;

  void refreshHostSnapshots();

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
    refreshHostSnapshots,
    dispose(): void {
      disposed = true;
      if (pollTimer !== null) window.clearInterval(pollTimer);
      unsubShowGroups();
      unsubModalWatch();
      unsubscribeGroups();
      unsubscribeLocale();
      setGroupRpcTransport(undefined);
      setGroupAttachmentsEnabled(true);
      setRoleAvatarUploadEnabled(true);
      setRoleAvatarUrlResolver(undefined);
      setHarnessIconSourceResolver(undefined);
    },
  };
}
