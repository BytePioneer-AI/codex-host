/**
 * Member Management panel inside Group Settings: per-member cards with identity,
 * inline rename, quick actions, and live Model / Reasoning Effort / Permission Mode controls.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { resolveRemotePeerColor } from "@codexhost/shared-contracts/remote-peers";
import {
  catalogModelForRef,
  harnessModelRefFromKey,
  harnessModelRefKey,
  permissionModeFixedAtCreate,
  type GroupMember,
  type GroupMemberConfigSnapshot,
  type GroupRoom,
  type HarnessModelCatalog,
  type HarnessModelRef,
  type HarnessThinkingOption,
} from "@codexhost/shared-contracts";
import type { SessionId, SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  IconCheckOutlineRegular,
  IconEditOutlineRegular,
  IconPlusOutlineRegular,
  IconTrashOutlineRegular,
  IconWarningOutlineRegular,
  PermissionIconFullAccessRegular,
  PermissionIconReadOnlyRegular,
  PermissionIconWorkspaceWriteRegular,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { SelectField, type SelectFieldOption } from "../SelectField.tsx";
import { RoleHarnessIcon } from "../roles/RoleHarnessIcon.tsx";
import { groupsApi } from "./api.ts";
import {
  deriveMemberRuntimeStatus,
  isGroupMemberVisibleInSidebar,
  resolveMemberHost,
  type RemotePeerSummaryLike,
} from "./derive.ts";
import { MemberAvatar } from "./GroupAvatarStack.tsx";
import { useImeGuard } from "./ime-guard.ts";
import { getRoomMemberConfigCache } from "./member-config-cache.ts";
import type { GroupStore } from "./store.ts";
import type { MemberOrder } from "./group-members.ts";
import { SortableMemberList } from "./SortableMemberList.tsx";
import css from "./GroupMemberManagement.module.css";

export interface GroupMemberManagementProps {
  readonly room: GroupRoom;
  readonly memberOrder: MemberOrder;
  readonly members: readonly GroupMember[];
  readonly effectiveLeaderMemberId?: string | undefined;
  readonly sessionList: SessionListState;
  readonly sessionStatuses: SessionStatusSnapshot;
  readonly workspacesSnapshot?:
    | (Pick<WorkspaceSnapshot, "items"> &
        Partial<Pick<WorkspaceSnapshot, "pinnedSessionIds" | "archivedSessionIds">>)
    | undefined;
  readonly peersByHostId?: ReadonlyMap<string, RemotePeerSummaryLike> | undefined;
  readonly reconnectingPeerIds?: ReadonlySet<string> | undefined;
  readonly onReconnectPeer?: ((peerId: string) => Promise<void>) | undefined;
  readonly groupStore: GroupStore;
  readonly harnessLabelOf: (harnessId: string) => string;
  readonly active: boolean;
  readonly hideHeader?: boolean | undefined;
  readonly memberSidebarVisibilitySupported: boolean;
  readonly canAddMembers: boolean;
  readonly addMemberDisabled?: boolean | undefined;
  readonly addMemberDisabledReason?: string | undefined;
  readonly actionsDisabled?: boolean | undefined;
  readonly onOpenAddMember: () => void;
  readonly onJumpMemberThread: (member: GroupMember) => void;
  readonly onRequestRemoveMember: (member: GroupMember) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

function EyeIcon(): ReactNode {
  return (
    <svg width={13} height={13} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M1.5 8c1.1-3.05 3.68-4.75 6.5-4.75S13.4 4.95 14.5 8c-1.1 3.05-3.68 4.75-6.5 4.75S2.6 11.05 1.5 8Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="8" cy="8" r="2.1" fill="currentColor" />
    </svg>
  );
}

function EyeOffIcon(): ReactNode {
  return (
    <svg width={13} height={13} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M2.2 2.2L13.8 13.8M6.53 6.53a2.1 2.1 0 0 0 2.94 2.94M4.3 4.35C2.96 5.28 1.98 6.62 1.5 8c1.1 3.05 3.68 4.75 6.5 4.75 1.15 0 2.23-.28 3.2-.78M7.34 3.3c.22-.03.44-.05.66-.05 2.82 0 5.4 1.7 6.5 4.75-.38 1.05-1 2-1.82 2.75"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function OpenThreadIcon(): ReactNode {
  return (
    <svg width={13} height={13} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M6.2 3.5H4.4A1.4 1.4 0 0 0 3 4.9v6.7A1.4 1.4 0 0 0 4.4 13h6.7a1.4 1.4 0 0 0 1.4-1.4V9.8M9.3 3H13m0 0v3.7M13 3 7.4 8.6"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function WorktreeIcon(): ReactNode {
  return (
    <svg width={10} height={10} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="4.5" cy="3.75" r="1.75" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="4.5" cy="12.25" r="1.75" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="11.5" cy="6.25" r="1.75" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M4.5 5.5v5M4.5 9.2c0-1.6 1.2-2.95 3.2-2.95h2.05"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  );
}

function isDangerousPermission(modeId: string | undefined, dangerous?: boolean): boolean {
  if (dangerous === true) return true;
  if (dangerous === false) return false;
  const normalized = (modeId ?? "").toLowerCase();
  return (
    normalized.includes("full-access") ||
    normalized.includes("fullaccess") ||
    normalized.includes("bypass") ||
    normalized.includes("yolo") ||
    normalized.includes("danger") ||
    normalized.includes("skip")
  );
}

function permissionModeIcon(modeId: string | undefined, dangerous?: boolean, size = 12): ReactNode {
  if (isDangerousPermission(modeId, dangerous)) {
    return <PermissionIconFullAccessRegular size={size} className={css.permissionDangerIcon} />;
  }
  const normalized = (modeId ?? "").toLowerCase();
  if (
    normalized.includes("read-only") ||
    normalized.includes("readonly") ||
    normalized === "plan"
  ) {
    return <PermissionIconReadOnlyRegular size={size} />;
  }
  return <PermissionIconWorkspaceWriteRegular size={size} />;
}

function buildModelOptions(
  catalog: HarnessModelCatalog | undefined,
  effectiveModel: HarnessModelRef | undefined,
  resolvedModelLabel: string | undefined,
): SelectFieldOption<string>[] {
  const options: SelectFieldOption<string>[] = [];
  const seen = new Set<string>();
  for (const model of catalog?.models ?? []) {
    const baseKey = harnessModelRefKey(model.ref);
    if (!seen.has(baseKey)) {
      seen.add(baseKey);
      options.push({ value: baseKey, label: model.label });
    }
    if (model.fastModel) {
      const fastKey = harnessModelRefKey(model.fastModel);
      if (!seen.has(fastKey)) {
        seen.add(fastKey);
        options.push({
          value: fastKey,
          label: `${model.label} · ${model.fastModel.serviceTier === "ultrafast" ? "Ultrafast" : "Fast"}`,
        });
      }
    }
  }
  if (effectiveModel) {
    const activeKey = harnessModelRefKey(effectiveModel);
    if (!seen.has(activeKey)) {
      options.unshift({
        value: activeKey,
        label: resolvedModelLabel ?? effectiveModel.id,
      });
    }
  }
  return options;
}

export function resolveThinkingOptionsForSnapshot(
  snapshot: GroupMemberConfigSnapshot | undefined,
): readonly HarnessThinkingOption[] {
  if (!snapshot) return [];
  if (snapshot.availableThinkingOptions !== undefined) {
    return snapshot.availableThinkingOptions;
  }
  const catalog = snapshot.catalog;
  if (!catalog || catalog.thinkingOptions.length === 0) return [];
  const matched = catalogModelForRef(catalog, snapshot.effectiveModel ?? catalog.defaultModel);
  if (matched?.supportedThinkingOptionIds) {
    const allowed = new Set(matched.supportedThinkingOptionIds);
    return catalog.thinkingOptions.filter((opt) => allowed.has(opt.id));
  }
  return catalog.thinkingOptionsScope === "activeModel" ? catalog.thinkingOptions : [];
}

export function resolveMemberSidebarVisibilityTooltipKey(
  visibleInSidebar: boolean,
  pinnedInSidebar: boolean,
):
  | "member.sidebarVisibleTooltip"
  | "member.sidebarHiddenTooltip"
  | "member.sidebarHiddenPinnedTooltip" {
  if (visibleInSidebar) return "member.sidebarVisibleTooltip";
  return pinnedInSidebar ? "member.sidebarHiddenPinnedTooltip" : "member.sidebarHiddenTooltip";
}

function normalizePathCompare(p: string | undefined): string {
  return (p ?? "").replace(/^\/private(\/(?:tmp|var)\/)/u, "$1").replace(/[\\/]+$/u, "");
}

export function GroupMemberManagement({
  room,
  memberOrder,
  members,
  effectiveLeaderMemberId,
  sessionList,
  sessionStatuses,
  workspacesSnapshot,
  peersByHostId,
  reconnectingPeerIds,
  onReconnectPeer,
  groupStore,
  harnessLabelOf,
  active,
  hideHeader = false,
  memberSidebarVisibilitySupported,
  canAddMembers,
  addMemberDisabled = false,
  addMemberDisabledReason,
  actionsDisabled = false,
  onOpenAddMember,
  onJumpMemberThread,
  onRequestRemoveMember,
  t,
}: GroupMemberManagementProps): ReactNode {
  const memberConfigCache = getRoomMemberConfigCache(groupStore);
  const pinnedSessionIds = useMemo(
    () => new Set<string>(workspacesSnapshot?.pinnedSessionIds ?? []),
    [workspacesSnapshot?.pinnedSessionIds],
  );
  const archivedSessionIds = useMemo(
    () => new Set<string>(workspacesSnapshot?.archivedSessionIds ?? []),
    [workspacesSnapshot?.archivedSessionIds],
  );
  const [editingNameId, setEditingNameId] = useState<string | null>(null);
  const [nameDrafts, setNameDrafts] = useState<Record<string, string>>({});
  const [savingNameId, setSavingNameId] = useState<string | null>(null);
  const [configsByMemberId, setConfigsByMemberId] = useState<
    Readonly<Record<string, GroupMemberConfigSnapshot>>
  >(() => memberConfigCache.getSnapshot(room.roomId).snapshots);
  const [configState, setConfigState] = useState<
    "idle" | "loading" | "ready" | "unsupported" | "error"
  >(() => memberConfigCache.getSnapshot(room.roomId).status);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [savingConfigByMember, setSavingConfigByMember] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [savedMemberIds, setSavedMemberIds] = useState<ReadonlySet<string>>(() => new Set());
  const [memberErrors, setMemberErrors] = useState<Record<string, string>>({});

  const inspectSeqRef = useRef(0);
  const visibilityToggleSeqRef = useRef<Map<string, number>>(new Map());
  const savedTimersRef = useRef<Map<string, number>>(new Map());
  const activeRoomIdRef = useRef(room.roomId);
  activeRoomIdRef.current = room.roomId;
  const ime = useImeGuard(`${room.roomId}:${String(active)}:${editingNameId ?? ""}`);

  const memberKey = useMemo(
    () => members.map((m) => `${m.memberId}:${m.threadId}:${m.harnessId}`).join("|"),
    [members],
  );

  const clearSavedTimers = useCallback((): void => {
    for (const timer of savedTimersRef.current.values()) {
      window.clearTimeout(timer);
    }
    savedTimersRef.current.clear();
  }, []);

  useEffect(() => () => clearSavedTimers(), [clearSavedTimers]);

  useEffect(() => {
    const syncFromCache = (): void => {
      const cached = memberConfigCache.getSnapshot(room.roomId);
      setConfigsByMemberId(cached.snapshots);
      if (cached.status === "ready" || cached.status === "unsupported") {
        setConfigState(cached.status);
        setGlobalError(null);
      }
    };
    setEditingNameId(null);
    setNameDrafts({});
    const cached = memberConfigCache.getSnapshot(room.roomId);
    setConfigsByMemberId(cached.snapshots);
    setConfigState(cached.status);
    setGlobalError(null);
    setMemberErrors({});
    setSavingConfigByMember(new Set());
    setSavedMemberIds(new Set());
    clearSavedTimers();
    return memberConfigCache.subscribe(room.roomId, syncFromCache);
  }, [memberConfigCache, room.roomId, clearSavedTimers]);

  const loadMemberConfigs = useCallback(
    async (memberId?: string): Promise<void> => {
      const targetRoomId = room.roomId;
      const seq = ++inspectSeqRef.current;
      if (memberId === undefined) {
        const cached = memberConfigCache.getSnapshot(targetRoomId);
        if (cached.status === "unsupported") {
          setConfigState("unsupported");
          return;
        }
        // Only enter loading state for members without cached snapshots so cached cards never flash skeletons.
        setConfigState("loading");
        setGlobalError(null);
      }
      try {
        const next = await memberConfigCache.inspect(targetRoomId, memberId);
        if (activeRoomIdRef.current !== targetRoomId) return;
        if (memberId === undefined && inspectSeqRef.current !== seq) return;
        setConfigsByMemberId(next.snapshots);
        setConfigState(next.status);
      } catch (error: unknown) {
        if (activeRoomIdRef.current !== targetRoomId) return;
        if (memberId === undefined && inspectSeqRef.current !== seq) return;
        const message = error instanceof Error ? error.message : String(error);
        if (memberId !== undefined) {
          setMemberErrors((prev) => ({
            ...prev,
            [memberId]: t("settings.members.inspectError", { message }),
          }));
        } else {
          const cached = memberConfigCache.getSnapshot(targetRoomId);
          setConfigState(Object.keys(cached.snapshots).length > 0 ? "ready" : "error");
          setGlobalError(t("settings.members.loadFailed"));
        }
      }
    },
    [memberConfigCache, room.roomId, t],
  );

  useEffect(() => {
    if (!active || members.length === 0) return;
    void loadMemberConfigs();
  }, [active, room.roomId, memberKey, members.length, loadMemberConfigs]);

  const flashSaved = useCallback((memberId: string): void => {
    const existing = savedTimersRef.current.get(memberId);
    if (existing !== undefined) window.clearTimeout(existing);
    setSavedMemberIds((prev) => {
      if (prev.has(memberId)) return prev;
      const next = new Set(prev);
      next.add(memberId);
      return next;
    });
    const timer = window.setTimeout(() => {
      savedTimersRef.current.delete(memberId);
      setSavedMemberIds((prev) => {
        if (!prev.has(memberId)) return prev;
        const next = new Set(prev);
        next.delete(memberId);
        return next;
      });
    }, 1800);
    savedTimersRef.current.set(memberId, timer);
  }, []);

  const cancelInlineEdit = (memberId: string): void => {
    setEditingNameId((prev) => (prev === memberId ? null : prev));
    setNameDrafts((prev) => {
      if (!(memberId in prev)) return prev;
      const { [memberId]: _cleared, ...rest } = prev;
      return rest;
    });
  };

  const saveInlineMemberName = async (member: GroupMember): Promise<void> => {
    const draft = (nameDrafts[member.memberId] ?? member.displayName).trim();
    if (!draft || draft === member.displayName) {
      cancelInlineEdit(member.memberId);
      return;
    }
    if (savingNameId !== null) {
      return;
    }
    setSavingNameId(member.memberId);
    setMemberErrors((prev) => {
      const { [member.memberId]: _cleared, ...rest } = prev;
      return rest;
    });
    try {
      await groupStore.updateMember({
        roomId: room.roomId,
        memberId: member.memberId,
        displayName: draft,
      });
      cancelInlineEdit(member.memberId);
      flashSaved(member.memberId);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      setMemberErrors((prev) => ({ ...prev, [member.memberId]: message }));
    } finally {
      setSavingNameId(null);
    }
  };

  const toggleMemberSidebarVisibility = async (member: GroupMember): Promise<void> => {
    if (!memberSidebarVisibilitySupported || savingNameId === member.memberId) {
      return;
    }
    const targetRoomId = room.roomId;
    const seq = (visibilityToggleSeqRef.current.get(member.memberId) ?? 0) + 1;
    visibilityToggleSeqRef.current.set(member.memberId, seq);
    setMemberErrors((prev) => {
      const { [member.memberId]: _cleared, ...rest } = prev;
      return rest;
    });
    try {
      await groupStore.updateMember({
        roomId: targetRoomId,
        memberId: member.memberId,
        showInSidebar: !isGroupMemberVisibleInSidebar(member),
      });
      if (
        activeRoomIdRef.current !== targetRoomId ||
        visibilityToggleSeqRef.current.get(member.memberId) !== seq
      ) {
        return;
      }
      setMemberErrors((prev) => {
        if (!(member.memberId in prev)) return prev;
        const { [member.memberId]: _cleared, ...rest } = prev;
        return rest;
      });
    } catch (err: unknown) {
      if (
        activeRoomIdRef.current !== targetRoomId ||
        visibilityToggleSeqRef.current.get(member.memberId) !== seq
      ) {
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      setMemberErrors((prev) => ({ ...prev, [member.memberId]: message }));
    }
  };

  const applyMemberConfigPatch = async (
    member: GroupMember,
    patch: {
      readonly model?: HarnessModelRef;
      readonly thinkingOptionId?: string;
      readonly permissionModeId?: string;
    },
  ): Promise<void> => {
    if (savingConfigByMember.has(member.memberId)) return;
    const targetRoomId = room.roomId;
    setSavingConfigByMember((prev) => new Set(prev).add(member.memberId));
    setMemberErrors((prev) => {
      const { [member.memberId]: _cleared, ...rest } = prev;
      return rest;
    });
    try {
      const updated = await groupsApi.updateMemberConfig({
        roomId: targetRoomId,
        memberId: member.memberId,
        ...patch,
      });
      if (activeRoomIdRef.current !== targetRoomId) return;
      const conf = updated.configuration;
      const applyConf = (current: GroupMemberConfigSnapshot): GroupMemberConfigSnapshot => {
        const nextAvailableThinking =
          conf.availableThinkingOptions ??
          (patch.model !== undefined ? undefined : current.availableThinkingOptions);
        return {
          ...current,
          ...(conf.effectiveModel ? { effectiveModel: conf.effectiveModel } : {}),
          ...(conf.resolvedModelLabel ? { resolvedModelLabel: conf.resolvedModelLabel } : {}),
          ...(conf.effectiveThinkingOptionId !== undefined
            ? { effectiveThinkingOptionId: conf.effectiveThinkingOptionId }
            : patch.model !== undefined
              ? { effectiveThinkingOptionId: undefined }
              : {}),
          ...(nextAvailableThinking !== undefined
            ? { availableThinkingOptions: nextAvailableThinking }
            : { availableThinkingOptions: undefined }),
          ...(conf.effectivePermissionModeId
            ? { effectivePermissionModeId: conf.effectivePermissionModeId }
            : {}),
          error: undefined,
        };
      };
      memberConfigCache.patchMember(targetRoomId, member.memberId, applyConf);
      setConfigsByMemberId((prev) => {
        const current = prev[member.memberId];
        if (!current) return prev;
        return {
          ...prev,
          [member.memberId]: applyConf(current),
        };
      });
      flashSaved(member.memberId);
    } catch (err: unknown) {
      if (activeRoomIdRef.current !== targetRoomId) return;
      const message = err instanceof Error ? err.message : String(err);
      setMemberErrors((prev) => ({
        ...prev,
        [member.memberId]: t("settings.members.updateFailed", { message }),
      }));
    } finally {
      setSavingConfigByMember((prev) => {
        if (!prev.has(member.memberId)) return prev;
        const next = new Set(prev);
        next.delete(member.memberId);
        return next;
      });
    }
  };

  return (
    <div className={css.section} data-group-member-management="">
      {!hideHeader && (
        <div className={css.headerBar}>
          <span className={css.memberCountSummary}>
            {t("settings.members.countSummary", { count: String(members.length) })}
          </span>

          {canAddMembers && (
            <button
              type="button"
              className={css.addMemberBtn}
              data-group-members-add=""
              disabled={addMemberDisabled}
              title={addMemberDisabled ? addMemberDisabledReason : undefined}
              onClick={onOpenAddMember}
            >
              <IconPlusOutlineRegular size={12} />
              <span>{t("settings.members.add")}</span>
            </button>
          )}
        </div>
      )}

      {members.length === 0 ? (
        <div className={css.emptyState}>{t("settings.members.empty")}</div>
      ) : (
        <SortableMemberList
          room={room}
          order={memberOrder}
          t={t}
          vertical
          className={css.list}
          leading={
            configState === "error" &&
            globalError !== null && (
              <div className={css.globalError} role="alert">
                <span>{globalError}</span>
                <button
                  type="button"
                  className={css.retryLink}
                  onClick={() => void loadMemberConfigs()}
                >
                  {t("retry")}
                </button>
              </div>
            )
          }
        >
          {(member, drag) => {
            const draft = nameDrafts[member.memberId] ?? member.displayName;
            const trimmed = draft.trim();
            const dirty = trimmed.length > 0 && trimmed !== member.displayName;
            const runtime = deriveMemberRuntimeStatus(member, sessionList, sessionStatuses);
            const memberHost = resolveMemberHost(member, room, workspacesSnapshot, peersByHostId);
            const showHostBadge = room.remote === undefined && memberHost.isRemote;
            const isMemberOffline = memberHost.isRemote && !memberHost.online;
            const snapshot = configsByMemberId[member.memberId];
            const isBusy =
              runtime.status === "running" ||
              runtime.status === "needs-you" ||
              snapshot?.running === true;
            const nameBusy = savingNameId === member.memberId;
            const configBusy = savingConfigByMember.has(member.memberId);
            const configDisabled = isBusy || configBusy || isMemberOffline;
            const justSaved = savedMemberIds.has(member.memberId);
            const visibleInSidebar = isGroupMemberVisibleInSidebar(member);
            const pinnedInSidebar =
              !archivedSessionIds.has(member.threadId) && pinnedSessionIds.has(member.threadId);
            const visibilityLabel = t(
              resolveMemberSidebarVisibilityTooltipKey(visibleInSidebar, pinnedInSidebar),
            );
            const isLeader = effectiveLeaderMemberId === member.memberId;
            const memberCwd =
              snapshot?.cwd ??
              member.cwd ??
              sessionList.byId[member.threadId as SessionId]?.cwd ??
              undefined;
            const hasDistinctWorktree =
              !memberHost.isRemote &&
              memberCwd !== undefined &&
              normalizePathCompare(memberCwd) !== "" &&
              normalizePathCompare(room.defaultCwd) !== "" &&
              normalizePathCompare(memberCwd) !== normalizePathCompare(room.defaultCwd);
            const roleName =
              member.roleSnapshot?.name &&
              member.roleSnapshot.name.trim() !== member.displayName.trim()
                ? member.roleSnapshot.name
                : undefined;

            const capabilities = snapshot?.capabilities;
            const modelOptions = buildModelOptions(
              snapshot?.catalog,
              snapshot?.effectiveModel,
              snapshot?.resolvedModelLabel,
            );
            const activeModelRef = snapshot?.effectiveModel ?? snapshot?.catalog?.defaultModel;
            const activeModelKey = activeModelRef ? harnessModelRefKey(activeModelRef) : "";
            const canSelectModel = capabilities?.selectModel === true && modelOptions.length > 0;
            const showReadOnlyModel =
              !canSelectModel &&
              (snapshot?.effectiveModel !== undefined ||
                snapshot?.resolvedModelLabel !== undefined);
            const showModelField = canSelectModel || showReadOnlyModel;

            const thinkingOptions = resolveThinkingOptionsForSnapshot(snapshot);
            const activeThinkingId =
              snapshot?.effectiveThinkingOptionId ??
              (thinkingOptions.some((o) => o.id === snapshot?.catalog?.defaultThinkingOptionId)
                ? snapshot?.catalog?.defaultThinkingOptionId
                : undefined) ??
              "";
            const canSelectThinking =
              capabilities?.selectThinkingOption === true && thinkingOptions.length > 0;
            const showReadOnlyThinking =
              !canSelectThinking && snapshot?.effectiveThinkingOptionId !== undefined;
            const showThinkingField = canSelectThinking || showReadOnlyThinking;

            const permissionModes = snapshot?.permissionModes?.modes ?? [];
            const hasPermissionConcept =
              capabilities?.selectPermissionMode === true && permissionModes.length > 0;
            const permissionFixed =
              hasPermissionConcept && permissionModeFixedAtCreate(capabilities);
            const activePermissionId =
              snapshot?.effectivePermissionModeId ?? snapshot?.permissionModes?.defaultModeId ?? "";
            const activePermissionMode = permissionModes.find((m) => m.id === activePermissionId);
            const showPermissionField = hasPermissionConcept;

            const showControlsSection =
              isMemberOffline ||
              (configState === "loading" && snapshot === undefined
                ? true
                : configState !== "unsupported" &&
                  (showModelField ||
                    showThinkingField ||
                    showPermissionField ||
                    snapshot?.error !== undefined));

            const memberError = memberErrors[member.memberId];

            return (
              <div
                ref={drag.ref}
                style={drag.style}
                role="listitem"
                className={clsx(css.card, runtime.status === "muted" && css.cardMuted)}
                data-group-member-card={member.memberId}
              >
                <div className={css.cardTop}>
                  <button
                    type="button"
                    {...drag.handle}
                    className={css.avatarWrap}
                    aria-label={t("member.reorder", { name: member.displayName })}
                    title={t("member.reorderHint")}
                  >
                    <MemberAvatar member={member} size={30} />
                    {runtime.status !== "idle" && (
                      <span
                        className={clsx(
                          css.avatarStatusDot,
                          runtime.status === "running" && css.dotRunning,
                          runtime.status === "needs-you" && css.dotNeedsYou,
                          runtime.status === "muted" && css.dotMuted,
                        )}
                        aria-hidden="true"
                      />
                    )}
                  </button>

                  <div className={css.identityCol}>
                    <div className={css.nameRow}>
                      {editingNameId === member.memberId ? (
                        <>
                          <input
                            type="text"
                            autoFocus
                            className={clsx(css.nameInput, dirty && css.nameInputDirty)}
                            aria-label={t("member.displayNameLabel")}
                            placeholder={t("member.displayNamePlaceholder")}
                            value={draft}
                            disabled={nameBusy}
                            onChange={(e) => {
                              setNameDrafts((prev) => ({
                                ...prev,
                                [member.memberId]: e.target.value,
                              }));
                              setMemberErrors((prev) => {
                                if (!(member.memberId in prev)) return prev;
                                const { [member.memberId]: _cleared, ...rest } = prev;
                                return rest;
                              });
                            }}
                            onCompositionStart={ime.onCompositionStart}
                            onCompositionEnd={ime.onCompositionEnd}
                            onBlur={() => {
                              ime.onBlur();
                              void saveInlineMemberName(member);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && !ime.isComposing(e)) {
                                e.preventDefault();
                                void saveInlineMemberName(member);
                              } else if (e.key === "Escape") {
                                e.preventDefault();
                                e.stopPropagation();
                                cancelInlineEdit(member.memberId);
                              }
                            }}
                          />
                          {dirty && (
                            <button
                              type="button"
                              className={css.saveNameBtn}
                              disabled={nameBusy}
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => void saveInlineMemberName(member)}
                            >
                              {t("save")}
                            </button>
                          )}
                        </>
                      ) : (
                        <button
                          type="button"
                          className={css.nameTrigger}
                          aria-label={t("settings.members.editName", { name: member.displayName })}
                          disabled={nameBusy}
                          onClick={() => {
                            setEditingNameId(member.memberId);
                            setNameDrafts((prev) => ({
                              ...prev,
                              [member.memberId]: member.displayName,
                            }));
                          }}
                        >
                          <span className={css.nameText}>{member.displayName}</span>
                          <IconEditOutlineRegular size={11} className={css.editNameIcon} />
                        </button>
                      )}
                    </div>

                    <div className={css.metaRow}>
                      <span className={css.harnessChip}>
                        <RoleHarnessIcon
                          harnessId={member.harnessId}
                          hostId={memberHost.hostId}
                          size={11}
                        />
                        <span className={css.harnessName}>{harnessLabelOf(member.harnessId)}</span>
                      </span>

                      {showHostBadge && memberHost.hostId !== undefined && (
                        <span
                          className={clsx(css.hostPill, isMemberOffline && css.hostPillOffline)}
                          data-color={resolveRemotePeerColor(memberHost.hostId, memberHost.color)}
                          data-member-host-badge={memberHost.hostId}
                          title={memberHost.displayName}
                        >
                          <span className={css.hostPillDot} aria-hidden="true" />
                          <span className={css.hostPillName}>{memberHost.displayName}</span>
                        </span>
                      )}

                      {isMemberOffline && (
                        <span className={clsx(css.metaPill, css.statusPillOffline)}>
                          {t(
                            memberHost.state === "connecting"
                              ? "host.state.connecting"
                              : memberHost.state === "auth-error"
                                ? "host.state.auth-error"
                                : memberHost.state === "disabled"
                                  ? "host.state.disabled"
                                  : "host.state.offline",
                          )}
                        </span>
                      )}

                      {isLeader && (
                        <span className={clsx(css.metaPill, css.leaderPill)}>
                          {t("member.leaderBadge")}
                        </span>
                      )}

                      {hasDistinctWorktree && memberCwd !== undefined && (
                        <Tooltip
                          label={t("settings.members.worktreeTooltip", { path: memberCwd })}
                          side="top"
                          portal
                        >
                          <span className={clsx(css.metaPill, css.worktreePill)}>
                            <WorktreeIcon />
                            <span>{t("settings.members.worktreeBadge")}</span>
                          </span>
                        </Tooltip>
                      )}

                      {member.replyFailure && (
                        <span className={clsx(css.metaPill, css.statusPillNeedsYou)}>
                          {t("member.replyFailed", { count: member.replyFailure.count })}
                        </span>
                      )}
                      {runtime.status === "running" && (
                        <span className={clsx(css.metaPill, css.statusPillRunning)}>
                          {t("member.status.running")}
                        </span>
                      )}
                      {runtime.status === "needs-you" && (
                        <span className={clsx(css.metaPill, css.statusPillNeedsYou)}>
                          {t("member.status.needs-you")}
                        </span>
                      )}
                      {runtime.status === "muted" && (
                        <span className={clsx(css.metaPill, css.statusPillMuted)}>
                          {t("member.status.muted")}
                        </span>
                      )}

                      {roleName !== undefined && (
                        <span className={css.roleNote} title={roleName}>
                          · {roleName}
                        </span>
                      )}

                      {configBusy && (
                        <span className={css.savingPill}>{t("settings.members.saving")}</span>
                      )}
                      {!configBusy && justSaved && (
                        <span className={css.savedPill} data-member-config-saved={member.memberId}>
                          <IconCheckOutlineRegular size={10} />
                          <span>{t("settings.members.saved")}</span>
                        </span>
                      )}
                    </div>
                  </div>

                  <div className={css.actionsGroup}>
                    <Tooltip
                      label={t("member.jumpTooltip", { name: member.displayName })}
                      side="top"
                      align="end"
                      portal
                    >
                      <button
                        type="button"
                        className={css.actionIconBtn}
                        aria-label={t("member.openThread")}
                        data-member-open-thread={member.memberId}
                        disabled={actionsDisabled}
                        onClick={() => {
                          if (actionsDisabled) return;
                          onJumpMemberThread(member);
                        }}
                      >
                        <OpenThreadIcon />
                      </button>
                    </Tooltip>

                    {memberSidebarVisibilitySupported && (
                      <Tooltip label={visibilityLabel} side="top" align="end" portal>
                        <button
                          type="button"
                          className={clsx(
                            css.actionIconBtn,
                            visibleInSidebar && css.actionIconBtnActive,
                          )}
                          aria-label={visibilityLabel}
                          aria-pressed={visibleInSidebar}
                          data-member-sidebar-toggle={member.memberId}
                          disabled={nameBusy}
                          onClick={() => void toggleMemberSidebarVisibility(member)}
                        >
                          {visibleInSidebar ? <EyeIcon /> : <EyeOffIcon />}
                        </button>
                      </Tooltip>
                    )}

                    <Tooltip label={t("member.remove")} side="top" align="end" portal>
                      <button
                        type="button"
                        className={clsx(css.actionIconBtn, css.actionIconBtnDanger)}
                        aria-label={t("member.remove")}
                        disabled={nameBusy}
                        onClick={() => onRequestRemoveMember(member)}
                      >
                        <IconTrashOutlineRegular size={13} />
                      </button>
                    </Tooltip>
                  </div>
                </div>

                {showControlsSection && (
                  <>
                    <div className={css.controlsDivider} />
                    {configState === "loading" && snapshot === undefined ? (
                      <div
                        className={css.skeletonRow}
                        aria-busy="true"
                        aria-label={t("settings.members.loading")}
                      >
                        <div className={clsx(css.skeletonBar, css.skeletonBarWide)} />
                        <div className={clsx(css.skeletonBar, css.skeletonBarNarrow)} />
                        <div className={clsx(css.skeletonBar, css.skeletonBarMedium)} />
                      </div>
                    ) : (
                      <>
                        {(showModelField || showThinkingField || showPermissionField) && (
                          <div className={css.inlineParamsBarWrap}>
                            <div className={css.inlineParamsBar}>
                              {showModelField && (
                                <span className={css.inlineParamItem}>
                                  {canSelectModel ? (
                                    <Tooltip label={t("settings.members.model")} side="top" portal>
                                      <div
                                        className={clsx(css.selectField, css.selectFieldModel)}
                                        data-member-model-select={member.memberId}
                                      >
                                        <SelectField<string>
                                          size="sm"
                                          portal
                                          className={css.inlineSelect}
                                          menuLabel={t("settings.members.model")}
                                          ariaLabel={`${member.displayName} ${t("settings.members.model")}`}
                                          placeholder={t("settings.members.modelPlaceholder")}
                                          value={activeModelKey}
                                          options={modelOptions}
                                          disabled={configDisabled}
                                          onChange={(nextKey) => {
                                            const modelRef = harnessModelRefFromKey(nextKey);
                                            void applyMemberConfigPatch(member, {
                                              model: modelRef,
                                            });
                                          }}
                                        />
                                      </div>
                                    </Tooltip>
                                  ) : (
                                    <Tooltip
                                      label={t("settings.members.modelReadOnly")}
                                      side="top"
                                      portal
                                    >
                                      <div className={clsx(css.readOnlyChip, css.selectFieldModel)}>
                                        <span className={css.readOnlyText}>
                                          {snapshot?.resolvedModelLabel ??
                                            snapshot?.effectiveModel?.id ??
                                            t("settings.members.modelPlaceholder")}
                                        </span>
                                      </div>
                                    </Tooltip>
                                  )}
                                </span>
                              )}

                              {showThinkingField && (
                                <span className={css.inlineParamItem}>
                                  {canSelectThinking ? (
                                    <Tooltip
                                      label={t("settings.members.thinking")}
                                      side="top"
                                      portal
                                    >
                                      <div
                                        className={clsx(css.selectField, css.selectFieldThinking)}
                                        data-member-thinking-select={member.memberId}
                                      >
                                        <SelectField<string>
                                          size="sm"
                                          portal
                                          className={css.inlineSelect}
                                          menuLabel={t("settings.members.thinking")}
                                          ariaLabel={`${member.displayName} ${t("settings.members.thinking")}`}
                                          placeholder={t("settings.members.thinkingPlaceholder")}
                                          value={activeThinkingId}
                                          options={thinkingOptions.map((option) => ({
                                            value: option.id,
                                            label: option.label,
                                          }))}
                                          disabled={configDisabled}
                                          onChange={(nextThinking) => {
                                            void applyMemberConfigPatch(member, {
                                              thinkingOptionId: nextThinking,
                                            });
                                          }}
                                        />
                                      </div>
                                    </Tooltip>
                                  ) : (
                                    <Tooltip
                                      label={t("settings.members.thinking")}
                                      side="top"
                                      portal
                                    >
                                      <div
                                        className={clsx(css.readOnlyChip, css.selectFieldThinking)}
                                      >
                                        <span className={css.readOnlyText}>
                                          {activeThinkingId ||
                                            t("settings.members.thinkingPlaceholder")}
                                        </span>
                                      </div>
                                    </Tooltip>
                                  )}
                                </span>
                              )}

                              {showPermissionField && (
                                <span className={css.inlineParamItem}>
                                  {permissionFixed ? (
                                    <Tooltip
                                      label={t("settings.members.permissionFixedAtCreateHint")}
                                      side="top"
                                      portal
                                    >
                                      <div
                                        className={clsx(
                                          css.readOnlyChip,
                                          css.selectFieldPermission,
                                        )}
                                        data-member-permission-readonly={member.memberId}
                                      >
                                        {permissionModeIcon(
                                          activePermissionId,
                                          activePermissionMode?.dangerous,
                                          12,
                                        )}
                                        <span className={css.readOnlyText}>
                                          {activePermissionMode?.label ??
                                            (activePermissionId ||
                                              t("settings.members.permissionPlaceholder"))}
                                        </span>
                                        <span className={css.readOnlyTag}>
                                          {t("settings.members.permissionFixedAtCreate")}
                                        </span>
                                      </div>
                                    </Tooltip>
                                  ) : (
                                    <Tooltip
                                      label={t("settings.members.permission")}
                                      side="top"
                                      portal
                                    >
                                      <div
                                        className={clsx(css.selectField, css.selectFieldPermission)}
                                        data-member-permission-select={member.memberId}
                                      >
                                        <SelectField<string>
                                          size="sm"
                                          portal
                                          className={css.inlineSelect}
                                          menuLabel={t("settings.members.permission")}
                                          ariaLabel={`${member.displayName} ${t("settings.members.permission")}`}
                                          placeholder={t("settings.members.permissionPlaceholder")}
                                          leadingIcon={permissionModeIcon(
                                            activePermissionId,
                                            activePermissionMode?.dangerous,
                                            12,
                                          )}
                                          value={activePermissionId}
                                          options={permissionModes.map((mode) => ({
                                            value: mode.id,
                                            label: mode.label,
                                            icon: permissionModeIcon(mode.id, mode.dangerous, 13),
                                          }))}
                                          disabled={configDisabled}
                                          onChange={(nextModeId) => {
                                            void applyMemberConfigPatch(member, {
                                              permissionModeId: nextModeId,
                                            });
                                          }}
                                        />
                                      </div>
                                    </Tooltip>
                                  )}
                                </span>
                              )}
                            </div>
                          </div>
                        )}

                        {isBusy &&
                          (canSelectModel ||
                            canSelectThinking ||
                            (showPermissionField && !permissionFixed)) && (
                            <div className={clsx(css.inlineNotice, css.inlineNoticeBusy)}>
                              <span className={css.inlineNoticeBody}>
                                {t("settings.members.busyHint")}
                              </span>
                            </div>
                          )}

                        {isMemberOffline && (
                          <div
                            className={clsx(css.inlineNotice, css.inlineNoticeError)}
                            role="status"
                          >
                            <span className={css.inlineNoticeBody}>
                              <IconWarningOutlineRegular
                                size={12}
                                className={css.inlineNoticeIcon}
                              />
                              <span>
                                {t("host.memberOfflineConfigHint", {
                                  host: memberHost.displayName,
                                })}
                              </span>
                            </span>
                            {memberHost.peerId !== undefined &&
                              memberHost.state !== "disabled" &&
                              onReconnectPeer !== undefined && (
                                <button
                                  type="button"
                                  className={css.retryLink}
                                  disabled={reconnectingPeerIds?.has(memberHost.peerId) === true}
                                  onClick={() => {
                                    const peerId = memberHost.peerId;
                                    if (!peerId) return;
                                    void onReconnectPeer(peerId)
                                      .then(() => loadMemberConfigs(member.memberId))
                                      .catch((err: unknown) => {
                                        const msg =
                                          err instanceof Error ? err.message : String(err);
                                        setMemberErrors((prev) => ({
                                          ...prev,
                                          [member.memberId]: t("host.reconnectFailed", {
                                            host: memberHost.displayName,
                                            message: msg,
                                          }),
                                        }));
                                      });
                                  }}
                                >
                                  {reconnectingPeerIds?.has(memberHost.peerId)
                                    ? t("host.reconnecting")
                                    : t("host.reconnect")}
                                </button>
                              )}
                          </div>
                        )}

                        {!isMemberOffline &&
                          snapshot?.error !== undefined &&
                          memberError === undefined && (
                            <div
                              className={clsx(css.inlineNotice, css.inlineNoticeError)}
                              role="alert"
                            >
                              <span className={css.inlineNoticeBody}>
                                <IconWarningOutlineRegular
                                  size={12}
                                  className={css.inlineNoticeIcon}
                                />
                                <span>
                                  {t("settings.members.inspectError", { message: snapshot.error })}
                                </span>
                              </span>
                              <button
                                type="button"
                                className={css.retryLink}
                                onClick={() => void loadMemberConfigs(member.memberId)}
                              >
                                {t("retry")}
                              </button>
                            </div>
                          )}
                      </>
                    )}
                  </>
                )}

                {memberError !== undefined && (
                  <div className={clsx(css.inlineNotice, css.inlineNoticeError)} role="alert">
                    <span className={css.inlineNoticeBody}>
                      <IconWarningOutlineRegular size={12} className={css.inlineNoticeIcon} />
                      <span>{memberError}</span>
                    </span>
                  </div>
                )}
              </div>
            );
          }}
        </SortableMemberList>
      )}
    </div>
  );
}
