import { describe, expect, test, vi } from "vitest";
import type { Context as ClientContext } from "@deepseek-ai/cordis";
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
});
