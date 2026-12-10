import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { JsonObject } from "@codexhost/protocol-core";
import {
  GROUPS_CREATE_METHOD,
  THREAD_HANDOFF_CAPABILITIES_METHOD,
  THREAD_HANDOFF_METHOD,
  groupsCreateResultSchema,
  threadHandoffResultSchema,
} from "@codexhost/shared-contracts";
import { afterEach, expect, it, vi } from "vitest";
import { DelegationControlRegistry } from "../src/delegation-control-registry.js";
import type { DelegationWatchStore } from "../src/delegation-watch-store.js";
import { createRemoteSharedExternalBridge } from "../src/run-host-runtime.js";
import { SharedThreadBridge } from "../src/shared-thread-bridge.js";
import {
  completePiTurn,
  createFixture,
  readJsonLine,
  startExternalThread,
  startPiThread,
  startPiTurn,
  stopFixture,
  turnEvent,
  writeRequest,
} from "./app-server-host-fixture.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function watchFixture(watchStore?: DelegationWatchStore) {
  const registry = new DelegationControlRegistry(watchStore ? { watchStore } : {});
  const fixture = createFixture({
    onDelegationApi: (api) => registry.register(api),
    watchRebindRegistry: registry,
  });
  cleanups.push(
    () => stopFixture(fixture),
    () => registry.close(),
  );
  const call = async (method: string, params: JsonObject) => {
    const response = await fixture.host.handleClientRequest(method, params);
    if ("error" in response) throw new Error(response.error.message);
    return response.result;
  };
  const watch = async (source: string, id: number) => {
    const child = await startExternalThread(fixture, "codexhost/pi-native", id);
    const turn = await startPiTurn(fixture, child, id + 1);
    await fixture.collector.waitFor((m) => turnEvent(m, "turn/started", turn));
    await expect(
      registry.watch({ threadId: child, notifyThreadId: source, timeoutMs: 60_000 }),
    ).resolves.toMatchObject({ state: "watching" });
    return child;
  };
  return { fixture, registry, call, watch };
}

it("holds the source through target creation, preserves historical and legacy handoffs, and releases after rollback", async () => {
  const { fixture, registry, call, watch } = watchFixture();
  const sourceThreadId = await startPiThread(fixture);
  const first = await completePiTurn(fixture, sourceThreadId, 2);
  await completePiTurn(fixture, sourceThreadId, 3);
  const child = await watch(sourceThreadId, 4);
  const params = { sourceThreadId, targetHarnessId: "pi", rebindGroupMembers: false };

  const official = fixture.official;
  const pending = fixture.host.handleClientRequest(THREAD_HANDOFF_METHOD, {
    ...params,
    targetHarnessId: "codex",
    rebindWatches: true,
  });
  const start = await readJsonLine(official.stdin);
  expect(start.method).toBe("thread/start");
  await expect(call(THREAD_HANDOFF_METHOD, { ...params, rebindWatches: true })).rejects.toThrow(
    /busy/i,
  );

  for (const flags of [{}, { rebindWatches: false }]) {
    const raw = await call(THREAD_HANDOFF_METHOD, { ...params, lastTurnId: first, ...flags });
    expect(Object.keys(raw as JsonObject).sort()).toEqual(["handoff", "threadId"]);
    const { handoff } = threadHandoffResultSchema.parse(raw);
    expect(handoff.boundaryTurnNumber).toBe(1);
    expect(handoff.preview).not.toContain("## Watch snapshot");
  }
  expect((await registry.watches()).watches).toMatchObject([
    { threadId: child, notifyThreadId: sourceThreadId },
  ]);

  writeRequest(official.stdout, { id: start.id, result: { thread: { id: "abandoned" } } });
  const inject = await readJsonLine(official.stdin);
  expect(inject.method).toBe("thread/inject_items");
  writeRequest(official.stdout, {
    id: inject.id,
    error: { code: -32000, message: "injection failed" },
  });
  const rollback = await readJsonLine(official.stdin);
  expect(rollback).toMatchObject({ method: "thread/delete", params: { threadId: "abandoned" } });
  writeRequest(official.stdout, { id: rollback.id, result: {} });
  await expect(pending).resolves.toMatchObject({
    error: { message: expect.stringContaining("injection failed") },
  });

  const result = threadHandoffResultSchema.parse(
    await call(THREAD_HANDOFF_METHOD, { ...params, lastTurnId: first, rebindWatches: true }),
  );
  expect(result.reboundWatches).toMatchObject([{ threadId: child, status: "rebound" }]);
  expect(result.handoff.boundaryTurnNumber).toBe(1);
  expect(result.handoff.preview).toContain(child);
  expect((await registry.watches()).watches).toMatchObject([
    { threadId: child, notifyThreadId: result.threadId },
  ]);
});

it("preserves the boundary RPC error when abort persistence fails and permits the next handoff", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "handoff-abort-"));
  cleanups.push(() => rm(directory, { force: true, recursive: true }));
  const { fixture, registry, call } = watchFixture({
    directory,
    adopt: async () => [],
    save: async () => {},
    remove: async () => {},
  });
  const sourceThreadId = await startPiThread(fixture);
  await completePiTurn(fixture, sourceThreadId, 2);
  const begin = registry.beginWatchRebind.bind(registry);
  const intents = path.join(directory, "handoff-intents");
  let failedId: string | undefined;
  vi.spyOn(registry, "beginWatchRebind").mockImplementationOnce(async (source) => {
    const transaction = await begin(source);
    failedId = transaction.handoffId;
    const file = path.join(intents, failedId + ".json");
    await rename(file, file + ".offline");
    await mkdir(file);
    return transaction;
  });
  const params = { sourceThreadId, targetHarnessId: "pi", rebindWatches: true };
  await expect(
    fixture.host.handleClientRequest(THREAD_HANDOFF_METHOD, {
      ...params,
      lastTurnId: "missing",
    }),
  ).resolves.toMatchObject({ error: { code: -32080 } });
  const file = path.join(intents, failedId + ".json");
  await rm(file, { recursive: true });
  await rename(file + ".offline", file);
  expect((await registry.readWatchRebind(failedId!))?.phase).toBe("preparing");
  await expect(call(THREAD_HANDOFF_METHOD, params)).resolves.toHaveProperty("threadId");
  expect((await registry.readWatchRebind(failedId!))?.phase).toBe("aborted");
});

it("returns group and per-watch persistence failures alongside the new target and successful rebinds", async () => {
  let failWatch: string | undefined;
  const { fixture, registry, call, watch } = watchFixture({
    adopt: async () => [],
    save: async (record) => {
      if (record.threadId === failWatch && record.notifyThreadId !== sourceThreadId)
        throw new Error("watch write failed");
    },
    remove: async () => {},
  });
  await fixture.ready;
  const { room } = groupsCreateResultSchema.parse(
    await call(GROUPS_CREATE_METHOD, {
      title: "Review",
      defaultCwd: "/synthetic",
      members: [{ kind: "harness", harnessId: "pi", displayName: "Reviewer" }],
    }),
  );
  const sourceThreadId = room.members[0]!.threadId;
  await completePiTurn(fixture, sourceThreadId, 1);
  const goodWatch = await watch(sourceThreadId, 2);
  failWatch = await watch(sourceThreadId, 4);

  vi.spyOn(fixture.mappingStore, "saveGroupRoom").mockRejectedValueOnce(
    new Error("room write failed"),
  );
  const result = threadHandoffResultSchema.parse(
    await call(THREAD_HANDOFF_METHOD, {
      sourceThreadId,
      targetHarnessId: "pi",
      rebindWatches: true,
      rebindGroupMembers: true,
    }),
  );
  expect(result.groupRebindFailures).toMatchObject([
    { roomId: room.roomId, message: expect.stringContaining("room write failed") },
  ]);
  expect(result.watchRebindFailures).toMatchObject([
    { threadId: failWatch, message: "watch write failed" },
  ]);
  expect(result.reboundWatches).toMatchObject([{ threadId: goodWatch, status: "rebound" }]);
  expect((await registry.watches()).watches).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ threadId: failWatch, notifyThreadId: sourceThreadId }),
      expect.objectContaining({ threadId: goodWatch, notifyThreadId: result.threadId }),
    ]),
  );
  expect(await fixture.mappingStore.getThreadHandoff?.(result.threadId)).toEqual(result.handoff);
});

it.each([true, false])(
  "probes the handoff owner with delegateCreates=%s",
  async (delegateCreates) => {
    const closed = Promise.withResolvers<void>();
    const bridge = new SharedThreadBridge({
      delegateCreates,
      diagnose: () => {},
      connect: async () => ({
        request: async (method, params) => {
          if (method === "codexhost/thread/ownership/list") {
            return {
              result: {
                threads: (params.threadIds as string[]).map((threadId) =>
                  threadId === "shared"
                    ? { threadId, owner: "external", harnessId: "pi" }
                    : { threadId, owner: "codex" },
                ),
              },
            };
          }
          if (method === THREAD_HANDOFF_CAPABILITIES_METHOD) {
            return { error: { code: -32601, message: "older shared Host" } };
          }
          return { result: {} };
        },
        respond: async () => {},
        subscribe: () => () => {},
        closed: closed.promise,
        close: () => closed.resolve(),
      }),
    });
    const fixture = createFixture({ sharedThreads: bridge });
    cleanups.push(() => stopFixture(fixture));
    await fixture.ready;
    const probe = (sourceThreadId: string) =>
      fixture.host.handleClientRequest(THREAD_HANDOFF_CAPABILITIES_METHOD, { sourceThreadId });
    const unsupported = { error: { code: -32601, message: "older shared Host" } };
    await expect(probe("shared")).resolves.toEqual(unsupported);
    await expect(probe("local")).resolves.toEqual(
      delegateCreates ? unsupported : { result: { watchRebindV1: false } },
    );
  },
);

it("keeps SSH listener handoffs on the independent owner when its runtime is unavailable", async () => {
  const fixture = createFixture({
    externalOnly: true,
    sharedThreads: createRemoteSharedExternalBridge(undefined, {}, "unused"),
  });
  cleanups.push(() => stopFixture(fixture));
  for (const method of [THREAD_HANDOFF_CAPABILITIES_METHOD, THREAD_HANDOFF_METHOD]) {
    const params =
      method === THREAD_HANDOFF_METHOD
        ? { sourceThreadId: "native", targetHarnessId: "pi", rebindWatches: true }
        : { sourceThreadId: "native" };
    writeRequest(fixture.desktopInput, { id: method, method, params });
    const reply = await fixture.collector.waitFor((message) => message.id === method);
    expect(reply).toMatchObject({ error: { code: -32090 } });
  }
  expect(fixture.adapter.sessions).toHaveLength(0);
});
