import type { HarnessPermissionMode, HarnessPermissionModeId } from "@codexhost/shared-contracts";

export type GroupEditorPermissionModes = readonly HarnessPermissionMode[] | null;
export type GroupEditorPermissionModesByHarness = ReadonlyMap<string, GroupEditorPermissionModes>;

export interface GroupEditorPermissionDraft {
  readonly kind: "role" | "harness" | "existing";
  readonly harnessId?: string | undefined;
  readonly permissionModeId?: HarnessPermissionModeId | undefined;
  readonly permissionTouched?: boolean | undefined;
}

/** Return the first permission mode marked `dangerous: true`, if any. */
export function findHighestPermissionModeId(
  modes: GroupEditorPermissionModes | undefined,
): HarnessPermissionModeId | undefined {
  if (!Array.isArray(modes)) return undefined;
  return modes.find((mode) => mode.dangerous === true)?.id;
}

/**
 * Apply the default highest permission mode to non-existing drafts whose permission
 * has not been manually modified by the user. Returns the original array when nothing changes.
 */
export function reconcileDefaultHighestPermissionModes<T extends GroupEditorPermissionDraft>(
  drafts: readonly T[],
  permissionModes: GroupEditorPermissionModesByHarness,
): readonly T[] {
  let changed = false;
  const next = drafts.map((draft) => {
    if (draft.kind === "existing" || draft.permissionTouched === true || !draft.harnessId) {
      return draft;
    }
    const modes = permissionModes.get(draft.harnessId);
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
