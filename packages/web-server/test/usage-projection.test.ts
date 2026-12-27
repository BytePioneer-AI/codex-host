import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  hostThreadIdSchema,
  threadUsageInspectionSchema,
  type ThreadUsageInspection,
} from "@codexhost/shared-contracts";

import { defaultProjections, SessionLog } from "../src/session-log.ts";
import {
  applyUsageProjections,
  inspectThreadUsageWithSubagents,
  projectTokenUsage,
  projectUncachedInputTokens,
} from "../src/usage-projection.ts";

describe("usage projection", () => {
  it("derives uncached input from an authoritative total", () => {
    assert.equal(
      projectUncachedInputTokens({
        inputTokens: 100,
        cachedInputTokens: 900,
        cacheWriteInputTokens: 50,
        outputTokens: 40,
        totalTokens: 1_090,
      }),
      100,
    );
  });

  it("supports normalized Host input when a total is unavailable", () => {
    assert.equal(
      projectUncachedInputTokens({
        inputTokens: 1_050,
        cachedInputTokens: 900,
        cacheWriteInputTokens: 50,
      }),
      100,
    );
  });

  it("does not guess the input convention without an authoritative total", () => {
    assert.equal(
      projectUncachedInputTokens({
        inputTokens: 100,
        cachedInputTokens: 900,
        cacheWriteInputTokens: 50,
      }),
      null,
    );
  });

  it("keeps real zero-cache input distinguishable from unknown cache buckets", () => {
    assert.deepEqual(
      projectTokenUsage({
        inputTokens: 100,
        outputTokens: 40,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
      }),
      { uncachedInputTokens: 100, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0 },
    );
    for (const usage of [
      null,
      { inputTokens: 100, outputTokens: 40 },
      { inputTokens: 100, outputTokens: 40, cachedInputTokens: 90 },
      { inputTokens: 100, outputTokens: 40, cacheWriteInputTokens: 0 },
      { totalTokens: 140, outputTokens: 40 },
      { inputTokens: 100, cachedInputTokens: 90, cacheWriteInputTokens: 0 },
    ]) {
      assert.deepEqual(projectTokenUsage(usage), defaultProjections().tokenUsage);
    }
  });

  it("projects complete normalized and older CH Pi counts identically", () => {
    for (const inputTokens of [100, 1_050]) {
      const projected = projectTokenUsage({
        inputTokens,
        cachedInputTokens: 900,
        cacheWriteInputTokens: 50,
        outputTokens: 40,
        totalTokens: 1_090,
      });
      assert.deepEqual(projected, {
        uncachedInputTokens: 100,
        cacheReadTokens: 900,
        cacheWriteTokens: 50,
        outputTokens: 40,
      });
      assert.equal(
        projected.cacheReadTokens /
          (projected.uncachedInputTokens + projected.cacheReadTokens + projected.cacheWriteTokens),
        900 / 1_050,
      );
    }
  });

  it("clears a stale generic meter but preserves authoritative Host cache rates", () => {
    const log = new SessionLog(
      { version: 4, id: "usage-test", createdAt: 0, isSeeded: false },
      {
        readLines: () => [],
        readJson: (_path, fallback) => fallback,
        writeLines: () => {},
        writeJson: () => {},
        appendLine: () => {},
      },
      () => {},
    );
    applyUsageProjections(log, {
      threadId: hostThreadIdSchema.parse("usage-test"),
      usage: {
        inputTokens: 100,
        cachedInputTokens: 90,
        cacheWriteInputTokens: 0,
        outputTokens: 40,
      },
    });
    const usage = {
      inputTokens: 144_252,
      outputTokens: 32_294,
      cacheHitRatePercent: 99.51685747295453,
      sessionCacheHitRatePercent: 97.56966586569621,
    };
    applyUsageProjections(log, { threadId: hostThreadIdSchema.parse("usage-test"), usage });
    assert.deepEqual(log.projections.tokenUsage, defaultProjections().tokenUsage);
    assert.deepEqual(log.projections.codexhostUsage, { usage });
  });

  it("projects accountBalance alongside usage or on its own and clears empty projections", () => {
    const log = new SessionLog(
      { version: 4, id: "usage-test", createdAt: 0, isSeeded: false },
      {
        readLines: () => [],
        readJson: (_path, fallback) => fallback,
        writeLines: () => {},
        writeJson: () => {},
        appendLine: () => {},
      },
      () => {},
    );
    const threadId = hostThreadIdSchema.parse("usage-test");
    const accountBalance = { amount: 355.14, currency: "credits" as const };
    const usage = { inputTokens: 10, outputTokens: 5 };

    applyUsageProjections(log, { threadId, usage, accountBalance });
    assert.deepEqual(log.projections.codexhostUsage, { usage, accountBalance });

    applyUsageProjections(log, { threadId, usage: null, accountBalance });
    assert.deepEqual(log.projections.codexhostUsage, { usage: null, accountBalance });

    applyUsageProjections(log, { threadId, usage: null });
    assert.equal(log.projections.codexhostUsage, null);
  });

  it("projects subagentRollup alongside accountBalance and falls back when an older Host rejects includeSubagents", async () => {
    const log = new SessionLog(
      { version: 4, id: "usage-rollup-test", createdAt: 0, isSeeded: false },
      {
        readLines: () => [],
        readJson: (_path, fallback) => fallback,
        writeLines: () => {},
        writeJson: () => {},
        appendLine: () => {},
      },
      () => {},
    );
    const inspection: ThreadUsageInspection = threadUsageInspectionSchema.parse({
      threadId: hostThreadIdSchema.parse("usage-rollup-test"),
      usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
      accountBalance: { amount: 355.14, currency: "credits" },
      subagentRollup: {
        subagentCount: 1,
        inputTokens: 150,
        cachedInputTokens: 30,
        cacheWriteInputTokens: 0,
        outputTokens: 60,
        totalTokens: 210,
        totalCostUsd: 15,
        costSource: "publicPrice",
        incomplete: false,
        self: {
          inputTokens: 100,
          cachedInputTokens: 20,
          cacheWriteInputTokens: 0,
          outputTokens: 40,
          totalTokens: 140,
          totalCostUsd: 10,
          costSource: "publicPrice",
        },
        subagents: [
          {
            threadId: "sub-1",
            parentThreadId: "usage-rollup-test",
            depth: 1,
            title: "Subagent A",
            inputTokens: 50,
            cachedInputTokens: 10,
            cacheWriteInputTokens: 0,
            outputTokens: 20,
            totalTokens: 70,
            totalCostUsd: 5,
            costSource: "publicPrice",
          },
        ],
      },
    });
    applyUsageProjections(log, inspection);
    const { threadId, usage, accountBalance, subagentRollup } = inspection;
    assert.deepEqual(log.projections.codexhostUsage, { usage, accountBalance, subagentRollup });
    applyUsageProjections(log, { threadId, usage: null, subagentRollup });
    assert.deepEqual(log.projections.codexhostUsage, { usage: null, subagentRollup });

    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const legacyRequester = {
      async request(method: string, params: Record<string, unknown>) {
        calls.push({ method, params });
        if (params.includeSubagents) {
          throw Object.assign(new Error("Invalid Thread Usage inspection params"), {
            code: -32602,
          });
        }
        return { threadId: params.threadId, usage: null };
      },
    };
    await inspectThreadUsageWithSubagents(legacyRequester, "t-1");
    await inspectThreadUsageWithSubagents(legacyRequester, "t-2");
    assert.deepEqual(calls, [
      {
        method: "codexhost/thread/usage/inspect",
        params: { threadId: "t-1", includeSubagents: true },
      },
      { method: "codexhost/thread/usage/inspect", params: { threadId: "t-1" } },
      { method: "codexhost/thread/usage/inspect", params: { threadId: "t-2" } },
    ]);

    // An unrelated -32602 (where legacy fallback also fails) must NOT blacklist the requester.
    const unrelatedCalls: Array<Record<string, unknown>> = [];
    const strictModernRequester = {
      async request(_method: string, params: Record<string, unknown>) {
        unrelatedCalls.push(params);
        if (params.threadId === "bad-id") {
          throw Object.assign(new Error("Invalid Thread Usage inspection params"), {
            code: -32602,
          });
        }
        return { threadId: params.threadId, usage: null };
      },
    };
    await assert.rejects(() => inspectThreadUsageWithSubagents(strictModernRequester, "bad-id"));
    await inspectThreadUsageWithSubagents(strictModernRequester, "good-id");
    assert.deepEqual(unrelatedCalls, [
      { threadId: "bad-id", includeSubagents: true },
      { threadId: "bad-id" },
      { threadId: "good-id", includeSubagents: true },
    ]);
  });
});
