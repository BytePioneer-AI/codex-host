import { committedReactAncestors } from "./renderer-react-ownership.js";

type Draft = Record<string, unknown>;
type UpdateDraft = (update: (current: Draft) => Draft) => void;
interface DraftElement {
  parentElement: DraftElement | null;
  querySelector?(selector: string): DraftElement | null;
}
interface ScopedDraftModelBinding {
  update: UpdateDraft;
  usesAccountPreferences: boolean;
  modelSettings?: Draft | undefined;
  creationModes?: readonly Draft[];
}

function record(value: unknown): Draft | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Draft)
    : null;
}

type DraftIdentity = { draftId: string; update: UpdateDraft; draft: Draft };
type ModelContext = {
  row: readonly unknown[];
  usesAccountPreferences: boolean;
  settings: Draft | null;
  ownsUpdate: (update: UpdateDraft) => boolean;
};
type Writer = DraftIdentity &
  Pick<ScopedDraftModelBinding, "usesAccountPreferences" | "modelSettings">;
type Mode = Draft & { settings: Draft & { model: string } };

function isDraftId(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("client-new-thread:");
}

function repeated(row: readonly unknown[], value: unknown): boolean {
  return row.indexOf(value) !== row.lastIndexOf(value);
}

function draftIdentities(row: readonly unknown[]): DraftIdentity[] {
  const ids = row.filter(isDraftId);
  const [draftId] = ids;
  if (!draftId || ids.length < 2 || ids.some((id) => id !== draftId)) return [];
  return [...new Set(row)].flatMap((value) => {
    const result = record(value);
    const draft = record(result?.draftSettings);
    const update = result?.updateDraftSettings;
    return result?.isNewThreadDraft === true &&
      draft &&
      row.includes(draft) &&
      typeof update === "function" &&
      repeated(row, update)
      ? [{ draftId, draft, update: update as UpdateDraft }]
      : [];
  });
}

function uniqueBoolean(values: readonly unknown[]): boolean | null {
  let found: boolean | null = null;
  for (const value of values) {
    if (typeof value !== "boolean") continue;
    if (found !== null) return null;
    found = value;
  }
  return found;
}

function isStoreLike(value: unknown): boolean {
  const candidate = record(value);
  return typeof candidate?.get === "function" && typeof candidate.set === "function";
}

function inlinedModelContext(
  row: readonly unknown[],
  value: unknown,
  result: Draft,
  callback: unknown,
): ModelContext | null {
  const defaultCallback = result.setDefaultModelAndReasoningEffort;
  const settings = record(result.modelSettings);
  if (
    typeof defaultCallback !== "function" ||
    !repeated(row, defaultCallback) ||
    typeof result.setModelAndReasoningEffortForNextTurn !== "function" ||
    !settings ||
    !repeated(row, settings)
  )
    return null;

  const resultIndex = row.lastIndexOf(value);
  const defaultIndex = row.indexOf(defaultCallback);
  const callbackIndex = row.indexOf(callback);
  if (defaultIndex === -1 || !(defaultIndex < callbackIndex && callbackIndex < resultIndex))
    return null;

  // Desktop 26.1209 also captures the default setter when saving the catalog default.
  // Only the last capture before the draft setter belongs to its dependency block.
  const defaultDepIndex = row.lastIndexOf(defaultCallback, callbackIndex - 1);
  if (defaultDepIndex <= defaultIndex) return null;
  const previousDefaultIndex = row.lastIndexOf(defaultCallback, defaultDepIndex - 1);

  const stores = row
    .slice(callbackIndex + 1, resultIndex)
    .filter((entry) => entry !== settings && isStoreLike(entry));
  if (stores.length !== 1) return null;
  const [store] = stores;

  const storeInDefaultIndex = row.lastIndexOf(store, defaultIndex - 1);
  if (
    storeInDefaultIndex === -1 ||
    !row.slice(previousDefaultIndex + 1, defaultDepIndex).includes(store)
  )
    return null;

  // Cross-check the account-preference boolean captured by both the default
  // setter and the draft-scoped setter memo blocks sharing the same store.
  const defaultMode = uniqueBoolean(row.slice(storeInDefaultIndex + 1, defaultIndex));
  const callbackDeps = row.slice(defaultDepIndex + 1, callbackIndex);
  const callbackMode = uniqueBoolean(callbackDeps);
  if (defaultMode === null || defaultMode !== callbackMode) return null;

  return {
    row,
    usesAccountPreferences: callbackMode,
    settings,
    ownsUpdate: (update) => callbackDeps.includes(update),
  };
}

function modelContexts(row: readonly unknown[]): ModelContext[] {
  return [...new Set(row)].flatMap((value) => {
    const result = record(value);
    const callback = result?.setModelAndReasoningEffort;
    if (!result || typeof callback !== "function" || !repeated(row, callback)) return [];
    const usesAccountPreferences = result.usesAccountPreferences;
    if (typeof usesAccountPreferences === "boolean") {
      return row.some(
        (context) =>
          context !== value && record(context)?.usesAccountPreferences === usesAccountPreferences,
      )
        ? [
            {
              row,
              usesAccountPreferences,
              settings: record(result.modelSettings),
              ownsUpdate: (update) => row.includes(update),
            },
          ]
        : [];
    }
    if (usesAccountPreferences !== undefined) return [];
    const inlined = inlinedModelContext(row, value, result, callback);
    return inlined ? [inlined] : [];
  });
}

function collaborationMode(value: unknown): Mode | null {
  const mode = record(value);
  const settings = record(mode?.settings);
  return typeof mode?.mode === "string" && settings && typeof settings.model === "string"
    ? (mode as Mode)
    : null;
}

function activeModes(row: readonly unknown[]): Set<Mode> {
  const modes = new Set<Mode>();
  for (const value of row) {
    const mode = collaborationMode(record(value)?.activeMode);
    if (mode && row.includes(mode) && row.includes(mode.settings)) modes.add(mode);
  }
  return modes;
}

function submitModesFor(rows: readonly unknown[][], draftId: string): Set<Mode> {
  const modes = new Set<Mode>();
  for (const row of rows) {
    if (
      !row.includes(draftId) ||
      row.some((value) => isDraftId(value) && value !== draftId) ||
      !row.some((value) => {
        const result = record(value);
        return (
          typeof result?.handleSubmitLocal === "function" &&
          typeof result.handleNewWorktreeConversation === "function"
        );
      })
    )
      continue;
    for (const value of row) {
      const mode = collaborationMode(value);
      if (mode) modes.add(mode);
    }
  }
  return modes;
}

export function findScopedDraftModelBinding(
  composer: DraftElement,
  draftId: string,
): ScopedDraftModelBinding | null {
  if (!draftId.startsWith("client-new-thread:")) return null;
  let element: DraftElement | null =
    composer.querySelector?.('[data-codex-composer], [contenteditable="true"][role="textbox"]') ??
    composer;
  let fiber: unknown;
  while (element && !fiber) {
    const key = Object.getOwnPropertyNames(element).find((name) =>
      name.startsWith("__reactFiber$"),
    );
    if (key) fiber = Object.getOwnPropertyDescriptor(element, key)?.value;
    element = element.parentElement;
  }
  const writers = new Map<UpdateDraft, Writer | null>();
  const submitModes = new Set<Mode>();
  const owners: Writer[] = [];
  for (const ancestor of committedReactAncestors(fiber)) {
    const data = record(record(ancestor.updateQueue)?.memoCache)?.data;
    if (!Array.isArray(data)) continue;
    const rows: unknown[][] = data.filter(Array.isArray);
    const identities = rows.map(draftIdentities);
    const allIdentities = identities.flat();
    const models = rows.map(modelContexts);
    for (const { ownsUpdate, usesAccountPreferences, settings } of models.flat()) {
      for (const identity of allIdentities) {
        if (identity.draftId !== draftId || !ownsUpdate(identity.update)) continue;
        const previous = writers.get(identity.update);
        const agrees =
          previous === undefined ||
          (previous?.draft === identity.draft &&
            previous.usesAccountPreferences === usesAccountPreferences);
        writers.set(
          identity.update,
          agrees
            ? { ...identity, usesAccountPreferences, modelSettings: settings ?? undefined }
            : null,
        );
      }
    }

    const localModes = submitModesFor(rows, draftId);
    for (const mode of localModes) submitModes.add(mode);
    if (localModes.size !== 1) continue;
    const [mode] = localModes;
    if (!mode) continue;

    const active = rows.map(activeModes);
    for (const [index, modes] of active.entries()) {
      if (modes.size !== 1 || !modes.has(mode)) continue;
      // Compiled hooks allocate the collaboration, Model and draft rows in nesting order.
      const end = rows.findIndex(
        (_, next) => next > index && (identities[next]?.length || active[next]?.size),
      );
      if (end === -1 || identities[end]?.length !== 1) continue;
      const [identity] = identities[end];
      if (identity?.draftId !== draftId) continue;
      const related = models.slice(index + 1, end).flat();
      const [model] = related;
      if (
        related.length !== 1 ||
        !model ||
        !model.ownsUpdate(identity.update) ||
        allIdentities.some(
          ({ update }) => update !== identity.update && model.row.includes(update),
        ) ||
        model.settings?.model !== mode.settings.model ||
        model.settings.reasoningEffort !== mode.settings.reasoning_effort
      )
        continue;
      owners.push({
        ...identity,
        usesAccountPreferences: model.usesAccountPreferences,
        modelSettings: model.settings ?? undefined,
      });
    }
  }
  const [mode] = submitModes;
  const selected = mode
    ? submitModes.size === 1 && owners.length === 1 && Object.isExtensible(mode)
      ? owners[0]
      : null
    : writers.size === 1
      ? writers.values().next().value
      : null;
  if (
    !selected ||
    [...writers.values()].some(
      (writer) =>
        writer?.draft !== selected.draft ||
        writer.usesAccountPreferences !== selected.usesAccountPreferences,
    )
  )
    return null;
  const { update, usesAccountPreferences, modelSettings } = selected;
  return {
    update,
    usesAccountPreferences,
    ...(modelSettings ? { modelSettings } : {}),
    ...(mode ? { creationModes: [mode] } : {}),
  };
}

export interface ScopedDraftRoleSettings {
  readonly effectiveDefaults: Draft | undefined;
  restoreDraft(draft: Draft): Draft;
  restore(): void;
}

/** Replace Role defaults in one draft update, independent of when React renders it. */
export function seedScopedDraftRoleSettings(
  binding: ScopedDraftModelBinding,
  model: { id: string; serviceTier?: string | undefined } | undefined,
  thinkingOptionId?: string,
  previous?: ScopedDraftRoleSettings,
): ScopedDraftRoleSettings | undefined {
  if (!model && !thinkingOptionId) {
    if (previous) binding.update(previous.restoreDraft);
    return undefined;
  }
  const effectiveDefaults = previous ? previous.effectiveDefaults : binding.modelSettings;
  let original: Draft | undefined;
  let seeded: Draft | undefined;
  binding.update((current) => {
    const draft = previous ? previous.restoreDraft(current) : current;
    original = draft;
    const settings = record(draft.modelSettings) ?? effectiveDefaults;
    const selectedModel = model?.id ?? settings?.model;
    if (typeof selectedModel !== "string" || selectedModel.startsWith("codexhost/"))
      throw new Error("Native Codex draft model is unavailable");
    seeded = {
      ...draft,
      isManuallyChanged: true,
      modelSettingsPersistAsDefault: false,
      modelSettings: {
        ...settings,
        model: selectedModel,
        reasoningEffort:
          thinkingOptionId ??
          (selectedModel === settings?.model ? (settings.reasoningEffort ?? null) : null),
        profile: settings?.profile ?? null,
        usesAccountPreferences: binding.usesAccountPreferences,
      },
      // Desktop uses an explicit "default" tier for Standard, distinct from fromConfig.
      ...(model ? { serviceTier: { value: model.serviceTier ?? "default" } } : {}),
    };
    return seeded;
  });
  const restoreDraft = (draft: Draft): Draft => {
    if (!original || !seeded) return draft;
    const restoreModel = draft.modelSettings === seeded.modelSettings;
    const restoreTier = model && draft.serviceTier === seeded.serviceTier;
    if (!restoreModel && !restoreTier) return draft;
    return {
      ...draft,
      ...(restoreModel
        ? {
            modelSettings: original.modelSettings,
            modelSettingsPersistAsDefault: original.modelSettingsPersistAsDefault,
            isManuallyChanged: original.isManuallyChanged,
          }
        : {}),
      ...(restoreTier ? { serviceTier: original.serviceTier } : {}),
    };
  };
  return { effectiveDefaults, restoreDraft, restore: () => binding.update(restoreDraft) };
}

export function createScopedDraftModelWriter() {
  /** Only carriers the native setter accepted; `original` is the draft before the first one. */
  type CarrierDraft = {
    update: UpdateDraft;
    original?: Draft;
    model: string;
    effectiveDefaults: Draft | undefined;
  };
  const captured = new Map<string, CarrierDraft>();
  const restore = (key: string): Draft | undefined => {
    const entry = captured.get(key);
    if (!entry) return;
    entry.update((current) => {
      // Earlier queued writes capture the native settings before this updater runs.
      const { original } = entry;
      if (!original) return current;
      const settings = current.modelSettings as Draft | null;
      return settings?.model === entry.model && current.modelSettingsPersistAsDefault === false
        ? {
            ...current,
            modelSettings: original.modelSettings,
            modelSettingsPersistAsDefault: original.modelSettingsPersistAsDefault,
            isManuallyChanged: original.isManuallyChanged,
          }
        : current;
    });
    captured.delete(key);
    return entry.effectiveDefaults;
  };
  return {
    has(key: string): boolean {
      return captured.has(key);
    },
    /** The carrier last written to this draft, or null while it keeps its native setting. */
    model(key: string): string | null {
      return captured.get(key)?.model ?? null;
    },
    apply(key: string, binding: ScopedDraftModelBinding, model: string | null): Draft | undefined {
      if (model === null) return restore(key);
      const { update, usesAccountPreferences } = binding;
      const previous = captured.get(key);
      const entry: CarrierDraft = {
        update,
        model,
        effectiveDefaults: previous ? previous.effectiveDefaults : binding.modelSettings,
      };
      update((current) => {
        // Earlier queued writes may capture the native settings after apply() returns.
        entry.original ??= previous?.original ?? current;
        const settings = current.modelSettings as Draft | null;
        if (
          settings?.model === model &&
          settings.usesAccountPreferences === usesAccountPreferences &&
          current.modelSettingsPersistAsDefault === false
        )
          return current;
        return {
          ...current,
          isManuallyChanged: true,
          modelSettingsPersistAsDefault: false,
          modelSettings: {
            ...settings,
            model,
            reasoningEffort: settings?.reasoningEffort ?? null,
            profile: settings?.profile ?? null,
            usesAccountPreferences,
          },
        };
      });
      // A setter can evaluate the updater and still reject the commit; record the carrier only
      // after it returns, so a later rollback names what the draft actually holds.
      captured.set(key, entry);
      return undefined;
    },
    dispose(): void {
      for (const key of captured.keys()) restore(key);
    },
  };
}
