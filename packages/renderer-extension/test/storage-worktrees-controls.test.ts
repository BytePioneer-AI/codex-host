// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import type {
  StorageSummaryResult,
  WorktreeStorageListResult,
  WorktreeStorageSettings,
} from "@codexhost/shared-contracts";
import { RendererSettingsPageScope } from "../src/settings/core.js";
import { rendererSettingsMessages } from "../src/settings/localization.js";
import {
  canOpenLocalFolder,
  formatStorageBytes,
  mountStorageWorktreesControls,
  type StorageWorktreesClient,
} from "../src/settings/storage-worktrees-controls.js";

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeFixtureData(): {
  settings: WorktreeStorageSettings;
  listFast: WorktreeStorageListResult;
  listSized: WorktreeStorageListResult;
  summaryFast: StorageSummaryResult;
  summarySized: StorageSummaryResult;
} {
  const settings: WorktreeStorageSettings = {
    configuredDir: null,
    effectiveDir: "/Users/demo/.codexhost-worktrees",
    defaultDir: "/Users/demo/.codexhost-worktrees",
    envOverrideDir: null,
    dataDir: "/Users/demo/.codexhost",
    legacyDir: "/Users/demo/.codexhost/worktrees",
  };
  const entries = [
    {
      path: "/Users/demo/.codexhost/worktrees/app-111111111111/old-feat",
      repoName: "app",
      repoBucket: "app-111111111111",
      repoRoot: "/Users/demo/work/app",
      branch: "old-feat",
      poolRoot: "/Users/demo/.codexhost/worktrees",
      status: "clean-merged" as const,
      isLegacyLocation: true,
      isRecent: false,
      isDangling: false,
      mtimeMs: Date.now() - 100_000_000,
      sizeBytes: null as number | null,
      activeReason: null,
    },
    {
      path: "/Users/demo/.codexhost-worktrees/app-111111111111/wip-dirty",
      repoName: "app",
      repoBucket: "app-111111111111",
      repoRoot: "/Users/demo/work/app",
      branch: "wip-dirty",
      poolRoot: "/Users/demo/.codexhost-worktrees",
      status: "dirty" as const,
      isLegacyLocation: false,
      isRecent: false,
      isDangling: false,
      mtimeMs: Date.now() - 100_000_000,
      sizeBytes: null as number | null,
      activeReason: null,
    },
    {
      path: "/Users/demo/.codexhost-worktrees/app-111111111111/live-active",
      repoName: "app",
      repoBucket: "app-111111111111",
      repoRoot: "/Users/demo/work/app",
      branch: "live-active",
      poolRoot: "/Users/demo/.codexhost-worktrees",
      status: "active" as const,
      isLegacyLocation: false,
      isRecent: true,
      isDangling: false,
      mtimeMs: Date.now(),
      sizeBytes: null as number | null,
      activeReason: "Active session",
    },
  ];
  const listFast: WorktreeStorageListResult = {
    entries,
    scannedRoots: ["/Users/demo/.codexhost-worktrees", "/Users/demo/.codexhost/worktrees"],
    totalCount: 3,
    cleanableCount: 1,
    recentCleanCount: 0,
    dirtyCount: 1,
    activeCount: 1,
    legacyCount: 1,
    sizesIncluded: false,
    totalBytes: null,
    cleanableBytes: null,
  };
  const listSized: WorktreeStorageListResult = {
    ...listFast,
    sizesIncluded: true,
    totalBytes: 1_500_000_000,
    cleanableBytes: 900_000_000,
    entries: entries.map((entry, idx) => ({
      ...entry,
      sizeBytes: idx === 0 ? 900_000_000 : 300_000_000,
    })),
  };
  const summaryFast: StorageSummaryResult = {
    dataDir: "/Users/demo/.codexhost",
    sizesIncluded: false,
    dataDirBytes: null,
    hasLegacyWorktrees: true,
    cleanableCacheBytes: null,
    cleanableCacheCount: 2,
    cacheCategories: [{ id: "host-builds", itemCount: 2, sizeBytes: null }],
  };
  const summarySized: StorageSummaryResult = {
    dataDir: "/Users/demo/.codexhost",
    sizesIncluded: true,
    dataDirBytes: 180_000_000,
    hasLegacyWorktrees: true,
    cleanableCacheBytes: 42_000_000,
    cleanableCacheCount: 2,
    cacheCategories: [{ id: "host-builds", itemCount: 2, sizeBytes: 42_000_000 }],
  };
  return { settings, listFast, listSized, summaryFast, summarySized };
}

describe("storage-worktrees-controls", () => {
  it("formats byte sizes and distinguishes local vs remote hosts for folder open", () => {
    expect(formatStorageBytes(0)).toBe("0 B");
    expect(formatStorageBytes(512)).toBe("512 B");
    expect(formatStorageBytes(1024 * 1024 * 12)).toBe("12.0 MB");
    expect(formatStorageBytes(1024 ** 3 * 2.5)).toBe("2.50 GB");

    expect(
      canOpenLocalFolder({ location: { protocol: "http:", hostname: "127.0.0.1" } } as Window),
    ).toBe(true);
    expect(
      canOpenLocalFolder({ location: { protocol: "http:", hostname: "localhost" } } as Window),
    ).toBe(true);
    expect(
      canOpenLocalFolder({ location: { protocol: "https:", hostname: "app.chost.dev" } } as Window),
    ).toBe(false);
    expect(
      canOpenLocalFolder({ location: { protocol: "http:", hostname: "192.168.1.25" } } as Window),
    ).toBe(false);
    expect(
      canOpenLocalFolder({
        location: { protocol: "https:", hostname: "remote.example" },
        __TAURI_INTERNALS__: {},
      } as unknown as Window),
    ).toBe(true);
  });

  it("renders 3 compact rows, loads two-phase sizes, opens Manage modal, and confirms safe clean / dirty delete", async () => {
    const fixture = makeFixtureData();
    const openStorageFolder = vi.fn(async () => ({
      opened: true,
      resolvedPath: fixture.settings.effectiveDir,
    }));
    let releaseClean: (() => void) | null = null;
    const cleanManagedWorktrees = vi.fn(
      () =>
        new Promise<{
          removedCount: number;
          skippedCount: number;
          failedCount: number;
          freedBytes: number;
          prunedRepos: string[];
          items: [];
        }>((resolve) => {
          const done = () =>
            resolve({
              removedCount: 1,
              skippedCount: 2,
              failedCount: 0,
              freedBytes: 900_000_000,
              prunedRepos: ["/Users/demo/work/app"],
              items: [],
            });
          if (releaseClean === null) {
            releaseClean = done;
          } else {
            done();
          }
        }),
    );
    const cleanStorageCache = vi.fn(async () => ({
      removedCount: 2,
      skippedCount: 0,
      failedCount: 0,
      freedBytes: 42_000_000,
      removedPaths: [],
    }));
    const client: StorageWorktreesClient = {
      getWorktreeStorageSettings: vi.fn(async () => fixture.settings),
      setWorktreeStorageSettings: vi.fn(async (input) => ({
        ...fixture.settings,
        configuredDir: input.worktreesDir,
        effectiveDir: input.worktreesDir ?? fixture.settings.defaultDir,
      })),
      listManagedWorktrees: vi.fn(async (input) =>
        input?.includeSizes ? fixture.listSized : fixture.listFast,
      ),
      cleanManagedWorktrees,
      getStorageSummary: vi.fn(async (input) =>
        input?.includeSizes ? fixture.summarySized : fixture.summaryFast,
      ),
      cleanStorageCache,
      openStorageFolder,
    };

    const host = document.createElement("div");
    document.body.append(host);
    const scope = new RendererSettingsPageScope();
    const dispose = mountStorageWorktreesControls(
      {
        content: host,
        signal: scope.signal,
        runLatest: (op, handlers) => scope.runLatest(op, handlers),
      },
      rendererSettingsMessages("zh-CN"),
      () => client,
    );

    await flushMicrotasks();
    await flushMicrotasks();

    // First paint uses fast metadata only (no recursive size scan until user clicks "统计空间").
    expect(client.listManagedWorktrees).toHaveBeenCalledWith({ includeSizes: false });
    expect(client.getStorageSummary).toHaveBeenCalledWith({
      includeSizes: false,
      forceRefresh: false,
    });
    expect(host.textContent).toContain("/Users/demo/.codexhost-worktrees");
    expect(host.textContent).toContain("共 3 个");
    expect(host.textContent).toContain("含 1 个旧目录");
    expect(host.textContent).toContain("不含 Worktrees");
    expect(host.querySelectorAll('[role="meter"]')).toHaveLength(2);
    expect(
      [...host.querySelectorAll<HTMLElement>('[role="meter"]')].every(
        (el) => el.parentElement?.hidden === true,
      ),
    ).toBe(true);

    // Clicking "统计空间" computes sizes on demand and reveals the capacity meters.
    const measureBtn = host.querySelector<HTMLButtonElement>(
      '[data-storage-action="measure-sizes"]',
    );
    expect(measureBtn).not.toBeNull();
    measureBtn!.click();
    await flushMicrotasks();
    await flushMicrotasks();
    expect(client.listManagedWorktrees).toHaveBeenCalledWith({
      includeSizes: true,
      forceRefresh: false,
    });
    expect(client.getStorageSummary).toHaveBeenCalledWith({
      includeSizes: true,
      forceRefresh: false,
    });
    expect(host.textContent).toContain("1.40 GB");
    expect(
      [...host.querySelectorAll<HTMLElement>('[role="meter"]')].every(
        (el) => el.parentElement?.hidden === false,
      ),
    ).toBe(true);

    // Open Manage modal: active entry delete disabled, dirty entry requires secondary confirm
    const manageBtn = host.querySelector<HTMLButtonElement>(
      '[data-storage-action="manage-worktrees"]',
    );
    expect(manageBtn).not.toBeNull();
    manageBtn!.click();
    await flushMicrotasks();

    const manageDialog = host.querySelector<HTMLDialogElement>(
      '[data-storage-manage-dialog="true"]',
    );
    expect(manageDialog).not.toBeNull();
    const activeDel = manageDialog!.querySelector<HTMLButtonElement>(
      `[data-worktree-delete="${fixture.listFast.entries[2]!.path}"]`,
    );
    expect(activeDel?.disabled).toBe(true);

    const dirtyDel = manageDialog!.querySelector<HTMLButtonElement>(
      `[data-worktree-delete="${fixture.listFast.entries[1]!.path}"]`,
    );
    expect(dirtyDel?.disabled).toBe(false);
    dirtyDel!.click();
    await flushMicrotasks();

    // Confirm dirty force delete and verify in-flight spinner + "删除中…" loading state
    const confirmDirtyBtn = host.querySelector<HTMLButtonElement>('[data-confirm-proceed="true"]');
    expect(confirmDirtyBtn).not.toBeNull();
    confirmDirtyBtn!.click();
    await flushMicrotasks();

    const deletingBtn = manageDialog!.querySelector<HTMLButtonElement>(
      `[data-worktree-delete="${fixture.listFast.entries[1]!.path}"]`,
    );
    expect(deletingBtn?.disabled).toBe(true);
    expect(deletingBtn?.getAttribute("aria-busy")).toBe("true");
    expect(deletingBtn?.dataset.loading).toBe("true");
    expect(deletingBtn?.textContent).toContain("删除中…");
    expect(deletingBtn?.querySelector('[data-settings-board-dots="true"]')).not.toBeNull();

    releaseClean!();
    await flushMicrotasks();
    await flushMicrotasks();
    expect(measureBtn?.textContent).toContain("统计空间");
    expect(measureBtn?.querySelector('[data-settings-board-dots="true"]')).toBeNull();

    expect(cleanManagedWorktrees).toHaveBeenCalledWith({
      paths: [fixture.listFast.entries[1]!.path],
      forceDirty: true,
    });

    // Trigger safe clean all -> confirmation mentions keeping local Git branches
    const cleanBtn = host.querySelector<HTMLButtonElement>(
      '[data-storage-action="clean-worktrees"]',
    );
    cleanBtn!.click();
    await flushMicrotasks();
    expect(host.textContent).toContain("保留所有本地 Git 分支与提交记录");
    const confirmCleanBtn = host.querySelector<HTMLButtonElement>('[data-confirm-proceed="true"]');
    confirmCleanBtn!.click();
    await flushMicrotasks();
    await flushMicrotasks();
    expect(cleanManagedWorktrees).toHaveBeenCalledWith({ mode: "safe" });

    // Clean cache
    const cleanCacheBtn = host.querySelector<HTMLButtonElement>(
      '[data-storage-action="clean-cache"]',
    );
    cleanCacheBtn!.click();
    await flushMicrotasks();
    await flushMicrotasks();
    expect(cleanStorageCache).toHaveBeenCalledWith({});

    dispose();
    scope.dispose();
    host.remove();
  });

  it("marks CODEXHOST_WORKTREES_DIR override as read-only", async () => {
    const fixture = makeFixtureData();
    const client: StorageWorktreesClient = {
      getWorktreeStorageSettings: vi.fn(async () => ({
        ...fixture.settings,
        envOverrideDir: "/opt/env-wt",
        effectiveDir: "/opt/env-wt",
      })),
      listManagedWorktrees: vi.fn(async () => ({
        ...fixture.listFast,
        entries: [],
        totalCount: 0,
        cleanableCount: 0,
        legacyCount: 0,
      })),
      getStorageSummary: vi.fn(async () => ({
        ...fixture.summaryFast,
        cleanableCacheCount: 0,
      })),
    };

    const host = document.createElement("div");
    document.body.append(host);
    const scope = new RendererSettingsPageScope();
    const dispose = mountStorageWorktreesControls(
      {
        content: host,
        signal: scope.signal,
        runLatest: (op, handlers) => scope.runLatest(op, handlers),
      },
      rendererSettingsMessages("en"),
      () => client,
    );
    await flushMicrotasks();
    await flushMicrotasks();

    expect(host.textContent).toContain("/opt/env-wt");
    expect(host.textContent).toContain("CODEXHOST_WORKTREES_DIR");
    const changeBtn = host.querySelector<HTMLButtonElement>(
      '[data-storage-action="change-worktrees-dir"]',
    );
    expect(changeBtn?.disabled).toBe(true);

    dispose();
    scope.dispose();
    host.remove();
  });

  it("allows deleting multiple worktrees concurrently without blocking sibling rows or unrelated actions", async () => {
    const fixture = makeFixtureData();
    const extraCleanEntry = {
      ...fixture.listFast.entries[0]!,
      path: "/Users/alice/.codexhost-worktrees/codex-host-1234567890ab/feat-second",
      branch: "feat/second",
      isLegacyLocation: false,
    };
    const listWithTwoClean = {
      ...fixture.listFast,
      entries: [fixture.listFast.entries[0]!, extraCleanEntry, fixture.listFast.entries[2]!],
      totalCount: 3,
      cleanableCount: 2,
      dirtyCount: 0,
    };
    const resolvers = new Map<string, () => void>();
    const cleanManagedWorktrees = vi.fn(
      (input: { paths?: readonly string[] }) =>
        new Promise<{
          removedCount: number;
          skippedCount: number;
          failedCount: number;
          freedBytes: number;
          prunedRepos: readonly string[];
          items: readonly [];
        }>((resolve) => {
          const target = input.paths?.[0] ?? "safe";
          resolvers.set(target, () =>
            resolve({
              removedCount: 1,
              skippedCount: 0,
              failedCount: 0,
              freedBytes: 1024,
              prunedRepos: [],
              items: [],
            }),
          );
        }),
    );
    const openStorageFolder = vi.fn(async () => ({ opened: true, resolvedPath: "/Users/alice" }));
    const cleanStorageCache = vi.fn(async () => ({
      removedCount: 1,
      failedCount: 0,
      freedBytes: 1024,
      items: [],
    }));

    const client: StorageWorktreesClient = {
      getWorktreeStorageSettings: vi.fn(async () => fixture.settings),
      listManagedWorktrees: vi.fn(async () => listWithTwoClean),
      cleanManagedWorktrees,
      getStorageSummary: vi.fn(async () => fixture.summaryFast),
      cleanStorageCache,
      openStorageFolder,
    };

    const host = document.createElement("div");
    document.body.append(host);
    const scope = new RendererSettingsPageScope();
    const dispose = mountStorageWorktreesControls(
      {
        content: host,
        signal: scope.signal,
        runLatest: (op, handlers) => scope.runLatest(op, handlers),
      },
      rendererSettingsMessages("zh-CN"),
      () => client,
    );
    await flushMicrotasks();
    await flushMicrotasks();

    host.querySelector<HTMLButtonElement>('[data-storage-action="manage-worktrees"]')!.click();
    await flushMicrotasks();

    const manageDialog = host.querySelector<HTMLDialogElement>(
      '[data-storage-manage-dialog="true"]',
    )!;
    const pathA = listWithTwoClean.entries[0]!.path;
    const pathB = listWithTwoClean.entries[1]!.path;

    // Click Delete on A: A enters deleting state, B & unrelated actions remain interactive
    manageDialog.querySelector<HTMLButtonElement>(`[data-worktree-delete="${pathA}"]`)!.click();
    await flushMicrotasks();

    const btnA = manageDialog.querySelector<HTMLButtonElement>(`[data-worktree-delete="${pathA}"]`);
    const btnB = manageDialog.querySelector<HTMLButtonElement>(`[data-worktree-delete="${pathB}"]`);
    const openDirBtn = host.querySelector<HTMLButtonElement>(
      '[data-storage-action="open-worktrees-dir"]',
    );
    const cleanCacheBtn = host.querySelector<HTMLButtonElement>(
      '[data-storage-action="clean-cache"]',
    );
    expect(btnA?.disabled).toBe(true);
    expect(btnA?.getAttribute("aria-busy")).toBe("true");
    expect(btnB?.disabled).toBe(false);
    expect(openDirBtn?.disabled).toBe(false);
    expect(cleanCacheBtn?.disabled).toBe(false);

    // Immediately click Delete on B while A is still pending: both buttons show in-place #5 dots
    btnB!.click();
    await flushMicrotasks();

    const btnAAfter = manageDialog.querySelector<HTMLButtonElement>(
      `[data-worktree-delete="${pathA}"]`,
    );
    const btnBAfter = manageDialog.querySelector<HTMLButtonElement>(
      `[data-worktree-delete="${pathB}"]`,
    );
    expect(btnAAfter).not.toBeNull();
    expect(btnAAfter?.querySelector('[data-settings-board-dots="true"]')).not.toBeNull();
    expect(btnBAfter?.querySelector('[data-settings-board-dots="true"]')).not.toBeNull();
    expect(btnBAfter?.textContent).toContain("删除中…");
    expect(cleanManagedWorktrees).toHaveBeenCalledTimes(2);

    // Resolve A first: A disappears optimistically while B keeps its in-place loader
    resolvers.get(pathA)!();
    await flushMicrotasks();
    expect(manageDialog.querySelector(`[data-worktree-delete="${pathA}"]`)).toBeNull();
    const btnBStillDeleting = manageDialog.querySelector<HTMLButtonElement>(
      `[data-worktree-delete="${pathB}"]`,
    );
    expect(btnBStillDeleting?.disabled).toBe(true);
    expect(btnBStillDeleting?.querySelector('[data-settings-board-dots="true"]')).not.toBeNull();

    // Resolve B: batch success is shown
    resolvers.get(pathB)!();
    await flushMicrotasks();
    await flushMicrotasks();
    expect(host.textContent).toContain("已删除 2 个 Worktree");

    dispose();
    scope.dispose();
    host.remove();
  });

  it("keeps entry on single-delete failure, reports cache failures, and ignores stale summary responses", async () => {
    const fixture = makeFixtureData();
    const cleanEntry = fixture.listFast.entries[0]!;
    const summaryResolvers: Array<(value: StorageSummaryResult) => void> = [];
    const client: StorageWorktreesClient = {
      getWorktreeStorageSettings: vi.fn(async () => fixture.settings),
      listManagedWorktrees: vi.fn(async () => fixture.listFast),
      cleanManagedWorktrees: vi.fn(async () => ({
        removedCount: 0,
        skippedCount: 0,
        failedCount: 1,
        freedBytes: 0,
        prunedRepos: [],
        items: [{ path: cleanEntry.path, status: "failed" as const, reason: "disk busy" }],
      })),
      getStorageSummary: vi.fn(
        () =>
          new Promise<StorageSummaryResult>((resolve) => {
            summaryResolvers.push(resolve);
          }),
      ),
      cleanStorageCache: vi.fn(async () => ({
        removedCount: 1,
        skippedCount: 0,
        failedCount: 2,
        freedBytes: 4096,
        removedPaths: [],
      })),
    };

    const host = document.createElement("div");
    document.body.append(host);
    const scope = new RendererSettingsPageScope();
    const dispose = mountStorageWorktreesControls(
      {
        content: host,
        signal: scope.signal,
        runLatest: (op, handlers) => scope.runLatest(op, handlers),
      },
      rendererSettingsMessages("zh-CN"),
      () => client,
    );
    await flushMicrotasks();

    // Trigger a second summary request (measure sizes) before the initial one resolves.
    // Resolve the newer sized summary FIRST, then the older fast summary: newer must win.
    const measureBtn = host.querySelector<HTMLButtonElement>(
      '[data-storage-action="measure-sizes"]',
    )!;
    measureBtn.disabled = false;
    measureBtn.click();
    await flushMicrotasks();
    expect(summaryResolvers).toHaveLength(2);
    summaryResolvers[1]!({
      ...fixture.summarySized,
      cleanableCacheCount: 9,
      cleanableCacheBytes: 9_000_000,
    });
    await flushMicrotasks();
    summaryResolvers[0]!({ ...fixture.summaryFast, cleanableCacheCount: 1 });
    await flushMicrotasks();
    expect(host.textContent).toContain("8.58 MB");

    // Single delete returning failed keeps the row and shows failure reason.
    host.querySelector<HTMLButtonElement>('[data-storage-action="manage-worktrees"]')!.click();
    await flushMicrotasks();
    const manageDialog = host.querySelector<HTMLDialogElement>(
      '[data-storage-manage-dialog="true"]',
    )!;
    manageDialog
      .querySelector<HTMLButtonElement>(`[data-worktree-delete="${cleanEntry.path}"]`)!
      .click();
    await flushMicrotasks();
    await flushMicrotasks();
    expect(
      manageDialog.querySelector(`[data-worktree-delete="${cleanEntry.path}"]`),
    ).not.toBeNull();
    expect(host.textContent).toContain("disk busy");

    // Cache clean reporting failedCount > 0 shows error/partial feedback.
    host.querySelector<HTMLButtonElement>('[data-storage-action="clean-cache"]')!.click();
    await flushMicrotasks();
    await flushMicrotasks();
    expect(host.textContent).toContain("2 项失败");

    dispose();
    scope.dispose();
    host.remove();
  });

  it("keeps Measure space disabled until initial worktrees arrive, preserves list on sizing failure, and renders ~ for estimated sizes", async () => {
    const fixture = makeFixtureData();
    let resolveInitialList!: (value: WorktreeStorageListResult) => void;
    let measureShouldFail = true;
    const listManagedWorktrees = vi.fn((input?: { includeSizes?: boolean }) => {
      if (!input?.includeSizes) {
        return new Promise<WorktreeStorageListResult>((resolve) => {
          resolveInitialList = resolve;
        });
      }
      if (measureShouldFail) {
        return Promise.reject(
          new Error("CH request timed out; the Host is still connected. Try again later."),
        );
      }
      return Promise.resolve({ ...fixture.listSized, sizesEstimated: true });
    });

    const client: StorageWorktreesClient = {
      getWorktreeStorageSettings: vi.fn(async () => fixture.settings),
      listManagedWorktrees,
      getStorageSummary: vi.fn(async (input) =>
        input?.includeSizes
          ? { ...fixture.summarySized, sizesEstimated: true }
          : fixture.summaryFast,
      ),
    };

    const host = document.createElement("div");
    document.body.append(host);
    const scope = new RendererSettingsPageScope();
    const dispose = mountStorageWorktreesControls(
      {
        content: host,
        signal: scope.signal,
        runLatest: (op, handlers) => scope.runLatest(op, handlers),
      },
      rendererSettingsMessages("zh-CN"),
      () => client,
    );

    // Summary finishes fast while initial lightweight worktree list is still pending.
    await flushMicrotasks();
    await flushMicrotasks();
    const measureBtn = host.querySelector<HTMLButtonElement>(
      '[data-storage-action="measure-sizes"]',
    )!;
    expect(measureBtn.disabled).toBe(true);
    expect(host.textContent).toContain("正在扫描托管 Worktrees…");

    // Once initial lightweight list returns, button unlocks and counts render.
    resolveInitialList(fixture.listFast);
    await flushMicrotasks();
    await flushMicrotasks();
    expect(measureBtn.disabled).toBe(false);
    expect(host.textContent).toContain("共 3 个");

    // Sizing failure shows timeout error, keeps existing list (never stuck on loading), and still applies summary sizes.
    measureBtn.click();
    await flushMicrotasks();
    await flushMicrotasks();
    expect(host.textContent).toContain("CH request timed out");
    expect(host.textContent).toContain("共 3 个");
    expect(host.textContent).not.toContain("正在扫描托管 Worktrees…");
    expect(host.textContent).toContain("~172 MB");

    // Retry sizing succeeds with estimated sizes -> displays ~ prefix in both summary row and Manage modal.
    measureShouldFail = false;
    measureBtn.click();
    await flushMicrotasks();
    await flushMicrotasks();
    expect(host.textContent).toContain("~1.40 GB");
    expect(host.textContent).toContain("~858 MB");

    host.querySelector<HTMLButtonElement>('[data-storage-action="manage-worktrees"]')!.click();
    await flushMicrotasks();
    const manageDialog = host.querySelector<HTMLDialogElement>(
      '[data-storage-manage-dialog="true"]',
    )!;
    expect(manageDialog.textContent).toContain("~1.40 GB");
    expect(manageDialog.textContent).toContain("~858 MB");

    dispose();
    scope.dispose();
    host.remove();
  });

  it("shows error feedback when getWorktreeStorageSettings fails unexpectedly", async () => {
    const fixture = makeFixtureData();
    const client: StorageWorktreesClient = {
      getWorktreeStorageSettings: vi.fn(async () => {
        throw new Error("settings boom");
      }),
      listManagedWorktrees: vi.fn(async () => fixture.listFast),
      getStorageSummary: vi.fn(async () => fixture.summaryFast),
    };

    const host = document.createElement("div");
    document.body.append(host);
    const scope = new RendererSettingsPageScope();
    const dispose = mountStorageWorktreesControls(
      {
        content: host,
        signal: scope.signal,
        runLatest: (op, handlers) => scope.runLatest(op, handlers),
      },
      rendererSettingsMessages("zh-CN"),
      () => client,
    );
    await flushMicrotasks();
    await flushMicrotasks();

    expect(host.textContent).toContain("settings boom");

    dispose();
    scope.dispose();
    host.remove();
  });
});
