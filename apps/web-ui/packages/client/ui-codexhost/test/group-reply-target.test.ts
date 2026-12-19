import { describe, expect, it } from "vitest";
import {
  GROUP_MEMBER_MENTION_ALL_TARGET,
  formatGroupMemberMentionLink,
  type GroupMember,
} from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { en, zh } from "../src/client/groups/locales.ts";
import { formatGroupPrivateVisibilityLabel } from "../src/client/groups/GroupTimelineRow.tsx";
import {
  applyAutoReplyMentionDraft,
  applyPendingReplyPolicy,
  createLatestLeaderQueue,
  createLatestPolicyQueue,
  deriveGroupComposerReplyTarget,
  isValidPrivateReplyTarget,
  resolveReplyPolicySelectionId,
  serializeMentionDraft,
  type PendingReplyPolicy,
  type ReplyPolicyPatch,
  type RoomLeaderQueueState,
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
  return { ...room, unmentionedPolicy: "none", unmentionedMemberId };
}

describe("deriveGroupComposerReplyTarget", () => {
  it("leaves ordinary Markdown links intact, including picked names and image labels", () => {
    const link = "[@!Alice](https://example.org/x(y))";
    const text = link + " ![@Alice](https://example.org/image) @!Alice";
    const expected = text.slice(0, -7) + formatGroupMemberMentionLink("!Alice", alice.memberId);
    for (const spans of [
      [],
      [{ start: 1, end: 8, token: "@!Alice", label: "!Alice", target: alice.memberId }],
    ]) {
      expect(serializeMentionDraft({ text, spans }, room.members)).toBe(expected);
    }
  });

  it("keeps the steer marker on typed mentions and autocomplete spans without creating a broadcast", () => {
    const text = "@!架构师 Bob";
    for (const spans of [
      [],
      [{ start: 0, end: text.length, token: text, label: "!架构师 Bob", target: bob.memberId }],
    ]) {
      const content = serializeMentionDraft({ text, spans }, room.members);
      expect(content).toEqual(formatGroupMemberMentionLink("!架构师 Bob", bob.memberId));
      expect(deriveGroupComposerReplyTarget({ room, content }).members).toEqual([bob]);
    }
    expect(serializeMentionDraft(plainDraft("@!all"), room.members)).toBe("@!all");
  });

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
    ["Removed Bot", removed.memberId, { kind: "none", members: [], reason: "removed_mention" }],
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

  it("ignores structured mention links inside indented code blocks and resolves room default", () => {
    const aliceLink = formatGroupMemberMentionLink("Alice", alice.memberId);
    const content = `Example:\n\n    ${aliceLink}`;
    expect(
      deriveGroupComposerReplyTarget({ room: withPinnedMember(bob.memberId), content }),
    ).toEqual({
      kind: "members",
      source: "default",
      members: [bob],
    });
  });

  it("does not fall back to policy all when a structured mention targets a removed member", () => {
    const removedLink = formatGroupMemberMentionLink("removed", removed.memberId);
    expect(
      deriveGroupComposerReplyTarget({ room: withPolicy("all"), content: `${removedLink} hi` }),
    ).toEqual({
      kind: "none",
      source: "explicit",
      members: [],
      reason: "removed_mention",
    });
  });

  it("wakes an active replied-to member when unmentioned, while explicit @ wins and inactive targets fall back", () => {
    expect(
      deriveGroupComposerReplyTarget({
        room,
        content: "follow-up without @",
        replyToMemberId: alice.memberId,
      }),
    ).toEqual({
      kind: "members",
      source: "reply",
      members: [alice],
    });

    // Explicit @ overrides replyToMemberId.
    expect(
      deriveGroupComposerReplyTarget({
        room,
        content: `${formatGroupMemberMentionLink("架构师 Bob", bob.memberId)} take a look`,
        replyToMemberId: alice.memberId,
      }),
    ).toEqual({
      kind: "members",
      source: "explicit",
      members: [bob],
    });

    // Muted or removed replied-to member falls back cleanly to the room default policy.
    expect(
      deriveGroupComposerReplyTarget({
        room: withPinnedMember(bob.memberId),
        content: "follow-up",
        replyToMemberId: muted.memberId,
      }),
    ).toEqual({
      kind: "members",
      source: "default",
      members: [bob],
    });
    expect(
      deriveGroupComposerReplyTarget({
        room,
        content: "follow-up",
        replyToMemberId: removed.memberId,
      }),
    ).toEqual({
      kind: "none",
      source: "default",
      members: [],
    });
  });
});

describe("applyAutoReplyMentionDraft", () => {
  it("only auto-prepends for active members, deduplicates typed @mentions, and replaces prior auto-prefix when switching targets", () => {
    // 1. Muted / removed / non-agent targets are never auto-prepended.
    expect(
      applyAutoReplyMentionDraft({
        draft: plainDraft("hello"),
        members: room.members,
        targetMember: muted,
        prevAutoMention: null,
      }),
    ).toEqual({ draft: plainDraft("hello"), nextAutoMention: null });
    expect(
      applyAutoReplyMentionDraft({
        draft: plainDraft("hello"),
        members: room.members,
        targetMember: removed,
        prevAutoMention: null,
      }),
    ).toEqual({ draft: plainDraft("hello"), nextAutoMention: null });

    // 2. Hand-typed @displayName or @handle is detected and never duplicated.
    expect(
      applyAutoReplyMentionDraft({
        draft: plainDraft("请 @bob-dev 看下"),
        members: room.members,
        targetMember: bob,
        prevAutoMention: null,
      }),
    ).toEqual({ draft: plainDraft("请 @bob-dev 看下"), nextAutoMention: null });

    // 3. Switching reply target A -> B replaces the leading auto-inserted @A without stacking @B @A.
    const first = applyAutoReplyMentionDraft({
      draft: plainDraft("检查这个边界"),
      members: room.members,
      targetMember: alice,
      prevAutoMention: null,
    });
    expect(first.draft.text).toBe("@Alice 检查这个边界");
    expect(first.nextAutoMention).toEqual({ target: alice.memberId, token: "@Alice" });

    const switched = applyAutoReplyMentionDraft({
      draft: first.draft,
      members: room.members,
      targetMember: bob,
      prevAutoMention: first.nextAutoMention,
    });
    expect(switched.draft.text).toBe("@架构师 Bob 检查这个边界");
    expect(switched.draft.spans).toEqual([
      {
        start: 0,
        end: "@架构师 Bob".length,
        token: "@架构师 Bob",
        label: "架构师 Bob",
        target: bob.memberId,
      },
    ]);

    // Switching from an active target to a muted/non-agent target strips the untouched auto-prefix.
    const cleared = applyAutoReplyMentionDraft({
      draft: switched.draft,
      members: room.members,
      targetMember: null,
      prevAutoMention: switched.nextAutoMention,
    });
    expect(cleared).toEqual({ draft: plainDraft("检查这个边界"), nextAutoMention: null });
  });
});

describe("createLatestPolicyQueue", () => {
  it("submits A -> B -> A without skipping the return to A while B is still in-flight", async () => {
    let pending: PendingReplyPolicy | null = null;
    const errors: unknown[] = [];
    const sent: ReplyPolicyPatch[] = [];
    const resolvers: Array<() => void> = [];
    const saved = withPinnedMember(alice.memberId);

    const queue = createLatestPolicyQueue({
      onPendingChange: (next) => {
        pending = next;
      },
      onError: (err) => errors.push(err),
    });

    const apply = (patch: ReplyPolicyPatch) =>
      new Promise<void>((resolve) => {
        sent.push(patch);
        resolvers.push(resolve);
      });

    const savedId = resolveReplyPolicySelectionId(saved);
    queue.select(`member:${bob.memberId}`, savedId, apply);
    expect(pending?.id).toBe(`member:${bob.memberId}`);
    expect(applyPendingReplyPolicy(saved, pending).unmentionedMemberId).toBe(bob.memberId);
    expect(sent).toEqual([{ unmentionedPolicy: "none", unmentionedMemberId: bob.memberId }]);

    // Before B finishes, user clicks back to A (which still matches stale savedId): must NOT skip!
    queue.select(`member:${alice.memberId}`, savedId, apply);
    expect(pending?.id).toBe(`member:${alice.memberId}`);
    expect(sent).toHaveLength(1);

    resolvers.shift()!();
    await Promise.resolve();
    await Promise.resolve();

    expect(sent).toEqual([
      { unmentionedPolicy: "none", unmentionedMemberId: bob.memberId },
      { unmentionedPolicy: "none", unmentionedMemberId: alice.memberId },
    ]);
    expect(pending?.id).toBe(`member:${alice.memberId}`);

    resolvers.shift()!();
    await Promise.resolve();
    await Promise.resolve();

    expect(pending).toBeNull();
    expect(errors).toEqual([]);
  });

  it("rolls back optimistic selection and surfaces errors on failure (e.g. legacy peer or offline)", async () => {
    let pending: PendingReplyPolicy | null = null;
    const errors: unknown[] = [];
    const queue = createLatestPolicyQueue({
      onPendingChange: (next) => {
        pending = next;
      },
      onError: (err) => errors.push(err),
    });

    queue.select(`member:${bob.memberId}`, "policy:none", async () => {
      throw new Error("Invalid Group Room request");
    });
    expect(pending?.id).toBe(`member:${bob.memberId}`);

    await Promise.resolve();
    await Promise.resolve();

    expect(pending).toBeNull();
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("Invalid Group Room request");
  });

  it("ignores stale responses after reset when switching rooms mid-flight", async () => {
    let pending: PendingReplyPolicy | null = null;
    const errors: unknown[] = [];
    let rejectFirst: ((reason?: unknown) => void) | undefined;
    const queue = createLatestPolicyQueue({
      onPendingChange: (next) => {
        pending = next;
      },
      onError: (err) => errors.push(err),
    });

    queue.select(
      `member:${bob.memberId}`,
      "policy:none",
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectFirst = reject;
        }),
    );
    queue.reset();
    expect(pending).toBeNull();

    rejectFirst?.(new Error("offline"));
    await Promise.resolve();
    await Promise.resolve();

    expect(pending).toBeNull();
    expect(errors).toEqual([]);
  });
});

describe("createLatestLeaderQueue", () => {
  it("serializes fast A -> B -> A leader toggles while B is still in-flight", async () => {
    const stateByRoom = new Map<string, RoomLeaderQueueState>();
    const sent: Array<string | null> = [];
    const resolvers: Array<() => void> = [];

    const queue = createLatestLeaderQueue({
      onStateChange: (roomId, state) => {
        stateByRoom.set(roomId, state);
      },
    });

    const apply = (leaderId: string | null) =>
      new Promise<void>((resolve) => {
        sent.push(leaderId);
        resolvers.push(resolve);
      });

    // Current saved leader is Alice; switch to Bob, then quickly revert back to Alice before Bob settles.
    queue.select("room-1", bob.memberId, alice.memberId, apply);
    expect(stateByRoom.get("room-1")).toEqual({ pendingLeaderId: bob.memberId, error: null });
    expect(sent).toEqual([bob.memberId]);

    queue.select("room-1", alice.memberId, alice.memberId, apply);
    expect(stateByRoom.get("room-1")).toEqual({ pendingLeaderId: alice.memberId, error: null });
    expect(sent).toEqual([bob.memberId]);

    resolvers.shift()!();
    await Promise.resolve();
    await Promise.resolve();

    expect(sent).toEqual([bob.memberId, alice.memberId]);
    expect(stateByRoom.get("room-1")).toEqual({ pendingLeaderId: alice.memberId, error: null });

    resolvers.shift()!();
    await Promise.resolve();
    await Promise.resolve();

    expect(stateByRoom.get("room-1")).toEqual({ pendingLeaderId: undefined, error: null });
  });

  it("rolls back optimistic state and retains room error until next choice or clearError", async () => {
    const stateByRoom = new Map<string, RoomLeaderQueueState>();
    const queue = createLatestLeaderQueue({
      onStateChange: (roomId, state) => {
        stateByRoom.set(roomId, state);
      },
    });

    queue.select("room-1", null, alice.memberId, async () => {
      throw new Error("groups/unsupported");
    });
    expect(stateByRoom.get("room-1")).toEqual({ pendingLeaderId: null, error: null });

    await Promise.resolve();
    await Promise.resolve();

    const failedState = stateByRoom.get("room-1");
    expect(failedState?.pendingLeaderId).toBeUndefined();
    expect(failedState?.error).toBeInstanceOf(Error);
    expect((failedState?.error as Error).message).toBe("groups/unsupported");

    // Re-selecting the saved value clears the retained error without issuing a redundant request.
    let called = false;
    queue.select("room-1", alice.memberId, alice.memberId, async () => {
      called = true;
    });
    expect(called).toBe(false);
    expect(stateByRoom.get("room-1")).toEqual({ pendingLeaderId: undefined, error: null });
  });

  it("replaces superseded queued saves and isolates errors per room across switches", async () => {
    const stateByRoom = new Map<string, RoomLeaderQueueState>();
    const sent: Array<{ roomId: string; leaderId: string | null }> = [];
    const deferred: Array<{ resolve: () => void; reject: (err: unknown) => void }> = [];
    const queue = createLatestLeaderQueue({
      onStateChange: (roomId, state) => {
        stateByRoom.set(roomId, state);
      },
    });

    const applyFor = (roomId: string) => (leaderId: string | null) =>
      new Promise<void>((resolve, reject) => {
        sent.push({ roomId, leaderId });
        deferred.push({ resolve, reject });
      });

    // Room 1: A -> B (in-flight) -> C (queued), then Room 2 updates independently.
    queue.select("room-1", bob.memberId, alice.memberId, applyFor("room-1"));
    queue.select("room-1", null, alice.memberId, applyFor("room-1"));
    queue.select("room-2", alice.memberId, null, applyFor("room-2"));

    // User returns to Room 1 while B is still in-flight and picks allHands (D): D replaces C in queue.
    queue.select("room-1", allHands.memberId, alice.memberId, applyFor("room-1"));
    expect(stateByRoom.get("room-1")).toEqual({ pendingLeaderId: allHands.memberId, error: null });

    // Room 1's B settles -> only D is sent next (stale C is never sent after D).
    deferred.shift()!.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(sent).toEqual([
      { roomId: "room-1", leaderId: bob.memberId },
      { roomId: "room-2", leaderId: alice.memberId },
      { roomId: "room-1", leaderId: allHands.memberId },
    ]);

    // Room 2 succeeds while Room 1's final save (D) fails in the background.
    deferred.shift()!.resolve();
    deferred.shift()!.reject(new Error("leader rejected"));
    await Promise.resolve();
    await Promise.resolve();

    expect(stateByRoom.get("room-2")).toEqual({ pendingLeaderId: undefined, error: null });
    expect(stateByRoom.get("room-1")?.pendingLeaderId).toBeUndefined();
    expect((stateByRoom.get("room-1")?.error as Error).message).toBe("leader rejected");

    // Retrying Room 1 clears the retained error immediately and completes cleanly.
    queue.select("room-1", bob.memberId, alice.memberId, applyFor("room-1"));
    expect(stateByRoom.get("room-1")).toEqual({ pendingLeaderId: bob.memberId, error: null });
    deferred.shift()!.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(stateByRoom.get("room-1")).toEqual({ pendingLeaderId: undefined, error: null });
  });

  it("ignores stale responses after clearRoom removes an in-flight room", async () => {
    const stateByRoom = new Map<string, RoomLeaderQueueState>();
    let rejectInflight: ((reason?: unknown) => void) | undefined;
    const queue = createLatestLeaderQueue({
      onStateChange: (roomId, state) => {
        stateByRoom.set(roomId, state);
      },
    });

    queue.select(
      "room-1",
      bob.memberId,
      alice.memberId,
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectInflight = reject;
        }),
    );
    expect(stateByRoom.get("room-1")).toEqual({ pendingLeaderId: bob.memberId, error: null });

    queue.clearRoom("room-1");
    expect(stateByRoom.get("room-1")).toEqual({ pendingLeaderId: undefined, error: null });

    rejectInflight?.(new Error("room deleted"));
    await Promise.resolve();
    await Promise.resolve();

    expect(stateByRoom.get("room-1")).toEqual({ pendingLeaderId: undefined, error: null });
  });
});

function makeTranslator(dict: typeof zh): TranslateNS<"codexhostGroups"> {
  return ((key: keyof typeof zh, params?: Record<string, string>) => {
    let value = dict[key];
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        value = value.replaceAll(`{${k}}`, v);
      }
    }
    return value;
  }) as unknown as TranslateNS<"codexhostGroups">;
}

describe("isValidPrivateReplyTarget", () => {
  it("allows only explicit active member mentions and rejects default targets, @all, and inactive targets", () => {
    const explicitOne = deriveGroupComposerReplyTarget({
      room: withPinnedMember(bob.memberId),
      content: `${formatGroupMemberMentionLink("Alice", alice.memberId)} check this`,
    });
    const explicitTwo = deriveGroupComposerReplyTarget({
      room,
      content: `${formatGroupMemberMentionLink("Alice", alice.memberId)} ${formatGroupMemberMentionLink("架构师 Bob", bob.memberId)} sync`,
    });
    const defaultPinned = deriveGroupComposerReplyTarget({
      room: withPinnedMember(bob.memberId),
      content: "no mention here",
    });
    const defaultLastSpeaker = deriveGroupComposerReplyTarget({
      room: withPolicy("last_speaker", bob.memberId),
      content: "no mention here",
    });
    const explicitAll = deriveGroupComposerReplyTarget({
      room,
      content: `${formatGroupMemberMentionLink("Alice", alice.memberId)} ${formatGroupMemberMentionLink("all", GROUP_MEMBER_MENTION_ALL_TARGET)} hi`,
    });
    const mutedOnly = deriveGroupComposerReplyTarget({
      room,
      content: `${formatGroupMemberMentionLink("Muted Bot", muted.memberId)} hi`,
    });

    const replyTargetActive = deriveGroupComposerReplyTarget({
      room,
      content: "replying without @",
      replyToMemberId: alice.memberId,
    });

    expect(isValidPrivateReplyTarget(explicitOne)).toBe(true);
    expect(isValidPrivateReplyTarget(explicitTwo)).toBe(true);
    expect(isValidPrivateReplyTarget(replyTargetActive)).toBe(true);
    expect(isValidPrivateReplyTarget(defaultPinned)).toBe(false);
    expect(isValidPrivateReplyTarget(defaultLastSpeaker)).toBe(false);
    expect(isValidPrivateReplyTarget(explicitAll)).toBe(false);
    expect(isValidPrivateReplyTarget(mutedOnly)).toBe(false);
  });
});

describe("formatGroupPrivateVisibilityLabel", () => {
  const zhT = makeTranslator(zh);
  const enT = makeTranslator(en);
  const nameById = new Map([
    [alice.memberId, alice.displayName],
    [bob.memberId, bob.displayName],
  ]);
  const resolveName = (id: string) => nameById.get(id);

  it("returns null for public messages and formats single, multiple, and fallback visibility labels", () => {
    expect(formatGroupPrivateVisibilityLabel(undefined, resolveName, zhT)).toBeNull();
    expect(formatGroupPrivateVisibilityLabel([], resolveName, zhT)).toBeNull();

    expect(formatGroupPrivateVisibilityLabel([alice.memberId], resolveName, zhT)).toBe(
      "私聊 · 仅 @Alice 可见",
    );
    expect(
      formatGroupPrivateVisibilityLabel([alice.memberId, bob.memberId], resolveName, zhT),
    ).toBe("私聊 · 仅 @Alice、@架构师 Bob 可见");
    expect(formatGroupPrivateVisibilityLabel([alice.memberId], resolveName, enT)).toBe(
      "Private · Only @Alice",
    );
    expect(
      formatGroupPrivateVisibilityLabel([alice.memberId, bob.memberId], resolveName, enT),
    ).toBe("Private · Only @Alice, @架构师 Bob");
    expect(formatGroupPrivateVisibilityLabel(["missing-id"], resolveName, zhT)).toBe("私聊");
    expect(
      formatGroupPrivateVisibilityLabel([alice.memberId, "missing-id"], resolveName, enT),
    ).toBe("Private");
  });
});
