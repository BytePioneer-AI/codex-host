import type { HarnessAdapter, InspectHarnessInput } from "@codexhost/harness-adapter";
import type { ExternalConfigurationSelection } from "@codexhost/protocol-core";
import {
  catalogModelForRef,
  normalizeOfficialCodexModelRef,
  type HarnessModelCatalog,
  type HarnessModelRef,
  type HarnessThinkingOptionId,
  sameHarnessModelRef,
} from "@codexhost/shared-contracts";

export async function normalizeStoredModelRef(
  ref: HarnessModelRef,
  catalog: HarnessModelCatalog | undefined,
  harnessId: string,
  adapter?: HarnessAdapter,
): Promise<HarnessModelRef | undefined> {
  if (!catalog || catalogModelForRef(catalog, ref)) return ref;
  try {
    const normalized =
      harnessId === "codex"
        ? normalizeOfficialCodexModelRef(ref)
        : await adapter?.normalizeStoredModelRef?.(ref, catalog);
    return catalogModelForRef(catalog, normalized) ? normalized : undefined;
  } catch {
    return undefined;
  }
}

export interface RestoreSelection {
  selection: ExternalConfigurationSelection | null;
  migrated: boolean;
  unmatchedStoredModel: boolean;
  catalogUnavailable: boolean;
  thinkingVerified: boolean;
}

export async function storedModelCatalog(adapter: HarnessAdapter, input?: InspectHarnessInput) {
  const inspection = await adapter.inspect(input).catch(() => undefined);
  return inspection?.status === "ready" ? inspection.catalog : undefined;
}

type Selection = {
  model?: HarnessModelRef | undefined;
  thinkingOptionId?: HarnessThinkingOptionId | undefined;
};

/** Keep unmatched IDs for callers that must preserve storage or ask the native session. */
export async function normalizeStoredSelection(
  saved: Selection,
  catalog: HarnessModelCatalog | undefined,
  harnessId: string,
  adapter?: HarnessAdapter,
  recover = true,
  targetMode: "default" | "unknown" = "default",
) {
  const model =
    saved.model && (await normalizeStoredModelRef(saved.model, catalog, harnessId, adapter));
  const unmatchedStoredModel = Boolean(saved.model && !model);
  const target = model ?? (targetMode === "default" ? catalog?.defaultModel : undefined);
  const entry = catalog && !unmatchedStoredModel ? catalogModelForRef(catalog, target) : undefined;
  const supported = entry?.supportedThinkingOptionIds;
  const deferred =
    (!target && !unmatchedStoredModel) ||
    (!!entry && !supported && catalog?.thinkingOptionsScope === "activeModel");
  // Request identity and native resume cannot assume the catalog default is the target.
  const known = (id: HarnessThinkingOptionId) =>
    supported?.includes(id) ||
    (!target && catalog?.thinkingOptions.some((option) => option.id === id));
  let thinkingOptionId = saved.thinkingOptionId;
  if (catalog && !unmatchedStoredModel) {
    try {
      if (thinkingOptionId && !known(thinkingOptionId)) {
        const candidate = await adapter?.normalizeStoredThinkingOptionId?.(
          thinkingOptionId,
          catalog,
          target,
        );
        if (candidate && (deferred || known(candidate))) thinkingOptionId = candidate;
      } else if (
        !thinkingOptionId &&
        recover &&
        entry &&
        saved.model &&
        !sameHarnessModelRef(saved.model, model)
      ) {
        const candidate = adapter?.recoverStoredThinkingOption?.(saved.model, entry);
        if (candidate && (deferred || known(candidate))) thinkingOptionId = candidate;
      }
    } catch {
      // A failed lookup cannot invalidate a stored selection.
    }
  }
  return {
    model: model ?? saved.model,
    thinkingOptionId,
    unmatchedStoredModel,
    deferredThinkingValidation: deferred && !!thinkingOptionId,
    thinkingVerified: !!thinkingOptionId && !!supported?.includes(thinkingOptionId),
  };
}

/** True when an Adapter can skip create-time catalog probing for an explicit Model and Thinking selection. */
export function canDeferCreateSelectionInspect(
  adapter: HarnessAdapter | undefined,
  selection: Selection,
  stored: boolean,
): boolean {
  return (
    !stored &&
    adapter?.deferCreateSelectionInspect === true &&
    Boolean(selection.model && selection.thinkingOptionId)
  );
}

/** Do not start a catalog probe for Harnesses without applicable conversion hooks. */
export async function normalizeAdapterSelection(
  adapter: HarnessAdapter | undefined,
  selection: Selection,
  cwd?: string,
  catalog?: HarnessModelCatalog,
  recover = true,
): Promise<Selection> {
  if (
    !adapter ||
    (!(selection.model && adapter.normalizeStoredModelRef) &&
      !(selection.thinkingOptionId && adapter.normalizeStoredThinkingOptionId))
  )
    return selection;
  const result = await normalizeStoredSelection(
    selection,
    catalog ?? (await storedModelCatalog(adapter, cwd ? { cwd } : undefined)),
    adapter.harnessId,
    adapter,
    recover,
  );
  return { model: result.model, thinkingOptionId: result.thinkingOptionId };
}
