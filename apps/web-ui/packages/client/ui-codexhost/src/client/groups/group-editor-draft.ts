import {
  harnessThinkingOptionIdSchema,
  isKnownHarnessDefaultModel,
  roleModelToSelectionKey,
  selectionKeyToRoleModel,
  type HarnessThinkingOptionId,
  type AgentRole,
  type GroupRoom,
  type HarnessPermissionModeId,
  type RoleAccentColor,
  type RoleAvatar as RoleAvatarRef,
} from "@codexhost/shared-contracts";
import type { ModelCatalog, ModelProviderGroup } from "@deepseek-ai/dsh-api-remotes/client";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import { roleModelDisplayLabel } from "../roles/role-model-speed.ts";

export interface DraftMember {
  readonly key: string;
  readonly copyIndex?: number | undefined;
  readonly kind: "role" | "harness" | "existing";
  readonly hostId?: string | undefined;
  readonly hostDisplayName?: string | undefined;
  readonly hostColor?: string | undefined;
  readonly cwd?: string | undefined;
  readonly roleSlug?: string | undefined;
  readonly roleSnapshot?: GroupRoom["members"][number]["roleSnapshot"] | undefined;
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

function resolveCatalogModel(group: ModelProviderGroup, chosenModel: string) {
  if (chosenModel.length === 0) {
    const defaultId = group.defaultModelId;
    if (defaultId) {
      const matched =
        group.models.find((m) => m.id === defaultId) ??
        group.models.find((m) => m.fastModel === defaultId || m.ultrafastModel === defaultId);
      if (matched) return matched;
    }
    return group.models[0];
  }
  return (
    group.models.find((m) => m.id === chosenModel) ??
    group.models.find((m) => m.fastModel === chosenModel || m.ultrafastModel === chosenModel)
  );
}

export function resolveThinkingEfforts(group: ModelProviderGroup, chosenModel: string) {
  return resolveCatalogModel(group, chosenModel)?.reasoning?.efforts ?? [];
}

export function resolveHarnessDefaultModelLabel(group: ModelProviderGroup): string | undefined {
  if (!isKnownHarnessDefaultModel(group.id, group.defaultModelId)) return undefined;
  const explicitLabel = group.defaultModelLabel?.trim();
  if (explicitLabel) return explicitLabel;
  const matched = group.models.find((m) => m.id === group.defaultModelId);
  return matched?.name.trim() || group.defaultModelId || undefined;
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

export function resolveDraftModelSubmit(
  item: {
    readonly model?: string | undefined;
    readonly thinkingOptionId?: string | undefined;
  },
  group: ModelProviderGroup | undefined,
): { readonly model?: string; readonly thinkingOptionId?: HarnessThinkingOptionId } {
  const model = item.model ?? "";
  const selectedModel = group ? resolveCatalogModel(group, model) : undefined;
  const validEfforts = selectedModel?.reasoning?.efforts ?? [];
  const rawThinking = item.thinkingOptionId ?? "";
  const catalogReady = group !== undefined && group.models.length > 0;
  const deferredThinking = selectedModel?.deferredThinkingValidation === true;
  const thinking =
    !catalogReady || deferredThinking || validEfforts.some((effort) => effort.id === rawThinking)
      ? rawThinking
      : "";
  return {
    ...(model.trim().length > 0 ? { model: selectionKeyToRoleModel(model) } : {}),
    ...(thinking.length > 0
      ? { thinkingOptionId: harnessThinkingOptionIdSchema.parse(thinking) }
      : {}),
  };
}

export interface RoleListState<
  T extends { readonly slug: string; readonly harnessId: string } = {
    readonly slug: string;
    readonly harnessId: string;
  },
> {
  readonly status: string;
  readonly roles: readonly T[];
}

/** Resolve the Role list that owns a draft member: local Roles for local members, the peer's cached list otherwise. */
export function resolveRoleListState<
  T extends { readonly slug: string; readonly harnessId: string },
>(
  hostId: string | undefined,
  localRoleState: RoleListState<T>,
  remoteRolesByHost: Readonly<Record<string, RoleListState<T> | undefined>>,
): RoleListState<T> {
  if (hostId === undefined) return localRoleState;
  const remote = remoteRolesByHost[hostId];
  if (remote?.status === "ready") return remote;
  return { status: remote?.status ?? "idle", roles: [] };
}

/** Reset role harness/model/thinking/permission when a copied/template Role now targets another Harness. */
export function reconcileRoleDraftHarnesses(
  drafts: DraftMember[],
  roleListFor: (item: DraftMember) => RoleListState<AgentRole>,
): DraftMember[] {
  let changed = false;
  const next = drafts.map((item) => {
    if (item.copyIndex === undefined || item.kind !== "role") return item;
    const state = roleListFor(item);
    if (state.status !== "ready") return item;
    const role = state.roles.find((candidate) => candidate.slug === item.roleSlug);
    if (!role || role.harnessId === item.harnessId) return item;
    changed = true;
    return {
      ...item,
      harnessId: role.harnessId,
      model: undefined,
      thinkingOptionId: undefined,
      permissionModeId: undefined,
      permissionTouched: true,
    };
  });
  return changed ? next : drafts;
}

export function rolePermissionReady(
  item: { readonly roleSlug?: string | undefined; readonly harnessId?: string | undefined },
  roleState: RoleListState,
): boolean {
  if (roleState.status !== "ready") return false;
  const currentRole = roleState.roles.find((role) => role.slug === item.roleSlug);
  return currentRole !== undefined && currentRole.harnessId === item.harnessId;
}

export type RolePermissionControlState = "ready" | "loading" | "error";

export function rolePermissionControlState(
  item: { readonly roleSlug?: string | undefined; readonly harnessId?: string | undefined },
  roleState: RoleListState,
  hostId: string | undefined,
): RolePermissionControlState {
  if (rolePermissionReady(item, roleState)) return "ready";
  return hostId === undefined && roleState.status === "error" ? "error" : "loading";
}

export function resolveRoleSubmitModelFields(
  item: {
    readonly model?: string | undefined;
    readonly thinkingOptionId?: string | undefined;
    readonly roleSlug?: string | undefined;
    readonly harnessId?: string | undefined;
  },
  roleState: RoleListState,
  group: ModelProviderGroup | undefined,
): { readonly model?: string; readonly thinkingOptionId?: HarnessThinkingOptionId } {
  return rolePermissionReady(item, roleState) ? resolveDraftModelSubmit(item, group) : {};
}

export function resolveRoleDraftModelLabel(
  catalog: ModelCatalog | null,
  item: {
    readonly model?: string | undefined;
    readonly harnessId?: string | undefined;
    readonly roleModelLabel?: string | undefined;
  },
  currentRole: { readonly harnessId: string; readonly model?: string | undefined } | undefined,
): string | undefined {
  if (currentRole === undefined) return item.roleModelLabel;
  const harnessMatches = currentRole.harnessId === item.harnessId;
  const displayModel = harnessMatches ? (item.model ?? currentRole.model) : currentRole.model;
  return displayModel
    ? roleModelDisplayName(catalog, currentRole.harnessId, displayModel)
    : item.roleModelLabel;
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
  while (used.has(`${trimmedBase} ${String(seq)}`.toLowerCase())) {
    seq += 1;
  }
  return `${trimmedBase} ${String(seq)}`;
}

export function resolveRoleSubmitPermissionModeId(
  permissionModeId: HarnessPermissionModeId | undefined,
  item: { readonly roleSlug?: string | undefined; readonly harnessId?: string | undefined },
  roleState: RoleListState,
): HarnessPermissionModeId | undefined {
  return rolePermissionReady(item, roleState) ? permissionModeId : undefined;
}

export interface RemoteCatalogCacheEntry {
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly value: ModelCatalog | null;
  readonly error: string | null;
}

export interface RemoteRolesCacheEntry {
  readonly status: "idle" | "loading" | "ready";
  readonly roles: readonly AgentRole[];
}
