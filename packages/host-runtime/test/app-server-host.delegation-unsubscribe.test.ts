import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { MappingStore } from "@codexhost/mapping-store";
import type { JsonObject } from "@codexhost/protocol-core";
import type { DelegationControlApi } from "../src/delegation-types.js";
import { createFixture, readJsonLine, stopFixture } from "./app-server-host-fixture.js";

async function answerOfficialChildName(
  fixture: ReturnType<typeof createFixture>,
  name?: string,
): Promise<void> {
  const request = await readOfficialRequest(fixture);
  expect(request).toMatchObject({ method: "thread/name/set" });
  expect(request.params).toHaveProperty("name", name ?? expect.any(String));
  reply(fixture, request, {});
}

function officialLine(id: unknown, body: JsonObject): string {
  return `${JSON.stringify({ id, ...body })}\n`;
}

function reply(fixture: ReturnType<typeof createFixture>, request: JsonObject, result: JsonObject) {
  fixture.official.stdout.write(officialLine(request.id, { result }));
}

async function readOfficialRequest(
  fixture: ReturnType<typeof createFixture>,
  timeoutMs = 2000,
): Promise<JsonObject> {
  let request = await readJsonLine(fixture.official.stdin, timeoutMs);
  while (request.method === "initialize" || request.method === "initialized") {
    if (request.id !== undefined) reply(fixture, request, {});
    request = await readJsonLine(fixture.official.stdin, timeoutMs);
  }
  return request;
}

async function expectNoOfficialRequest(stream: PassThrough): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  expect(stream.read()).toBeNull();
}

async function startNativeDelegation(
  options: {
    externalOnly?: boolean;
    mappingStore?: MappingStore;
    mappingStoreDirectory?: string;
  } = {},
): Promise<{
  fixture: ReturnType<typeof createFixture>;
  api: DelegationControlApi;
  started: Promise<{ threadId: string; turnId: string; status: string }>;
}> {
  let api: DelegationControlApi | undefined;
  const fixture = createFixture({
    ...(options.externalOnly !== undefined ? { externalOnly: options.externalOnly } : {}),
    ...(options.mappingStore ? { mappingStore: options.mappingStore } : {}),
    ...(options.mappingStoreDirectory
      ? { mappingStoreDirectory: options.mappingStoreDirectory }
      : {}),
    onDelegationApi: (registration) => {
      api = registration;
      return undefined;
    },
  });
  await vi.waitFor(() => expect(api).toBeDefined());
  await vi.waitFor(async () => expect(await fixture.mappingStore.listThreads()).toEqual([]));
  if (!api) throw new Error("Delegation API was not registered");
  const started = api.start({
    harnessId: "codex",
    task: "review auth",
    taskName: "Auth review",
    cwd: "/synthetic",
    parentThreadId: "parent-thread",
    requestId: "native-request-1",
  });
  if (options.externalOnly) await fixture.ready;
  const parentRead = await readOfficialRequest(fixture);
  expect(parentRead).toMatchObject({
    method: "thread/read",
    params: { threadId: "parent-thread" },
  });
  reply(fixture, parentRead, {
    thread: { id: "parent-thread", cwd: "/synthetic", name: "Main review" },
  });
  const threadStart = await readOfficialRequest(fixture);
  expect(threadStart).toMatchObject({ method: "thread/start" });
  reply(fixture, threadStart, { thread: { id: "native-child" } });
  await answerOfficialChildName(fixture, "Auth review");
  const turnStart = await readOfficialRequest(fixture);
  expect(turnStart).toMatchObject({
    method: "turn/start",
    params: { threadId: "native-child", input: [{ type: "text", text: "review auth" }] },
  });
  reply(fixture, turnStart, { turn: { id: "native-turn" } });
  return { fixture, api, started };
}

function completeTurn(fixture: ReturnType<typeof createFixture>, threadId = "native-child") {
  fixture.official.stdout.write(
    `${JSON.stringify({
      method: "turn/completed",
      params: {
        threadId,
        turn: { id: "native-turn", status: "completed" },
      },
    })}\n`,
  );
}

function nativeThread(status: "active" | "idle", turns: JsonObject[] = []): JsonObject {
  return {
    id: "native-child",
    cwd: "/synthetic",
    modelProvider: "openai",
    createdAt: 1,
    updatedAt: 1,
    status: { type: status },
    turns,
  };
}

/**
 * Answer the paused-queue read the idle unsubscribe guards perform right before sending:
 * `thread/turns/list` (latest Turn) and, when that Turn is paused, `thread/queue/list`.
 */
async function answerQueueCheck(
  fixture: ReturnType<typeof createFixture>,
  options: { status?: "completed" | "interrupted" | "failed"; queued?: number } = {},
): Promise<void> {
  const status = options.status ?? "completed";
  const turns = await readOfficialRequest(fixture);
  expect(turns).toMatchObject({
    method: "thread/turns/list",
    params: { threadId: "native-child" },
  });
  reply(fixture, turns, { data: [{ id: "native-turn", status }], nextCursor: null });
  if (status === "completed") return;
  const queue = await readOfficialRequest(fixture);
  expect(queue).toMatchObject({
    method: "thread/queue/list",
    params: { threadId: "native-child" },
  });
  reply(fixture, queue, {
    data: Array.from({ length: options.queued ?? 0 }, (_, index) => ({ id: `queued-${index}` })),
    nextCursor: null,
  });
}

const asyncQuestionItem = {
  type: "agentMessage",
  id: "async-item",
  delivery: "async",
  text: "",
  questions: [{ title: "Format?", options: ["Markdown", "JSON"] }],
};

describe("idle official delegation unsubscribe", () => {
  it("does not unsubscribe in Desktop direct mode after a terminal Turn", async () => {
    const { fixture, api, started } = await startNativeDelegation();
    await expect(started).resolves.toMatchObject({
      threadId: "native-child",
      turnId: "native-turn",
      status: "running",
    });
    completeTurn(fixture);
    await vi.waitFor(async () =>
      expect(await fixture.mappingStore.findDelegationByRequest("native-request-1")).toMatchObject({
        status: "completed",
      }),
    );
    await expectNoOfficialRequest(fixture.official.stdin);

    const duplicate = api.start({
      harnessId: "codex",
      task: "review auth",
      cwd: "/synthetic",
      parentThreadId: "parent-thread",
      requestId: "native-request-1",
    });
    const duplicateRead = await readOfficialRequest(fixture);
    expect(duplicateRead).toMatchObject({
      method: "thread/read",
      params: { threadId: "native-child", includeTurns: true },
    });
    reply(fixture, duplicateRead, {
      thread: { id: "native-child", turns: [{ id: "native-turn" }] },
    });
    await expect(duplicate).resolves.toMatchObject({
      threadId: "native-child",
      turnId: "native-turn",
    });
    await expectNoOfficialRequest(fixture.official.stdin);
    await stopFixture(fixture);
  });

  it("unsubscribes an idle Shared Host delegation and resumes before the next send", async () => {
    const { fixture, api, started } = await startNativeDelegation({ externalOnly: true });
    await expect(started).resolves.toMatchObject({
      threadId: "native-child",
      turnId: "native-turn",
      status: "running",
    });
    completeTurn(fixture);
    await vi.waitFor(async () =>
      expect(await fixture.mappingStore.findDelegationByRequest("native-request-1")).toMatchObject({
        status: "completed",
      }),
    );
    await answerQueueCheck(fixture);
    const unsubscribe = await readOfficialRequest(fixture);
    expect(unsubscribe).toMatchObject({
      method: "thread/unsubscribe",
      params: { threadId: "native-child" },
    });
    reply(fixture, unsubscribe, { status: "unsubscribed" });

    const send = api.send({ threadId: "native-child", message: "continue" });
    const read = await readOfficialRequest(fixture);
    expect(read).toMatchObject({
      method: "thread/read",
      params: { threadId: "native-child", includeTurns: true },
    });
    reply(fixture, read, {
      thread: {
        id: "native-child",
        status: { type: "idle" },
        historyMode: "paginated",
        turns: [{ id: "native-turn", status: "completed", items: [] }],
      },
    });
    const resume = await readOfficialRequest(fixture);
    expect(resume).toMatchObject({
      method: "thread/resume",
      params: { threadId: "native-child", excludeTurns: true },
    });
    reply(fixture, resume, {
      thread: { id: "native-child", status: { type: "idle" }, turns: [] },
    });
    const turnStart = await readOfficialRequest(fixture);
    expect(turnStart).toMatchObject({
      method: "turn/start",
      params: { threadId: "native-child", input: [{ type: "text", text: "continue" }] },
    });
    reply(fixture, turnStart, { turn: { id: "follow-up-turn" } });
    await expect(send).resolves.toMatchObject({ turnId: "follow-up-turn", status: "running" });
    await stopFixture(fixture);
  });

  it("does not unsubscribe while an async question is still pending after turn/completed", async () => {
    const { fixture, api, started } = await startNativeDelegation({ externalOnly: true });
    await expect(started).resolves.toMatchObject({ threadId: "native-child" });
    fixture.official.stdout.write(
      `${JSON.stringify({
        method: "item/started",
        params: {
          threadId: "native-child",
          turnId: "native-turn",
          item: asyncQuestionItem,
        },
      })}\n`,
    );
    const reading = api.read({ threadId: "native-child", view: "result" });
    const read = await readOfficialRequest(fixture);
    expect(read).toMatchObject({ method: "thread/read" });
    reply(fixture, read, {
      thread: {
        id: "native-child",
        status: { type: "active" },
        turns: [{ id: "native-turn", status: "inProgress", items: [asyncQuestionItem] }],
      },
    });
    await expect(reading).resolves.toMatchObject({
      pendingQuestions: [expect.objectContaining({ kind: "requestUserInputAsync" })],
    });
    completeTurn(fixture);
    await vi.waitFor(async () =>
      expect(await fixture.mappingStore.findDelegationByRequest("native-request-1")).toMatchObject({
        status: "completed",
      }),
    );
    await expectNoOfficialRequest(fixture.official.stdin);
    await stopFixture(fixture);
  });

  it("does not unsubscribe while a Web client has resumed the Thread for session/follow", async () => {
    const { fixture, started } = await startNativeDelegation({ externalOnly: true });
    await expect(started).resolves.toMatchObject({ threadId: "native-child" });

    const snapshot = fixture.host.clientSnapshot("native-child");
    const resume = await readOfficialRequest(fixture);
    expect(resume).toMatchObject({
      method: "thread/resume",
      params: { threadId: "native-child" },
    });
    reply(fixture, resume, { thread: nativeThread("active") });
    const read = await readOfficialRequest(fixture);
    expect(read).toMatchObject({ method: "thread/read", params: { threadId: "native-child" } });
    reply(fixture, read, {
      thread: nativeThread("active", [{ id: "native-turn", status: "inProgress", items: [] }]),
    });
    const turns = await readOfficialRequest(fixture);
    expect(turns).toMatchObject({ method: "thread/turns/list" });
    reply(fixture, turns, { data: [], nextCursor: null });
    const queue = await readOfficialRequest(fixture);
    expect(queue).toMatchObject({ method: "thread/queue/list" });
    reply(fixture, queue, { data: [], nextCursor: null });
    await snapshot;

    completeTurn(fixture);
    await vi.waitFor(async () =>
      expect(await fixture.mappingStore.findDelegationByRequest("native-request-1")).toMatchObject({
        status: "completed",
      }),
    );
    await expectNoOfficialRequest(fixture.official.stdin);
    await stopFixture(fixture);
  });

  it("unsubscribes from the start path when the Turn finishes during setDelegationStatus", async () => {
    class DelayedStatusStore extends MappingStore {
      readonly entered = Promise.withResolvers<void>();
      readonly gate = Promise.withResolvers<void>();
      #runningHeld = false;

      override async setDelegationStatus(
        delegationId: Parameters<MappingStore["setDelegationStatus"]>[0],
        status: Parameters<MappingStore["setDelegationStatus"]>[1],
      ) {
        if (status === "running" && !this.#runningHeld) {
          this.#runningHeld = true;
          this.entered.resolve();
          await this.gate.promise;
        }
        return super.setDelegationStatus(delegationId, status);
      }
    }

    const mappingStoreDirectory = mkdtempSync(path.join(tmpdir(), "codexhost-host-test-"));
    const mappingStore = new DelayedStatusStore({ directory: mappingStoreDirectory });
    const { fixture, started } = await startNativeDelegation({
      externalOnly: true,
      mappingStore,
      mappingStoreDirectory,
    });
    await mappingStore.entered.promise;
    completeTurn(fixture);
    await vi.waitFor(async () =>
      expect(await mappingStore.findDelegationByRequest("native-request-1")).toMatchObject({
        childHostThreadId: "native-child",
      }),
    );
    mappingStore.gate.resolve();
    await expect(started).resolves.toMatchObject({
      threadId: "native-child",
      status: "completed",
    });
    await answerQueueCheck(fixture);
    const unsubscribe = await readOfficialRequest(fixture);
    expect(unsubscribe).toMatchObject({
      method: "thread/unsubscribe",
      params: { threadId: "native-child" },
    });
    reply(fixture, unsubscribe, { status: "unsubscribed" });
    await stopFixture(fixture);
  });

  it("serializes a follow-up send behind an in-flight idle unsubscribe", async () => {
    const { fixture, api, started } = await startNativeDelegation({ externalOnly: true });
    await expect(started).resolves.toMatchObject({ threadId: "native-child" });
    completeTurn(fixture);
    await vi.waitFor(async () =>
      expect(await fixture.mappingStore.findDelegationByRequest("native-request-1")).toMatchObject({
        status: "completed",
      }),
    );
    await answerQueueCheck(fixture);
    const unsubscribe = await readOfficialRequest(fixture);
    expect(unsubscribe).toMatchObject({
      method: "thread/unsubscribe",
      params: { threadId: "native-child" },
    });

    const send = api.send({ threadId: "native-child", message: "continue" });
    await expectNoOfficialRequest(fixture.official.stdin);

    reply(fixture, unsubscribe, { status: "unsubscribed" });
    const read = await readOfficialRequest(fixture);
    expect(read).toMatchObject({
      method: "thread/read",
      params: { threadId: "native-child", includeTurns: true },
    });
    reply(fixture, read, {
      thread: {
        id: "native-child",
        status: { type: "idle" },
        historyMode: "paginated",
        turns: [{ id: "native-turn", status: "completed", items: [] }],
      },
    });
    const resume = await readOfficialRequest(fixture);
    expect(resume).toMatchObject({ method: "thread/resume" });
    reply(fixture, resume, {
      thread: { id: "native-child", status: { type: "idle" }, turns: [] },
    });
    const turnStart = await readOfficialRequest(fixture);
    expect(turnStart).toMatchObject({ method: "turn/start" });
    reply(fixture, turnStart, { turn: { id: "follow-up-turn" } });
    await expect(send).resolves.toMatchObject({ turnId: "follow-up-turn", status: "running" });
    await stopFixture(fixture);
  });

  it("keeps the subscription while the paused queue still holds work", async () => {
    const { fixture, started } = await startNativeDelegation({ externalOnly: true });
    await expect(started).resolves.toMatchObject({ threadId: "native-child" });
    completeTurn(fixture);
    await vi.waitFor(async () =>
      expect(await fixture.mappingStore.findDelegationByRequest("native-request-1")).toMatchObject({
        status: "completed",
      }),
    );
    // The Turn was interrupted and the queue still holds an item: the Thread must stay subscribed.
    await answerQueueCheck(fixture, { status: "interrupted", queued: 1 });
    await expectNoOfficialRequest(fixture.official.stdin);
    await stopFixture(fixture);
  });

  it("keeps the subscription when the paused-queue read fails", async () => {
    const { fixture, started } = await startNativeDelegation({ externalOnly: true });
    await expect(started).resolves.toMatchObject({ threadId: "native-child" });
    completeTurn(fixture);
    await vi.waitFor(async () =>
      expect(await fixture.mappingStore.findDelegationByRequest("native-request-1")).toMatchObject({
        status: "completed",
      }),
    );
    const turns = await readOfficialRequest(fixture);
    expect(turns).toMatchObject({ method: "thread/turns/list" });
    // Unreadable queue state: keep the writer lock rather than unload work we cannot see.
    fixture.official.stdout.write(
      officialLine(turns.id, { error: { code: -32603, message: "queue unavailable" } }),
    );
    await expectNoOfficialRequest(fixture.official.stdin);
    await stopFixture(fixture);
  });

  it("skips the unsubscribe when a Web follow arrives while the guards are reading Codex", async () => {
    const { fixture, started } = await startNativeDelegation({ externalOnly: true });
    await expect(started).resolves.toMatchObject({ threadId: "native-child" });
    completeTurn(fixture);
    await vi.waitFor(async () =>
      expect(await fixture.mappingStore.findDelegationByRequest("native-request-1")).toMatchObject({
        status: "completed",
      }),
    );
    const turns = await readOfficialRequest(fixture);
    expect(turns).toMatchObject({ method: "thread/turns/list" });
    // `GET /v1/follow` only bumps the idle-release follower count; it lands mid-check.
    const unfollow = fixture.host.followNativeThread("native-child");
    expect(unfollow).toBeTypeOf("function");
    reply(fixture, turns, { data: [{ id: "native-turn", status: "completed" }], nextCursor: null });
    await expectNoOfficialRequest(fixture.official.stdin);
    unfollow?.();
    await stopFixture(fixture);
  });
});
