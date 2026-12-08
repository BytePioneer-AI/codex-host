import { describe, expect, it } from "vitest";
import { composeAnnotatedMessage, type GroupMessage } from "@codexhost/shared-contracts";
import {
  buildAgentReplyAnnotationsMap,
  parseGroupAnnotatedContent,
} from "../src/client/groups/response-annotations.tsx";

function makeMessage(
  seq: number,
  senderType: GroupMessage["senderType"],
  content: string,
  extra?: Partial<GroupMessage>,
): GroupMessage {
  return {
    roomId: "room-1",
    seq,
    senderType,
    content,
    mentionedMemberIds: [],
    hopCount: 0,
    createdAt: "2026-12-08T00:00:00.000Z",
    ...extra,
  };
}

describe("parseGroupAnnotatedContent", () => {
  it("preserves leading indentation in the request body while parsing annotations", () => {
    const composed = composeAnnotatedMessage(
      [{ text: "quoted line", annotation: "fix indent", from: "Alice", seq: 2 }],
      "    first\n        second",
    );
    expect(parseGroupAnnotatedContent(composed)).toEqual({
      annotations: [{ text: "quoted line", annotation: "fix indent", from: "Alice", seq: 2 }],
      body: "    first\n        second",
    });
  });
});

describe("buildAgentReplyAnnotationsMap", () => {
  it("resolves relay chains through the triggering agent message even when later user annotations arrive", () => {
    const annA = [{ text: "Quote A", annotation: "Note A", from: "Alice", seq: 1 }];
    const annB = [{ text: "Quote B", annotation: "Note B", from: "Charlie", seq: 2 }];
    const messages: GroupMessage[] = [
      makeMessage(1, "user", composeAnnotatedMessage(annA, "@Alice check A")),
      makeMessage(2, "agent", "Handing off to @Bob", { triggerSeq: 1 }),
      makeMessage(3, "user", composeAnnotatedMessage(annB, "@Charlie check B")),
      makeMessage(4, "agent", 'Addressed :codex-annotation{index="1"}', { triggerSeq: 2 }),
    ];

    const resolved = buildAgentReplyAnnotationsMap(messages);
    expect(resolved.get(2)).toEqual(annA);
    expect(resolved.get(4)).toEqual(annA);
  });

  it("never falls back to user annotations posted after triggerSeq", () => {
    const annA = [{ text: "Earlier quote", from: "Alice", seq: 1 }];
    const annB = [{ text: "Later quote", from: "Bob", seq: 4 }];
    const messages: GroupMessage[] = [
      makeMessage(1, "user", "Plain opening question"),
      makeMessage(2, "user", composeAnnotatedMessage(annB, "@Bob later annotated message")),
      makeMessage(3, "agent", "Replying to plain opening question", { triggerSeq: 1 }),
      makeMessage(4, "user", composeAnnotatedMessage(annA, "@Alice annotated first")),
      makeMessage(5, "user", "@Alice plain follow-up in merged wake"),
      makeMessage(6, "user", composeAnnotatedMessage(annB, "@Bob even later annotation")),
      makeMessage(7, "agent", "Replying to coalesced wake ending at seq 5", { triggerSeq: 5 }),
    ];

    const resolved = buildAgentReplyAnnotationsMap(messages);
    expect(resolved.get(3)).toBeUndefined();
    expect(resolved.get(7)).toEqual(annA);
  });

  it("retains nearest preceding fallback for legacy agent replies without triggerSeq", () => {
    const annA = [{ text: "Legacy quote", from: "Alice", seq: 1 }];
    const messages: GroupMessage[] = [
      makeMessage(1, "user", composeAnnotatedMessage(annA, "@Alice please check")),
      makeMessage(2, "agent", 'Handled :codex-annotation{index="1"}'),
    ];

    const resolved = buildAgentReplyAnnotationsMap(messages);
    expect(resolved.get(2)).toEqual(annA);
  });
});
