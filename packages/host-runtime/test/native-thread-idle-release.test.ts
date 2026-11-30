import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JsonObject } from "@codexhost/protocol-core";
import { IDLE_RELEASE_SETTINGS_METHOD, LOADED_SESSIONS_METHOD } from "@codexhost/shared-contracts";
import { ClientChannelEvents } from "../src/client-channel-events.js";
import { DesktopRequestQueue } from "../src/desktop-request-queue.js";
import { NativeClientChannel, type NativeClientReply } from "../src/native-client-channel.js";
import {
  NativeThreadIdleRelease,
  isNativeThreadActivityMethod,
  observeOfficialOutputForIdleRelease,
  observeOfficialResponseForIdleRelease,
} from "../src/native-thread-idle-release.js";
import { createFixture, stopFixture, writeRequest } from "./app-server-host-fixture.js";

const MINUTE = 60_000;

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("native Thread idle release", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  it("stays disabled until configured and validates timeout bounds", async () => {
    const queue = new DesktopRequestQueue();
    const unsubscribe = vi.fn(async () => undefined);
    const idle = new NativeThreadIdleRelease({
      queue,
      isRunning: () => false,
      canRelease: () => true,
      unsubscribe,
      diagnose: vi.fn(),
    });
    idle.track("native-1", "Native task");
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    idle.check();
    await queue.drain();
    expect(unsubscribe).not.toHaveBeenCalled();
    expect(idle.list()).toEqual([
      expect.objectContaining({
        threadId: "native-1",
        title: "Native task",
        harnessId: "codex",
        state: "idle",
        reason: "disabled",
      }),
    ]);
    for (const timeoutMinutes of [0, 4, 1441, 10.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => idle.configure({ enabled: true, timeoutMinutes })).toThrow();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("unsubscribes idle Threads at threshold, respects active/background guards, and ignores read-only touches", async () => {
    const queue = new DesktopRequestQueue();
    let running = false;
    let releasable = true;
    const unsubscribe = vi.fn(async () => undefined);
    const onUnsubscribed = vi.fn();
    const idle = new NativeThreadIdleRelease({
      queue,
      isRunning: () => running,
      canRelease: () => releasable,
      unsubscribe,
      onUnsubscribed,
      diagnose: vi.fn(),
    });
    idle.configure({ enabled: true, timeoutMinutes: 10 });
    idle.track("native-1", "First title");

    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    // Read-only operations must not reset the inactivity clock.
    await idle.runOperation("native-1", async () => "read", { touch: false });
    expect(isNativeThreadActivityMethod("thread/read")).toBe(false);
    expect(isNativeThreadActivityMethod("thread/turns/list")).toBe(false);
    expect(isNativeThreadActivityMethod("turn/start")).toBe(true);

    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(idle.list()[0]).toMatchObject({
      threadId: "native-1",
      state: "idle",
      reason: "timeout",
      inactiveMs: 9 * MINUTE,
    });
    expect(unsubscribe).not.toHaveBeenCalled();

    // Running Turn blocks release past threshold.
    running = true;
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(unsubscribe).not.toHaveBeenCalled();
    expect(idle.list()[0]).toMatchObject({ state: "running", reason: "operation" });
    running = false;

    // Pending interaction / background guard blocks release.
    releasable = false;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(unsubscribe).not.toHaveBeenCalled();
    expect(idle.list()[0]).toMatchObject({ state: "busy", reason: "background" });

    releasable = true;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(unsubscribe).toHaveBeenCalledExactlyOnceWith("native-1");
    expect(onUnsubscribed).toHaveBeenCalledExactlyOnceWith("native-1");
    expect(idle.list()).toEqual([]);
    idle.stop();
  });

  it("serializes incoming NativeClientChannel operations behind an in-flight idle unsubscribe and resumes cleanly", async () => {
    const queue = new DesktopRequestQueue();
    const unsubGate = deferred();
    const methods: string[] = [];
    const thread: JsonObject = {
      id: "native-race",
      cwd: "/synthetic",
      modelProvider: "openai",
      createdAt: 1,
      updatedAt: 1,
      status: { type: "idle" },
      turns: [],
    };
    const events = new ClientChannelEvents();
    const idle = new NativeThreadIdleRelease({
      queue,
      isRunning: () => false,
      canRelease: () => true,
      unsubscribe: async (threadId) => {
        methods.push(`unsubscribe:${threadId}`);
        await unsubGate.promise;
      },
      onUnsubscribed: (threadId) => channel.observeThreadUnsubscribed(threadId),
      diagnose: vi.fn(),
    });
    const channel = new NativeClientChannel({
      events,
      runThreadOperation: (threadId, operation, options) =>
        idle.runOperation(threadId, operation, options),
      request: async (method, params): Promise<NativeClientReply> => {
        methods.push(method);
        const response: JsonObject =
          method === "thread/resume"
            ? { result: { thread, model: "gpt-5.4" } }
            : method === "thread/read"
              ? { result: { thread } }
              : method === "thread/turns/list"
                ? { result: { data: [], nextCursor: null } }
                : { result: { turn: { id: "turn-2", status: "inProgress" } } };
        observeOfficialResponseForIdleRelease(idle, method, params, response, (id) =>
          channel.observeThreadUnsubscribed(id),
        );
        return response as NativeClientReply;
      },
      respond: async () => undefined,
    });

    idle.configure({ enabled: true, timeoutMinutes: 10 });
    await channel.snapshot("native-race", {});
    expect(idle.has("native-race")).toBe(true);

    // Advance past timeout so idle unsubscribe starts and blocks on unsubGate.
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(methods).toContain("unsubscribe:native-race");
    expect(idle.list()[0]).toMatchObject({ state: "closing" });

    // A concurrent turn/start must wait for unsubscribe to complete, then resume before starting.
    const sending = channel.request("turn/start", { threadId: "native-race", input: [] });
    await Promise.resolve();
    expect(methods.at(-1)).toBe("unsubscribe:native-race");

    unsubGate.resolve();
    const reply = await sending;
    expect(reply).toMatchObject({ result: { turn: { id: "turn-2" } } });
    expect(methods.slice(-3)).toEqual(["unsubscribe:native-race", "thread/resume", "turn/start"]);
    expect(idle.has("native-race")).toBe(true);
    idle.stop();
  });

  it("tracks protocol open/activity/close helpers and keeps state intact if unsubscribe fails", async () => {
    const queue = new DesktopRequestQueue();
    const diagnose = vi.fn();
    let failUnsub = true;
    const unsubscribe = vi.fn(async () => {
      if (failUnsub) throw new Error("backend busy");
    });
    const onUnsubscribed = vi.fn();
    const idle = new NativeThreadIdleRelease({
      queue,
      isRunning: () => false,
      canRelease: () => true,
      unsubscribe,
      onUnsubscribed,
      diagnose,
    });
    idle.configure({ enabled: true, timeoutMinutes: 5 });

    // Track via thread/start, refresh via notification, rename via thread/name/set.
    observeOfficialResponseForIdleRelease(
      idle,
      "thread/start",
      {},
      {
        result: { thread: { id: "native-a", preview: "Initial preview" } },
      },
    );
    expect(idle.list()[0]).toMatchObject({ threadId: "native-a", title: "Initial preview" });

    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    observeOfficialOutputForIdleRelease(idle, {
      method: "turn/completed",
      params: { threadId: "native-a", turn: { id: "t-1", status: "completed" } },
    });
    expect(idle.list()[0]?.inactiveMs).toBe(0);

    observeOfficialResponseForIdleRelease(
      idle,
      "thread/name/set",
      { threadId: "native-a", name: "Renamed" },
      { result: {} },
    );
    expect(idle.list()[0]?.title).toBe("Renamed");

    // First release attempt fails: error is diagnosed, Thread stays tracked, onUnsubscribed not called.
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(diagnose).toHaveBeenCalledTimes(1);
    expect(onUnsubscribed).not.toHaveBeenCalled();
    expect(idle.has("native-a")).toBe(true);

    // Next tick retries and succeeds.
    failUnsub = false;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(onUnsubscribed).toHaveBeenCalledExactlyOnceWith("native-a");
    expect(idle.has("native-a")).toBe(false);

    // thread/closed, notLoaded status, and explicit thread/archive forget immediately.
    observeOfficialResponseForIdleRelease(
      idle,
      "thread/resume",
      { threadId: "native-b" },
      {
        result: { thread: { id: "native-b" } },
      },
    );
    observeOfficialOutputForIdleRelease(idle, {
      method: "thread/closed",
      params: { threadId: "native-b" },
    });
    expect(idle.has("native-b")).toBe(false);

    observeOfficialResponseForIdleRelease(
      idle,
      "thread/resume",
      { threadId: "native-not-loaded" },
      {
        result: { thread: { id: "native-not-loaded" } },
      },
    );
    observeOfficialOutputForIdleRelease(idle, {
      method: "thread/status/changed",
      params: { threadId: "native-not-loaded", status: { type: "notLoaded" } },
    });
    expect(idle.has("native-not-loaded")).toBe(false);

    observeOfficialResponseForIdleRelease(
      idle,
      "thread/resume",
      { threadId: "native-c" },
      {
        result: { thread: { id: "native-c" } },
      },
    );
    observeOfficialResponseForIdleRelease(
      idle,
      "thread/archive",
      { threadId: "native-c" },
      {
        result: {},
      },
    );
    expect(idle.has("native-c")).toBe(false);

    // Ephemeral title generation threads stay out of idle release tracking.
    observeOfficialResponseForIdleRelease(
      idle,
      "thread/start",
      { ephemeral: true, threadSource: "thread_title" },
      { result: { thread: { id: "native-title-ephemeral" } } },
    );
    expect(idle.has("native-title-ephemeral")).toBe(false);

    idle.stop();
  });

  it("still notifies onUnsubscribed if thread/closed arrives while thread/unsubscribe is in flight", async () => {
    const queue = new DesktopRequestQueue();
    const unsubGate = deferred();
    const onUnsubscribed = vi.fn();
    const idle = new NativeThreadIdleRelease({
      queue,
      isRunning: () => false,
      canRelease: () => true,
      unsubscribe: () => unsubGate.promise,
      onUnsubscribed,
      diagnose: vi.fn(),
    });
    idle.configure({ enabled: true, timeoutMinutes: 5 });
    idle.track("native-closed-race", "Closing race");

    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    // Simulate app-server emitting thread/closed before answering thread/unsubscribe.
    observeOfficialOutputForIdleRelease(idle, {
      method: "thread/closed",
      params: { threadId: "native-closed-race" },
    });
    expect(idle.has("native-closed-race")).toBe(false);

    unsubGate.resolve();
    await idle.drain();
    expect(onUnsubscribed).toHaveBeenCalledExactlyOnceWith("native-closed-race");
    idle.stop();
  });

  it("invalidates local subscription cache on unsubscribe timeout and preserves a newer track()", async () => {
    const queue = new DesktopRequestQueue();
    const slowUnsubA = deferred();
    const slowUnsubB = deferred();
    const onUnsubscribed = vi.fn();
    const diagnose = vi.fn();
    const idle = new NativeThreadIdleRelease({
      queue,
      isRunning: () => false,
      canRelease: () => true,
      unsubscribe: (threadId) =>
        threadId === "native-a" ? slowUnsubA.promise : slowUnsubB.promise,
      onUnsubscribed,
      diagnose,
      unsubscribeTimeoutMs: 1_000,
    });
    idle.configure({ enabled: true, timeoutMinutes: 5 });
    idle.track("native-a", "Slow A");
    idle.track("native-b", "Slow B");

    await vi.advanceTimersByTimeAsync(5 * MINUTE + 1_000);
    await idle.drain();
    expect(onUnsubscribed).toHaveBeenCalledWith("native-a");
    expect(onUnsubscribed).toHaveBeenCalledWith("native-b");
    expect(diagnose).toHaveBeenCalled();

    // Thread B is re-tracked before its late unsubscribe resolves; Thread A stays idle.
    idle.track("native-b", "Re-tracked B");
    slowUnsubA.resolve();
    slowUnsubB.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(idle.has("native-a")).toBe(false);
    expect(idle.has("native-b")).toBe(true);
    idle.stop();
  });
});

describe("AppServerHost native idle release wiring", () => {
  const cleanup: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.useRealTimers();
    for (const close of cleanup.splice(0).reverse()) await close();
  });

  it("unsubscribes idle native Threads on externalOnly Host using idleRelease settings and re-resumes on next turn", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(0);
    const fixture = createFixture({ externalOnly: true });
    cleanup.push(() => stopFixture(fixture));
    const methods: string[] = [];
    const thread: JsonObject = {
      id: "native-e2e",
      cwd: "/synthetic",
      modelProvider: "openai",
      name: "Shared native thread",
      createdAt: 1,
      updatedAt: 1,
      status: { type: "idle" },
      turns: [],
    };
    let buffer = "";
    fixture.official.stdin.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const req = JSON.parse(buffer.slice(0, end)) as JsonObject;
        buffer = buffer.slice(end + 1);
        const method = String(req.method ?? "");
        if (!("id" in req)) continue;
        methods.push(method);
        const result: JsonObject =
          method === "initialize"
            ? { userAgent: "codex-fixture" }
            : method === "thread/resume"
              ? { thread, model: "gpt-5.4" }
              : method === "thread/read"
                ? { thread }
                : method === "thread/turns/list" || method === "thread/queue/list"
                  ? { data: [], nextCursor: null }
                  : method === "thread/unsubscribe"
                    ? { status: "unsubscribed" }
                    : method === "turn/start"
                      ? { turn: { id: "turn-2", status: "inProgress" } }
                      : {};
        fixture.official.stdout.write(`${JSON.stringify({ id: req.id, result })}\n`);
      }
    });

    writeRequest(fixture.desktopInput, {
      id: "set-idle",
      method: IDLE_RELEASE_SETTINGS_METHOD,
      params: { enabled: true, timeoutMinutes: 5 },
    });
    await fixture.collector.waitFor((message) => message.id === "set-idle");
    await fixture.host.clientSnapshot("native-e2e", {});

    writeRequest(fixture.desktopInput, {
      id: "loaded-before",
      method: LOADED_SESSIONS_METHOD,
      params: {},
    });
    const loadedBefore = await fixture.collector.waitFor(
      (message) => message.id === "loaded-before",
    );
    expect(loadedBefore).toMatchObject({
      result: [
        expect.objectContaining({
          threadId: "native-e2e",
          title: "Shared native thread",
          harnessId: "codex",
          state: "idle",
          reason: "timeout",
        }),
      ],
    });

    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    await vi.waitFor(() => expect(methods).toContain("thread/unsubscribe"));
    writeRequest(fixture.desktopInput, {
      id: "loaded-after",
      method: LOADED_SESSIONS_METHOD,
      params: {},
    });
    const loadedAfter = await fixture.collector.waitFor((message) => message.id === "loaded-after");
    expect(loadedAfter).toMatchObject({ result: [] });

    methods.length = 0;
    const reply = await fixture.host.handleClientRequest("turn/start", {
      threadId: "native-e2e",
      input: [{ type: "text", text: "resume me" }],
    });
    expect(reply).toMatchObject({ result: { turn: { id: "turn-2" } } });
    expect(methods).toEqual(["thread/resume", "turn/start"]);
  });
});
