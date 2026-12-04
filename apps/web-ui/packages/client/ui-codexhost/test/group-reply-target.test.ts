import { describe, expect, it } from "vitest";
import {
  GROUP_MEMBER_MENTION_ALL_TARGET,
  type GroupMember,
  type GroupUnmentionedPolicy,
} from "@codexhost/shared-contracts";
import {
  appendMentionToDraftTail,
  resolveGroupReplyTarget,
  type MentionDraft,
  type ReplyTargetRoomSlice,
} from "../src/client/groups/reply-target.ts";

function makeMember(id: string, overrides: Partial<GroupMember> = {}): GroupMember {
  return {
    memberId: id,
    threadId: `thread-${id}`,
    handle: id,
    displayName: overrides.displayName ?? id,
    harnessId: "codex",
    status: "active",
    joinedAtSeq: 0,
    lastDeliveredSeq: 0,
    lastRosterVersion: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeRoom(
  members: readonly GroupMember[],
  unmentionedPolicy: GroupUnmentionedPolicy = "none",
  lastSpeakerMemberId?: string,
): ReplyTargetRoomSlice {
  return {
    members: [...members],
    unmentionedPolicy,
    ...(lastSpeakerMemberId === undefined ? {} : { lastSpeakerMemberId }),
  };
}

const emptyDraft: MentionDraft = { text: "hello team", spans: [] };

describe("resolveGroupReplyTarget", () => {
  const alice = makeMember("alice", { handle: "alice", displayName: "Alice" });
  const bob = makeMember("bob", { handle: "bob-dev", displayName: "架构师 Bob" });
  const muted = makeMember("muted", { handle: "muted", displayName: "Muted Bot", status: "muted" });
  const removed = makeMember("removed", {
    handle: "removed",
    displayName: "Removed Bot",
    status: "removed",
  });
  const members = [alice, bob, muted, removed];

  it("resolves room default policy including real last speaker name and missing/muted fallback", () => {
    const withSpeaker = resolveGroupReplyTarget({
      room: makeRoom(members, "last_speaker", alice.memberId),
      draft: emptyDraft,
      override: null,
    });
    expect(withSpeaker.effective).toEqual({
      kind: "members",
      source: "default",
      members: [alice],
    });
    expect(withSpeaker.sendRouting).toEqual({});

    const noSpeaker = resolveGroupReplyTarget({
      room: makeRoom(members, "last_speaker"),
      draft: emptyDraft,
      override: null,
    });
    expect(noSpeaker.effective).toEqual({
      kind: "none",
      source: "default",
      members: [],
      reason: "no_last_speaker",
    });

    const mutedSpeaker = resolveGroupReplyTarget({
      room: makeRoom(members, "last_speaker", muted.memberId),
      draft: emptyDraft,
      override: null,
    });
    expect(mutedSpeaker.effective).toEqual({
      kind: "none",
      source: "default",
      members: [],
      reason: "no_last_speaker",
    });

    const allDefault = resolveGroupReplyTarget({
      room: makeRoom(members, "all"),
      draft: emptyDraft,
      override: null,
    });
    expect(allDefault.effective).toEqual({
      kind: "all",
      source: "default",
      members: [alice, bob],
    });
    expect(allDefault.sendRouting).toEqual({});

    const noneDefault = resolveGroupReplyTarget({
      room: makeRoom(members, "none"),
      draft: emptyDraft,
      override: null,
    });
    expect(noneDefault.effective).toEqual({
      kind: "none",
      source: "default",
      members: [],
    });
  });

  it("applies single-message overrides with exact Host payloads and falls back if member becomes inactive", () => {
    const roomAll = makeRoom(members, "all", alice.memberId);

    const memberOverride = resolveGroupReplyTarget({
      room: roomAll,
      draft: emptyDraft,
      override: { kind: "member", memberId: bob.memberId },
    });
    expect(memberOverride.effective).toEqual({
      kind: "members",
      source: "override",
      members: [bob],
    });
    expect(memberOverride.sendRouting).toEqual({ targetMemberIds: [bob.memberId] });

    const noneOverride = resolveGroupReplyTarget({
      room: roomAll,
      draft: emptyDraft,
      override: { kind: "none" },
    });
    expect(noneOverride.effective).toEqual({
      kind: "none",
      source: "override",
      members: [],
    });
    // Empty array (not undefined) suppresses room default `all` / `last_speaker`.
    expect(noneOverride.sendRouting).toEqual({ targetMemberIds: [] });

    const allOverride = resolveGroupReplyTarget({
      room: makeRoom(members, "none"),
      draft: emptyDraft,
      override: { kind: "all" },
    });
    expect(allOverride.effective).toEqual({
      kind: "all",
      source: "override",
      members: [alice, bob],
    });
    expect(allOverride.sendRouting).toEqual({ mentionAll: true });

    // Override targeting a muted or removed member expires back to room default.
    const mutedOverride = resolveGroupReplyTarget({
      room: makeRoom(members, "last_speaker", alice.memberId),
      draft: emptyDraft,
      override: { kind: "member", memberId: muted.memberId },
    });
    expect(mutedOverride.activeOverride).toBeNull();
    expect(mutedOverride.effective).toEqual({
      kind: "members",
      source: "default",
      members: [alice],
    });
    expect(mutedOverride.sendRouting).toEqual({});

    const removedOverride = resolveGroupReplyTarget({
      room: makeRoom(members, "none"),
      draft: emptyDraft,
      override: { kind: "member", memberId: removed.memberId },
    });
    expect(removedOverride.activeOverride).toBeNull();
    expect(removedOverride.effective).toEqual({
      kind: "none",
      source: "default",
      members: [],
    });
    expect(removedOverride.sendRouting).toEqual({});
  });

  it("prioritizes explicit span mentions over temporary overrides and room defaults", () => {
    const draft: MentionDraft = {
      text: "@Alice @架构师 Bob please review",
      spans: [
        { start: 0, end: 6, token: "@Alice", label: "Alice", target: alice.memberId },
        { start: 7, end: 15, token: "@架构师 Bob", label: "架构师 Bob", target: bob.memberId },
      ],
    };
    const resolved = resolveGroupReplyTarget({
      room: makeRoom(members, "none"),
      draft,
      override: { kind: "none" },
    });
    expect(resolved.explicit.hasExplicit).toBe(true);
    expect(resolved.explicit.hasPlainTextMention).toBe(false);
    expect(resolved.effective).toEqual({
      kind: "members",
      source: "explicit",
      members: [alice, bob],
    });
    // Structured spans serialize into `group-member://` links; no redundant routing needed.
    expect(resolved.sendRouting).toEqual({});

    const spanAll: MentionDraft = {
      text: "@所有人 sync now",
      spans: [
        {
          start: 0,
          end: 4,
          token: "@所有人",
          label: "所有人",
          target: GROUP_MEMBER_MENTION_ALL_TARGET,
        },
      ],
    };
    const resolvedAll = resolveGroupReplyTarget({
      room: makeRoom(members, "none"),
      draft: spanAll,
      override: { kind: "member", memberId: alice.memberId },
    });
    expect(resolvedAll.effective).toEqual({
      kind: "all",
      source: "explicit",
      members: [alice, bob],
    });
    expect(resolvedAll.sendRouting).toEqual({});
  });

  it("parses hand-typed @handle, @displayName, @all, and @所有人 while ignoring code and emails", () => {
    const byHandle = resolveGroupReplyTarget({
      room: makeRoom(members, "none"),
      draft: { text: "Hey @bob-dev please check", spans: [] },
      override: null,
    });
    expect(byHandle.effective).toEqual({
      kind: "members",
      source: "explicit",
      members: [bob],
    });
    expect(byHandle.sendRouting).toEqual({ targetMemberIds: [bob.memberId] });

    const byChineseAll = resolveGroupReplyTarget({
      room: makeRoom(members, "none"),
      draft: { text: "@所有人请看这份文档", spans: [] },
      override: null,
    });
    expect(byChineseAll.effective).toEqual({
      kind: "all",
      source: "explicit",
      members: [alice, bob],
    });
    expect(byChineseAll.sendRouting).toEqual({ mentionAll: true });

    const byAllHandsCollision = resolveGroupReplyTarget({
      room: makeRoom(
        [makeMember("all-hands", { handle: "all-hands", displayName: "All Hands" }), alice],
        "none",
      ),
      draft: { text: "@all-hands check this", spans: [] },
      override: null,
    });
    expect(byAllHandsCollision.effective.kind).toBe("members");
    expect(byAllHandsCollision.effective.members.map((m) => m.memberId)).toEqual(["all-hands"]);

    // Mentions inside inline code, fenced code blocks, indented code blocks, or email addresses stay inert.
    const inert = resolveGroupReplyTarget({
      room: makeRoom(members, "none"),
      draft: {
        text: [
          "Email foo@alice.com and `@bob-dev`",
          "```ts",
          "@all @所有人 @Alice",
          "```",
          "",
          "    @all",
          "    @Alice",
          "\t@bob-dev",
        ].join("\n"),
        spans: [],
      },
      override: null,
    });
    expect(inert.explicit.hasExplicit).toBe(false);
    expect(inert.effective).toEqual({
      kind: "none",
      source: "default",
      members: [],
    });
    expect(inert.sendRouting).toEqual({});

    // Indented continuation line inside a paragraph (no preceding blank line) is prose, not a code block.
    const paragraphContinuation = resolveGroupReplyTarget({
      room: makeRoom(members, "none"),
      draft: {
        text: "请核对：\n    @Alice 帮忙确认",
        spans: [],
      },
      override: null,
    });
    expect(paragraphContinuation.effective).toEqual({
      kind: "members",
      source: "explicit",
      members: [alice],
    });
    expect(paragraphContinuation.sendRouting).toEqual({ targetMemberIds: [alice.memberId] });
  });

  it("preserves mentionAll: true routing when 0 active members exist for @all or all-override", () => {
    const allMutedRoom = makeRoom([muted, removed], "none");

    const handTypedAll = resolveGroupReplyTarget({
      room: allMutedRoom,
      draft: { text: "@all please sync", spans: [] },
      override: null,
    });
    expect(handTypedAll.effective).toEqual({
      kind: "none",
      source: "explicit",
      members: [],
      reason: "no_active_members",
    });
    expect(handTypedAll.sendRouting).toEqual({ mentionAll: true });

    const allOverride = resolveGroupReplyTarget({
      room: allMutedRoom,
      draft: emptyDraft,
      override: { kind: "all" },
    });
    expect(allOverride.effective).toEqual({
      kind: "none",
      source: "override",
      members: [],
      reason: "no_active_members",
    });
    expect(allOverride.sendRouting).toEqual({ mentionAll: true });

    // Explicit Record-only override still suppresses waking with an empty array.
    const noneOverride = resolveGroupReplyTarget({
      room: allMutedRoom,
      draft: emptyDraft,
      override: { kind: "none" },
    });
    expect(noneOverride.sendRouting).toEqual({ targetMemberIds: [] });
  });

  it("handles structured mentions targeting only a muted member without falling back to room default", () => {
    const resolved = resolveGroupReplyTarget({
      room: makeRoom(members, "all"),
      draft: {
        text: "@Muted Bot hello",
        spans: [
          { start: 0, end: 10, token: "@Muted Bot", label: "Muted Bot", target: muted.memberId },
        ],
      },
      override: null,
    });
    expect(resolved.explicit.hasExplicit).toBe(true);
    expect(resolved.effective).toEqual({
      kind: "none",
      source: "explicit",
      members: [],
      reason: "muted_mention",
    });
    expect(resolved.sendRouting).toEqual({});
  });
});

describe("appendMentionToDraftTail", () => {
  const alice = makeMember("alice", { handle: "alice", displayName: "Alice" });
  const bob = makeMember("bob", { handle: "bob-dev", displayName: "架构师 Bob" });
  const room = makeRoom([alice, bob], "none");

  it("appends to the tail without disturbing existing spans regardless of cursor position", () => {
    const initial: MentionDraft = {
      text: "@Alice 请检查",
      spans: [{ start: 0, end: 6, token: "@Alice", label: "Alice", target: alice.memberId }],
    };
    const { draft, nextCursor } = appendMentionToDraftTail(initial, bob.displayName, bob.memberId);
    expect(draft.text).toBe("@Alice 请检查 @架构师 Bob ");
    expect(nextCursor).toBe(draft.text.length);
    expect(draft.spans).toEqual([
      initial.spans[0],
      {
        start: 11,
        end: 19,
        token: "@架构师 Bob",
        label: "架构师 Bob",
        target: bob.memberId,
      },
    ]);
    const resolved = resolveGroupReplyTarget({ room, draft, override: null });
    expect(resolved.effective).toEqual({
      kind: "members",
      source: "explicit",
      members: [alice, bob],
    });
  });

  it("closes an unclosed fenced code block before appending so the new mention stays active", () => {
    const initial: MentionDraft = {
      text: "@Alice 看下这段：\n```ts\nconst x = 1;",
      spans: [{ start: 0, end: 6, token: "@Alice", label: "Alice", target: alice.memberId }],
    };
    const { draft } = appendMentionToDraftTail(initial, bob.displayName, bob.memberId);
    expect(draft.text).toBe("@Alice 看下这段：\n```ts\nconst x = 1;\n```\n@架构师 Bob ");
    const resolved = resolveGroupReplyTarget({ room, draft, override: null });
    expect(resolved.effective).toEqual({
      kind: "members",
      source: "explicit",
      members: [alice, bob],
    });
  });

  it("breaks out of an indented code block before appending so the new mention stays in prose", () => {
    const initial: MentionDraft = {
      text: "@Alice 示例：\n\n    const x = 1;",
      spans: [{ start: 0, end: 6, token: "@Alice", label: "Alice", target: alice.memberId }],
    };
    const { draft } = appendMentionToDraftTail(initial, "所有人", GROUP_MEMBER_MENTION_ALL_TARGET);
    expect(draft.text).toBe("@Alice 示例：\n\n    const x = 1;\n\n@所有人 ");
    const resolved = resolveGroupReplyTarget({ room, draft, override: null });
    expect(resolved.effective).toEqual({
      kind: "all",
      source: "explicit",
      members: [alice, bob],
    });
  });
});
