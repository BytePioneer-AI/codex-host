import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { MappingStore } from "@codexhost/mapping-store";
import {
  type GroupMessage,
  type GroupRoom,
  type ScheduleRecord,
} from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it } from "vitest";
import { boundDelegationToken } from "../src/bearer-token.js";
import { cliCredentialsPath } from "../src/cli-credentials.js";
import { runDelegationCli } from "../src/delegation-cli.js";
import { startDelegationControlServer } from "../src/delegation-control-server.js";
import {
  DelegationControlError,
  type DelegationControlApi,
  type DelegationThreadSnapshot,
} from "../src/delegation-types.js";
import { externalClientRouter } from "../src/external-client-routes.js";
import {
  externalClientDescriptorPath,
  startExternalClientServer,
} from "../src/external-client-server.js";
import { ExternalClientRegistry } from "../src/external-clients.js";
import type { ScheduleCliApi, ScheduleCliThreadMeta } from "../src/schedule-cli.js";
import { ScheduleEngine } from "../src/schedule-engine.js";

const tempDirs: string[] = [];

const ROOM_ALPHA = "11111111-1111-4111-8111-111111111111";
const ROOM_BETA = "22222222-2222-4222-8222-222222222222";
const MEMBER_ALICE = "33333333-3333-4333-8333-333333333333";
const MEMBER_BOB = "44444444-4444-4444-8444-444444444444";
const MEMBER_MUTED = "55555555-5555-4555-8555-555555555555";
const TIMESTAMP = "2026-06-15T10:00:00.000Z";

function makeRoom(overrides: Partial<GroupRoom> = {}): GroupRoom {
  return {
    roomId: ROOM_ALPHA,
    title: "Release Room",
    defaultCwd: "/workspace/repo",
    unmentionedPolicy: "none",
    allowAgentMentions: true,
    maxAgentHops: 5,
    lastSeq: 0,
    rosterVersion: 1,
    memoryVersion: 0,
    humanEpoch: 0,
    relayPaused: false,
    pinned: false,
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
    members: [
      {
        memberId: MEMBER_ALICE,
        threadId: "agent-alice",
        handle: "alice",
        displayName: "Alice Dev",
        harnessId: "pi",
        status: "active",
        joinedAtSeq: 0,
        lastDeliveredSeq: 0,
        lastRosterVersion: 1,
        lastMemoryVersion: 0,
        createdAt: TIMESTAMP,
      },
      {
        memberId: MEMBER_BOB,
        threadId: "agent-bob",
        handle: "bob",
        displayName: "Bob QA",
        harnessId: "pi",
        status: "active",
        joinedAtSeq: 0,
        lastDeliveredSeq: 0,
        lastRosterVersion: 1,
        lastMemoryVersion: 0,
        createdAt: TIMESTAMP,
      },
      {
        memberId: MEMBER_MUTED,
        threadId: "agent-muted",
        handle: "mutedbot",
        displayName: "Muted Bot",
        harnessId: "pi",
        status: "muted",
        joinedAtSeq: 0,
        lastDeliveredSeq: 0,
        lastRosterVersion: 1,
        lastMemoryVersion: 0,
        createdAt: TIMESTAMP,
      },
    ],
    ...overrides,
  };
}

async function cli(environment: NodeJS.ProcessEnv, arguments_: string[], stdinText?: string) {
  const output = new PassThrough();
  const diagnosticOutput = new PassThrough();
  const code = await runDelegationCli({
    arguments: arguments_,
    environment,
    output,
    diagnosticOutput,
    ...(stdinText === undefined ? {} : { stdin: Readable.from([stdinText]) }),
  });
  return {
    code,
    output: output.read()?.toString() ?? "",
    error: diagnosticOutput.read()?.toString() ?? "",
  };
}

function completedSnapshot(threadId: string, turnId: string): DelegationThreadSnapshot {
  return {
    threadId,
    harnessId: "pi",
    status: "completed",
    turn: { turnId, status: "completed" },
    matchedTurns: [{ turnId, status: "completed" }],
    progress: [],
    result: { availability: "available", text: "ok" },
  };
}

interface HarnessEnv {
  readonly baseNow: number;
  readonly engine: ScheduleEngine;
  readonly scheduledThreads: Set<string>;
  readonly humanEnv: NodeJS.ProcessEnv;
  readonly readClientEnv: NodeJS.ProcessEnv;
  readonly agentEnv: (threadId: string) => NodeJS.ProcessEnv;
  close(): Promise<void>;
}

async function setupScheduleCliEnv(options?: {
  rooms?: GroupRoom[];
  threadMeta?: Record<string, ScheduleCliThreadMeta>;
}): Promise<HarnessEnv> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "codexhost-schedule-cli-"));
  tempDirs.push(dir);
  const store = new MappingStore({ directory: dir });
  await store.initialize();

  const baseNow = Date.parse("2026-06-15T10:00:00.000Z");
  const scheduledThreads = new Set<string>();
  const rooms = options?.rooms ?? [makeRoom()];
  const threadMeta = options?.threadMeta ?? {
    "solo-agent": { cwd: "/workspace/solo", title: "Solo Chat", harnessId: "pi" },
    "agent-alice": { cwd: "/workspace/repo", title: "Alice Thread", harnessId: "pi" },
    "agent-bob": { cwd: "/workspace/repo", title: "Bob Thread", harnessId: "pi" },
    "agent-other": { cwd: "/workspace/other", title: "Other Thread", harnessId: "pi" },
  };

  let turnSeq = 0;
  const engine = new ScheduleEngine({
    store,
    now: () => baseNow,
    sendDirectThread: async ({ threadId }) => ({
      threadId,
      turnId: `turn-${++turnSeq}`,
      status: "running",
    }),
    startNewThread: async ({ cwd, harnessId }) => ({
      threadId: `new-thread-${++turnSeq}`,
      harnessId: harnessId ?? "pi",
      cwd: cwd ?? "/workspace/default",
      status: "running",
      turnId: `turn-${turnSeq}`,
    }),
    readThread: async ({ threadId, watchTurnIds }) =>
      completedSnapshot(threadId, watchTurnIds?.[0] ?? `turn-${turnSeq}`),
    postGroupMessage: async ({ roomId, content }) => {
      const message: GroupMessage = {
        roomId,
        seq: ++turnSeq,
        messageId: `msg-${turnSeq}`,
        senderType: "user",
        content,
        mentionedMemberIds: [],
        hopCount: 0,
        createdAt: TIMESTAMP,
      };
      return { message, awakenedMemberIds: [] };
    },
  });
  await engine.start();

  const scheduleCliApi: ScheduleCliApi = {
    engine,
    now: () => baseNow,
    isScheduleOriginatedTurn: (threadId) =>
      scheduledThreads.has(threadId) || engine.isScheduleOriginatedTurn(threadId),
    activeNativeThreadIds: () => [],
    listActiveGroupRoomsForThread: async (threadId) =>
      rooms
        .filter((room) =>
          room.members.some(
            (m) => m.hostId === undefined && m.threadId === threadId && m.status === "active",
          ),
        )
        .map((room) => ({ roomId: room.roomId, name: room.title })),
    getGroupRoom: async (roomId) => rooms.find((room) => room.roomId === roomId) ?? null,
    getThreadMeta: async (threadId) => threadMeta[threadId] ?? null,
  };

  const stubApi: DelegationControlApi = {
    schedules: scheduleCliApi,
    listHarnesses: async () => ({ harnesses: [] }),
    inspect: async () => {
      throw new DelegationControlError("UNSUPPORTED", "unused");
    },
    start: async () => {
      throw new DelegationControlError("UNSUPPORTED", "unused");
    },
    send: async () => {
      throw new DelegationControlError("UNSUPPORTED", "unused");
    },
    cancel: async () => {
      throw new DelegationControlError("UNSUPPORTED", "unused");
    },
    read: async () => {
      throw new DelegationControlError("UNSUPPORTED", "unused");
    },
    wait: async () => {
      throw new DelegationControlError("UNSUPPORTED", "unused");
    },
    answer: async () => {
      throw new DelegationControlError("UNSUPPORTED", "unused");
    },
    list: async () => ({ threads: [], nextCursor: null }),
  };

  const baseEnv: NodeJS.ProcessEnv = {
    HOME: dir,
    CODEXHOST_DATA_DIR: dir,
  };
  const controlToken = "schedule-test-control-token";
  const localToken = `chc_${"b".repeat(43)}`;
  const clients = new ExternalClientRegistry(path.join(dir, "clients.json"), localToken);
  const readClient = await clients.add("observer", "read");

  const internal = await startDelegationControlServer({ api: stubApi, token: controlToken });
  const external = await startExternalClientServer({
    port: 0,
    route: externalClientRouter({ api: stubApi }),
    descriptorPath: externalClientDescriptorPath(baseEnv),
    clients,
    cliCredentials: { path: cliCredentialsPath(baseEnv), token: localToken },
  });

  return {
    baseNow,
    engine,
    scheduledThreads,
    humanEnv: baseEnv,
    readClientEnv: {
      ...baseEnv,
      CODEXHOST_CLIENT_TOKEN: readClient.token,
    },
    agentEnv: (threadId: string) => ({
      ...baseEnv,
      CODEXHOST_RUNTIME_ENDPOINT: internal.endpoint,
      CODEXHOST_RUNTIME_TOKEN: boundDelegationToken(controlToken, threadId),
      CODEXHOST_THREAD_ID: threadId,
    }),
    close: async () => {
      engine.close();
      await external?.close();
      await internal.close();
    },
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("codexhost schedule CLI & guardrails", () => {
  it("defaults to --target current for non-group agents, parses --in durations, and supports stdin prompts", async () => {
    const env = await setupScheduleCliEnv();
    try {
      const created = await cli(
        env.agentEnv("solo-agent"),
        [
          "schedule",
          "create",
          "--name",
          "Follow-up reminder",
          "--prompt-file",
          "-",
          "--in",
          "1h30m",
          "--tz",
          "UTC",
        ],
        "Check deployment health\n",
      );
      expect(created.code, created.error).toBe(0);
      const parsed = JSON.parse(created.output) as { schedule: ScheduleRecord };
      expect(parsed.schedule.name).toBe("Follow-up reminder");
      expect(parsed.schedule.prompt).toBe("Check deployment health");
      expect(parsed.schedule.createdBy).toBe("solo-agent");
      expect(parsed.schedule.target).toMatchObject({
        kind: "thread",
        threadId: "solo-agent",
        threadTitleSnapshot: "Solo Chat",
        harnessIdSnapshot: "pi",
      });
      expect(parsed.schedule.trigger).toEqual({
        kind: "once",
        runAt: env.baseNow + 90 * 60_000,
        timezone: "UTC",
      });

      // --in below 1 minute is rejected.
      const tooShort = await cli(env.agentEnv("solo-agent"), [
        "schedule",
        "create",
        "--name",
        "Too soon",
        "--prompt",
        "ping",
        "--in",
        "30s",
      ]);
      expect(tooShort.code).toBe(1);
      expect(JSON.parse(tooShort.error).error.code).toBe("INVALID_ARGUMENT");

      // --every below 5 minutes is rejected.
      const tooFrequent = await cli(env.agentEnv("solo-agent"), [
        "schedule",
        "create",
        "--name",
        "Too fast",
        "--prompt",
        "ping",
        "--every",
        "4m",
      ]);
      expect(tooFrequent.code).toBe(1);
      expect(JSON.parse(tooFrequent.error).error.code).toBe("INVALID_ARGUMENT");
    } finally {
      await env.close();
    }
  });

  it("forbids silent private binding for active group members and lists active groupRooms in details", async () => {
    const env = await setupScheduleCliEnv();
    try {
      const res = await cli(env.agentEnv("agent-alice"), [
        "schedule",
        "create",
        "--name",
        "Morning standup",
        "--prompt",
        "Share updates",
        "--daily",
        "09:30",
        "--tz",
        "UTC",
      ]);
      expect(res.code).toBe(1);
      const err = JSON.parse(res.error).error;
      expect(err.code).toBe("INVALID_ARGUMENT");
      expect(err.details).toEqual({
        groupRooms: [{ roomId: ROOM_ALPHA, name: "Release Room" }],
      });

      // Muted member is NOT an active group member, so omitting --target defaults to current thread.
      const mutedDefault = await cli(env.agentEnv("agent-muted"), [
        "schedule",
        "create",
        "--name",
        "Private note",
        "--prompt",
        "Check logs",
        "--every",
        "10m",
        "--tz",
        "UTC",
      ]);
      expect(mutedDefault.code, mutedDefault.error).toBe(0);
      expect(JSON.parse(mutedDefault.output).schedule.target).toMatchObject({
        kind: "thread",
        threadId: "agent-muted",
      });
    } finally {
      await env.close();
    }
  });

  it("supports group --to @handle, displayName, @all, and rejects non-member or muted agents", async () => {
    const env = await setupScheduleCliEnv();
    try {
      // Active member creates group schedule targeting @bob and displayName "Alice Dev"
      const byMembers = await cli(env.agentEnv("agent-alice"), [
        "schedule",
        "create",
        "--name",
        "Triage sync",
        "--prompt",
        "Review P0 issues",
        "--weekly",
        "mon-fri@09:00",
        "--tz",
        "UTC",
        "--target",
        "group",
        "--room",
        ROOM_ALPHA,
        "--to",
        "@bob",
        "--to",
        "Alice Dev",
      ]);
      expect(byMembers.code, byMembers.error).toBe(0);
      const s1 = JSON.parse(byMembers.output).schedule as ScheduleRecord;
      expect(s1.target).toEqual({
        kind: "group",
        roomId: ROOM_ALPHA,
        roomNameSnapshot: "Release Room",
        mentionMode: "members",
        targetMemberIds: [MEMBER_BOB, MEMBER_ALICE],
      });

      // --to @all
      const byAll = await cli(env.agentEnv("agent-alice"), [
        "schedule",
        "create",
        "--name",
        "All hands",
        "--prompt",
        "Weekly sync",
        "--cron",
        "0 10 * * 1",
        "--tz",
        "UTC",
        "--target",
        "group",
        "--room",
        ROOM_ALPHA,
        "--to",
        "@all",
      ]);
      expect(byAll.code, byAll.error).toBe(0);
      expect(JSON.parse(byAll.output).schedule.target).toMatchObject({
        kind: "group",
        roomId: ROOM_ALPHA,
        mentionMode: "all",
      });

      // Non-member rejected with FORBIDDEN
      const nonMember = await cli(env.agentEnv("solo-agent"), [
        "schedule",
        "create",
        "--name",
        "Sneaky",
        "--prompt",
        "hi",
        "--every",
        "10m",
        "--target",
        "group",
        "--room",
        ROOM_ALPHA,
      ]);
      expect(nonMember.code).toBe(1);
      expect(JSON.parse(nonMember.error).error.code).toBe("FORBIDDEN");

      // Muted member rejected with FORBIDDEN
      const muted = await cli(env.agentEnv("agent-muted"), [
        "schedule",
        "create",
        "--name",
        "Muted post",
        "--prompt",
        "hi",
        "--every",
        "10m",
        "--target",
        "group",
        "--room",
        ROOM_ALPHA,
      ]);
      expect(muted.code).toBe(1);
      expect(JSON.parse(muted.error).error.code).toBe("FORBIDDEN");
    } finally {
      await env.close();
    }
  });

  it("blocks all schedule writes during schedule-originated turns while allowing reads", async () => {
    const env = await setupScheduleCliEnv();
    try {
      // Create a schedule normally first
      const created = await cli(env.agentEnv("solo-agent"), [
        "schedule",
        "create",
        "--name",
        "Existing job",
        "--prompt",
        "Check status",
        "--every",
        "15m",
        "--tz",
        "UTC",
      ]);
      expect(created.code, created.error).toBe(0);
      const scheduleId = (JSON.parse(created.output).schedule as ScheduleRecord).id;

      // Mark solo-agent as currently executing a schedule-originated turn
      env.scheduledThreads.add("solo-agent");

      // Reads succeed
      const listed = await cli(env.agentEnv("solo-agent"), ["schedule", "list"]);
      expect(listed.code, listed.error).toBe(0);
      expect(JSON.parse(listed.output).schedules).toHaveLength(1);

      const got = await cli(env.agentEnv("solo-agent"), ["schedule", "get", scheduleId]);
      expect(got.code, got.error).toBe(0);

      const runs = await cli(env.agentEnv("solo-agent"), ["schedule", "runs", scheduleId]);
      expect(runs.code, runs.error).toBe(0);

      // Every write route is rejected with FORBIDDEN
      const writeCommands: string[][] = [
        ["schedule", "create", "--name", "Recur", "--prompt", "loop", "--every", "10m"],
        ["schedule", "update", scheduleId, "--name", "Renamed"],
        ["schedule", "pause", scheduleId],
        ["schedule", "resume", scheduleId],
        ["schedule", "run", scheduleId],
        ["schedule", "reset-binding", scheduleId],
        ["schedule", "delete", scheduleId],
      ];
      for (const args of writeCommands) {
        const res = await cli(env.agentEnv("solo-agent"), args);
        expect(res.code, `expected failure for ${args.join(" ")}`).toBe(1);
        const err = JSON.parse(res.error).error;
        expect(err.code).toBe("FORBIDDEN");
        expect(err.message).toContain("Scheduled runs cannot create or modify schedules");
      }
    } finally {
      await env.close();
    }
  });

  it("enforces agent ownership scope and supports --replace idempotency and --target new defaults", async () => {
    const env = await setupScheduleCliEnv();
    try {
      // Agent creates a --target new schedule omitting --cwd -> inherits calling Thread cwd & defaults sessionMode=reuse
      const first = await cli(env.agentEnv("solo-agent"), [
        "schedule",
        "create",
        "--name",
        "Nightly audit",
        "--prompt",
        "Run audit v1",
        "--daily",
        "02:00",
        "--tz",
        "UTC",
        "--target",
        "new",
        "--harness",
        "pi",
        "--replace",
      ]);
      expect(first.code, first.error).toBe(0);
      const s1 = JSON.parse(first.output).schedule as ScheduleRecord;
      expect(s1.target).toMatchObject({
        kind: "new_thread",
        sessionMode: "reuse",
        harnessId: "pi",
        cwd: "/workspace/solo",
      });

      // Same agent calls --replace with same name + same target -> updates in place, no duplicate
      const replaced = await cli(env.agentEnv("solo-agent"), [
        "schedule",
        "create",
        "--name",
        "Nightly audit",
        "--prompt",
        "Run audit v2",
        "--daily",
        "03:00",
        "--tz",
        "UTC",
        "--target",
        "new",
        "--harness",
        "pi",
        "--replace",
      ]);
      expect(replaced.code, replaced.error).toBe(0);
      const s2 = JSON.parse(replaced.output).schedule as ScheduleRecord;
      expect(s2.id).toBe(s1.id);
      expect(s2.prompt).toBe("Run audit v2");

      const allAfterReplace = await cli(env.humanEnv, ["schedule", "list"]);
      expect(JSON.parse(allAfterReplace.output).schedules).toHaveLength(1);

      // Another agent (agent-other) cannot modify or --replace solo-agent's schedule
      for (const args of [
        ["schedule", "pause", s1.id],
        ["schedule", "update", s1.id, "--name", "Hijack"],
        ["schedule", "delete", s1.id],
        ["schedule", "run", s1.id],
      ]) {
        const denied = await cli(env.agentEnv("agent-other"), args);
        expect(denied.code).toBe(1);
        expect(JSON.parse(denied.error).error.code).toBe("FORBIDDEN");
      }

      const replaceDenied = await cli(env.agentEnv("agent-other"), [
        "schedule",
        "create",
        "--name",
        "Nightly audit",
        "--prompt",
        "Hijack",
        "--daily",
        "04:00",
        "--tz",
        "UTC",
        "--target",
        "new",
        "--harness",
        "pi",
        "--cwd",
        "/workspace/solo",
        "--replace",
      ]);
      expect(replaceDenied.code).toBe(1);
      expect(JSON.parse(replaceDenied.error).error.code).toBe("FORBIDDEN");

      // Group peer (agent-bob) CAN pause a schedule targeting their shared active group room
      const groupSched = await cli(env.agentEnv("agent-alice"), [
        "schedule",
        "create",
        "--name",
        "Room pulse",
        "--prompt",
        "Ping room",
        "--every",
        "10m",
        "--tz",
        "UTC",
        "--target",
        "group",
        "--room",
        ROOM_ALPHA,
      ]);
      expect(groupSched.code, groupSched.error).toBe(0);
      const groupId = (JSON.parse(groupSched.output).schedule as ScheduleRecord).id;
      const bobPause = await cli(env.agentEnv("agent-bob"), ["schedule", "pause", groupId]);
      expect(bobPause.code, bobPause.error).toBe(0);
      expect(JSON.parse(bobPause.output).schedule.status).toBe("paused");

      // Human local CLI (dispatch scope) can freely modify any schedule and trigger manual runs
      const humanResume = await cli(env.humanEnv, [
        "schedule",
        "resume",
        groupId,
        "--format",
        "text",
      ]);
      expect(humanResume.code, humanResume.error).toBe(0);
      expect(humanResume.output).toContain(groupId);

      // External client requires --cwd for --target new
      const missingCwd = await cli(env.humanEnv, [
        "schedule",
        "create",
        "--name",
        "No cwd",
        "--prompt",
        "hi",
        "--every",
        "10m",
        "--target",
        "new",
        "--harness",
        "pi",
        "--session-mode",
        "per-run",
      ]);
      expect(missingCwd.code).toBe(1);
      expect(JSON.parse(missingCwd.error).error.code).toBe("INVALID_ARGUMENT");
    } finally {
      await env.close();
    }
  });

  it("enforces external client read vs dispatch scope and renders help/text/compact outputs", async () => {
    const env = await setupScheduleCliEnv();
    try {
      const created = await cli(env.humanEnv, [
        "schedule",
        "create",
        "--name",
        "Health check",
        "--prompt",
        "Check API",
        "--every",
        "10m",
        "--tz",
        "UTC",
        "--target",
        "new",
        "--harness",
        "pi",
        "--cwd",
        "/workspace/api",
        "--session-mode",
        "per-run",
        "--show-in-sidebar",
        "false",
        "--format",
        "compact",
      ]);
      expect(created.code, created.error).toBe(0);
      expect(created.output.trim().split("\n")).toHaveLength(1);
      const schedule = JSON.parse(created.output).schedule as ScheduleRecord;
      expect(schedule.target).toMatchObject({
        kind: "new_thread",
        sessionMode: "per_run",
        showInSidebar: false,
      });

      // Read-scope external client can list, get, runs
      const readList = await cli(env.readClientEnv, ["schedule", "list"]);
      expect(readList.code, readList.error).toBe(0);
      expect(JSON.parse(readList.output).schedules).toHaveLength(1);

      const readGet = await cli(env.readClientEnv, ["schedule", "get", schedule.id]);
      expect(readGet.code, readGet.error).toBe(0);

      const readRuns = await cli(env.readClientEnv, ["schedule", "runs", schedule.id]);
      expect(readRuns.code, readRuns.error).toBe(0);

      // Read-scope external client is FORBIDDEN on write routes
      for (const args of [
        [
          "schedule",
          "create",
          "--name",
          "Nope",
          "--prompt",
          "x",
          "--every",
          "10m",
          "--target",
          "new",
          "--harness",
          "pi",
          "--cwd",
          "/tmp",
        ],
        ["schedule", "update", schedule.id, "--name", "Nope"],
        ["schedule", "pause", schedule.id],
        ["schedule", "resume", schedule.id],
        ["schedule", "run", schedule.id],
        ["schedule", "reset-binding", schedule.id],
        ["schedule", "delete", schedule.id],
      ]) {
        const res = await cli(env.readClientEnv, args);
        expect(res.code).toBe(1);
        expect(JSON.parse(res.error).error.code).toBe("FORBIDDEN");
      }

      // Help output works without hitting Runtime
      const help = await cli(env.humanEnv, ["schedule", "--help"]);
      expect(help.code).toBe(0);
      expect(help.output).toContain("codexhost schedule create");
      expect(ROOM_BETA).toBeTruthy();
    } finally {
      await env.close();
    }
  });

  it.each(["2027-02-30T09:00:00Z", "0049-03-31 09:00:00+08:00"])(
    "rejects an explicit-offset --at date rather than scheduling a different day or year: %s",
    async (stamp) => {
      const env = await setupScheduleCliEnv();
      try {
        const result = await cli(env.humanEnv, [
          "schedule",
          "create",
          "--name",
          "Impossible date",
          "--prompt",
          "good morning",
          "--at",
          stamp,
          "--target",
          "new",
          "--harness",
          "pi",
          "--cwd",
          "/tmp",
        ]);
        expect(result.code).toBe(1);
        expect(JSON.parse(result.error).error.code).toBe("INVALID_ARGUMENT");
      } finally {
        await env.close();
      }
    },
  );

  it("interprets offset-less --at in --tz and invalidates boundThreadId when --replace changes creation config", async () => {
    const env = await setupScheduleCliEnv();
    try {
      const atRes = await cli(env.humanEnv, [
        "schedule",
        "create",
        "--name",
        "Shanghai Morning",
        "--prompt",
        "good morning",
        "--at",
        "2026-12-25T09:00:00",
        "--tz",
        "Asia/Shanghai",
        "--target",
        "new",
        "--harness",
        "pi",
        "--cwd",
        "/tmp",
      ]);
      expect(atRes.code, atRes.error).toBe(0);
      const created = JSON.parse(atRes.output).schedule as ScheduleRecord;
      expect(created.trigger).toEqual({
        kind: "once",
        runAt: Date.parse("2026-12-25T01:00:00Z"),
        timezone: "Asia/Shanghai",
      });

      // Bind a thread on disk and verify --replace with changed model drops boundThreadId
      await env.engine.update({
        id: created.id,
        target: {
          ...(created.target as Extract<ScheduleRecord["target"], { kind: "new_thread" }>),
          boundThreadId: "bound-old-thread",
        },
      });
      const replaced = await cli(env.humanEnv, [
        "schedule",
        "create",
        "--replace",
        "--name",
        "Shanghai Morning",
        "--prompt",
        "good morning v2",
        "--at",
        "2026-12-26T09:00:00",
        "--tz",
        "Asia/Shanghai",
        "--target",
        "new",
        "--harness",
        "pi",
        "--model",
        "gpt-5",
        "--cwd",
        "/tmp",
      ]);
      expect(replaced.code, replaced.error).toBe(0);
      const updated = JSON.parse(replaced.output).schedule as ScheduleRecord;
      expect(updated.id).toBe(created.id);
      expect(updated.target.kind).toBe("new_thread");
      if (updated.target.kind === "new_thread") {
        expect(updated.target.boundThreadId).toBeUndefined();
      }
    } finally {
      await env.close();
    }
  });
});
