import { z } from "zod";

export const UPDATE_PREFERENCES_GET_METHOD = "codexhost/update/preferences/get";
export const UPDATE_PREFERENCES_SET_METHOD = "codexhost/update/preferences/set";
export const UPDATE_ERROR_MAX_LENGTH = 500;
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
  checkedAt: z.number().int().nonnegative().optional(),
  stale: z.boolean().optional(),
});

export const updateStartResultSchema = z.strictObject({
  status: updateStatusSchema,
});

export const updateStatusResultSchema = z.strictObject({
  status: updateStatusSchema.nullable(),
});

export const updatePreferencesSchema = z.strictObject({
  backgroundStagingEnabled: z.boolean(),
});

export const updatePreferencesSetParamsSchema = z.strictObject({
  backgroundStagingEnabled: z.boolean(),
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
export type UpdateStartResult = z.infer<typeof updateStartResultSchema>;
export type UpdateStatusResult = z.infer<typeof updateStatusResultSchema>;
export type UpdatePreferences = z.infer<typeof updatePreferencesSchema>;
export type UpdatePreferencesSetParams = z.infer<typeof updatePreferencesSetParamsSchema>;
