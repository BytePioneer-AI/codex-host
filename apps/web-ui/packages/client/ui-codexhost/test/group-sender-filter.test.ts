import { describe, expect, it } from "vitest";
import type { GroupMember, GroupMessage, GroupRoom } from "@codexhost/shared-contracts";
import {
  buildGroupSenderFilterOptions,
  clearSenderFilter,
  EMPTY_SENDER_FILTER,
  filterGroupLiveEntries,
  filterGroupMessages,
  formatSelectedSenderLabels,
  matchesSenderFilter,
  serializeSenderFilterKey,
  toggleSenderFilter,
  USER_SENDER_FILTER_ID,
} from "../src/client/groups/sender-filter.ts";

function makeMember(
  memberId: string,
  displayName: string,
  overrides: Partial<GroupMember> = {},
): GroupMember {
  return {
    memberId,
    threadId: `thread-${memberId}`,
    handle: memberId.replace(/[^a-z0-9_-]/giu, "-").toLowerCase(),
    displayName,
    harnessId: "codex",
    status: "active",
    joinedAtSeq: 0,
    lastDeliveredSeq: 0,
    lastRosterVersion: 1,
    lastMemoryVersion: 0,
    createdAt: "2026-06-01T10:00:00.000Z",
    ...overrides,
  };
}

function makeRoom(members: GroupMember[]): GroupRoom {
  return {
    roomId: "11111111-1111-4111-8111-111111111111",
    title: "Architecture Sync",
    defaultCwd: "/workspace/demo",
    unmentionedPolicy: "none",
    allowAgentMentions: true,
    maxAgentHops: 4,
    memoryVersion: 0,
    humanEpoch: 0,
    relayPaused: false,
    pinned: false,
    createdAt: "2026-06-01T10:00:00.000Z",
    updatedAt: "2026-06-01T10:00:00.000Z",
    members,
  };
}

function makeMessage(seq: number, overrides: Partial<GroupMessage>): GroupMessage {
  return {
    roomId: "11111111-1111-4111-8111-111111111111",
    seq,
    messageId: `msg-${String(seq)}`,
    senderType: "user",
    content: `Message ${String(seq)}`,
    mentionedMemberIds: [],
    hopCount: 0,
    createdAt: "2026-06-01T10:00:00.000Z",
    ...overrides,
  };
}

const ALICE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BOB_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CAROL_REMOVED_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const DAVE_REMOVED_SILENT_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const ORPHAN_REMOVED_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

describe("group sender filter", () => {
  const alice = makeMember(ALICE_ID, "Alice");
  const bob = makeMember(BOB_ID, "Bob", { status: "muted" });
  const carolRemoved = makeMember(CAROL_REMOVED_ID, "Carol", { status: "removed" });
  const daveRemovedSilent = makeMember(DAVE_REMOVED_SILENT_ID, "Dave", { status: "removed" });
  const room = makeRoom([alice, bob, carolRemoved, daveRemovedSilent]);

  const messages: readonly GroupMessage[] = [
    makeMessage(1, { senderType: "system", content: "Alice joined" }),
    makeMessage(2, { senderType: "user", content: "Please review this" }),
    makeMessage(3, {
      senderType: "agent",
      senderMemberId: ALICE_ID,
      senderName: "Alice",
      senderThreadId: "thread-alice-old",
      content: "Initial review",
    }),
    makeMessage(4, {
      senderType: "agent",
      senderMemberId: CAROL_REMOVED_ID,
      senderName: "Carol",
      senderThreadId: "thread-carol",
      content: "Adding security notes",
    }),
    makeMessage(5, {
      senderType: "agent",
      senderMemberId: BOB_ID,
      senderName: "Bob",
      senderThreadId: "thread-bob",
      content: "Looks good",
    }),
    makeMessage(6, {
      senderType: "system",
      content: "Automatic relay reached the 4-hop limit. Waiting for human input.",
    }),
  ];

  it("keeps all messages including system when no filter is active", () => {
    expect(filterGroupMessages(messages, EMPTY_SENDER_FILTER)).toBe(messages);
    expect(matchesSenderFilter(messages[0]!, EMPTY_SENDER_FILTER)).toBe(true);
  });

  it("supports single-selecting user or a specific member while hiding system messages", () => {
    const onlyUser = toggleSenderFilter(EMPTY_SENDER_FILTER, USER_SENDER_FILTER_ID);
    expect(filterGroupMessages(messages, onlyUser).map((m) => m.seq)).toEqual([2]);

    const onlyAlice = toggleSenderFilter(EMPTY_SENDER_FILTER, ALICE_ID);
    expect(filterGroupMessages(messages, onlyAlice).map((m) => m.seq)).toEqual([3]);

    const onlyCarol = toggleSenderFilter(EMPTY_SENDER_FILTER, CAROL_REMOVED_ID);
    expect(filterGroupMessages(messages, onlyCarol).map((m) => m.seq)).toEqual([4]);
  });

  it("supports multi-selecting user + members and toggling back to all", () => {
    let selected = toggleSenderFilter(EMPTY_SENDER_FILTER, USER_SENDER_FILTER_ID);
    selected = toggleSenderFilter(selected, ALICE_ID);
    expect(filterGroupMessages(messages, selected).map((m) => m.seq)).toEqual([2, 3]);

    selected = toggleSenderFilter(selected, BOB_ID);
    expect(filterGroupMessages(messages, selected).map((m) => m.seq)).toEqual([2, 3, 5]);

    // Toggling one off leaves the rest active; toggling all off returns to unfiltered.
    selected = toggleSenderFilter(selected, ALICE_ID);
    expect(filterGroupMessages(messages, selected).map((m) => m.seq)).toEqual([2, 5]);

    selected = toggleSenderFilter(selected, USER_SENDER_FILTER_ID);
    selected = toggleSenderFilter(selected, BOB_ID);
    expect(selected.size).toBe(0);
    expect(filterGroupMessages(messages, selected)).toBe(messages);

    const reset = clearSenderFilter();
    expect(reset.size).toBe(0);
  });

  it("keeps matching a member across rebindMember (threadId change) by senderMemberId", () => {
    const reboundMessages: readonly GroupMessage[] = [
      makeMessage(1, {
        senderType: "agent",
        senderMemberId: ALICE_ID,
        senderName: "Alice",
        senderThreadId: "thread-before-handoff",
        content: "Before handoff",
      }),
      makeMessage(2, {
        senderType: "agent",
        senderMemberId: ALICE_ID,
        senderName: "Alice (Claude)",
        senderThreadId: "thread-after-handoff",
        content: "After handoff",
      }),
      makeMessage(3, {
        senderType: "agent",
        senderMemberId: BOB_ID,
        senderName: "Bob",
        senderThreadId: "thread-bob",
        content: "Other member",
      }),
    ];

    const selected = toggleSenderFilter(EMPTY_SENDER_FILTER, ALICE_ID);
    expect(filterGroupMessages(reboundMessages, selected).map((m) => m.seq)).toEqual([1, 2]);
  });

  it("extracts You, visible members, and only removed members who have spoken in loaded messages", () => {
    const withOrphan = [
      ...messages,
      makeMessage(7, {
        senderType: "agent",
        senderMemberId: ORPHAN_REMOVED_ID,
        senderName: "Legacy Bot",
        content: "Old history",
      }),
    ];

    const options = buildGroupSenderFilterOptions({
      room,
      messages: withOrphan,
      youLabel: "You",
    });

    expect(
      options.map((o) => ({
        id: o.id,
        kind: o.kind,
        label: o.label,
        removed: o.removed,
        muted: o.muted,
      })),
    ).toEqual([
      { id: USER_SENDER_FILTER_ID, kind: "user", label: "You", removed: false, muted: false },
      { id: ALICE_ID, kind: "member", label: "Alice", removed: false, muted: false },
      { id: BOB_ID, kind: "member", label: "Bob", removed: false, muted: true },
      { id: CAROL_REMOVED_ID, kind: "member", label: "Carol", removed: true, muted: false },
      { id: ORPHAN_REMOVED_ID, kind: "member", label: "Legacy Bot", removed: true, muted: false },
    ]);
  });

  it("retains a currently selected removed member option even if they have no loaded messages", () => {
    const selected = new Set([DAVE_REMOVED_SILENT_ID]);
    const options = buildGroupSenderFilterOptions({
      room,
      messages,
      youLabel: "我",
      selectedIds: selected,
    });
    expect(options.some((o) => o.id === DAVE_REMOVED_SILENT_ID && o.removed)).toBe(true);
    expect(formatSelectedSenderLabels(options, selected, "、", room.members)).toBe("Dave");
  });

  it("filters live entries by selected memberIds and hides all live cards when only You is selected", () => {
    const liveEntries = [
      { member: alice, label: "alice-live" },
      { member: bob, label: "bob-live" },
    ];

    expect(filterGroupLiveEntries(liveEntries, EMPTY_SENDER_FILTER)).toBe(liveEntries);
    expect(filterGroupLiveEntries(liveEntries, new Set([USER_SENDER_FILTER_ID]))).toEqual([]);
    expect(filterGroupLiveEntries(liveEntries, new Set([USER_SENDER_FILTER_ID, BOB_ID]))).toEqual([
      { member: bob, label: "bob-live" },
    ]);
  });

  it("formats selected labels in option order and produces order-independent filter keys", () => {
    const options = buildGroupSenderFilterOptions({
      room,
      messages,
      youLabel: "我",
    });
    const selectedAB = new Set([BOB_ID, USER_SENDER_FILTER_ID, ALICE_ID]);
    const selectedBA = new Set([ALICE_ID, BOB_ID, USER_SENDER_FILTER_ID]);

    expect(formatSelectedSenderLabels(options, selectedAB, "、")).toBe("我、Alice、Bob");
    expect(serializeSenderFilterKey(selectedAB)).toBe(serializeSenderFilterKey(selectedBA));
    expect(serializeSenderFilterKey(EMPTY_SENDER_FILTER)).toBe("");
  });
});
