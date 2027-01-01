import {
  harnessThinkingOptionIdSchema,
  isKnownHarnessDefaultModel,
  roleModelToSelectionKey,
  selectionKeyToRoleModel,
  type AgentRole,
  type GroupCreateMemberInput,
  type HarnessPermissionModeId,
  type RoleAccentColor,
  type RoleAvatar as RoleAvatarRef,
} from "@codexhost/shared-contracts";
import type { ModelCatalog, ModelProviderGroup } from "@deepseek-ai/dsh-api-remotes/client";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import { roleModelDisplayLabel } from "../roles/role-model-speed.ts";
import type { GroupCreateSeed } from "./group-create-seed.ts";
import { remoteDraftTarget } from "./remote-draft-workspace.ts";

export interface DraftMember {
  readonly key: string;
  readonly copyIndex?: number | undefined;
  readonly kind: "role" | "harness" | "existing";
  readonly hostId?: string | undefined;
  readonly hostDisplayName?: string | undefined;
  readonly hostColor?: string | undefined;
  readonly hostUnpaired?: boolean | undefined;
  readonly cwd?: string | undefined;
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

export function harnessDisplayName(catalog: ModelCatalog | null, harnessId: string): string {
  return (
    catalog?.groups.find((g) => g.id === harnessId)?.name ??
    catalog?.failures?.find((f) => f.id === harnessId)?.name ??
    catalog?.notInstalled?.find((n) => n.id === harnessId)?.name ??
    harnessId
  );
}

export function roleModelDisplayName(
  catalog: ModelCatalog | null,
  harnessId: string,
  model: string | undefined,
): string | undefined {
  if (!model?.trim()) return undefined;
  const group = catalog?.groups.find((g) => g.id === harnessId);
  let key = model;
  try {
    key = roleModelToSelectionKey(model);
  } catch {
    /* display the raw Role model when unparseable */
  }
  return roleModelDisplayLabel(group?.models ?? [], key) ?? model;
}

export function resolveThinkingEfforts(group: ModelProviderGroup, chosenModel: string) {
  const target =
    chosenModel.length > 0 ? group.models.find((m) => m.id === chosenModel) : group.models[0];
  return target?.reasoning?.efforts ?? [];
}

export function resolveHarnessDefaultModelLabel(group: ModelProviderGroup): string | undefined {
  if (!isKnownHarnessDefaultModel(group.id, group.defaultModelId)) return undefined;
  const explicitLabel = group.defaultModelLabel?.trim();
  if (explicitLabel) return explicitLabel;
  const matched = group.models.find((m) => m.id === group.defaultModelId);
  return matched?.name.trim() || group.defaultModelId || undefined;
}

export type DraftMemberTargetIssue =
  | {
      readonly kind: "host-unpaired";
      readonly hostLabel: string;
      readonly peerId?: string | undefined;
    }
  | {
      readonly kind: "host-offline";
      readonly hostLabel: string;
      readonly state: string;
      readonly peerId?: string | undefined;
    }
  | {
      readonly kind: "cwd-unavailable";
      readonly cwd: string;
      readonly hostLabel: string;
    }
  | {
      readonly kind: "cwd-check-failed";
      readonly cwd: string;
      readonly hostLabel: string;
    }
  | {
      readonly kind: "roles-check-failed";
      readonly hostId: string;
      readonly hostLabel: string;
    };

export function resolveDraftMemberTargetIssue(input: {
  readonly draft: Pick<
    DraftMember,
    "kind" | "hostId" | "hostDisplayName" | "hostUnpaired" | "copyIndex"
  >;
  readonly itemHostId: string | undefined;
  readonly itemCwd: string;
  readonly localHostLabel: string;
  readonly isRemoteRoom: boolean;
  readonly remotePeersLoaded: boolean;
  readonly peer?:
    | {
        readonly peerId?: string | undefined;
        readonly displayName: string;
        readonly state: string;
        readonly online: boolean;
      }
    | undefined;
  readonly inspection: {
    readonly status: "idle" | "loading" | "ready" | "error";
    readonly exists?: boolean | undefined;
  };
  readonly remoteRolesStatus?: "idle" | "loading" | "ready" | "error" | undefined;
}): DraftMemberTargetIssue | null {
  const {
    draft,
    itemHostId,
    itemCwd,
    localHostLabel,
    isRemoteRoom,
    remotePeersLoaded,
    peer,
    remoteRolesStatus,
  } = input;
  if (draft.kind === "existing") return null;

  if (!isRemoteRoom && itemHostId !== undefined) {
    const hostLabel = peer?.displayName ?? draft.hostDisplayName ?? itemHostId;
    if (draft.hostUnpaired === true || peer?.state === "auth-error") {
      return {
        kind: "host-unpaired",
        hostLabel,
        ...(peer?.peerId !== undefined ? { peerId: peer.peerId } : {}),
      };
    }
    if (peer === undefined) {
      if (remotePeersLoaded) {
        return { kind: "host-unpaired", hostLabel };
      }
      return null;
    }
    if (!peer.online) {
      return {
        kind: "host-offline",
        hostLabel,
        state: peer.state,
        ...(peer.peerId !== undefined ? { peerId: peer.peerId } : {}),
      };
    }
  }

  if (
    draft.copyIndex !== undefined &&
    draft.kind === "role" &&
    itemHostId !== undefined &&
    remoteRolesStatus === "error"
  ) {
    const hostLabel = peer?.displayName ?? draft.hostDisplayName ?? itemHostId;
    return { kind: "roles-check-failed", hostId: itemHostId, hostLabel };
  }

  if (itemCwd.trim().length > 0) {
    const hostLabel =
      itemHostId === undefined
        ? localHostLabel
        : (peer?.displayName ?? draft.hostDisplayName ?? itemHostId);
    if (input.inspection.status === "ready" && input.inspection.exists === false) {
      return { kind: "cwd-unavailable", cwd: itemCwd, hostLabel };
    }
    if (input.inspection.status === "error") {
      return { kind: "cwd-check-failed", cwd: itemCwd, hostLabel };
    }
  }

  return null;
}

/** True while a draft member's remote host pairing, role list, or non-empty target directory check is still in flight. */
export function isDraftMemberTargetPending(input: {
  readonly draft: Pick<DraftMember, "kind" | "hostUnpaired" | "copyIndex">;
  readonly itemHostId: string | undefined;
  readonly itemCwd: string;
  readonly isRemoteRoom: boolean;
  readonly remotePeersLoaded: boolean;
  readonly peer?: { readonly online: boolean } | undefined;
  readonly inspectionStatus: "idle" | "loading" | "ready" | "error";
  readonly localRolesStatus?: "idle" | "loading" | "ready" | "error" | undefined;
  readonly remoteRolesStatus?: "idle" | "loading" | "ready" | "error" | undefined;
}): boolean {
  const { draft, itemHostId, itemCwd, isRemoteRoom, remotePeersLoaded, peer } = input;
  if (draft.kind === "existing") return false;
  if (!isRemoteRoom && itemHostId !== undefined) {
    if (draft.hostUnpaired === true) return false;
    if (peer === undefined) return !remotePeersLoaded;
    if (!peer.online) return false;
  }
  if (draft.copyIndex !== undefined && draft.kind === "role") {
    const roleStatus = itemHostId === undefined ? input.localRolesStatus : input.remoteRolesStatus;
    if (roleStatus === undefined || roleStatus === "idle" || roleStatus === "loading") {
      return true;
    }
  }
  if (itemCwd.trim().length > 0) {
    return input.inspectionStatus === "idle" || input.inspectionStatus === "loading";
  }
  return false;
}

export function cwdInspectionKey(hostId: string | undefined, cwd: string): string {
  return `${hostId ?? "local"}\0${cwd}`;
}

export function hostStateLabelKey(
  state: string,
):
  | "host.state.connected"
  | "host.state.connecting"
  | "host.state.auth-error"
  | "host.state.disabled"
  | "host.state.offline" {
  switch (state) {
    case "connected":
      return "host.state.connected";
    case "connecting":
      return "host.state.connecting";
    case "auth-error":
      return "host.state.auth-error";
    case "disabled":
      return "host.state.disabled";
    default:
      return "host.state.offline";
  }
}

export function defaultLocalCwd(workspaces: WorkspaceSnapshot, sessions: SessionListState): string {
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

export function nextUniqueDisplayName(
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
  while (used.has(`${trimmedBase} ${String(seq)}`.toLowerCase())) seq += 1;
  return `${trimmedBase} ${String(seq)}`;
}

export function buildDraftMembersFromSeed(
  createSeed: GroupCreateSeed | null | undefined,
  nextKey: () => string,
): DraftMember[] {
  return (
    createSeed?.members.map((member, copyIndex) => ({
      key: nextKey(),
      copyIndex,
      kind: member.roleSlug ? "role" : "harness",
      ...(member.hostId !== undefined ? { hostId: member.hostId } : {}),
      ...(member.hostDisplayName !== undefined ? { hostDisplayName: member.hostDisplayName } : {}),
      ...(member.hostColor !== undefined ? { hostColor: member.hostColor } : {}),
      ...(member.hostUnpaired === true ? { hostUnpaired: true } : {}),
      ...(member.cwd !== undefined ? { cwd: member.cwd } : {}),
      roleSlug: member.roleSlug,
      roleAvatar: member.roleSnapshot?.avatar,
      roleAccent: member.roleSnapshot?.accentColor,
      harnessId: member.harnessId,
      defaultName: member.displayName,
      displayName: member.displayName,
      // A copy must not inherit a prior Session's permissions or worktree.
      permissionTouched: true,
      worktree: false,
    })) ?? []
  );
}

export function applyDraftHostChange(
  item: DraftMember,
  nextHost: string,
  peer?: { readonly displayName: string; readonly color?: string | undefined },
): Partial<DraftMember> {
  if (nextHost === "local") {
    return {
      hostId: undefined,
      hostDisplayName: undefined,
      hostColor: undefined,
      hostUnpaired: undefined,
      cwd: item.hostId !== undefined ? "" : item.cwd,
      permissionModeId: undefined,
      permissionTouched: true,
      worktree: false,
    };
  }
  return {
    hostId: nextHost,
    hostDisplayName: peer?.displayName ?? nextHost,
    hostColor: peer?.color,
    hostUnpaired: undefined,
    cwd: item.hostId !== nextHost ? "" : item.cwd,
    permissionModeId: undefined,
    permissionTouched: true,
    worktree: false,
  };
}

export function reconcileCopiedRoleHarnesses(
  prev: DraftMember[],
  localRoles: readonly AgentRole[] | undefined,
  remoteRolesForHost: (hostId: string) => readonly AgentRole[] | undefined,
): DraftMember[] {
  let changed = false;
  const next = prev.map((item) => {
    if (item.copyIndex === undefined || item.kind !== "role") return item;
    const roles = item.hostId === undefined ? localRoles : remoteRolesForHost(item.hostId);
    if (!roles) return item;
    const role = roles.find((candidate) => candidate.slug === item.roleSlug);
    if (!role || role.harnessId === item.harnessId) return item;
    changed = true;
    return {
      ...item,
      harnessId: role.harnessId,
      permissionModeId: undefined,
      permissionTouched: true,
    };
  });
  return changed ? next : prev;
}

export function updateDraftHostAndReconcile(
  prev: DraftMember[],
  key: string,
  nextHost: string,
  peer: { readonly displayName: string; readonly color?: string | undefined } | undefined,
  localRoles: readonly AgentRole[] | undefined,
  remoteRolesForHost: (hostId: string) => readonly AgentRole[] | undefined,
): DraftMember[] {
  const updated = prev.map((entry) =>
    entry.key === key ? { ...entry, ...applyDraftHostChange(entry, nextHost, peer) } : entry,
  );
  return reconcileCopiedRoleHarnesses(updated, localRoles, remoteRolesForHost);
}

export function buildGroupCreateMemberInputs(input: {
  readonly selected: readonly DraftMember[];
  readonly isRemoteRoom: boolean;
  readonly draftHostIdFor: (item: Pick<DraftMember, "hostId">) => string | undefined;
  readonly draftCwdFor: (item: Pick<DraftMember, "hostId" | "cwd">) => string;
  readonly canUseWorktreeFor: (hostId: string | undefined, cwd: string) => boolean;
  readonly harnessGroupFor: (
    hostId: string | undefined,
    harnessId: string | undefined,
  ) => ModelProviderGroup | undefined;
}): GroupCreateMemberInput[] {
  const {
    selected,
    isRemoteRoom,
    draftHostIdFor,
    draftCwdFor,
    canUseWorktreeFor,
    harnessGroupFor,
  } = input;
  return selected.map((item): GroupCreateMemberInput => {
    const displayName = item.displayName.trim() || item.defaultName;
    const itemHostId = draftHostIdFor(item);
    const itemCwd = draftCwdFor(item);
    const itemWorktreeAllowed = canUseWorktreeFor(itemHostId, itemCwd);
    const mixedRemoteFields = remoteDraftTarget(item);
    const explicitLocalCwd =
      !isRemoteRoom && item.hostId === undefined && item.cwd !== undefined && item.cwd.trim()
        ? { cwd: item.cwd.trim() }
        : {};

    if (item.kind === "role" && item.roleSlug !== undefined) {
      return {
        kind: "role",
        roleSlug: item.roleSlug,
        displayName,
        ...mixedRemoteFields,
        ...explicitLocalCwd,
        ...(item.permissionModeId ? { permissionModeId: item.permissionModeId } : {}),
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
    const model = item.model ?? "";
    const group = harnessGroupFor(itemHostId, item.harnessId);
    const validEfforts = group ? resolveThinkingEfforts(group, model) : [];
    const rawThinking = item.thinkingOptionId ?? "";
    const thinkingOptionId =
      rawThinking.trim().length > 0 && validEfforts.some((effort) => effort.id === rawThinking)
        ? rawThinking
        : "";
    return {
      kind: "harness",
      harnessId: item.harnessId ?? "codex",
      displayName,
      ...mixedRemoteFields,
      ...explicitLocalCwd,
      ...(item.permissionModeId ? { permissionModeId: item.permissionModeId } : {}),
      ...(model.trim().length > 0 ? { model: selectionKeyToRoleModel(model) } : {}),
      ...(thinkingOptionId.length > 0
        ? { thinkingOptionId: harnessThinkingOptionIdSchema.parse(thinkingOptionId) }
        : {}),
      ...(itemWorktreeAllowed && item.worktree ? { worktree: true } : {}),
    };
  });
}
