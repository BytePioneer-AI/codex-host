import type { HarnessSessionState } from "@codexhost/harness-adapter";
import type { JsonObject } from "@codexhost/protocol-core";
import {
  THREAD_CATALOG_READ_METHOD,
  hostThreadIdSchema,
  threadCatalogReadResultSchema,
} from "@codexhost/shared-contracts";
import { afterEach, expect, it, vi } from "vitest";
import { OfficialRuntimeClient } from "../src/codex-runtime/official-runtime-scope.js";
import { OfficialAdmissionError } from "../src/codex-runtime/official-work-gate.js";
import { createFixture, stopFixture, writeRequest } from "./app-server-host-fixture.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0)) await close();
});

it("routes the public catalog through existing client and Desktop/CDP entry points and validates params", async () => {
  const fixture = createFixture();
  cleanup.push(() => stopFixture(fixture));
  await fixture.ready;
  const request = vi.spyOn(OfficialRuntimeClient.prototype, "request").mockResolvedValue({
    result: { data: [{ id: "native", createdAt: 1, updatedAt: 1 }], nextCursor: null },
  });
  const reply = await fixture.host.handleClientRequest(THREAD_CATALOG_READ_METHOD, {});
  expect(reply).toHaveProperty("result");
  if (!("result" in reply)) throw new Error("Expected catalog");
  expect(threadCatalogReadResultSchema.parse(reply.result)).toEqual({
    threads: [{ id: "native", createdAt: 1, updatedAt: 1, turns: [] }],
    ownership: [{ threadId: "native", owner: "codex" }],
    archivedThreadIds: [],
    officialCursor: { live: null },
  });
  expect(request).toHaveBeenCalledExactlyOnceWith("thread/list", {
    archived: false,
    limit: 20,
    cursor: null,
    sortKey: "recency_at",
    sortDirection: "desc",
    modelProviders: [],
  });
  expect(fixture.spawnOfficial).toHaveBeenCalledTimes(1);
  await expect(
    fixture.host.handleClientRequest(THREAD_CATALOG_READ_METHOD, { includeArchived: "true" }),
  ).resolves.toMatchObject({ error: { code: -32602 } });
  await expect(
    fixture.host.handleClientRequest(THREAD_CATALOG_READ_METHOD, { cursor: "unsupported" }),
  ).resolves.toMatchObject({ error: { code: -32602 } });
  writeRequest(fixture.desktopInput, { id: 900, method: THREAD_CATALOG_READ_METHOD, params: {} });
  expect(await fixture.collector.waitFor((message) => message.id === 900)).toMatchObject({
    result: reply.result,
  });
  expect(request).toHaveBeenCalledTimes(2);
});

it("keeps real native Turn times per Thread until deletion", async () => {
  const fixture = createFixture();
  cleanup.push(() => stopFixture(fixture));
  await fixture.ready;
  const row = { id: "native", createdAt: 1, updatedAt: 90_000, turns: [] };
  vi.spyOn(OfficialRuntimeClient.prototype, "request").mockResolvedValue({
    result: { data: [row], nextCursor: null },
  });
  const read = async () => {
    const reply = await fixture.host.handleClientRequest(THREAD_CATALOG_READ_METHOD, {});
    if (!("result" in reply)) throw new Error("Expected catalog");
    return threadCatalogReadResultSchema.parse(reply.result).threads;
  };
  const notify = async (method: string, turn?: JsonObject, threadId = row.id) => {
    const params = { threadId, ...(turn ? { turn } : {}) };
    writeRequest(fixture.official.stdout, { method, params });
    await fixture.collector.waitFor(
      (message) =>
        message.method === method && JSON.stringify(message.params) === JSON.stringify(params),
    );
  };
  const start = { id: "first", status: "inProgress", startedAt: 63_896 };
  await notify("turn/started", start);
  await notify("item/agentMessage/delta");
  await notify("thread/name/updated");
  await notify("turn/completed", { ...start, status: "completed", completedAt: 72_000 }, "other");
  expect(await read()).toEqual([{ ...row, codexhostLastStartedAt: 63_896 }]);
  await notify("turn/completed", { ...start, status: "completed", completedAt: 65_016 });
  expect(await read()).toEqual([
    { ...row, codexhostLastStartedAt: 63_896, codexhostLastCompletedAt: 65_016 },
  ]);
  await notify("turn/started", { ...start, id: "second", startedAt: 66_000 });
  await notify("turn/completed", { id: "older", status: "failed", startedAt: 2, completedAt: 3 });
  await notify("turn/completed", { ...start, completedAt: 80_000 });
  await notify("turn/completed", {
    id: "invalid",
    status: "completed",
    startedAt: 81_000,
    completedAt: 80_000,
  });
  expect(await read()).toEqual([
    { ...row, codexhostLastStartedAt: 66_000, codexhostLastCompletedAt: 65_016 },
  ]);
  await notify("turn/completed", { id: "second", status: "interrupted", completedAt: 67_000 });
  expect(await read()).toEqual([
    { ...row, codexhostLastStartedAt: 66_000, codexhostLastCompletedAt: 67_000 },
  ]);
  await notify("thread/deleted");
  await notify("turn/started", { ...start, id: "empty", startedAt: -1 });
  await notify("turn/completed", { id: "bad", status: "completed", completedAt: "80" });
  await notify("turn/completed", {
    id: "unknown",
    status: "completed",
    codexhostTurnOutcome: { status: "unknown", reason: "No terminal evidence" },
    completedAt: 82_000,
  });
  expect(await read()).toEqual([row]);
});

it("returns external-only metadata when lazy admission is explicitly unavailable", async () => {
  const fixture = createFixture({ externalOnly: true });
  cleanup.push(() => stopFixture(fixture));
  await vi.waitFor(async () => expect(await fixture.mappingStore.listThreads()).toEqual([]));
  const started = await fixture.host.handleClientRequest("thread/start", {
    model: "codexhost/pi-native",
    cwd: "/synthetic",
  });
  expect(started).toHaveProperty("result");
  if (!("result" in started)) throw new Error("Expected external Thread");
  const threadId = ((started.result as JsonObject).thread as JsonObject).id;
  const initialize = vi
    .spyOn(OfficialRuntimeClient.prototype, "initialize")
    .mockRejectedValue(new OfficialAdmissionError("unavailable"));
  const request = vi.spyOn(OfficialRuntimeClient.prototype, "request");
  const reply = await fixture.host.handleClientRequest(THREAD_CATALOG_READ_METHOD, {
    includeArchived: true,
  });
  expect(reply).toMatchObject({
    result: {
      threads: [{ id: threadId, turns: [] }],
      ownership: [{ threadId, owner: "external", harnessId: "pi" }],
      archivedThreadIds: [],
    },
  });
  expect(initialize).toHaveBeenCalledTimes(1);
  expect(await fixture.host.handleClientRequest("thread/archive", { threadId })).toHaveProperty(
    "result",
  );
  expect(await fixture.host.handleClientRequest(THREAD_CATALOG_READ_METHOD, {})).toMatchObject({
    result: { threads: [], ownership: [], archivedThreadIds: [threadId] },
  });
  expect(initialize).toHaveBeenCalledTimes(2);
  expect(fixture.spawnOfficial).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

it.each([false, true])(
  "keeps submitted Threads in the catalog while native identity is deferred (prewarm: %s)",
  async (prewarm) => {
    const fixture = createFixture();
    cleanup.push(() => stopFixture(fixture));
    await fixture.ready;
    vi.spyOn(OfficialRuntimeClient.prototype, "request").mockResolvedValue({
      result: { data: [], nextCursor: null },
    });
    let nativeState: HarnessSessionState = {};
    const open = fixture.adapter.open.bind(fixture.adapter);
    vi.spyOn(fixture.adapter, "open").mockImplementation(async (input) => {
      const result = await open(input);
      if (result.ok) {
        nativeState = result.value.initialState;
        Object.defineProperty(result.value, "initialState", {
          value: { ...nativeState, nativeRef: undefined },
        });
        vi.spyOn(result.value, "readSnapshot").mockResolvedValue({
          ok: true,
          value: { turns: [] },
        });
      }
      return result;
    });
    const started = await fixture.host.handleClientRequest("thread/start", {
      model: "codexhost/pi-native",
      cwd: "/synthetic",
      ...(prewarm ? { codexhostPrewarm: true } : {}),
    });
    if (!("result" in started)) throw new Error("Expected external Thread");
    const threadId = hostThreadIdSchema.parse(
      ((started.result as JsonObject).thread as JsonObject).id,
    );
    const catalog = async (includeArchived = false) => {
      const reply = await fixture.host.handleClientRequest(THREAD_CATALOG_READ_METHOD, {
        includeArchived,
      });
      if (!("result" in reply)) throw new Error("Expected catalog");
      return threadCatalogReadResultSchema.parse(reply.result);
    };
    expect((await catalog()).threads).toEqual([]);
    expect(
      await fixture.host.handleClientRequest("turn/start", {
        threadId,
        input: [{ type: "text", text: "first message" }],
      }),
    ).toHaveProperty("result");
    expect(await fixture.mappingStore.getThread(threadId)).toMatchObject({ state: "creating" });
    expect((await catalog()).threads).toMatchObject([{ id: threadId, status: { type: "active" } }]);

    writeRequest(fixture.desktopInput, { id: 910, method: "thread/list", params: {} });
    expect(await fixture.collector.waitFor((message) => message.id === 910)).toMatchObject({
      result: { data: [{ id: threadId }] },
    });
    const session = fixture.adapter.sessions[0];
    if (!session) throw new Error("Expected Session");
    session.failTurn({ code: "nativeFailure", message: "Native startup failed", retryable: true });
    const completed = await fixture.collector.waitFor(
      (message) => message.method === "turn/completed",
    );
    const turn = (completed.params as JsonObject).turn as JsonObject;
    const times = {
      codexhostLastStartedAt: turn.startedAt,
      codexhostLastCompletedAt: turn.completedAt,
    };
    expect((await catalog()).threads).toMatchObject([
      { id: threadId, status: { type: "idle" }, ...times },
    ]);
    const params = { threadId, includeTurns: false };
    expect(await fixture.host.handleClientRequest("thread/read", params)).toMatchObject({
      result: { thread: { id: threadId, ...times } },
    });
    writeRequest(fixture.desktopInput, { id: 911, method: "thread/read", params });
    const desktop = await fixture.collector.waitFor((message) => message.id === 911);
    expect(desktop).toHaveProperty("result.thread.id", threadId);
    expect(desktop).not.toHaveProperty("result.thread.codexhostLastCompletedAt");

    expect(await fixture.host.handleClientRequest("thread/archive", { threadId })).toHaveProperty(
      "result",
    );
    expect(await catalog()).toMatchObject({ threads: [], archivedThreadIds: [threadId] });
    expect((await catalog(true)).threads.map((thread) => thread.id)).toEqual([threadId]);
    expect(await fixture.host.handleClientRequest("thread/unarchive", { threadId })).toHaveProperty(
      "result",
    );
    expect((await catalog()).threads.map((thread) => thread.id)).toEqual([threadId]);

    session.emitEvent({ type: "session.state.changed", state: nativeState });
    await vi.waitFor(async () =>
      expect(await fixture.mappingStore.getThread(threadId)).toMatchObject({ state: "ready" }),
    );
    expect((await catalog()).threads.map((thread) => thread.id)).toEqual([threadId]);
  },
);

it("lazily initializes the existing managed scope on a cold external Host and reuses it across catalog reads", async () => {
  const fixture = createFixture({ externalOnly: true });
  cleanup.push(() => stopFixture(fixture));
  const requests: JsonObject[] = [];
  let buffer = "";
  fixture.official.stdin.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    let end: number;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const request = JSON.parse(buffer.slice(0, end)) as JsonObject;
      buffer = buffer.slice(end + 1);
      requests.push(request);
      if (request.id === undefined) continue;
      const archived = (request.params as JsonObject).archived === true;
      fixture.official.stdout.write(
        `${JSON.stringify({
          id: request.id,
          result:
            request.method === "thread/list"
              ? {
                  data: [
                    {
                      id: archived ? "native-archived" : "native",
                      createdAt: archived ? 1 : 2,
                      updatedAt: 3,
                    },
                  ],
                  nextCursor: null,
                }
              : {},
        })}\n`,
      );
    }
  });
  await vi.waitFor(async () => expect(await fixture.mappingStore.listThreads()).toEqual([]));
  expect(fixture.spawnOfficial).not.toHaveBeenCalled();
  expect(
    await fixture.host.handleClientRequest(THREAD_CATALOG_READ_METHOD, { includeArchived: true }),
  ).toMatchObject({
    result: {
      threads: [{ id: "native" }, { id: "native-archived" }],
      archivedThreadIds: ["native-archived"],
    },
  });
  expect(await fixture.host.handleClientRequest(THREAD_CATALOG_READ_METHOD, {})).toMatchObject({
    result: { threads: [{ id: "native" }], archivedThreadIds: [] },
  });
  expect(fixture.spawnOfficial).toHaveBeenCalledTimes(1);
  expect(requests.filter((request) => request.method === "initialize")).toHaveLength(1);
  expect(
    requests.filter((request) => request.method === "thread/list").map((request) => request.params),
  ).toEqual([
    {
      archived: false,
      cursor: null,
      limit: 20,
      sortKey: "recency_at",
      sortDirection: "desc",
      modelProviders: [],
    },
    {
      archived: true,
      cursor: null,
      limit: 20,
      sortKey: "recency_at",
      sortDirection: "desc",
      modelProviders: [],
    },
    {
      archived: false,
      cursor: null,
      limit: 20,
      sortKey: "recency_at",
      sortDirection: "desc",
      modelProviders: [],
    },
  ]);
});

it("includes native Turn times in a client metadata read outside the catalog page", async () => {
  const fixture = createFixture({ externalOnly: true });
  cleanup.push(() => stopFixture(fixture));
  const threadId = "outside-page";
  const thread = { id: threadId, updatedAt: 10, turns: [] };
  fixture.official.stdin.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString().trim().split("\n")) {
      const request = JSON.parse(line) as JsonObject;
      if (request.id !== undefined)
        writeRequest(fixture.official.stdout, {
          id: request.id,
          result: request.method === "thread/read" ? { thread } : {},
        });
    }
  });
  await vi.waitFor(async () => expect(await fixture.mappingStore.listThreads()).toEqual([]));
  const read = () =>
    fixture.host.handleClientRequest("thread/read", { threadId, includeTurns: false });
  expect(await read()).toEqual({ result: { thread } });
  let completed = false;
  const unsubscribe = fixture.host.clientEvents.subscribe((event) => {
    if (
      event.type === "changed" &&
      event.threadId === threadId &&
      event.method === "turn/completed"
    )
      completed = true;
  });
  writeRequest(fixture.official.stdout, {
    method: "turn/completed",
    params: { threadId, turn: { id: "t", status: "completed", startedAt: 20, completedAt: 50 } },
  });
  await vi.waitFor(() => expect(completed).toBe(true));
  unsubscribe();
  expect(await read()).toEqual({
    result: { thread: { ...thread, codexhostLastStartedAt: 20, codexhostLastCompletedAt: 50 } },
  });
  expect(
    await fixture.host.handleClientRequest("thread/read", { threadId, includeTurns: true }),
  ).toEqual({ result: { thread } });
});

it("preserves official RPC errors and fails unavailable, invalid, and thrown official requests instead of returning an empty catalog", async () => {
  const fixture = createFixture();
  cleanup.push(() => stopFixture(fixture));
  await fixture.ready;
  const request = vi
    .spyOn(OfficialRuntimeClient.prototype, "request")
    .mockResolvedValueOnce({
      error: { code: -32123, message: "native failure", data: { retryable: true } },
    })
    .mockRejectedValueOnce(new OfficialAdmissionError("unavailable"))
    .mockResolvedValueOnce({ result: { data: "invalid" } })
    .mockRejectedValueOnce(new Error("native request failed"));
  expect(await fixture.host.handleClientRequest(THREAD_CATALOG_READ_METHOD, {})).toEqual({
    error: { code: -32123, message: "native failure" },
  });
  for (let i = 0; i < 3; i++) {
    expect(await fixture.host.handleClientRequest(THREAD_CATALOG_READ_METHOD, {})).toMatchObject({
      error: { code: -32082 },
    });
  }
  expect(request).toHaveBeenCalledTimes(4);
});
