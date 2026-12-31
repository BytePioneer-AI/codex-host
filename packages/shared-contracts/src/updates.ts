import { z } from "zod";

export const UPDATE_PREFERENCES_GET_METHOD = "codexhost/update/preferences/get";
export const UPDATE_PREFERENCES_SET_METHOD = "codexhost/update/preferences/set";
export const UPDATE_RESTART_WHEN_IDLE_METHOD = "codexhost/update/restartWhenIdle";
export const UPDATE_CANCEL_RESTART_WHEN_IDLE_METHOD = "codexhost/update/cancelRestartWhenIdle";
export const UPDATE_RECOVERY_GET_METHOD = "codexhost/update/recovery/get";
export const UPDATE_RECOVERY_DISMISS_METHOD = "codexhost/update/recovery/dismiss";
export const UPDATE_ERROR_MAX_LENGTH = 500;

export const AUTO_RESUME_AFTER_UPDATE_INSTRUCTION =
  "CodexHost restarted to finish an update while this task was running. Continue the unfinished request from its last confirmed progress. Inspect current files, git status, or command outputs before retrying any side-effecting tool so you never duplicate destructive or external actions.";

export const AUTO_RESUME_AFTER_UPDATE_NATIVE_MARKER = "codexhost:auto-resume-after-update";

export const AUTO_RESUME_AFTER_UPDATE_EXTERNAL_PREFIX = "[CodexHost Auto-Resume] ";

export const AUTO_RESUME_AFTER_UPDATE_EXTERNAL_TEXT = `${AUTO_RESUME_AFTER_UPDATE_EXTERNAL_PREFIX}${AUTO_RESUME_AFTER_UPDATE_INSTRUCTION}`;

export const AUTO_RESUME_AFTER_UPDATE_NATIVE_INPUT = {
  type: "text",
  text: AUTO_RESUME_AFTER_UPDATE_INSTRUCTION,
  text_elements: [
    {
      byteRange: { start: 0, end: AUTO_RESUME_AFTER_UPDATE_INSTRUCTION.length },
      placeholder: AUTO_RESUME_AFTER_UPDATE_NATIVE_MARKER,
    },
  ],
} as const;
export const UPDATE_SEMVER_PATTERN =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

export const updateSemanticVersionSchema = z.string().regex(UPDATE_SEMVER_PATTERN);
export const updateInstallationSchema = z.enum([
  "npm",
  "windows-installer",
  "macos-dmg",
  "linux-archive",
]);
export const updatePhaseSchema = z.enum([
  "prepared",
  "downloading",
  "waiting-for-exit",
  "installing",
  "restarting",
  "succeeded",
  "failed",
]);

export const npmDownloadProgressSchema = z
  .strictObject({
    completed: z.number().int().nonnegative(),
    total: z.number().int().positive(),
  })
  .refine((progress) => progress.completed <= progress.total, {
    path: ["completed"],
    message: "completed must not exceed total",
  });

export const updateRollbackSchema = z.enum(["restored", "failed"]);
export const updateServiceRecoverySchema = z.enum(["succeeded", "failed"]);

export const updateStatusSchema = z
  .strictObject({
    version: updateSemanticVersionSchema,
    installation: updateInstallationSchema,
    phase: updatePhaseSchema,
    updatedAt: z.number().int().nonnegative(),
    downloadedBytes: z.number().int().nonnegative().optional(),
    totalBytes: z.number().int().positive().optional(),
    npmDownload: npmDownloadProgressSchema.optional(),
    error: z.string().min(1).max(UPDATE_ERROR_MAX_LENGTH).nullable(),
    serviceStopOutput: z.string().optional(),
    rollback: updateRollbackSchema.optional(),
    serviceRecovery: updateServiceRecoverySchema.optional(),
  })
  .superRefine((status, context) => {
    if (
      status.downloadedBytes !== undefined &&
      status.totalBytes !== undefined &&
      status.downloadedBytes > status.totalBytes
    ) {
      context.addIssue({
        code: "custom",
        path: ["downloadedBytes"],
        message: "downloadedBytes must not exceed totalBytes",
      });
    }
  });

export const updateEmptyParamsSchema = z.strictObject({});

export const updateRestartTargetSchema = z.enum(["desktop", "web"]);

export const updateStartParamsSchema = z.strictObject({
  autoResume: z.boolean().optional(),
  restartTarget: updateRestartTargetSchema.optional(),
});

export const updateRestartWhenIdleParamsSchema = z.strictObject({
  autoResume: z.boolean().optional(),
  restartTarget: updateRestartTargetSchema.optional(),
});

export const updateCancelRestartWhenIdleParamsSchema = updateEmptyParamsSchema;

export const updateRunningTaskKindSchema = z.enum(["turn", "subagent"]);

export const updateRunningTaskSchema = z.strictObject({
  threadId: z.string().min(1).max(1_024),
  title: z.string().max(500),
  harnessId: z.string().min(1).max(128),
  startedAtMs: z.number().int().nonnegative(),
  waitable: z.boolean(),
  kind: updateRunningTaskKindSchema,
  parentThreadId: z.string().min(1).max(1_024).optional(),
});

export const updateRestartWhenIdleStateSchema = z.strictObject({
  waitingCount: z.number().int().nonnegative(),
  autoResume: z.boolean(),
  requestedAt: z.string().min(1).max(64),
});

export const updateCheckParamsSchema = z.object({
  force: z.boolean().optional(),
});

export const updateReleaseHistoryParamsSchema = z.object({
  force: z.boolean().optional(),
  limit: z.number().int().min(1).max(20).optional(),
});

const githubReleaseNotesUrlSchema = z
  .string()
  .max(300)
  .regex(
    /^https:\/\/github\.com\/BytePioneer-AI\/codex-host\/releases\/tag\/v[0-9A-Za-z.+-]+$/u,
    "release notes URL must identify a codexhost GitHub Release",
  );

export const updateBackgroundPhaseSchema = z.enum(["idle", "downloading", "ready", "failed"]);

export const updateBackgroundDownloadSchema = z
  .strictObject({
    downloadedBytes: z.number().int().nonnegative(),
    totalBytes: z.number().int().positive(),
  })
  .refine((progress) => progress.downloadedBytes <= progress.totalBytes, {
    path: ["downloadedBytes"],
    message: "downloadedBytes must not exceed totalBytes",
  });

export const updateReleaseHistoryEntrySchema = z.object({
  version: updateSemanticVersionSchema,
  publishedAt: z.string().min(1).max(64).nullable(),
  releaseNotes: z.string().min(1).max(20_000).nullable(),
  releaseNotesUrl: githubReleaseNotesUrlSchema.nullable(),
});

export const updateReleaseHistoryResultSchema = z.object({
  releases: z.array(updateReleaseHistoryEntrySchema).max(20),
  fetchedAt: z.number().int().nonnegative().nullable(),
  degraded: z.boolean().optional(),
});

export const updateCheckResultSchema = z.object({
  currentVersion: updateSemanticVersionSchema,
  installation: updateInstallationSchema.nullable(),
  latestVersion: updateSemanticVersionSchema.nullable(),
  updateAvailable: z.boolean(),
  installationAvailable: z.boolean(),
  releaseNotes: z.string().min(1).max(20_000).nullable(),
  releaseNotesUrl: githubReleaseNotesUrlSchema.nullable(),
  status: updateStatusSchema.nullable(),
  error: z.string().min(1).max(UPDATE_ERROR_MAX_LENGTH).nullable(),
  stagedVersion: updateSemanticVersionSchema.nullable().optional(),
  backgroundPhase: updateBackgroundPhaseSchema.optional(),
  backgroundDownload: updateBackgroundDownloadSchema.nullable().optional(),
  backgroundError: z.string().min(1).max(UPDATE_ERROR_MAX_LENGTH).nullable().optional(),
  runningTaskCount: z.number().int().nonnegative().optional(),
  runningTasks: z.array(updateRunningTaskSchema).optional(),
  restartWhenIdle: updateRestartWhenIdleStateSchema.nullable().optional(),
  checkedAt: z.number().int().nonnegative().optional(),
  stale: z.boolean().optional(),
});

export const updateStartResultSchema = z.strictObject({
  status: updateStatusSchema,
});

export const updateStatusResultSchema = z.strictObject({
  status: updateStatusSchema.nullable(),
  runningTaskCount: z.number().int().nonnegative().optional(),
  runningTasks: z.array(updateRunningTaskSchema).optional(),
  restartWhenIdle: updateRestartWhenIdleStateSchema.nullable().optional(),
});

export const updateRestartWhenIdleResultSchema = z.strictObject({
  restartWhenIdle: updateRestartWhenIdleStateSchema,
});

export const updateCancelRestartWhenIdleResultSchema = z.strictObject({
  cancelled: z.boolean(),
  restartWhenIdle: z.null(),
});

export const updatePreferencesSchema = z.strictObject({
  backgroundStagingEnabled: z.boolean(),
});

export const updatePreferencesSetParamsSchema = z.strictObject({
  backgroundStagingEnabled: z.boolean(),
});

export const updateRecoveryThreadStatusSchema = z.enum([
  "pending",
  "resuming",
  "resumed",
  "failed",
  "manual",
]);

export const updateRecoveryThreadStateSchema = z.strictObject({
  threadId: z.string().min(1).max(1_024),
  harnessId: z.string().min(1).max(128),
  title: z.string().max(500),
  turnId: z.string().min(1).max(1_024).nullable(),
  parentThreadId: z.string().min(1).max(1_024).nullable(),
  wasWaitingForInteraction: z.boolean(),
  status: updateRecoveryThreadStatusSchema,
  error: z.string().min(1).max(UPDATE_ERROR_MAX_LENGTH).optional(),
});

export const updateRecoveryRecordSchema = z.strictObject({
  fromVersion: z.string().min(1).max(64),
  toVersion: z.string().min(1).max(64),
  createdAtMs: z.number().int().nonnegative(),
  autoResume: z.boolean(),
  dismissed: z.boolean(),
  threads: z.array(updateRecoveryThreadStateSchema),
});

export const updateRecoveryStateSchema = z.strictObject({
  recovery: updateRecoveryRecordSchema.nullable(),
});

export const updateRecoveryDismissResultSchema = z.strictObject({
  dismissed: z.boolean(),
});

export type UpdateInstallation = z.infer<typeof updateInstallationSchema>;
export type UpdatePhase = z.infer<typeof updatePhaseSchema>;
export type UpdateStatus = z.infer<typeof updateStatusSchema>;
export type UpdateBackgroundPhase = z.infer<typeof updateBackgroundPhaseSchema>;
export type UpdateBackgroundDownload = z.infer<typeof updateBackgroundDownloadSchema>;
export type UpdateCheckParams = z.infer<typeof updateCheckParamsSchema>;
export type UpdateCheckResult = z.infer<typeof updateCheckResultSchema>;
export type UpdateReleaseHistoryEntry = z.infer<typeof updateReleaseHistoryEntrySchema>;
export type UpdateReleaseHistoryParams = z.infer<typeof updateReleaseHistoryParamsSchema>;
export type UpdateReleaseHistoryResult = z.infer<typeof updateReleaseHistoryResultSchema>;
export type UpdateRunningTaskKind = z.infer<typeof updateRunningTaskKindSchema>;
export type UpdateRunningTask = z.infer<typeof updateRunningTaskSchema>;
export type UpdateRestartWhenIdleState = z.infer<typeof updateRestartWhenIdleStateSchema>;
export type UpdateRestartTarget = z.infer<typeof updateRestartTargetSchema>;
export type UpdateStartParams = z.infer<typeof updateStartParamsSchema>;
export type UpdateStartResult = z.infer<typeof updateStartResultSchema>;
export type UpdateStatusResult = z.infer<typeof updateStatusResultSchema>;
export type UpdateRestartWhenIdleParams = z.infer<typeof updateRestartWhenIdleParamsSchema>;
export type UpdateRestartWhenIdleResult = z.infer<typeof updateRestartWhenIdleResultSchema>;
export type UpdateCancelRestartWhenIdleParams = z.infer<
  typeof updateCancelRestartWhenIdleParamsSchema
>;
export type UpdateCancelRestartWhenIdleResult = z.infer<
  typeof updateCancelRestartWhenIdleResultSchema
>;
export type UpdatePreferences = z.infer<typeof updatePreferencesSchema>;
export type UpdatePreferencesSetParams = z.infer<typeof updatePreferencesSetParamsSchema>;
export type UpdateRecoveryThreadStatus = z.infer<typeof updateRecoveryThreadStatusSchema>;
export type UpdateRecoveryThreadState = z.infer<typeof updateRecoveryThreadStateSchema>;
export type UpdateRecoveryRecord = z.infer<typeof updateRecoveryRecordSchema>;
export type UpdateRecoveryState = z.infer<typeof updateRecoveryStateSchema>;
export type UpdateRecoveryDismissResult = z.infer<typeof updateRecoveryDismissResultSchema>;
