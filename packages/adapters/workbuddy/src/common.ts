import type { CodeBuddyRuntimeProfile } from "@codexhost/adapter-codebuddy";
import { harnessCommandCatalogSchema, harnessIdSchema } from "@codexhost/shared-contracts";

export const WORKBUDDY_ID = harnessIdSchema.parse("workbuddy");

export const WORKBUDDY_COMMAND_CATALOG = harnessCommandCatalogSchema.parse({
  commands: [
    {
      id: "workbuddy.compact",
      invocation: "/compact",
      localizations: { "zh-CN": { label: "压缩上下文", description: "压缩当前对话上下文" } },
      label: "Compact context",
      description: "Compact the current WorkBuddy Session context",
      argumentMode: "text",
    },
    {
      id: "workbuddy.init",
      invocation: "/init",
      label: "Initialize project guide",
      description: "Generate native project instructions with WorkBuddy",
      argumentMode: "none",
    },
  ],
});

export const WORKBUDDY_RUNTIME_PROFILE: CodeBuddyRuntimeProfile = {
  harnessId: WORKBUDDY_ID,
  displayName: "WorkBuddy",
  interactionIdPrefix: "workbuddy",
  configDirectoryEnvironmentVariables: ["WORKBUDDY_CONFIG_DIR"],
  defaultConfigDirectoryName: ".workbuddy-ai",
  // WorkBuddy's native PathUtils.compressPath preserves case, dots, spaces and Unicode.
  projectDirectoryName: (cwd) =>
    cwd
      .replace(/[/\\:]/gu, "-")
      .replace(/^-+/u, "")
      .replace(/-+$/u, "")
      .replace(/-+/gu, "-"),
  staticCommandCatalog: WORKBUDDY_COMMAND_CATALOG,
  nativeCommands: true,
  modelRates: true,
  contextWindowSelection: true,
  defaultThinkingOptionId: "enabled",
  historyCapabilities: { fork: true, forkAcrossCwd: true, rollbackLastTurn: true },
};
