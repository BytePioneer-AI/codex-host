import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  modelRef,
  withContextWindowVariants,
  type CodeBuddyRuntimeProfile,
} from "@codexhost/adapter-codebuddy";
import type { HarnessModelCatalog } from "@codexhost/harness-adapter";
import {
  HARNESS_MODEL_LABEL_MAX_LENGTH,
  harnessModelCatalogSchema,
} from "@codexhost/shared-contracts";
import {
  platformEnvironmentValue,
  WORKBUDDY_PRODUCT_CONFIG_INLINE_ENVS,
  WORKBUDDY_PRODUCT_CONFIG_PATH_ENV,
  workBuddyInvocation,
} from "./command.js";
import { workBuddyDistributionOfProduct, type WorkBuddyDistribution } from "./distribution.js";

const MAX_PRODUCT_SNAPSHOT_BYTES = 8 * 1024 * 1024;

export interface WorkBuddyProductModel {
  id: string;
  name: string;
  credits?: string;
  bundledCandidate?: boolean;
  /** Account-snapshot context budgets this Model can be switched to (e.g. `[300000, 1000000]`). */
  contextWindowLengths?: number[];
}

const tiers = new Set(["fast-model", "balanced-model", "primary-model", "deep-model"]);

export function isTierCatalog(ids: readonly string[]): boolean {
  const native = new Set(
    ids.filter((id) => !id.startsWith("custom-local:") && !id.startsWith("custom:")),
  );
  return native.size === tiers.size && [...native].every((id) => tiers.has(id));
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function nonBlank(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const normalized = value.trim();
  return normalized || undefined;
}

function contextWindowLengthsOf(source: Record<string, unknown>): number[] | undefined {
  const lengths = record(source.contextWindow).supportedLengths ?? source.supportedLengths;
  if (!Array.isArray(lengths)) return;
  const parsed = lengths
    .map((length) => (typeof length === "string" ? Number(length) : length))
    .filter(
      (length): length is number =>
        typeof length === "number" && Number.isFinite(length) && length > 0,
    );
  return parsed.length ? parsed : undefined;
}

function isBundledChatModel(source: Record<string, unknown>, id: string): boolean {
  const tags = source.tags ?? [];
  return (
    id !== "default-model" &&
    /^[a-z0-9][a-z0-9._-]*$/iu.test(id) &&
    !source.disabled &&
    !source.hidden &&
    source.supportsToolCall === true &&
    typeof source.maxInputTokens === "number" &&
    source.maxInputTokens > 0 &&
    typeof source.maxOutputTokens === "number" &&
    source.maxOutputTokens > 0 &&
    /^x\d+(?:\.\d+)?(?:\s+credits)?$/iu.test(nonBlank(source.credits) ?? "") &&
    Array.isArray(tags) &&
    tags.every((tag) => tag === "craft" || tag === "chat")
  );
}

export function parseWorkBuddyProductModels(
  value: unknown,
  bundledGlobal = false,
): WorkBuddyProductModel[] {
  const product = record(value);
  const models = product.models;
  const agents = product.agents;
  if (!Array.isArray(models) || !Array.isArray(agents)) return [];
  const cli = agents.map(record).find((agent) => nonBlank(agent.name) === "cli");
  if (!Array.isArray(cli?.models)) return [];
  const configuredIds = new Set(cli.models);
  // The global lite CLI can resolve a user-selected Model by ID even when its
  // initialization snapshot only lists the four routing tiers. Never widen an
  // account-specific snapshot or offer media and internal Agent dependencies.
  const supplemental =
    bundledGlobal &&
    workBuddyDistributionOfProduct(product) === "global" &&
    cli.models.every((id) => typeof id === "string") &&
    isTierCatalog(cli.models);
  const internalIds = new Set(
    agents
      .map(record)
      .filter((agent) => agent !== cli)
      .flatMap((agent) => (Array.isArray(agent.models) ? agent.models : [])),
  );
  const parsed: WorkBuddyProductModel[] = [];
  const ids = new Set<string>();
  for (const value of models) {
    const source = record(value);
    const id = source.id;
    const name = nonBlank(source.name);
    if (typeof id !== "string" || !name || ids.has(id)) continue;
    const candidate = !configuredIds.has(id);
    if (candidate && (!supplemental || internalIds.has(id) || !isBundledChatModel(source, id)))
      continue;
    try {
      modelRef(id);
    } catch {
      continue;
    }
    if (name.length > HARNESS_MODEL_LABEL_MAX_LENGTH) continue;
    ids.add(id);
    const credits = nonBlank(source.credits);
    const contextWindowLengths = contextWindowLengthsOf(source);
    parsed.push({
      id,
      name,
      ...(candidate
        ? { bundledCandidate: true }
        : credits && credits.length <= 64
          ? { credits }
          : {}),
      ...(contextWindowLengths ? { contextWindowLengths } : {}),
    });
  }
  return parsed;
}

async function readProductJson(file: string): Promise<unknown | undefined> {
  const metadata = await stat(file);
  if (!metadata.isFile() || metadata.size <= 0 || metadata.size > MAX_PRODUCT_SNAPSHOT_BYTES)
    return;
  return JSON.parse(await readFile(file, "utf8"));
}

function bundledFallbackProductPath(invocation: ReturnType<typeof workBuddyInvocation>) {
  const cli = invocation.bundledCliPath;
  if (!cli) return;
  return path.join(path.dirname(path.dirname(cli)), "product.json");
}

export async function loadWorkBuddyProductModels(
  environment: NodeJS.ProcessEnv,
  distribution: WorkBuddyDistribution,
): Promise<WorkBuddyProductModel[]> {
  const invocation = workBuddyInvocation(environment, true, { distribution });
  const configured = (name: string) =>
    nonBlank(platformEnvironmentValue(invocation.environment, name, process.platform));
  const configuredPath = configured(WORKBUDDY_PRODUCT_CONFIG_PATH_ENV);
  if (configuredPath) {
    try {
      return parseWorkBuddyProductModels(await readProductJson(configuredPath));
    } catch {
      return [];
    }
  }
  for (const name of WORKBUDDY_PRODUCT_CONFIG_INLINE_ENVS) {
    const inline = configured(name);
    if (!inline) continue;
    try {
      return parseWorkBuddyProductModels(JSON.parse(inline));
    } catch {
      return [];
    }
  }
  const fallback = bundledFallbackProductPath(invocation);
  if (!fallback) return [];
  try {
    return parseWorkBuddyProductModels(await readProductJson(fallback), distribution === "global");
  } catch {
    return [];
  }
}

/** Native ACP Models stay first; product-file duplicates are removed by native ID. */
export function mergeWorkBuddyProductModels(
  catalog: HarnessModelCatalog,
  productModels: readonly WorkBuddyProductModel[],
  listedIds?: readonly string[],
  contextWindowVariant?: NonNullable<CodeBuddyRuntimeProfile["contextWindowVariant"]>,
  options?: readonly Record<string, unknown>[],
  capabilityModels: readonly WorkBuddyProductModel[] = productModels,
): HarnessModelCatalog {
  // A currentValue outside the options has only a synthetic label. Keep its
  // native Thinking support but restore its position and label from the bundle.
  const current = catalog.models.find(
    (model) =>
      model.ref.id === catalog.defaultModel?.id &&
      listedIds &&
      !listedIds.includes(model.ref.id) &&
      productModels.some((product) => product.bundledCandidate && product.id === model.ref.id),
  );
  const native = catalog.models.filter((model) => model !== current);
  const refs = new Set(native.map((model) => model.ref.id));
  const models: HarnessModelCatalog["models"] = [];
  for (const productModel of productModels) {
    const ref = modelRef(productModel.id);
    if (refs.has(ref.id)) {
      continue;
    }
    refs.add(ref.id);
    const creditLabel = productModel.credits
      ?.trim()
      .replace(/^x(\d+(?:\.\d+)?)(?:\s+credits)?$/iu, "$1x");
    const rateLabel = /^0+(?:\.0+)?x$/iu.test(creditLabel ?? "") ? "Free" : creditLabel;
    const suffix = productModel.bundledCandidate ? "Bundled" : rateLabel;
    const duplicate =
      productModel.bundledCandidate &&
      productModels.some(
        (other) => other.id !== productModel.id && other.name === productModel.name,
      );
    const name = duplicate ? productModel.id : productModel.name;
    const annotatedLabel = suffix ? `${name} · ${suffix}` : name;
    models.push({
      ...(current?.ref.id === ref.id ? current : {}),
      ref,
      label:
        annotatedLabel.length <= HARNESS_MODEL_LABEL_MAX_LENGTH
          ? annotatedLabel
          : productModel.name,
    });
  }
  const supportsContextWindow = contextWindowVariant
    ? (modelId: string) => {
        const model = capabilityModels.find((candidate) => candidate.id === modelId);
        if (!model?.contextWindowLengths) return undefined;
        return model.contextWindowLengths.includes(Number(contextWindowVariant.value));
      }
    : undefined;
  const withVariants = (target: HarnessModelCatalog) =>
    contextWindowVariant
      ? withContextWindowVariants(
          target,
          contextWindowVariant,
          options ?? [],
          supportsContextWindow,
        )
      : target;
  if (models.length === 0) {
    return withVariants(catalog);
  }
  const merged = harnessModelCatalogSchema.parse({
    ...catalog,
    thinkingOptionsScope: "activeModel",
    models: [
      ...native.map((model) =>
        catalog.thinkingOptionsScope === "activeModel" ||
        model.supportedThinkingOptionIds !== undefined
          ? model
          : { ...model, supportedThinkingOptionIds: [] },
      ),
      ...models,
    ],
  });
  return withVariants(merged);
}
