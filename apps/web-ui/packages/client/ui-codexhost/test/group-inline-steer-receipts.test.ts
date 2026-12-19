import { describe, expect, it } from "vitest";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  collectInlineSteerReceipts,
  extractInlineSteerReceipt,
  mergeSteerReceiptsForSeq,
} from "../src/client/groups/group-system-notice.ts";
import { en } from "../src/client/groups/locales.ts";

const t = ((key: keyof typeof en, params?: Record<string, string | number>) => {
  let out: string = en[key];
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      out = out.replaceAll(`{${k}}`, String(v));
    }
  }
  return out;
}) as TranslateNS<"codexhostGroups">;

const sampleRoom = {
  members: [
    {
      memberId: "m-alice",
      displayName: "Alice",
      handle: "alice",
      steeredSeqs: [10],
    },
    {
      memberId: "m-bob",
      displayName: "Bob",
      handle: "bob",
    },
  ],
} as Parameters<typeof collectInlineSteerReceipts>[0]["room"];

describe("inline steer delivery receipts", () => {
  it("distinguishes inserted, queued, and unconfirmed steerResults and merges status upgrades", () => {
    const initial = mergeSteerReceiptsForSeq(undefined, [
      { memberId: "m-alice", status: "inserted" },
      { memberId: "m-bob", status: "queued" },
    ]);
    const upgraded = mergeSteerReceiptsForSeq(initial, [
      { memberId: "m-bob", status: "unconfirmed" },
    ]);

    const receipts = collectInlineSteerReceipts({
      messages: [
        { senderType: "user", seq: 12, content: "@!Alice @!Bob check CI" },
        {
          senderType: "system",
          seq: 13,
          content:
            "Could not confirm delivery of #12 to Bob. Check the member's Turn before resending.",
        },
      ],
      room: sampleRoom,
      recordedReceiptsBySeq: {
        12: upgraded,
        14: [{ memberId: "m-bob", status: "queued" }],
      },
      t,
    });

    expect(receipts.get(10)).toBe("Steered Alice");
    expect(receipts.get(12)).toBe("Steered Alice · Steer unconfirmed (Bob)");
    expect(receipts.get(14)).toBe("Queued for Bob");
  });

  it("extracts host unconfirmed steer notices and #seq -> system notices while ignoring non-receipts", () => {
    expect(
      extractInlineSteerReceipt(
        {
          senderType: "system",
          content:
            "Could not confirm delivery of #18 to Alice. Check the member's Turn before resending.",
        },
        t,
      ),
    ).toEqual({
      targetSeq: 18,
      memberName: "Alice",
      status: "unconfirmed",
      text: "Steer unconfirmed (Alice)",
    });

    expect(
      extractInlineSteerReceipt(
        {
          senderType: "system",
          replyToSeq: 12,
          content: "#12 → Alice\u3000steered",
        },
        t,
      ),
    ).toEqual({
      targetSeq: 12,
      text: "Alice steered",
    });

    expect(
      extractInlineSteerReceipt(
        {
          senderType: "system",
          replyToSeq: 12,
          content: "Ordinary system notice without arrow prefix",
        },
        t,
      ),
    ).toBeNull();

    expect(
      extractInlineSteerReceipt(
        {
          senderType: "agent",
          replyToSeq: 12,
          content: "#12 → agent message should not be folded",
        },
        t,
      ),
    ).toBeNull();

    expect(
      extractInlineSteerReceipt(
        {
          senderType: "system",
          replyToSeq: 12,
          content: "#12 →   ",
        },
        t,
      ),
    ).toBeNull();
  });
});
