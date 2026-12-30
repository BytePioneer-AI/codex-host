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
import { UsersGroupRoundedIcon } from "@solar-icons/react/linear";
import { DEFAULT_GROUP_MAX_AGENT_HOPS } from "@codexhost/shared-contracts/group-chat";
import { localizeHarnessPresentation } from "@codexhost/shared-contracts/constants";
import { resolveRemotePeerColor } from "@codexhost/shared-contracts/remote-peers";
import {
  harnessThinkingOptionIdSchema,
  selectionKeyToRoleModel,
  type AgentRole,
  type GroupCreateMemberInput,
  type GroupsCreateParams,
  type GroupMember,
  type GroupRoom,
  type HarnessPermissionModeId,
} from "@codexhost/shared-contracts";
import type { ModelCatalog, ModelProviderGroup } from "@deepseek-ai/dsh-api-remotes/client";
import type { SessionId, SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { HostObservable, TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { workspaceTitleOf } from "@deepseek-ai/dsh-util-workspace-path";
import {
  Button,
  IconCheckOutlineRegular,
  IconCloseOutlineRegular,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  IconSearchOutlineRegular,
  IconWarningOutlineRegular,
  Input,
  Modal,
  PermissionIconFullAccessRegular,
  RoleBadgeGlyph,
  SlidingTabs,
  Switch,
  Tooltip,
  type SlidingTabOption,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { SelectField } from "../SelectField.tsx";
import { RoleHarnessIcon } from "../roles/RoleHarnessIcon.tsx";
import type { RolesPageCatalogState, RolesPageStoreState } from "../roles/RolesPage.tsx";
import { groupsApi } from "./api.ts";
import {
  isRemoteGroupPeerOffline,
  remotePeerIdFromHostId,
  remoteSessionHostIdOf,
  resolveGroupEditorWorktreeState,
  visibleRoomMembers,
  type GroupEditorCwdInspection,
} from "./derive.ts";
import {
  findHighestPermissionModeId,
  isDangerousPermissionMode,
  reconcileDefaultHighestPermissionModes,
} from "./group-editor-permissions.ts";
import { PLAIN_HARNESS_ACCENT, resolveAccentHex, RoleBezelAvatar } from "./GroupAvatarStack.tsx";
import { resolveCopiedDefaultMemberIndex, type GroupCreateSeed } from "./group-create-seed.ts";
import { createSeedDrafts, useGroupTemplateEditor } from "./use-group-template-editor.tsx";
import {
  cwdInspectionKey,
  defaultLocalCwd,
  harnessDisplayName,
  hostStateLabelKey,
  nextUniqueDisplayName,
  roleModelDisplayName,
  resolveDraftModelSubmit,
  reconcileRoleDraftHarnesses,
  resolveRoleDraftModelLabel,
  resolveRoleListState,
  resolveRoleSubmitModelFields,
  resolveRoleSubmitPermissionModeId,
  resolveThinkingEfforts,
  rolePermissionControlState,
  rolePermissionReady,
  resolveHarnessDefaultModelLabel,
  type DraftMember,
} from "./group-editor-draft.ts";
import type { RemoteCatalogCacheEntry, RemoteRolesCacheEntry } from "./group-editor-draft.ts";
export { resolveThinkingEfforts, resolveHarnessDefaultModelLabel } from "./group-editor-draft.ts";
import { GroupMemberManagement } from "./GroupMemberManagement.tsx";
import type { MemberOrder } from "./group-members.ts";
import { GroupEditorLeaderBar, GroupRoleRetryButton } from "./GroupEditorLeaderBar.tsx";
import { useImeGuard } from "./ime-guard.ts";
import type { GroupStore } from "./store.ts";
import {
  applyRemoteWorkspace,
  draftWorktreeBlockReason,
  needsRemoteWorkspaceUpdate,
  remoteDraftDirectory,
  remoteDraftTarget,
  resolveRemoteWorkspaceCwd,
} from "./remote-draft-workspace.ts";
import {
  groupMemberPermissionKey,
  useMixedGroupMemberPermissionModes,
  type GroupMemberPermissionTarget,
} from "./use-group-member-permission-modes.ts";
import { useRemotePeers, type RemotePeerOption } from "./use-remote-peers.ts";
import css from "./GroupEditorModal.module.css";

type PickerTab = "roles" | "harnesses" | "existing";
type HostScope = "local" | "all" | string;

export interface GroupEditorMemberManagementProps {
  readonly memberOrder: MemberOrder;
  readonly groupStore: GroupStore;
  readonly sessionStatuses: SessionStatusSnapshot;
  readonly harnessLabelOf: (harnessId: string) => string;
  readonly effectiveLeaderMemberId?: string | undefined;
  readonly memberSidebarVisibilitySupported: boolean;
  readonly reconnectingPeerIds?: ReadonlySet<string> | undefined;
  readonly onReconnectPeer?: ((peerId: string) => Promise<void>) | undefined;
  readonly onJumpMemberThread: (member: GroupMember) => void;
  readonly onRequestRemoveMember: (member: GroupMember) => void;
  readonly onRequestResetAllMembers: () => void;
}

export interface GroupEditorModalProps {
  readonly open: boolean;
  readonly mode: "create" | "add-member";
  readonly existingRoom?: GroupRoom | undefined;
  readonly createSeed?: GroupCreateSeed | null;
  readonly memberManagement?: GroupEditorMemberManagementProps | undefined;
  readonly rolesStore: HostObservable<RolesPageStoreState>;
  readonly loadRoles: () => Promise<readonly AgentRole[]>;
  readonly harnessCatalog: HostObservable<RolesPageCatalogState>;
  readonly workspacesList: HostObservable<WorkspaceSnapshot>;
  readonly sessionsList: HostObservable<SessionListState>;
  readonly searchSessions?:
    | ((
        query: string,
        signal: AbortSignal,
        hostId?: string,
      ) => Promise<readonly { readonly sessionId: SessionId; readonly snippet: string }[]>)
    | undefined;
  readonly loadSessionSummary?: ((sessionId: SessionId) => Promise<void>) | undefined;
  readonly loadMoreSessions?: (() => Promise<void>) | undefined;
  readonly onCreateRoom?:
    | ((
        input: GroupsCreateParams,
        options?: { readonly initialMemory?: string | undefined },
      ) => Promise<unknown>)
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

let draftSeq = 0;

export function GroupEditorModal(props: GroupEditorModalProps): ReactNode {
  if (!props.open) return null;
  return <GroupEditorModalContent {...props} />;
}

function GroupEditorModalContent({
  open,
  mode,
  existingRoom,
  createSeed,
  memberManagement,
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
  const {
    peers: remotePeers,
    byHostId: remotePeersByHostId,
    loaded: remotePeersLoaded,
    reconnectingPeerIds,
    reconnectPeer,
  } = useRemotePeers(workspacesSnapshot, { enabled: open && !isRemoteRoom });
  const supportsCrossHost = !isRemoteRoom && remotePeers.length > 0;
  const remotePeerOffline =
    isRemoteRoom && existingRoom !== undefined
      ? isRemoteGroupPeerOffline(existingRoom, workspacesSnapshot)
      : false;

  const [title, setTitle] = useState("");
  const [defaultCwd, setDefaultCwd] = useState("");
  const [selectedHostScope, setSelectedHostScope] = useState<HostScope>("local");
  const [remoteCwdByHost, setRemoteCwdByHost] = useState<Readonly<Record<string, string>>>({});
  const [cwdInspectionByKey, setCwdInspectionByKey] = useState<
    Readonly<Record<string, GroupEditorCwdInspection>>
  >({});
  const [tab, setTab] = useState<PickerTab>("roles");
  const pickerTabOptions = useMemo<SlidingTabOption<PickerTab>[]>(
    () =>
      (["roles", "harnesses", "existing"] as const).map((key) => ({
        value: key,
        label: t(`editor.tab.${key}`),
      })),
    [t],
  );
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<DraftMember[]>([]);
  const [remoteCatalogByHost, setRemoteCatalogByHost] = useState<
    Readonly<Record<string, RemoteCatalogCacheEntry>>
  >({});
  const [remoteRolesByHost, setRemoteRolesByHost] = useState<
    Readonly<Record<string, RemoteRolesCacheEntry>>
  >({});
  const [remoteCatalogReloadByHost, setRemoteCatalogReloadByHost] = useState<
    Readonly<Record<string, number>>
  >({});
  const fetchedCatalogKeysRef = useRef<Set<string>>(new Set());
  const fetchedRolesKeysRef = useRef<Set<string>>(new Set());
  const fetchedCwdKeysRef = useRef<Set<string>>(new Set());
  const modalResetKey = `${mode}:${existingRoom?.roomId ?? ""}:${remoteHostId ?? ""}`;

  const effectiveHostScope: HostScope = isRemoteRoom
    ? (remoteHostId ?? "local")
    : tab !== "existing" && selectedHostScope === "all"
      ? "local"
      : selectedHostScope;
  const activeRemoteHostId: string | undefined = isRemoteRoom
    ? remoteHostId
    : effectiveHostScope !== "local" && effectiveHostScope !== "all"
      ? effectiveHostScope
      : undefined;
  const activeRemotePeer: RemotePeerOption | undefined =
    activeRemoteHostId !== undefined ? remotePeersByHostId.get(activeRemoteHostId) : undefined;
  const activeHostOffline = isRemoteRoom
    ? remotePeerOffline
    : activeRemotePeer !== undefined && !activeRemotePeer.online;
  const activeHostDisplayName = isRemoteRoom
    ? remoteHostDisplayName
    : (activeRemotePeer?.displayName ?? "");

  const effectiveLocalCwd =
    (mode === "add-member" ? existingRoom?.defaultCwd : defaultCwd)?.trim() ?? "";

  const remoteWorkspacesForHost = useCallback(
    (hostId: string) =>
      workspacesSnapshot.items.filter(
        (item) => item.remote?.hostId === hostId && Boolean(item.path),
      ),
    [workspacesSnapshot.items],
  );

  const activeHostWorkspaces = useMemo(
    () => (activeRemoteHostId ? remoteWorkspacesForHost(activeRemoteHostId) : []),
    [activeRemoteHostId, remoteWorkspacesForHost],
  );

  const activeRemoteCwd = isRemoteRoom
    ? effectiveLocalCwd
    : activeRemoteHostId === undefined
      ? ""
      : resolveRemoteWorkspaceCwd(remoteCwdByHost[activeRemoteHostId], activeHostWorkspaces);
  const pendingWorkspaceUpdates =
    !isRemoteRoom && activeRemoteHostId !== undefined
      ? selected.filter((draft) =>
          needsRemoteWorkspaceUpdate(draft, activeRemoteHostId, activeRemoteCwd),
        ).length
      : 0;

  const effectiveCwd = activeRemoteHostId !== undefined ? activeRemoteCwd : effectiveLocalCwd;

  const draftHostIdFor = useCallback(
    (item: Pick<DraftMember, "hostId">): string | undefined =>
      isRemoteRoom ? remoteHostId : item.hostId,
    [isRemoteRoom, remoteHostId],
  );
  const draftCwdFor = useCallback(
    (item: Pick<DraftMember, "hostId" | "cwd">): string => {
      if (isRemoteRoom) return effectiveLocalCwd;
      if (item.hostId !== undefined) return (item.cwd ?? "").trim();
      return effectiveLocalCwd;
    },
    [isRemoteRoom, effectiveLocalCwd],
  );

  const permissionTargets = useMemo<readonly GroupMemberPermissionTarget[]>(() => {
    const result: GroupMemberPermissionTarget[] = [];
    for (const item of selected) {
      if (item.kind === "existing" || !item.harnessId) continue;
      result.push({
        harnessId: item.harnessId,
        cwd: draftCwdFor(item),
        hostId: draftHostIdFor(item),
      });
    }
    return result;
  }, [selected, draftCwdFor, draftHostIdFor]);

  const permissionResetToken = modalResetKey;
  const { permissionModes, retryPermissions } = useMixedGroupMemberPermissionModes(
    permissionTargets,
    permissionResetToken,
  );
  useEffect(() => {
    setSelected((prev) => {
      const next = reconcileDefaultHighestPermissionModes(prev, permissionModes, (draft) =>
        groupMemberPermissionKey(draft.harnessId ?? "", draftCwdFor(draft), draftHostIdFor(draft)),
      );
      return next === prev ? prev : [...next];
    });
  }, [permissionModes, draftCwdFor, draftHostIdFor]);
  const [leaderModeEnabled, setLeaderModeEnabled] = useState(false);
  const [leaderDraftKey, setLeaderDraftKey] = useState<string | null>(null);
  const [lightweightModeEnabled, setLightweightModeEnabled] = useState(false);
  const leaderRadioGroupName = useId();
  const [submitting, setSubmitting] = useState(false);
  const [reviewedRemoteTargets, setReviewedRemoteTargets] = useState<string | null>(null);
  const rosterRef = useRef<HTMLElement>(null);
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

  const localOnlyDrafts = selected.every((item) => draftHostIdFor(item) === undefined);
  const templateEditor = useGroupTemplateEditor({
    open,
    createSeed,
    modalResetKey,
    selected,
    title,
    defaultCwd,
    leaderKey:
      mode === "create" && leaderModeEnabled && selected.length > 0
        ? leaderDraftKey !== null && selected.some((item) => item.key === leaderDraftKey)
          ? leaderDraftKey
          : (selected[0]?.key ?? null)
        : null,
    lightweightModeEnabled,
    submitting,
    localOnlyDrafts,
    setters: {
      setSelected,
      setTitle,
      setDefaultCwd,
      setLeaderModeEnabled,
      setLeaderDraftKey,
      setLightweightModeEnabled,
      setError,
      setReviewedRemoteTargets,
      markWorkspaceTouched: () => {
        userTouchedWorkspaceRef.current = true;
      },
      nextDraftKey: () => `draft-${String(++draftSeq)}`,
    },
    t,
  });

  // Reset form each time modal opens or target room changes.
  useEffect(() => {
    if (!open) return;
    userTouchedTabRef.current = false;
    fetchedCatalogKeysRef.current.clear();
    fetchedRolesKeysRef.current.clear();
    fetchedCwdKeysRef.current.clear();
    setSelectedHostScope("local");
    setRemoteCwdByHost({});
    setCwdInspectionByKey({});
    setRemoteCatalogByHost({});
    setRemoteRolesByHost({});
    setRemoteCatalogReloadByHost({});
    if (!isRemoteRoom) {
      void loadRoles().catch(() => undefined);
    }
    setTitle(createSeed?.title ?? "");
    setDefaultCwd(
      mode === "add-member" && existingRoom
        ? existingRoom.defaultCwd
        : (createSeed?.defaultCwd ?? defaultLocalCwd(workspacesSnapshot, sessionsSnapshot)),
    );
    setTab(isRemoteRoom ? "roles" : roleState.roles.length > 0 ? "roles" : "harnesses");
    setSearch("");
    const members: DraftMember[] = createSeedDrafts(
      createSeed,
      () => `draft-${String(++draftSeq)}`,
    );
    const leaderKey = createSeed ? members[createSeed.leaderIndex]?.key : undefined;
    setSelected(members);
    setLeaderModeEnabled(leaderKey !== undefined);
    setLeaderDraftKey(leaderKey ?? null);
    setLightweightModeEnabled(leaderKey !== undefined && createSeed?.lightweightMode === true);
    setSubmitting(false);
    setReviewedRemoteTargets(null);
    setError(null);
    setExistingVisibleLimit(60);
    setLoadingMoreExisting(false);
    setRemoteHits({ query: "", loading: false, items: [] });
    requestedSummaryIdsRef.current.clear();
    userTouchedWorkspaceRef.current = createSeed !== null && createSeed !== undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally reset only on open/target/seed transition
  }, [open, modalResetKey, createSeed]);

  const roleListFor = (item: DraftMember) =>
    resolveRoleListState(draftHostIdFor(item), roleState, remoteRolesByHost);

  useEffect(() => {
    if (templateEditor.effectiveSeed == null) return;
    setSelected((prev) => reconcileRoleDraftHarnesses(prev, roleListFor));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sync when role lists settle
  }, [templateEditor.effectiveSeed, roleState, remoteRolesByHost]);

  const activeRemoteReloadSeq =
    activeRemoteHostId !== undefined ? (remoteCatalogReloadByHost[activeRemoteHostId] ?? 0) : 0;

  // Load active remote Peer's Harness & Model catalog and cache per hostId so switching hosts
  // never discards catalogs needed by already-picked members from other hosts.
  useEffect(() => {
    if (!open || !activeRemoteHostId || activeHostOffline) return;
    const fetchKey = `${modalResetKey}:${activeRemoteHostId}:${String(activeRemoteReloadSeq)}`;
    if (fetchedCatalogKeysRef.current.has(fetchKey)) return;
    fetchedCatalogKeysRef.current.add(fetchKey);
    let cancelled = false;
    let settled = false;
    const targetHostId = activeRemoteHostId;
    setRemoteCatalogByHost((prev) =>
      prev[targetHostId]?.status === "ready" && activeRemoteReloadSeq === 0
        ? prev
        : {
            ...prev,
            [targetHostId]: {
              status: "loading",
              value: prev[targetHostId]?.value ?? null,
              error: null,
            },
          },
    );
    void groupsApi
      .loadModelCatalog(targetHostId, activeRemoteReloadSeq > 0 ? { refresh: true } : undefined)
      .then((catalog) => {
        settled = true;
        if (!cancelled) {
          setRemoteCatalogByHost((prev) => ({
            ...prev,
            [targetHostId]: { status: "ready", value: catalog, error: null },
          }));
        }
      })
      .catch((err: unknown) => {
        settled = true;
        if (!cancelled) {
          setRemoteCatalogByHost((prev) => ({
            ...prev,
            [targetHostId]: {
              status: "error",
              value: null,
              error: err instanceof Error ? err.message : String(err),
            },
          }));
        }
      });
    return () => {
      cancelled = true;
      if (!settled) {
        fetchedCatalogKeysRef.current.delete(fetchKey);
      }
    };
  }, [open, modalResetKey, activeRemoteHostId, activeHostOffline, activeRemoteReloadSeq]);

  // Load active remote Peer's Roles list and cache per hostId; degrade gracefully when unsupported.
  useEffect(() => {
    if (!open || !activeRemoteHostId || activeHostOffline) return;
    const fetchKey = `${modalResetKey}:${activeRemoteHostId}`;
    if (fetchedRolesKeysRef.current.has(fetchKey)) return;
    fetchedRolesKeysRef.current.add(fetchKey);
    let cancelled = false;
    let settled = false;
    const targetHostId = activeRemoteHostId;
    setRemoteRolesByHost((prev) =>
      prev[targetHostId]?.status === "ready"
        ? prev
        : {
            ...prev,
            [targetHostId]: { status: "loading", roles: prev[targetHostId]?.roles ?? [] },
          },
    );
    const locale =
      typeof document !== "undefined" ? document.documentElement.lang || undefined : undefined;
    void groupsApi
      .listRoles(targetHostId, locale)
      .then((roles) => {
        settled = true;
        if (cancelled) return;
        setRemoteRolesByHost((prev) => ({
          ...prev,
          [targetHostId]: { status: "ready", roles },
        }));
        if (roles.length === 0 && !userTouchedTabRef.current) {
          setTab("harnesses");
        }
      })
      .catch(() => {
        settled = true;
        if (cancelled) return;
        setRemoteRolesByHost((prev) => ({
          ...prev,
          [targetHostId]: { status: "ready", roles: [] },
        }));
        if (!userTouchedTabRef.current) {
          setTab("harnesses");
        }
      });
    return () => {
      cancelled = true;
      if (!settled) {
        fetchedRolesKeysRef.current.delete(fetchKey);
      }
    };
  }, [open, modalResetKey, activeRemoteHostId, activeHostOffline]);

  // Fill default workspace if workspaces load slightly after open (unless the user already chose one).
  useEffect(() => {
    if (!open || mode !== "create" || defaultCwd !== "" || userTouchedWorkspaceRef.current) return;
    const candidate = defaultLocalCwd(workspacesSnapshot, sessionsSnapshot);
    if (candidate !== "") setDefaultCwd(candidate);
  }, [open, mode, defaultCwd, workspacesSnapshot, sessionsSnapshot]);

  // Inspect Git status per (hostId, cwd) so worktree availability is accurate for both local and remote hosts.
  useEffect(() => {
    if (!open) return;
    const targets = new Map<string, { readonly hostId?: string; readonly cwd: string }>();
    if (effectiveCwd !== "" && !activeHostOffline) {
      targets.set(cwdInspectionKey(activeRemoteHostId, effectiveCwd), {
        ...(activeRemoteHostId !== undefined ? { hostId: activeRemoteHostId } : {}),
        cwd: effectiveCwd,
      });
    }
    if (effectiveLocalCwd !== "" && !isRemoteRoom) {
      targets.set(cwdInspectionKey(undefined, effectiveLocalCwd), { cwd: effectiveLocalCwd });
    }
    for (const item of selected) {
      if (item.kind === "existing") continue;
      const itemHostId = draftHostIdFor(item);
      const itemCwd = draftCwdFor(item);
      if (itemCwd === "") continue;
      if (itemHostId !== undefined && remotePeersByHostId.get(itemHostId)?.online === false) {
        continue;
      }
      targets.set(cwdInspectionKey(itemHostId, itemCwd), {
        ...(itemHostId !== undefined ? { hostId: itemHostId } : {}),
        cwd: itemCwd,
      });
    }

    let cancelled = false;
    const inFlightKeys = new Set<string>();
    for (const [key, target] of targets) {
      const fetchKey = `${modalResetKey}:${key}`;
      if (fetchedCwdKeysRef.current.has(fetchKey)) continue;
      fetchedCwdKeysRef.current.add(fetchKey);
      inFlightKeys.add(fetchKey);
      const defaultAutoInit = target.hostId === undefined;
      setCwdInspectionByKey((prev) =>
        prev[key]?.status === "ready"
          ? prev
          : {
              ...prev,
              [key]: {
                status: "loading",
                isGitRepo: false,
                hasCommits: false,
                hasHeadCommit: false,
                autoInitGitSupported: defaultAutoInit,
              },
            },
      );
      void groupsApi
        .inspectCwd({
          cwd: target.cwd,
          ...(isRemoteRoom && existingRoom
            ? { roomId: existingRoom.roomId }
            : target.hostId !== undefined
              ? { hostId: target.hostId }
              : mode === "add-member" && existingRoom
                ? { roomId: existingRoom.roomId }
                : {}),
        })
        .then((result) => {
          inFlightKeys.delete(fetchKey);
          if (cancelled) return;
          const hasCommits = result.hasCommits ?? result.isGitRepo;
          setCwdInspectionByKey((prev) => ({
            ...prev,
            [key]: {
              status: "ready",
              isGitRepo: result.isGitRepo,
              hasCommits,
              hasHeadCommit: result.hasHeadCommit ?? hasCommits,
              autoInitGitSupported: result.autoInitGitSupported ?? defaultAutoInit,
            },
          }));
        })
        .catch(() => {
          inFlightKeys.delete(fetchKey);
          if (cancelled) return;
          setCwdInspectionByKey((prev) => ({
            ...prev,
            [key]: {
              status: "error",
              isGitRepo: false,
              hasCommits: false,
              hasHeadCommit: false,
              autoInitGitSupported: defaultAutoInit,
            },
          }));
        });
    }
    return () => {
      cancelled = true;
      for (const fetchKey of inFlightKeys) {
        fetchedCwdKeysRef.current.delete(fetchKey);
      }
    };
  }, [
    open,
    modalResetKey,
    effectiveCwd,
    effectiveLocalCwd,
    activeRemoteHostId,
    activeHostOffline,
    isRemoteRoom,
    mode,
    existingRoom?.roomId,
    selected,
    remotePeersByHostId,
    draftHostIdFor,
    draftCwdFor,
  ]);

  const inspectionFor = useCallback(
    (hostId: string | undefined, cwd: string): GroupEditorCwdInspection => {
      const defaultAutoInit = hostId === undefined;
      if (cwd === "") {
        return {
          status: "idle",
          isGitRepo: false,
          hasCommits: false,
          hasHeadCommit: false,
          autoInitGitSupported: defaultAutoInit,
        };
      }
      return (
        cwdInspectionByKey[cwdInspectionKey(hostId, cwd)] ?? {
          status: "idle",
          isGitRepo: false,
          hasCommits: false,
          hasHeadCommit: false,
          autoInitGitSupported: defaultAutoInit,
        }
      );
    },
    [cwdInspectionByKey],
  );

  const canUseWorktreeFor = useCallback(
    (hostId: string | undefined, cwd: string): boolean => {
      const inspection = inspectionFor(hostId, cwd);
      return inspection.autoInitGitSupported || inspection.isGitRepo;
    },
    [inspectionFor],
  );

  const activeWorktreeDraft = selected.find((item) => item.kind !== "existing" && item.worktree);
  const worktreeState = useMemo(() => {
    const targetHostId =
      activeWorktreeDraft !== undefined ? draftHostIdFor(activeWorktreeDraft) : activeRemoteHostId;
    const targetCwd =
      activeWorktreeDraft !== undefined ? draftCwdFor(activeWorktreeDraft) : effectiveCwd;
    return resolveGroupEditorWorktreeState({
      effectiveCwd: targetCwd,
      hasWorktreeMember: activeWorktreeDraft !== undefined,
      inspection: inspectionFor(targetHostId, targetCwd),
    });
  }, [
    activeWorktreeDraft,
    draftHostIdFor,
    draftCwdFor,
    activeRemoteHostId,
    effectiveCwd,
    inspectionFor,
  ]);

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

  const catalogForHost = useCallback(
    (hostId: string | undefined): ModelCatalog | null => {
      if (hostId === undefined) return catalogState.value;
      return remoteCatalogByHost[hostId]?.value ?? null;
    },
    [catalogState.value, remoteCatalogByHost],
  );

  const harnessGroupFor = useCallback(
    (hostId: string | undefined, harnessId: string | undefined): ModelProviderGroup | undefined => {
      if (!harnessId) return undefined;
      return catalogForHost(hostId)?.groups.find((g) => g.id === harnessId);
    },
    [catalogForHost],
  );

  const activeRemoteCatalogEntry =
    activeRemoteHostId !== undefined ? remoteCatalogByHost[activeRemoteHostId] : undefined;
  const activeRemoteRolesEntry =
    activeRemoteHostId !== undefined ? remoteRolesByHost[activeRemoteHostId] : undefined;

  const effectiveCatalog: ModelCatalog | null = catalogForHost(activeRemoteHostId);

  const effectiveRoles: readonly AgentRole[] =
    activeRemoteHostId !== undefined ? (activeRemoteRolesEntry?.roles ?? []) : roleState.roles;

  const remoteRolesLoading =
    activeRemoteHostId !== undefined &&
    !activeHostOffline &&
    (activeRemoteRolesEntry === undefined || activeRemoteRolesEntry.status === "loading");
  const remoteHarnessesLoading =
    activeRemoteHostId !== undefined &&
    !activeHostOffline &&
    (activeRemoteCatalogEntry === undefined || activeRemoteCatalogEntry.status === "loading");
  const remoteHarnessesError =
    activeRemoteHostId !== undefined &&
    !activeHostOffline &&
    activeRemoteCatalogEntry?.status === "error"
      ? activeRemoteCatalogEntry.error
      : null;

  const harnesses: readonly ModelProviderGroup[] = activeHostOffline
    ? []
    : (effectiveCatalog?.groups ?? []);

  const query = search.trim().toLowerCase();

  const filteredRoles = useMemo(
    () =>
      activeHostOffline
        ? []
        : effectiveRoles.filter((role) => {
            if (!query) return true;
            return (
              role.name.toLowerCase().includes(query) || role.slug.toLowerCase().includes(query)
            );
          }),
    [activeHostOffline, effectiveRoles, query],
  );

  const filteredHarnesses = useMemo(
    () =>
      harnesses.filter((group) => {
        if (!query) return true;
        return group.name.toLowerCase().includes(query) || group.id.toLowerCase().includes(query);
      }),
    [harnesses, query],
  );

  const sessionMatchesHostScope = useCallback(
    (sid: string, summaryHostId?: string | undefined): boolean => {
      if (sid.startsWith("web-remote:draft-")) return false;
      const resolvedHostId = summaryHostId ?? remoteSessionHostIdOf(sid);
      if (isRemoteRoom) {
        return resolvedHostId === remoteHostId;
      }
      if (effectiveHostScope === "all") {
        return true;
      }
      if (effectiveHostScope === "local") {
        return resolvedHostId === undefined && !sid.startsWith("web-remote:");
      }
      return resolvedHostId === effectiveHostScope;
    },
    [isRemoteRoom, remoteHostId, effectiveHostScope],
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
    const searchHostScope = isRemoteRoom
      ? remoteHostId
      : effectiveHostScope === "all"
        ? undefined
        : effectiveHostScope;
    const timer = window.setTimeout(() => {
      searchSessions(trimmed, controller.signal, searchHostScope)
        .then((items) => {
          if (controller.signal.aborted) return;
          setRemoteHits({ query: normalized, loading: false, items });
          if (loadSessionSummary) {
            const byId = sessionsList.getSnapshot().byId;
            for (const hit of items) {
              const sid = String(hit.sessionId);
              if (!sessionMatchesHostScope(sid)) continue;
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
    sessionMatchesHostScope,
  ]);

  const { existingThreads, hasMoreExisting, totalLocalExisting } = useMemo(() => {
    const targetWorkspaces = isRemoteRoom
      ? workspacesSnapshot.items.filter((item) => item.remote?.hostId === remoteHostId)
      : effectiveHostScope === "all"
        ? workspacesSnapshot.items
        : effectiveHostScope === "local"
          ? localWorkspaces
          : workspacesSnapshot.items.filter((item) => item.remote?.hostId === effectiveHostScope);
    const workspaceNameBySession = new Map<string, string>();
    for (const ws of targetWorkspaces) {
      if (ws.remote && !ws.path) continue;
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

    const resolveThreadHostMeta = (
      hostId: string | undefined,
      summaryDisplayName?: string,
      summaryColor?: string,
    ) => {
      if (hostId === undefined) return undefined;
      const peer = remotePeersByHostId.get(hostId);
      return {
        hostId,
        displayName:
          peer?.displayName || summaryDisplayName || remotePeerIdFromHostId(hostId) || hostId,
        color: peer?.color ?? summaryColor,
        online: peer?.online ?? true,
      };
    };

    const toRow = (id: SessionId) => {
      const summary = sessionsSnapshot.byId[id];
      if (!summary || summary.blank || archived.has(id)) return null;
      const sid = String(id);
      const summaryHostId =
        summary.projectionValues?.remoteHost?.hostId ?? remoteSessionHostIdOf(sid);
      if (!sessionMatchesHostScope(sid, summaryHostId)) return null;
      const label = summary.displayTitle || sid;
      const rawWsName =
        workspaceNameBySession.get(id) ?? (summary.cwd ? workspaceTitleOf(summary.cwd) : "");
      const harness = summary.projectionValues?.harnessIdentity;
      const roleSnap = summary.projectionValues?.roleSnapshot ?? undefined;
      const hostMeta = resolveThreadHostMeta(
        summaryHostId,
        summary.projectionValues?.remoteHost?.displayName,
        summary.projectionValues?.remoteHost?.color,
      );
      const wsName =
        hostMeta?.displayName !== undefined &&
        rawWsName.trim().toLowerCase() === hostMeta.displayName.trim().toLowerCase()
          ? ""
          : rawWsName;
      const rowCatalog = catalogForHost(summaryHostId);
      return {
        id,
        hostId: summaryHostId,
        hostDisplayName: hostMeta?.displayName,
        hostColor: hostMeta?.color,
        hostOnline: hostMeta?.online ?? true,
        title: label,
        workspaceLabel: wsName,
        harnessId: harness?.id ?? "codex",
        harnessLabel: harness?.name ?? harnessDisplayName(rowCatalog, harness?.id ?? "codex"),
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
          !(row.hostDisplayName?.toLowerCase().includes(query) ?? false) &&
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
      if (!sessionMatchesHostScope(sid)) continue;
      const row = toRow(hit.sessionId);
      if (row) {
        seen.add(hit.sessionId);
        merged.push(row);
      } else if (sessionsSnapshot.byId[hit.sessionId] === undefined) {
        const hitHostId = remoteSessionHostIdOf(sid);
        const hostMeta = resolveThreadHostMeta(hitHostId);
        seen.add(hit.sessionId);
        merged.push({
          id: hit.sessionId,
          hostId: hitHostId,
          hostDisplayName: hostMeta?.displayName,
          hostColor: hostMeta?.color,
          hostOnline: hostMeta?.online ?? true,
          title: hit.snippet.trim() || sid,
          workspaceLabel: "",
          harnessId: "codex",
          harnessLabel: harnessDisplayName(catalogForHost(hitHostId), "codex"),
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
    effectiveHostScope,
    localWorkspaces,
    workspacesSnapshot.items,
    workspacesSnapshot.archivedSessionIds,
    sessionsSnapshot.ids,
    sessionsSnapshot.byId,
    sessionsSnapshot.hasMore,
    remotePeersByHostId,
    sessionMatchesHostScope,
    catalogForHost,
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
        const key = `${draftHostIdFor(item) ?? "local"}::${item.roleSlug}`;
        map.set(key, (map.get(key) ?? 0) + 1);
      }
    }
    return map;
  }, [selected, draftHostIdFor]);

  const harnessCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of selected) {
      if (item.kind === "harness" && item.harnessId) {
        const key = `${draftHostIdFor(item) ?? "local"}::${item.harnessId}`;
        map.set(key, (map.get(key) ?? 0) + 1);
      }
    }
    return map;
  }, [selected, draftHostIdFor]);

  const selectedThreadIds = useMemo(
    () =>
      new Set(selected.filter((s) => s.kind === "existing" && s.threadId).map((s) => s.threadId!)),
    [selected],
  );

  const remoteDraftFieldsForActiveHost = () => {
    if (isRemoteRoom || activeRemoteHostId === undefined) return {};
    const peer = remotePeersByHostId.get(activeRemoteHostId);
    const cwd = activeRemoteCwd.trim();
    return {
      hostId: activeRemoteHostId,
      hostDisplayName:
        peer?.displayName ?? remotePeerIdFromHostId(activeRemoteHostId) ?? activeRemoteHostId,
      ...(peer?.color !== undefined ? { hostColor: peer.color } : {}),
      ...(cwd ? { cwd } : {}),
    };
  };

  const addRoleMember = (role: AgentRole): void => {
    if (activeHostOffline) return;
    setError(null);
    const targetHostId = activeRemoteHostId;
    const targetCwd = targetHostId !== undefined ? activeRemoteCwd.trim() : effectiveLocalCwd;
    const permKey = groupMemberPermissionKey(role.harnessId, targetCwd, targetHostId);
    const highestPermissionModeId = findHighestPermissionModeId(permissionModes.get(permKey));
    const remoteFields = remoteDraftFieldsForActiveHost();
    setSelected((prev) => {
      const displayName = nextUniqueDisplayName(role.name, prev, existingMemberNames);
      return [
        ...prev,
        {
          key: `draft-${String(++draftSeq)}`,
          kind: "role",
          ...remoteFields,
          roleSlug: role.slug,
          roleSnapshot: {
            slug: role.slug,
            name: role.name,
            avatar: role.avatar,
            accentColor: role.accentColor,
          },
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
    if (activeHostOffline) return;
    setError(null);
    const targetHostId = activeRemoteHostId;
    const targetCwd = targetHostId !== undefined ? activeRemoteCwd.trim() : effectiveLocalCwd;
    const permKey = groupMemberPermissionKey(group.id, targetCwd, targetHostId);
    const highestPermissionModeId = findHighestPermissionModeId(permissionModes.get(permKey));
    const remoteFields = remoteDraftFieldsForActiveHost();
    setSelected((prev) => {
      const displayName = nextUniqueDisplayName(group.name, prev, existingMemberNames);
      return [
        ...prev,
        {
          key: `draft-${String(++draftSeq)}`,
          kind: "harness",
          ...remoteFields,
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
    if (!isRemoteRoom && thread.hostId !== undefined && !thread.hostOnline) {
      setError(
        t("editor.remoteOfflineBanner", {
          host: thread.hostDisplayName ?? thread.hostId,
        }),
      );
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
          ...(!isRemoteRoom && thread.hostId !== undefined
            ? {
                hostId: thread.hostId,
                hostDisplayName: thread.hostDisplayName,
                ...(thread.hostColor !== undefined ? { hostColor: thread.hostColor } : {}),
              }
            : {}),
          threadId: thread.id,
          harnessId: thread.harnessId,
          harnessLabel: thread.harnessLabel,
          workspaceLabel: thread.workspaceLabel || undefined,
          roleSlug: thread.roleSnapshot?.slug,
          roleSnapshot: thread.roleSnapshot,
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
      const itemHostId = draftHostIdFor(item);
      const itemCwd = draftCwdFor(item);
      const itemWorktreeAllowed = canUseWorktreeFor(itemHostId, itemCwd);
      const mixedRemoteFields = remoteDraftTarget(item);

      if (item.kind === "role" && item.roleSlug !== undefined) {
        const memberRoleState = roleListFor(item);
        const roleModelFields = resolveRoleSubmitModelFields(
          item,
          memberRoleState,
          harnessGroupFor(itemHostId, item.harnessId),
        );
        const rolePermissionModeId = resolveRoleSubmitPermissionModeId(
          item.permissionModeId,
          item,
          memberRoleState,
        );
        return {
          kind: "role",
          roleSlug: item.roleSlug,
          displayName,
          ...mixedRemoteFields,
          ...(rolePermissionModeId ? { permissionModeId: rolePermissionModeId } : {}),
          ...roleModelFields,
          ...(itemWorktreeAllowed && item.worktree ? { worktree: true } : {}),
        };
      }
      if (item.kind === "existing" && item.threadId !== undefined) {
        return {
          kind: "existing",
          threadId: item.threadId,
          displayName,
          ...(!isRemoteRoom && item.hostId !== undefined ? { hostId: item.hostId } : {}),
        };
      }
      return {
        kind: "harness",
        harnessId: item.harnessId ?? "codex",
        displayName,
        ...mixedRemoteFields,
        ...(item.permissionModeId ? { permissionModeId: item.permissionModeId } : {}),
        ...resolveDraftModelSubmit(item, harnessGroupFor(itemHostId, item.harnessId)),
        ...(itemWorktreeAllowed && item.worktree ? { worktree: true } : {}),
      };
    });

  const effectiveLeaderKey = useMemo(() => {
    if (mode !== "create" || !leaderModeEnabled || selected.length === 0) return null;
    if (leaderDraftKey !== null && selected.some((item) => item.key === leaderDraftKey)) {
      return leaderDraftKey;
    }
    return selected[0]!.key;
  }, [mode, leaderModeEnabled, leaderDraftKey, selected]);

  const effectiveLeaderDraft = useMemo(
    () =>
      effectiveLeaderKey === null
        ? undefined
        : selected.find((item) => item.key === effectiveLeaderKey),
    [effectiveLeaderKey, selected],
  );

  const offlineDraft = useMemo(() => {
    if (isRemoteRoom) return undefined;
    return selected.find((item) => {
      if (item.hostId === undefined) return false;
      const peer = remotePeersByHostId.get(item.hostId);
      if (peer === undefined) return remotePeersLoaded;
      return !peer.online;
    });
  }, [isRemoteRoom, selected, remotePeersByHostId, remotePeersLoaded]);

  const remoteTargets = selected.flatMap((item) => {
    const target = remoteDraftTarget(item);
    if (!target) return [];
    return [[item.key, target, item.worktree]];
  });
  const remoteTargetReview = remoteTargets.length > 0 ? JSON.stringify(remoteTargets) : null;
  const confirmingRemoteTargets =
    remoteTargetReview !== null && reviewedRemoteTargets === remoteTargetReview;

  const copiedRoleMissing = (item: DraftMember): boolean => {
    if (item.copyIndex === undefined || item.kind !== "role") return false;
    const state = roleListFor(item);
    return state.status === "ready" && !state.roles.some((role) => role.slug === item.roleSlug);
  };
  const hasMissingRole = selected.some(copiedRoleMissing);

  const handleSubmit = async (): Promise<void> => {
    if (submitting || remotePeerOffline || hasMissingRole) return;
    if (selected.length === 0) {
      setError(t("editor.membersRequired"));
      return;
    }
    if (offlineDraft !== undefined) {
      const peer = offlineDraft.hostId ? remotePeersByHostId.get(offlineDraft.hostId) : undefined;
      setError(
        t("editor.draftHostOffline", {
          name: offlineDraft.displayName.trim() || offlineDraft.defaultName,
          host: peer?.displayName ?? offlineDraft.hostDisplayName ?? offlineDraft.hostId ?? "",
        }),
      );
      return;
    }

    for (const item of selected) {
      if (item.kind === "existing" || !item.worktree) continue;
      const itemCwd = draftCwdFor(item);
      const blockReason = draftWorktreeBlockReason(
        inspectionFor(draftHostIdFor(item), itemCwd),
        itemCwd,
      );
      if (blockReason === null) continue;
      setError(
        t(
          blockReason === "checking"
            ? "editor.worktreeSubmitChecking"
            : "editor.worktreeSubmitUnsupported",
          { name: item.displayName.trim() || item.defaultName },
        ),
      );
      return;
    }

    const invalidMember = selected.find((item) => {
      if (item.kind === "existing" || item.permissionModeId === undefined) return false;
      if (item.kind === "role" && !rolePermissionReady(item, roleListFor(item))) return false;
      const permKey = groupMemberPermissionKey(
        item.harnessId ?? "",
        draftCwdFor(item),
        draftHostIdFor(item),
      );
      return !permissionModes.get(permKey)?.some(({ id }) => id === item.permissionModeId);
    });
    if (invalidMember) {
      setError(
        t("editor.permissionInvalid", {
          name: invalidMember.displayName.trim() || invalidMember.defaultName,
        }),
      );
      return;
    }

    if (remoteTargetReview !== null && !confirmingRemoteTargets) {
      setError(null);
      setReviewedRemoteTargets(remoteTargetReview);
      rosterRef.current?.scrollIntoView({ block: "start" });
      return;
    }

    const memoryCheck = templateEditor.validateSubmitMemory();
    if (memoryCheck.error !== undefined) {
      setError(memoryCheck.error);
      return;
    }
    const memoryMaxBytes = memoryCheck.memoryMaxBytes;

    setSubmitting(true);
    setError(null);
    try {
      const memberInputs = buildInputs();
      let createdRoom = false;
      if (mode === "create" && onCreateRoom) {
        createdRoom = true;
        const trimmedTitle = title.trim();
        const trimmedCwd = defaultCwd.trim();
        const leaderIndex =
          effectiveLeaderKey !== null
            ? selected.findIndex((item) => item.key === effectiveLeaderKey)
            : -1;
        const defaultIndex = resolveCopiedDefaultMemberIndex(
          templateEditor.effectiveSeed,
          selected,
        );
        await onCreateRoom(
          {
            ...(trimmedTitle.length > 0 ? { title: trimmedTitle } : {}),
            ...(trimmedCwd.length > 0 ? { defaultCwd: trimmedCwd } : {}),
            unmentionedPolicy: templateEditor.effectiveSeed?.unmentionedPolicy ?? "none",
            ...(defaultIndex === undefined || (defaultIndex === null && leaderIndex < 0)
              ? {}
              : { unmentionedMemberIndex: defaultIndex }),
            allowAgentMentions: templateEditor.effectiveSeed?.allowAgentMentions ?? true,
            maxAgentHops:
              templateEditor.effectiveSeed?.maxAgentHops ?? DEFAULT_GROUP_MAX_AGENT_HOPS,
            ...(memoryMaxBytes !== undefined ? { memoryMaxBytes } : {}),
            ...(leaderIndex >= 0 ? { leaderMemberIndex: leaderIndex } : {}),
            ...(leaderIndex >= 0 && lightweightModeEnabled ? { lightweightMode: true } : {}),
            members: memberInputs,
          },
          {
            ...(templateEditor.initialMemory.trim().length > 0
              ? { initialMemory: templateEditor.initialMemory }
              : {}),
          },
        );
      } else if (mode === "add-member" && onAddMembers) {
        const entries = selected.map((item, idx) => ({
          key: item.key,
          input: memberInputs[idx]!,
        }));
        await onAddMembers(entries, (addedKey) => {
          setSelected((prev) => prev.filter((item) => item.key !== addedKey));
        });
      }
      if (!createdRoom) onClose();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(t("editor.submitFailed", { message: msg }));
    } finally {
      setSubmitting(false);
    }
  };

  const isManageMode =
    mode === "add-member" && existingRoom !== undefined && memberManagement !== undefined;
  const existingMembers = useMemo(
    () => (existingRoom !== undefined ? visibleRoomMembers(existingRoom) : []),
    [existingRoom],
  );
  const modalTitle = isManageMode
    ? t("editor.manageTitle")
    : mode === "create"
      ? t("editor.createTitle")
      : t("editor.addTitle");
  const canSubmit = !submitting && selected.length > 0 && !remotePeerOffline && !hasMissingRole;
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
      : isManageMode && selected.length === 0
        ? t("editor.footerManageHint")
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
        if (!(e.target instanceof Node) || !(e.currentTarget as Node).contains(e.target)) return;
        if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !ime.isComposing(e) && canSubmit) {
          e.preventDefault();
          if (!e.repeat) void handleSubmit();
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

      {mode === "create" && templateEditor.bar}

      {/* Flat Top Metadata Strip (Create mode only) */}
      {mode === "create" && (
        <div className={css.topStrip}>
          <label className={css.field}>
            <span className={css.fieldLabel}>
              {t("editor.name")}
              <span className={css.optionalTag}>{t("editor.nameOptional")}</span>
            </span>
            <Input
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

          <GroupEditorLeaderBar
            leaderModeEnabled={leaderModeEnabled}
            lightweightModeEnabled={lightweightModeEnabled}
            leaderDisplayName={
              effectiveLeaderDraft !== undefined
                ? effectiveLeaderDraft.displayName.trim() || effectiveLeaderDraft.defaultName
                : undefined
            }
            submitting={submitting}
            onLeaderModeChange={(checked) => {
              setLeaderModeEnabled(checked);
              if (!checked) {
                setLeaderDraftKey(null);
                setLightweightModeEnabled(false);
              }
            }}
            onLightweightModeChange={setLightweightModeEnabled}
            t={t}
          />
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
          {supportsCrossHost && (
            <div
              className={css.hostBar}
              role="group"
              aria-label={t("editor.hostLabel")}
              data-group-editor-host-bar=""
            >
              <button
                type="button"
                className={clsx(
                  css.hostChip,
                  css.hostChipLocal,
                  effectiveHostScope === "local" && css.hostChipActive,
                )}
                aria-pressed={effectiveHostScope === "local"}
                data-group-editor-host="local"
                onClick={() => setSelectedHostScope("local")}
              >
                <span className={css.hostChipName}>{t("host.local")}</span>
              </button>
              {remotePeers.map((peer) => {
                const active = effectiveHostScope === peer.hostId;
                return (
                  <button
                    key={peer.hostId}
                    type="button"
                    className={clsx(
                      css.hostChip,
                      active && css.hostChipActive,
                      !peer.online && css.hostChipOffline,
                    )}
                    data-color={resolveRemotePeerColor(peer.hostId, peer.color)}
                    data-group-editor-host={peer.hostId}
                    aria-pressed={active}
                    title={
                      peer.online
                        ? peer.displayName
                        : `${peer.displayName} · ${t(hostStateLabelKey(peer.state))}`
                    }
                    onClick={() => setSelectedHostScope(peer.hostId)}
                  >
                    <span className={css.hostChipDot} aria-hidden="true" />
                    <span className={css.hostChipName}>{peer.displayName}</span>
                    {!peer.online && (
                      <span className={css.hostChipState}>{t(hostStateLabelKey(peer.state))}</span>
                    )}
                  </button>
                );
              })}
              {tab === "existing" && (
                <button
                  type="button"
                  className={clsx(
                    css.hostChip,
                    css.hostChipLocal,
                    effectiveHostScope === "all" && css.hostChipActive,
                  )}
                  aria-pressed={effectiveHostScope === "all"}
                  data-group-editor-host="all"
                  onClick={() => setSelectedHostScope("all")}
                >
                  <span className={css.hostChipName}>{t("host.all")}</span>
                </button>
              )}
            </div>
          )}

          {!isRemoteRoom &&
            activeRemoteHostId !== undefined &&
            activeRemotePeer !== undefined &&
            (activeHostOffline ? (
              <div
                className={css.hostOfflineBanner}
                role="alert"
                data-group-editor-host-offline={activeRemoteHostId}
              >
                <span className={css.hostOfflineBannerCopy}>
                  <IconWarningOutlineRegular size={14} className={css.errorIcon} />
                  <span>
                    {t("editor.remoteOfflineBanner", { host: activeRemotePeer.displayName })}
                  </span>
                </span>
                {activeRemotePeer.peerId !== undefined && activeRemotePeer.state !== "disabled" && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={reconnectingPeerIds.has(activeRemotePeer.peerId)}
                    onClick={() => {
                      const peerId = activeRemotePeer.peerId;
                      if (!peerId) return;
                      void reconnectPeer(peerId).catch((err: unknown) => {
                        const msg = err instanceof Error ? err.message : String(err);
                        setError(
                          t("host.reconnectFailed", {
                            host: activeRemotePeer.displayName,
                            message: msg,
                          }),
                        );
                      });
                    }}
                  >
                    {reconnectingPeerIds.has(activeRemotePeer.peerId)
                      ? t("host.reconnecting")
                      : t("host.reconnect")}
                  </Button>
                )}
              </div>
            ) : tab !== "existing" ? (
              <>
                <div className={css.remoteWorkspaceBar} data-group-editor-remote-workspace="">
                  <span className={css.remoteWorkspaceLabel}>
                    {t("editor.remoteWorkspace", { host: activeRemotePeer.displayName })}
                  </span>
                  <SelectField
                    size="sm"
                    className={css.remoteWorkspaceSelect}
                    value={activeRemoteCwd}
                    ariaLabel={t("editor.remoteWorkspace", { host: activeRemotePeer.displayName })}
                    disabled={submitting}
                    options={[
                      {
                        value: "",
                        label: t("editor.remoteWorkspaceAuto", {
                          host: activeRemotePeer.displayName,
                        }),
                        description: t("editor.remoteWorkspaceAutoDesc", {
                          host: activeRemotePeer.displayName,
                        }),
                      },
                      ...activeHostWorkspaces.map((ws) => {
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
                      setRemoteCwdByHost((prev) => ({
                        ...prev,
                        [activeRemoteHostId]: nextCwd,
                      }));
                    }}
                  />
                </div>
                {pendingWorkspaceUpdates > 0 && (
                  <div className={css.remoteWorkspaceBar}>
                    <span className={css.remoteWorkspaceNotice} role="status">
                      {t("editor.remoteWorkspacePending", {
                        count: String(pendingWorkspaceUpdates),
                      })}
                    </span>
                    <Button
                      variant="outline"
                      size="sm"
                      className={css.remoteWorkspaceApply}
                      disabled={submitting}
                      onClick={() => {
                        setError(null);
                        setSelected((prev) =>
                          applyRemoteWorkspace(prev, activeRemoteHostId, activeRemoteCwd),
                        );
                      }}
                    >
                      {t("editor.remoteWorkspaceApply")}
                    </Button>
                  </div>
                )}
              </>
            ) : null)}

          <div className={css.pickerToolbar}>
            <div
              style={{ display: "contents" }}
              onPointerDownCapture={(event) => {
                if (
                  event.pointerType !== "touch" &&
                  event.target instanceof Element &&
                  event.target.closest("[data-st-opt]") !== null
                ) {
                  userTouchedTabRef.current = true;
                }
              }}
              onClickCapture={(event) => {
                if (
                  event.target instanceof Element &&
                  event.target.closest("[data-st-opt]") !== null
                ) {
                  userTouchedTabRef.current = true;
                }
              }}
            >
              <SlidingTabs
                className={css.tabs}
                variant="tray"
                size="lg"
                kind="tabs"
                fullWidth
                aria-label={t("editor.tab.roles")}
                value={tab}
                options={pickerTabOptions}
                onChange={(key) => {
                  userTouchedTabRef.current = true;
                  setTab(key);
                }}
              />
            </div>
            <Input
              type="search"
              icon={<IconSearchOutlineRegular size={13} />}
              className={css.searchInput}
              placeholder={t("editor.searchPlaceholder")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onCompositionStart={ime.onCompositionStart}
              onCompositionEnd={ime.onCompositionEnd}
              onBlur={ime.onBlur}
            />
          </div>

          <div className={css.pickerList}>
            {tab === "roles" &&
              (filteredRoles.length === 0 ? (
                <div className={css.pickerEmpty}>
                  {activeHostOffline
                    ? t("editor.remoteOfflineBanner", { host: activeHostDisplayName })
                    : remoteRolesLoading
                      ? t("editor.remoteRolesLoading")
                      : t("editor.rolesEmpty")}
                </div>
              ) : (
                filteredRoles.map((role) => {
                  const count =
                    roleCounts.get(`${activeRemoteHostId ?? "local"}::${role.slug}`) ?? 0;
                  const accent = resolveAccentHex(role.accentColor);
                  return (
                    <div
                      key={`${activeRemoteHostId ?? "local"}:${role.slug}`}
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
                        hostId={activeRemoteHostId}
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
                            <RoleHarnessIcon
                              harnessId={role.harnessId}
                              hostId={activeRemoteHostId}
                              size={11}
                            />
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
                  {activeHostOffline ? (
                    t("editor.remoteOfflineBanner", { host: activeHostDisplayName })
                  ) : remoteHarnessesLoading ? (
                    t("editor.remoteHarnessesLoading")
                  ) : remoteHarnessesError !== null && activeRemoteHostId !== undefined ? (
                    <div className={css.pickerEmptyStack}>
                      <span>
                        {t("editor.remoteHarnessesFailed", { message: remoteHarnessesError })}
                      </span>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={activeHostOffline}
                        onClick={() =>
                          setRemoteCatalogReloadByHost((prev) => ({
                            ...prev,
                            [activeRemoteHostId]: (prev[activeRemoteHostId] ?? 0) + 1,
                          }))
                        }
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
                  const count =
                    harnessCounts.get(`${activeRemoteHostId ?? "local"}::${group.id}`) ?? 0;
                  const caption =
                    group.models.length > 0
                      ? t("editor.harnessCaptionModels", { count: String(group.models.length) })
                      : t("editor.harnessCaptionReady");
                  return (
                    <div
                      key={`${activeRemoteHostId ?? "local"}:${group.id}`}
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
                        <RoleHarnessIcon
                          harnessId={group.id}
                          hostId={activeRemoteHostId}
                          size={16}
                        />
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
                      ? effectiveHostScope === "all"
                        ? t("editor.existingAllNoMatch")
                        : activeRemoteHostId !== undefined
                          ? t("editor.remoteExistingNoMatch", { host: activeHostDisplayName })
                          : t("editor.existingNoMatch")
                      : effectiveHostScope === "all"
                        ? t("editor.existingAllEmpty")
                        : activeRemoteHostId !== undefined
                          ? t("editor.remoteExistingEmpty", { host: activeHostDisplayName })
                          : t("editor.existingEmpty")}
                </div>
              ) : (
                <>
                  {existingThreads.map((thread) => {
                    const alreadyInRoom = existingThreadIds.has(thread.id);
                    const picked = selectedThreadIds.has(thread.id);
                    const accent = resolveAccentHex(thread.roleSnapshot?.accentColor);
                    const rowHostId = isRemoteRoom ? remoteHostId : thread.hostId;
                    const showThreadHostBadge =
                      !isRemoteRoom &&
                      thread.hostId !== undefined &&
                      thread.hostDisplayName !== undefined;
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
                          hostId={rowHostId}
                          accentColor={thread.roleSnapshot?.accentColor}
                          harnessId={thread.harnessId}
                          size={26}
                          className={css.softAvatarRing}
                        />
                        <div className={css.pickerCopy}>
                          <div className={css.pickerNameLine}>
                            <span className={css.pickerName}>{thread.title}</span>
                            {showThreadHostBadge && thread.hostId !== undefined && (
                              <span
                                className={clsx(
                                  css.remoteHostPill,
                                  css.draftHostPill,
                                  !thread.hostOnline && css.draftHostOffline,
                                )}
                                data-color={resolveRemotePeerColor(thread.hostId, thread.hostColor)}
                                title={thread.hostDisplayName}
                              >
                                <span className={css.remoteHostPillDot} aria-hidden="true" />
                                <span className={css.remoteHostPillName}>
                                  {thread.hostDisplayName}
                                </span>
                              </span>
                            )}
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

        {/* Right Column: Selected Roster / Current Member Management */}
        <aside
          ref={rosterRef}
          className={css.rosterColumn}
          aria-label={
            isManageMode ? t("editor.currentMembersHeading") : t("editor.selectedHeading")
          }
        >
          {!isManageMode && (
            <>
              <div className={css.rosterHeader}>
                <span className={css.rosterTitle}>{t("editor.selectedHeading")}</span>
                <span
                  className={clsx(css.rosterCount, selected.length > 0 && css.rosterCountActive)}
                >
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
            </>
          )}

          {!isManageMode && selected.length === 0 ? (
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
              className={isManageMode ? css.rosterManageScroll : css.rosterList}
              role={mode === "create" && leaderModeEnabled ? "radiogroup" : undefined}
              aria-label={
                mode === "create" && leaderModeEnabled ? t("editor.leaderMode") : undefined
              }
            >
              {isManageMode && selected.length > 0 && (
                <div className={css.rosterPendingHeader} data-group-editor-pending-header="">
                  <span className={css.rosterSectionTitleGroup}>
                    <span className={css.rosterTitle}>{t("editor.pendingAddHeading")}</span>
                    <span className={clsx(css.rosterCount, css.rosterCountActive)}>
                      {selected.length}
                    </span>
                  </span>
                </div>
              )}
              {isManageMode && selected.length > 0 && worktreeNotice !== null && (
                <div
                  className={clsx(
                    css.worktreeNotice,
                    css.worktreeNoticeInline,
                    worktreeNotice.warning && css.worktreeNoticeWarning,
                  )}
                  role="status"
                >
                  {worktreeNotice.text}
                </div>
              )}
              {selected.map((item) => {
                const isLeader =
                  mode === "create" && leaderModeEnabled && effectiveLeaderKey === item.key;
                const accent = resolveAccentHex(item.roleAccent);
                const itemHostId = draftHostIdFor(item);
                const itemCwd = draftCwdFor(item);
                const itemPeer = itemHostId ? remotePeersByHostId.get(itemHostId) : undefined;
                const itemHostOffline = itemPeer !== undefined && !itemPeer.online;
                const itemHostName =
                  itemPeer?.displayName ??
                  item.hostDisplayName ??
                  remotePeerIdFromHostId(itemHostId);
                const itemHostColor = itemPeer?.color ?? item.hostColor;
                const showDraftHostPill = !isRemoteRoom && item.hostId !== undefined;
                const harnessGroup =
                  item.kind === "harness" ? harnessGroupFor(itemHostId, item.harnessId) : undefined;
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
                const permKey = permissionHarnessId
                  ? groupMemberPermissionKey(permissionHarnessId, itemCwd, itemHostId)
                  : undefined;
                const memberModes = permKey ? permissionModes.get(permKey) : undefined;
                const showPermissionRetry = memberModes === null;
                const rolePermissionState =
                  item.kind === "role" && item.roleSlug !== undefined
                    ? rolePermissionControlState(item, roleListFor(item), itemHostId)
                    : "ready";
                const rolePermissionPending = rolePermissionState !== "ready";
                const rolePermissionLoadFailed = rolePermissionState === "error";
                const chosenPermission = rolePermissionPending ? "" : (item.permissionModeId ?? "");
                const selectedPermissionMode =
                  chosenPermission !== ""
                    ? memberModes?.find(({ id }) => id === chosenPermission)
                    : undefined;
                const isDangerousPermission = isDangerousPermissionMode(selectedPermissionMode);
                const permissionUnavailable =
                  chosenPermission !== "" && selectedPermissionMode === undefined;
                const showPermission = Boolean(memberModes?.length) || permissionUnavailable;
                const showWorktree =
                  item.kind !== "existing" &&
                  (canUseWorktreeFor(itemHostId, itemCwd) || item.worktree);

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
                    disabled={rolePermissionPending}
                    options={[
                      {
                        value: "",
                        label: rolePermissionPending
                          ? rolePermissionLoadFailed
                            ? t("editor.permissionRoleLoadFailed")
                            : t("editor.permissionRolePending")
                          : t("editor.permissionDefault"),
                      },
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
                ) : showPermissionRetry && permKey ? (
                  <Button
                    variant="outline"
                    size="sm"
                    className={css.permissionRetryBtn}
                    disabled={submitting}
                    onClick={() => retryPermissions(permKey)}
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
                if (rolePermissionLoadFailed)
                  paramEntries.push({
                    key: "rolesRetry",
                    node: (
                      <GroupRoleRetryButton disabled={submitting} loadRoles={loadRoles} t={t} />
                    ),
                  });

                const normalizedHostName = (itemHostName ?? "").trim().toLowerCase();
                const remoteDirectory = isRemoteRoom
                  ? item.kind !== "existing"
                    ? itemCwd
                    : undefined
                  : remoteDraftDirectory(item, t("editor.remoteDraftAutoDirectory"));
                const showDraftWorkspaceTag =
                  item.kind === "existing" &&
                  Boolean(item.workspaceLabel) &&
                  (!showDraftHostPill ||
                    item.workspaceLabel!.trim().toLowerCase() !== normalizedHostName);
                const itemRoleState = roleListFor(item);
                const currentCopiedRole =
                  item.copyIndex !== undefined &&
                  item.kind === "role" &&
                  itemRoleState.status === "ready"
                    ? itemRoleState.roles.find((role) => role.slug === item.roleSlug)
                    : undefined;
                const harnessLabel =
                  item.harnessLabel ??
                  harnessDisplayName(catalogForHost(itemHostId), item.harnessId ?? "codex");
                const modelLabel = resolveRoleDraftModelLabel(
                  catalogForHost(itemHostId),
                  item,
                  currentCopiedRole,
                );
                const showDraftMetaRow =
                  showDraftHostPill || item.kind !== "harness" || showDraftWorkspaceTag;
                const hasSecondaryRow = paramEntries.length > 0;
                const isCompactCard = !hasSecondaryRow && !showDraftMetaRow && !remoteDirectory;
                const showHeadControls = showWorktree || (mode === "create" && leaderModeEnabled);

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
                          <RoleHarnessIcon
                            harnessId={item.harnessId ?? "codex"}
                            hostId={itemHostId}
                            size={14}
                          />
                        </span>
                      ) : (
                        <RoleBezelAvatar
                          avatar={item.roleAvatar}
                          hostId={itemHostId}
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

                          {mode === "create" && leaderModeEnabled && (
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

                    {showDraftMetaRow && (
                      <div className={css.selectedMetaRow}>
                        {showDraftHostPill && item.hostId !== undefined && (
                          <span
                            className={clsx(
                              css.remoteHostPill,
                              css.draftHostPill,
                              itemHostOffline && css.draftHostOffline,
                            )}
                            data-color={resolveRemotePeerColor(item.hostId, itemHostColor)}
                            data-group-draft-host={item.hostId}
                            title={itemHostName}
                          >
                            <span className={css.remoteHostPillDot} aria-hidden="true" />
                            <span className={css.remoteHostPillName}>{itemHostName}</span>
                          </span>
                        )}
                        {item.kind !== "harness" && (
                          <span className={css.headMetaHarness} title={harnessLabel}>
                            <RoleHarnessIcon
                              harnessId={item.harnessId ?? "codex"}
                              hostId={itemHostId}
                              size={11}
                              className={css.metaHarnessIcon}
                            />
                            <span className={css.metaText}>{harnessLabel}</span>
                          </span>
                        )}
                        {item.kind === "role" && modelLabel && (
                          <span className={css.metaSubtleTag} title={modelLabel}>
                            {modelLabel}
                          </span>
                        )}
                        {showDraftWorkspaceTag && item.workspaceLabel && (
                          <span className={css.metaSubtleTag} title={item.workspaceLabel}>
                            {item.workspaceLabel}
                          </span>
                        )}
                      </div>
                    )}

                    {copiedRoleMissing(item) && (
                      <div className={css.draftDirectory}>
                        {t("editor.copiedRoleMissing", { role: item.roleSlug ?? "" })}
                      </div>
                    )}

                    {remoteDirectory && (
                      <div className={css.draftDirectory} dir="auto">
                        {showWorktree && item.worktree
                          ? t("editor.remoteDraftWorktreeDirectory", { path: remoteDirectory })
                          : remoteDirectory}
                      </div>
                    )}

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

              {isManageMode && existingRoom !== undefined && memberManagement !== undefined && (
                <section
                  className={clsx(
                    css.rosterCurrentSection,
                    selected.length > 0 && css.rosterCurrentSectionSeparated,
                  )}
                  aria-label={t("editor.currentMembersHeading")}
                  data-group-editor-current-members=""
                >
                  <div className={css.rosterSectionHeader}>
                    <span className={css.rosterSectionTitleGroup}>
                      <span className={css.rosterTitle}>{t("editor.currentMembersHeading")}</span>
                      <span className={css.rosterCount}>{existingMembers.length}</span>
                    </span>
                    {existingMembers.length > 0 && (
                      <Tooltip
                        label={
                          remotePeerOffline
                            ? t("header.addMemberRemoteOffline", { host: remoteHostDisplayName })
                            : t("member.resetAll")
                        }
                        side="bottom"
                        align="end"
                        disabled={!remotePeerOffline}
                      >
                        <button
                          type="button"
                          className={css.rosterResetBtn}
                          disabled={remotePeerOffline}
                          onClick={memberManagement.onRequestResetAllMembers}
                        >
                          <IconRefreshOutlineRegular size={12} />
                          <span>{t("member.resetAll")}</span>
                        </button>
                      </Tooltip>
                    )}
                  </div>
                  {existingMembers.length === 0 && selected.length === 0 ? (
                    <div className={css.rosterEmpty}>
                      <UiIcon
                        icon={UsersGroupRoundedIcon}
                        size={28}
                        className={css.rosterEmptyIcon}
                      />
                      <p className={css.rosterEmptyText}>{t("editor.selectedEmpty")}</p>
                    </div>
                  ) : existingMembers.length > 0 ? (
                    <GroupMemberManagement
                      memberOrder={memberManagement.memberOrder}
                      room={existingRoom}
                      members={existingMembers}
                      effectiveLeaderMemberId={memberManagement.effectiveLeaderMemberId}
                      sessionList={sessionsSnapshot}
                      sessionStatuses={memberManagement.sessionStatuses}
                      workspacesSnapshot={workspacesSnapshot}
                      peersByHostId={remotePeersByHostId}
                      reconnectingPeerIds={memberManagement.reconnectingPeerIds}
                      onReconnectPeer={memberManagement.onReconnectPeer}
                      groupStore={memberManagement.groupStore}
                      harnessLabelOf={memberManagement.harnessLabelOf}
                      active={open}
                      hideHeader
                      memberSidebarVisibilitySupported={
                        memberManagement.memberSidebarVisibilitySupported
                      }
                      canAddMembers={false}
                      actionsDisabled={submitting}
                      onOpenAddMember={() => undefined}
                      onJumpMemberThread={(member) => {
                        if (submitting) return;
                        memberManagement.onJumpMemberThread(member);
                      }}
                      onRequestRemoveMember={memberManagement.onRequestRemoveMember}
                      t={t}
                    />
                  ) : null}
                </section>
              )}
            </div>
          )}
        </aside>
      </div>

      {/* Footer */}
      <div className={clsx(css.footer, confirmingRemoteTargets && css.footerReview)}>
        <span className={css.footerNote} role="status">
          {confirmingRemoteTargets ? t("editor.remoteWorkspaceReview") : footerNote}
        </span>
        <div className={css.footerActions}>
          {isManageMode && selected.length === 0 ? (
            <Button variant="primary" disabled={submitting} onClick={onClose}>
              {t("editor.doneButton")}
            </Button>
          ) : (
            <>
              <Button variant="outline" disabled={submitting} onClick={onClose}>
                {t("cancel")}
              </Button>
              <Button variant="primary" disabled={!canSubmit} onClick={() => void handleSubmit()}>
                {remoteTargetReview !== null && !confirmingRemoteTargets && !submitting
                  ? t("editor.remoteWorkspaceReviewButton")
                  : primaryCtaLabel}
              </Button>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
