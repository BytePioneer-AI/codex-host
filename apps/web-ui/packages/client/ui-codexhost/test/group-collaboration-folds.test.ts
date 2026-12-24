import type { GroupMember, GroupMessage, GroupRoom } from "@codexhost/shared-contracts";
import { Virtualizer } from "@tanstack/react-virtual";
import { describe, expect, it } from "vitest";
import {
  collaborationFoldRowKey,
  CollaborationFoldUiState,
  foldCollaboration,
  foldingLeaderId,
  foldSenderNames,
  resolveHiddenSavedFoldAnchorId,
} from "../src/client/groups/collaboration-folds.ts";

const user = (seq: number, extra: Partial<GroupMessage> = {}) =>
  message(seq, { senderType: "user", ...extra });
const agent = (seq: number, senderMemberId: string, extra: Partial<GroupMessage> = {}) =>
  message(seq, { senderType: "agent", senderMemberId, senderName: senderMemberId, ...extra });

function message(seq: number, extra: Partial<GroupMessage>): GroupMessage {
  return {
    roomId: "room",
    messageId: `m${seq}`,
    seq,
    senderType: "agent",
    content: "",
    mentionedMemberIds: [],
    hopCount: 0,
    createdAt: "2026-12-24T00:00:00.000Z",
    ...extra,
  } as GroupMessage;
}

function fold(
  messages: GroupMessage[],
  expanded: string[] = [],
  leader: string | undefined = "lead",
) {
  const view = foldCollaboration(
    messages,
    leader,
    new Map(messages.map((msg) => [msg.seq, msg])),
    new Set(expanded),
  );
  return { ...view, seqs: view.rows.map((msg) => msg.seq) };
}

const TEAMWORK = [
  user(1),
  agent(2, "lead", { mentionedMemberIds: ["amy", "bob"], triggerSeq: 1 }),
  agent(3, "amy", { triggerSeq: 2 }),
  agent(4, "bob", { triggerSeq: 2 }),
  agent(5, "lead", { triggerSeq: 4 }),
];

describe("collaboration folds", () => {
  it("keeps the user and leader conversation and folds the teamwork between them", () => {
    const view = fold(TEAMWORK);
    expect(view.seqs).toEqual([1, 2, 5]);
    const row = view.foldByRowId.get("m2");
    expect(row?.messages.map((msg) => msg.seq)).toEqual([2, 3, 4]);
    expect(foldSenderNames(row!, (msg) => msg.senderName)).toEqual(["lead", "amy", "bob"]);
    expect(view.foldBySeq.get(4)).toBe(row);
  });

  it("stays open when messages join the fold at either end", () => {
    expect(fold(TEAMWORK, ["m3"]).seqs).toEqual([1, 2, 3, 4, 5]);
    expect(fold([agent(0, "amy"), ...TEAMWORK.slice(1)], ["m3"]).seqs).toEqual([0, 2, 3, 4, 5]);
  });

  it("never hides what a member says to the user, privately, or a system notice", () => {
    expect(
      fold([
        user(1, { mentionedMemberIds: ["amy"] }),
        agent(2, "amy", { triggerSeq: 1 }),
        agent(3, "bob", { visibleToMemberIds: ["bob"] }),
        message(4, { senderType: "system" }),
        agent(5, "lead", { mentionedMemberIds: ["lead"] }),
      ]).foldByRowId.size,
    ).toBe(0);
    // A trigger sitting outside the loaded 80-message window might be a user prompt; keep visible.
    expect(fold([agent(9, "amy", { triggerSeq: 1 })]).foldByRowId.size).toBe(0);
    // Without any triggerSeq, agent chatter still folds into collaboration.
    expect(fold([agent(9, "amy")]).foldByRowId.size).toBe(1);
    expect(fold([agent(9, "lead", { mentionAll: true })]).foldByRowId.size).toBe(1);
  });

  it("folds only in rooms that opted in and still have a leader", () => {
    const members = [{ memberId: "lead", status: "active" }] as GroupMember[];
    const room = { lightweightMode: true, leaderMemberId: "lead", members } as GroupRoom;
    expect(foldingLeaderId(room)).toBe("lead");
    expect(foldingLeaderId({ ...room, lightweightMode: undefined })).toBeUndefined();
    expect(foldingLeaderId({ ...room, leaderMemberId: undefined })).toBeUndefined();
    expect(
      foldingLeaderId({ ...room, members: [{ ...members[0]!, status: "removed" }] }),
    ).toBeUndefined();
    const plain = foldCollaboration(TEAMWORK, undefined, new Map(), new Set());
    expect(plain.rows).toBe(TEAMWORK);
  });

  it("restores only hidden saved reading anchors inside a fold and retains per-room expansions", () => {
    const bySeq = new Map(TEAMWORK.map((msg) => [msg.seq, msg]));
    expect(resolveHiddenSavedFoldAnchorId(undefined, TEAMWORK, "lead", bySeq)).toBeUndefined();
    expect(
      resolveHiddenSavedFoldAnchorId(
        { followingTail: true, anchorKey: "m3", anchorSeq: 3 },
        TEAMWORK,
        "lead",
        bySeq,
      ),
    ).toBeUndefined();
    // Collapsed header row (m2) and foreground messages (m1, m5) stay visible without opening folds.
    expect(
      resolveHiddenSavedFoldAnchorId(
        { followingTail: false, anchorKey: "m2", anchorSeq: 2 },
        TEAMWORK,
        "lead",
        bySeq,
      ),
    ).toBeUndefined();
    expect(
      resolveHiddenSavedFoldAnchorId(
        { followingTail: false, anchorKey: "m5", anchorSeq: 5 },
        TEAMWORK,
        "lead",
        bySeq,
      ),
    ).toBeUndefined();
    // Interior folded messages (m3, m4) must expand their fold to restore the reading position.
    expect(
      resolveHiddenSavedFoldAnchorId(
        { followingTail: false, anchorKey: "m3", anchorSeq: 3 },
        TEAMWORK,
        "lead",
        bySeq,
      ),
    ).toBe("m3");
    expect(
      resolveHiddenSavedFoldAnchorId(
        { followingTail: false, anchorSeq: 4 },
        TEAMWORK,
        "lead",
        bySeq,
      ),
    ).toBe("m4");
    expect(
      resolveHiddenSavedFoldAnchorId(
        { followingTail: false, anchorKey: "m3", anchorSeq: 3 },
        TEAMWORK,
        undefined,
        bySeq,
      ),
    ).toBeUndefined();

    const restoredAnchor = resolveHiddenSavedFoldAnchorId(
      { followingTail: false, anchorKey: "m3", anchorSeq: 3 },
      TEAMWORK,
      "lead",
      bySeq,
    );
    const view = fold(TEAMWORK, restoredAnchor === undefined ? [] : [restoredAnchor]);
    expect(view.seqs).toEqual([1, 2, 3, 4, 5]);

    const uiState = new CollaborationFoldUiState(2);
    uiState.setExpanded("room-a", new Set(["m2", "m3"]));
    uiState.setExpanded("room-b", new Set(["m9"]));
    // Touching room-a refreshes its LRU position before room-c evicts room-b.
    uiState.setExpanded("room-a", new Set(["m2", "m3"]));
    uiState.setExpanded("room-c", new Set(["m12"]));
    expect(uiState.hasExpanded("room-b")).toBe(false);
    expect(uiState.getExpanded("room-a")?.has("m3")).toBe(true);
    expect(uiState.getExpanded("room-c")?.has("m12")).toBe(true);

    // Per-room resume-follow flags stay isolated across room switches and honor LRU capacity.
    uiState.markResumeFollow("room-a");
    uiState.markResumeFollow("room-b");
    uiState.markResumeFollow("room-a");
    uiState.markResumeFollow("room-c");
    expect(uiState.hasResumeFollow("room-b")).toBe(false);
    expect(uiState.consumeResumeFollow("room-a")).toBe(true);
    expect(uiState.consumeResumeFollow("room-a")).toBe(false);
    expect(uiState.hasResumeFollow("room-c")).toBe(true);
  });

  it("uses representation-scoped virtualizer keys so collapsed rows ignore stale message heights", () => {
    const plain = foldCollaboration(TEAMWORK, undefined, new Map(), new Set());
    const collapsed = fold(TEAMWORK);
    const expanded = fold(TEAMWORK, ["m2"]);

    expect(collaborationFoldRowKey(TEAMWORK[1]!, plain.foldByRowId)).toBe("m2");
    expect(collaborationFoldRowKey(TEAMWORK[1]!, collapsed.foldByRowId)).toBe("m2#fold-collapsed");
    expect(collaborationFoldRowKey(TEAMWORK[1]!, collapsed.foldByRowId, true)).toBe(
      "m2#fold-collapsed-coarse",
    );
    expect(collaborationFoldRowKey(TEAMWORK[1]!, expanded.foldByRowId)).toBe("m2#fold-open");
    expect(collaborationFoldRowKey(TEAMWORK[0]!, collapsed.foldByRowId)).toBe("m1");

    const virtualizer = new Virtualizer({
      count: plain.rows.length,
      getScrollElement: () => null,
      getItemKey: (index) =>
        `room:${collaborationFoldRowKey(plain.rows[index]!, plain.foldByRowId)}`,
      estimateSize: () => 120,
      scrollToFn: () => {},
      observeElementRect: () => {},
      observeElementOffset: () => {},
    });
    // Simulate a previously measured off-screen message row height (400px).
    virtualizer.itemSizeCache.set("room:m2", 400);
    expect(virtualizer.getMeasurements()[1]?.size).toBe(400);

    // Switching to lightweight mode changes the row representation to a collapsed fold header.
    virtualizer.setOptions({
      ...virtualizer.options,
      count: collapsed.rows.length,
      getItemKey: (index) =>
        `room:${collaborationFoldRowKey(collapsed.rows[index]!, collapsed.foldByRowId)}`,
      estimateSize: (index) =>
        collapsed.foldByRowId.get(collapsed.rows[index]!.messageId)?.expanded === false ? 44 : 120,
    });
    expect(virtualizer.getMeasurements()[1]?.size).toBe(44);

    // Coarse-pointer devices reserve 64px (44px tap target + 20px row gap) for collapsed headers.
    virtualizer.setOptions({
      ...virtualizer.options,
      getItemKey: (index) =>
        `room:${collaborationFoldRowKey(collapsed.rows[index]!, collapsed.foldByRowId, true)}`,
      estimateSize: (index) =>
        collapsed.foldByRowId.get(collapsed.rows[index]!.messageId)?.expanded === false ? 64 : 120,
    });
    expect(virtualizer.getMeasurements()[1]?.size).toBe(64);

    // Turning lightweight mode off restores the plain key and its cached 400px measurement.
    virtualizer.setOptions({
      ...virtualizer.options,
      count: plain.rows.length,
      getItemKey: (index) =>
        `room:${collaborationFoldRowKey(plain.rows[index]!, plain.foldByRowId)}`,
      estimateSize: () => 120,
    });
    expect(virtualizer.getMeasurements()[1]?.size).toBe(400);
  });
});
