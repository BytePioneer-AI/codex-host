import { describe, expect, it } from "vitest";
import {
  collectInlineSteerReceipts,
  extractInlineSteerReceipt,
} from "../src/client/groups/group-system-notice.ts";

describe("inline steer delivery receipts", () => {
  it("extracts and aggregates #seq -> system receipts while ignoring ordinary messages", () => {
    const messages = [
      { senderType: "user" as const, seq: 12, content: "@!Alice please check CI" },
      {
        senderType: "system" as const,
        seq: 13,
        replyToSeq: 12,
        content: "#12 → Alice\u3000steered",
      },
      {
        senderType: "system" as const,
        seq: 14,
        replyToSeq: 12,
        content: "#12 → Bob steered",
      },
      {
        senderType: "system" as const,
        seq: 15,
        replyToSeq: 12,
        content: "Ordinary system notice without arrow prefix",
      },
      {
        senderType: "agent" as const,
        seq: 16,
        replyToSeq: 12,
        content: "#12 → agent message should not be folded",
      },
      {
        senderType: "system" as const,
        seq: 17,
        replyToSeq: 12,
        content: "#12 →   ",
      },
    ];

    expect(extractInlineSteerReceipt(messages[1]!)).toEqual({
      targetSeq: 12,
      text: "Alice steered",
    });
    expect(extractInlineSteerReceipt(messages[3]!)).toBeNull();
    expect(extractInlineSteerReceipt(messages[4]!)).toBeNull();
    expect(extractInlineSteerReceipt(messages[5]!)).toBeNull();

    const collected = collectInlineSteerReceipts(messages);
    expect(collected.get(12)).toBe("Alice steered · Bob steered");
    expect(collected.size).toBe(1);
  });
});
