import type { JsonObject } from "@codexhost/protocol-core";
import {
  THREAD_HANDOFF_METHOD,
  harnessIdSchema,
  hostThreadIdSchema,
  threadHandoffMetadataSchema,
  threadHandoffResultSchema,
} from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it } from "vitest";

import {
  createFixture,
  requestId,
  stopFixture,
  writeRequest,
  type FakeOfficialProcess,
} from "./app-server-host-fixture.js";

interface FakeOfficialArchiveState {
  threads: Map<string, JsonObject>;
  archivedIds: Set<string>;
  turnsByThread: Map<string, JsonObject[]>;
  unmaterializedTurnsErrorIds: Set<string>;
  turnsListUnsupported: boolean;
  deleteMode: "ok" | "ok-with-event" | "fail";
  unsubscribeMode: "ok" | "fail";
  archiveNoRolloutIds: Set<string>;
  calls: Array<{ method: string; params: JsonObject }>;
  counter: number;
}

function createOfficialArchiveState(): FakeOfficialArchiveState {
  return {
    threads: new Map(),
    archivedIds: new Set(),
    turnsByThread: new Map(),
    unmaterializedTurnsErrorIds: new Set(),
    turnsListUnsupported: false,
    deleteMode: "ok",
    unsubscribeMode: "ok",
    archiveNoRolloutIds: new Set(),
    calls: [],
    counter: 0,
  };
}

function attachFakeOfficialArchiveServer(
  official: FakeOfficialProcess,
  state: FakeOfficialArchiveState,
): void {
  let buffer = "";
  official.stdin.setEncoding("utf8");
  official.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const message = JSON.parse(buffer.slice(0, newline)) as JsonObject;
      buffer = buffer.slice(newline + 1);
      const method = String(message.method ?? "");
      const params = (message.params ?? {}) as JsonObject;
      state.calls.push({ method, params });

      const respond = (
        payload: { result: JsonObject } | { error: { code: number; message: string } },
      ) => {
        if (message.id !== undefined) {
          official.stdout.write(`${JSON.stringify({ id: message.id, ...payload })}\n`);
        }
      };

      if (method === "initialize") {
        respond({ result: { userAgent: "codex-test" } });
      } else if (method === "thread/start") {
        state.counter += 1;
        const id = `official-handoff-${state.counter}`;
        const thread: JsonObject = {
          id,
          cwd: String(params.cwd ?? "/workspace"),
          modelProvider: "openai",
          createdAt: 1000,
          updatedAt: 1000,
          status: { type: "idle" },
          path: `/codex/sessions/2026/12/08/rollout-${id}.jsonl`,
          turns: [],
        };
        state.threads.set(id, thread);
        state.archiveNoRolloutIds.add(id);
        state.unmaterializedTurnsErrorIds.add(id);
        respond({
          result: { thread, model: typeof params.model === "string" ? params.model : "gpt-5.4" },
        });
      } else if (method === "thread/inject_items" || method === "thread/name/set") {
        respond({ result: {} });
      } else if (method === "thread/resume") {
        const threadId = String(params.threadId ?? "");
        if (state.archiveNoRolloutIds.has(threadId)) {
          respond({
            error: { code: -32600, message: `no rollout found for thread id ${threadId}` },
          });
        } else {
          const thread = state.threads.get(threadId);
          respond(
            thread
              ? { result: { thread, model: "gpt-5.4", collaborationMode: null } }
              : { error: { code: -32600, message: `no rollout found for thread id ${threadId}` } },
          );
        }
      } else if (method === "thread/read") {
        const threadId = String(params.threadId ?? "");
        const thread = state.threads.get(threadId);
        if (!thread) {
          respond({
            error: { code: -32600, message: `no rollout found for thread id ${threadId}` },
          });
        } else if (
          params.includeTurns === true &&
          state.unmaterializedTurnsErrorIds.has(threadId)
        ) {
          respond({
            error: {
              code: -32600,
              message: `thread ${threadId} is not materialized yet; includeTurns is unavailable before first user message`,
            },
          });
        } else {
          const turns =
            params.includeTurns === true ? (state.turnsByThread.get(threadId) ?? []) : [];
          respond({ result: { thread: { ...thread, turns } } });
        }
      } else if (method === "thread/turns/list") {
        const threadId = String(params.threadId ?? "");
        if (state.turnsListUnsupported) {
          respond({ error: { code: -32601, message: "list_turns is not supported yet" } });
        } else if (state.unmaterializedTurnsErrorIds.has(threadId)) {
          respond({
            error: {
              code: -32600,
              message: `thread ${threadId} is not materialized yet; thread/turns/list is unavailable before first user message`,
            },
          });
        } else {
          respond({ result: { data: state.turnsByThread.get(threadId) ?? [], nextCursor: null } });
        }
      } else if (method === "thread/queue/list") {
        respond({ result: { data: [] } });
      } else if (method === "thread/list") {
        const data =
          params.archived === true
            ? [...state.archivedIds].map((id) => state.threads.get(id) ?? { id })
            : [...state.threads.values()].filter((t) => !state.archivedIds.has(String(t.id)));
        respond({ result: { data, nextCursor: null } });
      } else if (method === "thread/archive") {
        const threadId = String(params.threadId ?? "");
        if (state.archiveNoRolloutIds.has(threadId)) {
          respond({
            error: { code: -32600, message: `no rollout found for thread id ${threadId}` },
          });
        } else {
          state.archivedIds.add(threadId);
          respond({ result: {} });
        }
      } else if (method === "thread/delete") {
        const threadId = String(params.threadId ?? "");
        if (state.deleteMode === "fail") {
          respond({ error: { code: -32601, message: "thread/delete is not supported" } });
        } else {
          state.threads.delete(threadId);
          state.archiveNoRolloutIds.delete(threadId);
          if (state.deleteMode === "ok-with-event") {
            official.stdout.write(
              `${JSON.stringify({ method: "thread/deleted", params: { threadId } })}\n`,
            );
          }
          respond({ result: {} });
        }
      } else if (method === "thread/unsubscribe") {
        const threadId = String(params.threadId ?? "");
        if (state.unsubscribeMode === "fail") {
          respond({ error: { code: -32000, message: "unsubscribe failed" } });
        } else {
          state.threads.delete(threadId);
          state.archiveNoRolloutIds.delete(threadId);
          respond({ result: { status: "unsubscribed" } });
        }
      } else {
        respond({ result: {} });
      }

      newline = buffer.indexOf("\n");
    }
  });
}

async function waitForExternalOnlyHostReady(
  fixture: ReturnType<typeof createFixture>,
): Promise<void> {
  writeRequest(fixture.desktopInput, {
    id: "ready-check",
    method: "codexhost/thread/ownership/list",
    params: { threadIds: [] },
  });
  await fixture.collector.waitFor((message) => message.id === "ready-check");
}

async function seedHandoffMetadata(
  fixture: ReturnType<typeof createFixture>,
  threadId: string,
): Promise<void> {
  await fixture.mappingStore.saveThreadHandoff?.(
    hostThreadIdSchema.parse(threadId),
    threadHandoffMetadataSchema.parse({
      sourceThreadId: "source-thread-1",
      sourceHarnessId: harnessIdSchema.parse("claude-code"),
      targetHarnessId: harnessIdSchema.parse("codex"),
      totalTurns: 1,
      boundaryTurnNumber: 1,
      includedTurnNumbers: [1],
      omittedTurns: 0,
      preview: "<handoff_context>summary</handoff_context>",
      createdAtMs: 1_700_000_000_000,
    }),
  );
  await fixture.mappingStore.saveOfficialRoleSnapshot?.(hostThreadIdSchema.parse(threadId), {
    slug: "architect",
    name: "Architect",
    avatar: "builtin:architect-otter",
    accentColor: "amber",
  });
}

describe("0-turn unmaterialized official Codex handoff archive recovery", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
  });

  it("cleans up a 0-turn unmaterialized official handoff thread on Desktop archive via thread/delete", async () => {
    const fixture = createFixture();
    cleanups.push(() => stopFixture(fixture));
    const state = createOfficialArchiveState();
    state.threads.set("official-source", {
      id: "official-source",
      cwd: "/workspace",
      modelProvider: "openai",
      name: "Source Thread",
      status: { type: "idle" },
    });
    state.turnsByThread.set("official-source", [
      {
        id: "turn-1",
        status: "completed",
        items: [
          { id: "u-1", type: "userMessage", content: [{ type: "text", text: "Hello" }] },
          { id: "a-1", type: "agentMessage", phase: "final", text: "Hi" },
        ],
      },
    ]);
    attachFakeOfficialArchiveServer(fixture.official, state);
    await fixture.ready;

    const clientEvents: Array<{ threadId: string; method: string }> = [];
    const unsubscribeEvents = fixture.host.clientEvents.subscribe((event) => {
      if (event.type === "changed") {
        clientEvents.push({ threadId: event.threadId, method: event.method });
      }
    });
    cleanups.push(async () => unsubscribeEvents());

    writeRequest(fixture.desktopInput, {
      id: 1,
      method: THREAD_HANDOFF_METHOD,
      params: { sourceThreadId: "official-source", targetHarnessId: "codex" },
    });
    const handoffReply = await fixture.collector.waitFor((m) => requestId(m, 1));
    const { threadId } = threadHandoffResultSchema.parse(handoffReply.result);
    await fixture.mappingStore.saveOfficialRoleSnapshot?.(hostThreadIdSchema.parse(threadId), {
      slug: "reviewer",
      name: "Reviewer",
      avatar: "builtin:reviewer-otter",
      accentColor: "sage",
    });

    writeRequest(fixture.desktopInput, {
      id: 2,
      method: "thread/archive",
      params: { threadId },
    });
    const archiveReply = await fixture.collector.waitFor((m) => requestId(m, 2));
    expect(archiveReply).toEqual({ id: 2, result: { deleted: true } });

    await fixture.collector.waitFor(
      (m) =>
        m.method === "thread/deleted" &&
        (m.params as JsonObject | undefined)?.threadId === threadId,
    );
    expect(clientEvents.some((e) => e.threadId === threadId && e.method === "thread/deleted")).toBe(
      true,
    );
    expect(
      state.calls.some((c) => c.method === "thread/delete" && c.params.threadId === threadId),
    ).toBe(true);
    expect(state.calls.some((c) => c.method === "thread/unsubscribe")).toBe(false);
    await expect(
      fixture.mappingStore.getThreadHandoff?.(hostThreadIdSchema.parse(threadId)),
    ).resolves.toBeNull();
    await expect(
      fixture.mappingStore.getOfficialRoleSnapshot?.(hostThreadIdSchema.parse(threadId)),
    ).resolves.toBeNull();
  });

  it("falls back to thread/unsubscribe when official thread/delete fails on Desktop archive", async () => {
    const fixture = createFixture();
    cleanups.push(() => stopFixture(fixture));
    const state = createOfficialArchiveState();
    state.deleteMode = "fail";
    const threadId = "official-handoff-fallback";
    state.threads.set(threadId, {
      id: threadId,
      cwd: "/workspace",
      modelProvider: "openai",
      status: { type: "idle" },
      path: `/codex/sessions/rollout-${threadId}.jsonl`,
    });
    state.archiveNoRolloutIds.add(threadId);
    state.unmaterializedTurnsErrorIds.add(threadId);
    attachFakeOfficialArchiveServer(fixture.official, state);
    await fixture.ready;
    await seedHandoffMetadata(fixture, threadId);

    writeRequest(fixture.desktopInput, {
      id: 10,
      method: "thread/archive",
      params: { threadId },
    });
    const archiveReply = await fixture.collector.waitFor((m) => requestId(m, 10));
    expect(archiveReply).toEqual({ id: 10, result: { deleted: true } });
    await fixture.collector.waitFor(
      (m) =>
        m.method === "thread/deleted" &&
        (m.params as JsonObject | undefined)?.threadId === threadId,
    );
    expect(
      state.calls
        .map((c) => c.method)
        .filter((m) => m === "thread/delete" || m === "thread/unsubscribe"),
    ).toEqual(["thread/delete", "thread/unsubscribe"]);
    await expect(
      fixture.mappingStore.getThreadHandoff?.(hostThreadIdSchema.parse(threadId)),
    ).resolves.toBeNull();
  });

  it("tracks official handoff target in NativeClientChannel and cleans up on Web client archive", async () => {
    const fixture = createFixture({ externalOnly: true });
    cleanups.push(() => stopFixture(fixture));
    const state = createOfficialArchiveState();
    state.threads.set("official-source", {
      id: "official-source",
      cwd: "/workspace",
      modelProvider: "openai",
      name: "Source Thread",
      status: { type: "idle" },
    });
    state.turnsByThread.set("official-source", [
      {
        id: "turn-1",
        status: "completed",
        items: [
          { id: "u-1", type: "userMessage", content: [{ type: "text", text: "Hello" }] },
          { id: "a-1", type: "agentMessage", phase: "final", text: "Hi" },
        ],
      },
    ]);
    attachFakeOfficialArchiveServer(fixture.official, state);
    await waitForExternalOnlyHostReady(fixture);

    const events: Array<{ threadId: string; method: string }> = [];
    const unsubscribe = fixture.host.clientEvents.subscribe((event) => {
      if (event.type === "changed") {
        events.push({ threadId: event.threadId, method: event.method });
      }
    });
    cleanups.push(async () => unsubscribe());

    const handoffReply = await fixture.host.handleClientRequest(THREAD_HANDOFF_METHOD, {
      sourceThreadId: "official-source",
      targetHarnessId: "codex",
    });
    if (!("result" in handoffReply)) throw new Error("Expected handoff result");
    const { threadId } = threadHandoffResultSchema.parse(handoffReply.result);

    // Handoff target is already tracked in NativeClientChannel (#startedThreads/#resumedThreads),
    // so clientSnapshot succeeds without triggering thread/resume on an unmaterialized thread.
    const snapshot = await fixture.host.clientSnapshot(threadId);
    expect(snapshot.thread.id).toBe(threadId);
    expect(snapshot.turnsPage.data).toEqual([]);
    expect(
      state.calls.some((c) => c.method === "thread/resume" && c.params.threadId === threadId),
    ).toBe(false);

    // Simulate Codex returning empty turns list (e.g. post-inject_items) instead of not-materialized error.
    state.unmaterializedTurnsErrorIds.delete(threadId);
    state.turnsByThread.set(threadId, []);

    const archiveReply = await fixture.host.handleClientRequest("thread/archive", { threadId });
    expect(archiveReply).toEqual({ result: { deleted: true } });
    expect(
      state.calls.some((c) => c.method === "thread/delete" && c.params.threadId === threadId),
    ).toBe(true);
    expect(events.some((e) => e.threadId === threadId && e.method === "thread/deleted")).toBe(true);
    await expect(
      fixture.mappingStore.getThreadHandoff?.(hostThreadIdSchema.parse(threadId)),
    ).resolves.toBeNull();
  });

  it("refuses deletion when thread is not a handoff, is already archived, or already has turns", async () => {
    const fixture = createFixture({ externalOnly: true });
    cleanups.push(() => stopFixture(fixture));
    const state = createOfficialArchiveState();
    attachFakeOfficialArchiveServer(fixture.official, state);
    await waitForExternalOnlyHostReady(fixture);

    // 1. Ordinary non-handoff thread returning no rollout found.
    const ordinaryId = "ordinary-native-thread";
    state.threads.set(ordinaryId, {
      id: ordinaryId,
      cwd: "/workspace",
      modelProvider: "openai",
      status: { type: "idle" },
    });
    state.archiveNoRolloutIds.add(ordinaryId);
    state.unmaterializedTurnsErrorIds.add(ordinaryId);
    expect(
      await fixture.host.handleClientRequest("thread/archive", { threadId: ordinaryId }),
    ).toEqual({
      error: { code: -32600, message: `no rollout found for thread id ${ordinaryId}` },
    });

    // 2. Handoff thread already archived in archived_sessions/ (confirmNativeThreadArchived === true).
    const archivedRaceId = "handoff-archived-race";
    state.threads.set(archivedRaceId, {
      id: archivedRaceId,
      cwd: "/workspace",
      modelProvider: "openai",
      status: { type: "notLoaded" },
      path: `/codex/archived_sessions/rollout-${archivedRaceId}.jsonl`,
    });
    state.archivedIds.add(archivedRaceId);
    state.archiveNoRolloutIds.add(archivedRaceId);
    await seedHandoffMetadata(fixture, archivedRaceId);
    expect(
      await fixture.host.handleClientRequest("thread/archive", { threadId: archivedRaceId }),
    ).toEqual({
      error: { code: -32600, message: `no rollout found for thread id ${archivedRaceId}` },
    });
    await expect(
      fixture.mappingStore.getThreadHandoff?.(hostThreadIdSchema.parse(archivedRaceId)),
    ).resolves.not.toBeNull();

    // 3. Handoff thread that already has turns (via thread/turns/list).
    const withTurnsId = "handoff-with-turns";
    state.threads.set(withTurnsId, {
      id: withTurnsId,
      cwd: "/workspace",
      modelProvider: "openai",
      status: { type: "idle" },
    });
    state.archiveNoRolloutIds.add(withTurnsId);
    state.turnsByThread.set(withTurnsId, [{ id: "turn-1", status: "completed", items: [] }]);
    await seedHandoffMetadata(fixture, withTurnsId);
    expect(
      await fixture.host.handleClientRequest("thread/archive", { threadId: withTurnsId }),
    ).toEqual({
      error: { code: -32600, message: `no rollout found for thread id ${withTurnsId}` },
    });
    await expect(
      fixture.mappingStore.getThreadHandoff?.(hostThreadIdSchema.parse(withTurnsId)),
    ).resolves.not.toBeNull();

    // 4. Handoff thread with turns when thread/turns/list is unsupported (-32601 -> thread/read fallback).
    state.turnsListUnsupported = true;
    expect(
      await fixture.host.handleClientRequest("thread/archive", { threadId: withTurnsId }),
    ).toEqual({
      error: { code: -32600, message: `no rollout found for thread id ${withTurnsId}` },
    });
    state.turnsListUnsupported = false;

    // 5. Handoff thread with an active turn in progress (both empty turns and not-materialized error).
    const activeTurnId = "handoff-active-turn";
    state.threads.set(activeTurnId, {
      id: activeTurnId,
      cwd: "/workspace",
      modelProvider: "openai",
      status: { type: "active" },
    });
    state.archiveNoRolloutIds.add(activeTurnId);
    state.turnsByThread.set(activeTurnId, []);
    await seedHandoffMetadata(fixture, activeTurnId);
    expect(
      await fixture.host.handleClientRequest("thread/archive", { threadId: activeTurnId }),
    ).toEqual({
      error: { code: -32600, message: `no rollout found for thread id ${activeTurnId}` },
    });
    state.unmaterializedTurnsErrorIds.add(activeTurnId);
    expect(
      await fixture.host.handleClientRequest("thread/archive", { threadId: activeTurnId }),
    ).toEqual({
      error: { code: -32600, message: `no rollout found for thread id ${activeTurnId}` },
    });

    // 6. Handoff thread whose rollout path is already under archived_sessions/ even if not in thread/list page.
    const archivedPathId = "handoff-archived-path-only";
    state.threads.set(archivedPathId, {
      id: archivedPathId,
      cwd: "/workspace",
      modelProvider: "openai",
      status: { type: "notLoaded" },
      path: `/codex/archived_sessions/rollout-${archivedPathId}.jsonl`,
    });
    state.archiveNoRolloutIds.add(archivedPathId);
    state.unmaterializedTurnsErrorIds.add(archivedPathId);
    await seedHandoffMetadata(fixture, archivedPathId);
    expect(
      await fixture.host.handleClientRequest("thread/archive", { threadId: archivedPathId }),
    ).toEqual({
      error: { code: -32600, message: `no rollout found for thread id ${archivedPathId}` },
    });

    // None of the guarded cases should ever invoke delete or unsubscribe.
    expect(
      state.calls.filter((c) => c.method === "thread/delete" || c.method === "thread/unsubscribe"),
    ).toEqual([]);
  });

  it("preserves non-handoff Desktop thread/archive passthrough without deleting", async () => {
    const fixture = createFixture();
    cleanups.push(() => stopFixture(fixture));
    const state = createOfficialArchiveState();
    const ordinaryId = "desktop-ordinary-thread";
    state.threads.set(ordinaryId, {
      id: ordinaryId,
      cwd: "/workspace",
      modelProvider: "openai",
      status: { type: "idle" },
    });
    state.archiveNoRolloutIds.add(ordinaryId);
    attachFakeOfficialArchiveServer(fixture.official, state);
    await fixture.ready;

    writeRequest(fixture.desktopInput, {
      id: 20,
      method: "thread/archive",
      params: { threadId: ordinaryId },
    });
    const reply = await fixture.collector.waitFor((m) => requestId(m, 20));
    expect(reply).toEqual({
      id: 20,
      error: { code: -32600, message: `no rollout found for thread id ${ordinaryId}` },
    });
    expect(
      state.calls.filter(
        (c) =>
          c.method === "thread/delete" ||
          c.method === "thread/unsubscribe" ||
          c.method === "thread/list",
      ),
    ).toEqual([]);
  });
});
