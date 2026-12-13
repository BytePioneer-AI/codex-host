/**
 * Monotonic subsystem revision vector advertised in `/api/remote.mux` `$events` `ready` frames.
 * Clients compare each revision against their last observed snapshot to skip redundant HTTP
 * reloads for subsystems that did not change across a disconnect or background sleep.
 */
export interface StateVector {
  readonly catalogRev: number;
  readonly workspaceRev: number;
  readonly settingsRev: number;
  readonly modelsRev: number;
  readonly extensionsRev: number;
  readonly groupsRev: number;
  readonly permissionsRev: number;
}

export type StateVectorKey = keyof StateVector;

export const STATE_VECTOR_KEYS: readonly StateVectorKey[] = [
  "catalogRev",
  "workspaceRev",
  "settingsRev",
  "modelsRev",
  "extensionsRev",
  "groupsRev",
  "permissionsRev",
] as const;

export const EMPTY_STATE_VECTOR: StateVector = Object.freeze({
  catalogRev: 0,
  workspaceRev: 0,
  settingsRev: 0,
  modelsRev: 0,
  extensionsRev: 0,
  groupsRev: 0,
  permissionsRev: 0,
});

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** Narrow an unknown wire payload to a validated {@link StateVector}. */
export function parseStateVector(value: unknown): StateVector | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  for (const key of STATE_VECTOR_KEYS) {
    if (!isNonNegativeInt(candidate[key])) return undefined;
  }
  return {
    catalogRev: candidate.catalogRev as number,
    workspaceRev: candidate.workspaceRev as number,
    settingsRev: candidate.settingsRev as number,
    modelsRev: candidate.modelsRev as number,
    extensionsRev: candidate.extensionsRev as number,
    groupsRev: candidate.groupsRev as number,
    permissionsRev: candidate.permissionsRev as number,
  };
}
