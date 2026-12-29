import { describe, expect, it } from "vitest";
import {
  CLIENT_CHANNEL_METHODS,
  STORAGE_CACHE_CLEAN_METHOD,
  STORAGE_OPEN_FOLDER_METHOD,
  STORAGE_RPC_METHODS,
  STORAGE_SUMMARY_METHOD,
  WORKTREE_STORAGE_CLEAN_MAX_PATHS,
  WORKTREE_STORAGE_CLEAN_METHOD,
  WORKTREE_STORAGE_LIST_METHOD,
  WORKTREE_STORAGE_SETTINGS_GET_METHOD,
  WORKTREE_STORAGE_SETTINGS_SET_METHOD,
  isAbsoluteStoragePath,
  isStorageRpcMethod,
  storageCacheCleanParamsSchema,
  storageOpenFolderParamsSchema,
  storageSummaryResultSchema,
  worktreeStorageCleanParamsSchema,
  worktreeStorageListParamsSchema,
  worktreeStorageListResultSchema,
  worktreeStorageSettingsSetParamsSchema,
} from "../src/index.js";

describe("worktree storage shared contracts", () => {
  it("registers all storage RPC methods in CLIENT_CHANNEL_METHODS", () => {
    const allowed = new Set<string>(CLIENT_CHANNEL_METHODS);
    for (const method of STORAGE_RPC_METHODS) {
      expect(allowed.has(method)).toBe(true);
      expect(isStorageRpcMethod(method)).toBe(true);
    }
    expect(STORAGE_RPC_METHODS).toContain(WORKTREE_STORAGE_SETTINGS_GET_METHOD);
    expect(STORAGE_RPC_METHODS).toContain(WORKTREE_STORAGE_SETTINGS_SET_METHOD);
    expect(STORAGE_RPC_METHODS).toContain(WORKTREE_STORAGE_LIST_METHOD);
    expect(STORAGE_RPC_METHODS).toContain(WORKTREE_STORAGE_CLEAN_METHOD);
    expect(STORAGE_RPC_METHODS).toContain(STORAGE_SUMMARY_METHOD);
    expect(STORAGE_RPC_METHODS).toContain(STORAGE_CACHE_CLEAN_METHOD);
    expect(STORAGE_RPC_METHODS).toContain(STORAGE_OPEN_FOLDER_METHOD);
    expect(isStorageRpcMethod("codexhost/storage/unknown")).toBe(false);
  });

  it("validates absolute storage paths and rejects relative or malformed paths", () => {
    expect(isAbsoluteStoragePath("/Users/demo/.codexhost-worktrees")).toBe(true);
    expect(isAbsoluteStoragePath("D:\\.codexhost-worktrees")).toBe(true);
    expect(isAbsoluteStoragePath("C:/worktrees")).toBe(true);
    expect(isAbsoluteStoragePath("\\\\server\\share\\worktrees")).toBe(true);

    expect(isAbsoluteStoragePath("")).toBe(false);
    expect(isAbsoluteStoragePath("relative/path")).toBe(false);
    expect(isAbsoluteStoragePath("./worktrees")).toBe(false);
    expect(isAbsoluteStoragePath("~/.codexhost-worktrees")).toBe(false);
    expect(isAbsoluteStoragePath(" /leading-space")).toBe(false);
    expect(isAbsoluteStoragePath("/path/with\0null")).toBe(false);
    expect(isAbsoluteStoragePath("/path/with\nnewline")).toBe(false);
    expect(isAbsoluteStoragePath(`/${"a".repeat(5_000)}`)).toBe(false);
  });

  it("validates settings set, list, open-folder, and cache clean params", () => {
    expect(worktreeStorageSettingsSetParamsSchema.parse({ worktreesDir: null })).toEqual({
      worktreesDir: null,
    });
    expect(
      worktreeStorageSettingsSetParamsSchema.parse({ worktreesDir: "/tmp/custom-wt" }),
    ).toEqual({ worktreesDir: "/tmp/custom-wt" });
    expect(
      worktreeStorageSettingsSetParamsSchema.safeParse({ worktreesDir: "relative/dir" }).success,
    ).toBe(false);
    expect(worktreeStorageSettingsSetParamsSchema.safeParse({ worktreesDir: "" }).success).toBe(
      false,
    );

    expect(worktreeStorageListParamsSchema.parse({})).toEqual({});
    expect(worktreeStorageListParamsSchema.parse({ includeSizes: true })).toEqual({
      includeSizes: true,
    });
    expect(worktreeStorageListParamsSchema.safeParse({ includeSizes: "yes" }).success).toBe(false);

    expect(storageOpenFolderParamsSchema.safeParse({ path: "/tmp/wt" }).success).toBe(true);
    expect(storageOpenFolderParamsSchema.safeParse({ path: "../escape" }).success).toBe(false);

    expect(storageCacheCleanParamsSchema.parse({})).toEqual({});
    expect(
      storageCacheCleanParamsSchema.parse({ categories: ["host-builds", "recovery"] }),
    ).toEqual({ categories: ["host-builds", "recovery"] });
    expect(storageCacheCleanParamsSchema.safeParse({ categories: [] }).success).toBe(false);
    expect(storageCacheCleanParamsSchema.safeParse({ categories: ["unknown"] }).success).toBe(
      false,
    );
  });

  it("enforces clean parameter modes and path limits", () => {
    expect(worktreeStorageCleanParamsSchema.parse({ mode: "safe" })).toEqual({ mode: "safe" });
    expect(worktreeStorageCleanParamsSchema.parse({ mode: "safe", includeRecent: true })).toEqual({
      mode: "safe",
      includeRecent: true,
    });
    expect(
      worktreeStorageCleanParamsSchema.parse({ paths: ["/tmp/wt/a"], forceDirty: true }),
    ).toEqual({ paths: ["/tmp/wt/a"], forceDirty: true });

    expect(worktreeStorageCleanParamsSchema.safeParse({}).success).toBe(false);
    expect(worktreeStorageCleanParamsSchema.safeParse({ paths: [] }).success).toBe(false);
    expect(worktreeStorageCleanParamsSchema.safeParse({ paths: ["relative/wt"] }).success).toBe(
      false,
    );
    expect(
      worktreeStorageCleanParamsSchema.safeParse({
        mode: "safe",
        paths: ["/tmp/wt/a"],
      }).success,
    ).toBe(false);
    const tooMany = Array.from(
      { length: WORKTREE_STORAGE_CLEAN_MAX_PATHS + 1 },
      (_, idx) => `/tmp/wt/${idx}`,
    );
    expect(worktreeStorageCleanParamsSchema.safeParse({ paths: tooMany }).success).toBe(false);
  });

  it("supports optional backward-compatible sizesEstimated on list and summary results", () => {
    const baseList = {
      entries: [],
      scannedRoots: [],
      totalCount: 0,
      cleanableCount: 0,
      recentCleanCount: 0,
      dirtyCount: 0,
      activeCount: 0,
      legacyCount: 0,
      sizesIncluded: true,
      totalBytes: 1024,
      cleanableBytes: 512,
    };
    expect(worktreeStorageListResultSchema.parse(baseList).sizesEstimated).toBeUndefined();
    expect(
      worktreeStorageListResultSchema.parse({ ...baseList, sizesEstimated: true }).sizesEstimated,
    ).toBe(true);

    const baseSummary = {
      dataDir: "/tmp/.codexhost",
      sizesIncluded: true,
      dataDirBytes: 2048,
      hasLegacyWorktrees: false,
      cleanableCacheBytes: 0,
      cleanableCacheCount: 0,
      cacheCategories: [],
    };
    expect(storageSummaryResultSchema.parse(baseSummary).sizesEstimated).toBeUndefined();
    expect(
      storageSummaryResultSchema.parse({ ...baseSummary, sizesEstimated: true }).sizesEstimated,
    ).toBe(true);
  });
});
