import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HostClientChannel } from "@codexhost/desktop-control";
import type { JsonObject } from "@codexhost/protocol-core";
import {
  GROUPS_CREATE_METHOD,
  GROUPS_GET_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  GROUPS_UPDATE_MEMBER_CONFIG_METHOD,
  GROUPS_REBIND_MEMBER_METHOD,
  GROUPS_RESET_MEMBER_METHOD,
  PEER_GROUP_ROLE_CHECK_FAILED,
  PEER_GROUP_ROLE_CONFLICT,
  ROLES_SAVE_METHOD,
  ROLES_DELETE_METHOD,
  IDLE_RELEASE_SETTINGS_METHOD,
  LOADED_SESSIONS_METHOD,
  formatGroupMemberMentionLink,
  groupsCreateResultSchema,
  groupsGetResultSchema,
  groupsPostMessageResultSchema,
} from "@codexhost/shared-contracts";
import { startClientChannelServer } from "../src/client-channel-server.js";
import { ClientChannelEvents } from "../src/client-channel-events.js";
import { DesktopRequestQueue } from "../src/desktop-request-queue.js";
import { NativeClientChannel, type NativeClientReply } from "../src/native-client-channel.js";
import {
  NativeThreadIdleRelease,
  isNativeThreadActivityMethod,
  observeOfficialOutputForIdleRelease,
  observeOfficialResponseForIdleRelease,
} from "../src/native-thread-idle-release.js";
import {
  closeFixture,
  createFixture,
  stopFixture,
  writeRequest,
} from "./app-server-host-fixture.js";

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
    for (const timeoutMinutes of [0, -1, 1441, 10.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => idle.configure({ enabled: true, timeoutMinutes })).toThrow();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([10, 30])(
    "unsubscribes at the configured %i-minute threshold and respects activity guards",
    async (timeoutMinutes) => {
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
      idle.configure({ enabled: true, timeoutMinutes });
      idle.track("native-1", "First title");

      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      // Read-only operations must not reset the inactivity clock.
      await idle.runOperation("native-1", async () => "read", { touch: false });
      expect(isNativeThreadActivityMethod("thread/read")).toBe(false);
      expect(isNativeThreadActivityMethod("thread/turns/list")).toBe(false);
      expect(isNativeThreadActivityMethod("turn/start")).toBe(true);

      await vi.advanceTimersByTimeAsync((timeoutMinutes - 6) * MINUTE);
      expect(idle.list()[0]).toMatchObject({
        threadId: "native-1",
        state: "idle",
        reason: "timeout",
        inactiveMs: (timeoutMinutes - 1) * MINUTE,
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
      idle.track("native-2");
      const unfollow = idle.follow("native-2");
      await vi.advanceTimersByTimeAsync(timeoutMinutes * MINUTE);
      unfollow();
      await vi.advanceTimersByTimeAsync(timeoutMinutes * MINUTE - 1);
      expect(unsubscribe).not.toHaveBeenCalledWith("native-2");
      await vi.advanceTimersByTimeAsync(1);
      expect(unsubscribe).toHaveBeenCalledWith("native-2");
      idle.stop();
    },
  );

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

  it("invalidates the original subscription only on confirmation and preserves a newer track()", async () => {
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
    expect(onUnsubscribed).not.toHaveBeenCalled();
    expect(diagnose).toHaveBeenCalled();

    // Thread B is re-tracked before its late unsubscribe resolves; Thread A stays idle.
    idle.track("native-b", "Re-tracked B");
    slowUnsubA.resolve();
    slowUnsubB.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(onUnsubscribed).toHaveBeenCalledExactlyOnceWith("native-a");
    expect(idle.has("native-a")).toBe(false);
    expect(idle.has("native-b")).toBe(true);
    idle.stop();
  });

  it("holds incoming work behind a late unsubscribe failure while unrelated Threads stay available", async () => {
    const queue = new DesktopRequestQueue();
    const stuck = deferred();
    const unsubscribe = vi.fn(() => stuck.promise);
    const idle = new NativeThreadIdleRelease({
      queue,
      isRunning: () => false,
      canRelease: () => true,
      unsubscribe,
      diagnose: vi.fn(),
      unsubscribeTimeoutMs: 1_000,
    });
    idle.configure({ enabled: true, timeoutMinutes: 5 });
    idle.track("native-stuck");

    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    await vi.advanceTimersByTimeAsync(1_000);
    await idle.drain();
    expect(unsubscribe).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    await idle.drain();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(idle.list()).toMatchObject([{ threadId: "native-stuck", state: "closing" }]);

    const wake = vi.fn(async () => idle.touch("native-stuck"));
    const waiting = idle.runOperation("native-stuck", wake, { waitForUnsubscribe: true });
    const send = vi.fn(async () => {});
    const foreground = idle.runOperation("native-stuck", send);
    const foregroundReply = expect(foreground).rejects.toThrow("request was not sent");
    await idle.runOperation("other", async () => undefined);
    expect(wake).not.toHaveBeenCalled();
    stuck.reject(new Error("Native Codex refused to unsubscribe"));
    await waiting;
    await foregroundReply;
    expect(send).not.toHaveBeenCalled();
    expect(wake).toHaveBeenCalledTimes(1);
    expect(idle.list()).toMatchObject([{ threadId: "native-stuck", state: "idle", inactiveMs: 0 }]);
    idle.stop();
  });
});

describe("AppServerHost native idle release wiring", () => {
  const cleanup: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.useRealTimers();
    for (const close of cleanup.splice(0).reverse()) await close();
  });

  async function sharedNativeThread(
    unsubscribe?: Promise<void>,
    persisted: JsonObject = {},
    mappingStoreDirectory?: string,
  ) {
    vi.useFakeTimers({
      toFake: unsubscribe
        ? ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"]
        : ["setInterval", "clearInterval", "Date"],
    });
    vi.setSystemTime(0);
    const fixture = createFixture({
      externalOnly: true,
      desktopConnected: () => true,
      ...(mappingStoreDirectory ? { mappingStoreDirectory } : {}),
    });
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
    let turns: JsonObject[] | null = [];
    let queued: JsonObject[] = [];
    let readError: JsonObject | null = null;
    let loaded = false;
    let started = false;
    const executions: JsonObject[] = [];
    let settings: JsonObject = {};
    let instructions: unknown;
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
        const params = req.params as JsonObject;
        if (method === "thread/start") {
          if (started) thread.id = "native-reset";
          started = true;
          loaded = false;
          if (params.ephemeral === true) thread.ephemeral = true;
        }
        // A named empty rollout has only metadata until Codex records settings or a Turn.
        if ((method === "thread/resume" || method === "thread/start") && !loaded) {
          loaded = true;
          const config = params.config as JsonObject | undefined;
          instructions = params.developerInstructions;
          settings = {
            model: "gpt-5.4",
            serviceTier: null,
            effort: null,
            cwd: thread.cwd,
            modelProvider: "openai",
            approvalPolicy: method === "thread/start" ? "never" : "on-request",
            approvalsReviewer: "user",
            activePermissionProfile: { id: ":workspace" },
            ...(method === "thread/resume" ? persisted : {}),
          };
          if (config?.model_reasoning_effort) settings.effort = config.model_reasoning_effort;
        }
        if (["thread/start", "thread/resume", "thread/settings/update"].includes(method)) {
          for (const key of [
            "model",
            "serviceTier",
            "effort",
            "cwd",
            "approvalPolicy",
            "approvalsReviewer",
          ]) {
            if (Object.hasOwn(params, key)) settings[key] = params[key]!;
          }
          if (params.permissions) settings.activePermissionProfile = { id: params.permissions };
        }
        if (method === "thread/unsubscribe" && unsubscribe) {
          void unsubscribe.then(() => {
            loaded = false;
            writeRequest(fixture.official.stdout, {
              id: req.id,
              result: { status: "unsubscribed" },
            });
          });
          continue;
        }
        if (method === "thread/unsubscribe") loaded = false;
        if ((method === "thread/queue/list" || method === "turn/start") && !loaded) {
          writeRequest(fixture.official.stdout, {
            id: req.id,
            error: { code: -32600, message: "Thread is not loaded" },
          });
          continue;
        }
        if (method === "thread/read" && readError) {
          writeRequest(fixture.official.stdout, {
            id: req.id,
            error: readError,
          });
          continue;
        }
        if (method === "thread/turns/list" && thread.ephemeral === true) {
          writeRequest(fixture.official.stdout, {
            id: req.id,
            error: {
              code: -32600,
              message: "ephemeral threads do not support thread/turns/list",
            },
          });
          continue;
        }
        if (method === "thread/queue/list" && thread.ephemeral === true) {
          writeRequest(fixture.official.stdout, {
            id: req.id,
            error: {
              code: -32600,
              message: `ephemeral thread does not support queued submissions: ${thread.id}`,
            },
          });
          continue;
        }
        if (method === "thread/turns/list" && turns === null) {
          writeRequest(fixture.official.stdout, {
            id: req.id,
            error: {
              code: -32600,
              message:
                "thread native-e2e is not materialized yet; thread/turns/list is unavailable before the first user message",
            },
          });
          continue;
        }
        if (method === "thread/fork") {
          writeRequest(fixture.official.stdout, {
            id: req.id,
            result: {
              thread: { ...thread, id: "native-fork" },
              model: params.model ?? "global-default",
            },
          });
          continue;
        }
        if (
          method === "thread/turns/list" &&
          params.sortDirection === "asc" &&
          turns &&
          turns.length > 1
        ) {
          // Force pagination while checking for the first successful Turn.
          const index = Number(params.cursor ?? 0);
          writeRequest(fixture.official.stdout, {
            id: req.id,
            result: {
              data: [turns[index]],
              nextCursor: index + 1 < turns.length ? String(index + 1) : null,
            },
          });
          continue;
        }
        const { effort, ...configuration } = settings;
        const profile = settings.activePermissionProfile as JsonObject | undefined;
        const sandbox = {
          type:
            profile?.id === ":danger-full-access"
              ? "dangerFullAccess"
              : profile?.id === ":read-only"
                ? "readOnly"
                : "workspaceWrite",
        };
        if (method === "thread/settings/update" || method === "turn/start") {
          Object.assign(persisted, settings);
          if (method === "turn/start")
            executions.push({
              ...settings,
              instructions,
              input: params.input,
              threadId: params.threadId,
            });
          else
            writeRequest(fixture.official.stdout, {
              method: "thread/settings/updated",
              params: {
                threadId: thread.id,
                threadSettings: {
                  ...settings,
                  sandboxPolicy: sandbox,
                  collaborationMode: {
                    mode: "default",
                    settings: { model: settings.model, reasoning_effort: effort },
                  },
                },
              },
            });
        }
        if (method === "configRequirements/read") {
          writeRequest(fixture.official.stdout, { id: req.id, result: { requirements: null } });
          continue;
        }
        const result: JsonObject =
          method === "initialize"
            ? { userAgent: "codex-fixture" }
            : method === "thread/resume" || method === "thread/start"
              ? { thread, ...configuration, sandbox, reasoningEffort: effort }
              : method === "thread/read"
                ? { thread }
                : method === "thread/turns/list"
                  ? { data: turns, nextCursor: null }
                  : method === "thread/queue/list"
                    ? { data: queued, nextCursor: null }
                    : method === "thread/unsubscribe"
                      ? { status: "unsubscribed" }
                      : method === "turn/start"
                        ? {
                            turn: {
                              id: `turn-${executions.length + 1}`,
                              status: "inProgress",
                              items: [],
                            },
                          }
                        : method === "turn/steer"
                          ? { turnId: "turn-2" }
                          : method === "thread/queue/delete"
                            ? { deleted: true }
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
    return {
      fixture,
      methods,
      thread,
      executions,
      setTurns: (data: JsonObject[] | null) => {
        turns = data;
      },
      setQueue: (data: JsonObject[]) => {
        queued = data;
      },
      setReadError: (error: JsonObject | null) => {
        readError = error;
      },
      async loadedSessions() {
        const id = `loaded-${fixture.collector.messages.length}`;
        writeRequest(fixture.desktopInput, { id, method: LOADED_SESSIONS_METHOD, params: {} });
        return fixture.collector.waitFor((message) => message.id === id);
      },
    };
  }

  async function nativeSeat(role = true) {
    const persisted = {};
    const release = deferred();
    let host = await sharedNativeThread(release.promise, persisted);
    const call = async (method: string, params: JsonObject) => {
      const reply = await host.fixture.host.handleClientRequest(method, params);
      if ("error" in reply) throw new Error(reply.error.message);
      return reply.result;
    };
    if (role)
      await call(ROLES_SAVE_METHOD, {
        slug: "planner",
        name: "Planner",
        description: "Plans",
        instructions: "Synthetic role body",
        harnessId: "codex",
        avatar: "builtin:pm-otter",
        accentColor: "mist",
        model: "role-model",
        thinkingOptionId: "medium",
      });
    const { room } = groupsCreateResultSchema.parse(
      await call(GROUPS_CREATE_METHOD, {
        defaultCwd: "/synthetic",
        members: [
          {
            ...(role
              ? { kind: "role", roleSlug: "planner" }
              : { kind: "harness", harnessId: "codex" }),
            handle: "plan",
            model: "selected~fast",
            thinkingOptionId: "high",
            permissionModeId: role ? ":danger-full-access" : ":read-only",
          },
        ],
      }),
    );
    expect(JSON.stringify(room)).not.toContain("Synthetic role body");
    if (role) await call(ROLES_DELETE_METHOD, { slug: "planner" });
    const { roomId } = room;
    const { memberId, threadId } = room.members[0]!;
    const wake = () =>
      call(GROUPS_POST_MESSAGE_METHOD, {
        roomId,
        content: formatGroupMemberMentionLink("plan", memberId) + " wake",
      });
    const idle = async () => {
      host.methods.length = 0;
      await vi.advanceTimersByTimeAsync(6 * MINUTE);
      await vi.waitFor(() => expect(host.methods).toContain("thread/unsubscribe"));
    };
    const restart = async () => {
      const { mappingStoreDirectory } = host.fixture;
      await closeFixture(host.fixture);
      cleanup.pop();
      host = await sharedNativeThread(undefined, persisted, mappingStoreDirectory);
      return host;
    };
    return { host, call, roomId, memberId, threadId, wake, idle, release, restart };
  }

  it("preserves explicit settings of a roleless native group member after idle release", async () => {
    const { host, idle, release, wake } = await nativeSeat(false);
    await idle();
    release.resolve();
    await wake();
    await vi.waitFor(() =>
      expect(host.executions[0]).toMatchObject({
        model: "selected",
        serviceTier: "priority",
        effort: "high",
        activePermissionProfile: { id: ":read-only" },
        instructions: undefined,
      }),
    );
  });

  it.each(["reset", "rebind"])(
    "wakes a plain native target under a retained seat identity after %s",
    async (action) => {
      const { host, call, roomId, memberId, wake, release, idle } = await nativeSeat();
      await idle();
      release.resolve();
      if (action === "reset") await call(GROUPS_RESET_MEMBER_METHOD, { roomId, memberId });
      else {
        host.thread.id = "native-rebound";
        await call(GROUPS_REBIND_MEMBER_METHOD, { roomId, memberId, threadId: host.thread.id });
      }
      await wake();
      await vi.waitFor(() =>
        expect(host.executions[0]).toMatchObject({
          threadId: action === "reset" ? "native-reset" : "native-rebound",
          instructions: undefined,
        }),
      );
    },
  );

  it.each(["interrupted", "failed"])(
    "restores pending instructions after a first Turn ends as %s",
    async (status) => {
      const { host, call, threadId, idle, release, wake } = await nativeSeat();
      await call("turn/start", { threadId, input: [{ type: "text", text: "first" }] });
      const turn = { id: "turn-2", status, items: [] };
      host.setTurns([turn]);
      writeRequest(host.fixture.official.stdout, {
        method: "turn/completed",
        params: { threadId, turn },
      });
      await vi.waitFor(async () =>
        expect(await host.loadedSessions()).toMatchObject({
          result: [expect.objectContaining({ state: "idle" })],
        }),
      );
      await idle();
      release.resolve();
      await wake();
      await vi.waitFor(() =>
        expect(host.executions[1]?.instructions).toContain("Synthetic role body"),
      );
    },
  );

  it("prunes stale pending text on read-only resume after a completed Turn survived a crash", async () => {
    const { restart, threadId } = await nativeSeat();
    const host = await restart();
    host.setTurns([
      { id: "first", status: "failed", items: [] },
      { id: "later", status: "completed", items: [] },
    ]);
    await host.fixture.host.clientSnapshot(threadId);
    expect(host.fixture.mappingStore.getPendingRoleInstructions!(threadId)).toBeUndefined();
    const reopened = await restart();
    expect(reopened.fixture.mappingStore.getPendingRoleInstructions!(threadId)).toBeUndefined();
  });

  it.each([
    { history: "empty", code: PEER_GROUP_ROLE_CONFLICT, reason: "Role instructions" },
    { history: "unreadable", code: PEER_GROUP_ROLE_CHECK_FAILED, reason: "history" },
  ])(
    "rejects a peer group wake before submission when role history is $history",
    async ({ history, code, reason }) => {
      const { host, threadId, release, idle } = await nativeSeat();
      await idle();
      release.resolve();
      await host.fixture.mappingStore.removePendingRoleInstructions!(threadId);
      if (history === "unreadable") host.setTurns(null);
      const reply = await host.fixture.host.handleClientRequest("turn/start", {
        threadId,
        clientUserMessageId: "group-wake:synthetic",
        input: [{ type: "text", text: "peer task" }],
      });
      expect(reply).toMatchObject({
        error: { code, message: expect.stringContaining(reason) },
      });
      expect(host.executions).toEqual([]);
    },
  );

  it.each(["idle", "restart after downgrade", "legacy empty rollout"])(
    "checks native group role startup across %s",
    async (scenario) => {
      const seat = await nativeSeat();
      const { call, roomId, memberId, threadId, wake, idle, release, restart } = seat;
      let { host } = seat;
      await idle();
      if (scenario === "legacy empty rollout") {
        await host.fixture.mappingStore.removePendingRoleInstructions!(threadId);
        release.resolve();
        await wake();
        await vi.waitFor(async () => {
          const { messages } = await host.fixture.mappingStore.readGroupMessages(roomId);
          expect(messages.at(-1)).toMatchObject({
            senderType: "system",
            content: expect.stringContaining("Role instructions"),
          });
        });
        expect(host.executions).toEqual([]);
        return;
      }
      const changed = scenario === "restart after downgrade";
      if (changed) {
        release.resolve();
        await call(GROUPS_UPDATE_MEMBER_CONFIG_METHOD, {
          roomId,
          memberId,
          model: { id: "updated" },
          thinkingOptionId: "low",
          permissionModeId: ":read-only",
        });
        host = await restart();
      }
      await wake();
      release.resolve();
      await vi.waitFor(() => expect(host.executions).toHaveLength(1));
      expect(host.executions[0]).toMatchObject({
        instructions:
          '<codexhost_role slug="planner" name="Planner">\nSynthetic role body\n</codexhost_role>',
        model: changed ? "updated" : "selected",
        serviceTier: changed ? null : "priority",
        effort: changed ? "low" : "high",
        cwd: "/synthetic",
        activePermissionProfile: { id: changed ? ":read-only" : ":danger-full-access" },
        approvalPolicy: changed ? "on-request" : "never",
        approvalsReviewer: "user",
      });
      expect(JSON.stringify(host.executions[0]!.input)).not.toContain("Synthetic role body");
      const turn = {
        id: "turn-2",
        status: "completed",
        itemsView: "full",
        items: [{ type: "agentMessage", text: "done" }],
      };
      host.setTurns([turn]);
      writeRequest(host.fixture.official.stdout, {
        method: "turn/completed",
        params: { threadId, turn },
      });
      await vi.waitFor(async () => {
        const { room } = groupsGetResultSchema.parse(await call(GROUPS_GET_METHOD, { roomId }));
        expect(room.lastSeq).toBeGreaterThan(1);
        expect(host.fixture.mappingStore.getPendingRoleInstructions!(threadId)).toBeUndefined();
      });
      await idle();
      await wake();
      await vi.waitFor(() => expect(host.executions).toHaveLength(2));
      expect(host.executions[1]!.instructions).toBeUndefined();
    },
  );

  it.each([0, 30_001])(
    "resumes a group member after its idle unsubscribe settles (%i ms)",
    async (delay) => {
      const release = deferred();
      const { fixture, methods } = await sharedNativeThread(release.promise);
      const threadId = "native-e2e";
      await fixture.host.clientSnapshot(threadId);
      const created = await fixture.host.handleClientRequest(GROUPS_CREATE_METHOD, {
        defaultCwd: "/synthetic",
        members: [{ kind: "existing", threadId, handle: "member" }],
      });
      if ("error" in created) throw new Error(created.error.message);
      const { room } = groupsCreateResultSchema.parse(created.result);
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      await vi.waitFor(() => expect(methods).toContain("thread/unsubscribe"));

      // Let the group resolve this member's owner while the official unsubscribe is in flight.
      const lookup = vi.spyOn(fixture.mappingStore, "getThread");
      let wakeSeq: number;
      try {
        const post = await fixture.host.handleClientRequest(GROUPS_POST_MESSAGE_METHOD, {
          roomId: room.roomId,
          content: formatGroupMemberMentionLink("member", room.members[0]!.memberId) + " wake",
        });
        if ("error" in post) throw new Error(post.error.message);
        wakeSeq = groupsPostMessageResultSchema.parse(post.result).message.seq;
        await vi.waitFor(() => expect(lookup).toHaveBeenCalledWith(threadId));
        await new Promise<void>((done) => setImmediate(done));
        await vi.advanceTimersByTimeAsync(delay);
        expect(methods.slice(methods.indexOf("thread/unsubscribe") + 1)).not.toContain(
          "turn/start",
        );
      } finally {
        lookup.mockRestore();
        release.resolve();
      }
      await vi.waitFor(async () => {
        const reply = await fixture.host.handleClientRequest(GROUPS_GET_METHOD, {
          roomId: room.roomId,
        });
        if ("error" in reply) throw new Error(reply.error.message);
        expect(groupsGetResultSchema.parse(reply.result).room.members[0]?.lastDeliveredSeq).toBe(
          wakeSeq,
        );
      });
      expect(methods.slice(-2)).toEqual(["thread/resume", "turn/start"]);
    },
  );

  it("unsubscribes idle native Threads on externalOnly Host using idleRelease settings and re-resumes on next turn", async () => {
    const { fixture, methods } = await sharedNativeThread();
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
  it("keeps a new Thread recoverable before its first persisted history, including an empty queue", async () => {
    const { fixture, methods, setTurns, loadedSessions } = await sharedNativeThread();
    setTurns(null);
    const created = await fixture.host.handleClientRequest(GROUPS_CREATE_METHOD, {
      defaultCwd: "/synthetic",
      members: [{ kind: "harness", harnessId: "codex" }],
    });
    if ("error" in created) throw new Error(created.error.message);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    await loadedSessions();
    expect(methods).not.toContain("thread/unsubscribe");
    // A materialized Thread can have an empty history, for example after injecting context.
    setTurns([]);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await vi.waitFor(() => expect(methods).toContain("thread/unsubscribe"));
  });

  it.each([undefined, "explicit-model"])(
    "forks after idle unsubscribe with Model override %s",
    async (model) => {
      const { fixture, methods } = await sharedNativeThread();
      await fixture.host.clientSnapshot("native-e2e");
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      await vi.waitFor(() => expect(methods).toContain("thread/unsubscribe"));

      expect(
        await fixture.host.handleClientRequest("thread/fork", {
          threadId: "native-e2e",
          ...(model ? { model } : {}),
        }),
      ).toMatchObject({ result: { model: model ?? "gpt-5.4" } });
    },
  );

  it("holds idle release while Web observation streams are open and restarts the clock on last close", async () => {
    const { fixture, methods, loadedSessions } = await sharedNativeThread();
    const server = await startClientChannelServer({
      environment: {},
      directory: fixture.mappingStoreDirectory,
      target: fixture.host,
      owner: "service",
    });
    cleanup.push(() => server.close());
    const a = new HostClientChannel(fixture.mappingStoreDirectory, server.descriptor);
    const b = new HostClientChannel(fixture.mappingStoreDirectory, server.descriptor);
    cleanup.push(
      () => a.close(),
      () => b.close(),
    );
    await Promise.all([a.start(), b.start()]);
    const tab = new AbortController();
    await a.followThread("native-e2e", tab.signal);
    await fixture.host.clientSnapshot("native-e2e");
    await b.followThread("native-e2e", new AbortController().signal);
    const response = await fetch(
      `http://127.0.0.1:${server.descriptor.port}/v1/follow?threadId=native-e2e`,
      {
        headers: { authorization: `Bearer ${server.descriptor.token}` },
        signal: AbortSignal.timeout(2_000),
      },
    );
    expect(response.status).toBe(200);
    const reader = response.body?.getReader();
    await vi.advanceTimersByTimeAsync(15_000);
    const heartbeat = await reader?.read();
    expect(new TextDecoder().decode(heartbeat?.value)).toBe("\n");
    await reader?.cancel();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(methods).not.toContain("thread/unsubscribe");
    tab.abort();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(methods).not.toContain("thread/unsubscribe");
    b.close();
    await vi.waitFor(async () =>
      expect(await loadedSessions()).toMatchObject({
        result: [expect.objectContaining({ state: "idle", reason: "timeout" })],
      }),
    );
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(methods).not.toContain("thread/unsubscribe");
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    await vi.waitFor(() => expect(methods).toContain("thread/unsubscribe"));
  });

  it("loads a cold native Thread before reading an active Turn's queue for send-now", async () => {
    const { fixture, setTurns, setQueue } = await sharedNativeThread();
    setTurns([{ id: "turn-2", status: "inProgress", items: [] }]);
    setQueue([{ id: "queued", clientUserMessageId: "web-input", input: [] }]);
    expect(
      await fixture.host.handleClientRequest("codexhost/thread/queue/send-now", {
        threadId: "native-e2e",
        itemId: "queued",
      }),
    ).toEqual({ result: { turnId: "turn-2" } });
  });

  it.each(["running", "paused queue"])(
    "keeps a late-loaded Thread with %s subscribed past timeout",
    async (state) => {
      const { fixture, methods, thread, setTurns, setQueue, loadedSessions } =
        await sharedNativeThread();
      if (state === "running") thread.status = { type: "active", activeFlags: [] };
      setTurns([
        { id: "turn-2", status: state === "running" ? "inProgress" : "interrupted", items: [] },
      ]);
      if (state === "paused queue") {
        setQueue([{ id: "queued", clientUserMessageId: "web-input", input: [] }]);
      }
      const snapshot = await fixture.host.clientSnapshot("native-e2e");
      if (state === "running") expect(snapshot.activeTurnId).toBe("turn-2");
      else expect(snapshot.queue?.pausedReason).toBe("interrupted");
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      await loadedSessions();
      expect(methods).not.toContain("thread/unsubscribe");
      if (state === "running") {
        thread.status = { type: "idle" };
        const completed = { id: "turn-2", status: "completed", items: [] };
        setTurns([completed]);
        writeRequest(fixture.official.stdout, {
          method: "turn/completed",
          params: {
            threadId: "native-e2e",
            turn: completed,
          },
        });
        await vi.waitFor(async () =>
          expect(await loadedSessions()).toMatchObject({
            result: [expect.objectContaining({ state: "idle" })],
          }),
        );
      } else {
        setQueue([]);
      }
      await vi.advanceTimersByTimeAsync(6 * MINUTE);
      await vi.waitFor(() => expect(methods).toContain("thread/unsubscribe"));
    },
  );

  it("keeps a Desktop-only native approval subscribed until resolution", async () => {
    const { fixture, methods } = await sharedNativeThread();
    await fixture.host.clientSnapshot("native-e2e");
    const requestId = "approval-1";
    // Permissions requests use Desktop's native UI and have no Web projection.
    writeRequest(fixture.official.stdout, {
      id: requestId,
      method: "item/permissions/requestApproval",
      params: { threadId: "native-e2e", turnId: "turn-2", itemId: "permissions" },
    });
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(methods).not.toContain("thread/unsubscribe");
    writeRequest(fixture.official.stdout, {
      method: "serverRequest/resolved",
      params: { threadId: "native-e2e", requestId },
    });
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    await vi.waitFor(() => expect(methods).toContain("thread/unsubscribe"));
  });

  it.each(["idle", "systemError"] as const)(
    "releases an ephemeral native Thread once live thread/read confirms %s status",
    async (terminalStatus) => {
      const { fixture, methods, thread, setReadError, loadedSessions } = await sharedNativeThread();
      let diagnostics = "";
      fixture.diagnosticOutput.on("data", (chunk: Buffer) => {
        diagnostics += chunk.toString();
      });
      thread.status = { type: "active", activeFlags: [] };
      const started = await fixture.host.handleClientRequest("thread/start", {
        cwd: "/synthetic",
        ephemeral: true,
      });
      expect(started).toMatchObject({ result: { thread: { id: "native-e2e", ephemeral: true } } });

      methods.length = 0;
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      await vi.waitFor(() => expect(methods).toContain("thread/read"));
      await loadedSessions();
      expect(methods).not.toContain("thread/turns/list");
      expect(methods).not.toContain("thread/unsubscribe");
      expect(diagnostics).toBe("");

      if (terminalStatus === "idle") {
        setReadError({ code: -32603, message: "transient read failure" });
        await vi.advanceTimersByTimeAsync(MINUTE);
        await vi.waitFor(() => expect(diagnostics).toContain("ephemeral Thread status"));
        expect(methods).not.toContain("thread/unsubscribe");
        setReadError(null);
      }

      thread.status = { type: terminalStatus };
      await vi.advanceTimersByTimeAsync(MINUTE);
      await vi.waitFor(() => expect(methods).toContain("thread/unsubscribe"));
      expect(methods).not.toContain("thread/turns/list");
      expect(methods).not.toContain("thread/queue/list");
      expect(await loadedSessions()).toMatchObject({ result: [] });
    },
  );
});
