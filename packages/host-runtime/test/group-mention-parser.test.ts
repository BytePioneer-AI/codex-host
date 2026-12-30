import {
  GROUP_MEMBER_MENTION_ALL_TARGET,
  composeAnnotatedMessage,
  formatGroupMemberMentionLink,
  stripGroupMentionLinks,
} from "@codexhost/shared-contracts";
import { expect, it } from "vitest";
import {
  canonicalizeAgentGroupMentions,
  findUnknownGroupMentionTargets,
  parseGroupMentions,
} from "../src/group-mention-parser.js";
import { groupMember } from "./group-chat-fixture.js";

it("matches structured group-member:// carriers by memberId or handle and ignores code or plain @text", () => {
  const pi = groupMember("pi");
  const reviewer = groupMember("reviewer", { displayName: "代码审查员1" });
  const decoy = groupMember("decoy");
  const content = [
    "````ts",
    "```",
    formatGroupMemberMentionLink("decoy", decoy.memberId),
    "````",
    "~~~",
    formatGroupMemberMentionLink("decoy", decoy.handle),
    "~~~",
    "> ```ts",
    `> ${formatGroupMemberMentionLink("decoy", decoy.handle)}`,
    "> ```",
    `Inline code \`${formatGroupMemberMentionLink("decoy", decoy.handle)}\` and plain @decoy @pi @代码审查员1 stay inert.`,
    `Wake ${formatGroupMemberMentionLink("pi", pi.handle)} and ${formatGroupMemberMentionLink("代码审查员1", reviewer.memberId)}.`,
  ].join("\n");
  expect(
    parseGroupMentions({ content, senderType: "user", members: [pi, reviewer, decoy] }),
  ).toEqual({
    memberIds: [pi.memberId, reviewer.memberId],
    mentionAll: false,
    addressed: true,
  });
  expect(
    stripGroupMentionLinks(formatGroupMemberMentionLink("代码审查员1", reviewer.memberId)),
  ).toBe("@代码审查员1");
});

it("keeps @! scoped to named members outside Markdown examples, links and escaped text", () => {
  const a = groupMember("a");
  const b = groupMember("b", { displayName: "审查员" });
  const c = groupMember("c");
  const members = [a, b, c];
  const content = canonicalizeAgentGroupMentions(
    "请@!审查员先看 @a! `@!c` [@!c](https://example.org) \\@!c @!all",
    members,
  );
  expect(parseGroupMentions({ content, members, senderType: "agent" })).toEqual({
    memberIds: [a.memberId, b.memberId],
    steerMemberIds: [b.memberId],
    mentionAll: false,
    addressed: true,
  });
  expect(stripGroupMentionLinks(content)).toContain("@!审查员");
});

it("broadcasts group-member://all only for humans and excludes self, muted, and removed members", () => {
  const pi = groupMember("pi");
  const other = groupMember("other");
  const muted = groupMember("muted", { status: "muted" });
  const removed = groupMember("removed", { status: "removed" });
  const members = [pi, other, muted, removed];
  const content = [
    formatGroupMemberMentionLink("所有人", GROUP_MEMBER_MENTION_ALL_TARGET),
    formatGroupMemberMentionLink("pi", pi.memberId),
    formatGroupMemberMentionLink("muted", muted.memberId),
    formatGroupMemberMentionLink("removed", removed.memberId),
  ].join(" ");
  expect(parseGroupMentions({ content, senderType: "user", members })).toMatchObject({
    memberIds: [pi.memberId, other.memberId],
    inactiveMemberIds: [muted.memberId],
    mentionAll: true,
  });
  expect(
    parseGroupMentions({ content, senderType: "agent", senderMemberId: pi.memberId, members }),
  ).toMatchObject({
    memberIds: [],
    inactiveMemberIds: [muted.memberId],
    mentionAll: false,
  });
});

it("resolves spaced or Unicode display names cleanly without ambiguity via memberId/handle", () => {
  const allHands = groupMember("all-hands", { displayName: "All Hands" });
  const ag2 = groupMember("antigravity-2", { displayName: "Antigravity 2" });
  const content = `请 ${formatGroupMemberMentionLink("All Hands", allHands.handle)} 和 ${formatGroupMemberMentionLink("Antigravity 2", ag2.memberId)} 核对。`;
  expect(parseGroupMentions({ content, senderType: "user", members: [allHands, ag2] })).toEqual({
    memberIds: [allHands.memberId, ag2.memberId],
    mentionAll: false,
    addressed: true,
  });
});

it("canonicalizes plain @displayName/@handle in Agent prose into group-member:// links while keeping code and existing links intact", () => {
  const lead = groupMember("lead", { displayName: "总控工程师" });
  const codex1 = groupMember("codex1", { displayName: "Codex1" });
  const codex2 = groupMember("codex2", { displayName: "Codex2" });
  const reviewer = groupMember("reviewer", { displayName: "审查员" });
  const existing = formatGroupMemberMentionLink("Codex1", codex1.handle);
  const input = [
    "```ts",
    "@Codex1 @Codex2 ＠Codex1",
    "```",
    `代码 \`@Codex1\` \`＠Codex2\`、普通链接 [@Codex1](https://example.com) [＠Codex2](https://example.com) [＠Codex2]() [[＠Codex2] 说明](https://example.com) [＠Codex2](<https://example.com/(>) [＠Codex2](https://example.com "(") 和邮箱 foo@Codex1.com foo＠Codex1.com 用户＠审查员.公司 foo@审查员.com 不变；已有 ${existing} 不重复包裹；@all @所有人 ＠all ＠所有人 @总控工程师 ＠总控工程师 不转换；\\[@Codex1\\](https://example.com) [待办 @Codex1，请参考 [说明](https://example.com)](https://other.example) ；＠Codex2 两位说你好，请＠审查员。`,
  ].join("\n");
  const members = [lead, codex1, codex2, reviewer];
  const canonical = canonicalizeAgentGroupMentions(input, members, lead.memberId);
  expect(canonical).toContain("```ts\n@Codex1 @Codex2 ＠Codex1\n```");
  expect(canonical).toContain("`@Codex1` `＠Codex2`");
  expect(canonical).toContain(
    '[@Codex1](https://example.com) [＠Codex2](https://example.com) [＠Codex2]() [[＠Codex2] 说明](https://example.com) [＠Codex2](<https://example.com/(>) [＠Codex2](https://example.com "(")',
  );
  expect(canonical).toContain("foo@Codex1.com foo＠Codex1.com 用户＠审查员.公司 foo@审查员.com");
  expect(canonical).toContain(`已有 ${existing} 不重复包裹`);
  expect(canonical).toContain("@all @所有人 ＠all ＠所有人 @总控工程师 ＠总控工程师 不转换");
  expect(canonical).toContain(
    `\\[${formatGroupMemberMentionLink("Codex1", codex1.memberId)}\\](https://example.com) [待办 ${formatGroupMemberMentionLink("Codex1", codex1.memberId)}，请参考 [说明](https://example.com)](https://other.example) ；${formatGroupMemberMentionLink("Codex2", codex2.memberId)} 两位说你好，请${formatGroupMemberMentionLink("审查员", reviewer.memberId)}。`,
  );
  expect(
    parseGroupMentions({
      content: canonical,
      senderType: "agent",
      senderMemberId: lead.memberId,
      members,
    }),
  ).toEqual({
    memberIds: [codex1.memberId, codex2.memberId, reviewer.memberId],
    mentionAll: false,
    addressed: true,
  });

  const emptyDestCanonical = canonicalizeAgentGroupMentions(
    "[＠Codex2]() [＠Codex2]( ) 请 ＠Codex1 跟进",
    members,
    lead.memberId,
  );
  expect(emptyDestCanonical).toBe(
    `[＠Codex2]() [＠Codex2]( ) 请 ${formatGroupMemberMentionLink("Codex1", codex1.memberId)} 跟进`,
  );
  expect(
    parseGroupMentions({
      content: emptyDestCanonical,
      senderType: "agent",
      senderMemberId: lead.memberId,
      members,
    }),
  ).toEqual({
    memberIds: [codex1.memberId],
    mentionAll: false,
    addressed: true,
  });
});

it("mentions the shorter name when a longer one only matches part of the next word", () => {
  const codex = groupMember("codex", { displayName: "Codex" });
  const codex2 = groupMember("codex-2", { displayName: "Codex 2" });
  const review = groupMember("review", { displayName: "审查" });
  const reviewer = groupMember("reviewer", { displayName: "审查员" });
  const link = formatGroupMemberMentionLink("Codex", codex.memberId);
  const link2 = formatGroupMemberMentionLink("Codex 2", codex2.memberId);
  expect(
    canonicalizeAgentGroupMentions(
      "@Codex 24 tests fail, @Codex 2 please review. Mail @Codex.com, @Codex 2.com, @审查员.公司 or @Codexhost",
      [codex, codex2, review, reviewer],
    ),
  ).toBe(
    `${link} 24 tests fail, ${link2} please review. Mail @Codex.com, @Codex 2.com, @审查员.公司 or @Codexhost`,
  );
});

it("ignores mentions inside indented code blocks while keeping paragraph continuation mentions active", () => {
  const alice = groupMember("alice", { displayName: "Alice" });
  const bob = groupMember("bob", { displayName: "Bob" });
  const aliceLink = formatGroupMemberMentionLink("Alice", alice.memberId);
  const bobLink = formatGroupMemberMentionLink("Bob", bob.memberId);

  const indentedCode = `Example:\n\n    ${aliceLink}\n\t${bobLink}`;
  expect(
    parseGroupMentions({ content: indentedCode, senderType: "user", members: [alice, bob] }),
  ).toEqual({
    memberIds: [],
    mentionAll: false,
    addressed: false,
  });
  expect(canonicalizeAgentGroupMentions("Example:\n\n    @Alice\n\t@Bob", [alice, bob])).toBe(
    "Example:\n\n    @Alice\n\t@Bob",
  );

  const continuation = `请核对：\n    ${aliceLink}`;
  expect(
    parseGroupMentions({ content: continuation, senderType: "user", members: [alice, bob] }),
  ).toEqual({
    memberIds: [alice.memberId],
    mentionAll: false,
    addressed: true,
  });
});

it("treats structured mentions targeting removed members as explicitly addressed without waking anyone", () => {
  const active = groupMember("active", { displayName: "Active" });
  const removed = groupMember("removed", { displayName: "Removed", status: "removed" });
  const removedLink = formatGroupMemberMentionLink("Removed", removed.memberId);

  expect(
    parseGroupMentions({
      content: `${removedLink} please check`,
      senderType: "user",
      members: [active, removed],
    }),
  ).toEqual({
    memberIds: [],
    mentionAll: false,
    addressed: true,
  });
});

it("ignores mentions inside <response-annotations> and routes only from the user request body", () => {
  const alice = groupMember("alice", { displayName: "Alice" });
  const bob = groupMember("bob", { displayName: "Bob" });
  const aliceLink = formatGroupMemberMentionLink("Alice", alice.memberId);
  const bobLink = formatGroupMemberMentionLink("Bob", bob.memberId);

  const annotatedWithExplicitBob = composeAnnotatedMessage(
    [
      {
        text: `Earlier quote mentioning ${aliceLink} and ${formatGroupMemberMentionLink("all", GROUP_MEMBER_MENTION_ALL_TARGET)}`,
        annotation: `Note referencing ${aliceLink}`,
        from: "Alice",
        seq: 3,
      },
    ],
    `${bobLink} please take a look`,
  );
  expect(
    parseGroupMentions({
      content: annotatedWithExplicitBob,
      senderType: "user",
      members: [alice, bob],
    }),
  ).toEqual({
    memberIds: [bob.memberId],
    mentionAll: false,
    addressed: true,
  });

  const annotatedWithoutBodyMention = composeAnnotatedMessage(
    [
      {
        text: `Quoted ${aliceLink} output`,
        from: "Alice",
        seq: 4,
      },
    ],
    "Please summarize this",
  );
  expect(
    parseGroupMentions({
      content: annotatedWithoutBodyMention,
      senderType: "user",
      members: [alice, bob],
    }),
  ).toEqual({
    memberIds: [],
    mentionAll: false,
    addressed: false,
  });
});

it("finds unknown structured group-member:// targets outside code without guessing by display name", () => {
  const alice = groupMember("alice", { displayName: "Alice" });
  const muted = groupMember("muted", { displayName: "Muted", status: "muted" });
  const removed = groupMember("removed", { displayName: "Removed", status: "removed" });
  const unknownA = "00000000-0000-4000-8000-000000000001";
  const unknownB = "00000000-0000-4000-8000-000000000002";

  const content = [
    "```md",
    formatGroupMemberMentionLink("Alice", unknownA),
    "```",
    `Inline \`${formatGroupMemberMentionLink("Alice", unknownA)}\``,
    "",
    `    ${formatGroupMemberMentionLink("Alice", unknownA)}`,
    "",
    [
      formatGroupMemberMentionLink("Alice", alice.memberId),
      formatGroupMemberMentionLink("Alice", "ALICE"),
      formatGroupMemberMentionLink("Muted", muted.memberId),
      formatGroupMemberMentionLink("all", GROUP_MEMBER_MENTION_ALL_TARGET),
      formatGroupMemberMentionLink("Alice", unknownA),
      formatGroupMemberMentionLink("Alice", unknownA),
      formatGroupMemberMentionLink("Removed", removed.memberId),
      formatGroupMemberMentionLink("Other", unknownB),
    ].join(" "),
  ].join("\n");

  expect(findUnknownGroupMentionTargets(content, [alice, muted, removed])).toEqual([
    unknownA,
    removed.memberId,
    unknownB,
  ]);
  expect(
    findUnknownGroupMentionTargets(
      [
        "```ts",
        formatGroupMemberMentionLink("Alice", unknownA),
        "```",
        `Inline \`${formatGroupMemberMentionLink("Alice", unknownB)}\``,
      ].join("\n"),
      [alice],
    ),
  ).toEqual([]);
});
