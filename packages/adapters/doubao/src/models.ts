import type {
  SessionConfigOption,
  SessionConfigSelectOption,
  SessionModeState,
} from "@agentclientprotocol/sdk";
import type {
  HarnessModelCatalog,
  HarnessPermissionModeCatalog,
  HarnessSessionCapabilities,
  HarnessSessionState,
  HarnessThinkingOption,
} from "@codexhost/harness-adapter";
import {
  harnessModelCatalogSchema,
  harnessModelRefSchema,
  harnessPermissionModeCatalogSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
} from "@codexhost/shared-contracts";
import { DoubaoError } from "./errors.js";

/** Reasoning efforts accepted by `doubao --effort`, in native order. */
export const DOUBAO_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const EFFORT_LABELS: Readonly<Record<string, string>> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

export const BYPASS_PERMISSIONS = harnessPermissionModeIdSchema.parse("bypass_permissions");

/** `doubao acp serve --permission-mode` values; native maps them to its permission levels. */
export const DOUBAO_PERMISSION_MODES: HarnessPermissionModeCatalog =
  harnessPermissionModeCatalogSchema.parse({
    defaultModeId: "default",
    modes: [
      {
        id: "default",
        label: "Always ask",
        description: "Ask before every tool operation.",
        localizations: {
          es: {
            label: "Confirmar siempre",
            description: "Pregunta antes de cada acción de herramienta.",
          },
          "zh-CN": { label: "始终确认", description: "每次工具操作前都询问。" },
        },
      },
      {
        id: "auto",
        label: "Ask when risky",
        description: "Ask only before risky operations.",
        localizations: {
          es: {
            label: "Confirmar en acciones riesgosas",
            description: "Pregunta solo antes de acciones riesgosas.",
          },
          "zh-CN": { label: "风险时确认", description: "仅在风险操作前询问。" },
        },
      },
      {
        id: "plan",
        label: "Plan",
        description: "Plan first; ask before executing the plan.",
        localizations: {
          es: {
            label: "Plan",
            description: "Elabora primero un plan y pregunta antes de ejecutar.",
          },
          "zh-CN": { label: "计划", description: "先制定计划，执行前询问。" },
        },
      },
      {
        id: "bypass_permissions",
        label: "Allow all",
        description: "Allow every operation without asking.",
        dangerous: true,
        localizations: {
          es: {
            label: "Permitir todas las acciones",
            description: "No vuelve a preguntar en ninguna acción.",
          },
          "zh-CN": { label: "允许所有操作", description: "所有操作均不再询问。" },
        },
      },
    ],
  });

export const NO_HISTORY_OPERATIONS = { fork: false, forkAcrossCwd: false, rollbackLastTurn: false };

export interface DoubaoListedModel {
  id: string;
  name: string;
  isDefault: boolean;
  efforts: string[];
  defaultEffort?: string;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function thinkingId(value: unknown): string | undefined {
  return harnessThinkingOptionIdSchema.safeParse(value).success ? (value as string) : undefined;
}

function effortOrder(levels: Iterable<string>): string[] {
  const unique = [...new Set(levels)];
  const known = DOUBAO_EFFORTS.filter((level) => unique.includes(level));
  return [...known, ...unique.filter((level) => !DOUBAO_EFFORTS.includes(level))];
}

/** Parses `doubao model list --json`: `{ok,result:{type:"model_list",models}}`, `{models}` or an array. */
export function parseDoubaoModelList(output: string): DoubaoListedModel[] {
  let value: unknown;
  try {
    value = JSON.parse(output);
  } catch {
    throw new DoubaoError("protocolError", "Doubao model list did not return JSON");
  }
  const envelope = record(value);
  const result = record(envelope?.result) ?? envelope;
  const entries = Array.isArray(value) ? value : result?.models;
  if (!Array.isArray(entries))
    throw new DoubaoError("protocolError", "Doubao model list returned an unexpected shape");
  const models = new Map<string, DoubaoListedModel>();
  for (const entry of entries) {
    const model = record(entry);
    const id = text(model?.id ?? model?.model_id ?? model?.modelId);
    if (!model || !id || models.has(id) || !harnessModelRefSchema.safeParse({ id }).success)
      continue;
    const efforts = effortOrder(
      (Array.isArray(model.efforts) ? model.efforts : []).flatMap((effort) => {
        const level = thinkingId(typeof effort === "string" ? effort : record(effort)?.level);
        return level ? [level] : [];
      }),
    );
    const defaultEffort = thinkingId(model.default_effort ?? model.defaultEffort);
    models.set(id, {
      id,
      name: text(model.name) ?? id,
      isDefault: model.is_default === true || model.isDefault === true,
      efforts,
      ...(defaultEffort && efforts.includes(defaultEffort) ? { defaultEffort } : {}),
    });
  }
  return [...models.values()];
}

export function doubaoCatalog(models: readonly DoubaoListedModel[]): HarnessModelCatalog {
  const defaultModel = models.find((model) => model.isDefault);
  return harnessModelCatalogSchema.parse({
    models: models.map((model) => ({
      ref: { id: model.id },
      label: model.name,
      supportedThinkingOptionIds: model.efforts,
    })),
    ...(defaultModel ? { defaultModel: { id: defaultModel.id } } : {}),
    thinkingOptions: effortOrder(models.flatMap((model) => model.efforts)).map((id) => ({
      id,
      label: EFFORT_LABELS[id] ?? id,
    })),
    ...(defaultModel?.defaultEffort ? { defaultThinkingOptionId: defaultModel.defaultEffort } : {}),
  });
}

/** Native ACP state returned by `session/new` or `session/load` and kept current by updates. */
export interface DoubaoSessionInfo {
  modes?: SessionModeState | null;
  configOptions?: SessionConfigOption[] | null;
}

export interface DoubaoChoice {
  configId: string;
  current?: string;
  values: Array<{ value: string; name: string }>;
}

function selectChoice(
  info: DoubaoSessionInfo,
  match: (option: SessionConfigOption) => boolean,
): DoubaoChoice | undefined {
  const option = info.configOptions?.find(match);
  if (option?.type !== "select") return undefined;
  const values = option.options.flatMap((entry) =>
    "group" in entry ? entry.options : [entry as SessionConfigSelectOption],
  );
  return {
    configId: option.id,
    current: option.currentValue,
    values: values.map(({ value, name }) => ({ value, name })),
  };
}

export function doubaoModelChoice(info: DoubaoSessionInfo): DoubaoChoice | undefined {
  return selectChoice(info, (option) => option.id === "model" || option.category === "model");
}

export function doubaoEffortChoice(info: DoubaoSessionInfo): DoubaoChoice | undefined {
  return selectChoice(
    info,
    (option) => option.id === "effort" || option.category === "thought_level",
  );
}

/** Configuration the native Session has confirmed; omitted values stay native defaults. */
export function doubaoState(info: DoubaoSessionInfo): Omit<HarnessSessionState, "nativeRef"> {
  const model = text(doubaoModelChoice(info)?.current);
  const effort = doubaoEffortChoice(info);
  const thinking: HarnessThinkingOption[] = (effort?.values ?? []).flatMap(({ value, name }) => {
    const id = thinkingId(value);
    return id ? [{ id, label: name.trim() || (EFFORT_LABELS[id] ?? id) }] : [];
  }) as HarnessThinkingOption[];
  const current = thinking.find(({ id }) => id === effort?.current);
  const mode = harnessPermissionModeIdSchema.safeParse(info.modes?.currentModeId);
  return {
    ...(model && harnessModelRefSchema.safeParse({ id: model }).success
      ? { effectiveModel: harnessModelRefSchema.parse({ id: model }) }
      : {}),
    availableThinkingOptions: thinking,
    ...(current ? { effectiveThinkingOptionId: current.id } : {}),
    ...(mode.success ? { effectivePermissionModeId: mode.data } : {}),
  };
}

export function doubaoCapabilities(info: DoubaoSessionInfo): HarnessSessionCapabilities {
  return {
    configuration: {
      selectModel: Boolean(doubaoModelChoice(info)?.values.length),
      selectThinkingOption: Boolean(doubaoEffortChoice(info)?.values.length),
      selectPermissionMode: Boolean(info.modes?.availableModes.length),
      permissionModeScope: "live",
    },
    history: NO_HISTORY_OPERATIONS,
  };
}
