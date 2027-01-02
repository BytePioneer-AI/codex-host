import { describe, expect, test, vi } from "vitest";
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import { saveExportedBlob, type MobileDownloadBridge } from "@deepseek-ai/dsh-client-ui-primitives";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type { OpenFolderFace } from "../src/client/OpenFolderButton.tsx";
import { importImageLightboxActionLabels } from "../src/client/locales.ts";
import {
  registerWorkspaceDownloads,
  resolveWorkspaceBlobSaveOutcome,
} from "../src/client/register-workspace-downloads.ts";
import { buildDecisionLabels } from "../src/client/ui-cards/ui-card-labels.ts";
import { LazyWorkspaceDownloadManager } from "../src/client/workspace-downloads-loader.ts";
import { WorkspaceDownloadManager } from "../src/client/workspace-downloads.ts";
import { en, zh, type ImportLocaleKey } from "./locale-test-dicts.ts";

describe("registerWorkspaceDownloads", () => {
  test("shares the download manager and reveals the files tab directory in its session", async () => {
    const cleanups: Array<() => void> = [];
    type Action = Partial<OpenFolderFace> & { downloads?: unknown };
    const injected = new Map<string, Action>();
    const openWorkspacePath = vi.fn(async () => ({ ok: true, value: { opened: true } }));
    const ctx = {
      effect: vi.fn((fn: () => void | (() => void)) => {
        const cleanup = fn();
        if (typeof cleanup === "function") cleanups.push(cleanup);
      }),
      slots: {
        inject: vi.fn((_slot: string, factory: () => unknown) => {
          factory();
        }),
        register: vi.fn((meta: { name: string; inject: (sessionId: string) => Action }) => {
          injected.set(meta.name, meta.inject("local-session"));
          return () => {};
        }),
      },
      remote: {
        session: {
          workspacePathApplications: vi.fn(),
          openWorkspacePath,
        },
      },
    } as unknown as ClientContext;

    try {
      const downloads = registerWorkspaceDownloads(ctx, "codexhostImport");
      expect(downloads).toBeInstanceOf(LazyWorkspaceDownloadManager);
      for (const slot of [
        "shell.overlay",
        "sidebar.right.tab.document.actions",
        "sidebar.right.tab.document.unpreviewable",
      ]) {
        expect(injected.get(slot)?.downloads).toBe(downloads);
      }
      const path = "/workspace/Project A/子目录";
      await injected.get("sidebar.right.tab.files.actions")?.revealFolder?.(path);
      expect(openWorkspacePath).toHaveBeenCalledWith({
        sessionId: "local-session",
        path,
        action: "reveal",
      });
    } finally {
      for (const cleanup of cleanups) cleanup();
    }
  });

  test("maps iOS saveBlob cancelled, ready_action, and completed phases to distinct save outcomes", async () => {
    const shareQueue: Array<() => Promise<void>> = [
      async () => {
        throw new DOMException("Share dismissed", "AbortError");
      },
      async () => {
        throw new DOMException("Gesture expired", "NotAllowedError");
      },
      async () => undefined,
    ];
    const mgr = new WorkspaceDownloadManager({
      desktopBridge: null,
      isIosPwa: () => false,
      isIosBrowser: () => true,
      isMobileBrowser: () => true,
      canShareFile: () => true,
      shareFile: async () => {
        const next = shareQueue.shift();
        if (next) await next();
      },
      createObjectUrl: () => "blob:ios-ready",
      revokeObjectUrl: () => {},
      saveBlob: vi.fn(),
    });

    try {
      const blob = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
      const cancelledId = await mgr.saveBlob({ blob, fileName: "a.png", mimeType: "image/png" });
      expect(
        resolveWorkspaceBlobSaveOutcome(mgr.getSnapshot().items.find((i) => i.id === cancelledId)),
      ).toBe("cancelled");

      const pendingId = await mgr.saveBlob({ blob, fileName: "b.png", mimeType: "image/png" });
      expect(
        resolveWorkspaceBlobSaveOutcome(mgr.getSnapshot().items.find((i) => i.id === pendingId)),
      ).toBe("pending_user_action");

      const savedId = await mgr.saveBlob({ blob, fileName: "c.png", mimeType: "image/png" });
      expect(
        resolveWorkspaceBlobSaveOutcome(mgr.getSnapshot().items.find((i) => i.id === savedId)),
      ).toBe("saved");
    } finally {
      mgr.dispose();
    }
  });

  test("maps native iOS mobile-shell share_sheet to pending_user_action while keeping Android downloads saved", async () => {
    const createMobileBridge = (
      platform: "ios" | "android",
      finishResult: { destination?: "downloads" | "share_sheet"; savedPath?: string },
    ): MobileDownloadBridge => ({
      version: 1,
      platform,
      begin: vi.fn(async () => undefined),
      writeChunk: vi.fn(async () => undefined),
      finish: vi.fn(async () => finishResult),
      open: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
    });

    const iosMgr = new WorkspaceDownloadManager({
      desktopBridge: null,
      mobileBridge: createMobileBridge("ios", { destination: "share_sheet" }),
    });
    const androidMgr = new WorkspaceDownloadManager({
      desktopBridge: null,
      mobileBridge: createMobileBridge("android", {
        destination: "downloads",
        savedPath: "/storage/emulated/0/Download/photo.png",
      }),
    });

    try {
      const blob = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
      const iosId = await iosMgr.saveBlob({ blob, fileName: "ios.png", mimeType: "image/png" });
      const iosItem = iosMgr.getSnapshot().items.find((i) => i.id === iosId);
      expect(iosItem?.transport).toBe("mobile-shell");
      expect(iosItem?.destination).toBe("share_sheet");
      expect(resolveWorkspaceBlobSaveOutcome(iosItem)).toBe("pending_user_action");

      const androidId = await androidMgr.saveBlob({
        blob,
        fileName: "android.png",
        mimeType: "image/png",
      });
      const androidItem = androidMgr.getSnapshot().items.find((i) => i.id === androidId);
      expect(androidItem?.transport).toBe("mobile-shell");
      expect(androidItem?.destination).toBe("downloads");
      expect(resolveWorkspaceBlobSaveOutcome(androidItem)).toBe("saved");
    } finally {
      iosMgr.dispose();
      androidMgr.dispose();
    }
  });

  test("skips manager.saveBlob when AbortSignal fires while LazyWorkspaceDownloadManager is still loading", async () => {
    const cleanups: Array<() => void> = [];
    const fakeWin = {} as Window;
    vi.stubGlobal("window", fakeWin);

    const ctx = {
      effect: vi.fn((fn: () => void | (() => void)) => {
        const cleanup = fn();
        if (typeof cleanup === "function") cleanups.push(cleanup);
      }),
      slots: {
        inject: vi.fn(),
        register: vi.fn(() => () => {}),
      },
      remote: {
        session: {
          workspacePathApplications: vi.fn(),
          openWorkspacePath: vi.fn(),
        },
      },
    } as unknown as ClientContext;

    try {
      const downloads = registerWorkspaceDownloads(ctx, "codexhostImport");
      const saveBlobSpy = vi.fn(async () => "dl-1");
      const fakeManager = {
        saveBlob: saveBlobSpy,
        getSnapshot: () => ({ items: [{ id: "dl-1", phase: "completed" as const }] }),
      } as unknown as WorkspaceDownloadManager;

      let resolveLoad!: (mgr: WorkspaceDownloadManager | null) => void;
      vi.spyOn(downloads, "load").mockImplementation(
        () =>
          new Promise<WorkspaceDownloadManager | null>((resolve) => {
            resolveLoad = resolve;
          }),
      );

      // 1. Abort while downloads.load() is pending: once load resolves, manager.saveBlob must NOT run.
      const abortController = new AbortController();
      const blob = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
      const abortedSave = saveExportedBlob(
        { blob, fileName: "stale.png", mimeType: "image/png", signal: abortController.signal },
        { targetWindow: fakeWin },
      );
      abortController.abort();
      resolveLoad(fakeManager);
      await expect(abortedSave).resolves.toBe("cancelled");
      expect(saveBlobSpy).not.toHaveBeenCalled();

      // 2. Non-aborted save proceeds normally after downloads.load() resolves.
      const okController = new AbortController();
      const okSave = saveExportedBlob(
        { blob, fileName: "fresh.png", mimeType: "image/png", signal: okController.signal },
        { targetWindow: fakeWin },
      );
      resolveLoad(fakeManager);
      await expect(okSave).resolves.toBe("saved");
      expect(saveBlobSpy).toHaveBeenCalledTimes(1);
    } finally {
      for (const cleanup of cleanups) cleanup();
      vi.unstubAllGlobals();
    }
  });

  test("builds localized lightbox action labels for decision cards and extension screenshots", () => {
    const tZh = ((key: ImportLocaleKey) => zh[key]) as TranslateNS<"codexhostImport">;
    const tEn = ((key: ImportLocaleKey) => en[key]) as TranslateNS<"codexhostImport">;

    const decisionZh = buildDecisionLabels(tZh);
    expect(decisionZh.lightbox).toEqual({
      download: "下载原图",
      copy: "复制图片",
      preparingOriginal: "正在准备原图…",
      downloaded: "已保存原图",
      copied: "已复制图片到剪贴板",
      downloadFailed: "保存原图失败",
      copyFailed: "复制图片失败",
      copyUnsupported: "当前环境不支持复制图片或未授予剪贴板权限",
      corsError: "该外链图片受跨域保护，无法直接下载或复制",
      originalLoadFailed: "原图加载失败，请重试",
      retry: "重试",
    });

    const extZh = importImageLightboxActionLabels(tZh, "extensions.retry");
    expect(extZh.download).toBe("下载原图");
    expect(extZh.retry).toBe("重试");

    const extEn = importImageLightboxActionLabels(tEn, "extensions.retry");
    expect(extEn.download).toBe("Download original");
    expect(extEn.downloaded).toBe("Original image saved");
    expect(extEn.retry).toBe("Retry");
  });

  test("reconciles native mobile saveBlob across writeChunk abort, late finish completion, and tray cancel", async () => {
    const cleanups: Array<() => void> = [];
    const fakeWin = {} as Window;
    vi.stubGlobal("window", fakeWin);

    const ctx = {
      effect: vi.fn((fn: () => void | (() => void)) => {
        const cleanup = fn();
        if (typeof cleanup === "function") cleanups.push(cleanup);
      }),
      slots: {
        inject: vi.fn(),
        register: vi.fn(() => () => {}),
      },
      remote: {
        session: {
          workspacePathApplications: vi.fn(),
          openWorkspacePath: vi.fn(),
        },
      },
    } as unknown as ClientContext;

    let releaseWriteChunk!: () => void;
    let notifyWriteChunkStarted!: () => void;
    let writeChunkStarted = new Promise<void>((resolve) => {
      notifyWriteChunkStarted = resolve;
    });
    const resetWriteChunkGate = () => {
      writeChunkStarted = new Promise<void>((resolve) => {
        notifyWriteChunkStarted = resolve;
      });
    };
    let releaseFinish!: () => void;
    let notifyFinishStarted!: () => void;
    const finishStarted = new Promise<void>((resolve) => {
      notifyFinishStarted = resolve;
    });
    let delayWriteChunk = true;
    const bridgeAbort = vi.fn(async () => undefined);
    const bridgeOpen = vi.fn(async () => undefined);
    const bridgeFinish = vi.fn(async () => {
      notifyFinishStarted();
      await new Promise<void>((resolve) => {
        releaseFinish = resolve;
      });
      return {
        destination: "downloads" as const,
        savedPath: "/storage/emulated/0/Download/late-abort.png",
        canOpen: true,
      };
    });
    const mobileBridge: MobileDownloadBridge = {
      version: 1,
      platform: "android",
      begin: vi.fn(async () => undefined),
      writeChunk: vi.fn(async () => {
        if (!delayWriteChunk) return;
        notifyWriteChunkStarted();
        await new Promise<void>((resolve) => {
          releaseWriteChunk = resolve;
        });
      }),
      finish: bridgeFinish,
      open: bridgeOpen,
      abort: bridgeAbort,
    };

    const realManager = new WorkspaceDownloadManager({
      desktopBridge: null,
      mobileBridge,
    });

    try {
      const downloads = registerWorkspaceDownloads(ctx, "codexhostImport");
      vi.spyOn(downloads, "load").mockResolvedValue(realManager);

      // 1. External abort during delayed writeChunk cancels natively once, skips finish, marks tray cancelled, and detaches listener.
      const controller = new AbortController();
      const removeListenerSpy = vi.spyOn(controller.signal, "removeEventListener");
      const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/png" });
      const pendingSave = saveExportedBlob(
        { blob, fileName: "slow-native.png", mimeType: "image/png", signal: controller.signal },
        { targetWindow: fakeWin },
      );

      await writeChunkStarted;
      controller.abort();
      releaseWriteChunk();

      await expect(pendingSave).resolves.toBe("cancelled");
      expect(bridgeAbort).toHaveBeenCalledTimes(1);
      expect(bridgeFinish).not.toHaveBeenCalled();
      expect(realManager.getSnapshot().items[0]?.phase).toBe("cancelled");
      expect(removeListenerSpy).toHaveBeenCalledWith("abort", expect.any(Function));

      // 2. External abort arriving after native finish has started: outer lightbox still sees "cancelled",
      // while tray reconciles to "completed" with committed savedPath & canOpen so the saved file stays openable.
      delayWriteChunk = false;
      const finishController = new AbortController();
      const removeFinishListenerSpy = vi.spyOn(finishController.signal, "removeEventListener");
      const lateAbortSave = saveExportedBlob(
        {
          blob,
          fileName: "late-abort.png",
          mimeType: "image/png",
          signal: finishController.signal,
        },
        { targetWindow: fakeWin },
      );

      await finishStarted;
      finishController.abort();
      releaseFinish();

      await expect(lateAbortSave).resolves.toBe("cancelled");
      expect(bridgeFinish).toHaveBeenCalledTimes(1);
      const completedItem = realManager.getSnapshot().items[0];
      expect(completedItem?.phase).toBe("completed");
      expect(completedItem?.savedPath).toBe("/storage/emulated/0/Download/late-abort.png");
      expect(completedItem?.canOpen).toBe(true);
      await expect(realManager.open(completedItem!.id)).resolves.toBe(true);
      expect(bridgeOpen).toHaveBeenCalledWith({ id: completedItem!.id });
      expect(removeFinishListenerSpy).toHaveBeenCalledWith("abort", expect.any(Function));

      // 3. Proactive user cancel from tray during delayed writeChunk aborts natively once, skips finish, and detaches external listener.
      delayWriteChunk = true;
      resetWriteChunkGate();
      const trayController = new AbortController();
      const removeTrayListenerSpy = vi.spyOn(trayController.signal, "removeEventListener");
      const trayCancelSave = saveExportedBlob(
        {
          blob,
          fileName: "tray-cancel.png",
          mimeType: "image/png",
          signal: trayController.signal,
        },
        { targetWindow: fakeWin },
      );

      await writeChunkStarted;
      const activeId = realManager.getSnapshot().items[0]!.id;
      realManager.cancel(activeId);
      releaseWriteChunk();

      await expect(trayCancelSave).resolves.toBe("cancelled");
      expect(bridgeAbort).toHaveBeenCalledTimes(2);
      expect(bridgeFinish).toHaveBeenCalledTimes(1);
      expect(realManager.getSnapshot().items[0]?.phase).toBe("cancelled");
      expect(removeTrayListenerSpy).toHaveBeenCalledWith("abort", expect.any(Function));
    } finally {
      for (const cleanup of cleanups) cleanup();
      realManager.dispose();
      vi.unstubAllGlobals();
    }
  });
});
