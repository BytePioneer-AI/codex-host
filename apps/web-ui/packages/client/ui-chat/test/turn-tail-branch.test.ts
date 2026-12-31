import { describe, expect, it } from "vitest";
import type { ConversationNodeContext } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type {
  FinalAssistantChatData,
  TurnTailChatData,
} from "../src/client/contract/chat-nodes.ts";
import {
  resolveTurnTailActions,
  turnTailDefinition,
} from "../src/client/conversation-nodes/turn-tail.ts";

function buildTailContext(options: {
  turn: number;
  endReason: { kind: string; [key: string]: unknown };
  withAssistantText?: boolean;
  withTrailingTool?: boolean;
}) {
  const { turn, endReason, withAssistantText = true, withTrailingTool = false } = options;
  const finalAssistant: FinalAssistantChatData | undefined = withAssistantText
    ? ({
        step: 1,
        blocks: [{ kind: "text", text: "Done checking the workspace." }],
        finalNode: { seq: 12, messageId: `msg-${turn}` },
      } as unknown as FinalAssistantChatData)
    : undefined;

  const stepData = new Map<string, unknown>();
  if (finalAssistant !== undefined) {
    stepData.set("assistant-step", finalAssistant);
  }

  const location = {
    kind: "turn" as const,
    turn: {
      turn,
      status: "closed" as const,
      steps: [{ step: 1, data: stepData }],
      data: new Map<string, unknown>(),
    },
  };

  const startMatch = {
    location,
    event: { type: "turn/start", seq: 10, time: 1000, data: { turn } },
  };
  const endMatch = {
    location,
    event: {
      type: "turn/end",
      seq: withTrailingTool ? 20 : 15,
      time: 2000,
      data: { turn, reason: endReason },
    },
  };

  const matches: Array<{ location: typeof location; event: Record<string, unknown> }> = [
    startMatch,
  ];
  if (withTrailingTool) {
    matches.push({
      location,
      event: { type: "tool/call", seq: 16, time: 1500, data: { turn } },
    });
    matches.push({
      location,
      event: {
        type: "tool/result",
        seq: 18,
        time: 1800,
        surfaceOp: "append",
        data: { turn },
      },
    });
  }
  matches.push(endMatch);

  return {
    id: String(turn),
    state: { turn, end: endMatch },
    start: startMatch,
    matches,
  } as unknown as ConversationNodeContext<{ readonly turn: number; readonly end?: unknown }>;
}

describe("turnTailDefinition branch availability", () => {
  it("keeps branching enabled on a completed turn even when tool calls follow assistant prose", () => {
    const built = turnTailDefinition.buildLocationData?.(
      buildTailContext({
        turn: 2,
        endReason: { kind: "completed" },
        withAssistantText: true,
        withTrailingTool: true,
      }),
      "turn",
    );
    const value = built?.value as TurnTailChatData | undefined;
    expect(value?.branchUnavailable).toBe(false);
    expect(value?.seq).toBe(20);
    expect(value?.closing?.finalNode.messageId).toBe("msg-2");
  });

  it("keeps branching enabled on a completed tool-only turn with no closing prose", () => {
    const built = turnTailDefinition.buildLocationData?.(
      buildTailContext({
        turn: 3,
        endReason: { kind: "completed" },
        withAssistantText: false,
        withTrailingTool: true,
      }),
      "turn",
    );
    const value = built?.value as TurnTailChatData | undefined;
    expect(value?.branchUnavailable).toBe(false);
    expect(value?.closing).toBeNull();
  });

  it("keeps branching enabled for unknown and max-tokens turn end reasons", () => {
    for (const kind of ["unknown", "max-tokens"]) {
      const built = turnTailDefinition.buildLocationData?.(
        buildTailContext({ turn: 4, endReason: { kind } }),
        "turn",
      );
      expect((built?.value as TurnTailChatData | undefined)?.branchUnavailable).toBe(false);
    }
  });

  it("marks error, aborted, and interrupted turns as branchUnavailable", () => {
    for (const endReason of [
      { kind: "error", error: { message: "boom", code: "UNKNOWN" } },
      { kind: "aborted", reason: "user" },
      { kind: "interrupted" },
    ]) {
      const built = turnTailDefinition.buildLocationData?.(
        buildTailContext({ turn: 5, endReason }),
        "turn",
      );
      expect((built?.value as TurnTailChatData | undefined)?.branchUnavailable).toBe(true);
    }
  });
});

describe("resolveTurnTailActions handoff availability on stopped/failed turns", () => {
  it("shows, always-reveals, and enables handoff on the latest stopped/failed turn with closing === null", () => {
    expect(
      resolveTurnTailActions({
        closingPresent: false,
        branchUnavailable: true,
        canFork: true,
        canHandoff: true,
        isLatestTurnTail: true,
        hasAlwaysVisibleCompletedReply: false,
        hasLaterChatNode: false,
        historyReady: true,
      }),
    ).toEqual({
      showActions: true,
      alwaysReveal: true,
      handoffUnavailable: false,
    });
  });

  it("keeps hover reveal on earlier failed turns and hides empty action bar when handoff is disabled", () => {
    expect(
      resolveTurnTailActions({
        closingPresent: false,
        branchUnavailable: true,
        canFork: true,
        canHandoff: true,
        isLatestTurnTail: false,
        hasAlwaysVisibleCompletedReply: false,
        hasLaterChatNode: false,
        historyReady: true,
      }),
    ).toEqual({
      showActions: true,
      alwaysReveal: false,
      handoffUnavailable: false,
    });

    expect(
      resolveTurnTailActions({
        closingPresent: false,
        branchUnavailable: true,
        canFork: true,
        canHandoff: false,
        isLatestTurnTail: true,
        hasAlwaysVisibleCompletedReply: false,
        hasLaterChatNode: false,
        historyReady: true,
      }),
    ).toEqual({
      showActions: false,
      alwaysReveal: false,
      handoffUnavailable: false,
    });
  });

  it("marks handoff unavailable when history is not ready or a later chat node follows", () => {
    expect(
      resolveTurnTailActions({
        closingPresent: true,
        branchUnavailable: true,
        canFork: false,
        canHandoff: true,
        isLatestTurnTail: true,
        hasAlwaysVisibleCompletedReply: false,
        hasLaterChatNode: true,
        historyReady: true,
      }),
    ).toEqual({
      showActions: true,
      alwaysReveal: false,
      handoffUnavailable: true,
    });

    expect(
      resolveTurnTailActions({
        closingPresent: false,
        branchUnavailable: true,
        canFork: false,
        canHandoff: true,
        isLatestTurnTail: true,
        hasAlwaysVisibleCompletedReply: false,
        hasLaterChatNode: false,
        historyReady: false,
      }),
    ).toEqual({
      showActions: true,
      alwaysReveal: true,
      handoffUnavailable: true,
    });
  });
});
