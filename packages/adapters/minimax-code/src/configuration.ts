import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import type { HarnessSessionState } from "@codexhost/harness-adapter";
import {
  harnessModelRefSchema,
  harnessPermissionModeSchema,
  harnessThinkingOptionSchema,
  type HarnessModel,
  type HarnessModelCatalog,
  type HarnessModelRef,
  type HarnessSessionCapabilities,
} from "@codexhost/shared-contracts";
import { MiniMaxError, nativeId, record } from "./native.js";

const permissionIds = new Set(["default", "auto", "bypassPermissions"]);
type ConfigId = "model" | "thinkingEffort" | "permissionMode";
type Choice = { value: string; name: string };

function modelRef(provider: unknown, model: unknown): HarnessModelRef | undefined {
  if (!nativeId(provider) || provider.includes("/") || !nativeId(model)) return;
  return harnessModelRefSchema.safeParse({ id: `${provider}/${model}` }).data;
}

export function decodeAcpModelValue(value: string): HarnessModelRef | undefined {
  const parts = value.split(":");
  const [prefix, provider, model, kind] = parts;
  if (
    prefix !== "m" ||
    !provider ||
    !model ||
    !((kind === "u" && parts.length === 4) || (kind === "v" && parts.length === 5))
  )
    return;
  try {
    return modelRef(decodeURIComponent(provider), decodeURIComponent(model));
  } catch {
    return;
  }
}

function modelChoices(choices: Choice[]): Map<string, { model: HarnessModel; wire: string[] }> {
  const models = new Map<string, { model: HarnessModel; wire: string[] }>();
  for (const { value, name } of choices) {
    const ref = decodeAcpModelValue(value);
    if (!ref) throw new MiniMaxError("protocolError", "Invalid MiniMax Code model option");
    const group = models.get(ref.id);
    if (group) group.wire.push(value);
    else models.set(ref.id, { model: { ref, label: name }, wire: [value] });
  }
  return models;
}

export function providerCatalog(raw: unknown): HarnessModelCatalog {
  const providers = record(raw)?.providers;
  if (!Array.isArray(providers))
    throw new MiniMaxError("protocolError", "Invalid MiniMax Code provider list");
  const models = new Map<string, HarnessModel>();
  for (const value of providers) {
    const provider = record(value);
    if (
      !provider ||
      provider.active !== true ||
      provider.enabled === false ||
      !Array.isArray(provider.models)
    )
      continue;
    for (const value of provider.models) {
      const model = record(value);
      const ref = modelRef(provider.providerId, model?.modelId);
      if (!ref) continue;
      const label =
        typeof model?.displayName === "string" && model.displayName.trim()
          ? model.displayName
          : (model?.modelId as string);
      models.set(ref.id, { ref, label: label.slice(0, 256) });
    }
  }
  return { models: [...models.values()], thinkingOptions: [], thinkingOptionsScope: "activeModel" };
}

export function capabilities(configuration?: Configuration): HarnessSessionCapabilities {
  return {
    configuration: {
      selectModel: Boolean(configuration?.has("model")),
      selectThinkingOption: Boolean(configuration?.has("thinkingEffort")),
      selectPermissionMode: Boolean(configuration?.has("permissionMode")),
      permissionModeScope: "live",
    },
    history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
    subagents: { observe: true, readTranscript: true },
    autonomousTurns: { observe: false },
    steer: false,
    persistentPlan: false,
  };
}

export class Configuration {
  readonly #options = new Map<ConfigId, { current: string; choices: Choice[] }>();
  readonly #models;
  readonly #disabled = new Set<ConfigId>();
  readonly state: HarnessSessionState;
  readonly catalog: HarnessModelCatalog;

  constructor(options: SessionConfigOption[] | null | undefined) {
    if (options != null && !Array.isArray(options))
      throw new MiniMaxError("protocolError", "Invalid MiniMax Code configuration options");
    for (const option of options ?? []) {
      const id = option?.id;
      if (id !== "model" && id !== "thinkingEffort" && id !== "permissionMode") continue;
      if (
        option.type !== "select" ||
        typeof option.currentValue !== "string" ||
        !Array.isArray(option.options) ||
        this.#options.has(id)
      ) {
        throw new MiniMaxError("protocolError", "Invalid MiniMax Code configuration option");
      }
      const choices: Choice[] = [];
      for (const child of option.options) {
        const entries = "options" in child ? child.options : [child];
        for (const choice of entries) {
          if (
            typeof choice?.value !== "string" ||
            !nativeId(choice?.name) ||
            choices.some(({ value }) => value === choice.value)
          ) {
            throw new MiniMaxError("protocolError", "Invalid MiniMax Code configuration choice");
          }
          choices.push({ value: choice.value, name: choice.name.slice(0, 256) });
        }
      }
      const allowed =
        id === "permissionMode" ? choices.filter(({ value }) => permissionIds.has(value)) : choices;
      if (!choices.some(({ value }) => value === option.currentValue)) {
        throw new MiniMaxError(
          "protocolError",
          "MiniMax Code current configuration choice was not advertised",
        );
      }
      this.#options.set(id, { current: option.currentValue, choices: allowed });
    }
    const model = this.#options.get("model");
    const thinking = this.#options.get("thinkingEffort");
    const permission = this.#options.get("permissionMode");
    this.#models = modelChoices(model?.choices ?? []);
    const effectiveModel = model && decodeAcpModelValue(model.current);
    const effectiveLabel = model?.choices.find(({ value }) => value === model.current)?.name;
    const thinkingOptions = (thinking?.choices ?? []).map(({ value, name }) =>
      harnessThinkingOptionSchema.parse({ id: value, label: name }),
    );
    const effectiveThinking = thinkingOptions.find(({ id }) => id === thinking?.current)?.id;
    const effectivePermission = permission?.choices.find(
      ({ value }) => value === permission.current,
    );
    const permissionMode =
      effectivePermission &&
      harnessPermissionModeSchema.parse({
        id: effectivePermission.value,
        label: effectivePermission.name,
      });
    this.state = {
      ...(effectiveModel ? { effectiveModel } : {}),
      ...(effectiveLabel ? { resolvedModelLabel: effectiveLabel } : {}),
      ...(thinking ? { availableThinkingOptions: thinkingOptions } : {}),
      ...(effectiveThinking ? { effectiveThinkingOptionId: effectiveThinking } : {}),
      ...(permissionMode ? { effectivePermissionModeId: permissionMode.id } : {}),
    };
    this.catalog = {
      models: [...this.#models.values()].map(({ model }) =>
        model.ref.id === effectiveModel?.id
          ? {
              ...model,
              label: effectiveLabel ?? model.label,
              supportedThinkingOptionIds: thinkingOptions.map(({ id }) => id),
            }
          : model,
      ),
      ...(effectiveModel ? { defaultModel: effectiveModel } : {}),
      ...(effectiveThinking ? { defaultThinkingOptionId: effectiveThinking } : {}),
      thinkingOptions,
      thinkingOptionsScope: "activeModel",
    };
  }

  has(id: ConfigId): boolean {
    return !this.#disabled.has(id) && Boolean(this.#options.get(id)?.choices.length);
  }
  disableWrites(): void {
    for (const id of this.#options.keys()) this.#disabled.add(id);
  }

  current(id: ConfigId): string | undefined {
    return this.#options.get(id)?.current;
  }

  modelVariantFallback(value: string): string | undefined {
    if (!value.endsWith(":v:")) return;
    const ref = decodeAcpModelValue(value);
    const wire = ref && this.#models.get(ref.id)?.wire;
    if (wire?.length === 2)
      return wire.find((entry) => !entry.endsWith(":v:") && entry.split(":")[3] === "v");
  }

  select(id: "model", ref: HarnessModelRef): string;
  select(id: "thinkingEffort" | "permissionMode", ref: string): string;
  select(id: ConfigId, ref: HarnessModelRef | string): string {
    if (!this.has(id))
      throw new MiniMaxError("unsupported", `MiniMax Code does not advertise ${id} selection`);
    const option = this.#options.get(id)!;
    if (typeof ref === "string") {
      if (option.choices.some(({ value }) => value === ref)) return ref;
    } else if (!ref.serviceTier) {
      if (this.state.effectiveModel?.id === ref.id) return option.current;
      const wire = this.#models.get(ref.id)?.wire;
      if (wire?.length === 1 && wire[0] !== undefined) return wire[0];
      const unvaried = wire?.find((value) => value.split(":")[3] === "u");
      if (unvaried) return unvaried;
      const bare = wire?.find((value) => value.endsWith(":v:"));
      if (wire?.length === 2 && bare) return bare;
    }
    throw new MiniMaxError(
      "invalidRequest",
      `MiniMax Code did not advertise an unambiguous ${id} choice`,
    );
  }
}
