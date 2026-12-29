import { z } from "zod";

export const OFFICIAL_CODEX_MINIMUM_VERSION = "0.161.0";
export const OFFICIAL_CODEX_NPM_PACKAGE = "@openai/codex";

export const CODEX_STATUS_METHOD = "codexhost/codex/status";
export const CODEX_INSTALLATION_METHOD = "codexhost/codex/installation";
export const CODEX_INSTALLATION_START_METHOD = "codexhost/codex/installation/start";
export const CODEX_INSTALLATION_STATUS_METHOD = "codexhost/codex/installation/status";

export const codexEngineSourceSchema = z.enum(["desktop", "cli", "none"]);
export type CodexEngineSource = z.infer<typeof codexEngineSourceSchema>;

export const codexEngineInstallChannelSchema = z.enum([
  "desktop",
  "npm",
  "homebrew",
  "other",
  "none",
]);
export type CodexEngineInstallChannel = z.infer<typeof codexEngineInstallChannelSchema>;

export const codexEngineStatusKindSchema = z.enum([
  "ready",
  "notInstalled",
  "outdated",
  "authenticationRequired",
  "error",
]);
export type CodexEngineStatusKind = z.infer<typeof codexEngineStatusKindSchema>;

export const codexRejectedCandidateSchema = z.object({
  executablePath: z.string().min(1).max(2048),
  version: z.string().min(1).max(128).optional(),
  reason: z.enum(["outdated", "unreadable"]).optional(),
});
export type CodexRejectedCandidate = z.infer<typeof codexRejectedCandidateSchema>;

export const codexStatusParamsSchema = z.object({
  refresh: z.boolean().optional(),
});
export type CodexStatusParams = z.infer<typeof codexStatusParamsSchema>;

export const codexStatusResultSchema = z.object({
  status: codexEngineStatusKindSchema,
  source: codexEngineSourceSchema,
  installChannel: codexEngineInstallChannelSchema,
  executablePath: z.string().min(1).max(2048).nullable(),
  version: z.string().min(1).max(128).nullable(),
  minimumVersion: z.string().min(1).max(128),
  rejectedCandidate: codexRejectedCandidateSchema.nullable().optional(),
  running: z.boolean(),
  hasActiveWork: z.boolean().optional(),
  errorMessage: z.string().max(2048).nullable().optional(),
});
export type CodexStatusResult = z.infer<typeof codexStatusResultSchema>;

export const codexInstallationParamsSchema = z
  .object({
    action: z.enum(["check", "install", "update"]),
    confirmedVersion: z.string().min(1).max(128).optional(),
  })
  .strict()
  .refine(({ action, confirmedVersion }) => action === "update" || confirmedVersion === undefined);
export type CodexInstallationParams = z.infer<typeof codexInstallationParamsSchema>;

export const codexInstallationReasonCodeSchema = z.enum([
  "ok",
  "activeWork",
  "desktopBundled",
  "manualChannel",
  "alreadyInstalled",
  "notInstalled",
  "npmUnavailable",
  "failed",
]);
export type CodexInstallationReasonCode = z.infer<typeof codexInstallationReasonCodeSchema>;

export const codexInstallationStateSchema = z.object({
  currentVersion: z.string().min(1).max(128).nullable(),
  latestVersion: z.string().min(1).max(128),
  latestVersionKind: z.enum(["unknown"]).optional(),
  updateAvailable: z.boolean(),
  canInstall: z.boolean(),
  canUpdate: z.boolean(),
  source: codexEngineSourceSchema,
  installChannel: codexEngineInstallChannelSchema,
  status: codexStatusResultSchema,
  reasonCode: codexInstallationReasonCodeSchema.optional(),
  message: z.string().max(2048).optional(),
  errorReason: z
    .enum(["timeout", "command_failed", "not_installed", "version_unconfirmed"])
    .optional(),
  errorDetail: z.string().min(1).max(1024).optional(),
  manualUpdateCommand: z.string().min(1).max(512).optional(),
});
export type CodexInstallationState = z.infer<typeof codexInstallationStateSchema>;

export const codexInstallationTaskParamsSchema = z.object({ taskId: z.string().uuid() }).strict();
export type CodexInstallationTaskParams = z.infer<typeof codexInstallationTaskParamsSchema>;

export const codexInstallationTaskSchema = z.discriminatedUnion("status", [
  z.object({ taskId: z.string().uuid(), status: z.literal("running") }),
  z.object({
    taskId: z.string().uuid(),
    status: z.literal("succeeded"),
    result: codexInstallationStateSchema,
  }),
  z.object({
    taskId: z.string().uuid(),
    status: z.literal("failed"),
    error: z.object({
      code: z.number().int(),
      message: z.string().min(1).max(2048),
      reason: z
        .enum(["timeout", "command_failed", "not_installed", "version_unconfirmed"])
        .optional(),
      detail: z.string().min(1).max(1024).optional(),
      manualUpdateCommand: z.string().min(1).max(512).optional(),
    }),
  }),
]);
export type CodexInstallationTask = z.infer<typeof codexInstallationTaskSchema>;
