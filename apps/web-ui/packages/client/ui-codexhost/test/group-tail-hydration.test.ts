import { describe, expect, it } from "vitest";
import type { GroupMessage } from "@codexhost/shared-contracts";
import {
  computeGroupInitialWindow,
  computeGroupTailStartIndex,
  GROUP_ANCHOR_HYDRATION_AFTER,
  GROUP_ANCHOR_HYDRATION_BEFORE,
  GROUP_TAIL_HYDRATION_INITIAL_COUNT,
} from "../src/client/groups/tail-hydration.ts";

function makeMessages(count: number): GroupMessage[] {
  return Array.from({ length: count }, (_, idx) => ({
    roomId: "room-1",
    seq: idx + 1,
    messageId: `msg-${String(idx + 1)}`,
    senderType: "agent",
    senderMemberId: "m-1",
    senderName: "Agent",
    content: `Message ${String(idx + 1)}`,
    mentionedMemberIds: [],
    hopCount: 0,
    createdAt: "2026-06-01T10:00:00.000Z",
  }));
}

describe("group tail hydration window helpers", () => {
  it("mounts short rooms immediately and computes anchor-centered windows for saved mid-history positions", () => {
    expect(computeGroupTailStartIndex(10, { hasSavedNonTailScroll: false })).toBe(0);
    expect(
      computeGroupTailStartIndex(GROUP_TAIL_HYDRATION_INITIAL_COUNT, {
        hasSavedNonTailScroll: false,
      }),
    ).toBe(0);
    expect(computeGroupTailStartIndex(80, { hasSavedNonTailScroll: true })).toBe(0);
    expect(computeGroupTailStartIndex(80, { hasSavedNonTailScroll: false })).toBe(
      80 - GROUP_TAIL_HYDRATION_INITIAL_COUNT,
    );

    const msgs = makeMessages(100);
    expect(
      computeGroupInitialWindow(msgs, { hasSavedNonTailScroll: true, savedAnchorSeq: 50 }),
    ).toEqual({
      startIndex: 49 - GROUP_ANCHOR_HYDRATION_BEFORE,
      endIndex: 49 + GROUP_ANCHOR_HYDRATION_AFTER,
    });
    expect(
      computeGroupInitialWindow(msgs, { hasSavedNonTailScroll: true, savedAnchorSeq: 999 }),
    ).toEqual({ startIndex: 0, endIndex: null });
  });
});
