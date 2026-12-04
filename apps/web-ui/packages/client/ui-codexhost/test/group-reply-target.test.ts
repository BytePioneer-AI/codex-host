import { describe, expect, it } from "vitest";
import {
  GROUP_MEMBER_MENTION_ALL_TARGET,
  type GroupMember,
  type GroupUnmentionedPolicy,
} from "@codexhost/shared-contracts";
import {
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
    addedAt: "2026-01-01T00:00:00.000Z",
    lastDeliveredSeq: 0,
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

    // Mentions inside inline code, fenced code blocks, or email addresses stay inert.
    const inert = resolveGroupReplyTarget({
      room: makeRoom(members, "none"),
      draft: {
        text: "Email foo@alice.com and `@bob-dev`\n```ts\n@all @所有人 @Alice\n```",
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
