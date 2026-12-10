import type { HarnessPermissionMode, HarnessPermissionModeId } from "@codexhost/shared-contracts";

export type GroupEditorPermissionModes = readonly HarnessPermissionMode[] | null;
export type GroupEditorPermissionModesByHarness = ReadonlyMap<string, GroupEditorPermissionModes>;

export interface GroupEditorPermissionDraft {
  readonly kind: "role" | "harness" | "existing";
  readonly harnessId?: string | undefined;
  readonly permissionModeId?: HarnessPermissionModeId | undefined;
  readonly permissionTouched?: boolean | undefined;
  /** The Role's local default. The Host applies it when the member has no explicit mode. */
  readonly rolePermissionModeId?: HarnessPermissionModeId | undefined;
}

const KNOWN_DANGEROUS_PERMISSION_MODE_IDS = new Set<string>([
  ":danger-full-access",
  "danger-full-access",
]);

/**
 * Identify whether a permission mode is dangerous / highest-privilege.
 * Falls back to known Codex / DeepSeek full-access ids when connected to an
 * older shared Host that has not yet restarted with `dangerous: true`.
 */
export function isDangerousPermissionMode(
  mode: Pick<HarnessPermissionMode, "id" | "dangerous"> | undefined,
): boolean {
  if (!mode) return false;
  if (mode.dangerous === true) return true;
  if (mode.dangerous === false) return false;
  return KNOWN_DANGEROUS_PERMISSION_MODE_IDS.has(mode.id);
}

/** Return the first dangerous permission mode id, if any. */
export function findHighestPermissionModeId(
  modes: GroupEditorPermissionModes | undefined,
): HarnessPermissionModeId | undefined {
  if (!Array.isArray(modes)) return undefined;
  return modes.find((mode) => isDangerousPermissionMode(mode))?.id;
}

/** The mode a new member starts with: the explicit choice, else the Role's local default. */
export function effectivePermissionModeId(
  draft: GroupEditorPermissionDraft,
): HarnessPermissionModeId | undefined {
  return draft.permissionModeId ?? (draft.kind === "role" ? draft.rolePermissionModeId : undefined);
}

/**
 * Apply the default highest permission mode to non-existing drafts whose permission
 * has not been manually modified by the user and that have no Role default.
 * Returns the original array when nothing changes.
 */
export function reconcileDefaultHighestPermissionModes<T extends GroupEditorPermissionDraft>(
  drafts: readonly T[],
  permissionModes: GroupEditorPermissionModesByHarness,
  keyOf?: (draft: T) => string,
): readonly T[] {
  let changed = false;
  const next = drafts.map((draft) => {
    if (
      draft.kind === "existing" ||
      draft.permissionTouched === true ||
      draft.rolePermissionModeId !== undefined ||
      !draft.harnessId
    ) {
      return draft;
    }
    const lookupKey = keyOf ? keyOf(draft) : draft.harnessId;
    const modes = permissionModes.get(lookupKey);
    if (!Array.isArray(modes)) return draft;
    const highestModeId = findHighestPermissionModeId(modes);
    if (draft.permissionModeId === highestModeId) return draft;
    changed = true;
    return {
      ...draft,
      permissionModeId: highestModeId,
    };
  });
  return changed ? next : drafts;
}
