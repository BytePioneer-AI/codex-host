import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MappingStore } from "@codexhost/mapping-store";
import {
  THREAD_HANDOFF_METHOD,
  THREAD_HANDOFF_RETURN_METHOD,
  THREAD_TREE_SNAPSHOT_METHOD,
  THREAD_TREE_WATCH_METHOD,
  hostThreadIdSchema,
  threadHandoffResultSchema,
  threadTreeWatchResultSchema,
  type HostThreadId,
} from "@codexhost/shared-contracts";
import { expect, it, vi } from "vitest";
import { DelegationControlRegistry } from "../src/delegation-control-registry.js";
import { FileDelegationWatchStore } from "../src/delegation-watch-store.js";
import {
  closeFixture,
  completePiTurn,
  createFixture,
  startPiThread,
  writeRequest,
} from "./app-server-host-fixture.js";

async function startPair(fixture: ReturnType<typeof createFixture>) {
  const targetThreadId = hostThreadIdSchema.parse(await startPiThread(fixture));
  await completePiTurn(fixture, targetThreadId, 2);
  const reply = await fixture.host.handleClientRequest(THREAD_HANDOFF_METHOD, {
    sourceThreadId: targetThreadId,
    targetHarnessId: "pi",
    rebindGroupMembers: false,
  });
  if ("error" in reply) throw Error(reply.error.message);
  const { threadId: sourceThreadId } = threadHandoffResultSchema.parse(reply.result);
  await completePiTurn(fixture, sourceThreadId, 3, 1);
  return { sourceThreadId, targetThreadId };
}

it("pushes handback publication and deletion to another connection watching the same store", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "handoff-observers-"));
  const store = new MappingStore({ directory });
  const common = {
    mappingStore: store,
    mappingStoreDirectory: directory,
    closeMappingStoreOnExit: false,
    handoffObservers: new Set<(id: HostThreadId) => void>(),
  };
  const writer = createFixture(common);
  let reader: ReturnType<typeof createFixture> | undefined;
  try {
    const params = await startPair(writer);
    reader = createFixture(common);
    await reader.ready;
    writeRequest(reader.desktopInput, { id: 1, method: THREAD_TREE_WATCH_METHOD, params: {} });
    const initial = threadTreeWatchResultSchema.parse(
      (await reader.collector.waitFor((msg) => msg.id === 1)).result,
    );
    expect(initial.snapshot.handoffReturns?.[params.targetThreadId]).toBeUndefined();
    await reader.collector.waitFor(
      (msg) =>
        msg.method === THREAD_TREE_SNAPSHOT_METHOD &&
        threadTreeWatchResultSchema.parse(msg.params).subscriptionId === initial.subscriptionId,
    );
    expect(
      await writer.host.handleClientRequest(THREAD_HANDOFF_RETURN_METHOD, params),
    ).toHaveProperty("result");
    const pushed = await reader.collector.waitFor((msg) => {
      if (msg.method !== THREAD_TREE_SNAPSHOT_METHOD) return false;
      const next = threadTreeWatchResultSchema.parse(msg.params);
      return (
        next.subscriptionId === initial.subscriptionId &&
        next.snapshot.handoffReturns?.[params.targetThreadId]?.sourceThreadId ===
          params.sourceThreadId
      );
    }, 2000);
    expect(pushed.method).toBe(THREAD_TREE_SNAPSHOT_METHOD);
    const publishedRevision = threadTreeWatchResultSchema.parse(pushed.params).snapshot.revision;
    expect(
      await writer.host.handleClientRequest("thread/delete", { threadId: params.sourceThreadId }),
    ).toHaveProperty("result");
    await reader.collector.waitFor((msg) => {
      if (msg.method !== THREAD_TREE_SNAPSHOT_METHOD) return false;
      const next = threadTreeWatchResultSchema.parse(msg.params);
      return (
        next.subscriptionId === initial.subscriptionId &&
        next.snapshot.revision > publishedRevision &&
        next.snapshot.handoffReturns?.[params.targetThreadId] === undefined &&
        next.snapshot.handoffs?.[params.sourceThreadId] === undefined
      );
    }, 2000);
  } finally {
    if (reader) await closeFixture(reader);
    await closeFixture(writer);
    await store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("rejects a return while an earlier archive is waiting to commit", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "handoff-archive-"));
  const writing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let archiveTarget: string | undefined;
  const store = new MappingStore({
    directory,
    beforeReplace: async (next) => {
      if (next.hostThreadId === archiveTarget && next.archived) {
        writing.resolve();
        await release.promise;
      }
    },
  });
  const writer = createFixture({ mappingStore: store, mappingStoreDirectory: directory });
  try {
    const params = await startPair(writer);
    archiveTarget = params.targetThreadId;
    const archival = writer.host.handleClientRequest("thread/archive", { threadId: archiveTarget });
    await writing.promise;
    // Release even when a broken implementation queues the return behind the archive.
    const timer = setTimeout(release.resolve, 1500);
    try {
      writeRequest(writer.desktopInput, { id: 10, method: THREAD_HANDOFF_RETURN_METHOD, params });
      const handback = await writer.collector.waitFor((msg) => msg.id === 10);
      expect(handback).toMatchObject({ error: { data: { code: "THREAD_BUSY" } } });
    } finally {
      clearTimeout(timer);
      release.resolve();
      await archival;
    }
    expect(await store.getThreadHandoffReturn(params.targetThreadId)).toBeNull();
    expect((await store.getThread(params.targetThreadId))?.pendingInjectedText ?? []).toEqual([]);
  } finally {
    release.resolve();
    await closeFixture(writer);
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each(["a restart", "a transient write failure"] as const)(
  "finishes a published notice after %s without another handback request",
  async (fault) => {
    const directory = mkdtempSync(path.join(tmpdir(), "handoff-notice-recovery-"));
    const mailbox = path.join(directory, "mail");
    const start = () => {
      const watches = new DelegationControlRegistry({
        watchStore: new FileDelegationWatchStore(mailbox),
      });
      const fixture = createFixture({
        mappingStoreDirectory: directory,
        watchRebindRegistry: watches,
        onDelegationApi: (api) => watches.register(api),
        handoffNotifications: watches.handoffNotifications.bind(watches),
      });
      return { fixture, watches };
    };
    writeFileSync(mailbox, "unavailable");
    let runtime = start();
    try {
      const params = await startPair(runtime.fixture);
      expect(
        await runtime.fixture.host.handleClientRequest(THREAD_HANDOFF_RETURN_METHOD, {
          ...params,
          lastTurnId: "outdated",
        }),
      ).toMatchObject({ error: { data: { code: "CONFLICT" } } });
      const result = await runtime.fixture.host.handleClientRequest(
        THREAD_HANDOFF_RETURN_METHOD,
        params,
      );
      expect(result).toMatchObject({
        error: { data: { code: "DELEGATION_FAILED", published: true, retryable: true } },
      });
      expect(
        await runtime.fixture.mappingStore.getThreadHandoffReturn?.(params.targetThreadId),
      ).toMatchObject({
        sourceThreadId: params.sourceThreadId,
      });
      if (fault === "a restart") {
        await closeFixture(runtime.fixture);
        runtime.watches.close();
      }
      rmSync(mailbox);
      if (fault === "a restart") {
        runtime = start();
        await runtime.fixture.ready;
      }
      await vi
        .waitFor(
          async () => {
            const { watches } = await runtime.watches.watches();
            expect(
              watches.filter(
                (w) =>
                  w.threadId === params.sourceThreadId &&
                  w.message?.includes("thread://" + params.targetThreadId),
              ),
            ).toHaveLength(1);
          },
          { timeout: 3000 },
        )
        .catch(async (error) => {
          const pending = await runtime.fixture.mappingStore.getPendingThreadHandoffReturn?.(
            params.targetThreadId,
          );
          throw new Error(
            `Notice recovery failed (published: ${String(pending?.published)}). ${String(runtime.fixture.diagnosticOutput.read() ?? "")}`,
            { cause: error },
          );
        });
      const record = await runtime.fixture.mappingStore.getThread(params.targetThreadId);
      expect(record?.pendingInjectedText).toHaveLength(1);
    } finally {
      await closeFixture(runtime.fixture);
      runtime.watches.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
