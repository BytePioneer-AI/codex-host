import { isDeepStrictEqual } from "node:util";
import {
  catalogModelForRef,
  harnessModelRefFromKey,
  type HarnessInspection,
  type HarnessModelRef,
} from "@codexhost/shared-contracts";
import { nativePermissionView } from "@codexhost/session-runtime/session-presentation";
import type { Inspection } from "./harnesses.ts";

/** One in-memory draft selection; never a persisted Thread configuration. */
export interface DraftConfiguration {
  selection: { provider: string; model: string; reasoningEffort?: string };
  permissionModeId?: string;
}

export function draftPermissionMode(
  harnessId: string,
  inspection: {
    status: string;
    permissionModes?:
      { modes: readonly { id: string }[]; defaultModeId?: string | undefined } | undefined;
  },
  preferred?: string,
): string | undefined {
  if (inspection.status !== "ready") return undefined;
  const catalog = inspection.permissionModes;
  if (preferred && catalog?.modes.some((mode) => mode.id === preferred)) return preferred;
  if (harnessId === "codex")
    return catalog?.modes.find((mode) => mode.id === ":danger-full-access")?.id;
  return catalog?.defaultModeId;
}

export function draftModelSupportsThinkingOption(
  inspection: Extract<HarnessInspection, { status: "ready" }>,
  model: HarnessModelRef,
  thinkingOptionId: string,
): boolean {
  const catalogModel = catalogModelForRef(inspection.catalog, model);
  if (!catalogModel) return true;
  if (catalogModel.supportedThinkingOptionIds === undefined)
    return inspection.catalog.thinkingOptionsScope === "activeModel";
  if (!inspection.capabilities.configuration.selectThinkingOption) return false;
  return catalogModel.supportedThinkingOptionIds.some((id) => id === thinkingOptionId);
}

/** True when a non-Role draft selection matches the ready catalog verbatim and needs no Host normalization RPC. */
export function canSkipDraftSelectionNormalization(
  inspection: HarnessInspection | undefined,
  model: HarnessModelRef,
  reasoningEffort: string | undefined,
  roleSlug: string | null | undefined,
): boolean {
  if (typeof roleSlug === "string" || inspection?.status !== "ready") return false;
  if (!catalogModelForRef(inspection.catalog, model)) return false;
  if (!reasoningEffort) return true;
  return (
    draftModelSupportsThinkingOption(inspection, model, reasoningEffort) &&
    inspection.catalog.thinkingOptions.some(({ id }) => id === reasoningEffort)
  );
}

export interface DraftCwdCalibrationResult {
  readonly changed: boolean;
  readonly permissionModeId: string | undefined;
  readonly stripReasoningEffort: boolean;
}

export function evaluateDraftCwdCalibration(input: {
  provider: string;
  selection: { provider: string; model: string; reasoningEffort?: string };
  permissionModeId: string | undefined;
  hasRole: boolean;
  baseline: HarnessInspection | undefined;
  fresh: Extract<HarnessInspection, { status: "ready" }>;
  preferredPermissionModeId: string | undefined;
}): DraftCwdCalibrationResult {
  const nextPermissionModeId = draftPermissionMode(
    input.provider,
    input.fresh,
    input.preferredPermissionModeId,
  );
  const model = harnessModelRefFromKey(input.selection.model);
  const stripReasoningEffort = Boolean(
    input.selection.reasoningEffort &&
    !draftModelSupportsThinkingOption(input.fresh, model, input.selection.reasoningEffort) &&
    (input.provider === "codex" ||
      (!input.hasRole &&
        input.fresh.catalog.thinkingOptions.some(
          ({ id }) => id === input.selection.reasoningEffort,
        )) ||
      !catalogModelForRef(input.fresh.catalog, model)?.supportedThinkingOptionIds?.length),
  );
  const permissionsViewChanged =
    input.baseline === undefined ||
    !isDeepStrictEqual(
      nativePermissionView(input.provider, input.baseline as Inspection, false),
      nativePermissionView(input.provider, input.fresh as Inspection, false),
    );
  const changed =
    nextPermissionModeId !== input.permissionModeId ||
    stripReasoningEffort ||
    permissionsViewChanged;
  return { changed, permissionModeId: nextPermissionModeId, stripReasoningEffort };
}

export interface CalibratableDraft {
  readonly id: string;
  selection: { provider: string; model: string; reasoningEffort?: string };
  permissionModeId?: string | undefined;
  roleSlug?: string | undefined;
  canonicalId?: string | undefined;
  creating?: unknown;
  started?: unknown;
}

export function runDraftCwdCalibration<D extends CalibratableDraft>(options: {
  draft: D;
  provider: string;
  baseline: HarnessInspection | undefined;
  recalibrate: Promise<HarnessInspection>;
  isStillActive: () => boolean;
  readPreferredPermissionModeId: () => Promise<string | undefined>;
  publish: (fresh: Extract<HarnessInspection, { status: "ready" }>) => Promise<void>;
}): void {
  const {
    draft,
    provider,
    baseline,
    recalibrate,
    isStillActive,
    readPreferredPermissionModeId,
    publish,
  } = options;
  const beforeSelection = draft.selection;
  const beforePermission = draft.permissionModeId;
  const unchanged = () =>
    isStillActive() &&
    !draft.canonicalId &&
    !draft.creating &&
    !draft.started &&
    draft.selection === beforeSelection &&
    draft.selection.provider === provider;
  void recalibrate
    .then(async (fresh) => {
      if (!unchanged() || fresh.status !== "ready") return;
      const preferredPermissionModeId = await readPreferredPermissionModeId().catch(
        () => undefined,
      );
      if (!unchanged() || draft.permissionModeId !== beforePermission) return;
      const diff = evaluateDraftCwdCalibration({
        provider,
        selection: draft.selection,
        permissionModeId: draft.permissionModeId,
        hasRole: draft.roleSlug !== undefined,
        baseline,
        fresh,
        preferredPermissionModeId,
      });
      if (!diff.changed) return;
      if (diff.permissionModeId) draft.permissionModeId = diff.permissionModeId;
      else delete draft.permissionModeId;
      if (diff.stripReasoningEffort) {
        const { reasoningEffort: _unsupported, ...rest } = draft.selection;
        draft.selection = rest;
      }
      await publish(fresh);
    })
    .catch(() => undefined);
}

export function resolveDraftReasoningEffort(input: {
  provider: string;
  model: HarnessModelRef;
  requestedEffort: string | undefined;
  normalizedEffort: string | undefined;
  fromRole: boolean;
  inspection: HarnessInspection | undefined;
}): string | undefined {
  let reasoningEffort = input.requestedEffort
    ? (input.normalizedEffort ?? input.requestedEffort)
    : undefined;
  const { inspection } = input;
  if (
    reasoningEffort &&
    inspection?.status === "ready" &&
    !draftModelSupportsThinkingOption(inspection, input.model, reasoningEffort) &&
    (input.provider === "codex" ||
      (!input.fromRole &&
        inspection.catalog.thinkingOptions.some(({ id }) => id === reasoningEffort)) ||
      !catalogModelForRef(inspection.catalog, input.model)?.supportedThinkingOptionIds?.length)
  ) {
    reasoningEffort = undefined;
  }
  return reasoningEffort;
}

export function applyDraftSelectionMutation(
  draft: {
    selection: { provider: string; model: string; reasoningEffort?: string };
    explicitSelection?: boolean;
    roleSlug?: string;
    thinkingCleared?: boolean;
  },
  input: {
    before: { provider: string; model: string; reasoningEffort?: string };
    nextSelection: { provider: string; model: string; reasoningEffort?: string };
    requestedEffort: string | undefined;
    roleSlug: string | null | undefined;
  },
): { readonly includeClearedRole: boolean } {
  const { before, nextSelection, requestedEffort, roleSlug } = input;
  const hadRole = draft.roleSlug !== undefined;
  const previousRoleSlug = draft.roleSlug;
  const explicitThinkingClear =
    (requestedEffort as string | null | undefined) === null ||
    requestedEffort === "" ||
    (requestedEffort !== undefined && nextSelection.reasoningEffort === undefined) ||
    (before.reasoningEffort !== undefined && nextSelection.reasoningEffort === undefined);
  draft.selection = nextSelection;
  draft.explicitSelection = true;
  if (typeof roleSlug === "string") draft.roleSlug = roleSlug;
  else if (roleSlug === null || before.provider !== nextSelection.provider) delete draft.roleSlug;
  if (nextSelection.reasoningEffort !== undefined || draft.roleSlug === undefined) {
    delete draft.thinkingCleared;
  } else if (explicitThinkingClear) {
    draft.thinkingCleared = true;
  } else if (draft.roleSlug !== previousRoleSlug) {
    delete draft.thinkingCleared;
  }
  return { includeClearedRole: hadRole && draft.roleSlug === undefined };
}

export function hasCodexPlanCollaborationModes(result: unknown): boolean {
  const data = (result as { data?: { mode?: string }[] } | undefined)?.data;
  return (
    Array.isArray(data) &&
    data.some((entry) => entry?.mode === "plan") &&
    data.some((entry) => entry?.mode === "default")
  );
}

export function pushDraftProjections(
  controls: Iterable<{ push(frame: unknown): void }>,
  sessionId: string,
  values: Record<string, unknown>,
): void {
  for (const sink of controls) {
    for (const [key, value] of Object.entries(values)) {
      sink.push({ type: "projection", sessionId, key, value, seq: 0 });
    }
  }
}

export function lightDraftAddedSummary<
  T extends {
    projections: { values: { harnessIdentity: { id: string; name: string } } };
  },
>(
  fullSummary: T,
  draft: { roleSlug?: string | undefined; worktree?: unknown },
  includeClearedRole: boolean,
) {
  return {
    ...fullSummary,
    projections: {
      kind: "cached" as const,
      asOfSeq: 0,
      values: {
        ...(draft.roleSlug !== undefined || includeClearedRole
          ? { draftRoleSlug: draft.roleSlug ?? null }
          : {}),
        ...(draft.worktree !== undefined ? { draftWorktree: draft.worktree } : {}),
        harnessIdentity: fullSummary.projections.values.harnessIdentity,
      },
    },
  };
}
