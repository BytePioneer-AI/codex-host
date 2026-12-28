import { z } from "zod";

export const WORKTREE_STORAGE_SETTINGS_GET_METHOD = "codexhost/storage/worktrees/settings/get";
export const WORKTREE_STORAGE_SETTINGS_SET_METHOD = "codexhost/storage/worktrees/settings/set";
export const WORKTREE_STORAGE_LIST_METHOD = "codexhost/storage/worktrees/list";
export const WORKTREE_STORAGE_CLEAN_METHOD = "codexhost/storage/worktrees/clean";
export const STORAGE_SUMMARY_METHOD = "codexhost/storage/summary";
export const STORAGE_CACHE_CLEAN_METHOD = "codexhost/storage/cache/clean";
export const STORAGE_OPEN_FOLDER_METHOD = "codexhost/storage/open-folder";

export const STORAGE_RPC_METHODS = [
  WORKTREE_STORAGE_SETTINGS_GET_METHOD,
  WORKTREE_STORAGE_SETTINGS_SET_METHOD,
  WORKTREE_STORAGE_LIST_METHOD,
  WORKTREE_STORAGE_CLEAN_METHOD,
  STORAGE_SUMMARY_METHOD,
  STORAGE_CACHE_CLEAN_METHOD,
  STORAGE_OPEN_FOLDER_METHOD,
] as const;

export type StorageRpcMethod = (typeof STORAGE_RPC_METHODS)[number];

export function isStorageRpcMethod(method: string): method is StorageRpcMethod {
  return (STORAGE_RPC_METHODS as readonly string[]).includes(method);
}

export const WORKTREE_STORAGE_PATH_MAX_LENGTH = 4_096;
export const WORKTREE_STORAGE_CLEAN_MAX_PATHS = 200;

/**
 * Browser-safe check for a plausible absolute filesystem path (POSIX `/...`, Windows drive `C:\...`,
 * or Windows UNC `\\server\share...`), rejecting control characters and NUL bytes.
 */
export function isAbsoluteStoragePath(value: string): boolean {
  if (value.length === 0 || value.length > WORKTREE_STORAGE_PATH_MAX_LENGTH) return false;
  if (/[\0\r\n]/u.test(value)) return false;
  const trimmed = value.trim();
  if (trimmed !== value) return false;
  if (value.startsWith("/")) return true;
  if (/^[a-zA-Z]:[\\/]/u.test(value)) return true;
  if (/^\\\\[^\\/]+[\\/][^\\/]+/u.test(value)) return true;
  return false;
}

export const storageAbsolutePathSchema = z
  .string()
  .min(1)
  .max(WORKTREE_STORAGE_PATH_MAX_LENGTH)
  .refine(isAbsoluteStoragePath, {
    message: "Path must be a valid absolute filesystem path without control characters",
  });

export const worktreeStorageSettingsGetParamsSchema = z.strictObject({});
export type WorktreeStorageSettingsGetParams = z.infer<
  typeof worktreeStorageSettingsGetParamsSchema
>;

export const worktreeStorageSettingsSchema = z.object({
  configuredDir: z.string().nullable(),
  effectiveDir: z.string().min(1),
  defaultDir: z.string().min(1),
  envOverrideDir: z.string().nullable(),
  dataDir: z.string().min(1),
  legacyDir: z.string().min(1),
});
export type WorktreeStorageSettings = z.infer<typeof worktreeStorageSettingsSchema>;

export const worktreeStorageSettingsSetParamsSchema = z.strictObject({
  worktreesDir: storageAbsolutePathSchema.nullable(),
});
export type WorktreeStorageSettingsSetParams = z.infer<
  typeof worktreeStorageSettingsSetParamsSchema
>;

export const worktreeStorageListParamsSchema = z.strictObject({
  includeSizes: z.boolean().optional(),
  forceRefresh: z.boolean().optional(),
});
export type WorktreeStorageListParams = z.infer<typeof worktreeStorageListParamsSchema>;

export const managedWorktreeStatusSchema = z.enum(["active", "dirty", "clean-merged", "clean"]);
export type ManagedWorktreeStatus = z.infer<typeof managedWorktreeStatusSchema>;

export const managedWorktreeEntrySchema = z.object({
  path: z.string().min(1),
  repoName: z.string().min(1),
  repoBucket: z.string().min(1),
  repoRoot: z.string().nullable(),
  branch: z.string().nullable(),
  poolRoot: z.string().min(1),
  status: managedWorktreeStatusSchema,
  isLegacyLocation: z.boolean(),
  isRecent: z.boolean(),
  isDangling: z.boolean(),
  mtimeMs: z.number().nonnegative(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  activeReason: z.string().nullable().optional(),
});
export type ManagedWorktreeEntry = z.infer<typeof managedWorktreeEntrySchema>;

export const worktreeStorageListResultSchema = z.object({
  entries: z.array(managedWorktreeEntrySchema),
  scannedRoots: z.array(z.string()),
  totalCount: z.number().int().nonnegative(),
  cleanableCount: z.number().int().nonnegative(),
  recentCleanCount: z.number().int().nonnegative(),
  dirtyCount: z.number().int().nonnegative(),
  activeCount: z.number().int().nonnegative(),
  legacyCount: z.number().int().nonnegative(),
  sizesIncluded: z.boolean(),
  sizesEstimated: z.boolean().optional(),
  totalBytes: z.number().int().nonnegative().nullable(),
  cleanableBytes: z.number().int().nonnegative().nullable(),
});
export type WorktreeStorageListResult = z.infer<typeof worktreeStorageListResultSchema>;

export const worktreeStorageCleanParamsSchema = z.union([
  z.strictObject({
    mode: z.literal("safe"),
    includeRecent: z.boolean().optional(),
  }),
  z.strictObject({
    mode: z.literal("paths").optional(),
    paths: z.array(storageAbsolutePathSchema).min(1).max(WORKTREE_STORAGE_CLEAN_MAX_PATHS),
    forceDirty: z.boolean().optional(),
  }),
]);
export type WorktreeStorageCleanParams = z.infer<typeof worktreeStorageCleanParamsSchema>;

export const worktreeStorageCleanItemResultSchema = z.object({
  path: z.string().min(1),
  status: z.enum(["removed", "skipped", "failed"]),
  reason: z.string().optional(),
  freedBytes: z.number().int().nonnegative().nullable().optional(),
});
export type WorktreeStorageCleanItemResult = z.infer<typeof worktreeStorageCleanItemResultSchema>;

export const worktreeStorageCleanResultSchema = z.object({
  removedCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  freedBytes: z.number().int().nonnegative(),
  prunedRepos: z.array(z.string()),
  items: z.array(worktreeStorageCleanItemResultSchema),
});
export type WorktreeStorageCleanResult = z.infer<typeof worktreeStorageCleanResultSchema>;

export const storageCacheCategoryIdSchema = z.enum([
  "host-builds",
  "usage-statistics-old",
  "recovery",
  "backups",
  "legacy-web",
  "migration-backups",
]);
export type StorageCacheCategoryId = z.infer<typeof storageCacheCategoryIdSchema>;

export const storageCacheCategorySchema = z.object({
  id: storageCacheCategoryIdSchema,
  itemCount: z.number().int().nonnegative(),
  sizeBytes: z.number().int().nonnegative().nullable(),
});
export type StorageCacheCategory = z.infer<typeof storageCacheCategorySchema>;

export const storageSummaryParamsSchema = z.strictObject({
  includeSizes: z.boolean().optional(),
  forceRefresh: z.boolean().optional(),
});
export type StorageSummaryParams = z.infer<typeof storageSummaryParamsSchema>;

export const storageSummaryResultSchema = z.object({
  dataDir: z.string().min(1),
  sizesIncluded: z.boolean(),
  sizesEstimated: z.boolean().optional(),
  dataDirBytes: z.number().int().nonnegative().nullable(),
  hasLegacyWorktrees: z.boolean(),
  cleanableCacheBytes: z.number().int().nonnegative().nullable(),
  cleanableCacheCount: z.number().int().nonnegative(),
  cacheCategories: z.array(storageCacheCategorySchema),
});
export type StorageSummaryResult = z.infer<typeof storageSummaryResultSchema>;

export const storageCacheCleanParamsSchema = z.strictObject({
  categories: z.array(storageCacheCategoryIdSchema).min(1).optional(),
});
export type StorageCacheCleanParams = z.infer<typeof storageCacheCleanParamsSchema>;

export const storageCacheCleanResultSchema = z.object({
  removedCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  freedBytes: z.number().int().nonnegative(),
  removedPaths: z.array(z.string()),
});
export type StorageCacheCleanResult = z.infer<typeof storageCacheCleanResultSchema>;

export const storageOpenFolderParamsSchema = z.strictObject({
  path: storageAbsolutePathSchema,
});
export type StorageOpenFolderParams = z.infer<typeof storageOpenFolderParamsSchema>;

export const storageOpenFolderResultSchema = z.object({
  opened: z.boolean(),
  resolvedPath: z.string().min(1),
  fallbackToAncestor: z.boolean().optional(),
  reason: z.string().optional(),
});
export type StorageOpenFolderResult = z.infer<typeof storageOpenFolderResultSchema>;
