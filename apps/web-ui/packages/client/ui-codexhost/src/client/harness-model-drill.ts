/** Shared on-demand Model & Thinking drill-down helper for `@` / `#` delegation menus. */
import type {
  HarnessInspection,
  HarnessModelCatalog,
  HarnessModelRef,
} from "@codexhost/shared-contracts";
import {
  disambiguateDelegationModelLabels,
  formatDelegationModelRef,
} from "@codexhost/shared-contracts/mentions";
import type { InputTriggerCandidate } from "@deepseek-ai/dsh-client-ui-input-trigger/client";
import { harnessInspectApi } from "./api.ts";

export const DEFAULT_MODEL_VALUE = "__default_model__";
export const DEFAULT_THINKING_VALUE = "__default_thinking__";
export const RETRY_MODELS_VALUE = "__retry_models__";
export const MODEL_VALUE_PREFIX = "model:";
export const THINKING_VALUE_PREFIX = "thinking:";

export interface DrillThinkingOption {
  readonly id: string;
  readonly label: string;
  readonly isDefault: boolean;
}

export interface DrillModelOption {
  /** Encoded CLI `--model` ref string (`id`, `id~fast`, or `id~ultrafast`). */
  readonly ref: string;
  readonly label: string;
  readonly baseId: string;
  readonly isDefault: boolean;
  readonly thinkingOptions: readonly DrillThinkingOption[];
}

export type HarnessDrillCatalogResult =
  | { readonly status: "ready"; readonly models: readonly DrillModelOption[] }
  | { readonly status: "error"; readonly message: string };

export interface HarnessInspectTarget {
  readonly hostId: string;
  readonly harnessId: string;
  readonly cwd?: string;
}

function sameModelRef(
  left: HarnessModelRef | undefined,
  right: HarnessModelRef | undefined,
): boolean {
  return left?.id === right?.id && left?.serviceTier === right?.serviceTier;
}

function resolveThinkingOptionsForModel(
  catalog: HarnessModelCatalog,
  supportsThinking: boolean,
  supportedIds: readonly string[] | undefined,
): readonly DrillThinkingOption[] {
  // Only expose confirmed `supportedThinkingOptionIds`: under `thinkingOptionsScope: "activeModel"`,
  // unobserved models must not inherit the active model's options as confirmed menu choices.
  if (!supportsThinking || !supportedIds || supportedIds.length === 0) return [];
  const labelById = new Map<string, string>(
    catalog.thinkingOptions.map((opt) => [opt.id, opt.label] as const),
  );
  const seen = new Set<string>();
  const resolved: DrillThinkingOption[] = [];
  for (const id of supportedIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    resolved.push({
      id,
      label: labelById.get(id) ?? id,
      isDefault: id === catalog.defaultThinkingOptionId,
    });
  }
  return resolved;
}

/** Convert a ready `HarnessInspection` into selectable Model (including Fast/Ultrafast) & Thinking options. */
export function buildDrillModelsFromInspection(
  inspection: HarnessInspection,
): HarnessDrillCatalogResult {
  if (inspection.status !== "ready") {
    return { status: "error", message: inspection.error.message };
  }
  const { catalog, capabilities } = inspection;
  const supportsThinking = capabilities.configuration.selectThinkingOption === true;
  const models: DrillModelOption[] = [];
  const seenRefs = new Set<string>();

  for (const model of catalog.models) {
    const thinkingOptions = resolveThinkingOptionsForModel(
      catalog,
      supportsThinking,
      model.supportedThinkingOptionIds,
    );
    let primaryRef: string | undefined;
    try {
      primaryRef = formatDelegationModelRef(model.ref);
    } catch {
      primaryRef = undefined;
    }
    if (primaryRef !== undefined && !seenRefs.has(primaryRef)) {
      seenRefs.add(primaryRef);
      models.push({
        ref: primaryRef,
        label: model.label,
        baseId: model.ref.id,
        isDefault: sameModelRef(model.ref, catalog.defaultModel),
        thinkingOptions,
      });
    }
    if (model.fastModel !== undefined) {
      let fastRef: string | undefined;
      try {
        fastRef = formatDelegationModelRef(model.fastModel);
      } catch {
        fastRef = undefined;
      }
      if (fastRef !== undefined && !seenRefs.has(fastRef)) {
        seenRefs.add(fastRef);
        const tierSuffix = model.fastModel.serviceTier === "ultrafast" ? "Ultrafast" : "Fast";
        models.push({
          ref: fastRef,
          label: `${model.label} · ${tierSuffix}`,
          baseId: model.fastModel.id,
          isDefault: sameModelRef(model.fastModel, catalog.defaultModel),
          thinkingOptions,
        });
      }
    }
  }
  return { status: "ready", models: disambiguateDelegationModelLabels(models) };
}

export class HarnessModelCatalogCache {
  private readonly data = new Map<string, HarnessDrillCatalogResult>();
  private readonly inFlight = new Map<string, Promise<HarnessDrillCatalogResult>>();
  private generation = 0;

  private keyOf(target: HarnessInspectTarget): string {
    return `${target.hostId}\0${target.harnessId}\0${target.cwd ?? ""}`;
  }

  clear(): void {
    this.generation += 1;
    this.data.clear();
    this.inFlight.clear();
  }

  invalidate(target: HarnessInspectTarget): void {
    const key = this.keyOf(target);
    this.data.delete(key);
    this.inFlight.delete(key);
  }

  peek(target: HarnessInspectTarget): HarnessDrillCatalogResult | undefined {
    return this.data.get(this.keyOf(target));
  }

  load(
    target: HarnessInspectTarget,
    options?: { readonly refresh?: boolean },
  ): Promise<HarnessDrillCatalogResult> {
    const key = this.keyOf(target);
    if (options?.refresh === true) {
      this.data.delete(key);
      this.inFlight.delete(key);
    } else {
      const cached = this.data.get(key);
      if (cached !== undefined) return Promise.resolve(cached);
      const pending = this.inFlight.get(key);
      if (pending !== undefined) return pending;
    }
    const gen = this.generation;
    const request = harnessInspectApi
      .inspect({
        harnessId: target.harnessId,
        ...(target.cwd ? { cwd: target.cwd } : {}),
        ...(target.hostId !== "local" ? { hostId: target.hostId } : {}),
        ...(options?.refresh === true ? { refresh: true } : {}),
      })
      .then(buildDrillModelsFromInspection)
      .catch((error: unknown): HarnessDrillCatalogResult => ({
        status: "error",
        message: error instanceof Error ? error.message : String(error),
      }))
      .then((result) => {
        if (this.generation === gen) {
          if (this.inFlight.get(key) === request) this.inFlight.delete(key);
          this.data.set(key, result);
        }
        return result;
      });
    this.inFlight.set(key, request);
    return request;
  }
}

export interface DrillLocaleBindings {
  selectThinking: string;
  defaultModel: string;
  defaultModelDesc: string;
  defaultThinking: string;
  defaultThinkingDesc: string;
  defaultBadge: string;
  retryModels: string;
  noModels: string;
}

export function buildModelDrillCandidates(
  result: HarnessDrillCatalogResult,
  query: string,
  icon: InputTriggerCandidate["icon"],
  copy: DrillLocaleBindings,
): InputTriggerCandidate[] {
  const needle = query.trim().toLocaleLowerCase();
  const rows: InputTriggerCandidate[] = [];
  if (
    needle === "" ||
    `${copy.defaultModel} ${copy.defaultModelDesc} default`.toLocaleLowerCase().includes(needle)
  ) {
    rows.push({
      name: DEFAULT_MODEL_VALUE,
      label: copy.defaultModel,
      showAlias: false,
      description: copy.defaultModelDesc,
      value: DEFAULT_MODEL_VALUE,
      icon,
    });
  }
  if (result.status === "error") {
    rows.push({
      name: RETRY_MODELS_VALUE,
      label: copy.retryModels,
      showAlias: false,
      description: result.message,
      value: RETRY_MODELS_VALUE,
    });
    return rows;
  }
  if (result.models.length === 0) {
    if (needle === "") {
      rows.push({
        name: "__no_models__",
        label: copy.noModels,
        showAlias: false,
        disabledReason: copy.noModels,
      });
    }
    return rows;
  }
  for (const model of result.models) {
    if (
      needle !== "" &&
      !`${model.label} ${model.ref} ${model.baseId}`.toLocaleLowerCase().includes(needle)
    ) {
      continue;
    }
    const hasThinking = model.thinkingOptions.length > 0;
    rows.push({
      name: model.ref,
      label: model.label,
      showAlias: false,
      value: `${MODEL_VALUE_PREFIX}${model.ref}`,
      ...(model.isDefault ? { description: copy.defaultBadge } : {}),
      ...(model.ref !== model.label ? { hint: model.ref } : {}),
      ...(hasThinking ? { drill: true, drillLabel: copy.selectThinking } : {}),
      icon,
    });
  }
  return rows;
}

export function buildThinkingDrillCandidates(
  model: DrillModelOption,
  query: string,
  icon: InputTriggerCandidate["icon"],
  copy: DrillLocaleBindings,
): InputTriggerCandidate[] {
  const needle = query.trim().toLocaleLowerCase();
  const rows: InputTriggerCandidate[] = [];
  if (
    needle === "" ||
    `${copy.defaultThinking} ${copy.defaultThinkingDesc} default`
      .toLocaleLowerCase()
      .includes(needle)
  ) {
    rows.push({
      name: DEFAULT_THINKING_VALUE,
      label: copy.defaultThinking,
      showAlias: false,
      description: copy.defaultThinkingDesc,
      value: DEFAULT_THINKING_VALUE,
      icon,
    });
  }
  for (const option of model.thinkingOptions) {
    if (needle !== "" && !`${option.label} ${option.id}`.toLocaleLowerCase().includes(needle)) {
      continue;
    }
    rows.push({
      name: option.id,
      label: option.label,
      showAlias: false,
      value: `${THINKING_VALUE_PREFIX}${option.id}`,
      ...(option.isDefault ? { description: copy.defaultBadge } : {}),
      ...(option.id !== option.label ? { hint: option.id } : {}),
      icon,
    });
  }
  return rows;
}
