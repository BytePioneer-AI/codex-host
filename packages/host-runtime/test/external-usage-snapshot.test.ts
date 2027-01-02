import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { FakeHarnessAdapter, FakeHarnessSession } from "@codexhost/harness-adapter/testing";
import {
  IDLE_RELEASE_SETTINGS_METHOD,
  harnessIdSchema,
  hostThreadIdSchema,
  hostTurnIdSchema,
  nativeSessionRefSchema,
  nativeTurnRefSchema,
  threadUsageInspectionSchema,
} from "@codexhost/shared-contracts";
import { MappingStore, storedThreadRecordV1Schema } from "@codexhost/mapping-store";
import { ModelPriceCatalog } from "../src/model-prices.js";
import { persistedThreadUsage } from "../src/external-thread-runtime.js";
import {
  closeFixture,
  createFixture,
  startPiThread,
  startPiTurn,
  stopFixture,
  turnEvent,
  writeRequest,
} from "./app-server-host-fixture.js";

const MINUTE = 60_000;
const PRICED_MODEL = "claude-sonnet-4-5";

async function expectedBundledCost(
  prices: ModelPriceCatalog,
  model: string,
  inputTokens: number,
  cachedInputTokens: number,
  outputTokens: number,
): Promise<number> {
  const price = (await prices.lookup()).find(model);
  if (!price) throw new Error(`Missing bundled price for ${model}`);
  return (
    ((inputTokens - cachedInputTokens) * price.input +
      cachedInputTokens * (price.cacheRead ?? 0) +
      outputTokens * price.output) /
    1_000_000
  );
}

describe("external thread persisted usage snapshot", () => {
  it.each([false, true])(
    "sanitizes inspection fallback when price lookup fails: context=%s",
    async (withContext) => {
      const prices = new ModelPriceCatalog();
      const f = createFixture({ modelPrices: prices });
      try {
        const threadId = await startPiThread(f);
        const turnId = await startPiTurn(f, threadId, 8_000);
        await f.collector.waitFor((m) => turnEvent(m, "turn/started", turnId));
        vi.spyOn(prices, "lookup").mockRejectedValue(new Error("fixture price lookup unavailable"));
        f.adapter.sessions[0]!.publishUsage({
          tokenUsageUnknown: true,
          cacheHitRatePercent: 25,
          ...(withContext ? { contextUsedTokens: 5, contextWindowTokens: 200 } : {}),
        });
        let nextId = 8_001;
        await vi.waitFor(async () => {
          const id = nextId++;
          writeRequest(f.desktopInput, {
            id,
            method: "codexhost/thread/usage/inspect",
            params: { threadId },
          });
          const reply = await f.collector.waitFor((m) => m.id === id);
          expect(reply).not.toHaveProperty("error");
          const usage = threadUsageInspectionSchema.parse(reply.result).usage;
          expect(usage?.cacheHitRatePercent).toBe(25);
          expect(usage?.inputTokens).toBeUndefined();
          expect(usage).not.toHaveProperty("tokenUsageUnknown");
          if (withContext) {
            expect(usage?.contextUsedTokens).toBe(5);
          }
        });
      } finally {
        await stopFixture(f);
      }
    },
  );

  it.each([false, true])(
    "persists explicit unknown token totals across cold recovery and live clears: context=%s",
    async (withContext) => {
      const first = createFixture();
      let second: ReturnType<typeof createFixture> | undefined;
      let third: ReturnType<typeof createFixture> | undefined;
      let firstClosed = false;
      let secondClosed = false;
      let id = 7_000;
      const inspect = async (f: ReturnType<typeof createFixture>, threadId: string) => {
        const requestId = id++;
        writeRequest(f.desktopInput, {
          id: requestId,
          method: "codexhost/thread/usage/inspect",
          params: { threadId },
        });
        return threadUsageInspectionSchema.parse(
          (await f.collector.waitFor((m) => m.id === requestId)).result,
        ).usage;
      };
      try {
        const threadId = await startPiThread(first);
        const turnId = await startPiTurn(first, threadId, id++);
        await first.collector.waitFor((m) => turnEvent(m, "turn/started", turnId));
        const session = first.adapter.sessions[0]!;
        session.publishUsage({ inputTokens: 100, outputTokens: 20, totalTokens: 120 });
        session.succeedTurn();
        await first.collector.waitFor((m) => turnEvent(m, "turn/completed", turnId));
        const nativeRef = session.initialState.nativeRef!;
        const snapshot = session.persistedSnapshot();
        await closeFixture(first);
        firstClosed = true;
        const unknown = {
          tokenUsageUnknown: true as const,
          ...(withContext
            ? { contextUsedTokens: 5, contextWindowTokens: 200, cacheHitRatePercent: 25 }
            : {}),
        };
        const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
        vi.spyOn(adapter, "open").mockImplementation(async () => {
          const resumed = new FakeHarnessSession(
            adapter.harnessId,
            adapter.catalog,
            adapter.catalog.defaultModel,
            nativeRef,
            snapshot,
            true,
            "/synthetic",
            true,
            undefined,
            unknown,
          );
          adapter.sessions.push(resumed);
          return { ok: true, value: resumed };
        });
        second = createFixture({
          mappingStoreDirectory: first.mappingStoreDirectory,
          externalAdapters: new Map([[adapter.harnessId, adapter]]),
        });
        const resumeId = id++;
        writeRequest(second.desktopInput, {
          id: resumeId,
          method: "thread/resume",
          params: { threadId },
        });
        const reply = await second.collector.waitFor((m) => m.id === resumeId);
        expect(reply).not.toHaveProperty("error");
        expect((await inspect(second, threadId))?.inputTokens).toBeUndefined();
        const resumed = adapter.sessions[0]!;
        resumed.emitEvent({ type: "usage.history", complete: false });
        resumed.publishUsage({ inputTokens: 0, outputTokens: 0 });
        await vi.waitFor(async () =>
          expect((await inspect(second!, threadId))?.inputTokens).toBe(0),
        );
        resumed.publishUsage(unknown);
        await vi.waitFor(async () =>
          expect((await inspect(second!, threadId))?.inputTokens).toBeUndefined(),
        );
        await closeFixture(second);
        secondClosed = true;
        const metadata = JSON.parse(
          await readFile(
            join(first.mappingStoreDirectory, "thread-metadata", `${threadId}.json`),
            "utf8",
          ),
        );
        expect(metadata.usageSnapshot?.values.inputTokens).toBeUndefined();
        expect(metadata.usageSnapshot?.values ?? {}).not.toHaveProperty("tokenUsageUnknown");
        if (withContext) {
          expect(metadata.usageSnapshot?.values).toMatchObject({
            contextUsedTokens: 5,
            cacheHitRatePercent: 25,
          });
        }
        third = createFixture({ mappingStoreDirectory: first.mappingStoreDirectory });
        expect((await inspect(third, threadId))?.inputTokens).toBeUndefined();
      } finally {
        if (!firstClosed) {
          await closeFixture(first);
        }
        if (second && !secondClosed) {
          await closeFixture(second);
        }
        if (third) {
          await closeFixture(third);
        }
        await rm(first.mappingStoreDirectory, { recursive: true, force: true });
      }
    },
  );

  it("persists context and derived cost, serves cold inspect after idle release & restart without waking, and bridges reconnect before live usage_update", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(100_000);
    const prices = new ModelPriceCatalog();
    const first = createFixture({ modelPrices: prices });
    let second: ReturnType<typeof createFixture> | undefined;
    let firstClosed = false;
    let nextId = 900;

    const inspectUsage = async (f: ReturnType<typeof createFixture>, threadId: string) => {
      const id = nextId++;
      writeRequest(f.desktopInput, {
        id,
        method: "codexhost/thread/usage/inspect",
        params: { threadId },
      });
      const response = await f.collector.waitFor((message) => message.id === id);
      return threadUsageInspectionSchema.parse(response.result).usage;
    };

    try {
      const threadId = await startPiThread(first);
      const turnId = await startPiTurn(first, threadId, nextId++);
      await first.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
      const session = first.adapter.sessions[0];
      if (!session) throw new Error("Missing fake session");

      vi.setSystemTime(100_020);
      session.appendText("first output");
      await first.collector.waitFor((message) => message.method === "item/agentMessage/delta");
      session.emitEvent({ type: "usage.history", complete: true });
      session.emitEvent({
        type: "usage.request",
        request: {
          requestId: "r-priced",
          model: PRICED_MODEL,
          inputTokens: 10_000,
          cachedInputTokens: 6_000,
          cacheWriteInputTokens: 0,
          outputTokens: 1_000,
          startedAtMs: 100_030,
          completedAtMs: 100_230,
        },
      });
      session.emitEvent({
        type: "usage.request",
        request: {
          requestId: "r-unpriced",
          model: "unlisted-model",
          inputTokens: 2_000,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 200,
        },
      });
      session.publishUsage({
        inputTokens: 12_000,
        cachedInputTokens: 6_000,
        outputTokens: 1_200,
        totalTokens: 13_200,
        contextUsedTokens: 48_000,
        contextWindowTokens: 200_000,
        contextUsagePercent: 24,
        cacheHitRatePercent: 50,
        composerIndicators: [{ kind: "countdown", id: "cache-ttl", expiresAtUnix: 999_999_999 }],
      });

      await vi.waitFor(async () =>
        expect(await inspectUsage(first, threadId)).toMatchObject({
          contextUsedTokens: 48_000,
          contextWindowTokens: 200_000,
          contextUsagePercent: 24,
          costSource: "publicPrice",
          unpricedModels: ["unlisted-model"],
        }),
      );

      session.succeedTurn();
      await first.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));

      // Post-turn live update (e.g. late ACP usage_update) must be flushed before idle release.
      session.publishUsage({
        inputTokens: 12_000,
        cachedInputTokens: 6_000,
        outputTokens: 1_200,
        totalTokens: 13_200,
        contextUsedTokens: 52_000,
        contextWindowTokens: 200_000,
        contextUsagePercent: 26,
        cacheHitRatePercent: 50,
      });

      const closeSpy = vi.spyOn(session, "close");
      const openSpy = vi.spyOn(first.adapter, "open");
      const settingsId = nextId++;
      writeRequest(first.desktopInput, {
        id: settingsId,
        method: IDLE_RELEASE_SETTINGS_METHOD,
        params: { enabled: true, timeoutMinutes: 5 },
      });
      await first.collector.waitFor((message) => message.id === settingsId);

      await vi.advanceTimersByTimeAsync(6 * MINUTE);
      await vi.waitFor(() => expect(closeSpy).toHaveBeenCalledTimes(1));

      // Cold inspect after Idle Release must return persisted context + cost + speed WITHOUT waking.
      const expectedCost = await expectedBundledCost(prices, PRICED_MODEL, 10_000, 6_000, 1_000);
      const coldAfterIdle = await inspectUsage(first, threadId);
      expect(coldAfterIdle).toMatchObject({
        inputTokens: 12_000,
        cachedInputTokens: 6_000,
        outputTokens: 1_200,
        totalTokens: 13_200,
        contextUsedTokens: 52_000,
        contextWindowTokens: 200_000,
        contextUsagePercent: 26,
        cacheHitRatePercent: 50,
        sessionCacheHitRatePercent: 50,
        totalCostUsd: expectedCost,
        costSource: "publicPrice",
        unpricedModels: ["unlisted-model"],
        outputTokensPerSecond: 5_000,
        sessionOutputTokensPerSecond: 5_000,
        timeToFirstOutputMs: 20,
      });
      expect(coldAfterIdle).not.toHaveProperty("composerIndicators");
      expect(openSpy).not.toHaveBeenCalled();

      // Core thread record must not contain usageSnapshot; only metadata sidecar stores it.
      const coreRecord = JSON.parse(
        await readFile(join(first.mappingStoreDirectory, "threads", `${threadId}.json`), "utf8"),
      );
      expect(coreRecord).not.toHaveProperty("usageSnapshot");

      const persistedSnapshot = session.persistedSnapshot();
      const nativeRef = session.initialState.nativeRef;
      if (!nativeRef) throw new Error("Missing native ref");
      await closeFixture(first);
      firstClosed = true;

      // Restart Host on the same store: cold inspect works without waking the adapter.
      const resumedAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
      const resumedOpenSpy = vi.spyOn(resumedAdapter, "open").mockImplementation(async (input) => {
        if (input.kind !== "resume") throw new Error("Expected resume");
        const resumed = new FakeHarnessSession(
          resumedAdapter.harnessId,
          resumedAdapter.catalog,
          resumedAdapter.catalog.defaultModel,
          nativeRef,
          persistedSnapshot,
        );
        resumedAdapter.sessions.push(resumed);
        return { ok: true, value: resumed };
      });
      second = createFixture({
        mappingStoreDirectory: first.mappingStoreDirectory,
        externalAdapters: new Map([[resumedAdapter.harnessId, resumedAdapter]]),
        modelPrices: prices,
      });

      const coldAfterRestart = await inspectUsage(second, threadId);
      expect(coldAfterRestart).toMatchObject({
        contextUsedTokens: 52_000,
        contextWindowTokens: 200_000,
        contextUsagePercent: 26,
        totalCostUsd: expectedCost,
        costSource: "publicPrice",
        unpricedModels: ["unlisted-model"],
        totalTokens: 13_200,
        outputTokensPerSecond: 5_000,
        timeToFirstOutputMs: 20,
      });
      expect(resumedOpenSpy).not.toHaveBeenCalled();

      // Wake the thread (Antigravity-style resume with initialUsage = null).
      const readId = nextId++;
      writeRequest(second.desktopInput, {
        id: readId,
        method: "thread/resume",
        params: { threadId },
      });
      await second.collector.waitFor((message) => message.id === readId);
      expect(resumedOpenSpy).toHaveBeenCalledTimes(1);
      const resumedSession = resumedAdapter.sessions[0];
      if (!resumedSession) throw new Error("Missing resumed session");

      // Before any live usage event arrives, persisted context & cost remain visible.
      expect(await inspectUsage(second, threadId)).toMatchObject({
        contextUsedTokens: 52_000,
        contextWindowTokens: 200_000,
        contextUsagePercent: 26,
        totalCostUsd: expectedCost,
        costSource: "publicPrice",
      });

      // Live replay emits metered requests + tokens WITHOUT context fields (like Antigravity before ACP usage_update).
      resumedSession.emitEvent({
        type: "usage.request",
        request: {
          requestId: "r-priced",
          historical: true,
          model: PRICED_MODEL,
          inputTokens: 10_000,
          cachedInputTokens: 6_000,
          cacheWriteInputTokens: 0,
          outputTokens: 1_000,
        },
      });
      resumedSession.emitEvent({ type: "usage.history", complete: true });
      resumedSession.publishUsage({
        inputTokens: 10_000,
        cachedInputTokens: 6_000,
        outputTokens: 1_000,
        totalTokens: 11_000,
      });

      await vi.waitFor(async () =>
        expect(await inspectUsage(second!, threadId)).toMatchObject({
          inputTokens: 10_000,
          totalTokens: 11_000,
          totalCostUsd: expectedCost,
          costSource: "publicPrice",
          // Persisted context is preserved until a live context update arrives.
          contextUsedTokens: 52_000,
          contextWindowTokens: 200_000,
          contextUsagePercent: 26,
        }),
      );

      // Once live context arrives, it immediately supersedes the restored snapshot.
      resumedSession.publishUsage({
        inputTokens: 15_000,
        cachedInputTokens: 6_000,
        outputTokens: 1_500,
        totalTokens: 16_500,
        contextUsedTokens: 88_000,
        contextWindowTokens: 200_000,
        contextUsagePercent: 44,
      });

      await vi.waitFor(async () =>
        expect(await inspectUsage(second!, threadId)).toMatchObject({
          inputTokens: 15_000,
          totalTokens: 16_500,
          contextUsedTokens: 88_000,
          contextWindowTokens: 200_000,
          contextUsagePercent: 44,
        }),
      );
    } finally {
      vi.useRealTimers();
      if (second) await stopFixture(second);
      else {
        if (!firstClosed) await closeFixture(first);
        await rm(first.mappingStoreDirectory, { recursive: true, force: true });
      }
    }
  });

  it("throttles live post-turn usage snapshot writes and flushes the latest snapshot once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = createFixture();
    let nextId = 1_100;
    try {
      const threadId = await startPiThread(f);
      const turnId = await startPiTurn(f, threadId, nextId++);
      await f.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
      const session = f.adapter.sessions[0];
      if (!session) throw new Error("Missing fake session");
      session.appendText("done");
      session.succeedTurn();
      await f.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));

      const metadataPath = join(f.mappingStoreDirectory, "thread-metadata", `${threadId}.json`);
      session.publishUsage({
        totalTokens: 1_000,
        contextUsedTokens: 10_000,
        contextWindowTokens: 100_000,
        contextUsagePercent: 10,
      });
      session.publishUsage({
        totalTokens: 2_000,
        contextUsedTokens: 25_000,
        contextWindowTokens: 100_000,
        contextUsagePercent: 25,
      });
      // Let microtasks process the events without advancing the throttle timer.
      await Promise.resolve();
      await Promise.resolve();
      const beforeFlush = JSON.parse(await readFile(metadataPath, "utf8").catch(() => "{}"));
      expect(beforeFlush.usageSnapshot).toBeUndefined();

      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(async () => {
        const afterFlush = JSON.parse(await readFile(metadataPath, "utf8"));
        expect(afterFlush.usageSnapshot?.values).toMatchObject({
          totalTokens: 2_000,
          contextUsedTokens: 25_000,
          contextWindowTokens: 100_000,
          contextUsagePercent: 25,
        });
      });
    } finally {
      vi.useRealTimers();
      await stopFixture(f);
    }
  });

  it("clears persisted snapshot on explicit live usage: null and on last-turn rollback", async () => {
    const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    adapter.supportsRollbackLastTurn = true;
    const first = createFixture({
      externalAdapters: new Map([[adapter.harnessId, adapter]]),
    });
    let second: ReturnType<typeof createFixture> | undefined;
    let firstClosed = false;
    let nextId = 1_300;
    const inspectUsage = async (f: ReturnType<typeof createFixture>, threadId: string) => {
      const id = nextId++;
      writeRequest(f.desktopInput, {
        id,
        method: "codexhost/thread/usage/inspect",
        params: { threadId },
      });
      const response = await f.collector.waitFor((message) => message.id === id);
      return threadUsageInspectionSchema.parse(response.result).usage;
    };

    try {
      const threadId = await startPiThread(first);
      const turnId = await startPiTurn(first, threadId, nextId++);
      await first.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
      const session = first.adapter.sessions[0];
      if (!session) throw new Error("Missing fake session");
      session.publishUsage({
        totalTokens: 5_000,
        totalCostUsd: 0.15,
        contextUsedTokens: 30_000,
        contextWindowTokens: 100_000,
        contextUsagePercent: 30,
      });
      session.appendText("reply");
      session.succeedTurn();
      await first.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));

      // Roll back the last turn -> persisted snapshot must be invalidated immediately.
      const rollbackId = nextId++;
      writeRequest(first.desktopInput, {
        id: rollbackId,
        method: "thread/rollback",
        params: { threadId, numTurns: 1 },
      });
      const rollbackReply = await first.collector.waitFor((message) => message.id === rollbackId);
      expect(rollbackReply).not.toHaveProperty("error");

      expect(await inspectUsage(first, threadId)).toBeNull();

      // Run a new turn, persist snapshot, then explicitly publish usage: null before closing.
      const turn2 = await startPiTurn(first, threadId, nextId++);
      await first.collector.waitFor((message) => turnEvent(message, "turn/started", turn2));
      const replacementSession = first.adapter.sessions.at(-1);
      if (!replacementSession) throw new Error("Missing replacement session");
      replacementSession.publishUsage({
        totalTokens: 7_000,
        totalCostUsd: 0.2,
        contextUsedTokens: 40_000,
        contextWindowTokens: 100_000,
        contextUsagePercent: 40,
      });
      replacementSession.appendText("after rollback");
      replacementSession.succeedTurn();
      await first.collector.waitFor((message) => turnEvent(message, "turn/completed", turn2));

      replacementSession.publishUsage(null);
      await vi.waitFor(async () => {
        const afterClear = await inspectUsage(first, threadId);
        expect(afterClear?.contextUsedTokens).toBeUndefined();
        expect(afterClear?.contextWindowTokens).toBeUndefined();
        expect(afterClear?.totalCostUsd).toBeUndefined();
        expect(afterClear?.totalTokens).toBeUndefined();
      });

      await closeFixture(first);
      firstClosed = true;

      const metadataAfterClose = JSON.parse(
        await readFile(
          join(first.mappingStoreDirectory, "thread-metadata", `${threadId}.json`),
          "utf8",
        ),
      );
      expect(metadataAfterClose).not.toHaveProperty("usageSnapshot");

      second = createFixture({ mappingStoreDirectory: first.mappingStoreDirectory });
      const coldAfterClear = await inspectUsage(second, threadId);
      expect(coldAfterClear?.contextUsedTokens).toBeUndefined();
      expect(coldAfterClear?.contextWindowTokens).toBeUndefined();
      expect(coldAfterClear?.totalCostUsd).toBeUndefined();
      expect(coldAfterClear?.totalTokens).toBeUndefined();
    } finally {
      if (second) await stopFixture(second);
      else {
        if (!firstClosed) await closeFixture(first);
        await rm(first.mappingStoreDirectory, { recursive: true, force: true });
      }
    }
  });

  it("ignores stale usageSnapshot in persistedThreadUsage when nativeSessionRef or turnMappings do not match", () => {
    const harnessId = harnessIdSchema.parse("antigravity");
    const sessionA = nativeSessionRefSchema.parse({
      formatVersion: 1,
      harnessId,
      nativeSessionId: "session-a",
    });
    const sessionB = nativeSessionRefSchema.parse({
      formatVersion: 1,
      harnessId,
      nativeSessionId: "session-b",
    });
    const turn1 = hostTurnIdSchema.parse("turn-1");
    const turn2 = hostTurnIdSchema.parse("turn-2");
    const baseRecord = storedThreadRecordV1Schema.parse({
      formatVersion: 1,
      revision: 2,
      hostThreadId: hostThreadIdSchema.parse("thread-stale-check"),
      createRequestId: "req-stale-check",
      harnessId,
      state: "ready",
      nativeSessionRef: sessionA,
      cwd: "/workspace",
      title: "Stale check",
      archived: false,
      transportModelId: "codexhost/antigravity",
      ephemeral: false,
      historyMode: "legacy",
      turnMappings: [
        {
          hostTurnId: turn1,
          nativeTurnRef: nativeTurnRefSchema.parse({
            formatVersion: 1,
            harnessId,
            nativeSessionId: "session-a",
            nativeTurnKey: "native-1",
          }),
        },
      ],
      usageSnapshot: {
        nativeSessionRef: sessionA,
        lastHostTurnId: turn1,
        turnCount: 1,
        updatedAtMs: 1_000,
        values: {
          contextUsedTokens: 20_000,
          contextWindowTokens: 100_000,
          contextUsagePercent: 20,
          totalCostUsd: 0.1,
          costSource: "publicPrice",
        },
      },
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    expect(persistedThreadUsage(baseRecord)).toMatchObject({
      contextUsedTokens: 20_000,
      contextWindowTokens: 100_000,
      contextUsagePercent: 20,
      totalCostUsd: 0.1,
      costSource: "publicPrice",
    });

    // Different nativeSessionRef -> rejected.
    expect(
      persistedThreadUsage({
        ...baseRecord,
        usageSnapshot: { ...baseRecord.usageSnapshot!, nativeSessionRef: sessionB },
      }),
    ).toBeNull();

    // Missing lastHostTurnId (rolled back) -> rejected.
    expect(
      persistedThreadUsage({
        ...baseRecord,
        usageSnapshot: { ...baseRecord.usageSnapshot!, lastHostTurnId: turn2 },
      }),
    ).toBeNull();

    // turnMappings shorter than turnCount -> rejected.
    expect(
      persistedThreadUsage({
        ...baseRecord,
        usageSnapshot: { ...baseRecord.usageSnapshot!, turnCount: 2 },
      }),
    ).toBeNull();
  });

  it("prevents delayed or close-time usage flushes from resurrecting pre-rollback usage", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    adapter.supportsRollbackLastTurn = true;
    const f = createFixture({
      externalAdapters: new Map([[adapter.harnessId, adapter]]),
    });
    let nextId = 1_500;
    const inspectUsage = async (threadId: string) => {
      const id = nextId++;
      writeRequest(f.desktopInput, {
        id,
        method: "codexhost/thread/usage/inspect",
        params: { threadId },
      });
      const response = await f.collector.waitFor((message) => message.id === id);
      return threadUsageInspectionSchema.parse(response.result).usage;
    };

    try {
      const threadId = await startPiThread(f);
      const turnId = await startPiTurn(f, threadId, nextId++);
      await f.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
      const session = adapter.sessions[0];
      if (!session) throw new Error("Missing fake session");
      session.appendText("reply");
      session.succeedTurn();
      await f.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));

      // Queue a delayed usage update inside the 5s debounce window, and also emit a late
      // session.usage.changed while the old session closes during rollback.
      session.publishUsage({
        totalTokens: 9_000,
        totalCostUsd: 0.3,
        contextUsedTokens: 60_000,
        contextWindowTokens: 100_000,
        contextUsagePercent: 60,
      });
      const originalClose = session.close.bind(session);
      vi.spyOn(session, "close").mockImplementation(async () => {
        session.publishUsage({
          totalTokens: 9_500,
          totalCostUsd: 0.35,
          contextUsedTokens: 65_000,
          contextWindowTokens: 100_000,
          contextUsagePercent: 65,
        });
        await originalClose();
      });

      const rollbackId = nextId++;
      writeRequest(f.desktopInput, {
        id: rollbackId,
        method: "thread/rollback",
        params: { threadId, numTurns: 1 },
      });
      const rollbackReply = await f.collector.waitFor((message) => message.id === rollbackId);
      expect(rollbackReply).not.toHaveProperty("error");

      // Advancing past the old 5s debounce window must not write pre-rollback usage back.
      await vi.advanceTimersByTimeAsync(6_000);
      const metadataPath = join(f.mappingStoreDirectory, "thread-metadata", `${threadId}.json`);
      const metadata = JSON.parse(await readFile(metadataPath, "utf8").catch(() => "{}"));
      expect(metadata).not.toHaveProperty("usageSnapshot");
      expect(await inspectUsage(threadId)).toBeNull();
    } finally {
      vi.useRealTimers();
      await stopFixture(f);
    }
  });

  it("flushes pending updates and explicit clears before #reviveIdleSession replaces a faulted session", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const f = createFixture({
      externalAdapters: new Map([[adapter.harnessId, adapter]]),
    });
    let nextId = 1_700;
    const inspectUsage = async (threadId: string) => {
      const id = nextId++;
      writeRequest(f.desktopInput, {
        id,
        method: "codexhost/thread/usage/inspect",
        params: { threadId },
      });
      const response = await f.collector.waitFor((message) => message.id === id);
      return threadUsageInspectionSchema.parse(response.result).usage;
    };

    try {
      const threadId = await startPiThread(f);
      const turnId = await startPiTurn(f, threadId, nextId++);
      await f.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
      const session1 = adapter.sessions[0];
      if (!session1) throw new Error("Missing first session");
      session1.publishUsage({
        totalTokens: 5_000,
        contextUsedTokens: 52_000,
        contextWindowTokens: 200_000,
        contextUsagePercent: 26,
      });
      session1.appendText("first");
      session1.succeedTurn();
      await f.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));

      // Pending update inside the 5s debounce window (not yet on disk) before session1 revives.
      session1.publishUsage({
        totalTokens: 7_500,
        contextUsedTokens: 75_000,
        contextWindowTokens: 200_000,
        contextUsagePercent: 37.5,
      });
      await vi.waitFor(async () =>
        expect((await inspectUsage(threadId))?.contextUsedTokens).toBe(75_000),
      );

      const snapshot1 = session1.persistedSnapshot();
      const nativeRef = session1.initialState.nativeRef;
      if (!nativeRef) throw new Error("Missing native ref");
      vi.spyOn(session1, "readSnapshot").mockResolvedValueOnce({
        ok: false,
        error: { code: "invalidState", message: "session closed", retryable: true },
      });
      const openSpy = vi.spyOn(adapter, "open").mockImplementation(async (input) => {
        if (input.kind !== "resume") throw new Error("Expected resume");
        const revived = new FakeHarnessSession(
          adapter.harnessId,
          adapter.catalog,
          adapter.catalog.defaultModel,
          nativeRef,
          snapshot1,
        );
        adapter.sessions.push(revived);
        return { ok: true, value: revived };
      });

      const read1 = nextId++;
      writeRequest(f.desktopInput, {
        id: read1,
        method: "thread/read",
        params: { threadId, includeTurns: true },
      });
      expect(await f.collector.waitFor((message) => message.id === read1)).not.toHaveProperty(
        "error",
      );
      expect(openSpy).toHaveBeenCalledTimes(1);

      // Revived session must carry forward the pending 75k snapshot rather than stale 52k.
      expect(await inspectUsage(threadId)).toMatchObject({
        totalTokens: 7_500,
        contextUsedTokens: 75_000,
        contextWindowTokens: 200_000,
        contextUsagePercent: 37.5,
      });

      // Now explicitly clear usage inside the 5s debounce window and revive again: old 75k must NOT resurrect.
      const session2 = adapter.sessions.at(-1);
      if (!session2) throw new Error("Missing second session");
      session2.publishUsage(null);
      await vi.waitFor(async () =>
        expect((await inspectUsage(threadId))?.contextUsedTokens).toBeUndefined(),
      );
      vi.spyOn(session2, "readSnapshot").mockResolvedValueOnce({
        ok: false,
        error: { code: "invalidState", message: "session closed", retryable: true },
      });

      const read2 = nextId++;
      writeRequest(f.desktopInput, {
        id: read2,
        method: "thread/read",
        params: { threadId, includeTurns: true },
      });
      expect(await f.collector.waitFor((message) => message.id === read2)).not.toHaveProperty(
        "error",
      );
      expect(openSpy).toHaveBeenCalledTimes(2);

      const afterRevivedClear = await inspectUsage(threadId);
      expect(afterRevivedClear?.contextUsedTokens).toBeUndefined();
      expect(afterRevivedClear?.totalTokens).toBeUndefined();
      const metadata = JSON.parse(
        await readFile(
          join(f.mappingStoreDirectory, "thread-metadata", `${threadId}.json`),
          "utf8",
        ),
      );
      expect(metadata).not.toHaveProperty("usageSnapshot");
    } finally {
      vi.useRealTimers();
      await stopFixture(f);
    }
  });

  it("preserves persisted cumulative tokens when reconnect replays only usage.history before session.usage.changed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const prices = new ModelPriceCatalog();
    const first = createFixture({ modelPrices: prices });
    let second: ReturnType<typeof createFixture> | undefined;
    let firstClosed = false;
    let nextId = 1_900;
    const inspectUsage = async (f: ReturnType<typeof createFixture>, threadId: string) => {
      const id = nextId++;
      writeRequest(f.desktopInput, {
        id,
        method: "codexhost/thread/usage/inspect",
        params: { threadId },
      });
      const response = await f.collector.waitFor((message) => message.id === id);
      return threadUsageInspectionSchema.parse(response.result).usage;
    };

    try {
      const threadId = await startPiThread(first);
      const turnId = await startPiTurn(first, threadId, nextId++);
      await first.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
      const session = first.adapter.sessions[0];
      if (!session) throw new Error("Missing fake session");
      session.emitEvent({ type: "usage.history", complete: true });
      session.emitEvent({
        type: "usage.request",
        request: {
          requestId: "r-hist",
          model: PRICED_MODEL,
          inputTokens: 10_000,
          cachedInputTokens: 4_000,
          cacheWriteInputTokens: 0,
          outputTokens: 1_000,
        },
      });
      session.publishUsage({
        inputTokens: 10_000,
        cachedInputTokens: 4_000,
        outputTokens: 1_000,
        totalTokens: 11_000,
        contextUsedTokens: 32_000,
        contextWindowTokens: 200_000,
        contextUsagePercent: 16,
      });
      session.appendText("done");
      session.succeedTurn();
      await first.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));

      const snapshot = session.persistedSnapshot();
      const nativeRef = session.initialState.nativeRef;
      if (!nativeRef) throw new Error("Missing native ref");
      await closeFixture(first);
      firstClosed = true;

      const resumedAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
      vi.spyOn(resumedAdapter, "open").mockImplementation(async (input) => {
        if (input.kind !== "resume") throw new Error("Expected resume");
        const resumed = new FakeHarnessSession(
          resumedAdapter.harnessId,
          resumedAdapter.catalog,
          resumedAdapter.catalog.defaultModel,
          nativeRef,
          snapshot,
        );
        resumedAdapter.sessions.push(resumed);
        return { ok: true, value: resumed };
      });
      second = createFixture({
        mappingStoreDirectory: first.mappingStoreDirectory,
        externalAdapters: new Map([[resumedAdapter.harnessId, resumedAdapter]]),
        modelPrices: prices,
      });

      const resumeId = nextId++;
      writeRequest(second.desktopInput, {
        id: resumeId,
        method: "thread/resume",
        params: { threadId },
      });
      await second.collector.waitFor((message) => message.id === resumeId);
      const resumed = resumedAdapter.sessions[0];
      if (!resumed) throw new Error("Missing resumed session");

      // Replay ONLY usage.request + usage.history (no session.usage.changed yet).
      resumed.emitEvent({
        type: "usage.request",
        request: {
          requestId: "r-hist",
          historical: true,
          model: PRICED_MODEL,
          inputTokens: 10_000,
          cachedInputTokens: 4_000,
          cacheWriteInputTokens: 0,
          outputTokens: 1_000,
        },
      });
      resumed.emitEvent({ type: "usage.history", complete: true });

      const expectedCost = await expectedBundledCost(prices, PRICED_MODEL, 10_000, 4_000, 1_000);
      await vi.waitFor(async () =>
        expect(await inspectUsage(second!, threadId)).toMatchObject({
          inputTokens: 10_000,
          cachedInputTokens: 4_000,
          outputTokens: 1_000,
          totalTokens: 11_000,
          contextUsedTokens: 32_000,
          contextWindowTokens: 200_000,
          contextUsagePercent: 16,
          totalCostUsd: expectedCost,
          costSource: "publicPrice",
        }),
      );

      // Even after the 5s throttled flush runs, disk must retain the cumulative token fields.
      await vi.advanceTimersByTimeAsync(5_000);
      const metadata = JSON.parse(
        await readFile(
          join(first.mappingStoreDirectory, "thread-metadata", `${threadId}.json`),
          "utf8",
        ),
      );
      expect(metadata.usageSnapshot?.values).toMatchObject({
        inputTokens: 10_000,
        outputTokens: 1_000,
        totalTokens: 11_000,
        contextUsedTokens: 32_000,
        contextWindowTokens: 200_000,
      });

      // Once a native token observation arrives, it overrides the persisted cumulative tokens.
      resumed.publishUsage({
        inputTokens: 14_000,
        outputTokens: 1_400,
        totalTokens: 15_400,
      });
      await vi.waitFor(async () =>
        expect(await inspectUsage(second!, threadId)).toMatchObject({
          inputTokens: 14_000,
          outputTokens: 1_400,
          totalTokens: 15_400,
          contextUsedTokens: 32_000,
          contextWindowTokens: 200_000,
        }),
      );
    } finally {
      vi.useRealTimers();
      if (second) await stopFixture(second);
      else {
        if (!firstClosed) await closeFixture(first);
        await rm(first.mappingStoreDirectory, { recursive: true, force: true });
      }
    }
  });

  it("keeps pending usage clear armed when usage: null is followed by ephemeral-only updates", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const first = createFixture();
    let second: ReturnType<typeof createFixture> | undefined;
    let firstClosed = false;
    let nextId = 2_100;
    const inspectUsage = async (f: ReturnType<typeof createFixture>, threadId: string) => {
      const id = nextId++;
      writeRequest(f.desktopInput, {
        id,
        method: "codexhost/thread/usage/inspect",
        params: { threadId },
      });
      const response = await f.collector.waitFor((message) => message.id === id);
      return threadUsageInspectionSchema.parse(response.result).usage;
    };

    try {
      const threadId = await startPiThread(first);
      const turnId = await startPiTurn(first, threadId, nextId++);
      await first.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
      const session = first.adapter.sessions[0];
      if (!session) throw new Error("Missing fake session");
      session.publishUsage({
        totalTokens: 6_000,
        totalCostUsd: 0.18,
        contextUsedTokens: 35_000,
        contextWindowTokens: 100_000,
        contextUsagePercent: 35,
      });
      session.appendText("ok");
      session.succeedTurn();
      await first.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));

      // Clear usage, then immediately emit an ephemeral-only update before the flush timer fires.
      session.publishUsage(null);
      session.publishUsage({
        composerIndicators: [{ kind: "countdown", id: "ttl", expiresAtUnix: 999_999_999 }],
        planFiveHourUsedPercent: 25,
      });

      await vi.advanceTimersByTimeAsync(5_000);
      const metadataPath = join(first.mappingStoreDirectory, "thread-metadata", `${threadId}.json`);
      await vi.waitFor(async () => {
        const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
        expect(metadata).not.toHaveProperty("usageSnapshot");
      });

      await closeFixture(first);
      firstClosed = true;
      second = createFixture({ mappingStoreDirectory: first.mappingStoreDirectory });
      const cold = await inspectUsage(second, threadId);
      expect(cold?.contextUsedTokens).toBeUndefined();
      expect(cold?.totalCostUsd).toBeUndefined();
      expect(cold?.totalTokens).toBeUndefined();
    } finally {
      vi.useRealTimers();
      if (second) await stopFixture(second);
      else {
        if (!firstClosed) await closeFixture(first);
        await rm(first.mappingStoreDirectory, { recursive: true, force: true });
      }
    }
  });

  it("serializes usage snapshot writes so an in-flight B write cannot overwrite a final A -> B -> A flush", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const firstStoreDir = createFixture();
    const mappingStoreDirectory = firstStoreDir.mappingStoreDirectory;
    await closeFixture(firstStoreDir);

    const store = new MappingStore({ directory: mappingStoreDirectory });
    let holdB = false;
    const bStarted = Promise.withResolvers<void>();
    const releaseB = Promise.withResolvers<void>();
    const originalSave = store.saveUsageSnapshot.bind(store);
    vi.spyOn(store, "saveUsageSnapshot").mockImplementation(
      async (hostThreadId, expectedRef, values, expectedBoundary) => {
        if (holdB && values?.contextUsedTokens === 20_000) {
          holdB = false;
          bStarted.resolve();
          await releaseB.promise;
        }
        return originalSave(hostThreadId, expectedRef, values, expectedBoundary);
      },
    );

    const f = createFixture({ mappingStore: store, mappingStoreDirectory });
    let second: ReturnType<typeof createFixture> | undefined;
    let firstClosed = false;
    let nextId = 2_300;
    const inspectUsage = async (host: ReturnType<typeof createFixture>, threadId: string) => {
      const id = nextId++;
      writeRequest(host.desktopInput, {
        id,
        method: "codexhost/thread/usage/inspect",
        params: { threadId },
      });
      const response = await host.collector.waitFor((message) => message.id === id);
      return threadUsageInspectionSchema.parse(response.result).usage;
    };

    try {
      const threadId = await startPiThread(f);
      const turnId = await startPiTurn(f, threadId, nextId++);
      await f.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
      const session = f.adapter.sessions[0];
      if (!session) throw new Error("Missing fake session");

      // Persist state A (10k context) on turn completion.
      const stateA = {
        totalTokens: 1_000,
        contextUsedTokens: 10_000,
        contextWindowTokens: 100_000,
        contextUsagePercent: 10,
      };
      session.publishUsage(stateA);
      session.appendText("turn");
      session.succeedTurn();
      await f.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));

      // Trigger throttled flush for state B (20k) and hold it in flight.
      holdB = true;
      session.publishUsage({
        totalTokens: 2_000,
        contextUsedTokens: 20_000,
        contextWindowTokens: 100_000,
        contextUsagePercent: 20,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      await bStarted.promise;

      // Transition live state back to A while B is still in flight, then start graceful close.
      session.publishUsage(stateA);
      await vi.waitFor(async () =>
        expect((await inspectUsage(f, threadId))?.contextUsedTokens).toBe(10_000),
      );
      const closing = closeFixture(f);
      // Let close reach final telemetry flush, then release in-flight B.
      await Promise.resolve();
      await Promise.resolve();
      releaseB.resolve();
      await closing;
      firstClosed = true;

      second = createFixture({ mappingStoreDirectory });
      expect(await inspectUsage(second, threadId)).toMatchObject(stateA);
    } finally {
      releaseB.resolve();
      vi.useRealTimers();
      if (second) await stopFixture(second);
      else {
        if (!firstClosed) await closeFixture(f);
        await rm(mappingStoreDirectory, { recursive: true, force: true });
      }
    }
  });

  it("preserves a usage: null clear that arrives while an earlier B snapshot write is in flight", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const seed = createFixture();
    const mappingStoreDirectory = seed.mappingStoreDirectory;
    await closeFixture(seed);

    const store = new MappingStore({ directory: mappingStoreDirectory });
    let holdB = false;
    const bStarted = Promise.withResolvers<void>();
    const releaseB = Promise.withResolvers<void>();
    const originalSave = store.saveUsageSnapshot.bind(store);
    vi.spyOn(store, "saveUsageSnapshot").mockImplementation(
      async (hostThreadId, expectedRef, values, expectedBoundary) => {
        if (holdB && values?.contextUsedTokens === 20_000) {
          holdB = false;
          bStarted.resolve();
          await releaseB.promise;
        }
        return originalSave(hostThreadId, expectedRef, values, expectedBoundary);
      },
    );

    const f = createFixture({ mappingStore: store, mappingStoreDirectory });
    let second: ReturnType<typeof createFixture> | undefined;
    let firstClosed = false;
    let nextId = 2_500;
    const inspectUsage = async (host: ReturnType<typeof createFixture>, threadId: string) => {
      const id = nextId++;
      writeRequest(host.desktopInput, {
        id,
        method: "codexhost/thread/usage/inspect",
        params: { threadId },
      });
      const response = await host.collector.waitFor((message) => message.id === id);
      return threadUsageInspectionSchema.parse(response.result).usage;
    };

    try {
      const threadId = await startPiThread(f);
      const turnId = await startPiTurn(f, threadId, nextId++);
      await f.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
      const session = f.adapter.sessions[0];
      if (!session) throw new Error("Missing fake session");

      // Persist state A (10k context) on turn completion.
      session.publishUsage({
        totalTokens: 1_000,
        contextUsedTokens: 10_000,
        contextWindowTokens: 100_000,
        contextUsagePercent: 10,
      });
      session.appendText("turn");
      session.succeedTurn();
      await f.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));

      // Trigger throttled flush for state B (20k) and hold it in flight.
      holdB = true;
      session.publishUsage({
        totalTokens: 2_000,
        contextUsedTokens: 20_000,
        contextWindowTokens: 100_000,
        contextUsagePercent: 20,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      await bStarted.promise;

      // Clear usage while B is in flight, then let B finish followed by graceful close.
      session.publishUsage(null);
      await vi.waitFor(async () =>
        expect((await inspectUsage(f, threadId))?.contextUsedTokens).toBeUndefined(),
      );
      const closing = closeFixture(f);
      await Promise.resolve();
      await Promise.resolve();
      releaseB.resolve();
      await closing;
      firstClosed = true;

      const metadata = JSON.parse(
        await readFile(join(mappingStoreDirectory, "thread-metadata", `${threadId}.json`), "utf8"),
      );
      expect(metadata).not.toHaveProperty("usageSnapshot");

      second = createFixture({ mappingStoreDirectory });
      const cold = await inspectUsage(second, threadId);
      expect(cold?.contextUsedTokens).toBeUndefined();
      expect(cold?.totalTokens).toBeUndefined();
    } finally {
      releaseB.resolve();
      vi.useRealTimers();
      if (second) await stopFixture(second);
      else {
        if (!firstClosed) await closeFixture(f);
        await rm(mappingStoreDirectory, { recursive: true, force: true });
      }
    }
  });

  it("does not overwrite a confirmed cold usage snapshot with an incomplete usage.history replay", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const prices = new ModelPriceCatalog();
    const first = createFixture({ modelPrices: prices });
    let second: ReturnType<typeof createFixture> | undefined;
    let third: ReturnType<typeof createFixture> | undefined;
    let firstClosed = false;
    let secondClosed = false;
    let nextId = 2_700;
    const inspectUsage = async (host: ReturnType<typeof createFixture>, threadId: string) => {
      const id = nextId++;
      writeRequest(host.desktopInput, {
        id,
        method: "codexhost/thread/usage/inspect",
        params: { threadId },
      });
      const response = await host.collector.waitFor((message) => message.id === id);
      return threadUsageInspectionSchema.parse(response.result).usage;
    };

    try {
      const threadId = await startPiThread(first);
      const turn1 = await startPiTurn(first, threadId, nextId++);
      await first.collector.waitFor((message) => turnEvent(message, "turn/started", turn1));
      const session1 = first.adapter.sessions[0];
      if (!session1) throw new Error("Missing first session");

      // Turn 1 has complete cache_write data (e.g. Antigravity PromptResponse.usage) and saves a confirmed cold snapshot.
      session1.emitEvent({ type: "usage.history", complete: true });
      session1.emitEvent({
        type: "usage.request",
        request: {
          requestId: "r-claude-1",
          model: PRICED_MODEL,
          inputTokens: 10_000,
          cachedInputTokens: 6_000,
          cacheWriteInputTokens: 2_000,
          outputTokens: 1_000,
        },
      });
      session1.publishUsage({
        inputTokens: 10_000,
        cachedInputTokens: 6_000,
        cacheWriteInputTokens: 2_000,
        outputTokens: 1_000,
        totalTokens: 11_000,
        contextUsedTokens: 52_000,
        contextWindowTokens: 200_000,
        contextUsagePercent: 26,
      });
      session1.appendText("turn 1 done");
      session1.succeedTurn();
      await first.collector.waitFor((message) => turnEvent(message, "turn/completed", turn1));

      const price = (await prices.lookup()).find(PRICED_MODEL);
      if (!price) throw new Error(`Missing bundled price for ${PRICED_MODEL}`);
      const expectedCost =
        ((10_000 - 6_000 - 2_000) * price.input +
          6_000 * (price.cacheRead ?? 0) +
          2_000 * (price.cacheWrite ?? 0) +
          1_000 * price.output) /
        1_000_000;

      const snapshot1 = session1.persistedSnapshot();
      const nativeRef = session1.initialState.nativeRef;
      if (!nativeRef) throw new Error("Missing native ref");
      await closeFixture(first);
      firstClosed = true;

      // Reopen on a fresh Host and replay incomplete transcript history (missing cacheWriteInputTokens -> complete: false).
      const resumedAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
      vi.spyOn(resumedAdapter, "open").mockImplementation(async (input) => {
        if (input.kind !== "resume") throw new Error("Expected resume");
        const resumed = new FakeHarnessSession(
          resumedAdapter.harnessId,
          resumedAdapter.catalog,
          resumedAdapter.catalog.defaultModel,
          nativeRef,
          snapshot1,
        );
        resumedAdapter.sessions.push(resumed);
        return { ok: true, value: resumed };
      });
      second = createFixture({
        mappingStoreDirectory: first.mappingStoreDirectory,
        externalAdapters: new Map([[resumedAdapter.harnessId, resumedAdapter]]),
        modelPrices: prices,
      });

      const resumeId = nextId++;
      writeRequest(second.desktopInput, {
        id: resumeId,
        method: "thread/resume",
        params: { threadId },
      });
      await second.collector.waitFor((message) => message.id === resumeId);
      const resumed = resumedAdapter.sessions[0];
      if (!resumed) throw new Error("Missing resumed session");

      resumed.emitEvent({
        type: "usage.request",
        request: {
          requestId: "r-claude-1",
          historical: true,
          model: PRICED_MODEL,
          inputTokens: 10_000,
          cachedInputTokens: 6_000,
          outputTokens: 1_000,
        },
      });
      resumed.emitEvent({ type: "usage.history", complete: false });
      resumed.publishUsage({
        inputTokens: 10_000,
        cachedInputTokens: 6_000,
        outputTokens: 1_000,
        totalTokens: 11_000,
      });

      // Live view keeps hiding incomplete cost while retaining restored context.
      await vi.waitFor(async () => {
        const live = await inspectUsage(second!, threadId);
        expect(live?.totalCostUsd).toBeUndefined();
        expect(live?.costSource).toBeUndefined();
        expect(live).toMatchObject({
          inputTokens: 10_000,
          cachedInputTokens: 6_000,
          outputTokens: 1_000,
          totalTokens: 11_000,
          contextUsedTokens: 52_000,
          contextWindowTokens: 200_000,
          contextUsagePercent: 26,
        });
      });

      // Advancing past the 5s debounce window must NOT overwrite the confirmed cold snapshot on disk.
      await vi.advanceTimersByTimeAsync(6_000);
      const metadataPath = join(first.mappingStoreDirectory, "thread-metadata", `${threadId}.json`);
      const metadataAfterReplay = JSON.parse(await readFile(metadataPath, "utf8"));
      expect(metadataAfterReplay.usageSnapshot?.values).toMatchObject({
        inputTokens: 10_000,
        cachedInputTokens: 6_000,
        cacheWriteInputTokens: 2_000,
        outputTokens: 1_000,
        totalTokens: 11_000,
        totalCostUsd: expectedCost,
        costSource: "publicPrice",
        sessionCacheHitRatePercent: 60,
        contextUsedTokens: 52_000,
        contextWindowTokens: 200_000,
        contextUsagePercent: 26,
      });

      // Closing the session (persistUsageTelemetry) must also leave the confirmed cold snapshot intact.
      await closeFixture(second);
      secondClosed = true;

      const thirdAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
      vi.spyOn(thirdAdapter, "open").mockImplementation(async (input) => {
        if (input.kind !== "resume") throw new Error("Expected resume");
        const reopened = new FakeHarnessSession(
          thirdAdapter.harnessId,
          thirdAdapter.catalog,
          thirdAdapter.catalog.defaultModel,
          nativeRef,
          snapshot1,
        );
        thirdAdapter.sessions.push(reopened);
        return { ok: true, value: reopened };
      });
      third = createFixture({
        mappingStoreDirectory: first.mappingStoreDirectory,
        externalAdapters: new Map([[thirdAdapter.harnessId, thirdAdapter]]),
        modelPrices: prices,
      });

      expect(await inspectUsage(third, threadId)).toMatchObject({
        inputTokens: 10_000,
        cachedInputTokens: 6_000,
        cacheWriteInputTokens: 2_000,
        outputTokens: 1_000,
        totalTokens: 11_000,
        totalCostUsd: expectedCost,
        costSource: "publicPrice",
        sessionCacheHitRatePercent: 60,
        contextUsedTokens: 52_000,
        contextWindowTokens: 200_000,
        contextUsagePercent: 26,
      });

      // A genuine new live Turn after incomplete replay DOES supersede the confirmed snapshot.
      const resumeId2 = nextId++;
      writeRequest(third.desktopInput, {
        id: resumeId2,
        method: "thread/resume",
        params: { threadId },
      });
      await third.collector.waitFor((message) => message.id === resumeId2);
      const reopened = thirdAdapter.sessions[0];
      if (!reopened) throw new Error("Missing reopened session");
      reopened.emitEvent({ type: "usage.history", complete: false });

      const turn2 = await startPiTurn(third, threadId, nextId++);
      await third.collector.waitFor((message) => turnEvent(message, "turn/started", turn2));
      reopened.emitEvent({
        type: "usage.request",
        request: {
          requestId: "r-claude-2",
          model: PRICED_MODEL,
          inputTokens: 8_000,
          cachedInputTokens: 2_000,
          cacheWriteInputTokens: 0,
          outputTokens: 1_000,
        },
      });
      reopened.publishUsage({
        inputTokens: 18_000,
        cachedInputTokens: 8_000,
        outputTokens: 2_000,
        totalTokens: 20_000,
        contextUsedTokens: 76_000,
        contextWindowTokens: 200_000,
        contextUsagePercent: 38,
      });
      reopened.appendText("turn 2 done");
      reopened.succeedTurn();
      await third.collector.waitFor((message) => turnEvent(message, "turn/completed", turn2));

      const metadataAfterTurn2 = JSON.parse(await readFile(metadataPath, "utf8"));
      expect(metadataAfterTurn2.usageSnapshot?.turnCount).toBe(2);
      expect(metadataAfterTurn2.usageSnapshot?.values).toMatchObject({
        inputTokens: 18_000,
        cachedInputTokens: 8_000,
        outputTokens: 2_000,
        totalTokens: 20_000,
        contextUsedTokens: 76_000,
        contextWindowTokens: 200_000,
        contextUsagePercent: 38,
      });
      expect(metadataAfterTurn2.usageSnapshot?.values.totalCostUsd).toBeUndefined();
    } finally {
      vi.useRealTimers();
      if (third) await stopFixture(third);
      else if (second) {
        if (!secondClosed) await closeFixture(second);
        await rm(first.mappingStoreDirectory, { recursive: true, force: true });
      } else {
        if (!firstClosed) await closeFixture(first);
        await rm(first.mappingStoreDirectory, { recursive: true, force: true });
      }
    }
  });

  it("preserves pending usage clear across #reviveIdleSession when disk clear fails transiently and retries once writable", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const seed = createFixture();
    const mappingStoreDirectory = seed.mappingStoreDirectory;
    await closeFixture(seed);

    const store = new MappingStore({ directory: mappingStoreDirectory });
    let failClear = false;
    let clearAttempts = 0;
    const originalSave = store.saveUsageSnapshot.bind(store);
    vi.spyOn(store, "saveUsageSnapshot").mockImplementation(
      async (hostThreadId, expectedRef, values, expectedBoundary) => {
        if (values === null) {
          clearAttempts += 1;
          if (failClear) {
            throw new Error("EIO: transient sidecar write failure");
          }
        }
        return originalSave(hostThreadId, expectedRef, values, expectedBoundary);
      },
    );

    const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const f = createFixture({
      mappingStore: store,
      mappingStoreDirectory,
      externalAdapters: new Map([[adapter.harnessId, adapter]]),
    });
    let second: ReturnType<typeof createFixture> | undefined;
    let firstClosed = false;
    let nextId = 2_900;
    const inspectUsage = async (host: ReturnType<typeof createFixture>, threadId: string) => {
      const id = nextId++;
      writeRequest(host.desktopInput, {
        id,
        method: "codexhost/thread/usage/inspect",
        params: { threadId },
      });
      const response = await host.collector.waitFor((message) => message.id === id);
      return threadUsageInspectionSchema.parse(response.result).usage;
    };

    try {
      const threadId = await startPiThread(f);
      const turnId = await startPiTurn(f, threadId, nextId++);
      await f.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
      const session1 = adapter.sessions[0];
      if (!session1) throw new Error("Missing first session");
      session1.publishUsage({
        totalTokens: 5_000,
        totalCostUsd: 0.12,
        contextUsedTokens: 42_000,
        contextWindowTokens: 200_000,
        contextUsagePercent: 21,
      });
      session1.appendText("reply");
      session1.succeedTurn();
      await f.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));

      const snapshot1 = session1.persistedSnapshot();
      const nativeRef = session1.initialState.nativeRef;
      if (!nativeRef) throw new Error("Missing native ref");

      // Clear usage while disk writes for sidecar clear fail transiently, then trigger #reviveIdleSession.
      failClear = true;
      session1.publishUsage(null);
      await vi.waitFor(async () =>
        expect((await inspectUsage(f, threadId))?.contextUsedTokens).toBeUndefined(),
      );

      vi.spyOn(session1, "readSnapshot").mockResolvedValueOnce({
        ok: false,
        error: { code: "invalidState", message: "session closed", retryable: true },
      });
      const openSpy = vi.spyOn(adapter, "open").mockImplementation(async (input) => {
        if (input.kind !== "resume") throw new Error("Expected resume");
        const revived = new FakeHarnessSession(
          adapter.harnessId,
          adapter.catalog,
          adapter.catalog.defaultModel,
          nativeRef,
          snapshot1,
        );
        adapter.sessions.push(revived);
        return { ok: true, value: revived };
      });

      const readId = nextId++;
      writeRequest(f.desktopInput, {
        id: readId,
        method: "thread/read",
        params: { threadId, includeTurns: true },
      });
      expect(await f.collector.waitFor((message) => message.id === readId)).not.toHaveProperty(
        "error",
      );
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(clearAttempts).toBe(1);

      // Old snapshot is still on disk due to transient write error, but live inspect must NOT resurrect it.
      const metadataPath = join(mappingStoreDirectory, "thread-metadata", `${threadId}.json`);
      const metadataWhileFailed = JSON.parse(await readFile(metadataPath, "utf8"));
      expect(metadataWhileFailed.usageSnapshot?.values?.contextUsedTokens).toBe(42_000);
      const liveAfterRevive = await inspectUsage(f, threadId);
      expect(liveAfterRevive?.contextUsedTokens).toBeUndefined();
      expect(liveAfterRevive?.totalTokens).toBeUndefined();
      expect(liveAfterRevive?.totalCostUsd).toBeUndefined();

      // Once disk becomes writable again, the scheduled retry flush persists the clear.
      failClear = false;
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(async () => {
        const metadataAfterRetry = JSON.parse(await readFile(metadataPath, "utf8"));
        expect(metadataAfterRetry).not.toHaveProperty("usageSnapshot");
      });
      expect(clearAttempts).toBe(2);

      await closeFixture(f);
      firstClosed = true;

      second = createFixture({ mappingStoreDirectory });
      const coldAfterClear = await inspectUsage(second, threadId);
      expect(coldAfterClear?.contextUsedTokens).toBeUndefined();
      expect(coldAfterClear?.totalTokens).toBeUndefined();
      expect(coldAfterClear?.totalCostUsd).toBeUndefined();
    } finally {
      vi.useRealTimers();
      if (second) await stopFixture(second);
      else {
        if (!firstClosed) await closeFixture(f);
        await rm(mappingStoreDirectory, { recursive: true, force: true });
      }
    }
  });

  it("drops stale cold-restored context usage on succeeded compaction while keeping cumulative totals and post-compaction live context", async () => {
    const adapter1 = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const first = createFixture({
      externalAdapters: new Map([[adapter1.harnessId, adapter1]]),
    });
    const mappingStoreDirectory = first.mappingStoreDirectory;
    let second: ReturnType<typeof createFixture> | undefined;
    let third: ReturnType<typeof createFixture> | undefined;
    let firstClosed = false;
    let secondClosed = false;
    let nextId = 3_100;
    const inspectUsage = async (host: ReturnType<typeof createFixture>, threadId: string) => {
      const id = nextId++;
      writeRequest(host.desktopInput, {
        id,
        method: "codexhost/thread/usage/inspect",
        params: { threadId },
      });
      const response = await host.collector.waitFor((message) => message.id === id);
      return threadUsageInspectionSchema.parse(response.result).usage;
    };

    try {
      const threadId = await startPiThread(first);
      const turn1Id = await startPiTurn(first, threadId, nextId++);
      await first.collector.waitFor((message) => turnEvent(message, "turn/started", turn1Id));
      const session1 = adapter1.sessions[0];
      if (!session1) throw new Error("Missing first session");
      session1.publishUsage({
        inputTokens: 4_000,
        outputTokens: 1_000,
        totalTokens: 5_000,
        contextUsedTokens: 342_000,
        contextWindowTokens: 512_000,
        contextUsagePercent: (342_000 / 512_000) * 100,
      });
      session1.appendText("reply");
      session1.succeedTurn();
      await first.collector.waitFor((message) => turnEvent(message, "turn/completed", turn1Id));
      const persisted = session1.persistedSnapshot();
      const nativeRef = session1.initialState.nativeRef;
      if (!nativeRef) throw new Error("Missing native ref");
      await closeFixture(first);
      firstClosed = true;

      // Reopen cold so usage comes from restoredUsageSnapshot, then run failed & succeeded compactions.
      const adapter2 = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
      vi.spyOn(adapter2, "open").mockImplementation(async (input) => {
        if (input.kind !== "resume") throw new Error("Expected resume");
        const resumed = new FakeHarnessSession(
          adapter2.harnessId,
          adapter2.catalog,
          adapter2.catalog.defaultModel,
          nativeRef,
          persisted,
        );
        adapter2.sessions.push(resumed);
        return { ok: true, value: resumed };
      });
      second = createFixture({
        mappingStoreDirectory,
        externalAdapters: new Map([[adapter2.harnessId, adapter2]]),
      });

      const turn2Id = await startPiTurn(second, threadId, nextId++);
      await second.collector.waitFor((message) => turnEvent(message, "turn/started", turn2Id));
      const session2 = adapter2.sessions[0];
      if (!session2) throw new Error("Missing resumed session");
      // Emit cumulative tokens without context (typical replay before first live usage_update).
      session2.publishUsage({ inputTokens: 4_000, outputTokens: 1_000, totalTokens: 5_000 });
      expect(await inspectUsage(second, threadId)).toMatchObject({
        totalTokens: 5_000,
        contextUsedTokens: 342_000,
        contextWindowTokens: 512_000,
      });

      // Failed compaction must NOT drop restored context.
      const failedCompact = session2.startContextCompaction();
      session2.completeItem(failedCompact, {
        status: "failed",
        error: { code: "nativeFailure", message: "compact failed", retryable: true },
      });
      expect(await inspectUsage(second, threadId)).toMatchObject({
        contextUsedTokens: 342_000,
        contextWindowTokens: 512_000,
      });

      // Succeeded compaction clears stale cold-restored context while preserving cumulative totals.
      const succeededCompact = session2.startContextCompaction();
      session2.completeItem(succeededCompact, { status: "succeeded" });
      session2.succeedTurn();
      await second.collector.waitFor((message) => turnEvent(message, "turn/completed", turn2Id));

      const afterCompact = await inspectUsage(second, threadId);
      expect(afterCompact).toMatchObject({ totalTokens: 5_000 });
      expect(afterCompact?.contextUsedTokens).toBeUndefined();
      expect(afterCompact?.contextWindowTokens).toBeUndefined();
      expect(afterCompact?.contextUsagePercent).toBeUndefined();

      // Persisted snapshot on restart also stays free of pre-compaction context.
      await closeFixture(second);
      secondClosed = true;
      third = createFixture({ mappingStoreDirectory });
      const coldAfterCompact = await inspectUsage(third, threadId);
      expect(coldAfterCompact).toMatchObject({ totalTokens: 5_000 });
      expect(coldAfterCompact?.contextUsedTokens).toBeUndefined();
      expect(coldAfterCompact?.contextWindowTokens).toBeUndefined();
      expect(coldAfterCompact?.contextUsagePercent).toBeUndefined();

      // When an adapter reports fresh post-compaction context before compaction completes, keep it.
      const adapter3 = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
      const freshHost = createFixture({
        externalAdapters: new Map([[adapter3.harnessId, adapter3]]),
      });
      try {
        const freshThreadId = await startPiThread(freshHost);
        const freshTurnId = await startPiTurn(freshHost, freshThreadId, nextId++);
        await freshHost.collector.waitFor((message) =>
          turnEvent(message, "turn/started", freshTurnId),
        );
        const freshSession = adapter3.sessions[0];
        if (!freshSession) throw new Error("Missing fresh session");
        const compactId = freshSession.startContextCompaction();
        freshSession.publishUsage({
          contextUsedTokens: 18_000,
          contextWindowTokens: 200_000,
          contextUsagePercent: 9,
        });
        freshSession.completeItem(compactId, { status: "succeeded" });
        freshSession.succeedTurn();
        await freshHost.collector.waitFor((message) =>
          turnEvent(message, "turn/completed", freshTurnId),
        );
        expect(await inspectUsage(freshHost, freshThreadId)).toMatchObject({
          contextUsedTokens: 18_000,
          contextWindowTokens: 200_000,
          contextUsagePercent: 9,
        });
      } finally {
        await stopFixture(freshHost);
      }
    } finally {
      if (third) await stopFixture(third);
      else if (second) {
        if (!secondClosed) await closeFixture(second);
        await rm(mappingStoreDirectory, { recursive: true, force: true });
      } else {
        if (!firstClosed) await closeFixture(first);
        await rm(mappingStoreDirectory, { recursive: true, force: true });
      }
    }
  });
});
