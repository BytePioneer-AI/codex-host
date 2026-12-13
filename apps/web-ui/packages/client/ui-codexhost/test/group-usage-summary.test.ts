import { describe, expect, it } from "vitest";
import type { GroupMember, GroupMemberUsageSnapshot } from "@codexhost/shared-contracts";
import {
  formatGroupTokens,
  formatGroupUsd,
  resolveContextTone,
  resolveMemberContextPercent,
  summarizeGroupUsage,
} from "../src/client/groups/usage-summary.ts";

const CREATED_AT = "2026-12-13T00:00:00.000Z";

function makeMember(memberId: string, status: GroupMember["status"] = "active"): GroupMember {
  return {
    memberId,
    threadId: `thread-${memberId}`,
    handle: `m-${memberId.slice(-1)}`,
    displayName: `Member ${memberId.slice(-1)}`,
    harnessId: "codex",
    status,
    joinedAtSeq: 0,
    lastDeliveredSeq: 0,
    lastRosterVersion: 1,
    lastMemoryVersion: 0,
    createdAt: CREATED_AT,
  };
}

describe("group usage summary", () => {
  it("sums active member USD costs, skips removed members, and tracks peak context", () => {
    const members = [
      makeMember("22222222-2222-4222-8222-222222222221"),
      makeMember("22222222-2222-4222-8222-222222222222"),
      makeMember("22222222-2222-4222-8222-222222222223", "removed"),
    ];
    const snapshots = new Map<string, GroupMemberUsageSnapshot>([
      [
        members[0]!.memberId,
        {
          memberId: members[0]!.memberId,
          threadId: members[0]!.threadId,
          harnessId: "codex",
          usage: {
            contextUsedTokens: 100_000,
            contextWindowTokens: 200_000,
            totalCostUsd: 1.25,
          },
          compactSupported: true,
        },
      ],
      [
        members[1]!.memberId,
        {
          memberId: members[1]!.memberId,
          threadId: members[1]!.threadId,
          harnessId: "claude-code",
          usage: {
            contextUsedTokens: 184_000,
            contextWindowTokens: 200_000,
            totalCostUsd: 2.3,
          },
          compactSupported: true,
        },
      ],
      [
        members[2]!.memberId,
        {
          memberId: members[2]!.memberId,
          threadId: members[2]!.threadId,
          harnessId: "codex",
          usage: { totalCostUsd: 99 },
        },
      ],
    ]);

    const summary = summarizeGroupUsage(members, snapshots);
    expect(summary.totalCostUsd).toBeCloseTo(3.55, 6);
    expect(summary.isCostLowerBound).toBe(false);
    expect(summary.pricedMemberCount).toBe(2);
    expect(summary.activeMemberCount).toBe(2);
    expect(summary.maxContextPercent).toBeCloseTo(92, 6);
    expect(summary.maxContextTone).toBe("critical");
    expect(summary.highContextCount).toBe(1);
    expect(formatGroupUsd(summary.totalCostUsd!, summary.isCostLowerBound)).toBe("$3.55");
  });

  it("marks total cost as lower bound when a member has unpricedModels or failed/unpriced usage", () => {
    const members = [
      makeMember("22222222-2222-4222-8222-222222222221"),
      makeMember("22222222-2222-4222-8222-222222222222"),
    ];
    const snapshots = new Map<string, GroupMemberUsageSnapshot>([
      [
        members[0]!.memberId,
        {
          memberId: members[0]!.memberId,
          threadId: members[0]!.threadId,
          harnessId: "codex",
          usage: { totalCostUsd: 0.456 },
        },
      ],
      [
        members[1]!.memberId,
        {
          memberId: members[1]!.memberId,
          threadId: members[1]!.threadId,
          harnessId: "claude-code",
          usage: null,
          error: "Remote offline",
        },
      ],
    ]);

    const summary = summarizeGroupUsage(members, snapshots);
    expect(summary.totalCostUsd).toBeCloseTo(0.456, 6);
    expect(summary.isCostLowerBound).toBe(true);
    expect(formatGroupUsd(summary.totalCostUsd!, summary.isCostLowerBound)).toBe("≥$0.456");
  });

  it("omits USD total when no member is priced and keeps Credits separate", () => {
    const members = [makeMember("22222222-2222-4222-8222-222222222221")];
    const snapshots = new Map<string, GroupMemberUsageSnapshot>([
      [
        members[0]!.memberId,
        {
          memberId: members[0]!.memberId,
          threadId: members[0]!.threadId,
          harnessId: "copilot",
          usage: { totalCredits: 12.5, contextUsagePercent: 78 },
        },
      ],
    ]);

    const summary = summarizeGroupUsage(members, snapshots);
    expect(summary.totalCostUsd).toBeUndefined();
    expect(summary.totalCredits).toBe(12.5);
    expect(summary.maxContextTone).toBe("warn");
  });

  it("formats tokens and resolves context percent and tones cleanly", () => {
    expect(formatGroupTokens(850)).toBe("850");
    expect(formatGroupTokens(136_400)).toBe("136.4K");
    expect(formatGroupTokens(1_250_000)).toBe("1.3M");
    expect(
      resolveMemberContextPercent({ contextUsedTokens: 150_000, contextWindowTokens: 200_000 }),
    ).toBe(75);
    expect(resolveContextTone(74.9)).toBe("normal");
    expect(resolveContextTone(75)).toBe("warn");
    expect(resolveContextTone(90)).toBe("critical");
  });
});
