import { afterEach, describe, expect, it, vi } from "vitest";
import type { GroupMessage, GroupRoom } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { groupsApi } from "../src/client/groups/api.ts";
import {
  collectInlineSteerReceipts,
  extractInlineSteerReceipt,
  mergeSteerReceiptsForSeq,
} from "../src/client/groups/group-system-notice.ts";
import en from "../src/client/groups/locales/en.json";
import { GroupStore } from "../src/client/groups/store.ts";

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
  roomId: "room-steer-1",
  title: "Release Squad",
  defaultCwd: "/synthetic",
  createdAt: "2026-12-19T00:00:00.000Z",
  updatedAt: "2026-12-19T00:00:00.000Z",
  lastSeq: 12,
  rosterVersion: 1,
  memoryVersion: 0,
  members: [
    {
      memberId: "m-alice",
      threadId: "t-alice",
      harnessId: "codex",
      displayName: "Alice",
      handle: "alice",
      status: "active",
      joinedAtSeq: 0,
      lastDeliveredSeq: 9,
      lastRosterVersion: 1,
      lastMemoryVersion: 0,
      steeredSeqs: [10],
    },
    {
      memberId: "m-bob",
      threadId: "t-bob",
      harnessId: "pi",
      displayName: "Bob",
      handle: "bob",
      status: "active",
      joinedAtSeq: 0,
      lastDeliveredSeq: 9,
      lastRosterVersion: 1,
      lastMemoryVersion: 0,
    },
  ],
} as unknown as GroupRoom;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("inline steer delivery receipts", () => {
  it("records real postMessage steerResults and steerWake status through GroupStore with error semantics", async () => {
    const store = new GroupStore({
      selectGroupPanel: () => {},
      closeGroupPanelIfActive: () => {},
      openNativeThread: () => {},
      isGroupPanelActive: () => true,
      markMemberSessionsRead: () => {},
    });
    const postedMessage: GroupMessage = {
      messageId: "msg-12",
      roomId: sampleRoom.roomId,
      seq: 12,
      senderType: "user",
      content: "@!Alice @!Bob check CI",
      mentionedMemberIds: ["m-alice", "m-bob"],
      hopCount: 0,
      createdAt: "2026-12-19T06:22:00.000Z",
    };

    vi.spyOn(groupsApi, "postMessage").mockResolvedValueOnce({
      room: { ...sampleRoom, lastSeq: 12 },
      message: postedMessage,
      awakenedMemberIds: ["m-alice", "m-bob"],
      steerResults: [
        { memberId: "m-alice", status: "inserted" },
        { memberId: "m-bob", status: "queued" },
      ],
    });

    await store.postMessage({
      roomId: sampleRoom.roomId,
      content: postedMessage.content,
      targetMemberIds: ["m-alice", "m-bob"],
      steer: { memberIds: ["m-alice", "m-bob"] },
    });

    const afterPost = collectInlineSteerReceipts({
      messages: store.store.getSnapshot().messagesByRoom[sampleRoom.roomId] ?? [],
      room: sampleRoom,
      recordedReceiptsBySeq: store.store.getSnapshot().steerReceiptsByRoom[sampleRoom.roomId],
      t,
    });
    expect(afterPost.get(10)).toEqual({
      parts: [{ text: "Steered Alice", isError: false }],
      text: "Steered Alice",
      isError: false,
    });
    expect(afterPost.get(12)).toEqual({
      parts: [
        { text: "Steered Alice", isError: false },
        { text: "Queued for Bob", isError: false },
      ],
      text: "Steered Alice · Queued for Bob",
      isError: false,
    });

    // Queue-dock steerWake upgrades Bob from queued -> unconfirmed and preserves error semantics.
    vi.spyOn(groupsApi, "steerWake").mockResolvedValueOnce({
      room: { ...sampleRoom, lastSeq: 13 },
      steered: false,
      status: "unconfirmed",
    });

    await store.steerWake({
      roomId: sampleRoom.roomId,
      memberId: "m-bob",
      triggerSeq: 12,
    });

    const afterSteerWake = collectInlineSteerReceipts({
      messages: [
        postedMessage,
        // Host-persisted unconfirmed system notice deduplicates with the recorded unconfirmed entry.
        {
          senderType: "system",
          seq: 13,
          content:
            "Could not confirm delivery of #12 to Bob. Check the member's Turn before resending.",
        },
      ],
      room: sampleRoom,
      recordedReceiptsBySeq: store.store.getSnapshot().steerReceiptsByRoom[sampleRoom.roomId],
      t,
    });
    expect(afterSteerWake.get(12)).toEqual({
      parts: [
        { text: "Steered Alice", isError: false },
        { text: "Steer unconfirmed (Bob)", isError: true },
      ],
      text: "Steered Alice · Steer unconfirmed (Bob)",
      isError: true,
    });
  });

  it("merges per (seq, member) with unconfirmed > inserted > queued across reloads and clients", () => {
    // Reload / cross-client case: recordedReceiptsBySeq is empty, host retained steeredSeqs=[10]
    // for replay protection, and persisted an unconfirmed system notice for Alice.
    const afterReloadUnconfirmed = collectInlineSteerReceipts({
      messages: [
        {
          senderType: "system",
          content:
            "Could not confirm delivery of #10 to Alice. Check the member's Turn before resending.",
        },
      ],
      room: sampleRoom,
      t,
    });
    expect(afterReloadUnconfirmed.get(10)).toEqual({
      parts: [{ text: "Steer unconfirmed (Alice)", isError: true }],
      text: "Steer unconfirmed (Alice)",
      isError: true,
    });

    // Cross-client upgrade: client A still holds a local queued receipt, while room.members[].steeredSeqs
    // now reflects that client B successfully steered Alice on #10.
    const upgradedFromQueued = collectInlineSteerReceipts({
      messages: [],
      room: sampleRoom,
      recordedReceiptsBySeq: {
        10: [{ memberId: "m-alice", status: "queued" }],
      },
      t,
    });
    expect(upgradedFromQueued.get(10)).toEqual({
      parts: [{ text: "Steered Alice", isError: false }],
      text: "Steered Alice",
      isError: false,
    });
  });

  it("extracts host unconfirmed steer notices and #seq -> system notices while ignoring non-receipts", () => {
    expect(
      mergeSteerReceiptsForSeq(
        [{ memberId: "m-bob", status: "queued" }],
        [{ memberId: "m-bob", status: "inserted" }],
      ),
    ).toEqual([{ memberId: "m-bob", status: "inserted" }]);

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
      isError: true,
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
