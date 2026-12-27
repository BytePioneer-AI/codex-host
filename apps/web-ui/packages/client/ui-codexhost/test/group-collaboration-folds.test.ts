import type { GroupMember, GroupMessage, GroupRoom } from "@codexhost/shared-contracts";
import { Virtualizer } from "@tanstack/react-virtual";
import { describe, expect, it } from "vitest";
import {
  collaborationFoldRowKey,
  CollaborationFoldUiState,
  collectVisiblePendingTriggerIds,
  collectVisibleUnfoldedIds,
  expandHiddenFoldForSeq,
  foldCollaboration,
  foldingLeaderId,
  foldSenderNames,
  observeUserTimelineScroll,
  readTopInViewAnchor,
  resolveHiddenSavedFoldAnchorId,
  resolveNewlyFoldedVisibleIds,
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

    // Replies whose trigger sits outside the loaded window stay protected so loading older
    // agent triggers later does not collapse the message the user was reading.
    const partialWindow = [
      agent(82, "amy", { triggerSeq: 70 }),
      agent(83, "bob", { triggerSeq: 70 }),
    ];
    const partialBySeq = new Map(partialWindow.map((msg) => [msg.seq, msg]));
    const pendingAnchor = resolveHiddenSavedFoldAnchorId(
      { followingTail: false, anchorKey: "m83", anchorSeq: 83 },
      partialWindow,
      "lead",
      partialBySeq,
    );
    expect(pendingAnchor).toBe("m83");
    const hydrated = [agent(70, "lead", { mentionedMemberIds: ["amy", "bob"] }), ...partialWindow];
    expect(fold(hydrated, [pendingAnchor!]).seqs).toEqual([70, 82, 83]);

    const uiState = new CollaborationFoldUiState(2);
    uiState.setExpanded("room-a", new Set(["m2", "m3"]));
    uiState.markResumeFollow("room-a", ["m2", "m3"]);
    uiState.setExpanded("room-b", new Set(["m9"]));
    uiState.markResumeFollow("room-b", ["m9"]);
    // Touching room-a refreshes its LRU position before room-c evicts room-b (and its follow mark).
    uiState.setExpanded("room-a", new Set(["m2", "m3"]));
    uiState.setExpanded("room-c", new Set(["m12"]));
    expect(uiState.hasExpanded("room-b")).toBe(false);
    expect(uiState.hasResumeFollow("room-b")).toBe(false);
    expect(uiState.getExpanded("room-a")?.has("m3")).toBe(true);
    expect(uiState.getExpanded("room-c")?.has("m12")).toBe(true);

    // Non-matching folds do not consume the tail-return mark, and clearing supersedes it cleanly.
    expect(uiState.consumeResumeFollow("room-a", ["m99"])).toBe(false);
    expect(uiState.hasResumeFollow("room-a")).toBe(true);
    expect(uiState.consumeResumeFollow("room-a", ["m2", "m3"])).toBe(true);
    expect(uiState.hasResumeFollow("room-a")).toBe(false);
    uiState.markResumeFollow("room-c", ["m12"]);
    uiState.clearResumeFollow("room-c");
    expect(uiState.consumeResumeFollow("room-c", ["m12"])).toBe(false);

    // Merging a restored anchor preserves existing expansions and handles an existing empty cache.
    uiState.setExpanded("room-c", new Set());
    expect(uiState.mergeExpanded("room-c", "m3")).toBe(true);
    expect(uiState.mergeExpanded("room-c", "m3")).toBe(false);
    expect(uiState.mergeExpanded("room-c", "m9")).toBe(true);
    expect([...(uiState.getExpanded("room-c") ?? [])]).toEqual(["m3", "m9"]);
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

  it("clears tail-return on real user scroll (including Tab) while ignoring zoom and programmatic scroll", () => {
    const withObserver = (
      run: (ctx: {
        scrollEl: EventTarget;
        fakeWindow: EventTarget;
        editableTarget: EventTarget;
        detach: () => void;
        cleared: () => number;
      }) => void,
    ) => {
      const scrollEl = new EventTarget();
      const fakeWindow = new EventTarget();
      const editableTarget = new EventTarget();
      const prevWindow = globalThis.window;
      Object.defineProperty(globalThis, "window", {
        value: fakeWindow,
        configurable: true,
        writable: true,
      });
      let clearedCount = 0;
      const detach = observeUserTimelineScroll(
        scrollEl as unknown as HTMLElement,
        (target) => target === editableTarget,
        () => {
          clearedCount += 1;
        },
      );
      try {
        run({ scrollEl, fakeWindow, editableTarget, detach, cleared: () => clearedCount });
      } finally {
        detach();
        Object.defineProperty(globalThis, "window", {
          value: prevWindow,
          configurable: true,
          writable: true,
        });
      }
    };

    // Programmatic scroll and Ctrl+wheel browser zoom do not arm user scroll intent.
    withObserver(({ scrollEl, cleared }) => {
      scrollEl.dispatchEvent(new Event("scroll"));
      expect(cleared()).toBe(0);

      const zoomWheel = new Event("wheel");
      Object.assign(zoomWheel, { deltaY: -120, ctrlKey: true });
      scrollEl.dispatchEvent(zoomWheel);
      scrollEl.dispatchEvent(new Event("scroll"));
      expect(cleared()).toBe(0);
    });

    // Tab without an actual scroll does not clear, while Tab causing scroll (even from an editor) does.
    withObserver(({ scrollEl, fakeWindow, editableTarget, cleared }) => {
      const tabFromEditor = new Event("keydown");
      Object.assign(tabFromEditor, { key: "Tab" });
      Object.defineProperty(tabFromEditor, "target", { value: editableTarget });
      fakeWindow.dispatchEvent(tabFromEditor);
      expect(cleared()).toBe(0);
      scrollEl.dispatchEvent(new Event("scroll"));
      expect(cleared()).toBe(1);
    });

    // Regular wheel scroll clears the mark on a fresh observer, and detach cleans up listeners.
    withObserver(({ scrollEl, detach, cleared }) => {
      const userWheel = new Event("wheel");
      Object.assign(userWheel, { deltaY: -120, ctrlKey: false });
      scrollEl.dispatchEvent(userWheel);
      scrollEl.dispatchEvent(new Event("scroll"));
      expect(cleared()).toBe(1);

      detach();
      scrollEl.dispatchEvent(userWheel);
      scrollEl.dispatchEvent(new Event("scroll"));
      expect(cleared()).toBe(1);
    });
  });

  it("protects in-view pending-trigger replies when loading earlier history reclassifies them into a fold", () => {
    const initialWindow = [
      agent(82, "amy", { triggerSeq: 70 }),
      agent(83, "bob", { triggerSeq: 70 }),
      agent(84, "lead", { triggerSeq: 83 }),
    ];
    const initialBySeq = new Map(initialWindow.map((m) => [m.seq, m]));
    const initialFolds = foldCollaboration(initialWindow, "lead", initialBySeq, new Set());
    const pendingVisible = collectVisiblePendingTriggerIds(
      initialFolds.rows,
      initialFolds.foldByRowId,
      "lead",
      initialBySeq,
    );
    expect([...pendingVisible]).toEqual(["m82", "m83"]);

    // Prepending older history brings in leader message 70, reclassifying 82 & 83 as a fold.
    const withEarlier = [
      agent(70, "lead", { mentionedMemberIds: ["amy", "bob"] }),
      ...initialWindow,
    ];
    const withEarlierBySeq = new Map(withEarlier.map((m) => [m.seq, m]));
    const protectedIds = resolveNewlyFoldedVisibleIds(
      ["m83"],
      withEarlier,
      "lead",
      withEarlierBySeq,
      new Set(),
    );
    expect(protectedIds).toEqual(["m83"]);

    const keptOpen = foldCollaboration(
      withEarlier,
      "lead",
      withEarlierBySeq,
      new Set(protectedIds),
    );
    expect(keptOpen.rows.map((m) => m.seq)).toEqual([70, 82, 83, 84]);
    expect(keptOpen.foldByRowId.get("m70")?.expanded).toBe(true);

    // Filter mode (no folding leader) returns no protection entries.
    expect(
      resolveNewlyFoldedVisibleIds(["m83"], withEarlier, undefined, withEarlierBySeq, new Set()),
    ).toEqual([]);
  });

  it("protects in-view unfolded messages (including newly collapsed fold leaders) when lightweight mode turns on or leader changes", () => {
    const bySeq = new Map(TEAMWORK.map((m) => [m.seq, m]));
    const plain = foldCollaboration(TEAMWORK, undefined, bySeq, new Set());
    const unfoldedPlain = collectVisibleUnfoldedIds(plain.rows, plain.foldByRowId);
    expect([...unfoldedPlain]).toEqual(["m1", "m2", "m3", "m4", "m5"]);

    // Reading the first message of a newly collapsed fold (m2) or an interior message (m3) keeps its body visible.
    const protectedLead = resolveNewlyFoldedVisibleIds(["m2"], TEAMWORK, "lead", bySeq, new Set());
    expect(protectedLead).toEqual(["m2"]);
    expect(fold(TEAMWORK, [...protectedLead]).seqs).toEqual([1, 2, 3, 4, 5]);

    const protectedInterior = resolveNewlyFoldedVisibleIds(
      ["m2", "m3"],
      TEAMWORK,
      "lead",
      bySeq,
      new Set(),
    );
    expect(protectedInterior).toEqual(["m2", "m3"]);

    // Viewing only foreground messages (m1, m5) does not force-open the fold.
    expect(resolveNewlyFoldedVisibleIds(["m1", "m5"], TEAMWORK, "lead", bySeq, new Set())).toEqual(
      [],
    );

    // Previously collapsed summary rows are excluded from unfolded candidates when switching leaders.
    const underLead = foldCollaboration(TEAMWORK, "lead", bySeq, new Set());
    const unfoldedUnderLead = collectVisibleUnfoldedIds(underLead.rows, underLead.foldByRowId);
    expect([...unfoldedUnderLead]).toEqual(["m1", "m5"]);
    expect(
      resolveNewlyFoldedVisibleIds([...unfoldedUnderLead], TEAMWORK, "lead", bySeq, new Set()),
    ).toEqual([]);

    // Switching the folding leader protects a previously foreground message (m3, m4) that becomes folded.
    const leaderSwap = [
      user(1),
      agent(2, "leadB", { mentionedMemberIds: ["lead"], triggerSeq: 1 }),
      agent(3, "lead", { triggerSeq: 2 }),
      agent(4, "amy", { triggerSeq: 3 }),
      agent(5, "leadB", { triggerSeq: 4 }),
    ];
    const swapBySeq = new Map(leaderSwap.map((m) => [m.seq, m]));
    expect(
      resolveNewlyFoldedVisibleIds(["m3", "m4"], leaderSwap, "leadB", swapBySeq, new Set()),
    ).toEqual(["m3", "m4"]);

    // Capturing the topmost messageId anchor preserves reading offset across row-key transitions.
    const fakeScrollEl = { scrollTop: 265 } as unknown as HTMLElement;
    const fakeVirtualizer = {
      getVirtualItems: () => [],
      getMeasurements: () => [
        { index: 0, start: 0, end: 120 },
        { index: 1, start: 120, end: 240 },
        { index: 2, start: 240, end: 360 },
      ],
    };
    expect(readTopInViewAnchor(TEAMWORK, fakeScrollEl, fakeVirtualizer)).toEqual({
      messageId: "m3",
      offsetInRow: 25,
    });
    expect(readTopInViewAnchor(TEAMWORK, null, fakeVirtualizer)).toBeNull();
  });

  it("expands a collapsed fold for programmatic reveal (find bar or annotation jump) and clears tail-return", () => {
    const bySeq = new Map(TEAMWORK.map((m) => [m.seq, m]));
    const state = new CollaborationFoldUiState();
    state.markResumeFollow("room-a", ["m99"]);
    const collapsed = foldCollaboration(TEAMWORK, "lead", bySeq, new Set());

    // Foreground message (m5) needs no fold expansion and leaves resumeFollow untouched.
    expect(expandHiddenFoldForSeq(state, "room-a", collapsed.foldBySeq, 5)).toEqual({
      expandedFold: false,
      stateChanged: false,
    });
    expect(state.hasResumeFollow("room-a")).toBe(true);

    // Jumping to a folded interior message (m3) expands all members of that fold and clears resumeFollow.
    expect(expandHiddenFoldForSeq(state, "room-a", collapsed.foldBySeq, 3)).toEqual({
      expandedFold: true,
      stateChanged: true,
    });
    expect(state.hasResumeFollow("room-a")).toBe(false);
    expect([...(state.getExpanded("room-a") ?? [])]).toEqual(["m2", "m3", "m4"]);

    // Repeating before the next React commit stays idempotent without flipping the fold closed.
    expect(expandHiddenFoldForSeq(state, "room-a", collapsed.foldBySeq, 3)).toEqual({
      expandedFold: true,
      stateChanged: false,
    });

    // Once recomputed as expanded, subsequent reveals proceed straight to scroll without re-expanding.
    const expanded = foldCollaboration(
      TEAMWORK,
      "lead",
      bySeq,
      state.getExpanded("room-a") ?? new Set(),
    );
    expect(expanded.rows.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(expandHiddenFoldForSeq(state, "room-a", expanded.foldBySeq, 3)).toEqual({
      expandedFold: false,
      stateChanged: false,
    });
  });
});
