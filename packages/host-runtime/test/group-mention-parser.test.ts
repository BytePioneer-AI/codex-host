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
