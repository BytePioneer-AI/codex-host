import { expect, it } from "vitest";
import { parseGroupMentions } from "../src/group-mention-parser.js";
import { groupMember } from "./group-chat-fixture.js";

it("matches bounded prose mentions, not Markdown code, emails, scoped paths, or repeated handles", () => {
  const pi = groupMember("pi");
  const reviewer = groupMember("reviewer");
  const decoy = groupMember("decoy");
  const content = [
    "````ts",
    "```",
    "@decoy",
    "````",
    "~~~",
    "@decoy",
    "~~~",
    "> ```ts",
    "> @decoy",
    "> ```",
    "- ~~~",
    "  @decoy",
    "  ~~~",
    "``const `x` = '@decoy'`` and `@decoy` and `line",
    "@decoy`",
    "Email foo@decoy.com or <@decoy.dev>; import @decoy/pkg. Talk to (@PI), @pi, and @reviewer.",
  ].join("\n");
  expect(
    parseGroupMentions({ content, senderType: "user", members: [pi, reviewer, decoy] }),
  ).toEqual({
    memberIds: [pi.memberId, reviewer.memberId],
    mentionAll: false,
    addressed: true,
  });
});

it("broadcasts only for humans and excludes self, muted, and removed members", () => {
  const pi = groupMember("pi");
  const other = groupMember("other");
  const members = [
    pi,
    other,
    groupMember("muted", { status: "muted" }),
    groupMember("removed", { status: "removed" }),
  ];
  const content = "@all @所有人 @pi @muted @removed";
  expect(parseGroupMentions({ content, senderType: "user", members })).toMatchObject({
    memberIds: [pi.memberId, other.memberId],
    mentionAll: true,
  });
  expect(
    parseGroupMentions({ content, senderType: "agent", senderMemberId: pi.memberId, members }),
  ).toMatchObject({
    memberIds: [],
    mentionAll: false,
  });
});

it("matches Unicode/Chinese @displayName and spaced names (longest-first) while still ignoring code", () => {
  const lead = groupMember("role-b7a01358", { displayName: "指挥者" });
  const ag1 = groupMember("antigravity", { displayName: "Antigravity" });
  const ag2 = groupMember("antigravity-2", { displayName: "Antigravity 2" });
  const content = "请`@指挥者`留在代码里，正文里让@指挥者帮我看下，再叫 @Antigravity 2 一起核对。";
  expect(parseGroupMentions({ content, senderType: "user", members: [lead, ag1, ag2] })).toEqual({
    memberIds: [lead.memberId, ag2.memberId],
    mentionAll: false,
    addressed: true,
  });
});

it("does not split @All prefix of a full displayName into broadcast and prioritizes displayName over handle", () => {
  const allHands = groupMember("all-hands", { displayName: "All Hands" });
  const aliceByName = groupMember("worker", { displayName: "Alice" });
  const bobByHandle = groupMember("alice", { displayName: "Bob" });
  expect(
    parseGroupMentions({
      content: "Hey @All Hands and @Alice please check",
      senderType: "user",
      members: [allHands, aliceByName, bobByHandle],
    }),
  ).toEqual({
    memberIds: [allHands.memberId, aliceByName.memberId],
    mentionAll: false,
    addressed: true,
  });
});
