import { describe, expect, test, vi } from "vitest";
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type { OpenFolderFace } from "../src/client/OpenFolderButton.tsx";
import { registerWorkspaceDownloads } from "../src/client/register-workspace-downloads.ts";
import { LazyWorkspaceDownloadManager } from "../src/client/workspace-downloads-loader.ts";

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
});
