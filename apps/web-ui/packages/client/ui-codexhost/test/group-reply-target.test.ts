import { describe, expect, it } from "vitest";
import {
  GROUP_MEMBER_MENTION_ALL_TARGET,
  formatGroupMemberMentionLink,
  type GroupMember,
} from "@codexhost/shared-contracts";
import {
  deriveGroupComposerReplyTarget,
  serializeMentionDraft,
} from "../src/client/groups/reply-target.ts";

type ReplyTargetRoom = Parameters<typeof deriveGroupComposerReplyTarget>[0]["room"];

function makeMember(id: string, overrides: Partial<GroupMember> = {}): GroupMember {
  return {
    memberId: id,
    threadId: `thread-${id}`,
    handle: id,
    displayName: id,
    harnessId: "codex",
    status: "active",
    joinedAtSeq: 0,
    lastDeliveredSeq: 0,
    lastRosterVersion: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

const alice = makeMember("alice", { displayName: "Alice" });
const bob = makeMember("bob", { handle: "bob-dev", displayName: "架构师 Bob" });
const muted = makeMember("muted", { displayName: "Muted Bot", status: "muted" });
const removed = makeMember("removed", { status: "removed" });
const allHands = makeMember("all-hands", { displayName: "All Hands" });
const room: ReplyTargetRoom = {
  members: [alice, bob, muted, removed, allHands],
  unmentionedPolicy: "none",
};

function plainDraft(text: string) {
  return { text, spans: [] };
}

function withPolicy(
  unmentionedPolicy: ReplyTargetRoom["unmentionedPolicy"],
  lastSpeakerMemberId?: string,
): ReplyTargetRoom {
  return { ...room, unmentionedPolicy, lastSpeakerMemberId };
}

function withPinnedMember(unmentionedMemberId?: string): ReplyTargetRoom {
  return { ...room, unmentionedPolicy: "member", unmentionedMemberId };
}

describe("deriveGroupComposerReplyTarget", () => {
  it.each([
    ["none", room, { kind: "none", members: [] }],
    ["all", withPolicy("all"), { kind: "all", members: [alice, bob, allHands] }],
    [
      "all without active members",
      { ...withPolicy("all"), members: [muted, removed] },
      { kind: "none", members: [], reason: "no_active_members" },
    ],
    [
      "last_speaker with an active speaker",
      withPolicy("last_speaker", bob.memberId),
      { kind: "members", members: [bob] },
    ],
    [
      "last_speaker with a muted speaker",
      withPolicy("last_speaker", muted.memberId),
      { kind: "none", members: [], reason: "no_last_speaker" },
    ],
    [
      "last_speaker without a speaker",
      withPolicy("last_speaker"),
      { kind: "none", members: [], reason: "no_last_speaker" },
    ],
    ["active pinned member", withPinnedMember(bob.memberId), { kind: "members", members: [bob] }],
    [
      "muted pinned member",
      withPinnedMember(muted.memberId),
      { kind: "none", members: [], reason: "muted_default_member" },
    ],
    [
      "removed pinned member",
      withPinnedMember(removed.memberId),
      { kind: "none", members: [], reason: "no_default_member" },
    ],
    [
      "missing pinned member",
      withPinnedMember(),
      { kind: "none", members: [], reason: "no_default_member" },
    ],
  ] as const)("resolves room default: %s", (_scenario, room, expected) => {
    expect(deriveGroupComposerReplyTarget({ room, content: "hello team" })).toEqual({
      source: "default",
      ...expected,
    });
  });

  it.each([
    ["Code Reviewer", alice.memberId, { kind: "members", members: [alice] }],
    ["所有人", GROUP_MEMBER_MENTION_ALL_TARGET, { kind: "all", members: [alice, bob, allHands] }],
    ["Muted Bot", muted.memberId, { kind: "none", members: [], reason: "muted_mention" }],
  ] as const)(
    "resolves a structured span for @%s ahead of the room default",
    (label, target, expected) => {
      const token = `@${label}`;
      const draft = {
        text: `${token} hello`,
        spans: [{ start: 0, end: token.length, token, label, target }],
      };
      const content = serializeMentionDraft(draft, room.members);
      expect(content).toBe(`${formatGroupMemberMentionLink(label, target)} hello`);
      expect(
        deriveGroupComposerReplyTarget({ room: withPinnedMember(bob.memberId), content }),
      ).toEqual({ source: "explicit", ...expected });
    },
  );

  it.each([
    ["Hey @bob-dev please check", "bob-dev", bob],
    ["@架构师 Bob please check", "架构师 Bob", bob],
    ["@all-hands check this", "all-hands", allHands],
    ["请核对：\n    @Alice 帮忙确认", "Alice", alice],
  ] as const)("resolves and serializes hand-typed prose: %s", (text, label, member) => {
    const content = serializeMentionDraft(plainDraft(text), room.members);
    expect(content).toBe(
      text.replace(`@${label}`, formatGroupMemberMentionLink(label, member.memberId)),
    );
    expect(deriveGroupComposerReplyTarget({ room, content })).toEqual({
      kind: "members",
      source: "explicit",
      members: [member],
    });
  });

  it("does not use a pinned default when the draft explicitly addresses a muted member", () => {
    const content = serializeMentionDraft(plainDraft("@Muted Bot check"), room.members);
    expect(content).toBe(`${formatGroupMemberMentionLink("Muted Bot", muted.memberId)} check`);
    expect(
      deriveGroupComposerReplyTarget({ room: withPinnedMember(bob.memberId), content }),
    ).toEqual({
      kind: "none",
      source: "explicit",
      members: [],
      reason: "muted_mention",
    });
  });

  it.each([
    ["@all sync now", "all"],
    ["@所有人请看这份文档", "所有人"],
  ])("resolves and serializes hand-typed everyone: %s", (text, label) => {
    const content = serializeMentionDraft(plainDraft(text), room.members);
    expect(content).toBe(
      text.replace(
        `@${label}`,
        formatGroupMemberMentionLink(label, GROUP_MEMBER_MENTION_ALL_TARGET),
      ),
    );
    expect(deriveGroupComposerReplyTarget({ room, content })).toEqual({
      kind: "all",
      source: "explicit",
      members: [alice, bob, allHands],
    });
  });

  it("resolves @all with no active members without falling back to the room default", () => {
    const room: ReplyTargetRoom = { members: [muted, removed], unmentionedPolicy: "none" };
    const content = serializeMentionDraft(plainDraft("@all please sync"), room.members);
    expect(deriveGroupComposerReplyTarget({ room, content })).toEqual({
      kind: "none",
      source: "explicit",
      members: [],
      reason: "no_active_members",
    });
  });

  it.each([
    "Email foo@alice.com and `@bob-dev`",
    "```ts\r\n@all @所有人 @Alice\r\n```",
    "Example:\n\n    @all\n    @Alice\n\t@bob-dev",
    "    @all\n\t@bob-dev",
  ])("leaves Markdown code and email mentions unchanged: %s", (text) => {
    const content = serializeMentionDraft(plainDraft(text), room.members);
    expect(content).toBe(text);
    expect(deriveGroupComposerReplyTarget({ room, content })).toEqual({
      kind: "none",
      source: "default",
      members: [],
    });
  });

  it("preserves existing mention links and serializes additional mentions outside code", () => {
    const aliceLink = formatGroupMemberMentionLink("Alice", alice.memberId);
    const bobLink = formatGroupMemberMentionLink("bob-dev", bob.memberId);
    const content = serializeMentionDraft(
      plainDraft(`${aliceLink} and \`@all\` @bob-dev`),
      room.members,
    );
    expect(content).toBe(`${aliceLink} and \`@all\` ${bobLink}`);
    expect(deriveGroupComposerReplyTarget({ room, content })).toEqual({
      kind: "members",
      source: "explicit",
      members: [alice, bob],
    });
  });
});
