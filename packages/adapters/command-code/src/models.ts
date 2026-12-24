import type {
  SessionConfigOption,
  SessionConfigSelectOption,
  SessionModeState,
} from "@agentclientprotocol/sdk";
import type {
  HarnessModelCatalog,
  HarnessModelRef,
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
import { COMMAND_CODE_BYPASS_PERMISSIONS } from "./command.js";
import { CommandCodeError } from "./errors.js";

export const NO_HISTORY_OPERATIONS = {
  fork: false,
  forkAcrossCwd: false,
  rollbackLastTurn: false,
} as const;

export interface CommandCodeSessionInfo {
  modes?: SessionModeState | null;
  configOptions?: SessionConfigOption[] | null;
}

export interface CommandCodeChoiceValue {
  value: string;
  name: string;
  description?: string;
}

export interface CommandCodeChoice {
  configId: string;
  current?: string;
  values: CommandCodeChoiceValue[];
}

function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function flattenedOptions(option: SessionConfigOption): SessionConfigSelectOption[] {
  if (option.type !== "select" || !Array.isArray(option.options)) {
    throw new CommandCodeError("protocolError", "Invalid Command Code configuration option");
  }
  const choices: SessionConfigSelectOption[] = [];
  for (const entry of option.options) {
    if ("group" in entry) {
      if (!Array.isArray(entry.options)) {
        throw new CommandCodeError("protocolError", "Invalid Command Code configuration group");
      }
      choices.push(...entry.options);
    } else {
      choices.push(entry);
    }
  }
  return choices;
}

function selectChoice(
  info: CommandCodeSessionInfo,
  match: (option: SessionConfigOption) => boolean,
): CommandCodeChoice | undefined {
  if (info.configOptions != null && !Array.isArray(info.configOptions)) {
    throw new CommandCodeError("protocolError", "Invalid Command Code configuration options");
  }
  const option = info.configOptions?.find(match);
  if (!option) return undefined;
  const seen = new Set<string>();
  const values: CommandCodeChoiceValue[] = [];
  for (const choice of flattenedOptions(option)) {
    const value = choice.value;
    const name = text(choice.name);
    if (
      typeof value !== "string" ||
      value.trim() === "" ||
      value.length > 512 ||
      /[\u0000-\u001f\u007f]/u.test(value) ||
      !name ||
      seen.has(value)
    ) {
      throw new CommandCodeError("protocolError", "Invalid Command Code configuration choice");
    }
    seen.add(value);
    const description = text(choice.description);
    values.push({
      value,
      name: name.slice(0, 256),
      ...(description ? { description: description.slice(0, 1024) } : {}),
    });
  }
  const current = typeof option.currentValue === "string" ? option.currentValue : undefined;
  return {
    configId: option.id,
    values,
    ...(current !== undefined && current.trim() ? { current } : {}),
  };
}

export function commandCodeModelChoice(
  info: CommandCodeSessionInfo,
): CommandCodeChoice | undefined {
  return selectChoice(info, (option) => option.id === "model" || option.category === "model");
}

export function commandCodeEffortChoice(
  info: CommandCodeSessionInfo,
): CommandCodeChoice | undefined {
  return selectChoice(
    info,
    (option) => option.id === "effort" || option.category === "thought_level",
  );
}

const MODE_PRESENTATION: Readonly<
  Record<
    string,
    {
      label: string;
      description: string;
      esLabel: string;
      esDescription: string;
      zhLabel: string;
      zhDescription: string;
      dangerous?: true;
    }
  >
> = {
  default: {
    label: "Standard",
    description: "Ask before running tools that change anything.",
    esLabel: "Estándar",
    esDescription: "Pide permiso antes de ejecutar herramientas que hagan cambios.",
    zhLabel: "标准",
    zhDescription: "执行任何更改前先询问。",
  },
  "auto-accept": {
    label: "Accept Edits",
    description: "Auto-accept file edits; still ask for riskier actions.",
    esLabel: "Aceptar ediciones",
    esDescription:
      "Acepta automáticamente los cambios en archivos y pide permiso para acciones de mayor riesgo.",
    zhLabel: "自动接受编辑",
    zhDescription: "自动接受文件编辑；风险操作仍会询问。",
  },
  plan: {
    label: "Plan",
    description: "Research and plan only — no edits or commands.",
    esLabel: "Planificación",
    esDescription: "Solo investiga y planifica. No edita archivos ni ejecuta comandos.",
    zhLabel: "计划",
    zhDescription: "仅研究与制定计划，不编辑或执行命令。",
  },
  "dont-ask": {
    label: "Don't Ask",
    description: "Run without prompting, keeping the safety rails on.",
    esLabel: "No preguntar",
    esDescription: "Ejecuta sin preguntar y mantiene las restricciones de seguridad.",
    zhLabel: "不再询问",
    zhDescription: "不提示直接运行，保留安全限制。",
  },
  bypass: {
    label: "Bypass Permissions",
    description: "Skip every permission check (use with care).",
    esLabel: "Omitir controles de permisos",
    esDescription: "Omite todas las comprobaciones de permisos. Úsalo con precaución.",
    zhLabel: "跳过权限确认",
    zhDescription: "跳过所有权限检查（请谨慎使用）。",
    dangerous: true,
  },
};

export function commandCodePermissionModes(
  info: CommandCodeSessionInfo,
): HarnessPermissionModeCatalog | undefined {
  const modes = info.modes;
  if (!modes || !Array.isArray(modes.availableModes) || modes.availableModes.length === 0) {
    return undefined;
  }
  const parsed = [];
  const seen = new Set<string>();
  for (const mode of modes.availableModes) {
    const id = harnessPermissionModeIdSchema.safeParse(mode.id);
    if (!id.success || seen.has(id.data)) continue;
    seen.add(id.data);
    const presentation = MODE_PRESENTATION[id.data];
    const label = text(mode.name)?.slice(0, 256) ?? presentation?.label ?? id.data;
    const description = text(mode.description)?.slice(0, 1024) ?? presentation?.description;
    parsed.push({
      id: id.data,
      label,
      ...(description ? { description } : {}),
      ...(presentation?.dangerous ? { dangerous: true } : {}),
      ...(presentation
        ? {
            localizations: {
              es: { label: presentation.esLabel, description: presentation.esDescription },
              "zh-CN": {
                label: presentation.zhLabel,
                description: presentation.zhDescription,
              },
            },
          }
        : {}),
    });
  }
  if (!parsed.length) return undefined;
  const current = harnessPermissionModeIdSchema.safeParse(modes.currentModeId);
  if (!current.success || !parsed.some(({ id }) => id === current.data)) {
    throw new CommandCodeError(
      "protocolError",
      "Command Code current permission mode was not advertised",
    );
  }
  return harnessPermissionModeCatalogSchema.parse({
    defaultModeId: current.data,
    modes: parsed,
  });
}

function thinkingOptions(info: CommandCodeSessionInfo): HarnessThinkingOption[] {
  const effort = commandCodeEffortChoice(info);
  return (effort?.values ?? []).flatMap(({ value, name }) => {
    const id = harnessThinkingOptionIdSchema.safeParse(value);
    return id.success ? [{ id: id.data, label: name || value }] : [];
  });
}

export function commandCodeState(
  info: CommandCodeSessionInfo,
): Omit<HarnessSessionState, "nativeRef"> {
  const modelChoice = commandCodeModelChoice(info);
  const currentModel = modelChoice?.current;
  const resolvedModelLabel = modelChoice?.values.find(({ value }) => value === currentModel)?.name;
  const modelRef: HarnessModelRef | undefined =
    currentModel && harnessModelRefSchema.safeParse({ id: currentModel }).success
      ? harnessModelRefSchema.parse({ id: currentModel })
      : undefined;
  const effort = commandCodeEffortChoice(info);
  const thinking = thinkingOptions(info);
  const effectiveThinking = thinking.find(({ id }) => id === effort?.current);
  const mode = harnessPermissionModeIdSchema.safeParse(info.modes?.currentModeId);
  return {
    ...(modelRef ? { effectiveModel: modelRef } : {}),
    ...(resolvedModelLabel ? { resolvedModelLabel } : {}),
    availableThinkingOptions: thinking,
    ...(effectiveThinking ? { effectiveThinkingOptionId: effectiveThinking.id } : {}),
    ...(mode.success ? { effectivePermissionModeId: mode.data } : {}),
  };
}

export function commandCodeCatalog(info: CommandCodeSessionInfo): HarnessModelCatalog {
  const modelChoice = commandCodeModelChoice(info);
  const models = (modelChoice?.values ?? []).flatMap(({ value, name }) => {
    const ref = harnessModelRefSchema.safeParse({ id: value });
    if (!ref.success) return [];
    return [{ ref: ref.data, label: name }];
  });
  const thinking = thinkingOptions(info);
  const effort = commandCodeEffortChoice(info);
  const defaultModel = models.find(({ ref }) => ref.id === modelChoice?.current)?.ref;
  const defaultThinking = thinking.find(({ id }) => id === effort?.current)?.id;
  return harnessModelCatalogSchema.parse({
    models: models.map((model) =>
      model.ref.id === defaultModel?.id
        ? { ...model, supportedThinkingOptionIds: thinking.map(({ id }) => id) }
        : model,
    ),
    ...(defaultModel ? { defaultModel } : {}),
    thinkingOptions: thinking,
    ...(defaultThinking ? { defaultThinkingOptionId: defaultThinking } : {}),
    thinkingOptionsScope: "activeModel",
  });
}

export function commandCodeCapabilities(info: CommandCodeSessionInfo): HarnessSessionCapabilities {
  return {
    configuration: {
      selectModel: Boolean(commandCodeModelChoice(info)?.values.length),
      selectThinkingOption: Boolean(commandCodeEffortChoice(info)?.values.length),
      selectPermissionMode: Boolean(commandCodePermissionModes(info)),
      permissionModeScope: "live",
    },
    history: NO_HISTORY_OPERATIONS,
  };
}

export function isBypassPermissionMode(mode: string | undefined): boolean {
  return mode === COMMAND_CODE_BYPASS_PERMISSIONS;
}
