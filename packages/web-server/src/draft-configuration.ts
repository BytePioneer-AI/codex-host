import {
  catalogModelForRef,
  harnessModelRefFromKey,
  sameHarnessModelRef,
  type HarnessInspection,
} from "@codexhost/shared-contracts";
import type { ModelSelection } from "./ch-harness-catalog.ts";

export function normalizeDraftModelSelection(
  selection: ModelSelection,
  inspection: HarnessInspection | undefined,
): void {
  if (inspection?.status !== "ready") {
    return;
  }
  const window = inspection.configuration?.contextWindow;
  if (
    selection.contextWindowTokens !== undefined &&
    !window?.options.some(({ value }) => value === selection.contextWindowTokens)
  ) {
    delete selection.contextWindowTokens;
  }
  const thinking =
    inspection.configuration?.availableThinkingOptions?.map(({ id }) => id) ??
    catalogModelForRef(inspection.catalog, harnessModelRefFromKey(selection.model))
      ?.supportedThinkingOptionIds;
  if (
    selection.reasoningEffort &&
    thinking !== undefined &&
    !thinking.some((id) => id === selection.reasoningEffort)
  ) {
    delete selection.reasoningEffort;
  }
}

export function draftModelSelection(
  selection: ModelSelection,
  inspection: HarnessInspection | undefined,
  modelScoped = false,
) {
  const state = inspection?.status === "ready" ? inspection.configuration : undefined;
  const belongsToModel = state?.effectiveModel
    ? sameHarnessModelRef(state.effectiveModel, harnessModelRefFromKey(selection.model))
    : modelScoped;
  const configuration = belongsToModel ? state : undefined;
  const thinking = selection.reasoningEffort ?? configuration?.effectiveThinkingOptionId;
  return {
    lastUsed: null,
    next: { ...selection, ...(thinking ? { reasoningEffort: thinking } : {}) },
    ...(inspection?.status === "ready" &&
    inspection.capabilities.configuration.selectContextWindow === true
      ? { contextWindowSelectionSupported: true }
      : {}),
    ...(configuration?.contextWindow
      ? {
          contextWindow: {
            ...configuration.contextWindow,
            currentValue: selection.contextWindowTokens ?? configuration.contextWindow.currentValue,
          },
        }
      : {}),
  };
}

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
