import { afterEach, describe, expect, it, vi } from "vitest";
import type { GroupRoom } from "@codexhost/shared-contracts";
import {
  allowNativeForegroundHandoff,
  type CodexhostWindowsBridge,
} from "@deepseek-ai/dsh-client-store";
import { openGroupWorkspaceFile } from "../src/client/groups/open-file.ts";

type GlobalWithWindowsBridge = typeof globalThis & {
  window?: { __codexhostWindows?: Partial<CodexhostWindowsBridge> };
};

const originalWindow = (globalThis as GlobalWithWindowsBridge).window;

function makeLocalRoom(): GroupRoom {
  return {
    roomId: "room-fg-1",
    title: "Foreground Handoff Room",
    defaultCwd: "/workspace/demo",
    unmentionedPolicy: "none",
    allowAgentMentions: true,
    maxAgentHops: 5,
    rosterVersion: 1,
    humanEpoch: 1,
    relayPaused: false,
    pinned: false,
    createdAt: "2026-06-01T10:00:00.000Z",
    updatedAt: "2026-06-01T10:00:00.000Z",
    lastSeq: 1,
    memoryVersion: 0,
    members: [
      {
        memberId: "member-1",
        threadId: "thread-1",
        handle: "worker",
        displayName: "Worker",
        harnessId: "codex",
        status: "active",
        showInSidebar: false,
        joinedAtSeq: 0,
        lastDeliveredSeq: 1,
        lastRosterVersion: 1,
        lastMemoryVersion: 0,
        createdAt: "2026-06-01T10:00:00.000Z",
      },
    ],
  };
}

afterEach(() => {
  if (originalWindow === undefined) {
    delete (globalThis as GlobalWithWindowsBridge).window;
  } else {
    (globalThis as GlobalWithWindowsBridge).window = originalWindow;
  }
  vi.restoreAllMocks();
});

describe("allowNativeForegroundHandoff", () => {
  it("invokes window.__codexhostWindows.allowForeground and returns its boolean result", async () => {
    const allowForeground = vi.fn(async () => true);
    const result = await allowNativeForegroundHandoff({
      __codexhostWindows: { allowForeground },
    });
    expect(allowForeground).toHaveBeenCalledTimes(1);
    expect(result).toBe(true);
  });

  it("returns false cleanly when the bridge is absent or rejects", async () => {
    expect(await allowNativeForegroundHandoff(undefined)).toBe(false);
    expect(await allowNativeForegroundHandoff({})).toBe(false);
    expect(
      await allowNativeForegroundHandoff({
        __codexhostWindows: {
          allowForeground: async () => {
            throw new Error("bridge unavailable");
          },
        },
      }),
    ).toBe(false);
  });

  it("grants foreground permission before calling openWorkspacePath for external and reveal opens", async () => {
    const order: string[] = [];
    const allowForeground = vi.fn(async () => {
      order.push("allowForeground");
      return true;
    });
    (globalThis as GlobalWithWindowsBridge).window = {
      __codexhostWindows: { allowForeground },
    };
    const openWorkspacePath = vi.fn(async () => {
      order.push("openWorkspacePath");
      return { ok: true as const, value: { opened: true as const } };
    });

    await openGroupWorkspaceFile(
      {
        getActiveRoom: () => makeLocalRoom(),
        getSessionCwd: () => "/workspace/demo",
        openNativeThread: () => {},
        workspaceFiles: {
          stat: vi.fn(async () => ({
            ok: true as const,
            value: {
              absolutePath: "/workspace/demo/report.md",
              kind: "file" as const,
              size: 128,
            },
          })),
        },
        openWorkspacePath,
        getSidebarRight: () => undefined,
      },
      "report.md",
      { external: true },
    );

    expect(order).toEqual(["allowForeground", "openWorkspacePath"]);
    expect(openWorkspacePath).toHaveBeenCalledWith({
      sessionId: "thread-1",
      path: "/workspace/demo/report.md",
    });

    // Even if allowForeground rejects, reveal still proceeds without failing.
    allowForeground.mockRejectedValueOnce(new Error("not focused"));
    await openGroupWorkspaceFile(
      {
        getActiveRoom: () => makeLocalRoom(),
        getSessionCwd: () => "/workspace/demo",
        openNativeThread: () => {},
        workspaceFiles: { stat: vi.fn() },
        openWorkspacePath,
        getSidebarRight: () => undefined,
      },
      "/workspace/demo/report.md",
      { reveal: true },
    );
    expect(openWorkspacePath).toHaveBeenCalledTimes(2);
    expect(openWorkspacePath).toHaveBeenLastCalledWith({
      sessionId: "thread-1",
      path: "/workspace/demo/report.md",
      action: "reveal",
    });
  });
});
