import { describe, expect, it, vi } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  ClientTerminals,
  DEFAULT_MAX_CACHED_TERMINAL_SESSIONS,
  type TerminalRemote,
} from "@deepseek-ai/dsh-api-terminal-controller/src/client/index.ts";

// The browser export is a loader bundle. Load the same Gateway source in Node.
vi.mock(
  "@deepseek-ai/dsh-api-gateway/client",
  () => import("@deepseek-ai/dsh-api-gateway/src/client/index.ts"),
);

function createTestTerminals(maxCachedSessions = 3) {
  const ctx = new Context();
  ctx.provide("connection", {
    generation: createSnapshotStore<number | undefined>(1),
  } as unknown as Context["connection"]);
  ctx.provide("remote", {
    $stream: () => ({
      close: async () => {},
    }),
  } as unknown as Context["remote"]);
  const closeSpy = vi.fn(async () => ({ ok: true as const, value: undefined }));
  const remote: TerminalRemote = {
    list: async () => ({ ok: true as const, value: [] }),
    shells: async () => ({ ok: true as const, value: [] }),
    close: closeSpy,
  } as unknown as TerminalRemote;
  const terminals = new ClientTerminals(ctx, remote, { maxCachedSessions });
  return { ctx, terminals, closeSpy };
}

describe("ClientTerminals LRU eviction", () => {
  it("evicts idle terminal session caches beyond maxCachedSessions while preserving open tabs and active PTYs", async () => {
    expect(DEFAULT_MAX_CACHED_TERMINAL_SESSIONS).toBe(8);
    const { ctx, terminals, closeSpy } = createTestTerminals(3);
    try {
      const s1 = SessionId("term-s1");
      const s2 = SessionId("term-s2");
      const s3 = SessionId("term-s3");
      const s4 = SessionId("term-s4");
      const s5 = SessionId("term-s5");

      // Keep s1 protected as an open sidebar tab.
      terminals.retainTabs([{ sessionId: s1, tabId: "tab-1", contentId: "content-1" }]);
      const v1 = terminals.view(s1, "tab-1", "content-1");
      const v2 = terminals.view(s2, "tab-2", "content-2");
      const v3 = terminals.view(s3, "tab-3", "content-3");
      const v1Dispose = vi.spyOn(v1, "dispose");
      const v2Dispose = vi.spyOn(v2, "dispose");
      const v3Dispose = vi.spyOn(v3, "dispose");
      expect(terminals.cachedSessionCount).toBe(3);

      // Accessing s4 evicts idle s2 (s1 stays protected with the exact same instance).
      terminals.view(s4, "tab-4", "content-4");
      expect(terminals.cachedSessionCount).toBe(3);
      expect(v1Dispose).not.toHaveBeenCalled();
      expect(v2Dispose).toHaveBeenCalledTimes(1);
      expect(v3Dispose).not.toHaveBeenCalled();
      expect(terminals.view(s1, "tab-1", "content-1")).toBe(v1);

      // Accessing s5 evicts idle s3 while keeping s1 intact.
      terminals.view(s5, "tab-5", "content-5");
      expect(terminals.cachedSessionCount).toBe(3);
      expect(v3Dispose).toHaveBeenCalledTimes(1);
      expect(v1Dispose).not.toHaveBeenCalled();
      expect(terminals.view(s1, "tab-1", "content-1")).toBe(v1);

      // Eviction must only detach client views, never close live Host PTYs.
      expect(closeSpy).not.toHaveBeenCalled();

      // Releasing openTabs and opening enough new sessions evicts s1 (which was refreshed above)
      // via dispose() without closing its PTY.
      terminals.retainTabs([]);
      terminals.view(SessionId("term-s6"), "tab-6", "content-6");
      terminals.view(SessionId("term-s7"), "tab-7", "content-7");
      terminals.view(SessionId("term-s8"), "tab-8", "content-8");
      expect(terminals.cachedSessionCount).toBe(3);
      expect(v1Dispose).toHaveBeenCalledTimes(1);
      expect(closeSpy).not.toHaveBeenCalled();

      // Requesting a previously evicted session allocates a fresh TerminalView instance.
      const v2Reopened = terminals.view(s2, "tab-2", "content-2");
      expect(v2Reopened).not.toBe(v2);
    } finally {
      await ctx.scope?.dispose();
    }
  });
});
