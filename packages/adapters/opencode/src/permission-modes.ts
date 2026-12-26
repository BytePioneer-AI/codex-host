import type { PermissionRuleset } from "@opencode-ai/sdk/v2";
import {
  harnessPermissionModeCatalogSchema,
  harnessPermissionModeIdSchema,
  type HarnessPermissionModeCatalog,
  type HarnessPermissionModeId,
} from "@codexhost/shared-contracts";

export type OpenCodePermissionMode = "default" | "ask" | "allow";

const nativePermissionModes = new Set<OpenCodePermissionMode>(["default", "ask", "allow"]);

export const OPENCODE_DEFAULT_PERMISSION_MODE_ID = harnessPermissionModeIdSchema.parse("default");

export const OPENCODE_PERMISSION_MODE_CATALOG: HarnessPermissionModeCatalog =
  harnessPermissionModeCatalogSchema.parse({
    modes: [
      {
        id: "default",
        label: "Default",
        localizations: {
          es: {
            label: "Predeterminado",
            description: "Usa las reglas de permisos configuradas en OpenCode.",
          },
          "zh-CN": { label: "默认", description: "使用 OpenCode 已配置的权限规则。" },
        },
        description: "Use OpenCode's configured permission rules.",
      },
      {
        id: "ask",
        label: "Ask",
        localizations: {
          es: {
            label: "Preguntar",
            description: "Pregunta antes de ejecutar acciones protegidas de OpenCode.",
          },
          "zh-CN": { label: "询问", description: "执行受保护的 OpenCode 操作前询问。" },
        },
        description: "Ask before protected OpenCode actions.",
      },
      {
        id: "allow",
        label: "Allow all",
        localizations: {
          es: {
            label: "Permitir todo",
            description: "Permite las acciones de OpenCode sin pedir aprobación.",
          },
          "zh-CN": { label: "全部允许", description: "允许 OpenCode 操作，无需批准提示。" },
        },
        description: "Allow OpenCode actions without approval prompts.",
        dangerous: true,
      },
    ],
    defaultModeId: OPENCODE_DEFAULT_PERMISSION_MODE_ID,
  });

export function decodeOpenCodePermissionModeId(
  permissionModeId: HarnessPermissionModeId,
): OpenCodePermissionMode {
  const parsed = harnessPermissionModeIdSchema.parse(permissionModeId);
  if (!nativePermissionModes.has(parsed as OpenCodePermissionMode)) {
    throw new Error("OpenCode Permission Mode belongs to another Adapter");
  }
  return parsed as OpenCodePermissionMode;
}

export function openCodePermissionRules(
  permissionMode: Exclude<OpenCodePermissionMode, "default">,
): PermissionRuleset {
  return [{ permission: "*", pattern: "*", action: permissionMode }];
}

export function permissionModeFromSession(
  permission: PermissionRuleset | undefined,
): OpenCodePermissionMode {
  for (let index = (permission?.length ?? 0) - 1; index >= 0; index -= 1) {
    const rule = permission?.[index];
    if (rule?.permission !== "*" || rule.pattern !== "*") continue;
    if (rule.action === "ask" || rule.action === "allow") return rule.action;
  }
  return "default";
}

export function requestedPermissionRules(
  current: PermissionRuleset | undefined,
  permissionMode: OpenCodePermissionMode,
): PermissionRuleset {
  const withoutCodexhostMode = (current ?? []).filter(
    (rule) => rule.permission !== "*" || rule.pattern !== "*" || !isCodexhostModeRule(rule.action),
  );
  if (permissionMode === "default") return withoutCodexhostMode;
  return [...withoutCodexhostMode, ...openCodePermissionRules(permissionMode)];
}

function isCodexhostModeRule(action: string): boolean {
  return action === "ask" || action === "allow";
}
