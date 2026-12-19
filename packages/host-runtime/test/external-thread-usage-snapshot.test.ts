import { describe, expect, it } from "vitest";
import type { HostUsage } from "@codexhost/harness-adapter";
import { storedThreadRecordV1Schema } from "@codexhost/mapping-store";
import { UsageMeter } from "@codexhost/session-runtime/usage-metering";
import {
  deriveExternalThreadUsage,
  extractPersistedUsageValues,
  initialRestoredUsageSnapshot,
  isIncompleteUsageReplayForConfirmedSnapshot,
  nextRestoredUsageSnapshotAfterLiveUsage,
} from "../src/external-thread-usage-snapshot.js";

describe("explicit unknown token totals", () => {
  const nativeSessionRef = {
    harnessId: "deepseek-harness",
    nativeSessionId: "native",
    formatVersion: 1,
  };
  const record = storedThreadRecordV1Schema.parse({
    formatVersion: 1,
    revision: 1,
    hostThreadId: "thread",
    createRequestId: "create",
    harnessId: "deepseek-harness",
    state: "ready",
    nativeSessionRef,
    cwd: "/synthetic",
    title: "usage",
    archived: false,
    transportModelId: "codexhost/deepseek-harness",
    ephemeral: false,
    historyMode: "legacy",
    turnMappings: [],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    usageSnapshot: {
      nativeSessionRef,
      turnCount: 0,
      updatedAtMs: 1,
      values: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
    },
  });

  it.each([false, true])(
    "keeps ordinary partial updates but honors explicit invalidation: %s",
    (unknown) => {
      const usage = {
        contextUsedTokens: 5,
        contextWindowTokens: 200,
        cacheHitRatePercent: 25,
        ...(unknown ? { tokenUsageUnknown: true } : {}),
      } as HostUsage;
      const saved = record.usageSnapshot!;
      expect(initialRestoredUsageSnapshot(record, usage)?.values.inputTokens).toBe(
        unknown ? undefined : 100,
      );
      expect(nextRestoredUsageSnapshotAfterLiveUsage(saved, usage)?.values.inputTokens).toBe(
        unknown ? undefined : 100,
      );
      for (const restored of [
        initialRestoredUsageSnapshot(record, usage),
        nextRestoredUsageSnapshotAfterLiveUsage(saved, usage),
        saved,
      ]) {
        const derived = deriveExternalThreadUsage(
          {
            record,
            latestUsage: usage,
            restoredUsageSnapshot: restored,
            usageMeter: new UsageMeter(),
          },
          { find: () => null },
        );
        expect(derived).toMatchObject({ contextUsedTokens: 5, cacheHitRatePercent: 25 });
        expect(derived?.inputTokens).toBe(unknown ? undefined : 100);
        expect(extractPersistedUsageValues(derived)?.totalTokens).toBe(unknown ? undefined : 120);
        expect(derived).not.toHaveProperty("tokenUsageUnknown");
      }
      expect(
        isIncompleteUsageReplayForConfirmedSnapshot({
          record,
          latestUsage: usage,
          usageHistoryComplete: false,
          hasLiveUsageObservation: false,
          usageSnapshotCleared: false,
        }),
      ).toBe(!unknown);
    },
  );
});
