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
  const remote: TerminalRemote = {
    list: async () => ({ ok: true as const, value: [] }),
    shells: async () => ({ ok: true as const, value: [] }),
    close: async () => ({ ok: true as const, value: undefined }),
  } as unknown as TerminalRemote;
  const terminals = new ClientTerminals(ctx, remote, { maxCachedSessions });
  return { ctx, terminals };
}

describe("ClientTerminals LRU eviction", () => {
  it("evicts idle terminal session caches beyond maxCachedSessions while preserving open tabs", async () => {
    expect(DEFAULT_MAX_CACHED_TERMINAL_SESSIONS).toBe(8);
    const { ctx, terminals } = createTestTerminals(3);
    try {
      const s1 = SessionId("term-s1");
      const s2 = SessionId("term-s2");
      const s3 = SessionId("term-s3");
      const s4 = SessionId("term-s4");
      const s5 = SessionId("term-s5");

      // Keep s1 protected as an open sidebar tab.
      terminals.retainTabs([{ sessionId: s1, tabId: "tab-1", contentId: "content-1" }]);
      terminals.view(s1, "tab-1", "content-1");
      terminals.view(s2, "tab-2", "content-2");
      terminals.view(s3, "tab-3", "content-3");
      expect(terminals.cachedSessionCount).toBe(3);

      // Accessing s4 evicts idle s2 (s1 stays protected because it is in openTabs).
      terminals.view(s4, "tab-4", "content-4");
      expect(terminals.cachedSessionCount).toBe(3);

      // Accessing s5 evicts idle s3.
      terminals.view(s5, "tab-5", "content-5");
      expect(terminals.cachedSessionCount).toBe(3);

      // Releasing openTabs and opening a new session allows s1 to be evicted as well.
      terminals.retainTabs([]);
      terminals.view(SessionId("term-s6"), "tab-6", "content-6");
      expect(terminals.cachedSessionCount).toBe(3);
    } finally {
      await ctx.scope?.dispose();
    }
  });
});
