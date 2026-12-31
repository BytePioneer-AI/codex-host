import type { JsonObject, JsonValue } from "@codexhost/protocol-core";
import {
  harnessCommandCatalogSchema,
  harnessCommandDescriptorSchema,
  harnessConfigurationStateSchema,
} from "@codexhost/shared-contracts";
import { officialCodexModelRef } from "../official-codex-model-ref.js";
import {
  nativePermissionModeId,
  nativePermissionSettingsMatch,
} from "./native-permission-presets.js";

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Desktop lists native models for the Provider on each Thread. External Threads use
// a marker, but a user may also have a real Provider with that name. Let Codex decide.
export function isUnconfiguredExternalModelList(
  method: string,
  params: JsonObject,
  error: unknown,
): boolean {
  return (
    method === "model/list" &&
    params.modelProvider === "codexhost" &&
    isRecord(error) &&
    error.code === -32600 &&
    isRecord(error.data) &&
    error.data.type === "modelProviderNotConfigured" &&
    error.data.modelProvider === params.modelProvider
  );
}

export function canInheritOfficialForkModel(
  params: JsonObject,
): params is JsonObject & { threadId: string } {
  return (
    typeof params.threadId === "string" &&
    params.path == null &&
    params.history == null &&
    params.model == null &&
    params.modelProvider == null &&
    (params.config == null ||
      (isRecord(params.config) &&
        params.config.model == null &&
        params.config.model_provider == null))
  );
}

export function nativeCollaborationMode(settings: JsonObject): "plan" | "default" | undefined {
  const mode = isRecord(settings.collaborationMode) ? settings.collaborationMode.mode : undefined;
  return mode === "plan" || mode === "default" ? mode : undefined;
}

export function nativeCollaborationSettingsMatch(requested: JsonObject, applied: JsonObject) {
  const expected = requested.collaborationMode;
  const actual = applied.collaborationMode;
  return (
    isRecord(expected) &&
    isRecord(expected.settings) &&
    isRecord(actual) &&
    isRecord(actual.settings) &&
    actual.mode === expected.mode &&
    actual.settings.model === expected.settings.model &&
    (Object.hasOwn(expected.settings, "reasoning_effort")
      ? (actual.settings.reasoning_effort ?? null) === (expected.settings.reasoning_effort ?? null)
      : true)
  );
}

export function nativeThreadConfiguration(settings: JsonObject) {
  const permissionModeId = nativePermissionModeId(settings);
  const collaborationEffort =
    isRecord(settings.collaborationMode) && isRecord(settings.collaborationMode.settings)
      ? settings.collaborationMode.settings.reasoning_effort
      : undefined;
  const effort = settings.effort ?? settings.reasoningEffort ?? collaborationEffort;
  return harnessConfigurationStateSchema.parse({
    ...(typeof settings.model === "string"
      ? {
          effectiveModel: officialCodexModelRef(
            settings.model,
            typeof settings.serviceTier === "string" ? settings.serviceTier : null,
          ),
          resolvedModelLabel: settings.model,
        }
      : {}),
    ...(typeof effort === "string" ? { effectiveThinkingOptionId: effort } : {}),
    ...(permissionModeId ? { effectivePermissionModeId: permissionModeId } : {}),
  });
}

/** The empty RPC response acknowledges submission, not applied settings. */
export async function updateNativeThreadSettings(
  request: (method: string, params: JsonObject) => Promise<JsonObject>,
  notifications: Set<(value: JsonValue) => void>,
  threadId: string,
  settings: JsonObject,
  onConfirmed?: () => void,
  options?: {
    readonly allowClampedApprovalPolicy?: boolean;
    readonly clampedApprovalGraceMs?: number;
  },
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let clampedTimer: ReturnType<typeof setTimeout> | undefined;
  let listener: (value: JsonValue) => void = () => {};
  const settingsWithoutApproval: JsonObject = { ...settings };
  delete settingsWithoutApproval.approvalPolicy;
  const allowClamped =
    options?.allowClampedApprovalPolicy === true && settings.approvalPolicy !== undefined;
  const clampedGraceMs = options?.clampedApprovalGraceMs ?? 500;
  const confirmed = new Promise<JsonObject>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error("Codex settings confirmation timed out")), 15_000);
    listener = (value) => {
      if (value === null) {
        reject(new Error("Official Codex stopped before confirming settings"));
        return;
      }
      if (
        !isRecord(value) ||
        value.method !== "thread/settings/updated" ||
        !isRecord(value.params) ||
        value.params.threadId !== threadId
      )
        return;
      const applied = value.params.threadSettings;
      if (!isRecord(applied) || typeof applied.model !== "string") {
        reject(new Error("Codex returned invalid model settings"));
        return;
      }
      // A preceding turn/start can still have a settings notification in flight.
      if (settings.model !== undefined && applied.model !== settings.model) return;
      if (nativeCollaborationMode(settings) && !nativeCollaborationSettingsMatch(settings, applied))
        return;
      if (settings.effort !== undefined && applied.effort !== settings.effort) return;
      if (Object.hasOwn(settings, "serviceTier")) {
        if (!(applied.serviceTier === null || typeof applied.serviceTier === "string")) {
          reject(new Error("Codex returned invalid service tier settings"));
          return;
        }
        if ((applied.serviceTier ?? "default") !== (settings.serviceTier ?? "default")) return;
      }
      if (!nativePermissionSettingsMatch(settings, applied)) {
        if (allowClamped && nativePermissionSettingsMatch(settingsWithoutApproval, applied)) {
          if (clampedTimer !== undefined) clearTimeout(clampedTimer);
          clampedTimer = setTimeout(() => {
            onConfirmed?.();
            resolve(applied);
          }, clampedGraceMs);
        }
        return;
      }
      if (clampedTimer !== undefined) clearTimeout(clampedTimer);
      onConfirmed?.();
      resolve(applied);
    };
    notifications.add(listener);
  });
  try {
    const [, applied] = await Promise.all([
      request("thread/settings/update", { threadId, ...settings }).then((response) => {
        if (isRecord(response.error)) throw new Error(String(response.error.message));
      }),
      confirmed,
    ]);
    return applied;
  } finally {
    clearTimeout(timer);
    if (clampedTimer !== undefined) clearTimeout(clampedTimer);
    notifications.delete(listener);
  }
}

function nativeSkills(result: JsonObject, globalOnly = false) {
  const skills = new Map<string, { name: string; path: string }>();
  const commands = [];
  const warnings: string[] = [];
  if (!Array.isArray(result.data)) warnings.push("Codex returned an invalid Skills list");
  for (const entry of Array.isArray(result.data) ? result.data : []) {
    if (!isRecord(entry) || !Array.isArray(entry.skills)) {
      warnings.push("Codex returned an invalid Skills list entry");
      continue;
    }
    for (const error of Array.isArray(entry.errors) ? entry.errors : []) {
      warnings.push(`Codex Skill error: ${JSON.stringify(error)}`);
    }
    for (const skill of entry.skills) {
      // Filter before deduplication so a repo Skill cannot shadow a global one.
      if (
        globalOnly &&
        (!isRecord(skill) ||
          (skill.scope !== "user" && skill.scope !== "system" && skill.scope !== "admin"))
      )
        continue;
      if (isRecord(skill) && skill.enabled === false) continue;
      const command = harnessCommandDescriptorSchema.safeParse(
        isRecord(skill)
          ? {
              id: `skill:${skill.name}`,
              invocation: `$${skill.name}`,
              label: skill.name,
              ...(typeof skill.description === "string" && skill.description.trim()
                ? { description: skill.description.trim().slice(0, 512) }
                : {}),
              argumentMode: "text",
              kind: "skill",
            }
          : null,
      );
      if (
        !isRecord(skill) ||
        skill.enabled !== true ||
        typeof skill.name !== "string" ||
        skill.name !== skill.name.trim() ||
        typeof skill.path !== "string" ||
        !skill.path.trim() ||
        !command.success
      ) {
        warnings.push(`Skipped invalid Codex Skill: ${JSON.stringify(skill)}`);
        continue;
      }
      // Codex lists workspace Skills before same-named user Skills. Keep that order.
      const previous = skills.get(skill.name);
      if (previous) {
        warnings.push(
          `Skipped duplicate Skill '${skill.name}' at ${skill.path}; using ${previous.path}`,
        );
        continue;
      }
      skills.set(skill.name, { name: skill.name, path: skill.path });
      commands.push(command.data);
    }
  }
  return { skills, commands, warnings };
}

export function nativeThreadSkillInput(result: JsonObject, name: string): JsonObject | undefined {
  const skill = nativeSkills(result).skills.get(name);
  return skill ? { type: "skill", ...skill } : undefined;
}

/** A draft has no Thread yet, so it can offer Skills but not `/compact` or `/review`. */
export function nativeDraftSkillCommands(skills: JsonObject, globalOnly = false) {
  const { commands, warnings } = nativeSkills(skills, globalOnly);
  return harnessCommandCatalogSchema.parse({
    source: "live",
    commands,
    ...(warnings.length ? { warnings } : {}),
  });
}

export function nativeThreadCommands(skills: JsonObject) {
  const catalog = nativeSkills(skills);
  return harnessCommandCatalogSchema.parse({
    ...(catalog.warnings.length ? { warnings: catalog.warnings } : {}),
    source: "live",
    commands: [
      {
        id: "compact",
        invocation: "/compact",
        label: "Compact",
        description: "Summarize the conversation to free up context",
        argumentMode: "none",
      },
      {
        id: "review",
        invocation: "/review",
        label: "Review",
        description: "Review uncommitted changes; type /review instructions for a custom review",
        argumentMode: "none",
      },
      ...catalog.commands,
    ],
  });
}
