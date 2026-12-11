import { compositeModelRefIds } from "@codexhost/harness-adapter";
import {
  harnessModelCatalogSchema,
  harnessModelRefSchema,
  harnessThinkingOptionIdSchema,
  harnessThinkingOptionSchema,
  type HarnessModelCatalog,
  type HarnessModelRef,
  type HarnessThinkingOption,
  type HarnessThinkingOptionId,
} from "@codexhost/shared-contracts";

export interface OmpNativeModelRef {
  provider: string;
  id: string;
  serviceTier?: "priority";
}

export interface OmpNativeModel extends Pick<OmpNativeModelRef, "provider" | "id"> {
  reasoning: boolean;
  api?: string;
  fastEligible?: false;
  serviceTiers?: readonly string[];
  supportedThinkingOptionIds?: readonly HarnessThinkingOptionId[];
}

type OmpModelMetadata = Omit<OmpNativeModel, "reasoning">;

const OMP_MODEL_REF_PREFIX = "omp-model-v1.";
const OMP_DRAFT_THINKING_OPTION_IDS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
].map((id) => harnessThinkingOptionIdSchema.parse(id));

const OMP_THINKING_LABELS: Readonly<Record<string, string>> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function assertNativePart(value: string, name: string): void {
  if (value.trim().length === 0) throw new Error(`Omp ${name} must not be empty`);
}

function readableId({ provider, id }: OmpNativeModelRef): string {
  return `${provider}/${id}`;
}

function modelLabel({ provider, id }: OmpNativeModelRef): string {
  return `${provider} / ${id}`;
}

export function supportsOmpChatGptFast(model: OmpModelMetadata): boolean {
  return (
    model.provider === "openai-codex" &&
    model.api === "openai-codex-responses" &&
    model.fastEligible !== false &&
    /^gpt(?:[-.]|$)/iu.test(model.id) &&
    (!model.serviceTiers?.length || model.serviceTiers.includes("priority"))
  );
}

function encodedId({ provider, id }: OmpNativeModelRef): string {
  return `${OMP_MODEL_REF_PREFIX}${Buffer.from(JSON.stringify([provider, id])).toString("base64url")}`;
}

export function encodeOmpModelRef(
  model: OmpNativeModelRef,
  id = readableId(model),
): HarnessModelRef {
  assertNativePart(model.provider, "Model provider");
  assertNativePart(model.id, "Model id");
  return harnessModelRefSchema.parse({
    id,
    ...(model.serviceTier && { serviceTier: model.serviceTier }),
  });
}

export function createOmpModelIndex(models: readonly OmpModelMetadata[]) {
  const entries = new Map<string, OmpModelMetadata & { model: string }>();
  for (const entry of models) {
    const pair = JSON.stringify([entry.provider, entry.id]);
    if (entry.api || entry.serviceTiers || !entries.has(pair)) {
      entries.set(pair, { ...entry, model: entry.id });
    }
  }
  const byId = compositeModelRefIds([...entries.values()], (entry) => encodedId(entry));
  const idsByPair = new Map(
    [...byId].map(([id, entry]) => [JSON.stringify([entry.provider, entry.model]), id]),
  );
  return {
    models,
    byId,
    ref: (model: OmpNativeModelRef) => {
      const id = idsByPair.get(JSON.stringify([model.provider, model.id]));
      return encodeOmpModelRef(
        model,
        id ?? (byId.has(readableId(model)) ? encodedId(model) : readableId(model)),
      );
    },
  };
}

export function resolveOmpModelRef(
  ref: HarnessModelRef,
  index: ReturnType<typeof createOmpModelIndex>,
): OmpNativeModelRef {
  const model = index.byId.get(ref.id);
  if (
    !model ||
    (ref.serviceTier && (ref.serviceTier !== "priority" || !supportsOmpChatGptFast(model)))
  ) {
    throw new Error("Model Ref is not in the current Omp Model catalog");
  }
  return {
    provider: model.provider,
    id: model.id,
    ...(ref.serviceTier && { serviceTier: ref.serviceTier }),
  };
}

export function normalizeStoredOmpModelRef(
  ref: HarnessModelRef,
  catalog: HarnessModelCatalog,
): HarnessModelRef | undefined {
  if (!ref.id.startsWith(OMP_MODEL_REF_PREFIX)) return undefined;
  let tuple: unknown;
  try {
    tuple = JSON.parse(
      Buffer.from(ref.id.slice(OMP_MODEL_REF_PREFIX.length), "base64url").toString("utf8"),
    );
  } catch {
    return undefined;
  }
  if (
    !Array.isArray(tuple) ||
    tuple.length !== 2 ||
    typeof tuple[0] !== "string" ||
    typeof tuple[1] !== "string"
  )
    return undefined;
  const native = { provider: tuple[0], id: tuple[1] };
  const encoded = encodedId(native);
  if (encoded !== ref.id) return undefined;
  const readable = readableId(native);
  const base = catalog.models.find(
    ({ ref, label }) =>
      !ref.serviceTier &&
      (ref.id === encoded || (ref.id === readable && label === modelLabel(native))),
  );
  if (!base || !ref.serviceTier) return base?.ref;
  return ref.serviceTier === "priority" ? base.fastModel : undefined;
}

export function sameOmpModel(
  left: OmpNativeModelRef | null,
  right: OmpNativeModelRef | null,
): boolean {
  return left === null
    ? right === null
    : right !== null && left.provider === right.provider && left.id === right.id;
}

function fallbackThinkingLabel(id: string): string {
  const label = id
    .split(/[._~-]+/u)
    .filter((part) => part.length > 0)
    .map((part) => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`)
    .join(" ");
  return label || id;
}

export function normalizeOmpThinkingOptions(
  levels: readonly HarnessThinkingOptionId[],
): HarnessThinkingOption[] {
  return levels.map((id) =>
    harnessThinkingOptionSchema.parse({
      id,
      label: OMP_THINKING_LABELS[id] ?? fallbackThinkingLabel(id),
    }),
  );
}

function sameThinkingOptionIds(
  left: readonly HarnessThinkingOptionId[],
  right: readonly HarnessThinkingOptionId[],
): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

export function normalizeOmpModelCatalog(
  nativeModels: readonly OmpNativeModel[],
  effectiveModel: OmpNativeModelRef | null,
  thinkingLevels: readonly HarnessThinkingOptionId[] | null,
  effectiveThinkingOptionId: HarnessThinkingOptionId | null,
  speedAvailable = false,
): HarnessModelCatalog {
  const index = createOmpModelIndex(nativeModels);
  const byRef = new Map<HarnessModelRef["id"], OmpNativeModel>();
  for (const native of nativeModels) {
    const ref = index.ref(native);
    const existing = byRef.get(ref.id);
    if (existing) {
      if (existing.reasoning !== native.reasoning) {
        throw new Error("Omp duplicate Model entries disagree on reasoning capability");
      }
      if (supportsOmpChatGptFast(existing) !== supportsOmpChatGptFast(native)) {
        throw new Error("Omp duplicate Model entries disagree on service tiers");
      }
      if (native.supportedThinkingOptionIds !== undefined) {
        if (existing.supportedThinkingOptionIds === undefined) {
          byRef.set(ref.id, {
            ...existing,
            supportedThinkingOptionIds: native.supportedThinkingOptionIds,
          });
        } else if (
          !sameThinkingOptionIds(
            existing.supportedThinkingOptionIds,
            native.supportedThinkingOptionIds,
          )
        ) {
          throw new Error("Omp duplicate Model entries disagree on thinking capability");
        }
      }
      continue;
    }
    byRef.set(ref.id, native);
  }
  const defaultModel = effectiveModel
    ? index.ref({ provider: effectiveModel.provider, id: effectiveModel.id })
    : undefined;
  if (defaultModel && !byRef.has(defaultModel.id)) {
    throw new Error("Omp effective Model is absent from the available Model catalog");
  }
  if (
    thinkingLevels &&
    effectiveThinkingOptionId &&
    !thinkingLevels.includes(effectiveThinkingOptionId)
  ) {
    throw new Error("Omp effective Thinking option is absent from the available option catalog");
  }
  if (thinkingLevels && !effectiveThinkingOptionId) {
    throw new Error("Omp did not report an effective Thinking option");
  }

  const thinkingOptions = thinkingLevels
    ? normalizeOmpThinkingOptions(OMP_DRAFT_THINKING_OPTION_IDS)
    : [];
  const allThinkingOptionIds = thinkingOptions.map(({ id }) => id);
  const offThinkingOptionId = thinkingOptions.find(({ id }) => id === "off")?.id;
  const effectiveThinkingOptionIds = thinkingLevels
    ? allThinkingOptionIds.filter((id) => thinkingLevels.includes(id))
    : allThinkingOptionIds;
  const models = [...byRef]
    .map(([id, native]) => ({
      ref: { id },
      label: modelLabel(native),
      ...(speedAvailable && supportsOmpChatGptFast(native)
        ? { fastModel: { id, serviceTier: "priority" as const } }
        : {}),
      supportedThinkingOptionIds: native.reasoning
        ? id === defaultModel?.id
          ? effectiveThinkingOptionIds
          : native.supportedThinkingOptionIds !== undefined
            ? allThinkingOptionIds.filter((level) =>
                native.supportedThinkingOptionIds!.includes(level),
              )
            : allThinkingOptionIds
        : offThinkingOptionId
          ? [offThinkingOptionId]
          : [],
    }))
    .sort(
      (left, right) =>
        compareText(left.label, right.label) || compareText(left.ref.id, right.ref.id),
    );
  const defaultThinkingOptionId = thinkingOptions.find(
    ({ id }) => id === effectiveThinkingOptionId,
  )?.id;
  return harnessModelCatalogSchema.parse({
    models,
    ...(defaultModel ? { defaultModel } : {}),
    thinkingOptions,
    ...(defaultThinkingOptionId ? { defaultThinkingOptionId } : {}),
  });
}
