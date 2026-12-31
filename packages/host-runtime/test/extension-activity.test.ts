import { afterEach, expect, it, vi } from "vitest";
import type { ClientThreadSnapshot } from "@codexhost/shared-contracts";
import { ExtensionActivity } from "../src/extension-activity.js";
import { ClientChannelEvents } from "../src/client-channel-events.js";
import { NativeClientChannel, type NativeClientReply } from "../src/native-client-channel.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
  vi.useRealTimers();
});

const snapshot = (
  active = false,
  status = "completed",
  waiting = false,
  threadStatusType: "active" | "idle" = active ? "active" : "idle",
) =>
  ({
    thread: {
      id: "thread",
      cwd: "C:\\work\\demo",
      modelProvider: "codexhost",
      createdAt: 1,
      updatedAt: 2,
      status: { type: threadStatusType },
      name: "Demo task",
      turns: [],
    },
    activeTurnId: active ? "turn-2" : null,
    turnsPage: { data: [{ id: "turn-1", status }] },
    interactions: waiting ? [{ requestId: 42, kind: "approval" }] : [],
  }) as unknown as ClientThreadSnapshot;

it("seeds only active IDs after start and makes the first read include running and waiting sessions", async () => {
  const seedActiveThreadIds = vi.fn(() => [
    "running",
    "approval",
    "question",
    "running",
    "",
    "x".repeat(1025),
  ]);
  const readSnapshot = vi.fn(async (id: string) => {
    const value = snapshot(id === "running", "failed", id !== "running");
    if (id === "question") {
      return { ...value, interactions: [{ ...value.interactions[0]!, kind: "question" as const }] };
    }
    return value;
  });
  const events = new ClientChannelEvents();
  const activity = new ExtensionActivity({ events, snapshot: readSnapshot, seedActiveThreadIds });
  cleanup.push(() => activity.close());
  events.changed("cold", "turn/started");
  await activity.whenSeeded();
  expect(seedActiveThreadIds).not.toHaveBeenCalled();
  expect(readSnapshot).not.toHaveBeenCalled();

  activity.start();
  activity.start();
  const seeded = activity.whenSeeded();
  await seeded;
  expect(activity.whenSeeded()).toBe(seeded);
  expect(seedActiveThreadIds).toHaveBeenCalledTimes(1);
  expect(readSnapshot.mock.calls.map(([id]) => id)).toEqual(["running", "approval", "question"]);
  expect(activity.read()).toMatchObject({
    running: 1,
    waiting: 2,
    sessions: [
      { threadId: "approval", state: "waiting" },
      { threadId: "question", state: "waiting" },
      { threadId: "running", state: "running" },
    ],
    notifications: [{ kind: "approval" }, { kind: "question" }],
  });
});

it("resolves a native subagent's display name and identity in an activity session", async () => {
  const events = new ClientChannelEvents();
  const subagentThread = {
    ...snapshot(true).thread,
    id: "subagent",
    modelProvider: "openai",
    name: null,
    agentNickname: "Gauss",
    agentRole: null,
    agentPath: "/root/product_research",
    parentThreadId: "parent-1",
    source: { subAgent: { thread_spawn: { parent_thread_id: "parent-1", depth: 1 } } },
  };
  const readSnapshot = vi.fn(
    async () =>
      ({
        ...snapshot(true),
        thread: subagentThread,
      }) as unknown as ClientThreadSnapshot,
  );
  const activity = new ExtensionActivity({ events, snapshot: readSnapshot });
  cleanup.push(() => activity.close());
  activity.start();
  events.changed("subagent", "turn/started");
  await expect.poll(() => activity.read().sessions[0]?.title).toBe("Gauss · product_research");
  expect(activity.read().sessions[0]).toMatchObject({
    threadId: "subagent",
    title: "Gauss · product_research",
    parentThreadId: "parent-1",
    agentNickname: "Gauss",
  });
  expect(activity.read().sessions[0]?.agentRole).toBeUndefined();
});

it("replaces a generic subagent tool name with the resolved display name", async () => {
  const events = new ClientChannelEvents();
  const readSnapshot = vi.fn(
    async () =>
      ({
        ...snapshot(true),
        thread: {
          ...snapshot(true).thread,
          id: "generic-subagent",
          modelProvider: "openai",
          name: "invoke_subagent",
          agentNickname: "Mendel",
          parentThreadId: "parent-1",
        },
      }) as unknown as ClientThreadSnapshot,
  );
  const activity = new ExtensionActivity({ events, snapshot: readSnapshot });
  cleanup.push(() => activity.close());
  activity.start();
  events.changed("generic-subagent", "turn/started");
  await expect.poll(() => activity.read().sessions[0]?.title).toBe("Mendel");
  expect(activity.read().sessions[0]?.parentThreadId).toBe("parent-1");
});

it("keeps the previous defaults when a native subagent identity is unavailable", async () => {
  const events = new ClientChannelEvents();
  const readSnapshot = vi.fn(
    async () =>
      ({
        ...snapshot(true),
        thread: {
          ...snapshot(true).thread,
          id: "anonymous-subagent",
          modelProvider: "openai",
          name: null,
          agentNickname: null,
          agentRole: "default",
          agentPath: null,
          source: { subAgent: { other: "subAgentOther" } },
        },
      }) as unknown as ClientThreadSnapshot,
  );
  const activity = new ExtensionActivity({ events, snapshot: readSnapshot });
  cleanup.push(() => activity.close());
  activity.start();
  events.changed("anonymous-subagent", "turn/started");
  await expect.poll(() => activity.read().sessions[0]?.threadId).toBe("anonymous-subagent");
  expect(activity.read().sessions[0]?.title).toBe("");
  expect(activity.read().sessions[0]?.parentThreadId).toBeUndefined();
  expect(activity.read().sessions[0]?.agentNickname).toBeUndefined();
  expect(activity.read().sessions[0]?.agentRole).toBeUndefined();
});

it("does not expose subagent identity for an external codexhost session", async () => {
  const events = new ClientChannelEvents();
  const readSnapshot = vi.fn(
    async () =>
      ({
        ...snapshot(true),
        thread: {
          ...snapshot(true).thread,
          id: "external-subagent",
          modelProvider: "codexhost",
          name: null,
          agentNickname: "Gauss",
          agentRole: "reviewer",
          parentThreadId: "parent-1",
        },
      }) as unknown as ClientThreadSnapshot,
  );
  const activity = new ExtensionActivity({ events, snapshot: readSnapshot });
  cleanup.push(() => activity.close());
  activity.start();
  events.changed("external-subagent", "turn/started");
  await expect.poll(() => activity.read().sessions[0]?.threadId).toBe("external-subagent");
  expect(activity.read().sessions[0]?.title).toBe("");
  expect(activity.read().sessions[0]?.parentThreadId).toBeUndefined();
  expect(activity.read().sessions[0]?.agentNickname).toBeUndefined();
  expect(activity.read().sessions[0]?.agentRole).toBeUndefined();
});

it("finishes empty seeding immediately without snapshots or timers", async () => {
  vi.useFakeTimers();
  const readSnapshot = vi.fn(async () => snapshot());
  const activity = new ExtensionActivity({
    events: new ClientChannelEvents(),
    snapshot: readSnapshot,
    seedActiveThreadIds: () => [],
  });
  cleanup.push(() => activity.close());
  activity.start();
  let settled = false;
  void activity.whenSeeded().then(() => {
    settled = true;
  });
  await Promise.resolve();
  expect(settled).toBe(true);
  expect(readSnapshot).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("bounds seeds to the activity capacity without evicting running or waiting sessions", async () => {
  const events = new ClientChannelEvents();
  const readSnapshot = vi.fn(async (id: string) => snapshot(id !== "0", "completed", id === "0"));
  const activity = new ExtensionActivity({
    events,
    snapshot: readSnapshot,
    seedActiveThreadIds: () => Array.from({ length: 300 }, (_, index) => String(index)),
  });
  cleanup.push(() => activity.close());
  activity.start();
  await activity.whenSeeded(1000);
  expect(readSnapshot).toHaveBeenCalledTimes(256);
  expect(activity.read()).toMatchObject({ running: 255, waiting: 1 });
  events.changed("overflow", "turn/started");
  expect(readSnapshot).toHaveBeenCalledTimes(256);
});

it.each(["completed", "failed"])(
  "waits for the replacement snapshot and preserves a real %s notification arriving during a seed read",
  async (status) => {
    vi.useFakeTimers();
    const events = new ClientChannelEvents();
    const initial = Promise.withResolvers<ClientThreadSnapshot>();
    const replacement = Promise.withResolvers<ClientThreadSnapshot>();
    const readSnapshot = vi.fn(() => replacement.promise).mockReturnValueOnce(initial.promise);
    const activity = new ExtensionActivity({
      events,
      snapshot: readSnapshot,
      seedActiveThreadIds: () => ["thread"],
    });
    cleanup.push(() => activity.close());
    activity.start();
    let settled = false;
    const seeded = activity.whenSeeded().then(() => {
      settled = true;
    });
    events.changed("thread", "turn/completed");
    initial.resolve(snapshot(true));
    await vi.waitFor(() => expect(readSnapshot).toHaveBeenCalledTimes(2));
    expect(settled).toBe(false);
    expect(activity.read().sessions).toEqual([]);
    replacement.resolve(snapshot(false, status));
    await seeded;
    expect(activity.read()).toMatchObject({
      running: 0,
      waiting: 0,
      sessions: [{ threadId: "thread", state: status }],
      notifications: [{ threadId: "thread", kind: status }],
    });
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("waits for a replacement snapshot when a superseded seed read fails, and still settles if the replacement fails", async () => {
  vi.useFakeTimers();
  const events = new ClientChannelEvents();
  const initial = Promise.withResolvers<ClientThreadSnapshot>();
  const replacement = Promise.withResolvers<ClientThreadSnapshot>();
  const readSnapshot = vi.fn(() => replacement.promise).mockReturnValueOnce(initial.promise);
  const activity = new ExtensionActivity({
    events,
    snapshot: readSnapshot,
    seedActiveThreadIds: () => ["thread"],
    retryDelaysMs: [50],
  });
  cleanup.push(() => activity.close());
  activity.start();
  let settled = false;
  const seeded = activity.whenSeeded().then(() => {
    settled = true;
  });
  events.changed("thread", "item/commandExecution/requestApproval");
  initial.reject(new Error("stale failure"));
  await vi.waitFor(() => expect(readSnapshot).toHaveBeenCalledTimes(2));
  expect(settled).toBe(false);
  replacement.reject(new Error("replacement failure"));
  await seeded;
  expect(activity.read().sessions).toEqual([]);
  expect(vi.getTimerCount()).toBe(1);
});

it.each(["thread/deleted", "stop", "close"])(
  "settles seeding on %s and discards late snapshots",
  async (action) => {
    vi.useFakeTimers();
    const events = new ClientChannelEvents();
    const initial = Promise.withResolvers<ClientThreadSnapshot>();
    const activity = new ExtensionActivity({
      events,
      snapshot: () => initial.promise,
      seedActiveThreadIds: () => ["thread"],
    });
    cleanup.push(() => activity.close());
    activity.start();
    const seeded = activity.whenSeeded();
    expect(vi.getTimerCount()).toBe(1);
    if (action === "thread/deleted") events.changed("thread", action);
    else if (action === "stop") activity.stop();
    else activity.close();
    await seeded;
    expect(vi.getTimerCount()).toBe(0);
    initial.resolve(snapshot(true));
    await vi.waitFor(() => expect(activity.read().sessions).toEqual([]));
  },
);

it("bounds waiting for a slow seed and still publishes its eventual snapshot", async () => {
  vi.useFakeTimers();
  const initial = Promise.withResolvers<ClientThreadSnapshot>();
  const activity = new ExtensionActivity({
    events: new ClientChannelEvents(),
    snapshot: () => initial.promise,
    seedActiveThreadIds: () => ["thread"],
  });
  cleanup.push(() => activity.close());
  activity.start();
  const seeded = activity.whenSeeded();
  let settled = false;
  void seeded.then(() => {
    settled = true;
  });
  await vi.advanceTimersByTimeAsync(249);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(settled).toBe(true);
  expect(activity.whenSeeded()).toBe(seeded);
  expect(vi.getTimerCount()).toBe(0);
  initial.resolve(snapshot(true));
  await vi.waitFor(() => expect(activity.read().running).toBe(1));
});

it.each([{ retryDelaysMs: [] }, { retryDelaysMs: [50] }])(
  "settles the first failed seed read before retries ($retryDelaysMs)",
  async ({ retryDelaysMs }) => {
    vi.useFakeTimers();
    const activity = new ExtensionActivity({
      events: new ClientChannelEvents(),
      snapshot: async () => {
        throw new Error("unavailable");
      },
      seedActiveThreadIds: () => ["thread"],
      retryDelaysMs,
    });
    cleanup.push(() => activity.close());
    activity.start();
    await activity.whenSeeded();
    expect(activity.read().sessions).toEqual([]);
    expect(vi.getTimerCount()).toBe(retryDelaysMs.length);
    activity.stop();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("keeps a restarted seed pending when an older subscription's read finishes", async () => {
  vi.useFakeTimers();
  const first = Promise.withResolvers<ClientThreadSnapshot>();
  const second = Promise.withResolvers<ClientThreadSnapshot>();
  const readSnapshot = vi.fn(() => second.promise).mockReturnValueOnce(first.promise);
  const activity = new ExtensionActivity({
    events: new ClientChannelEvents(),
    snapshot: readSnapshot,
    seedActiveThreadIds: () => ["thread"],
  });
  cleanup.push(() => activity.close());
  activity.start();
  const stopped = activity.whenSeeded();
  activity.stop();
  await stopped;
  activity.start();
  let settled = false;
  const restarted = activity.whenSeeded().then(() => {
    settled = true;
  });
  first.resolve(snapshot(true));
  await vi.waitFor(() => expect(readSnapshot).toHaveBeenCalledTimes(2));
  expect(settled).toBe(false);
  second.resolve(snapshot(true));
  await restarted;
  expect(activity.read().running).toBe(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("diagnoses a failing seed source and keeps the live subscription", async () => {
  const events = new ClientChannelEvents();
  const error = new Error("seed source failed");
  const diagnose = vi.fn();
  const activity = new ExtensionActivity({
    events,
    snapshot: async () => snapshot(true),
    seedActiveThreadIds: () => {
      throw error;
    },
    diagnose,
  });
  cleanup.push(() => activity.close());
  activity.start();
  await activity.whenSeeded();
  expect(diagnose).toHaveBeenCalledWith(error);
  events.changed("thread", "turn/started");
  await expect.poll(() => activity.read().running).toBe(1);
});

it("subscribes before collecting seeds and retains live completion flags", async () => {
  const events = new ClientChannelEvents();
  const activity = new ExtensionActivity({
    events,
    snapshot: async () => snapshot(false),
    seedActiveThreadIds: () => {
      events.changed("thread", "turn/completed");
      return ["thread"];
    },
  });
  cleanup.push(() => activity.close());
  activity.start();
  await activity.whenSeeded();
  expect(activity.read().notifications).toMatchObject([{ kind: "completed" }]);
});

it("tracks canonical running, waiting and terminal state without replaying history", async () => {
  const events = new ClientChannelEvents();
  let current = snapshot();
  const activity = new ExtensionActivity({
    events,
    snapshot: async () => current,
    retryDelaysMs: [5, 10],
  });
  activity.start();
  cleanup.push(() => activity.close());

  events.changed("thread", "thread/status/changed");
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(activity.read()).toMatchObject({ running: 0, waiting: 0, notifications: [] });

  current = snapshot(true);
  events.changed("thread", "turn/started");
  await expect.poll(() => activity.read().running).toBe(1);
  expect(activity.read().sessions).toMatchObject([
    { threadId: "thread", title: "Demo task", project: "demo", state: "running" },
  ]);

  current = snapshot(true, "completed", true);
  events.changed("thread", "item/commandExecution/requestApproval");
  await expect.poll(() => activity.read().waiting).toBe(1);
  expect(activity.read()).toMatchObject({ running: 0, notifications: [{ kind: "approval" }] });

  current = snapshot(false, "failed");
  events.changed("thread", "turn/completed");
  await expect.poll(() => activity.read().notifications[0]?.kind).toBe("failed");
  const revision = activity.read().notifications[0]?.revision;
  events.changed("thread", "turn/completed");
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(activity.read().notifications[0]?.revision).toBe(revision);

  current = snapshot(false, "interrupted");
  events.changed("thread", "thread/status/changed");
  await expect.poll(() => activity.read().sessions[0]?.state).toBe("idle");

  events.changed("thread", "thread/deleted");
  expect(activity.read()).toMatchObject({
    running: 0,
    waiting: 0,
    sessions: [],
    notifications: [],
  });
});

it("stays unsubscribed until started, stops cleanly, and handles metadata updates without snapshot reads", async () => {
  const events = new ClientChannelEvents();
  const snapshotSpy = vi.fn(async () => snapshot(true));
  const readMetadataSpy = vi.fn(async () => ({
    title: "Renamed task",
    cwd: "/workspace/renamed-project",
    updatedAt: 99,
  }));
  const activity = new ExtensionActivity({
    events,
    snapshot: snapshotSpy,
    readMetadata: readMetadataSpy,
  });
  cleanup.push(() => activity.close());

  expect(activity.active).toBe(false);
  events.changed("cold-thread", "turn/started");
  events.changed("cold-thread", "thread/name/updated");
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(snapshotSpy).not.toHaveBeenCalled();
  expect(readMetadataSpy).not.toHaveBeenCalled();

  activity.start();
  expect(activity.active).toBe(true);

  // Renaming an untracked cold Thread must never trigger snapshot() or readMetadata().
  events.changed("untracked-cold", "thread/name/updated");
  events.changed("untracked-cold", "thread/metadata/updated");
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(snapshotSpy).not.toHaveBeenCalled();
  expect(readMetadataSpy).not.toHaveBeenCalled();

  // Start tracking one Thread, then rename it: only readMetadata() runs, never snapshot().
  events.changed("tracked", "turn/started");
  await expect.poll(() => activity.read().running).toBe(1);
  expect(snapshotSpy).toHaveBeenCalledTimes(1);

  events.changed("tracked", "thread/name/updated");
  await expect.poll(() => activity.read().sessions[0]?.title).toBe("Renamed task");
  expect(snapshotSpy).toHaveBeenCalledTimes(1);
  expect(readMetadataSpy).toHaveBeenCalledTimes(1);
  expect(activity.read().sessions[0]).toMatchObject({
    threadId: "tracked",
    title: "Renamed task",
    project: "renamed-project",
    state: "running",
    updatedAt: 99,
  });

  // Stopping releases subscription and clears state.
  activity.stop();
  expect(activity.active).toBe(false);
  expect(activity.read()).toMatchObject({
    running: 0,
    waiting: 0,
    sessions: [],
    notifications: [],
  });
  events.changed("tracked", "turn/completed");
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(snapshotSpy).toHaveBeenCalledTimes(1);
});

it("keeps parent Threads running while subagents remain active and defers completion notification", async () => {
  const events = new ClientChannelEvents();
  let current = snapshot(true, "inProgress", false, "active");
  const activity = new ExtensionActivity({
    events,
    snapshot: async () => current,
  });
  activity.start();
  cleanup.push(() => activity.close());

  events.changed("parent", "turn/started");
  await expect.poll(() => activity.read().running).toBe(1);

  // Parent Turn completed, but a Subagent is still running so thread.status stays active.
  current = snapshot(false, "completed", false, "active");
  events.changed("parent", "turn/completed");
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(activity.read()).toMatchObject({
    running: 1,
    waiting: 0,
    notifications: [],
    sessions: [{ threadId: "parent", state: "running" }],
  });

  // Once the last Subagent finishes, thread.status transitions to idle and emits completion.
  current = snapshot(false, "completed", false, "idle");
  events.changed("parent", "thread/status/changed");
  await expect.poll(() => activity.read().running).toBe(0);
  expect(activity.read()).toMatchObject({
    running: 0,
    sessions: [{ threadId: "parent", state: "completed" }],
    notifications: [{ threadId: "parent", kind: "completed" }],
  });
});

it("retries transient snapshot failures within the same lifetime without dropping completion notifications", async () => {
  const events = new ClientChannelEvents();
  let failuresRemaining = 2;
  const activity = new ExtensionActivity({
    events,
    retryDelaysMs: [5, 10, 15],
    snapshot: async () => {
      if (failuresRemaining > 0) {
        failuresRemaining--;
        throw new Error("transient read failure");
      }
      return snapshot(false, "completed");
    },
  });
  activity.start();
  cleanup.push(() => activity.close());

  events.changed("thread", "turn/completed");
  await expect.poll(() => activity.read().notifications.length).toBe(1);
  expect(activity.read().notifications).toMatchObject([{ threadId: "thread", kind: "completed" }]);
});

it("discards late reads, coalesces completion and never resurrects deleted Threads", async () => {
  const events = new ClientChannelEvents();
  const replies: Array<(value: ClientThreadSnapshot) => void> = [];
  const activity = new ExtensionActivity({
    events,
    snapshot: () => new Promise((resolve) => replies.push(resolve)),
  });
  activity.start();
  cleanup.push(() => activity.close());

  events.changed("thread", "turn/completed");
  events.changed("thread", "thread/status/changed");
  const first = replies.shift();
  if (!first) throw new Error("missing snapshot request");
  first(snapshot(true));
  await expect.poll(() => replies.length).toBe(1);
  expect(activity.read().running).toBe(0);
  const second = replies.shift();
  if (!second) throw new Error("missing coalesced snapshot request");
  second(snapshot(false));
  await expect.poll(() => activity.read().notifications.length).toBe(1);

  events.changed("thread", "turn/completed");
  events.changed("thread", "thread/deleted");
  events.changed("thread", "turn/started");
  const deleted = replies.shift();
  if (!deleted) throw new Error("missing deleted snapshot request");
  deleted(snapshot(true));
  await expect.poll(() => replies.length).toBe(1);
  const restarted = replies.shift();
  if (!restarted) throw new Error("missing restarted snapshot request");
  restarted(snapshot(false));
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(activity.read()).toMatchObject({ running: 0, notifications: [] });

  events.changed("native", "turn/started");
  events.changed("external", "turn/completed");
  activity.resetNative();
  const native = replies.shift();
  const external = replies.shift();
  if (!native || !external) throw new Error("missing backend reset snapshot requests");
  const nativeSnapshot = snapshot(true);
  native({ ...nativeSnapshot, thread: { ...nativeSnapshot.thread, modelProvider: "openai" } });
  external(snapshot(false));
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(activity.read().running).toBe(0);
  expect(activity.read().sessions.some((session) => session.threadId === "native")).toBe(false);
  expect(activity.read().notifications).toMatchObject([
    { threadId: "external", kind: "completed" },
  ]);
});

it("bounds session metadata, prioritizes attention and removes persistently unreadable sessions", async () => {
  const events = new ClientChannelEvents();
  let unreadable = false;
  const activity = new ExtensionActivity({
    events,
    retryDelaysMs: [5, 10],
    snapshot: async (id) => {
      if (unreadable) throw new Error("Thread disappeared");
      const current = snapshot(id === "running", "completed", id === "waiting");
      return {
        ...current,
        thread: {
          ...current.thread,
          id,
          modelProvider: id === "running" ? "openai" : "codexhost",
          name: "A".repeat(300),
          cwd: id === "waiting" ? "/home/example/review/" : "C:\\private\\workspace\\demo\\",
          preview: "Private conversation text",
          updatedAt: Number(id.replace("idle-", "")) || 1,
        },
      };
    },
    describeHarness: async (id) =>
      id === "waiting" ? { id: "claude-code", name: "Claude Code" } : undefined,
  });
  activity.start();
  cleanup.push(() => activity.close());

  for (const id of [
    "running",
    "waiting",
    ...Array.from({ length: 40 }, (_, index) => `idle-${index}`),
  ])
    events.changed(id, "thread/status/changed");
  await expect.poll(() => activity.read().sessions.length).toBe(32);
  const result = activity.read();
  expect(result.sessions.slice(0, 2)).toMatchObject([
    {
      threadId: "waiting",
      project: "review",
      state: "waiting",
      title: "A".repeat(240),
      harness: { id: "claude-code", name: "Claude Code" },
    },
    {
      threadId: "running",
      project: "demo",
      state: "running",
      harness: { id: "codex", name: "Codex" },
    },
  ]);
  expect(
    result.sessions.find((session) => session.threadId.startsWith("idle-")),
  ).not.toHaveProperty("harness");
  expect(JSON.stringify(result)).not.toMatch(/Private conversation|private\\\\workspace/u);

  activity.resetNative();
  expect(activity.read()).toMatchObject({ running: 0, waiting: 1 });
  expect(activity.read().sessions.some((session) => session.threadId === "running")).toBe(false);

  unreadable = true;
  events.changed("waiting", "thread/status/changed");
  await expect.poll(() => activity.read().waiting).toBe(0);
  expect(activity.read().sessions.some((session) => session.threadId === "waiting")).toBe(false);
});

it("watches authoritative parent and child unread state, reports unknown, follows changes, and releases", async () => {
  const events = new ClientChannelEvents();
  const unread = new Map<string, boolean | null>([
    ["parent", false],
    ["child", true],
    ["unknown", null],
  ]);
  const readUnread = vi.fn(async (id: string) => unread.get(id) ?? null);
  const activity = new ExtensionActivity({
    events,
    snapshot: async () => snapshot(),
    readUnread,
  });
  activity.start();
  cleanup.push(() => activity.close());
  const received: Array<Record<string, boolean | null>> = [];
  const stop = activity.watchUnread(["parent", "child", "unknown"], (value) =>
    received.push({ ...value }),
  );
  cleanup.push(stop);

  expect(received).toEqual([{ parent: null, child: null, unknown: null }]);
  await expect
    .poll(() => received.at(-1))
    .toEqual({
      parent: false,
      child: true,
      unknown: null,
    });

  unread.set("parent", true);
  events.changed("parent", "thread/readState/changed");
  await expect
    .poll(() => received.at(-1))
    .toMatchObject({
      parent: true,
      child: true,
      unknown: null,
    });

  stop();
  const callsAtRelease = readUnread.mock.calls.length;
  const framesAtRelease = received.length;
  unread.set("child", false);
  events.changed("child", "thread/readState/changed");
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(readUnread).toHaveBeenCalledTimes(callsAtRelease);
  expect(received).toHaveLength(framesAtRelease);
});

it("streams deduplicated notification metadata with redaction and listener isolation", async () => {
  const events = new ClientChannelEvents();
  let current = Object.assign(snapshot(false, "completed"), {
    thread: {
      ...snapshot().thread,
      // A prompt-derived session title stays in the activity summary only.
      name: "SECRET PROMPT",
      preview: "SECRET PROMPT",
      cwd: "/Users/alice/private-project",
    },
  }) as unknown as ClientThreadSnapshot;
  const diagnose = vi.fn();
  const activity = new ExtensionActivity({
    events,
    snapshot: async () => current,
    diagnose,
  });
  activity.start();
  cleanup.push(() => activity.close());

  const received: Array<Record<string, unknown>> = [];
  const throwing = activity.watchNotifications(() => {
    throw new Error("listener failed");
  });
  const stop = activity.watchNotifications((event) => {
    received.push(event as unknown as Record<string, unknown>);
  });
  events.changed("thread", "turn/completed");
  await expect.poll(() => received.length).toBe(1);
  expect(received[0]).toEqual({
    epoch: events.epoch,
    threadId: "thread",
    kind: "completed",
    key: JSON.stringify(["thread", "turn-1"]),
    revision: expect.any(Number),
    timestamp: expect.any(Number),
    turnId: "turn-1",
  });
  expect(received[0]).not.toHaveProperty("title");
  expect(Object.keys(received[0]!).sort()).toEqual([
    "epoch",
    "key",
    "kind",
    "revision",
    "threadId",
    "timestamp",
    "turnId",
  ]);
  expect(JSON.stringify(received)).not.toContain("private-project");
  expect(JSON.stringify(received)).not.toContain("SECRET PROMPT");
  expect(activity.read().sessions[0]?.title).toBe("SECRET PROMPT");
  expect(diagnose).toHaveBeenCalledTimes(1);
  throwing();

  // The same turn never re-dispatches, and activity notifications stay deduplicated.
  events.changed("thread", "turn/completed");
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(received).toHaveLength(1);
  expect(activity.read().notifications).toMatchObject([
    { threadId: "thread", kind: "completed", key: JSON.stringify(["thread", "turn-1"]) },
  ]);

  // Waiting interactions emit once per request id with stable request metadata.
  current = snapshot(false, "completed", true);
  events.changed("thread", "item/commandExecution/requestApproval");
  await expect.poll(() => received.length).toBe(2);
  expect(received[1]).toMatchObject({
    threadId: "thread",
    kind: "approval",
    key: JSON.stringify(["thread", 42]),
    requestId: 42,
  });
  events.changed("thread", "item/commandExecution/requestApproval");
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(received).toHaveLength(2);

  // Unsubscribing stops delivery without affecting activity notifications.
  stop();
  current = {
    ...snapshot(false, "failed"),
    turnsPage: { data: [{ id: "turn-2", status: "failed" }] },
  } as unknown as ClientThreadSnapshot;
  events.changed("thread", "turn/completed");
  await expect.poll(() => activity.read().notifications[0]?.kind).toBe("failed");
  expect(received).toHaveLength(2);
});

it.each(["resolves", "rejects"] as const)(
  "keeps a final visible group decision when the earlier pending-group read %s late",
  async (settle) => {
    const events = new ClientChannelEvents();
    const reads: Array<PromiseWithResolvers<ClientThreadSnapshot>> = [];
    const activity = new ExtensionActivity({
      events,
      snapshot: () => {
        const read = Promise.withResolvers<ClientThreadSnapshot>();
        reads.push(read);
        return read.promise;
      },
    });
    activity.start();
    cleanup.push(() => activity.close());
    const received: Array<Record<string, unknown>> = [];
    activity.watchNotifications((event) => {
      received.push(event as unknown as Record<string, unknown>);
    });

    // The same turn is first held as group-pending while its snapshot read is in flight.
    events.setTurnNotificationClassifier(() => ({ kind: "pending" }));
    events.changed("thread", "turn/completed", "turn-1", "completed");
    events.setTurnNotificationClassifier(undefined);
    await expect.poll(() => reads.length).toBe(1);

    // The group's final visible decision for that turn arrives before the read settles.
    events.groupTurnNotification({
      threadId: "thread",
      turnId: "turn-1",
      roomId: "room-1",
      silent: false,
    });
    if (settle === "resolves") reads[0]!.resolve(snapshot(false, "completed"));
    else reads[0]!.reject(new Error("stale read failed"));
    await expect.poll(() => reads.length).toBe(2);
    reads[1]!.resolve(snapshot(false, "completed"));
    await expect.poll(() => received.length).toBe(1);
    expect(received[0]).toMatchObject({
      kind: "completed",
      key: JSON.stringify(["thread", "turn-1"]),
      turnId: "turn-1",
      roomId: "room-1",
    });
  },
);

it.each(["delegation", "pending-group", "silent-group"] as const)(
  "never revives a %s-suppressed completion once subagents finish",
  async (mode) => {
    const events = new ClientChannelEvents();
    let current = snapshot(true, "inProgress", false, "active");
    const activity = new ExtensionActivity({ events, snapshot: async () => current });
    activity.start();
    cleanup.push(() => activity.close());
    const received: Array<Record<string, unknown>> = [];
    activity.watchNotifications((event) => {
      received.push(event as unknown as Record<string, unknown>);
    });
    events.changed("parent", "turn/started");
    await expect.poll(() => activity.read().running).toBe(1);

    // The parent Turn ends while a Subagent keeps the Thread active; the Host suppresses it.
    current = snapshot(false, "completed", false, "active");
    if (mode === "silent-group") {
      events.groupTurnNotification({ threadId: "parent", turnId: "turn-1", silent: true });
    } else {
      events.setTurnNotificationClassifier(() =>
        mode === "delegation" ? { kind: "delegation-suppressed" } : { kind: "pending" },
      );
      events.changed("parent", "turn/completed", "turn-1", "completed");
      events.setTurnNotificationClassifier(undefined);
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(activity.read()).toMatchObject({
      running: 1,
      sessions: [{ threadId: "parent", state: "running" }],
    });
    expect(received).toEqual([]);

    // The last Subagent finishes; a plain status refresh must not publish the suppressed Turn.
    current = snapshot(false, "completed", false, "idle");
    events.changed("parent", "thread/status/changed");
    await expect.poll(() => activity.read().running).toBe(0);
    expect(activity.read()).toMatchObject({
      sessions: [{ threadId: "parent", state: "completed" }],
      notifications: [],
    });
    expect(received).toEqual([]);
  },
);

it("does not replay seeded interactions and still delivers later live interactions", async () => {
  const events = new ClientChannelEvents();
  let current = snapshot(false, "completed", true);
  const activity = new ExtensionActivity({
    events,
    snapshot: async () => current,
    seedActiveThreadIds: () => ["thread"],
  });
  cleanup.push(() => activity.close());
  activity.start();
  const received: Array<Record<string, unknown>> = [];
  // The watcher registers before the asynchronous seed read settles.
  activity.watchNotifications((event) => {
    received.push(event as unknown as Record<string, unknown>);
  });
  await activity.whenSeeded();
  expect(activity.read()).toMatchObject({
    waiting: 1,
    notifications: [{ threadId: "thread", kind: "approval", key: JSON.stringify(["thread", 42]) }],
  });
  expect(received).toEqual([]);

  // Only the interaction that really arrived afterwards is delivered.
  current = {
    ...snapshot(false, "completed", true),
    interactions: [
      { requestId: 42, kind: "approval" },
      { requestId: 43, kind: "approval" },
    ],
  } as unknown as ClientThreadSnapshot;
  events.changed("thread", "item/commandExecution/requestApproval");
  await expect.poll(() => received.length).toBe(1);
  expect(received[0]).toMatchObject({ kind: "approval", requestId: 43 });
});

it("delivers a live interaction that arrives during an in-flight seed read without replaying older ones", async () => {
  const events = new ClientChannelEvents();
  const reads: Array<PromiseWithResolvers<ClientThreadSnapshot>> = [];
  const activity = new ExtensionActivity({
    events,
    snapshot: () => {
      const read = Promise.withResolvers<ClientThreadSnapshot>();
      reads.push(read);
      return read.promise;
    },
    seedActiveThreadIds: () => ["thread"],
  });
  cleanup.push(() => activity.close());
  activity.start();
  const received: Array<Record<string, unknown>> = [];
  activity.watchNotifications((event) => {
    received.push(event as unknown as Record<string, unknown>);
  });
  await expect.poll(() => reads.length).toBe(1);

  // The live event replaces the seed request while the seed read is still in flight.
  events.changed("thread", "item/commandExecution/requestApproval");
  reads[0]!.resolve(snapshot(false, "completed", true));
  await expect.poll(() => reads.length).toBe(2);
  reads[1]!.resolve({
    ...snapshot(false, "completed", true),
    interactions: [
      { requestId: 42, kind: "approval" },
      { requestId: 43, kind: "approval" },
    ],
  } as unknown as ClientThreadSnapshot);
  await expect.poll(() => received.length).toBe(1);
  expect(received[0]).toMatchObject({ kind: "approval", requestId: 43 });
  expect(activity.read().notifications).toMatchObject([
    { key: JSON.stringify(["thread", 42]) },
    { key: JSON.stringify(["thread", 43]) },
  ]);
});

const approvals = (...requestIds: number[]) =>
  requestIds.map((requestId) => ({ requestId, kind: "approval" as const }));

it("publishes a live interaction that the in-flight seed read already observed", async () => {
  const events = new ClientChannelEvents();
  const reads: Array<PromiseWithResolvers<ClientThreadSnapshot>> = [];
  const activity = new ExtensionActivity({
    events,
    snapshot: () => {
      const read = Promise.withResolvers<ClientThreadSnapshot>();
      reads.push(read);
      return read.promise;
    },
    seedActiveThreadIds: () => ["thread"],
  });
  cleanup.push(() => activity.close());
  activity.start();
  const received: Array<Record<string, unknown>> = [];
  activity.watchNotifications((event) => {
    received.push(event as unknown as Record<string, unknown>);
  });
  await expect.poll(() => reads.length).toBe(1);

  // The seed snapshot is taken after the live approval arrived, so it already holds both.
  events.changed("thread", "item/commandExecution/requestApproval");
  reads[0]!.resolve({
    ...snapshot(false, "completed", true),
    interactions: approvals(42, 43),
  } as unknown as ClientThreadSnapshot);
  await expect.poll(() => reads.length).toBe(2);
  reads[1]!.resolve({
    ...snapshot(false, "completed", true),
    interactions: approvals(42, 43),
  } as unknown as ClientThreadSnapshot);
  await expect.poll(() => received.length).toBe(1);
  expect(received[0]).toMatchObject({ kind: "approval", requestId: 43 });
  expect(activity.read().notifications).toHaveLength(2);
});

it.each(["resolves", "rejects"] as const)(
  "keeps the seed baseline when the live request is replaced again before its read %s",
  async (settle) => {
    const events = new ClientChannelEvents();
    const reads: Array<PromiseWithResolvers<ClientThreadSnapshot>> = [];
    const activity = new ExtensionActivity({
      events,
      snapshot: () => {
        const read = Promise.withResolvers<ClientThreadSnapshot>();
        reads.push(read);
        return read.promise;
      },
      seedActiveThreadIds: () => ["thread"],
    });
    cleanup.push(() => activity.close());
    activity.start();
    const received: Array<Record<string, unknown>> = [];
    activity.watchNotifications((event) => {
      received.push(event as unknown as Record<string, unknown>);
    });
    await expect.poll(() => reads.length).toBe(1);

    // Seed read in flight, then a live approval creates the first live request.
    events.changed("thread", "item/commandExecution/requestApproval");
    reads[0]!.resolve({
      ...snapshot(false, "completed", true),
      interactions: approvals(42),
    } as unknown as ClientThreadSnapshot);
    await expect.poll(() => reads.length).toBe(2);

    // A plain status refresh replaces that live request while its read is still in flight.
    events.changed("thread", "thread/status/changed");
    if (settle === "resolves") {
      reads[1]!.resolve({
        ...snapshot(false, "completed", true),
        interactions: approvals(42, 43),
      } as unknown as ClientThreadSnapshot);
    } else reads[1]!.reject(new Error("superseded live read failed"));
    await expect.poll(() => reads.length).toBe(3);
    reads[2]!.resolve({
      ...snapshot(false, "completed", true),
      interactions: approvals(42, 43),
    } as unknown as ClientThreadSnapshot);
    await expect.poll(() => received.length).toBe(1);
    expect(received[0]).toMatchObject({ kind: "approval", requestId: 43 });
    expect(activity.read().notifications).toHaveLength(2);
  },
);

it("skips manual interruptions and follows host delegation and group filters", async () => {
  const events = new ClientChannelEvents();
  let current = snapshot(false, "interrupted");
  const activity = new ExtensionActivity({
    events,
    snapshot: async () => current,
  });
  activity.start();
  cleanup.push(() => activity.close());
  const received: Array<Record<string, unknown>> = [];
  activity.watchNotifications((event) => {
    received.push(event as unknown as Record<string, unknown>);
  });

  // Stopped, cancelled, and steered turns settle as interrupted and do not notify.
  events.changed("thread", "turn/completed");
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(received).toEqual([]);
  expect(activity.read().notifications).toEqual([]);

  // Delegation-suppressed completions stay silent.
  current = snapshot(false, "completed");
  events.setTurnNotificationClassifier(() => ({ kind: "delegation-suppressed" }));
  events.changed("thread", "turn/completed", "turn-delegated", "completed");
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(received).toEqual([]);
  expect(activity.read().notifications).toEqual([]);

  // Group-pending and group-suppressed completions wait for the group decision.
  events.setTurnNotificationClassifier(() => ({ kind: "pending" }));
  events.changed("thread", "turn/completed", "turn-group-pending", "completed");
  events.setTurnNotificationClassifier(() => ({
    kind: "resolved",
    roomId: "room-1",
    silent: true,
  }));
  events.changed("thread", "turn/completed", "turn-group-suppressed", "failed");
  events.setTurnNotificationClassifier(undefined);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(received).toEqual([]);

  // A silent group completion still updates activity without emitting a notification.
  events.groupTurnNotification({
    threadId: "thread",
    turnId: "turn-silent",
    roomId: "room-1",
    silent: true,
    failed: true,
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(received).toEqual([]);

  // A visible group notification emits once with the group room id.
  current = snapshot(false, "failed");
  events.groupTurnNotification({
    threadId: "thread",
    turnId: "turn-group",
    roomId: "room-1",
    silent: false,
    failed: true,
  });
  await expect.poll(() => received.length).toBe(1);
  expect(received[0]).toMatchObject({
    kind: "failed",
    key: JSON.stringify(["thread", "turn-group"]),
    roomId: "room-1",
    turnId: "turn-group",
  });
  events.groupTurnNotification({
    threadId: "thread",
    turnId: "turn-group",
    roomId: "room-1",
    silent: false,
    failed: true,
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(received).toHaveLength(1);
});

it("honors event suppression flags and restored turn notification events", async () => {
  const events = new ClientChannelEvents();
  let current = snapshot(false, "completed");
  const activity = new ExtensionActivity({
    events,
    snapshot: async () => current,
  });
  activity.start();
  cleanup.push(() => activity.close());
  const received: Array<Record<string, unknown>> = [];
  activity.watchNotifications((event) => {
    received.push(event as unknown as Record<string, unknown>);
  });

  // A restored turn notification only fires with a completedTurn payload.
  events.changed("thread", "codexhost/turn/notification");
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(received).toEqual([]);

  events.setTurnNotificationClassifier(() => ({ kind: "delegation-suppressed" }));
  events.changed("thread", "turn/completed", "turn-suppressed", "completed");
  events.setTurnNotificationClassifier(undefined);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(received).toEqual([]);

  events.changed("thread", "codexhost/turn/notification", "turn-restored", "completed");
  await expect.poll(() => received.length).toBe(1);
  expect(received[0]).toMatchObject({
    kind: "completed",
    key: JSON.stringify(["thread", "turn-restored"]),
    turnId: "turn-restored",
  });

  // Pending interactions remain deliverable on suppressed completions.
  current = snapshot(false, "failed", true);
  events.setTurnNotificationClassifier(() => ({ kind: "delegation-suppressed" }));
  events.changed("thread", "turn/completed", "turn-failed", "failed");
  events.setTurnNotificationClassifier(undefined);
  await expect.poll(() => received.length).toBe(2);
  expect(received[1]).toMatchObject({ kind: "approval", requestId: 42 });
});

it("ignores ephemeral native threads without retrying unsupported turns/list or recording sessions", async () => {
  const events = new ClientChannelEvents();
  const diagnose = vi.fn();
  const request = vi.fn(
    async (method: string, params: Record<string, unknown>): Promise<NativeClientReply> => {
      if (method === "thread/read") {
        await new Promise((resolve) => setTimeout(resolve, 0));
        return {
          result: {
            thread: {
              id: String(params.threadId),
              cwd: "/synthetic",
              modelProvider: "openai",
              createdAt: 1,
              updatedAt: 2,
              status: { type: "active" },
              ephemeral: true,
              turns: [],
            },
          },
        };
      }
      if (method === "thread/turns/list") {
        return {
          error: { code: -32600, message: "ephemeral threads do not support thread/turns/list" },
        };
      }
      throw new Error(`Unexpected native method ${method}`);
    },
  );
  const channel = new NativeClientChannel({
    events,
    request,
    respond: async () => undefined,
  });
  const activity = new ExtensionActivity({
    events,
    snapshot: (id) => channel.snapshot(id, { truncateToolOutput: true }),
    seedActiveThreadIds: () => ["eph-seeded"],
    diagnose,
    retryDelaysMs: [10, 20, 40],
  });
  cleanup.push(() => activity.close());

  activity.start();
  await activity.whenSeeded();

  // Live ephemeral thread notifications must not trigger snapshots or diagnostics either.
  channel.observeMessage({
    method: "thread/started",
    params: {
      thread: {
        id: "eph-live",
        cwd: "/synthetic",
        modelProvider: "openai",
        createdAt: 1,
        updatedAt: 2,
        status: { type: "idle" },
        ephemeral: true,
        turns: [],
      },
    },
  });
  channel.observeMessage({
    method: "turn/started",
    params: { threadId: "eph-live", turn: { id: "turn-eph" } },
  });
  await new Promise((resolve) => setTimeout(resolve, 50));

  expect(diagnose).not.toHaveBeenCalled();
  expect(activity.read().sessions).toEqual([]);
  expect(activity.read().running).toBe(0);
  expect(
    request.mock.calls.filter(
      ([method, params]) =>
        method === "thread/read" && (params as Record<string, unknown>).threadId === "eph-live",
    ),
  ).toHaveLength(0);
});
