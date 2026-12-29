import {
  isKnownHarnessDefaultModel,
  roleModelToSelectionKey,
  type HarnessPermissionModeId,
  type RoleAccentColor,
  type RoleAvatar as RoleAvatarRef,
} from "@codexhost/shared-contracts";
import type { ModelCatalog, ModelProviderGroup } from "@deepseek-ai/dsh-api-remotes/client";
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
