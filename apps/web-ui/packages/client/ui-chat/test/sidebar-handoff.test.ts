import { describe, expect, it, vi } from "vitest";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  canHandoffSessionFromSidebar,
  executeChatHandoff,
} from "../src/client/chat/sidebar-handoff.tsx";
import type { ChatHandoffRequest, ChatHandoffResult } from "../src/client/contract/slots.ts";

function fakeResult(targetId: string): ChatHandoffResult {
  return {
    sessionId: targetId,
    handoff: {
      sourceThreadId: "src-1",
      sourceHarnessId: "codex",
      targetHarnessId: "codex",
      totalTurns: 3,
      boundaryTurnNumber: 3,
      includedTurnNumbers: [1, 2, 3],
      omittedTurnCount: 0,
      previewText: "preview",
      createdAt: "2026-12-28T00:00:00.000Z",
    },
  };
}

describe("canHandoffSessionFromSidebar", () => {
  it("allows active local root and delegated child sessions", () => {
    expect(
      canHandoffSessionFromSidebar({
        archived: false,
        hasHandoff: true,
        session: { id: "s1", origin: "delegated" },
      }),
    ).toBe(true);
  });

  it("excludes unavailable, archived, blank, subagent, and remote sessions", () => {
    expect(
      canHandoffSessionFromSidebar({ archived: false, hasHandoff: false, session: { id: "s1" } }),
    ).toBe(false);
    expect(
      canHandoffSessionFromSidebar({ archived: true, hasHandoff: true, session: { id: "s1" } }),
    ).toBe(false);
    expect(
      canHandoffSessionFromSidebar({
        archived: false,
        hasHandoff: true,
        session: { id: "s1", blank: true },
      }),
    ).toBe(false);
    expect(
      canHandoffSessionFromSidebar({
        archived: false,
        hasHandoff: true,
        session: { id: "s1", origin: "subagent" },
      }),
    ).toBe(false);
    expect(
      canHandoffSessionFromSidebar({
        archived: false,
        hasHandoff: true,
        session: { id: "web-remote:peer-1:s1" },
      }),
    ).toBe(false);
    expect(
      canHandoffSessionFromSidebar({
        archived: false,
        hasHandoff: true,
        session: { id: "s1", projectionValues: { remoteHost: { hostId: "peer-1" } } },
      }),
    ).toBe(false);
  });
});

describe("executeChatHandoff", () => {
  it("continues in-place when the source session is currently shown in the main view", async () => {
    const requests: ChatHandoffRequest[] = [];
    const onHandoffCompleted = vi.fn();
    const continueSession = vi.fn(async () => {});
    const openSession = vi.fn();

    await executeChatHandoff({
      sourceSessionId: "src-1" as SessionId,
      input: { targetHarnessId: "codex", targetModel: "gpt-6.3-astra" },
      chatHandoff: {
        handoff: async (req) => {
          requests.push(req);
          return fakeResult("tgt-1");
        },
        onHandoffCompleted,
      },
      isMainSession: (id) => id === ("src-1" as SessionId),
      continueSession,
      openSession,
    });

    expect(requests).toEqual([
      { sessionId: "src-1", targetHarnessId: "codex", targetModel: "gpt-6.3-astra" },
    ]);
    expect(onHandoffCompleted).toHaveBeenCalledTimes(1);
    expect(continueSession).toHaveBeenCalledWith("src-1", "tgt-1");
    expect(openSession).not.toHaveBeenCalled();
  });

  it("opens the target session directly when triggered on a cold sidebar session", async () => {
    const continueSession = vi.fn(async () => {});
    const openSession = vi.fn();

    await executeChatHandoff({
      sourceSessionId: "src-cold" as SessionId,
      input: { targetHarnessId: "claude-code" },
      chatHandoff: {
        handoff: async () => fakeResult("tgt-cold"),
      },
      isMainSession: () => false,
      continueSession,
      openSession,
    });

    expect(continueSession).not.toHaveBeenCalled();
    expect(openSession).toHaveBeenCalledWith("tgt-cold");
  });
});
