import { expect, it, vi } from "vitest";

import type { JsonObject } from "@codexhost/protocol-core";
import { NATIVE_CODEX_GOAL_METHOD } from "@codexhost/shared-contracts";

import { ClientChannelEvents } from "../src/client-channel-events.js";
import { CODEX_APPROVE_FOR_ME_MODE } from "../src/codex-runtime/native-permission-presets.js";
import { NativeClientChannel, type NativeClientReply } from "../src/native-client-channel.js";
import { FIRST_HISTORY_DEADLINE_MS } from "../src/native-first-history.js";

const thread: JsonObject = {
  id: "native-thread",
  cwd: "/synthetic",
  modelProvider: "openai",
  createdAt: 1,
  updatedAt: 1,
  status: { type: "idle" },
  turns: [],
};

const rolloutPath = "/synthetic/session with spaces/rollout-native-thread.jsonl";
const emptyRolloutError = {
  code: -32603,
  message: `failed to read thread: thread-store internal error: failed to read session metadata ${rolloutPath}: rollout at ${rolloutPath} is empty`,
};
const windowsRolloutPath = String.raw`\\?\C:\synthetic\session with spaces\rollout-native-thread.jsonl`;
const emptyHistoryError = {
  code: -32603,
  message: `failed to load thread history for thread native-thread: thread-store internal error: failed to read session metadata ${windowsRolloutPath}: rollout at ${windowsRolloutPath} is empty`,
};
const listTurnsUnsupportedError = {
  code: -32601,
  message: "list_turns is not supported yet",
};
const paginatedThreadsUnsupportedError = {
  code: -32601,
  message: "paginated_threads is not supported yet",
};

it.each([
  ["auto_review", "on-request", true, false],
  ["user", "on-request", false, false],
  ["auto_review", "never", false, false],
  ["user", "on-request", false, true],
] as const)(
  "checks startup permissions %s / %s (confirmed: %s, cleanup fails: %s)",
  async (reviewer, policy, confirmed, cleanupFails) => {
    const nativeThreads = new Set<string>();
    const channel = new NativeClientChannel({
      events: new ClientChannelEvents(),
      async request(method, params) {
        if (method === "thread/delete") {
          expect(params).toEqual({ threadId: thread.id });
          if (cleanupFails)
            return { error: { code: -32603, message: "Native storage unavailable" } };
          nativeThreads.delete(String(params.threadId));
          return { result: {} };
        }
        if (method !== "thread/start") throw new Error(`Unexpected native method ${method}`);
        expect(params).toEqual({
          permissions: ":workspace",
          approvalPolicy: "on-request",
          approvalsReviewer: "auto_review",
        });
        nativeThreads.add(String(thread.id));
        return {
          result: {
            thread,
            model: "gpt-5.4",
            activePermissionProfile: { id: ":workspace" },
            approvalPolicy: policy,
            approvalsReviewer: reviewer,
          },
        };
      },
      respond: async () => {},
    });
    const started = await channel.request("thread/start", {
      permissions: CODEX_APPROVE_FOR_ME_MODE,
    });
    if (confirmed) {
      expect(started).toHaveProperty("result.thread.id", thread.id);
      await expect(
        channel.request("codexhost/thread/inspect", { threadId: thread.id }),
      ).resolves.toHaveProperty("result.effectivePermissionModeId", CODEX_APPROVE_FOR_ME_MODE);
    } else {
      expect(started).toHaveProperty(
        "error.message",
        cleanupFails
          ? "Codex did not confirm Approve for me on the new Thread. Could not discard unused Thread native-thread: Native storage unavailable"
          : "Codex did not confirm Approve for me on the new Thread",
      );
    }
    expect([...nativeThreads]).toEqual(confirmed || cleanupFails ? [thread.id] : []);
  },
);

it("adds approvalPolicy: never when starting a native Thread with Full access unless overridden", async () => {
  const seen: JsonObject[] = [];
  const channel = new NativeClientChannel({
    events: new ClientChannelEvents(),
    async request(method, params) {
      if (method !== "thread/start") throw new Error(`Unexpected native method ${method}`);
      seen.push(params);
      return {
        result: {
          thread,
          model: "gpt-5.4",
          activePermissionProfile: { id: ":danger-full-access" },
          approvalPolicy: params.approvalPolicy ?? "never",
        },
      };
    },
    respond: async () => {},
  });
  await channel.request("thread/start", { permissions: ":danger-full-access" });
  await channel.request("thread/start", {
    permissions: ":danger-full-access",
    approvalPolicy: "on-request",
  });
  expect(seen).toEqual([
    { permissions: ":danger-full-access", approvalPolicy: "never" },
    { permissions: ":danger-full-access", approvalPolicy: "on-request" },
  ]);

  // Respects configRequirements allowedApprovalPolicies forbidding "never" and retries on RPC error.
  const restrictedSeen: JsonObject[] = [];
  const restrictedChannel = new NativeClientChannel({
    events: new ClientChannelEvents(),
    async request(method, params) {
      if (method === "configRequirements/read") {
        return { result: { requirements: { allowedApprovalPolicies: ["on-request"] } } };
      }
      if (method !== "thread/start") throw new Error(`Unexpected native method ${method}`);
      restrictedSeen.push(params);
      return {
        result: {
          thread,
          model: "gpt-5.4",
          activePermissionProfile: { id: ":danger-full-access" },
          approvalPolicy: "on-request",
        },
      };
    },
    respond: async () => {},
  });
  await restrictedChannel.request("thread/start", { permissions: ":danger-full-access" });
  expect(restrictedSeen).toEqual([{ permissions: ":danger-full-access" }]);

  const fallbackSeen: JsonObject[] = [];
  const fallbackChannel = new NativeClientChannel({
    events: new ClientChannelEvents(),
    async request(method, params) {
      if (method === "configRequirements/read") return { result: { requirements: null } };
      if (method !== "thread/start") throw new Error(`Unexpected native method ${method}`);
      fallbackSeen.push(params);
      if (params.approvalPolicy === "never") {
        return { error: { code: -32602, message: "approvalPolicy never rejected" } };
      }
      return {
        result: {
          thread,
          model: "gpt-5.4",
          activePermissionProfile: { id: ":danger-full-access" },
          approvalPolicy: "on-request",
        },
      };
    },
    respond: async () => {},
  });
  const fallbackReply = await fallbackChannel.request("thread/start", {
    permissions: ":danger-full-access",
  });
  expect("result" in fallbackReply).toBe(true);
  expect(fallbackSeen).toEqual([
    { permissions: ":danger-full-access", approvalPolicy: "never" },
    { permissions: ":danger-full-access" },
  ]);

  // Unknown-outcome timeout (-32093) must NOT retry non-idempotent thread/start.
  const timeoutSeen: JsonObject[] = [];
  const timeoutChannel = new NativeClientChannel({
    events: new ClientChannelEvents(),
    async request(method, params) {
      if (method === "configRequirements/read") return { result: { requirements: null } };
      if (method !== "thread/start") throw new Error(`Unexpected native method ${method}`);
      timeoutSeen.push(params);
      return { error: { code: -32093, message: "Official request timed out" } };
    },
    respond: async () => {},
  });
  const timeoutReply = await timeoutChannel.request("thread/start", {
    permissions: ":danger-full-access",
  });
  expect(timeoutReply).toEqual({ error: { code: -32093, message: "Official request timed out" } });
  expect(timeoutSeen).toEqual([{ permissions: ":danger-full-access", approvalPolicy: "never" }]);
});

it("shows a Desktop Thread's confirmed legacy workspace sandbox and automatic reviewer", async () => {
  const channel = new NativeClientChannel({
    events: new ClientChannelEvents(),
    async request(method) {
      if (method !== "thread/resume") throw new Error(`Unexpected native method ${method}`);
      return {
        result: {
          thread,
          model: "gpt-5.4",
          sandbox: { type: "workspaceWrite" },
          approvalPolicy: "on-request",
          approvalsReviewer: "auto_review",
          activePermissionProfile: null,
        },
      };
    },
    respond: async () => {},
  });
  await expect(
    channel.request("codexhost/thread/inspect", { threadId: thread.id }),
  ).resolves.toHaveProperty("result.effectivePermissionModeId", CODEX_APPROVE_FOR_ME_MODE);
});

it("loads full native history through item pages when the client defers images", async () => {
  const imageRef = { turnId: "turn", itemId: "img", index: 0 };
  const image = { type: "imageGeneration", id: "img", status: "completed", imageRef };
  const text = { type: "agentMessage", id: "answer", text: "done" };
  let repeated = false;
  const channel = new NativeClientChannel({
    events: new ClientChannelEvents(),
    async request(method, params): Promise<NativeClientReply> {
      if (method === "thread/resume" && params.codexhostLargeHistory !== true)
        return { error: { code: -32093, message: "cold resume timed out" } };
      if (method === "thread/resume" || method === "thread/read") return { result: { thread } };
      if (method === "thread/timeline/list")
        return {
          result: {
            data: [
              {
                type: "item",
                turnId: "turn",
                item: { type: image.type, id: image.id, result: "inline" },
              },
              { type: "realtime", item: { type: "transcriptSegment", text: "speech" } },
            ],
          },
        };
      if (method === "thread/turns/list" && params.itemsView === "notLoaded") {
        return {
          result: {
            data: [{ id: "turn", status: "completed", items: [], itemsView: "notLoaded" }],
            nextCursor: "older",
          },
        };
      }
      if (
        method === "thread/items/list" &&
        params.threadId === thread.id &&
        params.turnId === "turn" &&
        params.deferImages &&
        params.sortDirection === "asc"
      ) {
        const next = params.cursor === "next";
        return {
          result: {
            data: [{ turnId: "turn", item: next ? text : image, startedAtMs: next ? 2 : 1 }],
            nextCursor: next && !repeated ? null : "next",
          },
        };
      }
      return { error: { code: -32093, message: "oversized full reply" } };
    },
    respond: async () => {},
  });
  const snapshot = await channel.snapshot("native-thread", { nativeDeferImages: true });
  expect(snapshot.turnsPage).toMatchObject({
    data: [
      {
        id: "turn",
        itemsView: "full",
        items: [
          { ...image, startedAtMs: 1 },
          { ...text, startedAtMs: 2 },
        ],
      },
    ],
    nextCursor: "older",
  });
  const timeline = await channel.request("thread/timeline/list", {
    threadId: thread.id,
    codexhostTranscriptOnly: true,
  });
  expect(timeline).toEqual({
    result: {
      data: [
        { type: "item", turnId: "turn", item: { type: image.type, id: image.id } },
        { type: "realtime", item: { type: "transcriptSegment", text: "speech" } },
      ],
    },
  });
  repeated = true;
  await expect(
    channel.request("thread/turns/list", {
      threadId: thread.id,
      cursor: "older",
      itemsView: "full",
      deferImages: true,
    }),
  ).resolves.toMatchObject({ error: { code: -32603 } });
});

function snapshotChannel() {
  const events = new ClientChannelEvents();
  const calls: string[] = [];
  const request = vi.fn(async (method: string): Promise<NativeClientReply> => {
    calls.push(method);
    if (method === "thread/resume") {
      events.changed("native-thread", method);
      return {
        result: {
          thread,
          model: "gpt-5.4",
          reasoningEffort: "high",
          activePermissionProfile: { id: ":workspace" },
        },
      };
    }
    if (method === "thread/read") {
      events.changed("native-thread", "turn/completed");
      return { result: { thread } };
    }
    if (method === "thread/turns/list") return { result: { data: [], nextCursor: null } };
    throw new Error(`Unexpected native method ${method}`);
  });
  const channel = new NativeClientChannel({
    events,
    request,
    respond: vi.fn(async () => undefined),
  });
  return { channel, calls, events, request };
}

it("maps goal edits and controls to native receipts and never resumes to read or pause", async () => {
  let goal: JsonObject | null = {
    threadId: "native-thread",
    objective: "Fixture",
    status: "budgetLimited",
    tokenBudget: 100,
    tokensUsed: 100,
    timeUsedSeconds: 12,
  };
  const request = vi.fn(async (method: string, params: JsonObject): Promise<NativeClientReply> => {
    if (method === "thread/resume") return { result: { thread } };
    if (method === "thread/read") return { result: { thread } };
    if (method === "thread/goal/get") return { result: { goal } };
    if (method === "thread/goal/clear") {
      goal = null;
      return { result: { cleared: true } };
    }
    if (method === "thread/goal/set" && goal) {
      goal = { ...goal, ...(params.objective ? { objective: params.objective } : {}) };
      // The native budget gate owns the applied status.
      return { result: { goal } };
    }
    throw new Error(`Unexpected native method ${method}`);
  });
  const channel = new NativeClientChannel({
    events: new ClientChannelEvents(),
    request,
    respond: async () => {},
  });
  const call = (action: string, params = {}) =>
    channel.request(NATIVE_CODEX_GOAL_METHOD, {
      threadId: "native-thread",
      action,
      ...params,
    });
  expect(await call("get")).toMatchObject({ result: { goal: { status: "budgetLimited" } } });
  expect(await call("create", { objective: "New" })).toHaveProperty("error");
  expect(await call("pause", { tokensUsed: 0 })).toHaveProperty("error");
  expect(await call("pause")).toMatchObject({ result: { goal: { status: "budgetLimited" } } });
  expect(await call("edit", { objective: "Edited" })).toMatchObject({
    result: { goal: { objective: "Edited", tokensUsed: 100, tokenBudget: 100 } },
  });
  expect(request.mock.calls.map(([method]) => method)).not.toContain("thread/resume");
  expect(await call("resume")).toMatchObject({ result: { goal: { status: "budgetLimited" } } });
  expect(request).toHaveBeenCalledWith("thread/goal/set", {
    threadId: "native-thread",
    origin: "user",
    status: "active",
    objective: "Edited",
  });
  expect(await call("clear")).toEqual({ result: { goal: null } });
  channel.resetGeneration();
  expect(await call("get")).toEqual({ result: { goal: null } });
});

it.each([
  { parentThreadId: "parent", canAcceptDirectInput: false },
  { path: "C:\\codex\\archived_sessions\\rollout.jsonl" },
])("refuses direct goal writes on a read-only native Thread (%o)", async (metadata) => {
  const channel = new NativeClientChannel({
    events: new ClientChannelEvents(),
    request: async (method) => {
      if (method === "thread/read") return { result: { thread: { ...thread, ...metadata } } };
      if (method === "thread/goal/get") return { result: { goal: null } };
      throw new Error(`Unexpected native request ${method}`);
    },
    respond: async () => {},
  });
  expect(
    await channel.request(NATIVE_CODEX_GOAL_METHOD, {
      threadId: "native-thread",
      action: "create",
      objective: "Fixture",
    }),
  ).toEqual({
    error: { code: -32078, message: "Goal changes require a saved, editable Codex Thread." },
  });
});

it("captures the native snapshot cursor before resume/read I/O and keeps real config", async () => {
  const { channel, calls, request } = snapshotChannel();

  const first = await channel.snapshot("native-thread", {});

  expect(first.cursor.sequence).toBe(0);
  expect(first.configuration).toEqual({
    effectiveModel: { id: "gpt-5.4" },
    effectiveThinkingOptionId: "high",
    effectivePermissionModeId: ":workspace",
    codexCollaborationMode: "default",
  });
  expect(calls).toEqual(["thread/resume", "thread/read", "thread/turns/list"]);
  expect(request).toHaveBeenCalledWith("thread/resume", {
    threadId: "native-thread",
    excludeTurns: true,
  });

  await channel.snapshot("native-thread", {});
  expect(calls.filter((method) => method === "thread/resume")).toHaveLength(1);

  channel.resetGeneration();
  await channel.snapshot("native-thread", {});
  expect(calls.filter((method) => method === "thread/resume")).toHaveLength(2);
});

it("projects a newly created Thread's unmaterialized history as empty without caching it", async () => {
  const { channel, request } = snapshotChannel();
  const implementation = request.getMockImplementation();
  if (!implementation) throw new Error("Missing native fixture");
  let materialized = false;
  request.mockImplementation(async (method) => {
    if (method === "thread/turns/list")
      return materialized
        ? {
            result: {
              data: [{ id: "first-turn", status: "completed", items: [] }],
              nextCursor: null,
            },
          }
        : {
            error: {
              code: -32600,
              message: `thread ${thread.id} is not materialized yet; thread/turns/list is unavailable before first user message`,
            },
          };
    return implementation(method);
  });
  const empty = await channel.snapshot("native-thread", {});
  expect(empty.thread.id).toBe(thread.id);
  expect(empty.turnsPage).toEqual({ data: [], nextCursor: null });
  expect(empty.activeTurnId).toBeUndefined();
  expect(request.mock.calls.map(([method]) => method)).toEqual([
    "thread/resume",
    "thread/read",
    "thread/turns/list",
  ]);
  materialized = true;
  expect((await channel.snapshot("native-thread", {})).turnsPage.data[0]?.id).toBe("first-turn");
});

it.each([
  { code: -32600, message: "no rollout found for thread id native-thread" },
  { code: -32093, message: "Timeout" },
  {
    code: -32603,
    message:
      "thread native-thread is not materialized yet; thread/turns/list is unavailable before first user message",
  },
  {
    code: -32600,
    message:
      "thread other-thread is not materialized yet; thread/turns/list is unavailable before first user message",
  },
])("does not hide other native history errors: %j", async (error) => {
  const { channel, request } = snapshotChannel();
  const implementation = request.getMockImplementation();
  if (!implementation) throw new Error("Missing native fixture");
  request.mockImplementation(async (method) =>
    method === "thread/turns/list" ? { error } : implementation(method),
  );
  await expect(channel.snapshot("native-thread", {})).rejects.toMatchObject(error);
});

it("normalizes only the initial turns page, not other methods or an older-page cursor", async () => {
  const { channel, request } = snapshotChannel();
  const reply = {
    error: {
      code: -32600,
      message:
        "thread native-thread is not materialized yet; thread/turns/list is unavailable before first user message",
    },
  };
  request.mockResolvedValue(reply);
  expect(
    await channel.request("thread/turns/list", { threadId: "native-thread", cursor: null }),
  ).toEqual({ result: { data: [], nextCursor: null } });
  expect(
    await channel.request("thread/turns/list", { threadId: "native-thread", cursor: "older" }),
  ).toEqual(reply);
  expect(await channel.request("thread/read", { threadId: "native-thread" })).toEqual(reply);
});

it("waits for native session metadata instead of failing the first snapshot on an empty rollout", async () => {
  const { channel, request } = snapshotChannel();
  const implementation = request.getMockImplementation();
  if (!implementation) throw new Error("Missing native fixture");
  let reads = 0;
  request.mockImplementation(async (method) => {
    if (method === "thread/read" && ++reads === 1) return { error: emptyRolloutError };
    return implementation(method);
  });

  const snapshot = await channel.snapshot("native-thread", {});
  expect(snapshot.thread.id).toBe(thread.id);
  expect(reads).toBe(2);
  expect(request.mock.calls.map(([method]) => method)).toEqual([
    "thread/resume",
    "thread/read",
    "thread/read",
    "thread/turns/list",
  ]);
});

it("recovers the first turns page when loading history races an empty rollout", async () => {
  const { channel, request } = snapshotChannel();
  channel.observeStartedThread({ thread });
  const turn = { id: "first-turn", status: "completed", items: [] };
  let empty = true;
  request.mockImplementation(async (method) => {
    if (method === "thread/read") return { result: { thread } };
    if (method !== "thread/turns/list") throw new Error(`Unexpected native method ${method}`);
    if (empty) {
      empty = false;
      return { error: emptyHistoryError };
    }
    return { result: { data: [turn], nextCursor: null } };
  });

  const snapshot = await channel.snapshot("native-thread", {});
  expect(snapshot.turnsPage.data).toEqual([turn]);
});

it("bounds empty-rollout retries and preserves a persistent native read error", async () => {
  const { channel, request } = snapshotChannel();
  request.mockResolvedValue({ error: emptyRolloutError });
  expect(await channel.request("thread/read", { threadId: "native-thread" })).toEqual({
    error: emptyRolloutError,
  });
  expect(request).toHaveBeenCalledTimes(5);
});

it.each([
  { ...emptyRolloutError, code: -32600 },
  {
    ...emptyHistoryError,
    message: emptyHistoryError.message.replace("thread native-thread:", "thread other-thread:"),
  },
  { code: -32603, message: "failed to read thread: permission denied" },
  { code: -32093, message: "Timeout" },
  {
    code: -32603,
    message: emptyRolloutError.message.replace("is empty", "has invalid session metadata"),
  },
])("does not retry unrelated native read errors: %j", async (error) => {
  const { channel, request } = snapshotChannel();
  request.mockResolvedValue({ error });
  expect(await channel.request("thread/read", { threadId: "native-thread" })).toEqual({ error });
  expect(request).toHaveBeenCalledTimes(1);
});

it("does not carry a pending metadata read retry into a new Host generation", async () => {
  const { channel, request } = snapshotChannel();
  request.mockResolvedValue({ error: emptyRolloutError });
  const reading = channel.request("thread/read", { threadId: "native-thread" });
  await Promise.resolve();
  channel.resetGeneration();
  expect(await reading).toMatchObject({ error: { code: -32094 } });
  expect(request).toHaveBeenCalledTimes(1);
});

it("retries newly started initial turns reads across native history materialization errors", async () => {
  const { channel, request } = snapshotChannel();
  const implementation = request.getMockImplementation();
  if (!implementation) throw new Error("Missing native fixture");
  let turnsCalls = 0;
  request.mockImplementation(async (method) => {
    if (method === "thread/start") return { result: { thread } };
    if (method === "thread/turns/list") {
      turnsCalls += 1;
      if (turnsCalls === 1) return { error: emptyRolloutError };
      if (turnsCalls === 2) return { error: listTurnsUnsupportedError };
      if (turnsCalls === 3) return { error: paginatedThreadsUnsupportedError };
      if (turnsCalls === 4)
        return {
          result: {
            data: [{ id: "turn-1", status: "completed", items: [] }],
            nextCursor: null,
          },
        };
      return { error: paginatedThreadsUnsupportedError };
    }
    return implementation(method);
  });

  await channel.request("thread/start", { historyMode: "paginated" });
  const snapshot = await channel.snapshot("native-thread", {});
  expect(snapshot.turnsPage.data[0]?.id).toBe("turn-1");
  expect(turnsCalls).toBe(4);

  // Once the Thread has succeeded on thread/turns/list, later -32601 errors are not retried.
  expect(
    await channel.request("thread/turns/list", { threadId: "native-thread", cursor: null }),
  ).toEqual({ error: paginatedThreadsUnsupportedError });
  expect(turnsCalls).toBe(5);
});

it("does not retry list_turns unsupported for existing Threads or paged cursors", async () => {
  const { channel, request } = snapshotChannel();
  request.mockResolvedValue({ error: listTurnsUnsupportedError });

  expect(
    await channel.request("thread/turns/list", { threadId: "native-thread", cursor: null }),
  ).toEqual({ error: listTurnsUnsupportedError });
  expect(request).toHaveBeenCalledTimes(1);

  request.mockResolvedValueOnce({ result: { thread } });
  await channel.request("thread/start", { historyMode: "paginated" });
  expect(
    await channel.request("thread/turns/list", { threadId: "native-thread", cursor: "older" }),
  ).toEqual({ error: listTurnsUnsupportedError });
  expect(request).toHaveBeenCalledTimes(3);
});

it("bounds list_turns materialization retries and preserves the upstream -32601 error", async () => {
  const { channel, request } = snapshotChannel();
  request.mockResolvedValueOnce({ result: { thread } });
  await channel.request("thread/start", { historyMode: "paginated" });

  request.mockResolvedValue({ error: listTurnsUnsupportedError });
  expect(
    await channel.request("thread/turns/list", { threadId: "native-thread", cursor: null }),
  ).toEqual({ error: listTurnsUnsupportedError });
  expect(request).toHaveBeenCalledTimes(6);
});

it("aborts pending list_turns materialization retries on Host generation reset", async () => {
  const { channel, request } = snapshotChannel();
  request.mockResolvedValueOnce({ result: { thread } });
  await channel.request("thread/start", { historyMode: "paginated" });

  request.mockResolvedValue({ error: listTurnsUnsupportedError });
  const listing = channel.request("thread/turns/list", {
    threadId: "native-thread",
    cursor: null,
  });
  await Promise.resolve();
  channel.resetGeneration();
  expect(await listing).toMatchObject({ error: { code: -32094 } });
  expect(request).toHaveBeenCalledTimes(2);

  // Generation reset also clears the recently started set.
  expect(
    await channel.request("thread/turns/list", { threadId: "native-thread", cursor: null }),
  ).toEqual({ error: listTurnsUnsupportedError });
  expect(request).toHaveBeenCalledTimes(3);
});

it("serves client inspection and snapshots from confirmed configuration without repeated resume", async () => {
  const { channel, request, calls } = snapshotChannel();
  const before = {
    effectiveModel: { id: "gpt-5.4" },
    effectiveThinkingOptionId: "high",
    effectivePermissionModeId: ":workspace",
  };
  expect(
    await channel.request("codexhost/thread/inspect", { threadId: "native-thread" }),
  ).toMatchObject({
    result: {
      owner: "codex",
      locked: false,
      ...before,
      history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
    },
  });
  expect(request).toHaveBeenCalledExactlyOnceWith("thread/resume", {
    threadId: "native-thread",
    excludeTurns: true,
  });
  expect((await channel.snapshot("native-thread", {})).configuration).toEqual({
    ...before,
    codexCollaborationMode: "default",
  });
  expect(
    await channel.request("codexhost/thread/inspect", { threadId: "native-thread" }),
  ).toMatchObject({ result: before });
  channel.observeMessage({
    method: "thread/settings/updated",
    params: {
      threadId: "native-thread",
      threadSettings: {
        model: "new-model",
        effort: "low",
        activePermissionProfile: { id: ":read-only" },
      },
    },
  });
  const after = {
    effectiveModel: { id: "new-model" },
    effectiveThinkingOptionId: "low",
    effectivePermissionModeId: ":read-only",
  };
  expect(
    await channel.request("codexhost/thread/inspect", { threadId: "native-thread" }),
  ).toMatchObject({ result: after });
  expect((await channel.snapshot("native-thread", {})).configuration).toEqual({
    ...after,
    codexCollaborationMode: "default",
  });
  expect(calls.filter((method) => method === "thread/resume")).toHaveLength(1);
});

it("registers a native fork's subscription and actual configuration on the child, not the source", async () => {
  const { channel, request, events } = snapshotChannel();
  const inspect = (threadId: string) => channel.request("codexhost/thread/inspect", { threadId });
  const source = await inspect("native-thread");
  const changed = vi.spyOn(events, "changed");
  const params = { threadId: "native-thread", lastTurnId: "turn-1", excludeTurns: true };
  const fork = {
    result: {
      thread: { ...thread, id: "forked-thread", forkedFromId: "native-thread" },
      model: "child-model",
      serviceTier: "priority",
      reasoningEffort: "low",
      activePermissionProfile: { id: ":read-only" },
    },
  };
  request.mockResolvedValueOnce(fork);
  expect(await channel.request("thread/fork", params)).toEqual(fork);
  expect(request).toHaveBeenLastCalledWith("thread/fork", params);
  expect(changed).toHaveBeenCalledExactlyOnceWith("forked-thread", "thread/fork");
  expect(await inspect("forked-thread")).toMatchObject({
    result: {
      effectiveModel: { id: "child-model", serviceTier: "priority" },
      effectiveThinkingOptionId: "low",
      effectivePermissionModeId: ":read-only",
    },
  });
  expect(await inspect("native-thread")).toEqual(source);
  expect(request).toHaveBeenCalledTimes(2);
  request.mockResolvedValueOnce({ result: { turn: { id: "child-turn", status: "inProgress" } } });
  await channel.request("turn/start", { threadId: "forked-thread", input: [] });
  expect(request).toHaveBeenLastCalledWith("turn/start", { threadId: "forked-thread", input: [] });
  expect(request.mock.calls.filter(([method]) => method === "thread/resume")).toHaveLength(1);
});

it.each<NativeClientReply>([
  { error: { code: -32602, message: "Unknown fork boundary" } },
  { result: {} },
  { result: { thread, model: "must-not-replace-source" } },
])(
  "does not replace source configuration or publish a child without a distinct fork identity",
  async (reply) => {
    const { channel, request, events } = snapshotChannel();
    const source = await channel.request("codexhost/thread/inspect", { threadId: "native-thread" });
    const changed = vi.spyOn(events, "changed");
    request.mockResolvedValueOnce(reply);
    expect(
      await channel.request("thread/fork", { threadId: "native-thread", lastTurnId: "turn-1" }),
    ).toEqual(reply);
    expect(changed).not.toHaveBeenCalled();
    expect(
      await channel.request("codexhost/thread/inspect", { threadId: "native-thread" }),
    ).toEqual(source);
    expect(request).toHaveBeenCalledTimes(2);
  },
);

it("does not retain or retry a fork response from a retired native generation", async () => {
  const { channel, request, events } = snapshotChannel();
  const changed = vi.spyOn(events, "changed");
  request.mockImplementationOnce(async () => {
    channel.resetGeneration();
    return { result: { thread: { ...thread, id: "forked-thread" }, model: "retired-model" } };
  });
  expect(
    await channel.request("thread/fork", { threadId: "native-thread", lastTurnId: "turn-1" }),
  ).toMatchObject({ error: { code: -32094, message: expect.stringContaining("Do not retry") } });
  expect(changed).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledOnce();
  request.mockResolvedValueOnce({
    result: { thread: { ...thread, id: "forked-thread" }, model: "confirmed-model" },
  });
  expect(
    await channel.request("codexhost/thread/inspect", { threadId: "forked-thread" }),
  ).toMatchObject({ result: { effectiveModel: { id: "confirmed-model" } } });
  expect(request).toHaveBeenLastCalledWith("thread/resume", {
    threadId: "forked-thread",
    excludeTurns: true,
  });
});

it.each([
  { code: -32600, message: "thread native-thread already has a live local writer" },
  { code: -32000, message: "resume unavailable" },
])("returns inspection without configuration when resume fails: $message", async (error) => {
  const { channel, request } = snapshotChannel();
  request.mockResolvedValueOnce({ error });
  expect(await channel.request("codexhost/thread/inspect", { threadId: "native-thread" })).toEqual({
    result: {
      owner: "codex",
      locked: false,
      history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
    },
  });
  expect(request).toHaveBeenCalledExactlyOnceWith("thread/resume", {
    threadId: "native-thread",
    excludeTurns: true,
  });
  expect(
    await channel.request("codexhost/thread/inspect", { threadId: "native-thread" }),
  ).toMatchObject({ result: { effectiveThinkingOptionId: "high" } });
});

it("includes the command and working directory in native approval content", () => {
  const channel = new NativeClientChannel({
    events: new ClientChannelEvents(),
    request: vi.fn(async () => ({ result: {} })),
    respond: vi.fn(async () => undefined),
  });
  channel.observeMessage({
    id: "command-display",
    method: "item/commandExecution/requestApproval",
    params: {
      threadId: "native-thread",
      reason: "Allow creating a.txt?",
      command: "printf 'test\\n' > a.txt",
      cwd: "/synthetic/project",
      availableDecisions: ["accept", "cancel"],
    },
  });
  expect(channel.interactions("native-thread")[0]?.interaction).toMatchObject({
    type: "approval",
    title: "Allow creating a.txt?",
    description: "printf 'test\\n' > a.txt\n\nWorking directory: /synthetic/project",
  });
});

it("validates native command decisions and preserves first-answer semantics", async () => {
  const events = new ClientChannelEvents();
  const respond = vi.fn(async () => undefined);
  const channel = new NativeClientChannel({
    events,
    request: vi.fn(async () => ({ result: {} })),
    respond,
  });
  channel.observeMessage({
    id: "approval-1",
    method: "item/commandExecution/requestApproval",
    params: {
      threadId: "native-thread",
      command: "echo safe",
      availableDecisions: ["acceptForSession", "decline", "cancel"],
    },
  });

  const publicId = channel.interactions("native-thread")[0]?.requestId;
  expect(publicId).toBeDefined();
  if (publicId === undefined) throw new Error("Missing native approval");
  await expect(channel.respond(publicId, "native-thread", { decision: "accept" })).rejects.toThrow(
    "not available",
  );
  expect(respond).not.toHaveBeenCalled();
  expect(channel.interactions("native-thread")).toHaveLength(1);

  await channel.respond(publicId, "native-thread", { decision: "acceptForSession" });
  expect(respond).toHaveBeenCalledWith("approval-1", { decision: "acceptForSession" });
  expect(await channel.respond(publicId, "native-thread", { decision: "decline" })).toBe(false);
});

it("rejects stale approval handles after a native backend reuses a request ID", async () => {
  const events = new ClientChannelEvents();
  const changed: unknown[] = [];
  events.subscribe((event) => changed.push(event));
  const respond = vi.fn(async () => undefined);
  const channel = new NativeClientChannel({
    events,
    request: vi.fn(async () => ({ result: {} })),
    respond,
  });
  const approval = {
    id: 1,
    method: "item/fileChange/requestApproval",
    params: { threadId: "native-thread", availableDecisions: ["accept", "decline"] },
  };
  channel.observeMessage(approval);
  const oldId = channel.interactions("native-thread")[0]?.requestId;
  if (oldId === undefined) throw new Error("Missing old approval");
  channel.observeMessage(approval);
  expect(channel.interactions("native-thread")).toHaveLength(1);
  expect(channel.interactions("native-thread")[0]?.requestId).toBe(oldId);
  channel.resetGeneration();
  expect(changed).toContainEqual(
    expect.objectContaining({ threadId: "native-thread", method: "thread/status/changed" }),
  );
  channel.observeMessage(approval);
  const newId = channel.interactions("native-thread")[0]?.requestId;
  if (newId === undefined) throw new Error("Missing new approval");
  expect(newId).not.toBe(oldId);
  expect(channel.isStaleRequestId(oldId)).toBe(true);
  expect(await channel.respond(oldId, "native-thread", { decision: "accept" })).toBe(false);
  expect(respond).not.toHaveBeenCalled();
  expect(await channel.respond(newId, "native-thread", { decision: "accept" })).toBe(true);
  expect(respond).toHaveBeenCalledExactlyOnceWith(1, { decision: "accept" });
});

it("discards snapshots and resumed state from a retired backend generation", async () => {
  let reset = true;
  const events = new ClientChannelEvents();
  const request = vi.fn(async (method: string) => {
    if (method === "thread/resume") {
      if (reset) {
        reset = false;
        channel.resetGeneration();
      }
      return { result: { thread, model: "provider/model:preview" } };
    }
    if (method === "thread/read") return { result: { thread } };
    return { result: { data: [], nextCursor: null } };
  });
  const channel = new NativeClientChannel({
    events,
    request,
    respond: vi.fn(async () => undefined),
  });
  await expect(channel.snapshot("native-thread", {})).rejects.toMatchObject({ code: -32094 });
  expect(request.mock.calls.map(([method]) => method)).toEqual(["thread/resume"]);
  const snapshot = await channel.snapshot("native-thread", {});
  expect(request.mock.calls.filter(([method]) => method === "thread/resume")).toHaveLength(2);
  expect(snapshot.configuration.effectiveModel).toEqual({ id: "provider/model:preview" });
});

it("does not expose native permission grants as generic approvals", () => {
  const channel = new NativeClientChannel({
    events: new ClientChannelEvents(),
    request: vi.fn(async () => ({ result: {} })),
    respond: vi.fn(async () => undefined),
  });
  channel.observeMessage({
    id: "permission-1",
    method: "item/permissions/requestApproval",
    params: { threadId: "native-thread", permissions: { read: ["/synthetic"] } },
  });
  expect(channel.interactions("native-thread")).toEqual([]);
});

it("reads the native isOther flag for custom answers", () => {
  const channel = new NativeClientChannel({
    events: new ClientChannelEvents(),
    request: vi.fn(async () => ({ result: {} })),
    respond: vi.fn(async () => undefined),
  });
  channel.observeMessage({
    id: 4,
    method: "item/tool/requestUserInput",
    params: {
      threadId: "native-thread",
      questions: [
        { id: "choice", question: "Choose or type", isOther: true, options: [{ label: "Option" }] },
      ],
    },
  });
  expect(channel.interactions("native-thread")[0]?.interaction).toMatchObject({
    type: "question",
    questions: [{ id: "choice", allowOther: true }],
  });
});

it("does not present a native secret question in an unmasked browser field", () => {
  const channel = new NativeClientChannel({
    events: new ClientChannelEvents(),
    request: vi.fn(async () => ({ result: {} })),
    respond: vi.fn(async () => undefined),
  });
  channel.observeMessage({
    id: 8,
    method: "item/tool/requestUserInput",
    params: {
      threadId: "native-thread",
      questions: [{ id: "secret", question: "Secret input", isSecret: true, options: null }],
    },
  });
  expect(channel.interactions("native-thread")).toEqual([]);
});

it("withdraws a resolved native card and invalidates its Thread without a Thread ID in the notification", () => {
  const events = new ClientChannelEvents();
  const updates: unknown[] = [];
  events.subscribe((value) => updates.push(value));
  const channel = new NativeClientChannel({
    events,
    request: vi.fn(async () => ({ result: {} })),
    respond: vi.fn(async () => undefined),
  });
  channel.observeMessage({
    id: "projected-native-id",
    method: "item/fileChange/requestApproval",
    params: { threadId: "native-thread" },
  });
  const before = updates.length;
  channel.observeMessage({
    method: "serverRequest/resolved",
    params: { requestId: "projected-native-id" },
  });
  expect(channel.interactions("native-thread")).toEqual([]);
  expect(updates.slice(before)).toContainEqual(
    expect.objectContaining({ threadId: "native-thread", method: "serverRequest/resolved" }),
  );
});

it.each([
  { method: "item/permissions/requestApproval", params: {} },
  { method: "item/tool/requestUserInput", params: { questions: [{ isSecret: true }] } },
  { method: "item/tool/call", params: {} },
  { method: "currentTime/read", params: {} },
  { method: "applyPatchApproval", params: {} },
  { method: "execCommandApproval", params: {} },
])(
  "rejects unhandled $method offline and leaves it to Desktop online",
  async ({ method, params }) => {
    const events = new ClientChannelEvents();
    const respond = vi.fn(async () => undefined);
    let online = true;
    const channel = new NativeClientChannel({
      events,
      request: vi.fn(async (method: string) => ({
        result: method === "thread/turns/list" ? { data: [], nextCursor: null } : { thread },
      })),
      respond,
      desktopConnected: () => online,
    });
    channel.noteThread("native-thread");
    const request = {
      id: 42,
      method,
      params: { ...params, threadId: "native-thread" },
    };
    channel.observeMessage(request);
    expect(respond).not.toHaveBeenCalled();
    expect(channel.interactions("native-thread")).toEqual([]);
    online = false;
    channel.observeMessage(request);
    expect(respond).toHaveBeenCalledWith(42, null, {
      code: -32601,
      message: expect.stringContaining(method),
    });
    const snapshot = await channel.snapshot("native-thread", {});
    expect(snapshot.thread.nativeInteractionError).toContain("Open Codex Desktop");
  },
);

it.each(["account/chatgptAuthTokens/refresh", "attestation/generate"])(
  "rejects threadless %s without invalidating or adding errors to Threads",
  async (method) => {
    const events = new ClientChannelEvents();
    const changed = vi.spyOn(events, "changed");
    const respond = vi.fn(async () => undefined);
    const channel = new NativeClientChannel({
      events,
      request: vi.fn(async (method: string) => ({
        result: method === "thread/turns/list" ? { data: [], nextCursor: null } : { thread },
      })),
      respond,
    });
    channel.noteThread("native-thread");
    channel.noteThread("another-thread");
    channel.observeMessage({ id: 42, method, params: {} });
    expect(respond).toHaveBeenCalledWith(42, null, {
      code: -32601,
      message: expect.stringContaining(method),
    });
    expect(changed).not.toHaveBeenCalled();
    const snapshot = await channel.snapshot("native-thread", {});
    expect(snapshot.thread.nativeInteractionError).toBeUndefined();
  },
);

it("reads writer-conflicted history without claiming resume and sends to the same Thread after release", async () => {
  let occupied = true;
  const conflict = {
    error: { code: -32600, message: "thread native-thread already has a live local writer" },
  };
  const request = vi.fn(async (method: string): Promise<NativeClientReply> => {
    if (method === "thread/resume") return occupied ? conflict : { result: { thread } };
    if (method === "thread/read") return { result: { thread } };
    if (method === "thread/turns/list")
      return {
        result: { data: [{ id: "turn-1", status: "completed", items: [] }], nextCursor: null },
      };
    return { result: { turn: { id: "turn-2", status: "inProgress" } } };
  });
  const channel = new NativeClientChannel({
    events: new ClientChannelEvents(),
    request,
    respond: vi.fn(async () => undefined),
  });
  const snapshot = await channel.snapshot("native-thread", {});
  expect(snapshot.turnsPage.data[0]?.id).toBe("turn-1");
  expect(snapshot.thread.nativeSendError).toContain("请先在另一端关闭此会话");
  expect(await channel.request("turn/start", { threadId: "native-thread", input: [] })).toEqual(
    conflict,
  );
  expect(request.mock.calls.map(([method]) => method)).toEqual([
    "thread/resume",
    "thread/read",
    "thread/turns/list",
    "thread/resume",
  ]);
  occupied = false;
  expect(
    await channel.request("turn/start", { threadId: "native-thread", input: [] }),
  ).toMatchObject({ result: { turn: { id: "turn-2" } } });
  expect(request).toHaveBeenLastCalledWith("turn/start", { threadId: "native-thread", input: [] });
  expect((await channel.snapshot("native-thread", {})).thread.nativeSendError).toBeUndefined();
});

it("resumes again after archive/unarchive and after thread/closed", async () => {
  const { channel, request } = snapshotChannel();
  await channel.snapshot("native-thread", {});
  request.mockResolvedValueOnce({ result: {} });
  await channel.request("thread/archive", { threadId: "native-thread" });
  request.mockResolvedValueOnce({ result: {} });
  await channel.request("thread/unarchive", { threadId: "native-thread" });
  request.mockImplementationOnce(async () => ({ result: { thread } }));
  request.mockImplementationOnce(async () => ({ result: {} }));
  await channel.request("turn/start", { threadId: "native-thread", input: [] });
  expect(request.mock.calls.map(([method]) => method)).toEqual([
    "thread/resume",
    "thread/read",
    "thread/turns/list",
    "thread/archive",
    "thread/unarchive",
    "thread/resume",
    "turn/start",
  ]);
  channel.observeMessage({ method: "thread/closed", params: { threadId: "native-thread" } });
  await channel.snapshot("native-thread", {});
  expect(request.mock.calls.filter(([method]) => method === "thread/resume")).toHaveLength(3);
});

it("invalidates the parent catalog when a listed child unloads before first opening", async () => {
  const events = new ClientChannelEvents();
  const observed: unknown[] = [];
  events.subscribe((event) => observed.push(event));
  const channel = new NativeClientChannel({
    events,
    request: async () => ({
      result: { data: [{ ...thread, attachedToThreadId: "parent" }], nextCursor: null },
    }),
    respond: async () => {},
  });
  await channel.request("thread/list", {});
  observed.length = 0;
  channel.observeMessage({
    method: "thread/status/changed",
    params: { threadId: thread.id, status: { type: "notLoaded" } },
  });
  expect(observed).toEqual([
    expect.objectContaining({
      type: "related-threads-changed",
      parentId: "parent",
      childId: thread.id,
      kind: "sidechat",
    }),
  ]);
});

it("clears subscriptions on notLoaded status without emitting a Web change event or resuming for queue/list", async () => {
  const { channel, events, request } = snapshotChannel();
  const emitted: Array<{ threadId: string; method: string }> = [];
  events.subscribe((event) => emitted.push({ threadId: event.threadId, method: event.method }));
  await channel.snapshot("native-thread", {});
  emitted.length = 0;

  channel.observeMessage({
    method: "thread/status/changed",
    params: { threadId: "native-thread", status: { type: "notLoaded" } },
  });
  expect(emitted).toEqual([]);

  request.mockClear();
  request.mockResolvedValueOnce({ result: { data: [] } });
  await channel.request("thread/queue/list", { threadId: "native-thread" });
  expect(request.mock.calls.map(([method]) => method)).toEqual(["thread/queue/list"]);

  channel.observeMessage({
    method: "thread/status/changed",
    params: { threadId: "native-thread", status: { type: "active" } },
  });
  expect(emitted).toEqual([{ threadId: "native-thread", method: "thread/status/changed" }]);

  // Next snapshot must re-resume because notLoaded cleared #resumedThreads.
  request.mockClear();
  request.mockImplementation(async (method) => {
    if (method === "thread/resume" || method === "thread/read") return { result: { thread } };
    if (method === "thread/turns/list") return { result: { data: [], nextCursor: null } };
    return { result: {} };
  });
  await channel.snapshot("native-thread", {});
  expect(request.mock.calls.map(([method]) => method)).toContain("thread/resume");
});

it("rejects repeated responses after delivery failed instead of reporting resolved or resending", async () => {
  const respond = vi.fn(async () => {
    throw new Error("Synthetic transport failure");
  });
  const channel = new NativeClientChannel({
    events: new ClientChannelEvents(),
    request: vi.fn(async () => ({ result: {} })),
    respond,
  });
  channel.observeMessage({
    id: "approval",
    method: "item/fileChange/requestApproval",
    params: { threadId: "native-thread" },
  });
  const requestId = channel.interactions("native-thread")[0]?.requestId;
  if (requestId === undefined) throw new Error("Missing native approval");
  await expect(channel.respond(requestId, "native-thread", { decision: "accept" })).rejects.toThrow(
    "Synthetic transport failure",
  );
  await expect(channel.respond(requestId, "native-thread", { decision: "accept" })).rejects.toThrow(
    "outcome is unknown",
  );
  expect(respond).toHaveBeenCalledOnce();
});

it("drops native pending interactions and subscriptions on backend generation reset", () => {
  const channel = new NativeClientChannel({
    events: new ClientChannelEvents(),
    request: vi.fn(async () => ({ result: {} })),
    respond: vi.fn(async () => undefined),
  });
  channel.observeMessage({
    id: "approval-2",
    method: "item/fileChange/requestApproval",
    params: { threadId: "native-thread", availableDecisions: ["accept", "decline"] },
  });
  expect(channel.interactions("native-thread")).toHaveLength(1);
  channel.resetGeneration();
  expect(channel.interactions("native-thread")).toEqual([]);
});

it("validates, guards, and forwards native thread/revert while clearing async question projections", async () => {
  const { channel, request, events } = snapshotChannel();

  expect(await channel.request("thread/revert", { threadId: "native-thread" })).toMatchObject({
    error: { code: -32602 },
  });
  expect(request).not.toHaveBeenCalled();

  await channel.request("codexhost/thread/inspect", { threadId: "native-thread" });
  const changed = vi.spyOn(events, "changed");

  channel.observeMessage({
    method: "item/completed",
    params: {
      threadId: "native-thread",
      turnId: "turn-1",
      item: {
        type: "agentMessage",
        id: "msg-async",
        delivery: "async",
        questions: [{ title: "Need input?" }],
      },
    },
  });
  expect(channel.interactions("native-thread")).toHaveLength(1);

  for (const statusType of ["notLoaded", "active", "systemError"]) {
    request.mockResolvedValueOnce({
      result: { thread: { ...thread, status: { type: statusType } } },
    });
    expect(
      await channel.request("thread/revert", {
        threadId: "native-thread",
        beforeTurnId: "turn-1",
      }),
    ).toMatchObject({ error: { code: -32081 } });
  }

  request.mockResolvedValueOnce({ result: { thread: { ...thread, status: { type: "idle" } } } });
  request.mockResolvedValueOnce({ result: { data: [{ id: "queued-1" }], nextCursor: null } });
  expect(
    await channel.request("thread/revert", { threadId: "native-thread", beforeTurnId: "turn-1" }),
  ).toMatchObject({ error: { code: -32081 } });

  request.mockResolvedValueOnce({ result: { thread: { ...thread, status: { type: "idle" } } } });
  request.mockResolvedValueOnce({ result: { data: [], nextCursor: null } });
  request.mockResolvedValueOnce({
    result: { data: [{ id: "turn-1", status: "completed", items: [] }], nextCursor: null },
  });
  expect(
    await channel.request("thread/revert", { threadId: "native-thread", beforeTurnId: "stale" }),
  ).toMatchObject({ error: { code: -32081 } });
  expect(changed).not.toHaveBeenCalledWith("native-thread", "thread/reverted");

  let releaseRevert!: (reply: NativeClientReply) => void;
  request.mockResolvedValueOnce({ result: { thread: { ...thread, status: { type: "idle" } } } });
  request.mockResolvedValueOnce({ result: { data: [], nextCursor: null } });
  request.mockResolvedValueOnce({
    result: { data: [{ id: "turn-1", status: "completed", items: [] }], nextCursor: null },
  });
  request.mockImplementationOnce(
    () =>
      new Promise<NativeClientReply>((resolve) => {
        releaseRevert = resolve;
      }),
  );

  const first = channel.request("thread/revert", {
    threadId: "native-thread",
    beforeTurnId: "turn-1",
  });
  await vi.waitFor(() =>
    expect(request).toHaveBeenLastCalledWith("thread/revert", {
      threadId: "native-thread",
      beforeTurnId: "turn-1",
    }),
  );
  expect(
    await channel.request("thread/revert", { threadId: "native-thread", beforeTurnId: "turn-1" }),
  ).toMatchObject({ error: { code: -32078 } });
  expect(
    await channel.request("turn/start", { threadId: "native-thread", input: [] }),
  ).toMatchObject({ error: { code: -32078 } });
  expect(
    await channel.request("thread/realtime/start", {
      threadId: "native-thread",
      voiceSessionId: "voice-during-revert",
      sdp: "offer",
    }),
  ).toMatchObject({ error: { code: -32078 } });

  const nativeReply = {
    result: {
      thread: { id: "native-thread", turns: [] },
      turnsBackwardsCursor: null,
      itemsBackwardsCursor: null,
    },
  };
  releaseRevert(nativeReply);
  expect(await first).toEqual(nativeReply);
  expect(channel.interactions("native-thread")).toEqual([]);
  expect(changed).toHaveBeenCalledWith("native-thread", "codexhost/thread/questions/updated");
  expect(changed).toHaveBeenCalledWith("native-thread", "thread/reverted");
});

it("fences plan changes and reverts while native Web voice is active", async () => {
  const { channel, request } = snapshotChannel();
  await channel.request("codexhost/thread/inspect", { threadId: "native-thread" });
  request.mockResolvedValueOnce({ result: {} });

  const starting = channel.request("thread/realtime/start", {
    threadId: "native-thread",
    voiceSessionId: "voice-active",
    sdp: "offer",
  });
  await vi.waitFor(() =>
    expect(request).toHaveBeenLastCalledWith(
      "thread/realtime/start",
      expect.objectContaining({ threadId: "native-thread", voiceSessionId: "voice-active" }),
    ),
  );
  channel.observeMessage({
    method: "thread/realtime/sdp",
    params: { threadId: "native-thread", sdp: "answer" },
  });
  await expect(starting).resolves.toEqual({ result: { sdp: "answer" } });

  expect(
    await channel.request("codexhost/thread/collaboration-mode/select", {
      threadId: "native-thread",
      mode: "plan",
    }),
  ).toMatchObject({ error: { code: -32078, message: expect.stringContaining("voice call") } });
  expect(
    await channel.request("thread/revert", {
      threadId: "native-thread",
      beforeTurnId: "turn-1",
    }),
  ).toMatchObject({ error: { code: -32078, message: expect.stringContaining("voice call") } });
  expect(request).not.toHaveBeenCalledWith("thread/settings/update", expect.anything());
  expect(request).not.toHaveBeenCalledWith("thread/revert", expect.anything());
});

it("reserves native Web voice admission while Thread resume is pending", async () => {
  const events = new ClientChannelEvents();
  let releaseResume!: (reply: NativeClientReply) => void;
  const request = vi.fn(async (method: string): Promise<NativeClientReply> => {
    if (method === "thread/resume")
      return new Promise((resolve) => {
        releaseResume = resolve;
      });
    if (method === "thread/realtime/start") return { result: {} };
    throw new Error(`Unexpected native method ${method}`);
  });
  const channel = new NativeClientChannel({ events, request, respond: async () => {} });
  const starting = channel.request("thread/realtime/start", {
    threadId: "native-thread",
    voiceSessionId: "voice-resuming",
    sdp: "offer",
  });
  await vi.waitFor(() => expect(request).toHaveBeenCalledWith("thread/resume", expect.anything()));

  expect(
    await channel.request("codexhost/thread/collaboration-mode/select", {
      threadId: "native-thread",
      mode: "plan",
    }),
  ).toMatchObject({ error: { code: -32078, message: expect.stringContaining("voice call") } });
  expect(
    await channel.request("thread/realtime/start", {
      threadId: "native-thread",
      voiceSessionId: "voice-duplicate",
      sdp: "offer",
    }),
  ).toMatchObject({ error: { code: -32078 } });

  releaseResume({ result: { thread } });
  await vi.waitFor(() =>
    expect(request).toHaveBeenCalledWith("thread/realtime/start", expect.anything()),
  );
  channel.observeMessage({
    method: "thread/realtime/sdp",
    params: { threadId: "native-thread", sdp: "answer" },
  });
  await expect(starting).resolves.toEqual({ result: { sdp: "answer" } });
});

it("preserves skipped async questions across thread/reverted and releases claim on -32078 busy rejection", async () => {
  const { channel, request } = snapshotChannel();
  await channel.request("codexhost/thread/inspect", { threadId: "native-thread" });

  const questionItem = {
    type: "agentMessage",
    id: "msg-skip-keep",
    delivery: "async",
    questions: [{ title: "Keep skipped?" }],
  };
  channel.observeMessage({
    method: "item/completed",
    params: { threadId: "native-thread", turnId: "turn-1", item: questionItem },
  });
  const skippedInteraction = channel.interactions("native-thread")[0];
  if (!skippedInteraction || skippedInteraction.interaction.type !== "question")
    throw new Error("Missing skipped interaction");
  const skippedQuestionId = skippedInteraction.interaction.questions[0]?.id;
  if (!skippedQuestionId) throw new Error("Missing skipped question ID");

  expect(
    await channel.respond(skippedInteraction.requestId, "native-thread", {
      answers: { [skippedQuestionId]: { answers: [] } },
    }),
  ).toBe(true);
  expect(channel.interactions("native-thread")).toEqual([]);

  const answerableItem = {
    type: "agentMessage",
    id: "msg-busy-claim",
    delivery: "async",
    questions: [{ title: "Retry after revert?" }],
  };
  channel.observeMessage({
    method: "item/completed",
    params: { threadId: "native-thread", turnId: "turn-1", item: answerableItem },
  });
  const busyInteraction = channel.interactions("native-thread")[0];
  if (!busyInteraction || busyInteraction.interaction.type !== "question")
    throw new Error("Missing answerable interaction");
  const busyQuestionId = busyInteraction.interaction.questions[0]?.id;
  if (!busyQuestionId) throw new Error("Missing answerable question ID");

  const revertedTurnItem = {
    type: "agentMessage",
    id: "msg-reverted-turn",
    delivery: "async",
    questions: [{ title: "Drop on revert?" }],
  };
  channel.observeMessage({
    method: "item/completed",
    params: { threadId: "native-thread", turnId: "turn-2", item: revertedTurnItem },
  });
  expect(channel.interactions("native-thread")).toHaveLength(2);

  let releaseRevert!: (reply: NativeClientReply) => void;
  request.mockResolvedValueOnce({ result: { thread: { ...thread, status: { type: "idle" } } } });
  request.mockResolvedValueOnce({ result: { data: [], nextCursor: null } });
  request.mockResolvedValueOnce({
    result: { data: [{ id: "turn-2", status: "completed", items: [] }], nextCursor: null },
  });
  request.mockImplementationOnce(
    () =>
      new Promise<NativeClientReply>((resolve) => {
        releaseRevert = resolve;
      }),
  );

  const pendingRevert = channel.request("thread/revert", {
    threadId: "native-thread",
    beforeTurnId: "turn-2",
  });
  await vi.waitFor(() =>
    expect(request).toHaveBeenLastCalledWith("thread/revert", {
      threadId: "native-thread",
      beforeTurnId: "turn-2",
    }),
  );

  // Native thread/reverted notifications carry only threadId and arrive before RPC reply.
  channel.observeMessage({ method: "thread/reverted", params: { threadId: "native-thread" } });

  request.mockResolvedValueOnce({
    result: {
      data: [{ id: "turn-1", status: "completed", items: [questionItem, answerableItem] }],
      nextCursor: null,
    },
  });
  await expect(
    channel.respond(busyInteraction.requestId, "native-thread", {
      answers: { [busyQuestionId]: { answers: ["yes"] } },
    }),
  ).rejects.toThrow("Wait for Codex revert to finish before sending");

  releaseRevert({
    result: {
      thread: { id: "native-thread", turns: [] },
      turnsBackwardsCursor: null,
      itemsBackwardsCursor: null,
    },
  });
  await pendingRevert;

  // Before any snapshot refresh, turn-2's question is cleared while turn-1's pending question remains visible.
  expect(channel.interactions("native-thread").map((item) => item.requestId)).toEqual([
    busyInteraction.requestId,
  ]);

  // Turn 1 remains skipped even when snapshot re-observes its async question items.
  request.mockResolvedValueOnce({ result: { thread } });
  request.mockResolvedValueOnce({
    result: {
      data: [{ id: "turn-1", status: "completed", items: [questionItem, answerableItem] }],
      nextCursor: null,
    },
  });
  await channel.snapshot("native-thread", {});
  const remaining = channel.interactions("native-thread");
  expect(remaining).toHaveLength(1);
  expect(remaining[0]?.requestId).toBe(busyInteraction.requestId);

  request.mockResolvedValueOnce({
    result: {
      data: [{ id: "turn-1", status: "completed", items: [questionItem, answerableItem] }],
      nextCursor: null,
    },
  });
  request.mockResolvedValueOnce({ result: { turn: { id: "turn-3" } } });
  await expect(
    channel.respond(busyInteraction.requestId, "native-thread", {
      answers: { [busyQuestionId]: { answers: ["yes"] } },
    }),
  ).resolves.toBe(true);
});

function asyncQuestion(id: string) {
  return { id, type: "agentMessage", delivery: "async", questions: [{ title: id }] };
}

function revertChannel() {
  const { channel, request } = snapshotChannel();
  const revertLatest = (beforeTurnId: string) => {
    request
      .mockResolvedValueOnce({ result: { thread } })
      .mockResolvedValueOnce({ result: { data: [] } })
      .mockResolvedValueOnce({ result: { data: [{ id: beforeTurnId, status: "completed" }] } })
      .mockResolvedValueOnce({
        result: { thread, turnsBackwardsCursor: null, itemsBackwardsCursor: null },
      });
    return channel.request("thread/revert", { threadId: "native-thread", beforeTurnId });
  };
  return { channel, request, revertLatest };
}

it("restores an answered question outside the snapshot window, not one created in the reverted Turn", async () => {
  const { channel, request, revertLatest } = revertChannel();
  const threadId = "native-thread";
  const observe = (turnId: string, item: JsonObject) =>
    channel.observeMessage({ method: "item/completed", params: { threadId, turnId, item } });
  await channel.request("codexhost/thread/inspect", { threadId });
  observe("turn-1", asyncQuestion("older"));
  const original = channel.interactions(threadId);
  expect(original).toHaveLength(1);
  observe("turn-8", asyncQuestion("same-turn"));
  const answers = channel
    .interactions(threadId)
    .flatMap(({ interaction }) =>
      interaction.type === "question"
        ? interaction.questions.map(({ id }) => ({ questionItemId: id, answer: "yes" }))
        : [],
    );
  expect(answers).toHaveLength(2);
  observe("turn-8", {
    type: "userMessage",
    content: [
      {
        type: "text",
        text: `<send_user_message_question_reply>${JSON.stringify(answers)}</send_user_message_question_reply>`,
      },
    ],
  });
  expect(channel.interactions(threadId)).toEqual([]);

  await expect(revertLatest("turn-8")).resolves.toHaveProperty("result");
  expect(channel.interactions(threadId)).toEqual(original);
  request.mockResolvedValueOnce({ result: { thread } }).mockResolvedValueOnce({
    result: {
      data: Array.from({ length: 5 }, (_, i) => ({
        id: `turn-${7 - i}`,
        status: "completed",
        items: [],
      })),
    },
  });
  expect((await channel.snapshot(threadId, {})).interactions).toEqual(original);
});

it.each(["snapshot", "answer"])("does not replay a late %s page after revert", async (reader) => {
  const { channel, request, revertLatest } = revertChannel();
  const threadId = "native-thread";
  const item = asyncQuestion("removed");
  await channel.request("codexhost/thread/inspect", { threadId });
  channel.observeMessage({ method: "item/completed", params: { threadId, turnId: "last", item } });
  const card = channel.interactions(threadId)[0];
  if (!card || card.interaction.type !== "question") throw new Error("Missing async question");
  const id = card.interaction.questions[0]?.id;
  if (!id) throw new Error("Missing async question ID");

  const started = Promise.withResolvers<void>();
  const page = Promise.withResolvers<NativeClientReply>();
  if (reader === "snapshot") request.mockResolvedValueOnce({ result: { thread } });
  request.mockImplementationOnce((method) => {
    expect(method).toBe("thread/turns/list");
    started.resolve();
    return page.promise;
  });
  const read =
    reader === "snapshot"
      ? channel.snapshot(threadId, {}).then((snapshot) => expect(snapshot.interactions).toEqual([]))
      : expect(
          channel.respond(card.requestId, threadId, { answers: { [id]: { answers: ["yes"] } } }),
        ).rejects.toMatchObject({ code: -32078 });
  await started.promise;
  await expect(revertLatest("last")).resolves.toHaveProperty("result");
  page.resolve({ result: { data: [{ id: "last", status: "completed", items: [item] }] } });
  await read;
  expect(channel.interactions(threadId)).toEqual([]);
});

it("preserves effectiveThinkingOptionId across partial same-model updates and readOnly unloaded snapshots", async () => {
  const { channel } = snapshotChannel();
  expect((await channel.snapshot("native-thread", {})).configuration).toMatchObject({
    effectiveModel: { id: "gpt-5.4" },
    effectiveThinkingOptionId: "high",
  });

  // Partial same-model thread/settings/updated omitting effort must keep the confirmed effort.
  channel.observeMessage({
    method: "thread/settings/updated",
    params: {
      threadId: "native-thread",
      threadSettings: {
        model: "gpt-5.4",
        serviceTier: "priority",
      },
    },
  });
  expect((await channel.snapshot("native-thread", {})).configuration).toMatchObject({
    effectiveModel: { id: "gpt-5.4", serviceTier: "priority" },
    effectiveThinkingOptionId: "high",
  });

  // Unloading followed by a readOnly snapshot must keep the last confirmed thinking option instead of wiping it.
  channel.observeMessage({
    method: "thread/status/changed",
    params: { threadId: "native-thread", status: { type: "notLoaded" } },
  });
  expect(
    (await channel.snapshot("native-thread", {}, { readOnly: true })).configuration,
  ).toMatchObject({
    effectiveModel: { id: "gpt-5.4", serviceTier: "priority" },
    effectiveThinkingOptionId: "high",
  });
});

it("does not write reasoning_effort: null when switching collaborationMode on a persisted rollout with unconfirmed effort", async () => {
  const issued: JsonObject[] = [];
  const channel = new NativeClientChannel({
    events: new ClientChannelEvents(),
    respond: async () => {},
    async request(method, params): Promise<NativeClientReply> {
      if (method === "thread/resume") {
        // Persisted rollout exists, but resume reply omits reasoningEffort.
        return { result: { thread, model: "gpt-5.4" } };
      }
      if (method === "thread/read") return { result: { thread } };
      if (method === "thread/queue/list") return { result: { data: [] } };
      if (method === "thread/settings/update") {
        issued.push(params);
        queueMicrotask(() => {
          channel.observeMessage({
            method: "thread/settings/updated",
            params: {
              threadId: thread.id,
              threadSettings: {
                model: "gpt-5.4",
                effort: "high",
                collaborationMode: {
                  mode: "plan",
                  settings: { model: "gpt-5.4", reasoning_effort: "high" },
                },
              },
            },
          });
        });
        return { result: {} };
      }
      return { error: { code: -32601, message: `Unexpected ${method}` } };
    },
  });

  expect(
    await channel.request("codexhost/thread/collaboration-mode/select", {
      threadId: thread.id,
      mode: "plan",
    }),
  ).toEqual({ result: { mode: "plan" } });
  expect(issued).toHaveLength(1);
  const collabSettings = (
    issued[0]?.collaborationMode as { settings: Record<string, unknown> } | undefined
  )?.settings;
  expect(collabSettings).toEqual({
    model: "gpt-5.4",
    developer_instructions: null,
  });
  expect(Object.hasOwn(collabSettings ?? {}, "reasoning_effort")).toBe(false);
});

function firstHistoryChannel(pages: Array<NativeClientReply | "hang">) {
  const { channel, request } = snapshotChannel();
  const implementation = request.getMockImplementation();
  if (!implementation) throw new Error("Missing native fixture");
  let listed = 0;
  request.mockImplementation(async (method) => {
    if (method !== "thread/turns/list") return implementation(method);
    const page = pages[Math.min(listed++, pages.length - 1)];
    return page === "hang" ? new Promise<NativeClientReply>(() => {}) : page;
  });
  const lists = () =>
    request.mock.calls.filter(([method]) => method === "thread/turns/list").length;
  const read = (nativeFirstHistory: "new" | "turnSeen") =>
    channel.snapshot("native-thread", { acknowledgeHistory: true, nativeFirstHistory });
  return { channel, lists, read };
}

const openedTurn = {
  id: "first-turn",
  status: "completed",
  items: [{ id: "user-1", type: "userMessage", content: [] }],
};
const emptyPage: NativeClientReply = { result: { data: [], nextCursor: null } };
const notMaterialized: NativeClientReply = {
  error: {
    code: -32600,
    message: `thread ${thread.id} is not materialized yet; thread/turns/list is unavailable before first user message`,
  },
};
const ephemeralTurnsUnsupportedError = {
  code: -32600,
  message: "ephemeral threads do not support thread/turns/list",
};

it.each([
  ["turnSeen", "a legal empty page", emptyPage],
  ["turnSeen", "the not-materialized error", notMaterialized],
  ["turnSeen", "the ephemeral-unsupported error", { error: ephemeralTurnsUnsupportedError }],
  [
    "new",
    "a running Turn without items",
    {
      result: { data: [{ id: "first-turn", status: "inProgress", items: [] }], nextCursor: null },
    },
  ],
  [
    "new",
    "pagination unsupported without a started-Thread record",
    { error: listTurnsUnsupportedError },
  ],
] as const)("rereads the first page for %s while it is %s", async (mode, _case, pending) => {
  const { lists, read } = firstHistoryChannel([
    pending,
    pending,
    { result: { data: [openedTurn], nextCursor: null } },
  ]);
  expect((await read(mode)).turnsPage.data).toEqual([openedTurn]);
  expect(lists()).toBe(3);
});

it("treats an empty page or an unmaterialized-history error before the first send as final", async () => {
  for (const page of [emptyPage, notMaterialized, { error: ephemeralTurnsUnsupportedError }]) {
    const { lists, read } = firstHistoryChannel([page]);
    expect((await read("new")).turnsPage).toEqual({ data: [], nextCursor: null });
    expect(lists()).toBe(1);
  }
});

it("waits past the short empty-rollout window when first-turn history materializes during cold start", async () => {
  vi.useFakeTimers();
  try {
    const { channel, request } = snapshotChannel();
    const implementation = request.getMockImplementation();
    if (!implementation) throw new Error("Missing native fixture");
    const started = performance.now();
    request.mockImplementation(async (method) => {
      if (method !== "thread/turns/list") return implementation(method);
      if (performance.now() - started < 2_000) return emptyPage;
      return { result: { data: [openedTurn], nextCursor: null } };
    });

    const pending = channel.snapshot("native-thread", {
      acknowledgeHistory: true,
      nativeFirstHistory: "turnSeen",
    });
    await vi.advanceTimersByTimeAsync(2_500);
    expect((await pending).turnsPage.data).toEqual([openedTurn]);
    const listCalls = request.mock.calls.filter(
      ([method]) => method === "thread/turns/list",
    ).length;
    expect(listCalls).toBe(8);
  } finally {
    vi.useRealTimers();
  }
});

it("ends a persistent opening page with a read error at the shared deadline, never an empty page", async () => {
  vi.useFakeTimers();
  try {
    const empty = firstHistoryChannel([emptyPage]);
    const emptyRead = empty.read("turnSeen");
    const emptyExpect = expect(emptyRead).rejects.toMatchObject({
      message: "First-turn history is not ready yet",
    });
    await vi.advanceTimersByTimeAsync(FIRST_HISTORY_DEADLINE_MS);
    await emptyExpect;
    expect(empty.lists()).toBe(23);

    const unsupported = firstHistoryChannel([{ error: listTurnsUnsupportedError }]);
    const unsupportedRead = unsupported.read("new");
    const unsupportedExpect =
      expect(unsupportedRead).rejects.toMatchObject(listTurnsUnsupportedError);
    await vi.advanceTimersByTimeAsync(FIRST_HISTORY_DEADLINE_MS);
    await unsupportedExpect;
    expect(unsupported.lists()).toBe(23);

    const ephemeral = firstHistoryChannel([{ error: ephemeralTurnsUnsupportedError }]);
    const ephemeralRead = ephemeral.read("turnSeen");
    const ephemeralExpect = expect(ephemeralRead).rejects.toMatchObject(
      ephemeralTurnsUnsupportedError,
    );
    await vi.advanceTimersByTimeAsync(FIRST_HISTORY_DEADLINE_MS);
    await ephemeralExpect;
    expect(ephemeral.lists()).toBe(23);
  } finally {
    vi.useRealTimers();
  }
});

it("gives up at the shared deadline without waiting for a stuck retry or publishing it", async () => {
  vi.useFakeTimers();
  try {
    const { lists, read } = firstHistoryChannel([emptyPage, "hang"]);
    const started = performance.now();
    let settled = false;
    const pending = read("turnSeen").finally(() => {
      settled = true;
    });
    const rejected = expect(pending).rejects.toMatchObject({
      message: "First-turn history is not ready yet",
    });
    await vi.advanceTimersByTimeAsync(FIRST_HISTORY_DEADLINE_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(performance.now() - started).toBe(FIRST_HISTORY_DEADLINE_MS);
    expect(lists()).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

it("shares one deadline across thread/read and thread/turns/list retries in a first-turn snapshot", async () => {
  vi.useFakeTimers();
  try {
    const { channel, request } = snapshotChannel();
    const implementation = request.getMockImplementation();
    if (!implementation) throw new Error("Missing native fixture");
    const started = performance.now();
    request.mockImplementation(async (method) => {
      if (method === "thread/read" && performance.now() - started < 6_000) {
        return { error: emptyRolloutError };
      }
      if (method === "thread/turns/list") return emptyPage;
      return implementation(method);
    });

    const pending = channel.snapshot("native-thread", {
      acknowledgeHistory: true,
      nativeFirstHistory: "turnSeen",
    });
    const rejected = expect(pending).rejects.toMatchObject({
      message: "First-turn history is not ready yet",
    });
    await vi.advanceTimersByTimeAsync(FIRST_HISTORY_DEADLINE_MS);
    await rejected;
    expect(performance.now() - started).toBeLessThanOrEqual(FIRST_HISTORY_DEADLINE_MS);
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  [{ result: { nextCursor: null } }, "a missing data array"],
  [{ result: { data: [], nextCursor: "older" } }, "an empty page with a next cursor"],
] as const)("rejects %s instead of substituting an empty page", async (page) => {
  const { read } = firstHistoryChannel([page]);
  await expect(read("new")).rejects.toMatchObject({
    message: "Native Codex returned an invalid Turn page",
  });
});

it("ignores the hint without acknowledged history", async () => {
  const { channel, lists } = firstHistoryChannel([emptyPage]);
  await channel.snapshot("native-thread", { nativeFirstHistory: "turnSeen" });
  expect(lists()).toBe(1);
});

it("suppresses client events for ephemeral native threads and clears tracking on unload", () => {
  const { channel, events } = snapshotChannel();
  const observed: Array<{ threadId: string; method: string }> = [];
  events.subscribe((event) => {
    if (event.type === "changed") observed.push({ threadId: event.threadId, method: event.method });
  });

  channel.observeMessage({
    method: "thread/started",
    params: { thread: { ...thread, id: "eph-1", ephemeral: true } },
  });
  channel.observeMessage({
    method: "turn/started",
    params: { threadId: "eph-1", turn: { id: "turn-eph" } },
  });
  channel.observeMessage({
    method: "thread/status/changed",
    params: { threadId: "eph-1", status: { type: "active" } },
  });
  channel.observeMessage({
    method: "turn/completed",
    params: { threadId: "eph-1", turn: { id: "turn-eph", status: "completed" } },
  });
  channel.observeMessage({ method: "thread/closed", params: { threadId: "eph-1" } });

  channel.observeMessage({
    method: "thread/started",
    params: { thread: { ...thread, id: "eph-2", ephemeral: true } },
  });
  channel.observeMessage({
    method: "thread/status/changed",
    params: { threadId: "eph-2", status: { type: "notLoaded" } },
  });

  channel.observeMessage({
    method: "thread/started",
    params: { thread: { ...thread, id: "regular-1", ephemeral: false } },
  });
  expect(observed).toEqual([{ threadId: "regular-1", method: "thread/started" }]);

  observed.length = 0;
  channel.resetGeneration();
  expect(observed).toEqual([{ threadId: "regular-1", method: "thread/status/changed" }]);
});

it("handles ephemeral threads in snapshot without failing on unsupported turns/queue RPCs, while preserving genuine errors", async () => {
  const ephemeralThread: JsonObject = { ...thread, id: "eph-cold", ephemeral: true };
  const ephemeralTurnsError = {
    code: -32600,
    message: "ephemeral threads do not support thread/turns/list",
  };
  const ephemeralQueueError = (id: string) => ({
    code: -32600,
    message: `ephemeral thread does not support queued submissions: ${id}`,
  });

  // Cold readOnly snapshot where thread/read and thread/turns/list race in parallel.
  const coldCalls: string[] = [];
  const coldChannel = new NativeClientChannel({
    events: new ClientChannelEvents(),
    respond: async () => undefined,
    async request(method): Promise<NativeClientReply> {
      coldCalls.push(method);
      if (method === "thread/read") {
        await new Promise((resolve) => setTimeout(resolve, 0));
        return { result: { thread: ephemeralThread } };
      }
      if (method === "thread/turns/list") return { error: ephemeralTurnsError };
      throw new Error(`Unexpected native method ${method}`);
    },
  });
  const firstCold = await coldChannel.snapshot(
    "eph-cold",
    { truncateToolOutput: true },
    { readOnly: true },
  );
  expect(firstCold.thread.ephemeral).toBe(true);
  expect(firstCold.turnsPage).toEqual({ data: [], nextCursor: null });

  // Once learned as ephemeral, subsequent snapshots skip thread/turns/list altogether.
  coldCalls.length = 0;
  const secondCold = await coldChannel.snapshot(
    "eph-cold",
    { truncateToolOutput: true },
    { readOnly: true },
  );
  expect(secondCold.turnsPage).toEqual({ data: [], nextCursor: null });
  expect(coldCalls).toEqual(["thread/read"]);

  // Non-readOnly snapshot with includeQueue learns ephemeral from thread/resume and skips turns + queue.
  const liveCalls: string[] = [];
  const liveThread: JsonObject = { ...thread, id: "eph-live", ephemeral: true };
  const liveChannel = new NativeClientChannel({
    events: new ClientChannelEvents(),
    respond: async () => undefined,
    async request(method): Promise<NativeClientReply> {
      liveCalls.push(method);
      if (method === "thread/resume") return { result: { thread: liveThread, model: "gpt-5.4" } };
      if (method === "thread/read") return { result: { thread: liveThread } };
      throw new Error(`Unexpected native method ${method}`);
    },
  });
  const liveSnapshot = await liveChannel.snapshot("eph-live", {}, { includeQueue: true });
  expect(liveSnapshot.turnsPage).toEqual({ data: [], nextCursor: null });
  expect(liveSnapshot.queue).toEqual({ items: [], pausedReason: null });
  expect(liveCalls).toEqual(["thread/resume", "thread/read"]);

  // Parallel race on an already-resumed ephemeral thread tolerates exact ephemeral turns & queue errors.
  const raceThread: JsonObject = { ...thread, id: "eph-race", ephemeral: true };
  const raceChannel = new NativeClientChannel({
    events: new ClientChannelEvents(),
    respond: async () => undefined,
    async request(method): Promise<NativeClientReply> {
      if (method === "thread/resume") {
        // Simulate resume without ephemeral flag so thread/read discovers it in parallel.
        return { result: { thread: { ...thread, id: "eph-race" }, model: "gpt-5.4" } };
      }
      if (method === "thread/read") {
        await new Promise((resolve) => setTimeout(resolve, 0));
        return { result: { thread: raceThread } };
      }
      if (method === "thread/turns/list") return { error: ephemeralTurnsError };
      if (method === "thread/queue/list") return { error: ephemeralQueueError("eph-race") };
      throw new Error(`Unexpected native method ${method}`);
    },
  });
  const raceSnapshot = await raceChannel.snapshot("eph-race", {}, { includeQueue: true });
  expect(raceSnapshot.turnsPage).toEqual({ data: [], nextCursor: null });
  expect(raceSnapshot.queue).toEqual({ items: [], pausedReason: null });

  // Genuine errors on ephemeral threads and unexpected ephemeral errors on persistent threads must still reject.
  const persistentErrChannel = new NativeClientChannel({
    events: new ClientChannelEvents(),
    respond: async () => undefined,
    async request(method): Promise<NativeClientReply> {
      if (method === "thread/resume") return { result: { thread, model: "gpt-5.4" } };
      if (method === "thread/read") return { result: { thread: { ...thread, ephemeral: false } } };
      if (method === "thread/turns/list") return { error: ephemeralTurnsError };
      throw new Error(`Unexpected native method ${method}`);
    },
  });
  await expect(
    persistentErrChannel.snapshot("native-thread", {}, { readOnly: true }),
  ).rejects.toMatchObject(ephemeralTurnsError);
  vi.useFakeTimers();
  try {
    const pending = persistentErrChannel.snapshot("native-thread", {
      acknowledgeHistory: true,
      nativeFirstHistory: "turnSeen",
    });
    const rejected = expect(pending).rejects.toMatchObject(ephemeralTurnsError);
    await vi.advanceTimersByTimeAsync(FIRST_HISTORY_DEADLINE_MS);
    await rejected;
  } finally {
    vi.useRealTimers();
  }

  const ephemeralInternalErrChannel = new NativeClientChannel({
    events: new ClientChannelEvents(),
    respond: async () => undefined,
    async request(method): Promise<NativeClientReply> {
      if (method === "thread/read") {
        await new Promise((resolve) => setTimeout(resolve, 0));
        return { result: { thread: ephemeralThread } };
      }
      if (method === "thread/turns/list") {
        return { error: { code: -32603, message: "internal storage error" } };
      }
      throw new Error(`Unexpected native method ${method}`);
    },
  });
  await expect(
    ephemeralInternalErrChannel.snapshot("eph-cold", {}, { readOnly: true }),
  ).rejects.toMatchObject({ code: -32603, message: "internal storage error" });
});

it.each([
  ["thread/closed", { method: "thread/closed", params: { threadId: "eph-cleanup" } }],
  [
    "notLoaded",
    {
      method: "thread/status/changed",
      params: { threadId: "eph-cleanup", status: { type: "notLoaded" } },
    },
  ],
  ["thread/deleted", { method: "thread/deleted", params: { threadId: "eph-cleanup" } }],
] as const)(
  "clears loaded state when an ephemeral thread terminates via %s without emitting client events",
  async (_label, closeNotification) => {
    const events = new ClientChannelEvents();
    const observed: Array<{ threadId: string; method: string }> = [];
    events.subscribe((event) => {
      if (event.type === "changed")
        observed.push({ threadId: event.threadId, method: event.method });
    });
    const ephemeralThread: JsonObject = { ...thread, id: "eph-cleanup", ephemeral: true };
    const calls: string[] = [];
    const channel = new NativeClientChannel({
      events,
      respond: async () => undefined,
      async request(method): Promise<NativeClientReply> {
        calls.push(method);
        if (method === "thread/start" || method === "thread/resume") {
          return {
            result: {
              thread: ephemeralThread,
              model: "gpt-5.4",
              reasoningEffort: "high",
            },
          };
        }
        if (method === "thread/read") return { result: { thread: ephemeralThread } };
        if (method === "thread/turns/list") return { error: listTurnsUnsupportedError };
        throw new Error(`Unexpected native method ${method}`);
      },
    });

    await channel.request("thread/start", { ephemeral: true });
    // Before close, configuration is cached and snapshot skips thread/resume because it is loaded.
    calls.length = 0;
    const loaded = await channel.snapshot("eph-cleanup", {});
    expect(loaded.configuration).toMatchObject({
      effectiveModel: { id: "gpt-5.4" },
      effectiveThinkingOptionId: "high",
      codexCollaborationMode: "default",
    });
    expect(calls).toEqual(["thread/read"]);

    // Close / unload / delete must clear all loaded state while suppressing client events.
    observed.length = 0;
    channel.observeMessage(closeNotification);
    expect(observed).toEqual([]);

    // Confirmed configuration (including readOnly fallback) and collaboration mode are gone.
    const afterCloseReadOnly = await channel.snapshot("eph-cleanup", {}, { readOnly: true });
    expect(afterCloseReadOnly.configuration).toEqual({});

    // Started-thread retry tracking is gone (no list_turns retry burst).
    calls.length = 0;
    await expect(
      channel.request("thread/turns/list", { threadId: "eph-cleanup" }),
    ).resolves.toEqual({ error: listTurnsUnsupportedError });
    expect(calls).toEqual(["thread/turns/list"]);

    // Resumed-thread tracking is gone (non-readOnly snapshot must resume again).
    calls.length = 0;
    await channel.snapshot("eph-cleanup", {});
    expect(calls[0]).toBe("thread/resume");
  },
);

it("projects native plan notifications only for the current turn and loaded thread", async () => {
  const { channel } = firstHistoryChannel([
    { result: { data: [{ ...openedTurn, status: "inProgress" }], nextCursor: null } },
    { result: { data: [openedTurn], nextCursor: null } },
  ]);
  const read = async () => (await channel.snapshot(thread.id, {})).turnPlan;
  const turnId = openedTurn.id;
  const update = (status: string) => {
    const plan = [{ step: "Build", status }];
    channel.observeMessage({
      method: "turn/plan/updated",
      params: { threadId: thread.id, turnId, plan },
    });
    return { turnId, plan };
  };
  const live = update("inProgress");
  expect(await read()).toEqual(live);
  const done = update("completed");
  update("invalid");
  expect(await read()).toEqual(done);
  channel.observeMessage({
    method: "turn/started",
    params: { threadId: thread.id, turn: { id: "next" } },
  });
  update("pending");
  expect(await read()).toBeUndefined();
});
