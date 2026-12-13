import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import { runDelegationCli } from "../src/delegation-cli.js";
import { startDelegationControlServer } from "../src/delegation-control-server.js";
import { projectDelegationThreadSnapshot } from "../src/delegation-snapshot.js";
import {
  DEFAULT_WATCH_TIMEOUT_MS,
  DELEGATION_RUNTIME_ENDPOINT_ENV,
  DELEGATION_RUNTIME_TOKEN_ENV,
  DELEGATION_THREAD_ID_ENV,
  type ThreadReadInput,
  type ThreadWaitInput,
} from "../src/delegation-types.js";

const token = "synthetic-token";

function authorized(body: unknown): RequestInit {
  return {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

describe("delegation control server", () => {
  it("reads whole Turn ranges over HTTP and rejects invalid and removed arguments", async () => {
    const turns = Array.from({ length: 60 }, (_, index) => ({
      id: `t${index + 1}`,
      status: "completed",
      items: [],
    }));
    const read = vi.fn(async (input: ThreadReadInput) =>
      projectDelegationThreadSnapshot({
        ...input,
        harnessId: "pi",
        thread: {},
        turns,
        running: false,
      }),
    );
    const wait = vi.fn(async (input: ThreadWaitInput) => ({
      ...(await read(input)),
      timedOut: false,
    }));
    const server = await startDelegationControlServer({
      token,
      api: {
        listHarnesses: vi.fn(),
        inspect: vi.fn(),
        answer: vi.fn(),
        start: vi.fn(),
        send: vi.fn(),
        cancel: vi.fn(),
        read,
        wait,
        list: vi.fn(),
      },
    });
    try {
      for (const command of ["read", "wait"]) {
        const base = {
          threadId: "thread",
          view: "messages",
          ...(command === "wait" ? { timeoutMs: 10 } : {}),
        };
        const request = (bounds: Record<string, unknown>) =>
          fetch(`${server.endpoint}/v1/thread/${command}`, authorized({ ...base, ...bounds }));
        const latest = await request({});
        expect(latest.status).toBe(200);
        expect(await latest.json()).toMatchObject({ totalTurns: 60, from: 51, to: 60 });
        const selected = await request({ from: 3, to: 5 });
        expect(await selected.json()).toMatchObject({
          totalTurns: 60,
          from: 3,
          to: 5,
          turns: [{ turnNumber: 5 }, { turnNumber: 4 }, { turnNumber: 3 }],
        });
        for (const bounds of [
          { from: "3" },
          { to: 0 },
          { from: 1.5 },
          { from: 5, to: 3 },
          { from: 1, to: 60 },
          { cursor: "old" },
          { limit: 10 },
        ]) {
          const invalid = await request(bounds);
          expect(invalid.status).toBe(400);
          expect(await invalid.json()).toMatchObject({ error: { code: "INVALID_ARGUMENT" } });
        }
      }
    } finally {
      await server.close();
    }
  });

  it("binds loopback, authenticates requests, and dispatches structured inputs", async () => {
    const start = vi.fn(async () => ({
      delegationId: "delegation-1",
      threadId: "thread-1",
      turnId: "turn-1",
      harnessId: "pi" as const,
      deepLink: "codex://threads/thread-1",
      status: "running" as const,
      next: { read: "read", wait: "wait" },
    }));
    const listHarnesses = vi.fn(async () => ({ harnesses: ["codex" as const, "pi" as const] }));
    const server = await startDelegationControlServer({
      token,
      api: {
        listHarnesses,
        inspect: vi.fn(),
        start,
        send: vi.fn(),
        cancel: vi.fn(),
        answer: vi.fn(),
        read: vi.fn(),
        wait: vi.fn(),
        list: vi.fn(),
      },
    });
    try {
      expect(new URL(server.endpoint).hostname).toBe("127.0.0.1");
      const unauthorized = await fetch(`${server.endpoint}/v1/delegate/start`, {
        method: "POST",
        body: "{}",
      });
      expect(unauthorized.status).toBe(401);
      await expect(unauthorized.json()).resolves.toMatchObject({
        error: { code: "RUNTIME_UNREACHABLE" },
      });
      for (const header of [`Bearer ${token}x`, `Bearer ${token.slice(1)}`, token]) {
        const rejected = await fetch(`${server.endpoint}/v1/delegate/start`, {
          method: "POST",
          headers: { authorization: header },
          body: "{}",
        });
        expect(rejected.status, header).toBe(401);
      }

      const response = await fetch(
        `${server.endpoint}/v1/delegate/start`,
        authorized({ harnessId: "pi", task: "review", cwd: "/synthetic" }),
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ threadId: "thread-1" });
      expect(start).toHaveBeenCalledWith({ harnessId: "pi", task: "review", cwd: "/synthetic" });
      const harnesses = await fetch(
        `${server.endpoint}/v1/harness/list`,
        authorized({ parentThreadId: "caller" }),
      );
      await expect(harnesses.json()).resolves.toEqual({ harnesses: ["codex", "pi"] });
      expect(listHarnesses).toHaveBeenCalledWith({ parentThreadId: "caller" });
      expect(start).toHaveBeenCalledTimes(1);
    } finally {
      await server.close();
    }
  });

  it("dispatches Harness inspection", async () => {
    const inspect = vi.fn(async () => ({
      harnessId: "pi" as const,
      inspection: {
        status: "ready" as const,
        catalog: { models: [], thinkingOptions: [] },
        capabilities: {
          configuration: {
            selectModel: false,
            selectThinkingOption: false,
            selectPermissionMode: false,
            permissionModeScope: "live" as const,
          },
          history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
        },
      },
    }));
    const server = await startDelegationControlServer({
      token,
      api: {
        listHarnesses: vi.fn(async () => ({ harnesses: ["codex" as const, "pi" as const] })),
        inspect,
        start: vi.fn(),
        send: vi.fn(),
        cancel: vi.fn(),
        answer: vi.fn(),
        read: vi.fn(),
        wait: vi.fn(),
        list: vi.fn(),
      },
    });
    try {
      const response = await fetch(
        `${server.endpoint}/v1/harness/inspect`,
        authorized({ harnessId: "pi", cwd: "/synthetic", refresh: true }),
      );
      expect(response.status).toBe(200);
      expect(inspect).toHaveBeenCalledWith({ harnessId: "pi", cwd: "/synthetic", refresh: true });
    } finally {
      await server.close();
    }
  });

  it("dispatches thread send and cancel", async () => {
    const send = vi.fn(async () => ({
      threadId: "thread-1",
      turnId: "turn-2",
      harnessId: "pi" as const,
      status: "running" as const,
      next: { read: "read", wait: "wait" },
    }));
    const cancel = vi.fn(async () => ({
      threadId: "thread-1",
      turnId: "turn-2",
      harnessId: "pi" as const,
      cancelled: true,
    }));
    const answer = vi.fn(async () => ({
      threadId: "thread-1",
      interactionId: "interaction-1",
      turnId: "turn-2",
      harnessId: "pi" as const,
      status: "running" as const,
      next: { read: "read", wait: "wait" },
    }));
    const server = await startDelegationControlServer({
      token,
      api: {
        listHarnesses: vi.fn(async () => ({ harnesses: ["codex" as const, "pi" as const] })),
        inspect: vi.fn(),
        start: vi.fn(),
        send,
        cancel,
        answer,
        read: vi.fn(),
        wait: vi.fn(),
        list: vi.fn(),
      },
    });
    try {
      await fetch(
        `${server.endpoint}/v1/thread/send`,
        authorized({ threadId: "thread-1", message: "continue" }),
      );
      await fetch(`${server.endpoint}/v1/thread/cancel`, authorized({ threadId: "thread-1" }));
      const answered = await fetch(
        `${server.endpoint}/v1/thread/answer`,
        authorized({
          threadId: "thread-1",
          interactionId: "interaction-1",
          result: { answers: { decision: { answers: ["continue"] } } },
        }),
      );
      expect(send).toHaveBeenCalledWith({ threadId: "thread-1", message: "continue" });
      expect(cancel).toHaveBeenCalledWith({ threadId: "thread-1" });
      expect(answer).toHaveBeenCalledWith({
        threadId: "thread-1",
        interactionId: "interaction-1",
        result: { answers: { decision: { answers: ["continue"] } } },
      });
      await expect(answered.json()).resolves.toMatchObject({
        interactionId: "interaction-1",
        status: "running",
      });
    } finally {
      await server.close();
    }
  });

  it("returns the common JSON error envelope", async () => {
    const server = await startDelegationControlServer({
      token,
      api: {
        listHarnesses: vi.fn(async () => ({ harnesses: ["codex" as const, "pi" as const] })),
        inspect: vi.fn(),
        start: vi.fn(),
        send: vi.fn(),
        cancel: vi.fn(),
        answer: vi.fn(),
        read: vi.fn(async () => {
          throw new Error("synthetic failure");
        }),
        wait: vi.fn(),
        list: vi.fn(),
      },
    });
    try {
      const response = await fetch(
        `${server.endpoint}/v1/thread/read`,
        authorized({ threadId: "thread-1", view: "result" }),
      );
      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toEqual({
        error: { code: "INTERNAL_ERROR", message: "synthetic failure" },
      });
    } finally {
      await server.close();
    }
  });

  it("sends mailbox messages through the watch API, naming the watch only from the resolved caller", async () => {
    const send = vi.fn();
    const mail = vi.fn(async () => ({
      threadId: "coord",
      harnessId: "pi" as const,
      status: "running" as const,
      delivery: "mailbox" as const,
      next: { read: "read", wait: "wait" },
    }));
    const server = await startDelegationControlServer({
      token,
      api: {
        listHarnesses: vi.fn(),
        inspect: vi.fn(),
        start: vi.fn(),
        send,
        cancel: vi.fn(),
        answer: vi.fn(),
        read: vi.fn(),
        wait: vi.fn(),
        list: vi.fn(),
      },
      watchApi: { watch: vi.fn(), watches: vi.fn(async () => ({ watches: [] })), mail },
    });
    try {
      const response = await fetch(
        `${server.endpoint}/v1/thread/send`,
        authorized({
          threadId: "coord",
          message: "progress",
          mailbox: true,
          callerThreadId: "line",
          notifyThreadId: "line",
          watchTimeoutMs: 5_000,
          watchAfterDelivery: { notifyThreadId: "elsewhere", timeoutMs: 1 },
        }),
      );
      await expect(response.json()).resolves.toMatchObject({ delivery: "mailbox" });
      expect(mail).toHaveBeenCalledWith({
        threadId: "coord",
        message: "progress",
        callerThreadId: "line",
        watch: { notifyThreadId: "line", timeoutMs: 5_000 },
      });
      expect(send).not.toHaveBeenCalled();
      const combined = await fetch(
        `${server.endpoint}/v1/thread/send`,
        authorized({ threadId: "coord", message: "x", mailbox: true, steer: true }),
      );
      await expect(combined.json()).resolves.toMatchObject({
        error: { code: "INVALID_ARGUMENT" },
      });
    } finally {
      await server.close();
    }
  });

  it("registers a watch on the delegated child for the Host-resolved parent", async () => {
    const started = {
      delegationId: "delegation-1",
      threadId: "child",
      turnId: "turn-1",
      harnessId: "pi" as const,
      deepLink: "codex://threads/child",
      status: "running" as const,
      next: { read: "read", wait: "wait" },
    };
    const start = vi.fn(async (): Promise<typeof started & { parentThreadId?: string }> => ({
      ...started,
      parentThreadId: "parent",
    }));
    const watch = vi.fn(async (input: { threadId: string; notifyThreadId: string }) => ({
      threadId: input.threadId,
      notifyThreadId: input.notifyThreadId,
      state: "watching" as const,
      status: "running" as const,
      timeoutMs: 5_000,
    }));
    const api = {
      listHarnesses: vi.fn(),
      inspect: vi.fn(),
      start,
      send: vi.fn(),
      cancel: vi.fn(),
      answer: vi.fn(),
      read: vi.fn(),
      wait: vi.fn(),
      list: vi.fn(),
    };
    const server = await startDelegationControlServer({
      token,
      api,
      watchApi: { watch, watches: vi.fn(async () => ({ watches: [] })), mail: vi.fn() },
    });
    const unsupported = await startDelegationControlServer({ token, api });
    try {
      const response = await fetch(
        `${server.endpoint}/v1/delegate/start`,
        authorized({ harnessId: "pi", task: "work", watchTimeoutMs: 5_000 }),
      );
      await expect(response.json()).resolves.toMatchObject({
        threadId: "child",
        watch: { state: "watching", notifyThreadId: "parent" },
      });
      // The watch option never reaches the Host session's start operation.
      expect(start).toHaveBeenCalledWith({ harnessId: "pi", task: "work" });
      expect(watch).toHaveBeenCalledWith({
        threadId: "child",
        notifyThreadId: "parent",
        timeoutMs: 5_000,
      });

      watch.mockRejectedValueOnce(new Error("synthetic watch failure"));
      const failed = await fetch(
        `${server.endpoint}/v1/delegate/start`,
        authorized({ harnessId: "pi", task: "work", watchTimeoutMs: 5_000 }),
      );
      expect(failed.status).toBe(200);
      await expect(failed.json()).resolves.toMatchObject({
        threadId: "child",
        watch: { state: "notRegistered", reason: "synthetic watch failure" },
      });

      // Without a Host-resolved parent the watch is reported as not registered.
      start.mockResolvedValueOnce(started);
      watch.mockRejectedValueOnce(new Error("Notified Thread is required; pass --notify <thread>"));
      const orphan = await fetch(
        `${server.endpoint}/v1/delegate/start`,
        authorized({ harnessId: "pi", task: "work", watchTimeoutMs: 5_000 }),
      );
      await expect(orphan.json()).resolves.toMatchObject({
        watch: { state: "notRegistered", reason: expect.stringContaining("--notify") },
      });
      expect(watch).toHaveBeenLastCalledWith({
        threadId: "child",
        notifyThreadId: "",
        timeoutMs: 5_000,
      });

      const rejected = await fetch(
        `${unsupported.endpoint}/v1/thread/watch`,
        authorized({ threadId: "child", notifyThreadId: "parent", timeoutMs: 5_000 }),
      );
      expect(rejected.status).toBe(400);
    } finally {
      await server.close();
      await unsupported.close();
    }
  });

  it("auto-watches managed CLI delegate start, allows --watch false before watch-all, and degrades cleanly without watchApi", async () => {
    let counter = 0;
    const start = vi.fn(async (input: { parentThreadId?: string }) => {
      counter += 1;
      const threadId = `child-${counter}`;
      return {
        delegationId: `delegation-${counter}`,
        threadId,
        turnId: `turn-${counter}`,
        harnessId: "pi" as const,
        deepLink: `codex://threads/${threadId}`,
        status: "running" as const,
        parentThreadId: input.parentThreadId,
        next: { read: "read", wait: "wait" },
      };
    });
    const watch = vi.fn(
      async (input: { threadId: string; notifyThreadId: string; timeoutMs: number }) => ({
        ...input,
        state: "watching" as const,
        status: "running" as const,
      }),
    );
    const watchAll = vi.fn(
      async (input: { members: { threadId: string }[]; notifyThreadId: string }) => ({
        watchSetId: "set-1",
        notifyThreadId: input.notifyThreadId,
        deliveryState: "watching" as const,
        members: input.members.map(({ threadId }) => ({ threadId, state: "running" as const })),
      }),
    );
    const api = {
      listHarnesses: vi.fn(),
      inspect: vi.fn(),
      start,
      send: vi.fn(),
      cancel: vi.fn(),
      answer: vi.fn(),
      read: vi.fn(),
      wait: vi.fn(),
      list: vi.fn(),
    };
    const server = await startDelegationControlServer({
      token,
      api,
      watchApi: {
        watch,
        watchAll,
        watches: vi.fn(async () => ({ watches: [] })),
        unwatch: vi.fn(),
        mail: vi.fn(),
      },
    });
    const withoutWatchApi = await startDelegationControlServer({ token, api });
    const run = async (endpoint: string, args: string[]) => {
      const output = new PassThrough();
      const diagnosticOutput = new PassThrough();
      const code = await runDelegationCli({
        arguments: args,
        environment: {
          [DELEGATION_RUNTIME_ENDPOINT_ENV]: endpoint,
          [DELEGATION_RUNTIME_TOKEN_ENV]: token,
          [DELEGATION_THREAD_ID_ENV]: "parent",
        },
        output,
        diagnosticOutput,
      });
      const text = (code === 0 ? output : diagnosticOutput).read()?.toString() ?? "";
      return { code, body: JSON.parse(text) as Record<string, unknown> };
    };
    try {
      const defaultWatched = await run(server.endpoint, [
        "delegate",
        "start",
        "--harness",
        "pi",
        "--task",
        "single",
      ]);
      expect(defaultWatched.code).toBe(0);
      expect(defaultWatched.body).toMatchObject({
        threadId: "child-1",
        watch: {
          state: "watching",
          threadId: "child-1",
          notifyThreadId: "parent",
          timeoutMs: DEFAULT_WATCH_TIMEOUT_MS,
        },
      });
      expect(watch).toHaveBeenCalledTimes(1);

      const first = await run(server.endpoint, [
        "delegate",
        "start",
        "--harness",
        "pi",
        "--task",
        "parallel-a",
        "--watch",
        "false",
      ]);
      const second = await run(server.endpoint, [
        "delegate",
        "start",
        "--harness",
        "pi",
        "--task",
        "parallel-b",
        "--watch",
        "false",
      ]);
      expect(first.code).toBe(0);
      expect(second.code).toBe(0);
      expect(first.body).not.toHaveProperty("watch");
      expect(second.body).not.toHaveProperty("watch");
      expect(watch).toHaveBeenCalledTimes(1);

      const batch = await run(server.endpoint, [
        "thread",
        "watch-all",
        String(first.body.threadId),
        String(second.body.threadId),
      ]);
      expect(batch.code).toBe(0);
      expect(watchAll).toHaveBeenCalledWith(
        expect.objectContaining({
          notifyThreadId: "parent",
          members: [{ threadId: "child-2" }, { threadId: "child-3" }],
        }),
      );

      // A Runtime without watchApi still completes delegate start and reports watch notRegistered.
      const degraded = await run(withoutWatchApi.endpoint, [
        "delegate",
        "start",
        "--harness",
        "pi",
        "--task",
        "no-watch-api",
      ]);
      expect(degraded.code).toBe(0);
      expect(degraded.body).toMatchObject({
        threadId: "child-4",
        watch: { state: "notRegistered", reason: "This Runtime does not support watches" },
      });
    } finally {
      await server.close();
      await withoutWatchApi.close();
    }
  });

  it("dispatches idle Session recycle and Account reads, and refuses invalid arguments", async () => {
    const recycleHarness = vi.fn(
      async (input?: { harnessId?: string; refreshAccount?: boolean }) => ({
        released: [],
        skipped: [],
        prewarmsDiscarded: [],
        prewarmsSkipped: [],
        harnesses: [{ harnessId: "pi", status: "recycled" as const }],
        ...(input?.refreshAccount ? { accounts: [] } : {}),
      }),
    );
    const listHarnessAccounts = vi.fn(async () => ({ accounts: [] }));
    const server = await startDelegationControlServer({
      token,
      api: {
        listHarnesses: vi.fn(),
        inspect: vi.fn(),
        start: vi.fn(),
        send: vi.fn(),
        cancel: vi.fn(),
        answer: vi.fn(),
        read: vi.fn(),
        wait: vi.fn(),
        list: vi.fn(),
        recycleHarness,
        listHarnessAccounts,
      },
    });
    const withoutSupport = await startDelegationControlServer({
      token,
      api: {
        listHarnesses: vi.fn(),
        inspect: vi.fn(),
        start: vi.fn(),
        send: vi.fn(),
        cancel: vi.fn(),
        answer: vi.fn(),
        read: vi.fn(),
        wait: vi.fn(),
        list: vi.fn(),
      },
    });
    try {
      const post = (base: string, path: string, body: unknown) =>
        fetch(`${base}${path}`, authorized(body));

      const recycled = await post(server.endpoint, "/v1/harness/recycle", {
        harnessId: "pi",
        refreshAccount: true,
      });
      expect(recycled.status).toBe(200);
      await expect(recycled.json()).resolves.toMatchObject({
        harnesses: [{ harnessId: "pi", status: "recycled" }],
        accounts: [],
      });
      expect(recycleHarness).toHaveBeenCalledWith({ harnessId: "pi", refreshAccount: true });
      // Every field is optional, so an empty body recycles all external Harnesses.
      expect((await post(server.endpoint, "/v1/harness/recycle", {})).status).toBe(200);
      expect(recycleHarness).toHaveBeenLastCalledWith({});

      for (const body of [{ harnessId: "" }, { harnessId: 7 }, { refreshAccount: "true" }]) {
        const invalid = await post(server.endpoint, "/v1/harness/recycle", body);
        expect(invalid.status, JSON.stringify(body)).toBe(400);
        await expect(invalid.json()).resolves.toMatchObject({
          error: { code: "INVALID_ARGUMENT" },
        });
      }
      expect(recycleHarness).toHaveBeenCalledTimes(2);

      const accounts = await post(server.endpoint, "/v1/harness/accounts", {
        harnessId: "pi",
        refresh: true,
      });
      expect(accounts.status).toBe(200);
      await expect(accounts.json()).resolves.toEqual({ accounts: [] });
      expect(listHarnessAccounts).toHaveBeenCalledWith({ harnessId: "pi", refresh: true });
      expect((await post(server.endpoint, "/v1/harness/accounts", {})).status).toBe(200);
      expect(listHarnessAccounts).toHaveBeenLastCalledWith({});
      for (const body of [{ harnessId: "" }, { harnessId: 7 }, { refresh: "yes" }]) {
        const invalid = await post(server.endpoint, "/v1/harness/accounts", body);
        expect(invalid.status, JSON.stringify(body)).toBe(400);
        await expect(invalid.json()).resolves.toMatchObject({
          error: { code: "INVALID_ARGUMENT" },
        });
      }
      expect(listHarnessAccounts).toHaveBeenCalledTimes(2);

      // A Runtime without either operation answers UNSUPPORTED instead of silently succeeding.
      for (const path of ["/v1/harness/recycle", "/v1/harness/accounts"]) {
        const unsupported = await post(withoutSupport.endpoint, path, {});
        expect(unsupported.status, path).toBe(400);
        await expect(unsupported.json()).resolves.toMatchObject({
          error: { code: "UNSUPPORTED" },
        });
      }
    } finally {
      await server.close();
      await withoutSupport.close();
    }
  });
});
