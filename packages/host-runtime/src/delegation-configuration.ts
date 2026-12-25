import type { HarnessAdapter } from "@codexhost/harness-adapter";
import { normalizeStoredSelection, normalizeStoredModelRef } from "./stored-model-ref.js";
import type { RoutedHarnessId } from "@codexhost/protocol-core";
import {
  catalogModelForRef,
  sameHarnessModelRef,
  type HarnessDelegationDefault,
  type HarnessModelRef,
  type HarnessThinkingOptionId,
} from "@codexhost/shared-contracts";

import { formatDelegationModel } from "./delegation-model-argument.js";
import { DelegationControlError, type HarnessInspectResult } from "./delegation-types.js";

export async function resolveDelegationConfiguration(input: {
  harnessId: RoutedHarnessId;
  adapter?: HarnessAdapter | undefined;
  explicit: HarnessDelegationDefault;
  readDefault: () => Promise<HarnessDelegationDefault | undefined>;
  inspect: () => Promise<HarnessInspectResult>;
}): Promise<{
  model?: HarnessModelRef;
  thinkingOptionId?: HarnessThinkingOptionId;
  deferredThinkingValidation?: "explicit" | "savedDefault";
}> {
  const official = input.harnessId === "codex";
  const { model: explicitModel, thinkingOptionId: explicitThinking } = input.explicit;
  const saved =
    explicitModel && explicitThinking
      ? undefined
      : await input.readDefault().catch(() => undefined);
  if (!explicitModel && !explicitThinking && !saved?.model && !saved?.thinkingOptionId) return {};

  const inspected = await input.inspect().catch((error: unknown) => {
    if (explicitModel || explicitThinking) throw error;
    return undefined;
  });
  if (!inspected) return {};
  const { inspection } = inspected;
  if (inspection.status !== "ready") {
    if (!explicitModel && !explicitThinking) return {};
    throw new DelegationControlError(
      "DELEGATION_FAILED",
      official ? "Official Model catalog is unavailable" : inspection.error.message,
      official ? undefined : { status: inspection.status },
    );
  }
  const {
    catalog,
    capabilities: { configuration },
  } = inspection;
  const normalize = (selection: HarnessDelegationDefault) =>
    normalizeStoredSelection(selection, catalog, input.harnessId, input.adapter);
  const normalized = await normalize({
    model: explicitModel ?? saved?.model,
    thinkingOptionId: explicitThinking ?? saved?.thinkingOptionId,
  });
  const savedModel =
    configuration.selectModel && !normalized.unmatchedStoredModel ? normalized.model : undefined;
  let model = explicitModel ?? savedModel;
  let thinkingOptionId = normalized.thinkingOptionId;
  if (explicitModel && !explicitThinking && saved?.thinkingOptionId) {
    const inherited =
      saved.model &&
      (await normalizeStoredModelRef(saved.model, catalog, input.harnessId, input.adapter));
    if (!sameHarnessModelRef(explicitModel, inherited)) thinkingOptionId = undefined;
  } else if (!explicitModel && saved?.model && !savedModel) {
    thinkingOptionId =
      explicitThinking &&
      (await normalize({ thinkingOptionId: explicitThinking })).thinkingOptionId;
  }
  if (model && (!configuration.selectModel || !catalogModelForRef(catalog, model))) {
    if (explicitModel) {
      if (!official && !configuration.selectModel) {
        throw new DelegationControlError(
          "INVALID_ARGUMENT",
          "Harness does not support Model selection",
        );
      }
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        official ? "Official Model is unavailable" : "Model is unavailable for the target Harness",
        {
          validModelIds: catalog.models.flatMap(({ ref, fastModel }) =>
            fastModel
              ? [formatDelegationModel(ref), formatDelegationModel(fastModel)]
              : [formatDelegationModel(ref)],
          ),
        },
      );
    }
    model = undefined;
    thinkingOptionId = explicitThinking;
  }

  let deferredThinkingValidation: "explicit" | "savedDefault" | undefined;
  if (thinkingOptionId) {
    const thinkingSupportFor = (ref: HarnessModelRef | undefined) => {
      const entry = catalogModelForRef(catalog, ref ?? catalog.defaultModel);
      return {
        ids: entry?.supportedThinkingOptionIds,
        deferred:
          entry !== undefined &&
          entry.supportedThinkingOptionIds === undefined &&
          catalog.thinkingOptionsScope === "activeModel",
      };
    };
    let support = thinkingSupportFor(model);
    // A saved model must not prevent trying an explicit Thinking option on the native default.
    if (
      model &&
      !explicitModel &&
      explicitThinking &&
      (!configuration.selectThinkingOption || !(support.ids ?? []).includes(thinkingOptionId))
    ) {
      const nativeSupport = thinkingSupportFor(undefined);
      const nativeThinking =
        (await normalize({ thinkingOptionId: explicitThinking })).thinkingOptionId ??
        explicitThinking;
      if (
        !support.deferred ||
        (configuration.selectThinkingOption && (nativeSupport.ids ?? []).includes(nativeThinking))
      ) {
        model = undefined;
        support = nativeSupport;
        thinkingOptionId = nativeThinking;
      }
    }
    const deferToAdapter = support.deferred;
    const validThinkingOptionIds = support.ids ?? [];
    if (
      !deferToAdapter &&
      (!configuration.selectThinkingOption || !validThinkingOptionIds.includes(thinkingOptionId))
    ) {
      if (explicitThinking) {
        if (!official && !configuration.selectThinkingOption) {
          throw new DelegationControlError(
            "INVALID_ARGUMENT",
            "Harness does not support Thinking selection",
          );
        }
        throw new DelegationControlError(
          "INVALID_ARGUMENT",
          `${official ? "Official " : ""}Thinking option is unavailable for the selected Model`,
          { validThinkingOptionIds },
        );
      }
      thinkingOptionId = undefined;
    } else if (deferToAdapter) {
      deferredThinkingValidation = explicitThinking ? "explicit" : "savedDefault";
    }
  }
  return {
    ...(model ? { model } : {}),
    ...(thinkingOptionId ? { thinkingOptionId } : {}),
    ...(deferredThinkingValidation ? { deferredThinkingValidation } : {}),
  };
}
