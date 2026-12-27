import { createInterface } from "node:readline";
import { describe, expect, it, vi } from "vitest";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import type { JsonObject } from "@codexhost/protocol-core";
import {
  clientChannelEventSchema,
  harnessIdSchema,
  type ClientChannelEvent,
} from "@codexhost/shared-contracts";
import { routeDelegationRequest } from "../src/delegation-control-server.js";
import { DelegationControlRegistry } from "../src/delegation-control-registry.js";
import {
  attachCallerAuthContext,
  type DelegationControlApi,
  type DelegationThreadSnapshot,
} from "../src/delegation-types.js";
import { DelegationWatchService } from "../src/delegation-watch.js";
import {
  bindOfficialThread,
  createFixture,
  messageParams,
  method,
  readJsonLine,
  startExternalThread,
  startPiThread,
  startPiTurn,
  stopFixture,
  threadStatus,
  turnEvent,
  writeRequest,
} from "./app-server-host-fixture.js";

describe("watch delivery on Host idle events", () => {
  it.each(["Thread", "Subagent"])("nudges watch before polling on %s idle", async (target) => {
    const registry = new DelegationControlRegistry();
    const adapter = Object.assign(new FakeHarnessAdapter(harnessIdSchema.parse("pi")), {
      subagents: { readSnapshot: async () => ({ ok: true as const, value: { turns: [] } }) },
    });
    const fixture = createFixture({
      externalAdapters: new Map([["pi", adapter]]),
      onDelegationApi: (registration) => registry.register(registration),
    });
    try {
      const parentId = await startPiThread(fixture);
      const turnId = await startPiTurn(fixture, parentId);
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
      const session = adapter.sessions[0];
      if (!session) throw new Error("Missing external session");
      let watchedId = parentId;
      if (target === "Subagent") {
        session.startSubagentDelegation({
          subagentId: "child",
          nativeSubagentId: "native-child",
          description: "Child task",
          background: false,
          status: "running",
        });
        const started = await fixture.collector.waitFor(
          (message) =>
            method(message, "thread/started") &&
            (messageParams(message).thread as JsonObject | undefined)?.parentThreadId === parentId,
        );
        watchedId = (messageParams(started).thread as JsonObject).id as string;
      }
      const notifyId = await startExternalThread(fixture, "codexhost/pi-native", 3);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await expect(
        registry.watch({ threadId: watchedId, notifyThreadId: notifyId, timeoutMs: 60_000 }),
      ).resolves.toMatchObject({ state: "watching", status: "running" });

      const messages = fixture.collector.messages;
      const afterRegistration = messages.length;
      const completions: ClientChannelEvent[] = [];
      fixture.host.clientEvents.subscribe((event) => {
        if (
          event.type === "changed" &&
          ["turn/completed", "codexhost/turn/notification"].includes(event.method)
        )
          completions.push(clientChannelEventSchema.parse(event));
      });
      if (target === "Subagent") {
        // Keep the parent Turn running: only the Subagent becomes idle.
        session.emitSubagentState("native-child", "completed");
      } else {
        session.succeedTurn();
      }
      // waitFor advances the fake clock, but not far enough to reach the 2s poll.
      await vi.waitFor(() => {
        const updates = messages.slice(afterRegistration);
        expect(updates.some((message) => threadStatus(message, watchedId, "idle"))).toBe(true);
        expect(
          updates.find(
            (message) =>
              method(message, "item/started") &&
              messageParams(message).threadId === notifyId &&
              (messageParams(message).item as JsonObject | undefined)?.type === "userMessage",
          ),
        ).toMatchObject({
          params: {
            item: {
              content: [{ text: expect.stringContaining(`(thread://${watchedId}): completed`) }],
            },
          },
        });
      });
      if (target === "Thread") {
        expect(completions).toContainEqual(
          expect.objectContaining({
            threadId: watchedId,
            completedTurn: { id: turnId, status: "completed" },
            delegationNotificationSuppressed: true,
          }),
        );
      } else {
        // The subagent can receive a watch registration but cannot accept a new Turn.
        await registry.watch({ threadId: parentId, notifyThreadId: watchedId, timeoutMs: 60_000 });
        session.failTurn({ code: "nativeFailure", message: "Task failed", retryable: false });
        await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
        await vi.advanceTimersByTimeAsync(15_001);
        await vi.waitFor(async () =>
          expect((await registry.watches()).watches).toContainEqual(
            expect.objectContaining({
              threadId: parentId,
              state: "undeliverable",
              reason: "Thread is read-only",
            }),
          ),
        );
        expect(
          completions.filter((e) => e.type === "changed" && e.threadId === parentId),
        ).toMatchObject([
          { method: "turn/completed", delegationNotificationSuppressed: true },
          {
            method: "codexhost/turn/notification",
            completedTurn: { id: turnId, status: "failed" },
          },
        ]);
      }
    } finally {
      registry.close();
      vi.useRealTimers();
      await stopFixture(fixture);
    }
  });
});

it("delegates and watches from an auto-started native queue after provisional history", async () => {
  const registry = new DelegationControlRegistry();
  const fixture = createFixture({ onDelegationApi: (api) => registry.register(api) });
  const threadId = "native-parent";
  const turn = { id: "queued-turn", status: "inProgress", items: [] };
  let started = false;
  const lines = createInterface({ input: fixture.official.stdin });
  lines.on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    if (method !== "thread/read") return;
    const turns = started ? [turn] : [{ ...turn, status: "interrupted", completedAt: null }];
    const thread = {
      id: threadId,
      cwd: "/synthetic",
      status: { type: started ? "active" : "idle" },
      turns: params.includeTurns ? turns : [],
    };
    writeRequest(fixture.official.stdout, { id, result: { thread } });
  });
  try {
    await fixture.ready;
    // Codex can consume the queue without a start RPC on this connection.
    writeRequest(fixture.desktopInput, {
      id: 1,
      method: "thread/read",
      params: { threadId, includeTurns: true },
    });
    await fixture.collector.waitFor((message) => message.id === 1);
    started = true;
    writeRequest(fixture.official.stdout, { method: "turn/started", params: { threadId, turn } });
    await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", turn.id));

    const result = await routeDelegationRequest(
      { api: registry, watchApi: registry },
      "/v1/delegate/start",
      { parentThreadId: threadId, harnessId: "pi", task: "child", watchTimeoutMs: 60000 },
      { kind: "agent" },
    );
    const [child] = await fixture.mappingStore.listDelegations();
    expect(child?.parentHostThreadId).toBe(threadId);
    expect(result).toMatchObject({
      threadId: child?.childHostThreadId,
      status: "running",
      watch: { state: "watching", threadId: child?.childHostThreadId, notifyThreadId: threadId },
    });
    expect(registry.groups?.activeNativeThreadIds()).toContain(threadId);
  } finally {
    registry.close();
    lines.close();
    await stopFixture(fixture);
  }
});

it("reads native history once per observation of a missing pinned Turn", async () => {
  const registry = new DelegationControlRegistry({
    watchOptions: { pollIntervalMs: 60000 },
    clientEvents: { append: async () => [] },
  });
  const fixture = createFixture({
    onDelegationApi: (registration) => registry.register(registration),
  });
  await bindOfficialThread(fixture, "native-child");
  let reads = 0;
  const turns = Array.from({ length: 300 }, (_, i) => ({
    id: "t" + i,
    status: "completed",
    items: [],
  }));
  const lines = createInterface({ input: fixture.official.stdin });
  lines.on("line", (line) => {
    const req = JSON.parse(line);
    if (req.method !== "thread/read") return;
    if (req.params.threadId === "native-child" && req.params.includeTurns) reads++;
    fixture.official.stdout.write(
      JSON.stringify({
        id: req.id,
        result: { thread: { id: req.params.threadId, status: { type: "idle" }, turns } },
      }) + "\n",
    );
  });
  try {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const auth = { kind: "external-client" as const, client: "lead" };
    const registered = await registry.watchAll(
      attachCallerAuthContext(
        {
          notifyThreadId: "client:lead",
          members: [{ threadId: "native-child", turnId: "missing" }],
        },
        auth,
      ),
    );
    expect(registered.members[0]?.state).toBe("pending");
    expect(reads).toBe(2); // One preflight and one post-publication observation.
    await vi.advanceTimersByTimeAsync(60000);
    expect(reads).toBe(3);
    turns[20] = { id: "missing", status: "completed", items: [] };
    await vi.advanceTimersByTimeAsync(60001);
    await vi.waitFor(async () =>
      expect(
        await registry.getWatchSetSnapshot(attachCallerAuthContext(registered, auth)),
      ).toMatchObject({ reason: "allCompleted" }),
    );
    expect(reads).toBe(4);
  } finally {
    registry.close();
    lines.close();
    vi.useRealTimers();
    await stopFixture(fixture);
  }
});

async function watchFixture(delivery: "watch" | "mailbox" = "watch") {
  let api: DelegationControlApi | undefined;
  const fixture = createFixture({
    onDelegationApi: (registration) => {
      api = registration;
      return undefined;
    },
  });
  await fixture.ready;
  if (!api) throw new Error("Delegation API was not registered");
  await bindOfficialThread(fixture, "native-parent");
  const send = vi.spyOn(api, "send");
  let status: "running" | "completed" = "running";
  const service = new DelegationWatchService(
    {
      // Only observation is synthetic. Notification delivery uses the real Host API.
      read: async ({ threadId }): Promise<DelegationThreadSnapshot> => ({
        threadId,
        harnessId: "codex",
        status: threadId === "child" ? status : "completed",
        turn: { turnId: `${threadId}-turn`, status },
        progress: [],
        result: { availability: "pending" },
      }),
      send: (input) => send(input),
    },
    { pollIntervalMs: 10 },
  );
  if (delivery === "watch") {
    await service.watch({ threadId: "child", notifyThreadId: "native-parent", timeoutMs: 60_000 });
  } else {
    const queued = service.mail({ threadId: "native-parent", message: "queued message" });
    const read = await readJsonLine(fixture.official.stdin);
    fixture.official.stdout.write(
      `${JSON.stringify({
        id: read.id,
        result: { thread: { id: "native-parent", status: { type: "active" }, turns: [] } },
      })}\n`,
    );
    const turns = await readJsonLine(fixture.official.stdin);
    expect(turns).toMatchObject({
      method: "thread/turns/list",
      params: {
        threadId: "native-parent",
        limit: 5,
        sortDirection: "desc",
        itemsView: "notLoaded",
      },
    });
    fixture.official.stdout.write(
      `${JSON.stringify({ id: turns.id, result: { data: [], nextCursor: null } })}\n`,
    );
    await expect(queued).resolves.toMatchObject({ delivery: "mailbox" });
  }
  status = "completed";
  const answer = (id: unknown, response: JsonObject) => {
    fixture.official.stdout.write(`${JSON.stringify({ id, ...response })}\n`);
  };
  const idle = {
    result: { thread: { id: "native-parent", status: { type: "idle" }, turns: [] } },
  };
  const readThenResume = async (readResponse: JsonObject = idle) => {
    const read = await readJsonLine(fixture.official.stdin);
    expect(read).toMatchObject({
      method: "thread/read",
      params: { threadId: "native-parent", includeTurns: false },
    });
    answer(read.id, readResponse);
    const resume = await readJsonLine(fixture.official.stdin);
    expect(resume).toMatchObject({
      method: "thread/resume",
      params: { threadId: "native-parent", excludeTurns: true },
    });
    return resume;
  };
  return { fixture, service, send, answer, idle, readThenResume };
}

describe("watch delivery through native Codex resume", () => {
  it.each(["watch", "mailbox"] as const)(
    "keeps a pending %s delivery while the recipient has a quota error",
    async (delivery) => {
      const value = await watchFixture(delivery);
      const quotaError = {
        result: {
          thread: {
            id: "native-parent",
            status: { type: "systemError" },
            turns: [
              {
                id: "quota-turn",
                status: "failed",
                error: { codexErrorInfo: "usageLimitExceeded" },
              },
            ],
          },
        },
      };
      try {
        const firstResume = await value.readThenResume(quotaError);
        value.answer(firstResume.id, quotaError);
        // A rejected automatic delivery must read again instead of starting a Turn.
        const secondResume = await value.readThenResume(quotaError);
        expect((await value.service.watches()).watches).toMatchObject([
          { state: "pendingDelivery" },
        ]);
        value.answer(secondResume.id, quotaError);
        const recoveredResume = await value.readThenResume();
        value.answer(recoveredResume.id, value.idle);
        const start = await readJsonLine(value.fixture.official.stdin);
        expect(start).toMatchObject({
          method: "turn/start",
          params: {
            threadId: "native-parent",
            input: [
              {
                type: "text",
                text: expect.stringContaining(
                  delivery === "watch" ? "(thread://child): completed" : "queued message",
                ),
              },
            ],
          },
        });
        value.answer(start.id, { result: { turn: { id: "delivered-turn" } } });
        await vi.waitFor(async () => expect((await value.service.watches()).watches).toEqual([]));
      } finally {
        value.service.close();
        await stopFixture(value.fixture);
      }
    },
  );

  it.each<{ label: string; response: JsonObject }>([
    { label: "rejected", response: { error: { code: -32603, message: "resume unavailable" } } },
    { label: "missing result", response: {} },
    {
      label: "wrong Thread",
      response: { result: { thread: { id: "other", status: { type: "idle" } } } },
    },
    {
      label: "not loaded",
      response: { result: { thread: { id: "native-parent", status: { type: "notLoaded" } } } },
    },
    {
      label: "busy",
      response: { result: { thread: { id: "native-parent", status: { type: "active" } } } },
    },
  ])("retries after a $label resume without starting a duplicate Turn", async ({ response }) => {
    const value = await watchFixture();
    try {
      const firstResume = await value.readThenResume();
      value.answer(firstResume.id, response);
      await vi.waitFor(async () =>
        expect((await value.service.watches()).watches).toMatchObject([
          { state: "pendingDelivery", outcome: "completed" },
        ]),
      );
      // The next request must be a new read, not a Turn start after the failed resume.
      const secondResume = await value.readThenResume();
      value.answer(secondResume.id, value.idle);
      const start = await readJsonLine(value.fixture.official.stdin);
      expect(start).toMatchObject({
        method: "turn/start",
        params: {
          threadId: "native-parent",
          input: [{ type: "text", text: expect.stringContaining("(thread://child): completed") }],
        },
      });
      value.answer(start.id, { result: { turn: { id: "notification-turn" } } });
      await vi.waitFor(async () => expect((await value.service.watches()).watches).toEqual([]));
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(value.send).toHaveBeenCalledTimes(2);
      expect(value.fixture.official.stdin.read()).toBeNull();
    } finally {
      value.service.close();
      await stopFixture(value.fixture);
    }
  });

  it("does not retry an unknown start result after a successful resume", async () => {
    const value = await watchFixture();
    try {
      const resume = await value.readThenResume();
      value.answer(resume.id, value.idle);
      const start = await readJsonLine(value.fixture.official.stdin);
      expect(start).toMatchObject({ method: "turn/start" });
      // No error, but no Turn identity either: acceptance cannot be determined.
      value.answer(start.id, { result: {} });
      await vi.waitFor(async () =>
        expect((await value.service.watches()).watches).toMatchObject([
          { state: "undeliverable", reason: expect.stringContaining("Delivery outcome unknown") },
        ]),
      );
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(value.send).toHaveBeenCalledOnce();
      expect(value.fixture.official.stdin.read()).toBeNull();
    } finally {
      value.service.close();
      await stopFixture(value.fixture);
    }
  });

  it("retries watch delivery when an external Harness rejects turn.start with sessionBusy", async () => {
    let api: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi: (registration) => {
        api = registration;
        return undefined;
      },
    });
    await fixture.ready;
    if (!api) throw new Error("Delegation API was not registered");
    const started = await api.start({
      harnessId: fixture.adapter.harnessId,
      parentThreadId: "client:test",
      cwd: process.cwd(),
      task: "parent task",
    });
    const session = fixture.adapter.sessions[0];
    if (!session) throw new Error("Missing external session");
    session.succeedTurn();
    const controlApi = api;
    await vi.waitFor(async () =>
      expect((await controlApi.read({ threadId: started.threadId, view: "result" })).status).toBe(
        "completed",
      ),
    );
    session.rejectNextTurn({
      code: "sessionBusy",
      message: "Antigravity Turn is already running",
      retryable: true,
    });

    let childStatus: "running" | "completed" = "running";
    const send = vi.spyOn(api, "send");
    const service = new DelegationWatchService(
      {
        read: async ({ threadId }): Promise<DelegationThreadSnapshot> => ({
          threadId,
          harnessId: fixture.adapter.harnessId,
          status: threadId === "child" ? childStatus : "completed",
          turn: { turnId: `${threadId}-turn`, status: childStatus },
          progress: [],
          result: { availability: "pending" },
        }),
        send: (input) => send(input),
      },
      { pollIntervalMs: 15 },
    );
    try {
      await service.watch({
        threadId: "child",
        notifyThreadId: started.threadId,
        timeoutMs: 60_000,
      });
      childStatus = "completed";
      await vi.waitFor(async () => expect((await service.watches()).watches).toEqual([]));
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      service.close();
      await stopFixture(fixture);
    }
  });

  it("probes active watched official Threads with includeTurns:false and only reads full history when terminal", async () => {
    const registry = new DelegationControlRegistry({
      clientEvents: { append: async () => undefined },
      watchOptions: { pollIntervalMs: 40 },
    });
    const fixture = createFixture({
      onDelegationApi: (api) => registry.register(api),
    });
    let active = true;
    const readParams: Array<{ threadId: string; includeTurns?: boolean }> = [];
    const lines = createInterface({ input: fixture.official.stdin });
    lines.on("line", (line) => {
      const req = JSON.parse(line);
      if (req.method !== "thread/read") return;
      readParams.push({
        threadId: String(req.params.threadId),
        includeTurns: req.params.includeTurns as boolean | undefined,
      });
      fixture.official.stdout.write(
        JSON.stringify({
          id: req.id,
          result: {
            thread: {
              id: req.params.threadId,
              status: active ? { type: "active", activeFlags: [] } : { type: "idle" },
              turns: req.params.includeTurns
                ? [{ id: "t-1", status: active ? "inProgress" : "completed", items: [] }]
                : [],
            },
          },
        }) + "\n",
      );
    });
    try {
      await fixture.ready;
      const auth = { kind: "external-client" as const, client: "lead" };
      await registry.watch(
        attachCallerAuthContext(
          { threadId: "official-child", notifyThreadId: "client:lead", timeoutMs: 60_000 },
          auth,
        ),
      );
      readParams.length = 0;
      // Wait for at least two active fallback probes: must use includeTurns:false only.
      await vi.waitFor(
        () => {
          const lightReads = readParams.filter(
            (p) => p.threadId === "official-child" && p.includeTurns === false,
          );
          expect(lightReads.length).toBeGreaterThanOrEqual(2);
        },
        { timeout: 1000 },
      );
      expect(
        readParams.filter((p) => p.threadId === "official-child" && p.includeTurns === true),
      ).toHaveLength(0);

      // Once terminal, the probe falls through to includeTurns:true to read the final outcome.
      active = false;
      await vi.waitFor(
        () => {
          const fullReads = readParams.filter(
            (p) => p.threadId === "official-child" && p.includeTurns === true,
          );
          expect(fullReads.length).toBeGreaterThanOrEqual(1);
        },
        { timeout: 1000 },
      );
    } finally {
      registry.close();
      lines.close();
      await stopFixture(fixture);
    }
  });

  it("recovers uncached async questions from Turn history on active official Threads and delivers needsInput", async () => {
    const deliveredEvents: Array<{ client: string; events: readonly unknown[] }> = [];
    const persistedWatches = [
      {
        id: "restored-async-q",
        threadId: "official-async-q",
        notifyThreadId: "client:lead",
        state: "watching" as const,
        registeredAt: new Date().toISOString(),
        timeoutMs: 60_000,
        deadline: Date.now() + 60_000,
      },
    ];
    const registry = new DelegationControlRegistry({
      clientEvents: {
        append: async (client, events) => {
          deliveredEvents.push({ client, events });
        },
      },
      watchOptions: {
        pollIntervalMs: 30,
        store: {
          adopt: async () => persistedWatches.map((w) => ({ ...w })),
          save: async () => undefined,
          remove: async () => undefined,
        },
      },
    });
    const fixture = createFixture({
      onDelegationApi: (api) => registry.register(api),
    });
    const asyncQuestionTurn = {
      id: "t-async-1",
      status: "inProgress",
      items: [
        {
          id: "item-async-q-1",
          type: "agentMessage",
          delivery: "async",
          questions: [{ title: "Approve deployment?", options: ["Yes", "No"] }],
        },
      ],
    };
    const lines = createInterface({ input: fixture.official.stdin });
    lines.on("line", (line) => {
      const req = JSON.parse(line);
      if (req.method !== "thread/read") return;
      fixture.official.stdout.write(
        JSON.stringify({
          id: req.id,
          result: {
            thread: {
              id: req.params.threadId,
              status: { type: "active", activeFlags: [] },
              updatedAt: 2000,
              turns: req.params.includeTurns ? [asyncQuestionTurn] : [],
            },
          },
        }) + "\n",
      );
    });
    try {
      await fixture.ready;
      await vi.waitFor(
        () => {
          expect(deliveredEvents.length).toBeGreaterThanOrEqual(1);
        },
        { timeout: 2000 },
      );
      expect(deliveredEvents[0]?.client).toBe("lead");
      expect(JSON.stringify(deliveredEvents[0]?.events)).toContain("needsInput");
    } finally {
      registry.close();
      lines.close();
      await stopFixture(fixture);
    }
  });

  it("reconciles Turn history when an active official Thread updates without a live notification and delivers needsInput", async () => {
    const deliveredEvents: Array<{ client: string; events: readonly unknown[] }> = [];
    const registry = new DelegationControlRegistry({
      clientEvents: {
        append: async (client, events) => {
          deliveredEvents.push({ client, events });
        },
      },
      watchOptions: { pollIntervalMs: 30 },
    });
    const fixture = createFixture({
      onDelegationApi: (api) => registry.register(api),
    });
    let updatedAt = 1000;
    let hasQuestion = false;
    const lines = createInterface({ input: fixture.official.stdin });
    lines.on("line", (line) => {
      const req = JSON.parse(line);
      if (req.method !== "thread/read") return;
      const turns = hasQuestion
        ? [
            {
              id: "t-mid-1",
              status: "inProgress",
              items: [
                {
                  id: "item-mid-q",
                  type: "agentMessage",
                  delivery: "async",
                  questions: [{ title: "Continue migration?", options: ["Continue", "Stop"] }],
                },
              ],
            },
          ]
        : [{ id: "t-mid-1", status: "inProgress", items: [] }];
      fixture.official.stdout.write(
        JSON.stringify({
          id: req.id,
          result: {
            thread: {
              id: req.params.threadId,
              status: { type: "active", activeFlags: [] },
              updatedAt,
              turns: req.params.includeTurns ? turns : [],
            },
          },
        }) + "\n",
      );
    });
    try {
      await fixture.ready;
      const auth = { kind: "external-client" as const, client: "lead" };
      await registry.watch(
        attachCallerAuthContext(
          { threadId: "official-mid-q", notifyThreadId: "client:lead", timeoutMs: 60_000 },
          auth,
        ),
      );
      // Async question appears in Turn history and updatedAt advances without live notification.
      hasQuestion = true;
      updatedAt = 1005;
      await vi.waitFor(
        () => {
          expect(deliveredEvents.length).toBeGreaterThanOrEqual(1);
        },
        { timeout: 2000 },
      );
      expect(JSON.stringify(deliveredEvents[0]?.events)).toContain("needsInput");
    } finally {
      registry.close();
      lines.close();
      await stopFixture(fixture);
    }
  });
});
