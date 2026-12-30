import type {
  HarnessPermissionMode,
  HarnessPermissionModeCatalog,
  HarnessPermissionModeId,
} from "@codexhost/shared-contracts";
import { harnessPermissionModeIdSchema } from "@codexhost/shared-contracts";

export const KIRO_DEFAULT_PERMISSION_MODE_ID = harnessPermissionModeIdSchema.parse("autopilot");
export const KIRO_YOLO_MODE_ID = harnessPermissionModeIdSchema.parse("yolo");

export const KIRO_PERMISSION_MODES: HarnessPermissionMode[] = [
  {
    id: KIRO_DEFAULT_PERMISSION_MODE_ID,
    label: "Autopilot",
    localizations: {
      "zh-CN": { label: "自动执行", description: "在原生策略范围内自动执行工具。" },
    },
    description: "Automatic tool execution within native policy bounds",
  },
  {
    id: harnessPermissionModeIdSchema.parse("supervised"),
    label: "Supervised",
    localizations: { "zh-CN": { label: "人工监督", description: "人工审核工具审批与文件修改。" } },
    description: "Manual review of tool approvals and file modifications",
  },
  {
    id: KIRO_YOLO_MODE_ID,
    label: "YOLO",
    dangerous: true,
    description:
      "Auto-approve tools, including file access outside the workspace. Kiro can still ask or deny. New chats may reuse this choice.",
    localizations: {
      "zh-CN": {
        label: "YOLO",
        description:
          "自动批准工具调用，可访问工作区外文件。Kiro 仍可询问或拒绝。新会话可能沿用此选择。",
      },
    },
  },
];

export const KIRO_PERMISSION_MODE_CATALOG: HarnessPermissionModeCatalog = {
  modes: KIRO_PERMISSION_MODES,
  defaultModeId: KIRO_DEFAULT_PERMISSION_MODE_ID,
};

export const KIRO_BASIC_PERMISSION_MODE_CATALOG: HarnessPermissionModeCatalog = {
  modes: KIRO_PERMISSION_MODES.filter(({ id }) => id !== KIRO_YOLO_MODE_ID),
  defaultModeId: KIRO_DEFAULT_PERMISSION_MODE_ID,
};

/** The session preset and the Autopilot switch are distinct ACP inputs. */
export function kiroPermissionSettings(modeId: HarnessPermissionModeId) {
  return {
    autopilot: decodeKiroPermissionMode(modeId),
    ...(modeId === KIRO_YOLO_MODE_ID ? { policyPreset: "allow-all" as const } : {}),
  };
}

export function decodeKiroPermissionMode(modeId: HarnessPermissionModeId): "on" | "off" {
  if (modeId === "supervised") return "off";
  if (modeId === KIRO_DEFAULT_PERMISSION_MODE_ID || modeId === KIRO_YOLO_MODE_ID) return "on";
  throw new Error("Unknown Kiro permission mode");
}

export function encodeKiroPermissionMode(nativeValue: unknown): HarnessPermissionModeId {
  if (nativeValue === "off" || nativeValue === false) {
    return harnessPermissionModeIdSchema.parse("supervised");
  }
  return KIRO_DEFAULT_PERMISSION_MODE_ID;
}
