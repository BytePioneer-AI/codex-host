import {
  GROUP_MEMBER_MENTION_ALL_TARGET,
  formatGroupMemberMentionLink,
  stripGroupMentionLinks,
} from "@codexhost/shared-contracts";
import { expect, it } from "vitest";
import { parseGroupMentions } from "../src/group-mention-parser.js";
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
    mentionAll: true,
  });
  expect(
    parseGroupMentions({ content, senderType: "agent", senderMemberId: pi.memberId, members }),
  ).toMatchObject({
    memberIds: [],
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
