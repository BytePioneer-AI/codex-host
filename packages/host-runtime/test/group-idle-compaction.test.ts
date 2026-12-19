import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MappingStore } from "@codexhost/mapping-store";
import {
  buildThreadGroupsSnapshot,
  harnessIdSchema,
  type JsonObject,
} from "@codexhost/shared-contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ClientChannelEvents } from "../src/client-channel-events.js";
import { compactIdleGroupThread, GroupWakeSuperseded } from "../src/group-native-turns.js";
import { GroupRoomHost } from "../src/group-room-host.js";
import { DesktopRequestQueue } from "../src/desktop-request-queue.js";
import { NativeClientChannel } from "../src/native-client-channel.js";
import { NativeThreadIdleRelease } from "../src/native-thread-idle-release.js";
import { projectGroupMemory, temporaryMemoryLine } from "../src/group-temporary-memory.js";
import { groupMember, groupRoom } from "./group-chat-fixture.js";

const member = groupMember("worker", {
  harnessId: harnessIdSchema.parse("codex"),
  threadCreatedByRoom: true,
  dedicatedGroupThread: true,
});
const { threadId, memberId } = member;
const threshold = 30 * 60_000;
const settings = { minutes: 30, percent: 60 };
const { roomId } = groupRoom([]);
let host: GroupRoomHost;
let directory: string;
let store: MappingStore;
const delivered: string[] = [];
const compacted: string[] = [];
const errors: unknown[] = [];
let percent: number | undefined;
let blocked: boolean;
let beforeClaim: (() => Promise<void>) | undefined;

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "group-idle-"));
  store = new MappingStore({ directory });
  await store.initialize();
  await store.saveGroupRoom(groupRoom([member], { roomId }));
  delivered.length = compacted.length = errors.length = 0;
  percent = 60;
  blocked = false;
  beforeClaim = undefined;
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  host = new GroupRoomHost({
    store,
    getRole: async () => null,
    getThread: async () => null,
    createThread: async () => {
      throw new Error("unexpected Thread");
    },
    startTurn: async (_thread, context, claim) => {
      if (!claim()) return null;
      delivered.push(context);
      return `work-${delivered.length}`;
    },
    activeTurn: () => null,
    isBlocked: () => blocked,
    changed: () => {},
    diagnose: (error) => errors.push(error),
    idleCompaction: {
      contextPercent: () => percent,
      start: async (_thread, turn, claim) => {
        await beforeClaim?.();
        if (!claim()) return null;
        compacted.push(turn);
        return {};
      },
    },
  });
});

afterEach(async () => {
  host.close();
  vi.useRealTimers();
  await store.close();
  await rm(directory, { recursive: true, force: true });
  expect(errors).toEqual([]);
});

async function work() {
  const index = delivered.length + 1;
  await host.post({ roomId, content: "please check", targetMemberIds: [memberId] });
  await vi.waitFor(() => expect(delivered).toHaveLength(index));
  host.turnCompleted(threadId, `work-${index}`, () => "done", { status: "completed" });
  await vi.waitFor(async () =>
    expect((await host.read({ roomId })).messages.at(-1)?.content).toBe("done"),
  );
  await host.get({ roomId });
}

it("does not arm by default, ignores other chatter and coalesces new work until proven completion", async () => {
  await work();
  await vi.advanceTimersByTimeAsync(threshold);
  expect(compacted).toEqual([]);
  await host.update({ roomId, idleCompaction: settings });
  await work();
  await vi.advanceTimersByTimeAsync(threshold - 1000);
  await host.post({ roomId, content: "FYI", targetMemberIds: [] });
  expect(compacted).toEqual([]);
  await vi.advanceTimersByTimeAsync(1000);
  await vi.waitFor(() => expect(compacted).toEqual(["work-2"]));
  const snapshot = async () =>
    buildThreadGroupsSnapshot((await host.list()).rooms).memberships[threadId]?.[0];
  expect((await snapshot())?.lastIdleCompaction).toBeUndefined();
  host.nativeTurnStarted(threadId, "compact");
  await host.post({ roomId, content: "next", targetMemberIds: [memberId] });
  expect(delivered).toHaveLength(2);
  host.threadCompacted(threadId, "other");
  host.threadCompacted(threadId, "compact");
  expect((await snapshot())?.lastIdleCompaction).toBeUndefined();
  host.turnCompleted(threadId, "compact", () => "not public", { status: "completed" });
  await vi.waitFor(() => expect(delivered).toHaveLength(3));
  expect(delivered[2]).toContain("next");
  expect(delivered[2]).not.toContain("not public");
  const signal = (await snapshot())?.lastIdleCompaction;
  expect(signal).toEqual({ id: expect.any(String), throughSeq: 4 });
  await vi.advanceTimersByTimeAsync(threshold * 3);
  expect(compacted).toHaveLength(1);
  expect((await snapshot())?.lastIdleCompaction).toEqual(signal);
});

it("keeps one 30-minute deadline across native idle unsubscribe and drops it on shutdown", async () => {
  const queue = new DesktopRequestQueue();
  const idle = new NativeThreadIdleRelease({
    queue,
    isRunning: () => false,
    canRelease: () => true,
    unsubscribe: async () => {},
    diagnose: (error) => errors.push(error),
  });
  try {
    idle.configure({ enabled: true, timeoutMinutes: 5 });
    await host.update({ roomId, idleCompaction: settings });
    await work();
    idle.track(threadId);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    idle.check();
    await queue.drain();
    expect(idle.has(threadId)).toBe(false);
    expect(compacted).toEqual([]);
    await vi.advanceTimersByTimeAsync(25 * 60_000);
    await vi.waitFor(() => expect(compacted).toEqual(["work-1"]));
    host.nativeTurnStarted(threadId, "compact");
    host.turnCompleted(threadId, "compact", () => undefined, { status: "failed" });
    await work();
    host.close();
    await vi.advanceTimersByTimeAsync(threshold * 2);
    expect(compacted).toHaveLength(1);
  } finally {
    idle.stop();
    await idle.drain();
  }
});

it.each([
  "unknown",
  "below",
  "counter lost",
  "blocked",
  "manual",
  "private",
  "shared",
  "paused",
  "rebound",
  "new task",
])("skips %s before admission", async (reason) => {
  await host.update({ roomId, idleCompaction: settings });
  await work();
  if (reason === "unknown") percent = undefined;
  if (reason === "below") percent = 59.99;
  if (reason === "counter lost")
    beforeClaim = async () => {
      percent = undefined;
    };
  if (reason === "blocked") blocked = true;
  if (reason === "manual") host.manualCompaction(threadId);
  if (reason === "private") host.clearStickyReply(threadId);
  if (reason === "shared") await store.saveGroupRoom(groupRoom([member]));
  if (reason === "paused") await host.stop({ roomId });
  if (reason === "rebound") await host.removeMember({ roomId, memberId });
  if (reason === "new task")
    beforeClaim = async () => {
      await host.post({ roomId, content: "urgent", targetMemberIds: [memberId] });
    };
  await vi.advanceTimersByTimeAsync(threshold);
  if (reason === "new task") await vi.waitFor(() => expect(delivered[1]).toContain("urgent"));
  if (reason === "private") {
    await work();
    expect((await host.get({ roomId })).room?.members[0]?.dedicatedGroupThread).toBeUndefined();
  }
  await vi.advanceTimersByTimeAsync(threshold);
  expect(compacted).toEqual([]);
});

it.each(["failed", "timeout"])("does not retry or publish on %s", async (outcome) => {
  await host.update({ roomId, idleCompaction: settings });
  await work();
  await vi.advanceTimersByTimeAsync(threshold);
  await vi.waitFor(() => expect(compacted).toHaveLength(1));
  host.nativeTurnStarted(threadId, "compact");
  if (outcome === "failed")
    host.turnCompleted(threadId, "compact", () => "error", { status: "failed" });
  await vi.advanceTimersByTimeAsync(threshold * 2);
  host.turnCompleted(threadId, "compact", () => "late private result", { status: "completed" });
  await work();
  expect((await host.read({ roomId })).messages.map(({ content }) => content)).not.toContain(
    "late private result",
  );
  expect(compacted).toHaveLength(1);
  expect((await host.get({ roomId })).room?.members[0]?.lastIdleCompaction).toBeUndefined();
});

it("refreshes an unchanged document after expiry without touching the editable source", async () => {
  const line = temporaryMemoryLine("联调先用测试环境");
  const source = `# 永久\n${line}\n`;
  await host.updateMemory({ roomId, content: source, expectedVersion: 0 });
  await work();
  expect(delivered[0]).toContain("联调先用测试环境");
  await vi.advanceTimersByTimeAsync(48 * 3600_000);
  await work();
  expect(delivered[1]).toContain("# 永久");
  expect(delivered[1]).not.toContain("联调先用测试环境");
  expect(await host.readMemory({ roomId })).toMatchObject({ content: source, memoryVersion: 1 });
  await work();
  expect(delivered[2]).not.toContain("<memory");
});

it("preserves fenced, indented and malformed Markdown and compares zoned instants", () => {
  const line = "[[临时 2026-12-18T18:00:00+08:00]] trial";
  const examples = `    ${line}\r\n~~~md\n${line}\n~~~\n\`\`\`\n${line}\n\`\`\`\n[[临时 2026-02-31T00:00:00Z]] typo\n`;
  const until = Date.parse("2026-12-18T10:00:00Z");
  expect(projectGroupMemory(examples + line, until - 1).nextExpiryMs).toBe(until);
  expect(projectGroupMemory(examples + line, until).content).toBe(examples);
});

it("resumes cold Codex and rechecks queue, latest Turn, tools and activity at send", async () => {
  const channel = new NativeClientChannel({
    events: new ClientChannelEvents(),
    request: async () => ({ result: {} }),
    respond: async () => {},
  });
  const source = { subAgent: { thread_spawn: { parent_thread_id: threadId } } };
  channel.observeMessage({ method: "thread/started", params: { thread: { id: "child", source } } });
  const childStatus = (type: string) =>
    channel.observeMessage({
      method: "thread/status/changed",
      params: { threadId: "child", status: { type } },
    });
  let latest = "work";
  let running = false;
  let queued = false;
  const calls: string[] = [];
  const run = () =>
    compactIdleGroupThread({
      threadId,
      turnId: "work",
      busy: () => channel.hasPendingWork(threadId),
      claim: () => true,
      request: async (method, _params, beforeSend): Promise<JsonObject> => {
        if (method === "thread/compact/start") beforeSend?.();
        calls.push(method);
        if (method === "thread/resume")
          return { result: { thread: { id: threadId, status: { type: "idle" } } } };
        if (method === "thread/turns/list")
          return {
            result: {
              data: [
                {
                  id: latest,
                  status: "completed",
                  items: running ? [{ type: "commandExecution", status: "inProgress" }] : [],
                },
              ],
            },
          };
        if (method === "thread/queue/list") {
          if (calls.includes("thread/compact/start")) childStatus("active");
          return { result: { data: queued ? [{ id: "waiting" }] : [] } };
        }
        return { result: {} };
      },
    });
  expect(await run()).toBeNull();
  expect(calls).toEqual([]);
  childStatus("idle");
  channel.observeThreadUnsubscribed("child");
  latest = "private";
  expect(await run()).toBeNull();
  latest = "work";
  running = true;
  expect(await run()).toBeNull();
  running = false;
  queued = true;
  expect(await run()).toBeNull();
  queued = false;
  expect(await run()).toEqual({});
  await expect(run()).rejects.toBeInstanceOf(GroupWakeSuperseded);
  expect(calls.filter((method) => method === "thread/compact/start")).toHaveLength(1);
});
