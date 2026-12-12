import { mkdtempSync, rmSync } from "node:fs";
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
} from "@codexhost/shared-contracts";
import { expect, it } from "vitest";
import type { ClientChannelEvents } from "../src/client-channel-events.js";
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

it("pushes a committed return to another Remote Control connection watching the same store", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "handoff-observers-"));
  const store = new MappingStore({ directory });
  const common = {
    mappingStore: store,
    mappingStoreDirectory: directory,
    closeMappingStoreOnExit: false,
    handoffObservers: new Set<ClientChannelEvents>(),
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
