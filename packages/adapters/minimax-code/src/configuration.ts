import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import type { HarnessSessionState } from "@codexhost/harness-adapter";
import {
  harnessModelRefSchema,
  harnessPermissionModeSchema,
  harnessThinkingOptionSchema,
  type HarnessModel,
  type HarnessModelCatalog,
  type HarnessModelRef,
  type HarnessPermissionModeCatalog,
  type HarnessSessionCapabilities,
} from "@codexhost/shared-contracts";
import { BYPASS_PERMISSIONS, MiniMaxError, nativeId, record } from "./native.js";

const permissionIds = new Set(["default", "auto", BYPASS_PERMISSIONS]);
type ConfigId = "model" | "thinkingEffort" | "permissionMode";
type Choice = { value: string; name: string; _meta?: unknown };

function modelRef(provider: unknown, model: unknown): HarnessModelRef | undefined {
  if (!nativeId(provider) || provider.includes("/") || !nativeId(model)) return;
  return harnessModelRefSchema.safeParse({ id: `${provider}/${model}` }).data;
}

type ModelOption = { value: string; ref: HarnessModelRef; variant: string | undefined };

function decodeModelOption(value: string, metadata?: unknown): ModelOption | undefined {
  let provider: string, model: string, variant: string | undefined;
  if (value.startsWith("m:")) {
    const [, p, m, kind, v, ...extra] = value.split(":");
    if (
      !p ||
      !m ||
      extra.length ||
      !((kind === "u" && v === undefined) || (kind === "v" && v !== undefined))
    )
      return;
    try {
      provider = decodeURIComponent(p);
      model = decodeURIComponent(m);
      variant = v === undefined ? undefined : decodeURIComponent(v);
    } catch {
      return;
    }
  } else {
    const slash = value.indexOf("/");
    if (slash < 1) return;
    provider = value.slice(0, slash);
    const rest = value.slice(slash + 1);
    const hash = rest.lastIndexOf("#");
    model = hash < 0 ? rest : rest.slice(0, hash);
    if (hash >= 0) {
      const suffix = rest.slice(hash + 1);
      if (!nativeId(suffix)) return;
      variant = suffix === "none-thinking" ? "" : suffix;
    }
  }
  const ref = modelRef(provider, model);
  if (!ref) return;
  if (metadata != null) {
    const meta = record(metadata);
    if (!meta) return;
    if ("minimax-code/model" in meta) {
      const info = record(meta["minimax-code/model"]);
      if (
        info?.providerId !== provider ||
        info.modelId !== model ||
        (info.variant !== undefined &&
          (typeof info.variant !== "string" || (variant !== undefined && info.variant !== variant)))
      )
        return;
    }
  }
  return { value, ref, variant };
}

export function decodeAcpModelValue(value: string): HarnessModelRef | undefined {
  return decodeModelOption(value)?.ref;
}

function modelChoices(choices: Choice[]) {
  const models = new Map<string, { model: HarnessModel; wire: ModelOption[] }>();
  for (const choice of choices) {
    const entry = decodeModelOption(choice.value, choice._meta);
    if (!entry) throw new MiniMaxError("protocolError", "Invalid MiniMax Code model option");
    const group = models.get(entry.ref.id);
    if (group) group.wire.push(entry);
    else models.set(entry.ref.id, { model: { ref: entry.ref, label: choice.name }, wire: [entry] });
  }
  return models;
}

export function capabilities(configuration?: Configuration): HarnessSessionCapabilities {
  return {
    configuration: {
      selectModel: Boolean(configuration?.has("model")),
      selectThinkingOption: Boolean(configuration?.has("thinkingEffort")),
      selectPermissionMode: Boolean(
        configuration?.permissionModes && configuration.has("permissionMode"),
      ),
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
  readonly permissionModes?: HarnessPermissionModeCatalog;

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
          choices.push({
            value: choice.value,
            name: choice.name.slice(0, 256),
            _meta: choice._meta,
          });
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
    if (permissionMode) {
      this.permissionModes = {
        defaultModeId: permissionMode.id,
        modes: permission!.choices.map(({ value, name }) =>
          harnessPermissionModeSchema.parse({ id: value, label: name }),
        ),
      };
    }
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
    const entry = decodeModelOption(value);
    if (entry?.variant !== "") return;
    const wire = this.#models.get(entry.ref.id)?.wire;
    if (wire?.length === 2) return wire.find(({ variant }) => variant)?.value;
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
      if (wire?.length === 1) return wire[0]!.value;
      const unvaried = wire?.filter(({ variant }) => variant === undefined);
      if (unvaried?.length === 1) return unvaried[0]!.value;
      const bare = wire?.filter(({ variant }) => variant === "");
      if (wire?.length === 2 && bare?.length === 1) return bare[0]!.value;
    }
    throw new MiniMaxError(
      "invalidRequest",
      `MiniMax Code did not advertise an unambiguous ${id} choice`,
    );
  }
}
