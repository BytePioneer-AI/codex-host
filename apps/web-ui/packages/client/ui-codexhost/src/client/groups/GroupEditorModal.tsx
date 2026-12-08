/** Create Group Chat & Add Members modal with flat metadata strip and two-column member picker. */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  DEFAULT_GROUP_MAX_AGENT_HOPS,
  harnessThinkingOptionIdSchema,
  isKnownHarnessDefaultModel,
  localizeHarnessPresentation,
  resolveRemotePeerColor,
  selectionKeyToRoleModel,
  type AgentRole,
  type GroupCreateMemberInput,
  type GroupRoom,
  type GroupRoomMode,
  type GroupUnmentionedPolicy,
  type HarnessPermissionModeId,
  type RoleAccentColor,
  type RoleAvatar as RoleAvatarRef,
} from "@codexhost/shared-contracts";
import type { ModelCatalog, ModelProviderGroup } from "@deepseek-ai/dsh-api-remotes/client";
import type { SessionId, SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { HostObservable, TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { workspaceTitleOf } from "@deepseek-ai/dsh-util-workspace-path";
import {
  Button,
  IconCheckOutlineRegular,
  IconCloseOutlineRegular,
  IconPlusOutlineRegular,
  IconSearchOutlineRegular,
  IconWarningOutlineRegular,
  Modal,
  PermissionIconFullAccessRegular,
  RoleBadgeGlyph,
  Switch,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { SelectField } from "../SelectField.tsx";
import { RoleHarnessIcon } from "../roles/RoleHarnessIcon.tsx";
import type { RolesPageCatalogState, RolesPageStoreState } from "../roles/RolesPage.tsx";
import { groupsApi } from "./api.ts";
import {
  isRemoteGroupPeerOffline,
  remoteSessionHostIdOf,
  resolveGroupEditorWorktreeState,
  type GroupEditorCwdInspection,
} from "./derive.ts";
import {
  findHighestPermissionModeId,
  isDangerousPermissionMode,
  reconcileDefaultHighestPermissionModes,
} from "./group-editor-permissions.ts";
import { PLAIN_HARNESS_ACCENT, resolveAccentHex, RoleBezelAvatar } from "./GroupAvatarStack.tsx";
import { useImeGuard } from "./ime-guard.ts";
import { useGroupMemberPermissionModes } from "./use-group-member-permission-modes.ts";
import css from "./GroupEditorModal.module.css";

type PickerTab = "roles" | "harnesses" | "existing";

interface DraftMember {
  readonly key: string;
  readonly kind: "role" | "harness" | "existing";
  readonly roleSlug?: string | undefined;
  readonly roleAvatar?: RoleAvatarRef | undefined;
  readonly roleAccent?: RoleAccentColor | undefined;
  readonly roleModelLabel?: string | undefined;
  readonly harnessId?: string | undefined;
  readonly harnessLabel?: string | undefined;
  readonly threadId?: string | undefined;
  readonly workspaceLabel?: string | undefined;
  readonly defaultName: string;
  readonly displayName: string;
  readonly model?: string | undefined;
  readonly thinkingOptionId?: string | undefined;
  readonly permissionModeId?: HarnessPermissionModeId | undefined;
  readonly permissionTouched?: boolean | undefined;
  readonly worktree: boolean;
}

export interface GroupEditorModalProps {
  readonly open: boolean;
  readonly mode: "create" | "add-member";
  readonly existingRoom?: GroupRoom | undefined;
  readonly rolesStore: HostObservable<RolesPageStoreState>;
  readonly loadRoles: () => Promise<readonly AgentRole[]>;
  readonly harnessCatalog: HostObservable<RolesPageCatalogState>;
  readonly workspacesList: HostObservable<WorkspaceSnapshot>;
  readonly sessionsList: HostObservable<SessionListState>;
  readonly searchSessions?:
    | ((
        query: string,
        signal: AbortSignal,
      ) => Promise<readonly { readonly sessionId: SessionId; readonly snippet: string }[]>)
    | undefined;
  readonly loadSessionSummary?: ((sessionId: SessionId) => Promise<void>) | undefined;
  readonly loadMoreSessions?: (() => Promise<void>) | undefined;
  readonly onCreateRoom?:
    | ((input: {
        title?: string;
        mode?: GroupRoomMode;
        defaultCwd?: string;
        unmentionedPolicy: GroupUnmentionedPolicy;
        allowAgentMentions: boolean;
        maxAgentHops: number;
        leaderMemberIndex?: number;
        members: GroupCreateMemberInput[];
      }) => Promise<unknown>)
    | undefined;
  readonly onAddMembers?:
    | ((
        entries: ReadonlyArray<{ readonly key: string; readonly input: GroupCreateMemberInput }>,
        onMemberAdded: (key: string) => void,
      ) => Promise<unknown>)
    | undefined;
  readonly onClose: () => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

function defaultLocalCwd(workspaces: WorkspaceSnapshot, sessions: SessionListState): string {
  const localWorkspaces = workspaces.items.filter(
    (item) => !item.remote && !String(item.workspaceId).startsWith("web-remote:") && item.path,
  );
  const activeSessionId = Object.values(sessions.byId).find(
    (item) => (item.retainedBy.mainView ?? 0) > 0,
  )?.id;
  const activeWorkspace =
    activeSessionId === undefined
      ? undefined
      : localWorkspaces.find((item) => item.sessionIds.includes(activeSessionId));
  return activeWorkspace?.path ?? localWorkspaces[0]?.path ?? "";
}

function harnessDisplayName(catalog: ModelCatalog | null, harnessId: string): string {
  return (
    catalog?.groups.find((g) => g.id === harnessId)?.name ??
    catalog?.failures?.find((f) => f.id === harnessId)?.name ??
    catalog?.notInstalled?.find((n) => n.id === harnessId)?.name ??
    harnessId
  );
}

function roleModelDisplayName(
  catalog: ModelCatalog | null,
  harnessId: string,
  model: string | undefined,
): string | undefined {
  const trimmed = model?.trim();
  if (!trimmed) return undefined;
  const group = catalog?.groups.find((g) => g.id === harnessId);
  const matched = group?.models.find(
    (m) => m.id === trimmed || selectionKeyToRoleModel(m.id) === trimmed,
  );
  return matched?.name ?? trimmed;
}

function resolveThinkingEfforts(group: ModelProviderGroup, chosenModel: string) {
  if (chosenModel.length > 0) {
    return group.models.find((m) => m.id === chosenModel)?.reasoning?.efforts ?? [];
  }
  return group.models.find((m) => (m.reasoning?.efforts.length ?? 0) > 0)?.reasoning?.efforts ?? [];
}

export function resolveHarnessDefaultModelLabel(group: ModelProviderGroup): string | undefined {
  if (!isKnownHarnessDefaultModel(group.id, group.defaultModelId)) return undefined;
  const explicitLabel = group.defaultModelLabel?.trim();
  if (explicitLabel) return explicitLabel;
  const matched = group.models.find((m) => m.id === group.defaultModelId);
  return matched?.name.trim() || group.defaultModelId?.trim() || undefined;
}

function nextUniqueDisplayName(
  baseName: string,
  existingDrafts: readonly DraftMember[],
  roomMemberNames: ReadonlySet<string>,
): string {
  const used = new Set<string>(roomMemberNames);
  for (const item of existingDrafts) {
    const normalized = (item.displayName.trim() || item.defaultName).toLowerCase();
    if (normalized.length > 0) used.add(normalized);
  }
  const trimmedBase = baseName.trim() || baseName;
  if (!used.has(trimmedBase.toLowerCase())) return trimmedBase;
  let seq = 2;
  while (used.has(`${trimmedBase} ${String(seq)}`.toLowerCase())) {
    seq += 1;
  }
  return `${trimmedBase} ${String(seq)}`;
}

let draftSeq = 0;

export function GroupEditorModal(props: GroupEditorModalProps): ReactNode {
  if (!props.open) return null;
  return <GroupEditorModalContent {...props} />;
}

function GroupEditorModalContent({
  open,
  mode,
  existingRoom,
  rolesStore,
  loadRoles,
  harnessCatalog,
  workspacesList,
  sessionsList,
  searchSessions,
  loadSessionSummary,
  loadMoreSessions,
  onCreateRoom,
  onAddMembers,
  onClose,
  t,
}: GroupEditorModalProps): ReactNode {
  const subscribeRoles = useCallback((fn: () => void) => rolesStore.subscribe(fn), [rolesStore]);
  const getRolesSnapshot = useCallback(() => rolesStore.getSnapshot(), [rolesStore]);
  const subscribeCatalog = useCallback(
    (fn: () => void) => harnessCatalog.subscribe(fn),
    [harnessCatalog],
  );
  const getCatalogSnapshot = useCallback(() => harnessCatalog.getSnapshot(), [harnessCatalog]);
  const subscribeWorkspaces = useCallback(
    (fn: () => void) => workspacesList.subscribe(fn),
    [workspacesList],
  );
  const getWorkspacesSnapshot = useCallback(() => workspacesList.getSnapshot(), [workspacesList]);
  const subscribeSessions = useCallback(
    (fn: () => void) => sessionsList.subscribe(fn),
    [sessionsList],
  );
  const getSessionsSnapshot = useCallback(() => sessionsList.getSnapshot(), [sessionsList]);

  const roleState = useSyncExternalStore(subscribeRoles, getRolesSnapshot, getRolesSnapshot);
  const catalogState = useSyncExternalStore(
    subscribeCatalog,
    getCatalogSnapshot,
    getCatalogSnapshot,
  );
  const workspacesSnapshot = useSyncExternalStore(
    subscribeWorkspaces,
    getWorkspacesSnapshot,
    getWorkspacesSnapshot,
  );
  const sessionsSnapshot = useSyncExternalStore(
    subscribeSessions,
    getSessionsSnapshot,
    getSessionsSnapshot,
  );

  const remoteHost = mode === "add-member" ? existingRoom?.remote : undefined;
  const isRemoteRoom = remoteHost !== undefined;
  const remoteHostId = remoteHost?.hostId;
  const remoteHostDisplayName = remoteHost?.displayName ?? "";
  const remotePeerOffline =
    isRemoteRoom && existingRoom !== undefined
      ? isRemoteGroupPeerOffline(existingRoom, workspacesSnapshot)
      : false;

  const [title, setTitle] = useState("");
  const [roomMode, setRoomMode] = useState<GroupRoomMode>("chat");
  const [defaultCwd, setDefaultCwd] = useState("");
  const [cwdInspection, setCwdInspection] = useState<GroupEditorCwdInspection>({
    status: "idle",
    isGitRepo: false,
    hasCommits: false,
    hasHeadCommit: false,
    autoInitGitSupported: !isRemoteRoom,
  });
  const [tab, setTab] = useState<PickerTab>("roles");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<DraftMember[]>([]);
  const [remoteCatalogState, setRemoteCatalogState] = useState<{
    readonly hostId: string | undefined;
    readonly status: "idle" | "loading" | "ready" | "error";
    readonly value: ModelCatalog | null;
    readonly error: string | null;
  }>({ hostId: undefined, status: "idle", value: null, error: null });
  const [remoteRolesState, setRemoteRolesState] = useState<{
    readonly hostId: string | undefined;
    readonly status: "idle" | "loading" | "ready";
    readonly roles: readonly AgentRole[];
  }>({ hostId: undefined, status: "idle", roles: [] });
  const [remoteCatalogReloadSeq, setRemoteCatalogReloadSeq] = useState(0);
  const effectiveCwd =
    (mode === "add-member" ? existingRoom?.defaultCwd : defaultCwd)?.trim() ?? "";
  const permissionHarnessIds = selected.flatMap(({ kind, harnessId }) =>
    kind !== "existing" && harnessId ? [harnessId] : [],
  );
  const { permissionModes, retryPermissions } = useGroupMemberPermissionModes(
    effectiveCwd,
    permissionHarnessIds,
    remoteHostId,
  );
  useEffect(() => {
    setSelected((prev) => {
      const next = reconcileDefaultHighestPermissionModes(prev, permissionModes);
      return next === prev ? prev : [...next];
    });
  }, [permissionModes]);
  const [leaderModeEnabled, setLeaderModeEnabled] = useState(false);
  const [leaderDraftKey, setLeaderDraftKey] = useState<string | null>(null);
  const leaderRadioGroupName = useId();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [existingVisibleLimit, setExistingVisibleLimit] = useState(60);
  const [loadingMoreExisting, setLoadingMoreExisting] = useState(false);
  const [remoteHits, setRemoteHits] = useState<{
    readonly query: string;
    readonly loading: boolean;
    readonly items: readonly { readonly sessionId: SessionId; readonly snippet: string }[];
  }>({ query: "", loading: false, items: [] });
  const requestedSummaryIdsRef = useRef(new Set<string>());
  const userTouchedWorkspaceRef = useRef(false);
  const userTouchedTabRef = useRef(false);
  const ime = useImeGuard(`${String(open)}:${mode}:${existingRoom?.roomId ?? ""}`);

  const localWorkspaces = useMemo(
    () =>
      workspacesSnapshot.items.filter(
        (item) => !item.remote && !String(item.workspaceId).startsWith("web-remote:") && item.path,
      ),
    [workspacesSnapshot.items],
  );

  // Reset form each time modal opens.
  useEffect(() => {
    if (!open) return;
    userTouchedTabRef.current = false;
    setRemoteCatalogReloadSeq(0);
    if (!isRemoteRoom) {
      void loadRoles().catch(() => undefined);
    }
    setTitle("");
    setRoomMode("chat");
    setDefaultCwd(
      mode === "add-member" && existingRoom
        ? existingRoom.defaultCwd
        : defaultLocalCwd(workspacesSnapshot, sessionsSnapshot),
    );
    setTab(isRemoteRoom ? "roles" : roleState.roles.length > 0 ? "roles" : "harnesses");
    setSearch("");
    setSelected([]);
    setLeaderModeEnabled(false);
    setLeaderDraftKey(null);
    setSubmitting(false);
    setError(null);
    setExistingVisibleLimit(60);
    setLoadingMoreExisting(false);
    setRemoteHits({ query: "", loading: false, items: [] });
    requestedSummaryIdsRef.current.clear();
    userTouchedWorkspaceRef.current = false;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally reset only on open transition
  }, [open, mode, existingRoom?.roomId, remoteHostId]);

  // Load target remote Peer's Harness & Model catalog when adding members to a remote room.
  useEffect(() => {
    if (!open || !isRemoteRoom || !remoteHostId) {
      setRemoteCatalogState({ hostId: undefined, status: "idle", value: null, error: null });
      return;
    }
    let cancelled = false;
    setRemoteCatalogState({ hostId: remoteHostId, status: "loading", value: null, error: null });
    void groupsApi
      .loadModelCatalog(remoteHostId, remoteCatalogReloadSeq > 0 ? { refresh: true } : undefined)
      .then((catalog) => {
        if (!cancelled) {
          setRemoteCatalogState({
            hostId: remoteHostId,
            status: "ready",
            value: catalog,
            error: null,
          });
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setRemoteCatalogState({
            hostId: remoteHostId,
            status: "error",
            value: null,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, isRemoteRoom, remoteHostId, remoteCatalogReloadSeq]);

  // Load target remote Peer's Roles list; degrade gracefully to empty when unsupported or unavailable.
  useEffect(() => {
    if (!open || !isRemoteRoom || !remoteHostId) {
      setRemoteRolesState({ hostId: undefined, status: "idle", roles: [] });
      return;
    }
    let cancelled = false;
    setRemoteRolesState({ hostId: remoteHostId, status: "loading", roles: [] });
    const locale =
      typeof document !== "undefined" ? document.documentElement.lang || undefined : undefined;
    void groupsApi
      .listRoles(remoteHostId, locale)
      .then((roles) => {
        if (cancelled) return;
        setRemoteRolesState({ hostId: remoteHostId, status: "ready", roles });
        if (roles.length === 0 && !userTouchedTabRef.current) {
          setTab("harnesses");
        }
      })
      .catch(() => {
        if (cancelled) return;
        setRemoteRolesState({ hostId: remoteHostId, status: "ready", roles: [] });
        if (!userTouchedTabRef.current) {
          setTab("harnesses");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, isRemoteRoom, remoteHostId]);

  // Fill default workspace if workspaces load slightly after open (unless the user already chose one).
  useEffect(() => {
    if (!open || mode !== "create" || defaultCwd !== "" || userTouchedWorkspaceRef.current) return;
    const candidate = defaultLocalCwd(workspacesSnapshot, sessionsSnapshot);
    if (candidate !== "") setDefaultCwd(candidate);
  }, [open, mode, defaultCwd, workspacesSnapshot, sessionsSnapshot]);

  useEffect(() => {
    if (!open || effectiveCwd === "") {
      setCwdInspection({
        status: "idle",
        isGitRepo: false,
        hasCommits: false,
        hasHeadCommit: false,
        autoInitGitSupported: !isRemoteRoom,
      });
      return;
    }
    let cancelled = false;
    setCwdInspection({
      status: "loading",
      isGitRepo: false,
      hasCommits: false,
      hasHeadCommit: false,
      autoInitGitSupported: !isRemoteRoom,
    });
    void groupsApi
      .inspectCwd({
        cwd: effectiveCwd,
        ...(mode === "add-member" && existingRoom ? { roomId: existingRoom.roomId } : {}),
      })
      .then((result) => {
        if (!cancelled) {
          const hasCommits = result.hasCommits ?? result.isGitRepo;
          setCwdInspection({
            status: "ready",
            isGitRepo: result.isGitRepo,
            hasCommits,
            hasHeadCommit: result.hasHeadCommit ?? hasCommits,
            autoInitGitSupported: result.autoInitGitSupported ?? !isRemoteRoom,
          });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setCwdInspection({
            status: "error",
            isGitRepo: false,
            hasCommits: false,
            hasHeadCommit: false,
            autoInitGitSupported: !isRemoteRoom,
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, effectiveCwd, mode, existingRoom?.roomId, isRemoteRoom]);

  const hasWorktreeMember = selected.some((item) => item.kind !== "existing" && item.worktree);
  const worktreeState = useMemo(
    () =>
      resolveGroupEditorWorktreeState({
        effectiveCwd,
        hasWorktreeMember,
        inspection: cwdInspection,
      }),
    [effectiveCwd, hasWorktreeMember, cwdInspection],
  );
  const { canUseWorktree } = worktreeState;

  // Clear previously toggled worktree flags only when targeting a legacy remote host that cannot auto-init non-Git workspaces.
  useEffect(() => {
    if (canUseWorktree) return;
    setSelected((prev) =>
      prev.some((item) => item.worktree)
        ? prev.map((item) => (item.worktree ? { ...item, worktree: false } : item))
        : prev,
    );
  }, [canUseWorktree]);

  const existingThreadIds = useMemo(() => {
    const set = new Set<string>();
    if (existingRoom) {
      for (const member of existingRoom.members) {
        if (member.status !== "removed") set.add(member.threadId);
      }
    }
    return set;
  }, [existingRoom]);

  const existingMemberNames = useMemo(() => {
    const set = new Set<string>();
    if (existingRoom) {
      for (const member of existingRoom.members) {
        if (member.status !== "removed") {
          set.add(member.displayName.trim().toLowerCase());
        }
      }
    }
    return set;
  }, [existingRoom]);

  const effectiveCatalog: ModelCatalog | null = isRemoteRoom
    ? remoteCatalogState.hostId === remoteHostId
      ? remoteCatalogState.value
      : null
    : catalogState.value;

  const effectiveRoles: readonly AgentRole[] = isRemoteRoom
    ? remoteRolesState.hostId === remoteHostId
      ? remoteRolesState.roles
      : []
    : roleState.roles;

  const remoteRolesLoading =
    isRemoteRoom &&
    (remoteRolesState.hostId !== remoteHostId || remoteRolesState.status === "loading");
  const remoteHarnessesLoading =
    isRemoteRoom &&
    (remoteCatalogState.hostId !== remoteHostId || remoteCatalogState.status === "loading");
  const remoteHarnessesError =
    isRemoteRoom &&
    remoteCatalogState.hostId === remoteHostId &&
    remoteCatalogState.status === "error"
      ? remoteCatalogState.error
      : null;

  const harnesses: readonly ModelProviderGroup[] = effectiveCatalog?.groups ?? [];
  const harnessById = useMemo(() => {
    const map = new Map<string, ModelProviderGroup>();
    for (const group of harnesses) map.set(group.id, group);
    return map;
  }, [harnesses]);

  const query = search.trim().toLowerCase();

  const filteredRoles = useMemo(
    () =>
      effectiveRoles.filter((role) => {
        if (!query) return true;
        return (
          role.name.toLowerCase().includes(query) ||
          role.description.toLowerCase().includes(query) ||
          role.harnessId.toLowerCase().includes(query)
        );
      }),
    [effectiveRoles, query],
  );

  const filteredHarnesses = useMemo(
    () =>
      harnesses.filter((group) => {
        if (!query) return true;
        return group.name.toLowerCase().includes(query) || group.id.toLowerCase().includes(query);
      }),
    [harnesses, query],
  );

  useEffect(() => {
    const trimmed = search.trim();
    if (!open || tab !== "existing" || trimmed.length === 0 || !searchSessions) {
      setRemoteHits({ query: "", loading: false, items: [] });
      return;
    }
    const normalized = trimmed.toLowerCase();
    const controller = new AbortController();
    setRemoteHits({ query: normalized, loading: true, items: [] });
    const timer = window.setTimeout(() => {
      searchSessions(trimmed, controller.signal)
        .then((items) => {
          if (controller.signal.aborted) return;
          setRemoteHits({ query: normalized, loading: false, items });
          if (loadSessionSummary) {
            const byId = sessionsList.getSnapshot().byId;
            for (const hit of items) {
              const sid = String(hit.sessionId);
              if (isRemoteRoom) {
                if (remoteSessionHostIdOf(sid) !== remoteHostId) continue;
              } else if (sid.startsWith("web-remote:")) {
                continue;
              }
              if (byId[hit.sessionId] !== undefined || requestedSummaryIdsRef.current.has(sid)) {
                continue;
              }
              requestedSummaryIdsRef.current.add(sid);
              void loadSessionSummary(hit.sessionId).catch(() => undefined);
            }
          }
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setRemoteHits({ query: normalized, loading: false, items: [] });
        });
    }, 220);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    open,
    tab,
    search,
    searchSessions,
    loadSessionSummary,
    sessionsList,
    isRemoteRoom,
    remoteHostId,
  ]);

  const { existingThreads, hasMoreExisting, totalLocalExisting } = useMemo(() => {
    const targetWorkspaces = isRemoteRoom
      ? workspacesSnapshot.items.filter((item) => item.remote?.hostId === remoteHostId)
      : localWorkspaces;
    const workspaceNameBySession = new Map<string, string>();
    for (const ws of targetWorkspaces) {
      const label = ws.title || workspaceTitleOf(ws.path ?? "") || ws.path || "";
      for (const sid of ws.sessionIds) workspaceNameBySession.set(sid, label);
    }
    const archived = new Set(workspacesSnapshot.archivedSessionIds);
    const activeHits = query.length > 0 && remoteHits.query === query ? remoteHits.items : [];
    const snippetById = new Map<string, string>();
    for (const hit of activeHits) {
      if (!snippetById.has(hit.sessionId) && hit.snippet.trim().length > 0) {
        snippetById.set(hit.sessionId, hit.snippet.trim());
      }
    }

    const toRow = (id: SessionId) => {
      const summary = sessionsSnapshot.byId[id];
      if (!summary || summary.blank || archived.has(id)) return null;
      const sid = String(id);
      if (isRemoteRoom) {
        if (sid.startsWith("web-remote:draft-")) return null;
        const summaryHostId =
          summary.projectionValues?.remoteHost?.hostId ?? remoteSessionHostIdOf(sid);
        if (summaryHostId !== remoteHostId) return null;
      } else {
        if (summary.projectionValues?.remoteHost) return null;
        if (sid.startsWith("web-remote:")) return null;
      }
      const label = summary.displayTitle || sid;
      const wsName =
        workspaceNameBySession.get(id) ?? (summary.cwd ? workspaceTitleOf(summary.cwd) : "");
      const harness = summary.projectionValues?.harnessIdentity;
      const roleSnap = summary.projectionValues?.roleSnapshot ?? undefined;
      return {
        id,
        title: label,
        workspaceLabel: wsName,
        harnessId: harness?.id ?? "codex",
        harnessLabel: harness?.name ?? harnessDisplayName(effectiveCatalog, harness?.id ?? "codex"),
        roleSnapshot: roleSnap,
        updatedAt: summary.updatedAt,
        snippet: snippetById.get(id),
      };
    };

    const localMatched = sessionsSnapshot.ids
      .flatMap((id) => {
        const row = toRow(id);
        if (!row) return [];
        if (
          query &&
          !row.title.toLowerCase().includes(query) &&
          !row.workspaceLabel.toLowerCase().includes(query) &&
          !row.harnessLabel.toLowerCase().includes(query) &&
          !(row.roleSnapshot?.name.toLowerCase().includes(query) ?? false)
        ) {
          return [];
        }
        return [row];
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);

    if (query.length === 0) {
      return {
        existingThreads: localMatched.slice(0, existingVisibleLimit),
        totalLocalExisting: localMatched.length,
        hasMoreExisting:
          localMatched.length > existingVisibleLimit ||
          (sessionsSnapshot.hasMore === true && loadMoreSessions !== undefined),
      };
    }

    const seen = new Set<string>(localMatched.map((item) => item.id));
    const merged = [...localMatched];
    for (const hit of activeHits) {
      if (seen.has(hit.sessionId) || archived.has(hit.sessionId)) continue;
      const sid = String(hit.sessionId);
      if (isRemoteRoom) {
        if (remoteSessionHostIdOf(sid) !== remoteHostId) continue;
      } else if (sid.startsWith("web-remote:")) {
        continue;
      }
      const row = toRow(hit.sessionId);
      if (row) {
        seen.add(hit.sessionId);
        merged.push(row);
      } else if (sessionsSnapshot.byId[hit.sessionId] === undefined) {
        seen.add(hit.sessionId);
        merged.push({
          id: hit.sessionId,
          title: hit.snippet.trim() || sid,
          workspaceLabel: "",
          harnessId: "codex",
          harnessLabel: harnessDisplayName(effectiveCatalog, "codex"),
          roleSnapshot: undefined,
          updatedAt: 0,
          snippet: hit.snippet.trim() || undefined,
        });
      }
    }
    return {
      existingThreads: merged,
      totalLocalExisting: localMatched.length,
      hasMoreExisting: false,
    };
  }, [
    isRemoteRoom,
    remoteHostId,
    localWorkspaces,
    workspacesSnapshot.items,
    workspacesSnapshot.archivedSessionIds,
    sessionsSnapshot.ids,
    sessionsSnapshot.byId,
    sessionsSnapshot.hasMore,
    effectiveCatalog,
    query,
    remoteHits,
    existingVisibleLimit,
    loadMoreSessions,
  ]);

  const handleLoadMoreExisting = async (): Promise<void> => {
    if (loadingMoreExisting) return;
    if (existingVisibleLimit < totalLocalExisting) {
      setExistingVisibleLimit((n) => n + 60);
      return;
    }
    if (!loadMoreSessions || !sessionsSnapshot.hasMore) return;
    setLoadingMoreExisting(true);
    try {
      await loadMoreSessions();
      setExistingVisibleLimit((n) => n + 60);
    } finally {
      setLoadingMoreExisting(false);
    }
  };

  const roleCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of selected) {
      if (item.kind === "role" && item.roleSlug) {
        map.set(item.roleSlug, (map.get(item.roleSlug) ?? 0) + 1);
      }
    }
    return map;
  }, [selected]);

  const harnessCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of selected) {
      if (item.kind === "harness" && item.harnessId) {
        map.set(item.harnessId, (map.get(item.harnessId) ?? 0) + 1);
      }
    }
    return map;
  }, [selected]);

  const selectedThreadIds = useMemo(
    () =>
      new Set(selected.filter((s) => s.kind === "existing" && s.threadId).map((s) => s.threadId!)),
    [selected],
  );

  const addRoleMember = (role: AgentRole): void => {
    setError(null);
    const highestPermissionModeId = findHighestPermissionModeId(
      permissionModes.get(role.harnessId),
    );
    setSelected((prev) => {
      const displayName = nextUniqueDisplayName(role.name, prev, existingMemberNames);
      return [
        ...prev,
        {
          key: `draft-${String(++draftSeq)}`,
          kind: "role",
          roleSlug: role.slug,
          roleAvatar: role.avatar,
          roleAccent: role.accentColor,
          roleModelLabel: roleModelDisplayName(effectiveCatalog, role.harnessId, role.model),
          harnessId: role.harnessId,
          harnessLabel: harnessDisplayName(effectiveCatalog, role.harnessId),
          defaultName: displayName,
          displayName,
          ...(highestPermissionModeId ? { permissionModeId: highestPermissionModeId } : {}),
          worktree: false,
        },
      ];
    });
  };

  const addHarnessMember = (group: ModelProviderGroup): void => {
    setError(null);
    const highestPermissionModeId = findHighestPermissionModeId(permissionModes.get(group.id));
    setSelected((prev) => {
      const displayName = nextUniqueDisplayName(group.name, prev, existingMemberNames);
      return [
        ...prev,
        {
          key: `draft-${String(++draftSeq)}`,
          kind: "harness",
          harnessId: group.id,
          harnessLabel: group.name,
          defaultName: displayName,
          displayName,
          ...(highestPermissionModeId ? { permissionModeId: highestPermissionModeId } : {}),
          worktree: false,
        },
      ];
    });
  };

  const toggleExistingThread = (thread: (typeof existingThreads)[number]): void => {
    setError(null);
    if (existingThreadIds.has(thread.id)) return;
    if (selectedThreadIds.has(thread.id)) {
      setSelected((prev) => prev.filter((item) => item.threadId !== thread.id));
      return;
    }
    const baseName = thread.roleSnapshot?.name ?? thread.title;
    setSelected((prev) => {
      const displayName = nextUniqueDisplayName(baseName, prev, existingMemberNames);
      return [
        ...prev,
        {
          key: `draft-${String(++draftSeq)}`,
          kind: "existing",
          threadId: thread.id,
          harnessId: thread.harnessId,
          harnessLabel: thread.harnessLabel,
          workspaceLabel: thread.workspaceLabel || undefined,
          roleAvatar: thread.roleSnapshot?.avatar,
          roleAccent: thread.roleSnapshot?.accentColor,
          defaultName: displayName,
          displayName,
          worktree: false,
        },
      ];
    });
  };

  const updateDraft = (key: string, patch: Partial<DraftMember>): void => {
    setSelected((prev) => prev.map((item) => (item.key === key ? { ...item, ...patch } : item)));
  };

  const updateHarnessModel = (key: string, group: ModelProviderGroup, nextModel: string): void => {
    const nextEfforts = resolveThinkingEfforts(group, nextModel);
    setSelected((prev) =>
      prev.map((item) => {
        if (item.key !== key) return item;
        const currentThinking = item.thinkingOptionId ?? "";
        const keepThinking =
          currentThinking.length > 0 && nextEfforts.some((effort) => effort.id === currentThinking);
        return {
          ...item,
          model: nextModel.length > 0 ? nextModel : undefined,
          thinkingOptionId: keepThinking ? currentThinking : undefined,
        };
      }),
    );
  };

  const removeDraft = (key: string): void => {
    setSelected((prev) => prev.filter((item) => item.key !== key));
  };

  // Omit `handle` so the backend auto-generates a unique internal handle automatically.
  const buildInputs = (): GroupCreateMemberInput[] =>
    selected.map((item): GroupCreateMemberInput => {
      const displayName = item.displayName.trim() || item.defaultName;
      if (item.kind === "role" && item.roleSlug !== undefined) {
        return {
          kind: "role",
          roleSlug: item.roleSlug,
          displayName,
          ...(item.permissionModeId ? { permissionModeId: item.permissionModeId } : {}),
          ...(canUseWorktree && item.worktree ? { worktree: true } : {}),
        };
      }
      if (item.kind === "existing" && item.threadId !== undefined) {
        return {
          kind: "existing",
          threadId: item.threadId,
          displayName,
        };
      }
      const trimmedModel = (item.model ?? "").trim();
      const group = item.harnessId ? harnessById.get(item.harnessId) : undefined;
      const validEfforts = group ? resolveThinkingEfforts(group, trimmedModel) : [];
      const rawThinking = (item.thinkingOptionId ?? "").trim();
      const trimmedThinking =
        rawThinking.length > 0 && validEfforts.some((effort) => effort.id === rawThinking)
          ? rawThinking
          : "";
      return {
        kind: "harness",
        harnessId: item.harnessId ?? "codex",
        displayName,
        ...(item.permissionModeId ? { permissionModeId: item.permissionModeId } : {}),
        ...(trimmedModel.length > 0 ? { model: selectionKeyToRoleModel(trimmedModel) } : {}),
        ...(trimmedThinking.length > 0
          ? { thinkingOptionId: harnessThinkingOptionIdSchema.parse(trimmedThinking) }
          : {}),
        ...(canUseWorktree && item.worktree ? { worktree: true } : {}),
      };
    });

  const effectiveLeaderModeEnabled = roomMode === "workbench" || leaderModeEnabled;

  const effectiveLeaderKey = useMemo(() => {
    if (mode !== "create" || !effectiveLeaderModeEnabled || selected.length === 0) return null;
    if (leaderDraftKey !== null && selected.some((item) => item.key === leaderDraftKey)) {
      return leaderDraftKey;
    }
    return selected[0]!.key;
  }, [mode, effectiveLeaderModeEnabled, leaderDraftKey, selected]);

  const effectiveLeaderDraft = useMemo(
    () =>
      effectiveLeaderKey === null
        ? undefined
        : selected.find((item) => item.key === effectiveLeaderKey),
    [effectiveLeaderKey, selected],
  );

  const handleSubmit = async (): Promise<void> => {
    if (submitting || remotePeerOffline) return;
    if (selected.length === 0) {
      setError(t("editor.membersRequired"));
      return;
    }

    const invalidMember = selected.find(
      ({ permissionModeId, harnessId }) =>
        permissionModeId !== undefined &&
        !permissionModes.get(harnessId ?? "")?.some(({ id }) => id === permissionModeId),
    );
    if (invalidMember) {
      setError(
        t("editor.permissionInvalid", {
          name: invalidMember.displayName.trim() || invalidMember.defaultName,
        }),
      );
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const memberInputs = buildInputs();
      if (mode === "create" && onCreateRoom) {
        const trimmedTitle = title.trim();
        const trimmedCwd = defaultCwd.trim();
        const leaderIndex =
          effectiveLeaderKey !== null
            ? selected.findIndex((item) => item.key === effectiveLeaderKey)
            : roomMode === "workbench" && selected.length > 0
              ? 0
              : -1;
        await onCreateRoom({
          ...(trimmedTitle.length > 0 ? { title: trimmedTitle } : {}),
          ...(roomMode === "workbench" ? { mode: "workbench" } : {}),
          ...(trimmedCwd.length > 0 ? { defaultCwd: trimmedCwd } : {}),
          unmentionedPolicy: "none",
          allowAgentMentions: true,
          maxAgentHops: DEFAULT_GROUP_MAX_AGENT_HOPS,
          ...(leaderIndex >= 0 ? { leaderMemberIndex: leaderIndex } : {}),
          members: memberInputs,
        });
      } else if (mode === "add-member" && onAddMembers) {
        const entries = selected.map((item, idx) => ({
          key: item.key,
          input: memberInputs[idx]!,
        }));
        await onAddMembers(entries, (addedKey) => {
          setSelected((prev) => prev.filter((item) => item.key !== addedKey));
        });
      }
      onClose();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(t("editor.submitFailed", { message: msg }));
    } finally {
      setSubmitting(false);
    }
  };

  const modalTitle = mode === "create" ? t("editor.createTitle") : t("editor.addTitle");
  const canSubmit = !submitting && selected.length > 0 && !remotePeerOffline;
  const worktreeNotice = useMemo(() => {
    switch (worktreeState.noticeKind) {
      case "projectless":
        return { text: t("editor.worktreeAutoInitProjectless"), warning: false };
      case "checking":
        return { text: t("editor.worktreeAutoInitChecking"), warning: false };
      case "check-failed":
        return { text: t("editor.worktreeAutoInitCheckFailed"), warning: false };
      case "no-git":
        return { text: t("editor.worktreeAutoInitNoGit"), warning: false };
      case "no-commits":
        return { text: t("editor.worktreeAutoInitNoCommits"), warning: false };
      case "head-unresolved":
        return { text: t("editor.worktreeHeadUnresolved"), warning: true };
      default:
        return null;
    }
  }, [worktreeState.noticeKind, t]);
  const footerNote =
    mode === "create"
      ? title.trim().length === 0
        ? t("editor.footerAutoName")
        : t("editor.footerSelectedCount", { count: String(selected.length) })
      : t("editor.footerAddHint");

  const primaryCtaLabel =
    mode === "create"
      ? submitting
        ? t("editor.creatingButton")
        : selected.length > 0
          ? t("editor.createButtonWithCount", { count: String(selected.length) })
          : t("editor.createButton")
      : submitting
        ? t("editor.addingButton")
        : selected.length > 0
          ? t("editor.addButton", { count: String(selected.length) })
          : t("editor.addButtonEmpty");

  return (
    <Modal
      open={open}
      headless
      onClose={() => {
        if (!submitting) onClose();
      }}
      title={modalTitle}
      className={css.modal}
      onKeyDownCapture={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !ime.isComposing(e) && canSubmit) {
          e.preventDefault();
          void handleSubmit();
        }
      }}
    >
      {/* Header */}
      <div className={css.header}>
        <div className={css.headerTitleGroup}>
          <h2 className={css.title}>{modalTitle}</h2>
          {remoteHost !== undefined && (
            <span
              className={css.remoteHostPill}
              data-color={resolveRemotePeerColor(remoteHost.hostId, remoteHost.color)}
              title={remoteHost.displayName}
            >
              <span className={css.remoteHostPillDot} aria-hidden="true" />
              <span className={css.remoteHostPillName}>{remoteHost.displayName}</span>
            </span>
          )}
        </div>
        <button
          type="button"
          className={css.closeButton}
          aria-label={t("close")}
          disabled={submitting}
          onClick={onClose}
        >
          <IconCloseOutlineRegular size={14} />
        </button>
      </div>

      {/* Flat Top Metadata Strip (Create mode only) */}
      {mode === "create" && (
        <div className={css.topStrip}>
          <div className={css.modeField}>
            <span className={css.fieldLabel}>{t("editor.modeLabel")}</span>
            <div
              className={css.modeOptions}
              role="radiogroup"
              aria-label={t("editor.modeLabel")}
              data-group-mode-picker=""
            >
              <button
                type="button"
                role="radio"
                aria-checked={roomMode === "chat"}
                data-group-mode-option="chat"
                disabled={submitting}
                className={clsx(css.modeCard, roomMode === "chat" && css.modeCardActive)}
                onClick={() => setRoomMode("chat")}
              >
                <span className={css.modeCardHead}>
                  <svg
                    width={14}
                    height={14}
                    viewBox="0 0 16 16"
                    fill="none"
                    aria-hidden="true"
                    className={css.modeCardIcon}
                  >
                    <path
                      d="M3 4.25A1.75 1.75 0 0 1 4.75 2.5h6.5A1.75 1.75 0 0 1 13 4.25v4.5a1.75 1.75 0 0 1-1.75 1.75H7.2l-2.7 2.25V10.5h-.75A1.75 1.75 0 0 1 2 8.75v-4.5c0-.97.78-1.75 1-1.75Z"
                      stroke="currentColor"
                      strokeWidth="1.35"
                      strokeLinejoin="round"
                    />
                  </svg>
                  <span className={css.modeCardTitle}>{t("editor.modeChatTitle")}</span>
                </span>
                <span className={css.modeCardDesc}>{t("editor.modeChatDesc")}</span>
              </button>

              <button
                type="button"
                role="radio"
                aria-checked={roomMode === "workbench"}
                data-group-mode-option="workbench"
                disabled={submitting}
                className={clsx(css.modeCard, roomMode === "workbench" && css.modeCardActive)}
                onClick={() => {
                  setRoomMode("workbench");
                  setLeaderModeEnabled(true);
                }}
              >
                <span className={css.modeCardHead}>
                  <svg
                    width={14}
                    height={14}
                    viewBox="0 0 16 16"
                    fill="none"
                    aria-hidden="true"
                    className={css.modeCardIcon}
                  >
                    <rect
                      x="2"
                      y="2"
                      width="5"
                      height="5"
                      rx="1.2"
                      stroke="currentColor"
                      strokeWidth="1.35"
                    />
                    <rect
                      x="9"
                      y="2"
                      width="5"
                      height="5"
                      rx="1.2"
                      stroke="currentColor"
                      strokeWidth="1.35"
                    />
                    <rect
                      x="2"
                      y="9"
                      width="5"
                      height="5"
                      rx="1.2"
                      stroke="currentColor"
                      strokeWidth="1.35"
                    />
                    <rect
                      x="9"
                      y="9"
                      width="5"
                      height="5"
                      rx="1.2"
                      stroke="currentColor"
                      strokeWidth="1.35"
                    />
                  </svg>
                  <span className={css.modeCardTitle}>{t("editor.modeWorkbenchTitle")}</span>
                </span>
                <span className={css.modeCardDesc}>{t("editor.modeWorkbenchDesc")}</span>
              </button>
            </div>
          </div>

          <label className={css.field}>
            <span className={css.fieldLabel}>
              {t("editor.name")}
              <span className={css.optionalTag}>{t("editor.nameOptional")}</span>
            </span>
            <input
              type="text"
              className={css.textInput}
              data-modal-autofocus
              placeholder={t("editor.namePlaceholder")}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              onCompositionStart={ime.onCompositionStart}
              onCompositionEnd={ime.onCompositionEnd}
              onBlur={ime.onBlur}
              disabled={submitting}
            />
          </label>

          <div className={css.field}>
            <span className={css.fieldLabel}>
              {t("editor.workspace")}
              <span className={css.optionalTag}>{t("editor.workspaceOptional")}</span>
            </span>
            <SelectField
              className={css.workspaceSelect}
              value={defaultCwd}
              ariaLabel={t("editor.workspace")}
              disabled={submitting}
              options={[
                {
                  value: "",
                  label: t("editor.workspaceNone"),
                  description: t("editor.workspaceNoneDesc"),
                },
                ...localWorkspaces.map((ws) => {
                  const cwd = ws.path ?? "";
                  const label = ws.title || workspaceTitleOf(cwd) || cwd;
                  return {
                    value: cwd,
                    label,
                    ...(cwd && cwd !== label ? { description: cwd } : {}),
                  };
                }),
              ]}
              onChange={(nextCwd) => {
                userTouchedWorkspaceRef.current = true;
                setDefaultCwd(nextCwd);
              }}
            />
          </div>

          <div
            className={clsx(
              css.leaderModeBar,
              effectiveLeaderModeEnabled && css.leaderModeBarActive,
            )}
            data-group-leader-bar=""
          >
            <div className={css.leaderModeCopy}>
              <div className={css.leaderModeTitleRow}>
                <span className={css.leaderModeTitle}>{t("editor.leaderMode")}</span>
                {roomMode !== "workbench" && (
                  <span className={css.optionalTag}>{t("editor.nameOptional")}</span>
                )}
              </div>
              <span className={css.leaderModeDesc}>
                {t(
                  roomMode === "workbench"
                    ? "editor.leaderModeWorkbenchDesc"
                    : "editor.leaderModeDesc",
                )}
              </span>
            </div>
            <div className={css.leaderModeControls}>
              {effectiveLeaderModeEnabled && (
                <span
                  className={clsx(
                    css.leaderModeStatus,
                    effectiveLeaderDraft === undefined && css.leaderModeStatusMuted,
                  )}
                  data-group-leader-current=""
                >
                  {effectiveLeaderDraft !== undefined
                    ? t("editor.leaderCurrent", {
                        name:
                          effectiveLeaderDraft.displayName.trim() ||
                          effectiveLeaderDraft.defaultName,
                      })
                    : t("editor.leaderPickHint")}
                </span>
              )}
              <span data-group-leader-toggle="">
                <Switch
                  checked={effectiveLeaderModeEnabled}
                  label={t("editor.leaderMode")}
                  disabled={submitting || roomMode === "workbench"}
                  onChange={(checked) => {
                    if (roomMode === "workbench") return;
                    setLeaderModeEnabled(checked);
                    if (!checked) setLeaderDraftKey(null);
                  }}
                />
              </span>
            </div>
          </div>
        </div>
      )}

      {remotePeerOffline && (
        <div className={css.errorBanner} role="alert" data-group-editor-remote-offline="">
          <IconWarningOutlineRegular size={14} className={css.errorIcon} />
          <span>{t("editor.remoteOfflineBanner", { host: remoteHostDisplayName })}</span>
        </div>
      )}

      {error !== null && (
        <div className={css.errorBanner} role="alert">
          <IconWarningOutlineRegular size={14} className={css.errorIcon} />
          <span>{error}</span>
        </div>
      )}

      {/* Two-Column Split Body */}
      <div className={css.splitBody}>
        {/* Left Column: Candidate Picker */}
        <div className={css.pickerColumn}>
          <div className={css.pickerToolbar}>
            <div className={css.tabs} role="tablist">
              {(["roles", "harnesses", "existing"] as const).map((key) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={tab === key}
                  className={clsx(css.tab, tab === key && css.tabActive)}
                  onClick={() => {
                    userTouchedTabRef.current = true;
                    setTab(key);
                  }}
                >
                  {t(`editor.tab.${key}`)}
                </button>
              ))}
            </div>
            <div className={css.searchBox}>
              <IconSearchOutlineRegular size={13} className={css.searchIcon} />
              <input
                type="search"
                className={css.searchInput}
                placeholder={t("editor.searchPlaceholder")}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onCompositionStart={ime.onCompositionStart}
                onCompositionEnd={ime.onCompositionEnd}
                onBlur={ime.onBlur}
              />
            </div>
          </div>

          <div className={css.pickerList}>
            {tab === "roles" &&
              (filteredRoles.length === 0 ? (
                <div className={css.pickerEmpty}>
                  {remoteRolesLoading ? t("editor.remoteRolesLoading") : t("editor.rolesEmpty")}
                </div>
              ) : (
                filteredRoles.map((role) => {
                  const count = roleCounts.get(role.slug) ?? 0;
                  const accent = resolveAccentHex(role.accentColor);
                  return (
                    <div
                      key={role.slug}
                      style={{ ["--member-accent" as string]: accent } as CSSProperties}
                      className={clsx(css.pickerRow, count > 0 && css.pickerRowPicked)}
                      onClick={() => addRoleMember(role)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          addRoleMember(role);
                        }
                      }}
                    >
                      <RoleBezelAvatar
                        avatar={role.avatar}
                        hostId={remoteHostId}
                        accentColor={role.accentColor}
                        harnessId={role.harnessId}
                        size={28}
                        className={css.softAvatarRing}
                        fallback={<RoleBadgeGlyph size={16} />}
                      />
                      <div className={css.pickerCopy}>
                        <div className={css.pickerNameLine}>
                          <span className={css.pickerName}>{role.name}</span>
                          <span className={css.harnessPill}>
                            <RoleHarnessIcon harnessId={role.harnessId} size={11} />
                            <span>{harnessDisplayName(effectiveCatalog, role.harnessId)}</span>
                          </span>
                        </div>
                        {role.description && (
                          <div className={css.pickerDesc}>{role.description}</div>
                        )}
                      </div>
                      <div className={css.pickerActions}>
                        {count > 0 && (
                          <span className={css.countBadge}>
                            {t("editor.addedCount", { count: String(count) })}
                          </span>
                        )}
                        <span className={css.plusBtn} aria-hidden="true">
                          <IconPlusOutlineRegular size={13} />
                        </span>
                      </div>
                    </div>
                  );
                })
              ))}

            {tab === "harnesses" &&
              (filteredHarnesses.length === 0 ? (
                <div className={css.pickerEmpty}>
                  {remoteHarnessesLoading ? (
                    t("editor.remoteHarnessesLoading")
                  ) : remoteHarnessesError !== null ? (
                    <div className={css.pickerEmptyStack}>
                      <span>
                        {t("editor.remoteHarnessesFailed", { message: remoteHarnessesError })}
                      </span>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={remotePeerOffline}
                        onClick={() => setRemoteCatalogReloadSeq((seq) => seq + 1)}
                      >
                        {t("retry")}
                      </Button>
                    </div>
                  ) : (
                    t("editor.harnessesEmpty")
                  )}
                </div>
              ) : (
                filteredHarnesses.map((group) => {
                  const count = harnessCounts.get(group.id) ?? 0;
                  const caption =
                    group.models.length > 0
                      ? t("editor.harnessCaptionModels", { count: String(group.models.length) })
                      : t("editor.harnessCaptionReady");
                  return (
                    <div
                      key={group.id}
                      style={
                        { ["--member-accent" as string]: PLAIN_HARNESS_ACCENT } as CSSProperties
                      }
                      className={clsx(css.pickerRow, count > 0 && css.pickerRowPicked)}
                      onClick={() => addHarnessMember(group)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          addHarnessMember(group);
                        }
                      }}
                    >
                      <span className={css.harnessTile} aria-hidden="true">
                        <RoleHarnessIcon harnessId={group.id} size={16} />
                      </span>
                      <div className={css.pickerCopy}>
                        <div className={css.pickerNameLine}>
                          <span className={css.pickerName}>{group.name}</span>
                        </div>
                        <div className={css.pickerDesc}>{caption}</div>
                      </div>
                      <div className={css.pickerActions}>
                        {count > 0 && (
                          <span className={css.countBadge}>
                            {t("editor.addedCount", { count: String(count) })}
                          </span>
                        )}
                        <span className={css.plusBtn} aria-hidden="true">
                          <IconPlusOutlineRegular size={13} />
                        </span>
                      </div>
                    </div>
                  );
                })
              ))}

            {tab === "existing" &&
              (existingThreads.length === 0 ? (
                <div className={css.pickerEmpty}>
                  {remoteHits.loading
                    ? t("editor.existingSearching")
                    : query.length > 0
                      ? isRemoteRoom
                        ? t("editor.remoteExistingNoMatch", { host: remoteHostDisplayName })
                        : t("editor.existingNoMatch")
                      : isRemoteRoom
                        ? t("editor.remoteExistingEmpty", { host: remoteHostDisplayName })
                        : t("editor.existingEmpty")}
                </div>
              ) : (
                <>
                  {existingThreads.map((thread) => {
                    const alreadyInRoom = existingThreadIds.has(thread.id);
                    const picked = selectedThreadIds.has(thread.id);
                    const accent = resolveAccentHex(thread.roleSnapshot?.accentColor);
                    return (
                      <div
                        key={thread.id}
                        style={{ ["--member-accent" as string]: accent } as CSSProperties}
                        className={clsx(
                          css.pickerRow,
                          picked && css.pickerRowPicked,
                          alreadyInRoom && css.pickerRowDisabled,
                        )}
                        onClick={() => toggleExistingThread(thread)}
                        role="button"
                        tabIndex={alreadyInRoom ? -1 : 0}
                        aria-disabled={alreadyInRoom}
                        onKeyDown={(e) => {
                          if (!alreadyInRoom && (e.key === "Enter" || e.key === " ")) {
                            e.preventDefault();
                            toggleExistingThread(thread);
                          }
                        }}
                      >
                        <RoleBezelAvatar
                          avatar={thread.roleSnapshot?.avatar}
                          hostId={remoteHostId}
                          accentColor={thread.roleSnapshot?.accentColor}
                          harnessId={thread.harnessId}
                          size={26}
                          className={css.softAvatarRing}
                        />
                        <div className={css.pickerCopy}>
                          <div className={css.pickerNameLine}>
                            <span className={css.pickerName}>{thread.title}</span>
                          </div>
                          <div className={css.pickerMetaRow}>
                            <span className={css.pickerDesc}>{thread.harnessLabel}</span>
                            {thread.workspaceLabel && (
                              <span className={css.pickerMetaDivider} aria-hidden="true">
                                /
                              </span>
                            )}
                            {thread.workspaceLabel && (
                              <span className={css.pickerDesc}>{thread.workspaceLabel}</span>
                            )}
                          </div>
                          {thread.snippet && thread.snippet !== thread.title && (
                            <div className={css.pickerSnippet}>{thread.snippet}</div>
                          )}
                        </div>
                        <div className={css.pickerActions}>
                          {alreadyInRoom ? (
                            <span className={css.inRoomBadge}>
                              {t("editor.existingAlreadyInRoom")}
                            </span>
                          ) : picked ? (
                            <span
                              className={clsx(css.plusBtn, css.plusBtnChecked)}
                              aria-label={t("editor.selectedBadge")}
                            >
                              <IconCheckOutlineRegular size={13} />
                            </span>
                          ) : (
                            <span className={css.plusBtn} aria-hidden="true">
                              <IconPlusOutlineRegular size={13} />
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                  {remoteHits.loading && (
                    <div className={css.pickerStatus}>{t("editor.existingSearching")}</div>
                  )}
                  {hasMoreExisting && (
                    <button
                      type="button"
                      className={css.loadMoreBtn}
                      disabled={loadingMoreExisting || sessionsSnapshot.loading === true}
                      onClick={() => void handleLoadMoreExisting()}
                    >
                      {loadingMoreExisting || sessionsSnapshot.loading === true
                        ? t("editor.existingLoadingMore")
                        : t("editor.existingLoadMore")}
                    </button>
                  )}
                </>
              ))}
          </div>
        </div>

        {/* Right Column: Selected Roster */}
        <aside className={css.rosterColumn} aria-label={t("editor.selectedHeading")}>
          <div className={css.rosterHeader}>
            <span className={css.rosterTitle}>{t("editor.selectedHeading")}</span>
            <span className={clsx(css.rosterCount, selected.length > 0 && css.rosterCountActive)}>
              {selected.length}
            </span>
          </div>

          {worktreeNotice !== null && (
            <div
              className={clsx(
                css.worktreeNotice,
                worktreeNotice.warning && css.worktreeNoticeWarning,
              )}
              role="status"
            >
              {worktreeNotice.text}
            </div>
          )}

          {selected.length === 0 ? (
            <div className={css.rosterEmpty}>
              <svg
                className={css.rosterEmptyIcon}
                viewBox="0 0 32 32"
                width="30"
                height="30"
                fill="none"
                aria-hidden="true"
              >
                <circle cx="12.5" cy="11.5" r="4" stroke="currentColor" strokeWidth="1.5" />
                <path
                  d="M5.5 24c.8-3.8 3.4-5.8 7-5.8s6.2 2 7 5.8"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
                <circle cx="22" cy="12.5" r="3" stroke="currentColor" strokeWidth="1.5" />
                <path
                  d="M21 18.8c2.6.3 4.7 1.8 5.4 4.8"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
              </svg>
              <p className={css.rosterEmptyText}>{t("editor.selectedEmpty")}</p>
            </div>
          ) : (
            <div
              className={css.rosterList}
              role={mode === "create" && effectiveLeaderModeEnabled ? "radiogroup" : undefined}
              aria-label={
                mode === "create" && effectiveLeaderModeEnabled ? t("editor.leaderMode") : undefined
              }
            >
              {selected.map((item) => {
                const isLeader =
                  mode === "create" &&
                  effectiveLeaderModeEnabled &&
                  effectiveLeaderKey === item.key;
                const accent = resolveAccentHex(item.roleAccent);
                const harnessGroup =
                  item.kind === "harness" && item.harnessId
                    ? harnessById.get(item.harnessId)
                    : undefined;
                const chosenModel = item.model ?? "";
                const thinkingEfforts = harnessGroup
                  ? resolveThinkingEfforts(harnessGroup, chosenModel)
                  : [];
                const rawThinking = item.thinkingOptionId ?? "";
                const chosenThinking = thinkingEfforts.some((effort) => effort.id === rawThinking)
                  ? rawThinking
                  : "";
                const hasModelSelect = (harnessGroup?.models.length ?? 0) > 0;
                const hasThinkingSelect = thinkingEfforts.length > 0;
                const permissionHarnessId = item.kind !== "existing" ? item.harnessId : undefined;
                const memberModes = permissionHarnessId
                  ? permissionModes.get(permissionHarnessId)
                  : undefined;
                const showPermissionRetry = memberModes === null;
                const chosenPermission = item.permissionModeId ?? "";
                const selectedPermissionMode =
                  chosenPermission !== ""
                    ? memberModes?.find(({ id }) => id === chosenPermission)
                    : undefined;
                const isDangerousPermission = isDangerousPermissionMode(selectedPermissionMode);
                const permissionUnavailable =
                  chosenPermission !== "" && selectedPermissionMode === undefined;
                const showPermission = Boolean(memberModes?.length) || permissionUnavailable;
                const showWorktree = item.kind !== "existing" && canUseWorktree;

                const permissionControlNode = showPermission ? (
                  <SelectField<"" | HarnessPermissionModeId>
                    size="sm"
                    showSelectedDescription={false}
                    className={clsx(
                      css.compactSelect,
                      css.compactSelectPermission,
                      isDangerousPermission && css.compactSelectDangerous,
                    )}
                    leadingIcon={
                      isDangerousPermission ? (
                        <PermissionIconFullAccessRegular
                          size={12}
                          className={css.permissionDangerIcon}
                        />
                      ) : undefined
                    }
                    ariaLabel={t("editor.permissionAria", {
                      name: item.displayName.trim() || item.defaultName,
                    })}
                    value={chosenPermission}
                    invalid={permissionUnavailable}
                    options={[
                      { value: "", label: t("editor.permissionDefault") },
                      ...(memberModes ?? []).map((permission) => {
                        const { label, description } = localizeHarnessPresentation(
                          permission,
                          document.documentElement.lang || "en",
                        );
                        return {
                          value: permission.id,
                          label,
                          ...(isDangerousPermissionMode(permission)
                            ? {
                                icon: (
                                  <PermissionIconFullAccessRegular
                                    size={13}
                                    className={css.permissionDangerIcon}
                                  />
                                ),
                              }
                            : {}),
                          ...(description !== undefined ? { description } : {}),
                        };
                      }),
                      ...(permissionUnavailable
                        ? [
                            {
                              value: chosenPermission,
                              label: t("editor.permissionUnavailable"),
                              disabled: true,
                            },
                          ]
                        : []),
                    ]}
                    onChange={(permissionModeId) =>
                      updateDraft(item.key, {
                        permissionModeId: permissionModeId || undefined,
                        permissionTouched: true,
                      })
                    }
                  />
                ) : showPermissionRetry && permissionHarnessId ? (
                  <Button
                    variant="outline"
                    size="sm"
                    className={css.permissionRetryBtn}
                    disabled={submitting}
                    onClick={() => retryPermissions(permissionHarnessId)}
                    aria-label={t("editor.permissionRetryAria", {
                      name: item.displayName.trim() || item.defaultName,
                    })}
                  >
                    {t("editor.permissionRetry")}
                  </Button>
                ) : null;

                const paramEntries: Array<{ readonly key: string; readonly node: ReactNode }> = [];
                if (item.kind === "harness" && hasModelSelect && harnessGroup) {
                  const defaultModelLabel = resolveHarnessDefaultModelLabel(harnessGroup);
                  const defaultOptionLabel = defaultModelLabel
                    ? t("editor.modelDefaultNamed", { model: defaultModelLabel })
                    : t("editor.modelDefault");
                  paramEntries.push({
                    key: "model",
                    node: (
                      <SelectField
                        size="sm"
                        className={clsx(css.compactSelect, css.compactSelectModel)}
                        ariaLabel={t("editor.modelAria", { harness: harnessGroup.name })}
                        value={chosenModel}
                        options={[
                          { value: "", label: defaultOptionLabel },
                          ...harnessGroup.models.map((m) => ({ value: m.id, label: m.name })),
                        ]}
                        onChange={(nextModel) =>
                          updateHarnessModel(item.key, harnessGroup, nextModel)
                        }
                      />
                    ),
                  });
                }
                if (item.kind === "harness" && hasThinkingSelect && harnessGroup) {
                  paramEntries.push({
                    key: "thinking",
                    node: (
                      <SelectField
                        size="sm"
                        className={clsx(css.compactSelect, css.compactSelectThinking)}
                        ariaLabel={t("editor.thinkingAria", { harness: harnessGroup.name })}
                        value={chosenThinking}
                        options={[
                          { value: "", label: t("editor.thinkingDefault") },
                          ...thinkingEfforts.map((effort) => ({
                            value: effort.id,
                            label: effort.name,
                          })),
                        ]}
                        onChange={(nextThinking) =>
                          updateDraft(item.key, {
                            thinkingOptionId: nextThinking.length > 0 ? nextThinking : undefined,
                          })
                        }
                      />
                    ),
                  });
                }
                if (permissionControlNode !== null) {
                  paramEntries.push({
                    key: "permission",
                    node: permissionControlNode,
                  });
                }

                const hasSecondaryRow = paramEntries.length > 0;
                const isCompactCard = !hasSecondaryRow;
                const showHeadControls =
                  showWorktree || (mode === "create" && effectiveLeaderModeEnabled);

                return (
                  <div
                    key={item.key}
                    className={clsx(
                      css.selectedCard,
                      isCompactCard && css.selectedCardCompact,
                      isLeader && css.selectedCardLeader,
                    )}
                    style={{ ["--member-accent" as string]: accent } as CSSProperties}
                  >
                    <div
                      className={clsx(css.selectedHead, isCompactCard && css.selectedHeadCompact)}
                    >
                      {item.kind === "harness" ? (
                        <span className={css.selectedHarnessTile} aria-hidden="true">
                          <RoleHarnessIcon harnessId={item.harnessId ?? "codex"} size={14} />
                        </span>
                      ) : (
                        <RoleBezelAvatar
                          avatar={item.roleAvatar}
                          hostId={remoteHostId}
                          accentColor={item.roleAccent}
                          harnessId={item.harnessId}
                          size={20}
                          className={clsx(css.softAvatarRing, css.selectedAvatarRing)}
                        />
                      )}

                      <div className={css.selectedIdentity}>
                        <div className={css.selectedNameWrap}>
                          <span className={css.selectedNameSizer} aria-hidden="true">
                            {item.displayName || t("member.displayNamePlaceholder")}
                          </span>
                          <input
                            type="text"
                            size={1}
                            className={css.selectedNameInput}
                            aria-label={t("member.displayNameLabel")}
                            placeholder={t("member.displayNamePlaceholder")}
                            value={item.displayName}
                            onChange={(e) => updateDraft(item.key, { displayName: e.target.value })}
                            onCompositionStart={ime.onCompositionStart}
                            onCompositionEnd={ime.onCompositionEnd}
                            onBlur={ime.onBlur}
                          />
                        </div>

                        {item.kind !== "harness" && (
                          <div className={css.headMeta}>
                            <span className={css.headMetaHarness} title={item.harnessLabel}>
                              <RoleHarnessIcon
                                harnessId={item.harnessId ?? "codex"}
                                size={11}
                                className={css.metaHarnessIcon}
                              />
                              <span className={css.metaText}>{item.harnessLabel}</span>
                            </span>
                            {item.kind === "role" && item.roleModelLabel && (
                              <span className={css.metaSubtleTag} title={item.roleModelLabel}>
                                {item.roleModelLabel}
                              </span>
                            )}
                            {item.kind === "existing" && item.workspaceLabel && (
                              <span className={css.metaSubtleTag} title={item.workspaceLabel}>
                                {item.workspaceLabel}
                              </span>
                            )}
                          </div>
                        )}
                      </div>

                      {showHeadControls && (
                        <div className={css.headControls}>
                          {showWorktree && (
                            <label
                              className={clsx(
                                css.worktreeControl,
                                item.worktree && css.worktreeControlActive,
                              )}
                            >
                              <span className={css.worktreeLabel}>{t("editor.worktree")}</span>
                              <Switch
                                className={css.worktreeSwitch}
                                checked={item.worktree}
                                label={t("editor.worktree")}
                                onChange={(checked) => updateDraft(item.key, { worktree: checked })}
                              />
                            </label>
                          )}

                          {mode === "create" && effectiveLeaderModeEnabled && (
                            <label
                              className={clsx(
                                css.leaderPickBtn,
                                isLeader && css.leaderPickBtnActive,
                              )}
                              data-group-leader-pick={item.key}
                            >
                              <input
                                type="radio"
                                name={leaderRadioGroupName}
                                className={css.leaderRadioInput}
                                checked={isLeader}
                                disabled={submitting}
                                onChange={() => setLeaderDraftKey(item.key)}
                              />
                              <span
                                className={clsx(
                                  css.leaderRadioDot,
                                  isLeader && css.leaderRadioDotChecked,
                                )}
                                aria-hidden="true"
                              />
                              <span>
                                {isLeader ? t("editor.leaderBadge") : t("editor.setAsLeader")}
                              </span>
                            </label>
                          )}
                        </div>
                      )}

                      <button
                        type="button"
                        className={css.removeBtn}
                        aria-label={t("editor.removeSelected", {
                          name: item.displayName || item.defaultName,
                        })}
                        onClick={() => removeDraft(item.key)}
                      >
                        <IconCloseOutlineRegular size={12} />
                      </button>
                    </div>

                    {hasSecondaryRow && (
                      <div className={css.inlineParamsBar}>
                        {paramEntries.map((entry, idx) => (
                          <span key={entry.key} className={css.inlineParamItem}>
                            {idx > 0 && <span className={css.paramDivider} aria-hidden="true" />}
                            {entry.node}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </aside>
      </div>

      {/* Footer */}
      <div className={css.footer}>
        <span className={css.footerNote}>{footerNote}</span>
        <div className={css.footerActions}>
          <button
            type="button"
            className={css.cancelButton}
            disabled={submitting}
            onClick={onClose}
          >
            {t("cancel")}
          </button>
          <button
            type="button"
            className={css.submitButton}
            disabled={!canSubmit}
            onClick={() => void handleSubmit()}
          >
            {primaryCtaLabel}
          </button>
        </div>
      </div>
    </Modal>
  );
}
