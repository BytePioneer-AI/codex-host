import { describe, expect, test, vi } from "vitest";
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import { registerWorkspaceDownloads } from "../src/client/register-workspace-downloads.ts";
import { LazyWorkspaceDownloadManager } from "../src/client/workspace-downloads-loader.ts";

describe("registerWorkspaceDownloads", () => {
  test("returns the LazyWorkspaceDownloadManager shared with registered download slots", () => {
    const cleanups: Array<() => void> = [];
    const injected: Array<{ id?: string; downloads?: unknown }> = [];
    const ctx = {
      effect: vi.fn((fn: () => void | (() => void)) => {
        const cleanup = fn();
        if (typeof cleanup === "function") cleanups.push(cleanup);
      }),
      slots: {
        inject: vi.fn((_slot: string, factory: () => unknown) => {
          factory();
        }),
        register: vi.fn((meta: { id?: string; inject?: () => { downloads?: unknown } }) => {
          injected.push({ id: meta.id, downloads: meta.inject?.().downloads });
          return () => {};
        }),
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
      expect(downloads).toBeInstanceOf(LazyWorkspaceDownloadManager);
      expect(injected.length).toBeGreaterThan(0);
      for (const entry of injected) {
        expect(entry.downloads).toBe(downloads);
      }
    } finally {
      for (const cleanup of cleanups) cleanup();
    }
  });
});
