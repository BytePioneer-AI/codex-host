import { isDeepStrictEqual } from "node:util";
import {
  catalogModelForRef,
  harnessModelRefFromKey,
  type HarnessInspection,
  type HarnessModelRef,
} from "@codexhost/shared-contracts";
import { nativePermissionView } from "@codexhost/session-runtime/session-presentation";
import type { WebHarnessPreferences } from "./harness-preferences.ts";
import type { Inspection } from "./harnesses.ts";
import { isPreferenceRevisionConflict } from "./remote-session-helpers.ts";
import { isMethodUnavailableError } from "./transport.ts";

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
  preferred?: string | null,
): string | undefined {
  if (inspection.status !== "ready") return undefined;
  const catalog = inspection.permissionModes;
  if (preferred && catalog?.modes.some((mode) => mode.id === preferred)) return preferred;
  if (harnessId === "codex") {
    // null denotes a failed read. Only default to Never when the preference is known.
    if (
      preferred === null ||
      preferred === ":codexhost-full-access-user" ||
      preferred === ":codexhost-full-access-auto"
    )
      return undefined;
    return catalog?.modes.find((mode) => mode.id === ":danger-full-access")?.id;
  }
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
  readonly permissionsViewChanged: boolean;
  readonly permissionModeId: string | undefined;
  readonly stripReasoningEffort: boolean;
}

export function evaluateDraftCwdCalibration(input: {
  provider: string;
  selection: { provider: string; model: string; reasoningEffort?: string };
  hasRole: boolean;
  baseline: HarnessInspection | undefined;
  fresh: Extract<HarnessInspection, { status: "ready" }>;
  preferredPermissionModeId: string | null | undefined;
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
  return { permissionsViewChanged, permissionModeId: nextPermissionModeId, stripReasoningEffort };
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

export interface DraftCwdCalibrationHandle {
  readonly provider: string;
  readonly recalibrate: Promise<HarnessInspection>;
  readonly savedPermissionModeId: string | undefined;
  readonly settle: () => Promise<void>;
  readonly syncPreferenceAfter: (rememberPromise: Promise<unknown> | undefined) => Promise<void>;
}

export function runDraftCwdCalibration<D extends CalibratableDraft>(options: {
  draft: D;
  provider: string;
  baseline: HarnessInspection | undefined;
  recalibrate: Promise<HarnessInspection>;
  savedPermissionModeId: string | undefined;
  isStillActive: () => boolean;
  readPreferredPermissionModeId: () => Promise<string | undefined>;
  publish: (fresh: Extract<HarnessInspection, { status: "ready" }>) => Promise<void>;
  persistPermission?: (permissionModeId: string) => Promise<void> | undefined;
}): DraftCwdCalibrationHandle {
  const {
    draft,
    provider,
    baseline,
    recalibrate,
    savedPermissionModeId,
    isStillActive,
    readPreferredPermissionModeId,
    publish,
    persistPermission,
  } = options;
  const beforePermission = draft.permissionModeId;
  let done = false;
  let inFlight: Promise<void> | undefined;
  let shouldPersist = false;
  let pendingRemember: Promise<unknown> | undefined;
  let calibratedModeId: string | undefined;
  let persisted = false;
  let persistPromise: Promise<void> | undefined;
  const canUpdateDraft = (allowCreating: boolean) =>
    isStillActive() &&
    !draft.canonicalId &&
    !draft.started &&
    (allowCreating || !draft.creating) &&
    draft.selection.provider === provider;
  const flushPersistedPermission = async (): Promise<void> => {
    if (persistPromise) {
      await persistPromise;
      return;
    }
    if (
      persisted ||
      !shouldPersist ||
      !persistPermission ||
      !calibratedModeId ||
      calibratedModeId === savedPermissionModeId ||
      draft.roleSlug !== undefined ||
      draft.selection.provider !== provider ||
      !isStillActive() ||
      draft.canonicalId !== undefined
    ) {
      return;
    }
    const modeId = calibratedModeId;
    const waitRemember = pendingRemember;
    if (waitRemember) await waitRemember.catch(() => undefined);
    if (persistPromise) {
      await persistPromise;
      return;
    }
    if (
      persisted ||
      !shouldPersist ||
      draft.roleSlug !== undefined ||
      draft.selection.provider !== provider ||
      !isStillActive() ||
      draft.canonicalId !== undefined
    ) {
      return;
    }
    persisted = true;
    persistPromise = persistPermission(modeId)?.catch(() => undefined);
    await persistPromise;
  };
  const apply = async (fresh: HarnessInspection, allowCreating: boolean): Promise<void> => {
    if (done || !canUpdateDraft(allowCreating)) return;
    if (fresh.status !== "ready") {
      done = true;
      return;
    }
    const preferredPermissionModeId = await readPreferredPermissionModeId().catch(() =>
      provider === "codex" ? null : undefined,
    );
    if (done || !canUpdateDraft(allowCreating)) return;
    done = true;
    const canApplyPermission =
      preferredPermissionModeId !== null && draft.permissionModeId === beforePermission;
    const diff = evaluateDraftCwdCalibration({
      provider,
      selection: draft.selection,
      hasRole: draft.roleSlug !== undefined,
      baseline,
      fresh,
      preferredPermissionModeId,
    });
    const permissionChanged =
      canApplyPermission && diff.permissionModeId !== draft.permissionModeId;
    if (canApplyPermission) calibratedModeId = diff.permissionModeId;
    if (permissionChanged) {
      if (diff.permissionModeId) draft.permissionModeId = diff.permissionModeId;
      else delete draft.permissionModeId;
    }
    if (diff.stripReasoningEffort) {
      const { reasoningEffort: _unsupported, ...rest } = draft.selection;
      draft.selection = rest;
    }
    if (diff.permissionsViewChanged || permissionChanged || diff.stripReasoningEffort) {
      await publish(fresh);
    }
    if (canApplyPermission) {
      await flushPersistedPermission();
    }
  };
  const background = recalibrate
    .then((fresh) => apply(fresh, false))
    .catch(() => {
      done = true;
    })
    .finally(() => {
      if (inFlight === background) inFlight = undefined;
    });
  inFlight = background;
  return {
    provider,
    recalibrate,
    savedPermissionModeId,
    settle: async () => {
      if (inFlight) await inFlight;
      if (!done) {
        await recalibrate
          .then((fresh) => apply(fresh, true))
          .catch(() => {
            done = true;
          });
      }
    },
    syncPreferenceAfter: async (rememberPromise) => {
      shouldPersist = true;
      pendingRemember = rememberPromise;
      await rememberPromise?.catch(() => undefined);
      if (done && calibratedModeId) {
        await flushPersistedPermission();
      } else if (persistPromise) {
        await persistPromise;
      }
    },
  };
}

export function scheduleDraftCalibrationWithPreferences<D extends CalibratableDraft>(options: {
  draft: D;
  provider: string;
  baseline: HarnessInspection | undefined;
  recalibrate: Promise<HarnessInspection>;
  savedPermissionModeId: string | undefined;
  preferences: WebHarnessPreferences | undefined;
  events: { emit(name: string, payload: unknown): void };
  isStillActive: () => boolean;
  publish: (fresh: Extract<HarnessInspection, { status: "ready" }>) => Promise<void>;
}): DraftCwdCalibrationHandle {
  const { draft, provider, preferences, events } = options;
  return runDraftCwdCalibration({
    ...options,
    readPreferredPermissionModeId: async () =>
      (await preferences?.configuration(provider))?.permissionModeId,
    persistPermission: (modeId) =>
      rememberDraftPreference(
        preferences,
        events,
        provider,
        harnessModelRefFromKey(draft.selection.model),
        draft.selection.reasoningEffort,
        modeId,
      ),
  });
}

export async function rememberDraftPreference(
  preferences: WebHarnessPreferences | undefined,
  events: { emit(name: string, payload: unknown): void },
  provider: string,
  model: HarnessModelRef,
  thinkingOptionId: string | undefined,
  permissionModeId: string | undefined,
): Promise<void> {
  if (!preferences) return;
  // A draft following Codex must keep the latest saved reviewer on each attempt.
  for (let attempt = 0; attempt < 2; attempt++) {
    let saved;
    if (provider === "codex" && permissionModeId === undefined) {
      try {
        saved = await preferences.readForWrite(provider, attempt > 0);
      } catch (error) {
        if (isMethodUnavailableError(error)) break;
        continue;
      }
    }
    try {
      await preferences.remember(
        provider,
        {
          model,
          thinkingOptionId,
          permissionModeId: permissionModeId ?? saved?.configuration?.permissionModeId,
        },
        saved?.revision,
      );
      return;
    } catch (error) {
      // A stale revision rejects the write. A lost response can mean it already landed.
      if (!saved || !isPreferenceRevisionConflict(error)) break;
    }
  }
  events.emit("codexhost/preferences-error", "New session defaults could not be saved.");
}

export function resolveDraftSelectionPermissionState(input: {
  providerChanged: boolean;
  provider: string;
  recalibrate: Promise<HarnessInspection> | undefined;
  savedPermissionModeId: string | undefined;
  draftPermissionModeId: string | undefined;
  existingCalibration: DraftCwdCalibrationHandle | undefined;
}): {
  readonly rememberPermissionModeId: string | undefined;
  readonly savedPermissionForCalibration: string | undefined;
} {
  const {
    providerChanged,
    provider,
    recalibrate,
    savedPermissionModeId,
    draftPermissionModeId,
    existingCalibration,
  } = input;
  const matchingExisting =
    !providerChanged && existingCalibration?.provider === provider
      ? existingCalibration
      : undefined;
  const permissionProvisional = recalibrate !== undefined || matchingExisting !== undefined;
  const preferredPermissionForSave = providerChanged
    ? savedPermissionModeId
    : matchingExisting
      ? matchingExisting.savedPermissionModeId
      : draftPermissionModeId;
  return {
    rememberPermissionModeId: permissionProvisional
      ? preferredPermissionForSave
      : draftPermissionModeId,
    savedPermissionForCalibration: providerChanged
      ? savedPermissionModeId
      : matchingExisting?.savedPermissionModeId,
  };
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

export function buildDraftSummaryValues(
  draft: {
    selection: { provider: string; model: string; reasoningEffort?: string };
    codexPlanMode?: boolean | undefined;
    roleSlug?: string | undefined;
    explicitSelection?: boolean | undefined;
    worktree?: unknown;
    permissionModeId?: string | undefined;
  },
  includeControls: boolean,
  includeClearedRole: boolean,
  name: string,
  supportsPlan: boolean,
  inspection: HarnessInspection | undefined,
  defaults: Record<string, unknown>,
  attachmentInput?: unknown,
  imageLimits?: unknown,
): Record<string, unknown> & { harnessIdentity: { id: string; name: string } } {
  return {
    ...(includeControls
      ? {
          ...defaults,
          ...(attachmentInput !== undefined ? { attachmentInput, imageLimits } : {}),
          modelSelection: { lastUsed: null, next: draft.selection },
          codexPlanMode:
            draft.selection.provider === "codex" && supportsPlan
              ? draft.codexPlanMode === true
              : null,
          draftRoleSlug: draft.roleSlug ?? null,
          draftSelectionExplicit: draft.explicitSelection === true,
          draftWorktree: draft.worktree ?? { mode: "local" as const },
        }
      : {
          ...(draft.roleSlug !== undefined || includeClearedRole
            ? { draftRoleSlug: draft.roleSlug ?? null }
            : {}),
          ...(draft.worktree !== undefined ? { draftWorktree: draft.worktree } : {}),
        }),
    harnessIdentity: { id: draft.selection.provider, name },
    ...(inspection
      ? {
          nativePermissions: nativePermissionView(
            draft.selection.provider,
            inspection as Inspection,
            false,
          ),
          permissions: { currentValue: draft.permissionModeId ?? "" },
        }
      : {}),
  };
}

export async function publishDraftSelectionUpdate<
  T extends {
    projections: {
      values: Record<string, unknown> & { harnessIdentity: { id: string; name: string } };
    };
  },
>(options: {
  draft: { id: string; roleSlug?: string | undefined; worktree?: unknown };
  controls: Iterable<{ push(frame: unknown): void }>;
  controlCount: number;
  includeClearedRole: boolean;
  inspection: HarnessInspection | undefined;
  buildSummary: (
    includeControls: boolean,
    includeClearedRole: boolean,
    resolvedInspection?: HarnessInspection,
  ) => Promise<T>;
  emitAdded: (summary: unknown) => void;
}): Promise<void> {
  if (options.controlCount === 0) {
    options.emitAdded(await options.buildSummary(false, options.includeClearedRole));
    return;
  }
  const fullSummary = await options.buildSummary(true, false, options.inspection);
  options.emitAdded(lightDraftAddedSummary(fullSummary, options.draft, options.includeClearedRole));
  pushDraftProjections(options.controls, options.draft.id, fullSummary.projections.values);
}
