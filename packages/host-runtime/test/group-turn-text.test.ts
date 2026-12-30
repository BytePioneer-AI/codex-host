import type { HostTurnSnapshot } from "@codexhost/harness-adapter";
import { hostItemIdSchema, nativeTurnRefSchema } from "@codexhost/shared-contracts";
import { describe, expect, it } from "vitest";

import {
  groupSnapshotTurnFinal,
  groupTurnFinal,
  readExternalGroupFinalResult,
} from "../src/group-turn-text.js";

describe("groupTurnFinal post-steer selection", () => {
  it("prefers an unphased post-steer reply over an earlier pre-steer final_answer while keeping private steer isolation", () => {
    const steerText = "please pivot to option B";
    const wireItems = [
      { type: "userMessage", content: [{ type: "text", text: "start option A" }] },
      { type: "agentMessage", phase: "final_answer", text: "old answer A" },
      { type: "userMessage", content: [{ type: "text", text: steerText }] },
      { type: "agentMessage", text: "new answer B" },
    ];

    expect(groupTurnFinal(wireItems, [steerText])).toEqual({ text: "new answer B" });
    // Private 1:1 steer (not in groupSteers) must still be rejected.
    expect(groupTurnFinal(wireItems, [])).toEqual({});
  });

  it("handles multiple steers, post-steer [[NO_REPLY]], and empty/commentary-only post-steer fallback", () => {
    const steer1 = "try option B";
    const steer2 = "actually option C";
    const multiSteer = [
      { type: "userMessage", content: [{ type: "text", text: "start option A" }] },
      { type: "agentMessage", phase: "final_answer", text: "answer A" },
      { type: "userMessage", content: [{ type: "text", text: steer1 }] },
      { type: "agentMessage", phase: "final_answer", text: "answer B" },
      { type: "userMessage", content: [{ type: "text", text: steer2 }] },
      { type: "agentMessage", text: "answer C" },
    ];
    expect(groupTurnFinal(multiSteer, [steer1, steer2])).toEqual({ text: "answer C" });

    // Post-steer [[NO_REPLY]] suppresses the stale pre-steer final_answer.
    const noReplyAfterSteer = [
      { type: "userMessage", content: [{ type: "text", text: "start option A" }] },
      { type: "agentMessage", phase: "final_answer", text: "old answer A" },
      { type: "userMessage", content: [{ type: "text", text: steer1 }] },
      { type: "agentMessage", phase: "final_answer", text: "[[NO_REPLY]]" },
    ];
    expect(groupTurnFinal(noReplyAfterSteer, [steer1])).toEqual({ text: "[[NO_REPLY]]" });

    // Empty post-steer segment falls back cleanly to the earlier legitimate answer.
    const emptyAfterSteer = [
      { type: "userMessage", content: [{ type: "text", text: "start option A" }] },
      { type: "agentMessage", phase: "final_answer", text: "old answer A" },
      { type: "userMessage", content: [{ type: "text", text: steer1 }] },
    ];
    expect(groupTurnFinal(emptyAfterSteer, [steer1])).toEqual({ text: "old answer A" });

    // Commentary-only turns retain the post-steer commentary fallback when no primary answer exists.
    const commentaryOnly = [
      { type: "userMessage", content: [{ type: "text", text: "start option A" }] },
      { type: "agentMessage", phase: "commentary", text: "checking A" },
      { type: "userMessage", content: [{ type: "text", text: steer1 }] },
      { type: "agentMessage", phase: "commentary", text: "checking B" },
    ];
    expect(groupTurnFinal(commentaryOnly, [steer1])).toEqual({ commentaryFallback: "checking B" });
  });

  it("applies identical post-steer precedence to HostTurnSnapshot extraction and readExternalGroupFinalResult", async () => {
    const steerText = "please pivot to option B";
    const turnRef = nativeTurnRefSchema.parse({
      harnessId: "antigravity",
      nativeSessionId: "sess-1",
      formatVersion: 1,
      nativeTurnKey: "turn-1",
    });
    const snapshotTurn: HostTurnSnapshot = {
      nativeTurnRef: turnRef,
      input: [{ type: "text", text: "start option A" }],
      outcome: { status: "succeeded" },
      items: [
        {
          item: {
            type: "agentMessage",
            itemId: hostItemIdSchema.parse("i1"),
            phase: "final_answer",
            text: "old snapshot answer A",
          },
          outcome: { status: "succeeded" },
        },
        {
          item: {
            type: "userMessage",
            itemId: hostItemIdSchema.parse("i2"),
            input: [{ type: "text", text: steerText }],
          },
          outcome: { status: "succeeded" },
        },
        {
          item: {
            type: "agentMessage",
            itemId: hostItemIdSchema.parse("i3"),
            text: "new snapshot answer B",
          },
          outcome: { status: "succeeded" },
        },
      ],
    };

    expect(groupSnapshotTurnFinal(snapshotTurn, [steerText])).toEqual({
      text: "new snapshot answer B",
    });
    expect(groupSnapshotTurnFinal(snapshotTurn, [])).toEqual({});
    expect(
      await readExternalGroupFinalResult({
        turn: { status: "completed", items: [] },
        steered: true,
        groupSteers: [steerText],
        nativeTurnRef: turnRef,
        readSnapshot: async () => ({ ok: true, value: { turns: [snapshotTurn] } }),
      }),
    ).toEqual({ text: "new snapshot answer B" });
  });
});
