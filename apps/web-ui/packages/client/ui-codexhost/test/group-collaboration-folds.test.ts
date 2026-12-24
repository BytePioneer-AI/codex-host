import type { GroupMember, GroupMessage, GroupRoom } from "@codexhost/shared-contracts";
import { describe, expect, it } from "vitest";
import {
  foldCollaboration,
  foldingLeaderId,
  foldSenderNames,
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
    // A trigger outside the loaded history gives no evidence that the user asked.
    expect(fold([agent(9, "amy", { triggerSeq: 1 })]).foldByRowId.size).toBe(1);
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
});
