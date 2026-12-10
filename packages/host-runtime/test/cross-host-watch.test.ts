import { boundDelegationToken } from "../src/bearer-token.js";
import { ExternalClientRegistry } from "../src/external-clients.js";
import { startExternalClientServer } from "../src/external-client-server.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PEER_WATCH_NUDGE_METHOD,
  parseThreadWatchNotice,
  parseThreadWatchAllNotice,
} from "@codexhost/shared-contracts";
import { ClientChannelEvents } from "../src/client-channel-events.js";
import { startClientChannelServer } from "../src/client-channel-server.js";
import { runDelegationCli } from "../src/delegation-cli.js";
import { DelegationControlRegistry } from "../src/delegation-control-registry.js";
import {
  routeDelegationRequest,
  startDelegationControlServer,
} from "../src/delegation-control-server.js";
import {
  DelegationControlError,
  attachCallerAuthContext,
  type DelegationControlRegistration,
  type DelegationThreadSnapshot,
} from "../src/delegation-types.js";
import { FileDelegationWatchStore } from "../src/delegation-watch-store.js";
import { ClientEventLog } from "../src/external-client-events.js";
import { externalClientMcp } from "../src/external-client-mcp.js";
import { externalClientRouter } from "../src/external-client-routes.js";
import type { RemotePeerDelegationClient } from "../src/remote-peer-delegation.js";

function snapshot(
  threadId: string,
  status: DelegationThreadSnapshot["status"],
  extra: Partial<DelegationThreadSnapshot> = {},
): DelegationThreadSnapshot {
  return {
    threadId,
    harnessId: "pi",
    status,
    turn: { turnId: "turn-1", status },
    progress: [],
    result: { availability: status === "completed" ? "available" : "pending" },
    ...extra,
  };
}

function createLocalRegistration(options: {
  threads: Map<string, DelegationThreadSnapshot>;
  sent?: Array<{ threadId: string; message: string }>;
  delegationParents?: Map<string, string>;
  activeNativeThreadIds?: () => string[];
}): DelegationControlRegistration {
  const sent = options.sent ?? [];
  return {
    listHarnesses: vi.fn(async () => ({ harnesses: ["pi" as const] })),
    inspect: vi.fn(),
    start: vi.fn(),
    send: vi.fn(async (input) => {
      sent.push({ threadId: input.threadId, message: input.message });
      return {
        threadId: input.threadId,
        turnId: `sent-${sent.length}`,
        harnessId: "pi" as const,
        status: "running" as const,
        next: {
          read: `codexhost thread read ${input.threadId}`,
          wait: `codexhost thread wait ${input.threadId} --timeout-ms 30000`,
        },
      };
    }),
    cancel: vi.fn(async (input) => ({
      threadId: input.threadId,
      turnId: null,
      harnessId: "pi" as const,
      cancelled: false,
    })),
    read: vi.fn(async (input) => {
      const value = options.threads.get(input.threadId);
      if (!value) throw new DelegationControlError("THREAD_NOT_FOUND", `Missing ${input.threadId}`);
      return value;
    }),
    wait: vi.fn(),
    answer: vi.fn(),
    list: vi.fn(async () => ({ threads: [], nextCursor: null })),
    canHandleStart: () => true,
    ownsThread: (threadId) => options.threads.has(threadId),
    delegationParent: async (threadId) => options.delegationParents?.get(threadId),
    ...(options.activeNativeThreadIds
      ? { activeNativeThreadIds: options.activeNativeThreadIds }
      : {}),
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 2_500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("Timed out waiting for condition");
}

async function runCli(
  args: string[],
  environment: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const out = new PassThrough();
  const err = new PassThrough();
  let stdout = "";
  let stderr = "";
  out.on("data", (chunk) => {
    stdout += String(chunk);
  });
  err.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const code = await runDelegationCli({
    arguments: args,
    environment,
    output: out,
    diagnosticOutput: err,
  });
  return { code, stdout, stderr };
}

describe("cross-host thread watch", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("supports delegate start/send/watch/watches with nudge wakeup and ?hostId= notices for threads and external clients", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ch-cross-watch-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const remoteHostId = "remote-peer:peer-b";
    const remoteState = new Map<string, DelegationThreadSnapshot>([
      ["remote-t1", snapshot("remote-t1", "running", { title: "Remote Build" })],
      ["remote-t2", snapshot("remote-t2", "running", { title: "Remote Review" })],
    ]);
    const localThreads = new Map<string, DelegationThreadSnapshot>([
      ["local-parent", snapshot("local-parent", "completed", { title: "Local Parent" })],
    ]);
    const sent: Array<{ threadId: string; message: string }> = [];

    const remotePeer: RemotePeerDelegationClient = {
      listHosts: async () => ({ hosts: [] }),
      call: vi.fn(async (req) => {
        if (req.operation === "start") {
          return {
            delegationId: "del-1",
            threadId: "remote-t1",
            turnId: "turn-1",
            harnessId: "pi",
            deepLink: "codex://threads/remote-t1",
            status: "running",
            title: "Remote Build",
            // B returns a synthetic peer origin; A must ignore it for watch notifyThreadId.
            parentThreadId: "peer:opaque-hash-from-b",
            next: { read: "", wait: "" },
          };
        }
        if (req.operation === "send") {
          return {
            threadId: req.input.threadId as string,
            turnId: "turn-2",
            harnessId: "pi",
            status: "running",
            next: { read: "", wait: "" },
          };
        }
        if (req.operation === "read") {
          const found = remoteState.get(req.input.threadId as string);
          if (!found) throw new DelegationControlError("THREAD_NOT_FOUND", "missing remote");
          return found;
        }
        throw new Error(`Unexpected op ${req.operation}`);
      }),
    };

    const eventLog = new ClientEventLog({ directory: path.join(dir, "events"), retentionDays: 7 });
    const registry = new DelegationControlRegistry({
      remotePeer,
      clientEvents: eventLog,
      watchOptions: { pollIntervalMs: 30, remotePollIntervalMs: 60_000 },
    });
    cleanups.push(() => registry.close());
    registry.register(createLocalRegistration({ threads: localThreads, sent }));

    const server = await startDelegationControlServer({
      token: "secret-token",
      api: registry,
      watchApi: registry,
    });
    cleanups.push(() => server.close());

    const channel = await startClientChannelServer({
      environment: { CODEXHOST_DATA_DIR: dir },
      directory: path.join(dir, "client-hosts"),
      target: {
        clientEvents: new ClientChannelEvents(),
        handleClientRequest: async () => ({ error: { code: -32601, message: "unsupported" } }),
        clientSnapshot: async () => {
          throw new Error("unused");
        },
        respondClient: async () => ({ resolved: false }),
      },
      peerWatchNudge: (params) => registry.handlePeerWatchNudgeChannelRequest(params),
    });
    cleanups.push(() => channel.close());

    const cliEnv: NodeJS.ProcessEnv = {
      CODEXHOST_RUNTIME_ENDPOINT: server.endpoint,
      CODEXHOST_RUNTIME_TOKEN: "secret-token",
      CODEXHOST_THREAD_ID: "local-parent",
    };

    // 1. CLI delegate start --host --watch true uses A-side local-parent (not peer:<hash> from B).
    const started = await runCli(
      [
        "delegate",
        "start",
        "--host",
        remoteHostId,
        "--harness",
        "pi",
        "--cwd",
        "/remote/repo",
        "--task",
        "run build",
        "--watch",
        "true",
      ],
      cliEnv,
    );
    expect(started.code).toBe(0);
    const startJson = JSON.parse(started.stdout);
    expect(startJson.hostId).toBe(remoteHostId);
    expect(startJson.watch).toMatchObject({
      hostId: remoteHostId,
      threadId: "remote-t1",
      notifyThreadId: "local-parent",
      state: "watching",
    });

    // 2. CLI thread send --watch true via thread:// link registers remote watch.
    const remoteLink2 = `thread://remote-t2?hostId=${encodeURIComponent(remoteHostId)}`;
    const sentCli = await runCli(
      ["thread", "send", remoteLink2, "--message", "check PR", "--watch", "true"],
      cliEnv,
    );
    expect(sentCli.code).toBe(0);
    expect(JSON.parse(sentCli.stdout).watch).toMatchObject({
      hostId: remoteHostId,
      threadId: "remote-t2",
      notifyThreadId: "local-parent",
      state: "watching",
    });

    // 3. External client MCP thread_watch registers remote watch targeting client:<name>.
    const extRoute = externalClientRouter({ api: registry, watchApi: registry, events: eventLog });
    const mcp = externalClientMcp(extRoute);
    const mcpReq = new PassThrough() as PassThrough & {
      method: string;
      headers: Record<string, string>;
    };
    mcpReq.method = "POST";
    mcpReq.headers = { "content-type": "application/json" };
    mcpReq.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "thread_watch", arguments: { thread: remoteLink2 } },
      }),
    );
    let mcpRaw = "";
    const mcpRes = {
      setHeader: vi.fn(),
      writeHead: () => mcpRes,
      end: (chunk?: string) => {
        if (chunk) mcpRaw += chunk;
      },
    };
    await mcp(
      {
        client: "ci-bot",
        scope: "dispatch",
        request: mcpReq as never,
        response: mcpRes as never,
      },
      new URL("http://127.0.0.1/mcp"),
    );
    const mcpReply = JSON.parse(mcpRaw);
    expect(mcpReply.result.isError).toBe(false);
    expect(mcpReply.result.structuredContent).toMatchObject({
      hostId: remoteHostId,
      threadId: "remote-t2",
      notifyThreadId: "client:ci-bot",
      state: "watching",
    });

    // 4. CLI thread watches compact output shows ?hostId= links.
    const watchesCli = await runCli(["thread", "watches", "--format", "compact"], cliEnv);
    expect(watchesCli.code).toBe(0);
    const watchesCompact = JSON.parse(watchesCli.stdout).watches as Array<{
      thread: string;
      notify: string;
    }>;
    expect(watchesCompact).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          thread: `thread://remote-t1?hostId=${encodeURIComponent(remoteHostId)}`,
          notify: "codex://threads/local-parent",
        }),
        expect.objectContaining({
          thread: remoteLink2,
          notify: "client:ci-bot",
        }),
      ]),
    );

    // 5. Transition remote-t1 to completed and wake via Client Channel PEER_WATCH_NUDGE_METHOD (long before 60s fallback poll!).
    remoteState.set("remote-t1", snapshot("remote-t1", "completed", { title: "Remote Build" }));
    const nudgeResp = await fetch(`http://127.0.0.1:${channel.descriptor.port}/v1/rpc`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${channel.descriptor.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        method: PEER_WATCH_NUDGE_METHOD,
        params: { hostId: remoteHostId, threadId: "remote-t1" },
      }),
    });
    expect(nudgeResp.status).toBe(200);
    expect(await nudgeResp.json()).toEqual({ result: { ok: true } });

    await waitFor(() => sent.length === 1);
    const parsedNotice = parseThreadWatchNotice(sent[0]!.message);
    expect(parsedNotice).toEqual([
      {
        hostId: remoteHostId,
        threadId: "remote-t1",
        label: "Remote Build",
        outcome: "completed",
      },
    ]);

    // 6. Transition remote-t2 to needsInput and wake via host-wide nudge (Peer reconnect/hello).
    remoteState.set(
      "remote-t2",
      snapshot("remote-t2", "running", {
        title: "Remote Review",
        pendingQuestions: [
          {
            interactionId: "q-42",
            kind: "requestUserInput",
            turnId: "turn-2",
            request: { questions: [] },
          },
        ],
      }),
    );
    registry.nudgeRemoteWatch(remoteHostId);

    await waitFor(
      async () => sent.length === 2 && (await eventLog.read("ci-bot", 0)).events.length === 1,
    );
    const parsedNeedsInput = parseThreadWatchNotice(sent[1]!.message);
    expect(parsedNeedsInput).toEqual([
      {
        hostId: remoteHostId,
        threadId: "remote-t2",
        label: "Remote Review",
        outcome: "needsInput",
        note: expect.stringContaining(`codexhost thread read ${remoteLink2}`),
      },
    ]);
    expect(parsedNeedsInput?.[0]?.note).toContain(`codexhost thread answer ${remoteLink2}`);

    const clientEvents = (await eventLog.read("ci-bot", 0)).events;
    expect(clientEvents[0]).toMatchObject({
      type: "watch",
      hostId: remoteHostId,
      threadId: "remote-t2",
      outcome: "needsInput",
      interactionId: "q-42",
      deepLink: remoteLink2,
    });
  });

  it("observes a watch set again when a Peer nudge arrives during an in-flight read", async () => {
    vi.useFakeTimers();
    const hostId = "remote-peer:peer-b";
    const read = vi.fn(async () => snapshot("child", "running"));
    const sent: Array<{ threadId: string; message: string }> = [];
    const registry = new DelegationControlRegistry({
      remotePeer: { listHosts: async () => ({ hosts: [] }), call: async () => read() },
    });
    registry.register(
      createLocalRegistration({
        threads: new Map([["lead", snapshot("lead", "completed")]]),
        sent,
      }),
    );
    try {
      await registry.watchAll({ notifyThreadId: "lead", members: [{ threadId: "child", hostId }] });
      const late = Promise.withResolvers<DelegationThreadSnapshot>();
      read
        .mockImplementationOnce(() => late.promise)
        .mockResolvedValue(snapshot("child", "completed"));
      registry.nudgeRemoteWatch(hostId, "child");
      await vi.advanceTimersByTimeAsync(1);
      registry.nudgeRemoteWatch(hostId, "child");
      await vi.advanceTimersByTimeAsync(1);
      expect(sent).toHaveLength(0);
      late.resolve(snapshot("child", "running"));
      await vi.advanceTimersByTimeAsync(5);
      expect(sent).toHaveLength(1);
      expect(parseThreadWatchAllNotice(sent[0]!.message)).toMatchObject({
        reason: "allCompleted",
        members: [{ threadId: "child", hostId, state: "completed" }],
      });
    } finally {
      registry.close();
      vi.useRealTimers();
    }
  });

  it("coordinates remote cancel and send --interrupt with remote watches", async () => {
    const remoteHostId = "remote-peer:peer-b";
    let remoteStatus: DelegationThreadSnapshot["status"] = "running";
    let cancelAccepted = false;
    let releaseInterruptSend!: () => void;

    const remotePeer: RemotePeerDelegationClient = {
      listHosts: async () => ({ hosts: [] }),
      call: vi.fn(async (req) => {
        if (req.operation === "read") {
          return snapshot(req.input.threadId as string, remoteStatus);
        }
        if (req.operation === "cancel") {
          return {
            threadId: req.input.threadId as string,
            turnId: "turn-1",
            harnessId: "pi",
            cancelled: cancelAccepted,
          };
        }
        if (req.operation === "send") {
          // Simulate transient interrupted state on B while interrupt+resend is in progress.
          remoteStatus = "interrupted";
          await new Promise<void>((resolve) => {
            releaseInterruptSend = resolve;
          });
          remoteStatus = "running";
          return {
            threadId: req.input.threadId as string,
            turnId: "turn-2",
            harnessId: "pi",
            status: "running",
            next: { read: "", wait: "" },
          };
        }
        throw new Error(`Unexpected op ${req.operation}`);
      }),
    };

    const localThreads = new Map([["local-parent", snapshot("local-parent", "completed")]]);
    const sent: Array<{ threadId: string; message: string }> = [];
    const registry = new DelegationControlRegistry({
      remotePeer,
      watchOptions: { pollIntervalMs: 20, remotePollIntervalMs: 60_000 },
    });
    cleanups.push(() => registry.close());
    registry.register(createLocalRegistration({ threads: localThreads, sent }));

    await registry.watch({
      hostId: remoteHostId,
      threadId: "remote-t1",
      notifyThreadId: "local-parent",
      timeoutMs: 60_000,
    });

    // Remote send --interrupt holds notifications and suppresses transient interrupted state.
    const interruptPromise = registry.send({
      hostId: remoteHostId,
      threadId: "remote-t1",
      message: "change course",
      interrupt: true,
    });
    await waitFor(() => typeof releaseInterruptSend === "function");
    registry.nudgeRemoteWatch(remoteHostId, "remote-t1");
    await new Promise((resolve) => setTimeout(resolve, 60));
    releaseInterruptSend();
    await interruptPromise;
    expect(sent).toHaveLength(0);
    expect((await registry.watches()).watches).toHaveLength(1);

    // Rejected cancel keeps the remote watch.
    cancelAccepted = false;
    await registry.cancel({ hostId: remoteHostId, threadId: "remote-t1" });
    expect((await registry.watches()).watches).toHaveLength(1);

    // Accepted cancel removes the remote watch.
    cancelAccepted = true;
    await registry.cancel({ hostId: remoteHostId, threadId: "remote-t1" });
    expect((await registry.watches()).watches).toHaveLength(0);
  });

  it("isolates slow/hung remote reads from local watches and enforces remote unreadable grace", async () => {
    const remoteHostId = "remote-peer:slow-peer";
    const localThreads = new Map<string, DelegationThreadSnapshot>([
      ["local-parent", snapshot("local-parent", "completed")],
      ["local-child", snapshot("local-child", "running", { title: "Fast Local" })],
    ]);
    const sent: Array<{ threadId: string; message: string }> = [];
    let remoteReadStarted = false;

    const remotePeer: RemotePeerDelegationClient = {
      listHosts: async () => ({ hosts: [] }),
      call: vi.fn(async (req, options) => {
        if (req.operation === "read") {
          if (!remoteReadStarted) {
            // Initial registration read succeeds quickly.
            remoteReadStarted = true;
            return snapshot("remote-slow", "running", { title: "Slow Remote" });
          }
          // Subsequent background reads hang until aborted by per-read timeout.
          return await new Promise((_resolve, reject) => {
            options?.signal?.addEventListener("abort", () =>
              reject(
                new DelegationControlError("RUNTIME_UNREACHABLE", "timed out", { timedOut: true }),
              ),
            );
          });
        }
        throw new Error(`Unexpected op ${req.operation}`);
      }),
    };

    const registry = new DelegationControlRegistry({
      remotePeer,
      watchOptions: {
        pollIntervalMs: 20,
        remotePollIntervalMs: 30,
        remoteReadTimeoutMs: 120,
        remoteUnreadableGraceMs: 250,
      },
    });
    cleanups.push(() => registry.close());
    registry.register(createLocalRegistration({ threads: localThreads, sent }));

    await registry.watch({
      hostId: remoteHostId,
      threadId: "remote-slow",
      notifyThreadId: "local-parent",
      timeoutMs: 60_000,
    });
    await registry.watch({
      threadId: "local-child",
      notifyThreadId: "local-parent",
      timeoutMs: 60_000,
    });

    // Trigger remote background read (which hangs for 120ms) and complete local-child immediately.
    registry.nudgeRemoteWatch(remoteHostId, "remote-slow");
    localThreads.set("local-child", snapshot("local-child", "completed", { title: "Fast Local" }));

    // Local child notification must arrive quickly without waiting for the slow remote peer!
    const startedAt = Date.now();
    await waitFor(() => sent.some((item) => item.message.includes("thread://local-child")));
    expect(Date.now() - startedAt).toBeLessThan(100);

    // Eventually sustained remote timeouts hit remote unreadable grace and deliver unreadable notice.
    await waitFor(
      () =>
        sent.some(
          (item) => item.message.includes("remote-slow") && item.message.includes("unreadable"),
        ),
      2_000,
    );
  });

  it("preserves remote terminal status across Host A restart and loads legacy hostless watch files", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ch-cross-restart-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const watchDir = path.join(dir, "watches");
    const remoteHostId = "remote-peer:peer-b";

    // Write a legacy watch record (no hostId) owned by a dead pid to verify backward compatibility.
    const store1 = new FileDelegationWatchStore(watchDir);
    await store1.save({
      id: "11111111-1111-4111-8111-111111111111",
      hostId: remoteHostId,
      threadId: "remote-t1",
      notifyThreadId: "local-parent",
      state: "watching",
      registeredAt: new Date().toISOString(),
      timeoutMs: 60_000,
      deadline: Date.now() + 60_000,
      title: "Remote Job",
    });
    // Rewrite both records with an exited owner pid so the new Runtime adopts them as after a restart.
    const deadOwner = { pid: 999_999, boot: 1 };
    await writeFile(
      path.join(watchDir, "11111111-1111-4111-8111-111111111111.json"),
      JSON.stringify({
        formatVersion: 1,
        owner: deadOwner,
        watch: {
          id: "11111111-1111-4111-8111-111111111111",
          hostId: remoteHostId,
          threadId: "remote-t1",
          notifyThreadId: "local-parent",
          state: "watching",
          registeredAt: new Date().toISOString(),
          timeoutMs: 60_000,
          deadline: Date.now() + 60_000,
          title: "Remote Job",
        },
      }),
    );
    await writeFile(
      path.join(watchDir, "22222222-2222-4222-8222-222222222222.json"),
      JSON.stringify({
        formatVersion: 1,
        owner: deadOwner,
        watch: {
          id: "22222222-2222-4222-8222-222222222222",
          threadId: "local-t1",
          notifyThreadId: "local-parent",
          state: "watching",
          registeredAt: new Date().toISOString(),
          timeoutMs: 60_000,
          deadline: Date.now() + 60_000,
          title: "Local Job",
        },
      }),
    );

    const localThreads = new Map<string, DelegationThreadSnapshot>([
      ["local-parent", snapshot("local-parent", "completed")],
      ["local-t1", snapshot("local-t1", "completed", { title: "Local Job" })],
    ]);
    const sent: Array<{ threadId: string; message: string }> = [];
    const remotePeer: RemotePeerDelegationClient = {
      listHosts: async () => ({ hosts: [] }),
      call: vi.fn(async () => snapshot("remote-t1", "completed", { title: "Remote Job" })),
    };

    const restarted = new DelegationControlRegistry({
      remotePeer,
      watchStore: new FileDelegationWatchStore(watchDir),
      watchOptions: { pollIntervalMs: 20, remotePollIntervalMs: 60_000 },
    });
    cleanups.push(() => restarted.close());
    restarted.register(createLocalRegistration({ threads: localThreads, sent }));

    await waitFor(() => {
      const allText = sent.map((s) => s.message).join("\n");
      return allText.includes("remote-t1") && allText.includes("local-t1");
    });

    const entries = sent.flatMap((s) => parseThreadWatchNotice(s.message) ?? []);
    // Local watch crossed restart -> rewritten to interrupted.
    expect(entries.find((entry) => entry.threadId === "local-t1")).toMatchObject({
      outcome: "interrupted",
    });
    // Remote watch reports Peer B's true terminal status (completed), never falsely interrupted!
    expect(entries.find((entry) => entry.threadId === "remote-t1")).toEqual({
      hostId: remoteHostId,
      threadId: "remote-t1",
      label: "Remote Job",
      outcome: "completed",
    });
  });

  it("enforces security boundaries: 1-hop auth, local-only --notify, non-peer rejection, and conflicting hostId", async () => {
    const remoteHostId = "remote-peer:peer-b";
    const localThreads = new Map<string, DelegationThreadSnapshot>([
      ["local-parent", snapshot("local-parent", "completed")],
      ["remote-origin-thread", snapshot("remote-origin-thread", "running")],
    ]);
    const remotePeer: RemotePeerDelegationClient = {
      listHosts: async () => ({ hosts: [] }),
      call: vi.fn(async () => snapshot("remote-t1", "running")),
    };
    const registry = new DelegationControlRegistry({ remotePeer });
    cleanups.push(() => registry.close());
    registry.register(createLocalRegistration({ threads: localThreads }));
    registry.markRemoteOriginThread("remote-origin-thread", 1);

    // 1. 1-hop rejects remotely initiated thread from watching another peer.
    await expect(
      routeDelegationRequest(
        { api: registry, watchApi: registry },
        "/v1/thread/watch",
        {
          hostId: remoteHostId,
          threadId: "remote-t1",
          notifyThreadId: "local-parent",
          timeoutMs: 10_000,
        },
        { kind: "agent", boundThreadId: "remote-origin-thread" },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // 2. Rejects cross-host --notify in HTTP and CLI.
    await expect(
      routeDelegationRequest({ api: registry, watchApi: registry }, "/v1/thread/watch", {
        hostId: remoteHostId,
        threadId: "remote-t1",
        notifyThreadId: `thread://remote-n1?hostId=${encodeURIComponent(remoteHostId)}`,
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED" });

    const server = await startDelegationControlServer({
      token: "secret-token",
      api: registry,
      watchApi: registry,
    });
    cleanups.push(() => server.close());
    const cliEnv: NodeJS.ProcessEnv = {
      CODEXHOST_RUNTIME_ENDPOINT: server.endpoint,
      CODEXHOST_RUNTIME_TOKEN: "secret-token",
      CODEXHOST_THREAD_ID: "local-parent",
    };

    const badNotifyCli = await runCli(
      [
        "thread",
        "watch",
        "remote-t1",
        "--host",
        remoteHostId,
        "--notify",
        `thread://remote-n1?hostId=${encodeURIComponent(remoteHostId)}`,
      ],
      cliEnv,
    );
    expect(badNotifyCli.code).toBe(1);
    expect(JSON.parse(badNotifyCli.stderr).error.code).toBe("UNSUPPORTED");

    // 3. Rejects non-peer remote hosts (remote-ssh:box) in CLI and HTTP.
    const sshCli = await runCli(["thread", "watch", "t1", "--host", "remote-ssh:box"], cliEnv);
    expect(sshCli.code).toBe(1);
    expect(JSON.parse(sshCli.stderr).error.code).toBe("UNSUPPORTED");

    // 4. Rejects conflicting --host vs thread://?hostId=.
    const conflictCli = await runCli(
      [
        "thread",
        "watch",
        `thread://remote-t1?hostId=${encodeURIComponent(remoteHostId)}`,
        "--host",
        "remote-peer:other",
      ],
      cliEnv,
    );
    expect(conflictCli.code).toBe(1);
    expect(JSON.parse(conflictCli.stderr).error.code).toBe("INVALID_ARGUMENT");
  });

  it("falls back to parentThreadId as callerThreadId in remote startWithWatch under shared native token with multiple active threads", async () => {
    const remoteHostId = "remote-peer:peer-b";
    const localThreads = new Map<string, DelegationThreadSnapshot>([
      ["native-1", snapshot("native-1", "completed", { title: "Native One" })],
      ["native-2", snapshot("native-2", "running", { title: "Native Two" })],
    ]);
    const remotePeer: RemotePeerDelegationClient = {
      listHosts: async () => ({ hosts: [] }),
      call: vi.fn(async (req) => {
        if (req.operation === "start") {
          return {
            delegationId: "del-shared",
            threadId: "remote-shared-1",
            turnId: "turn-1",
            harnessId: "pi",
            deepLink: "codex://threads/remote-shared-1",
            status: "running",
            parentThreadId: "peer:opaque-from-b",
            next: { read: "", wait: "" },
          };
        }
        if (req.operation === "read") {
          return snapshot(req.input.threadId as string, "running");
        }
        throw new Error(`Unexpected op ${req.operation}`);
      }),
    };

    const registry = new DelegationControlRegistry({
      remotePeer,
      watchOptions: { pollIntervalMs: 30, remotePollIntervalMs: 60_000 },
    });
    cleanups.push(() => registry.close());
    registry.register(
      createLocalRegistration({
        threads: localThreads,
        activeNativeThreadIds: () => ["native-1", "native-2"],
      }),
    );

    const started = (await routeDelegationRequest(
      { api: registry, watchApi: registry },
      "/v1/delegate/start",
      {
        hostId: remoteHostId,
        harnessId: "pi",
        cwd: "/remote/repo",
        task: "shared native start",
        parentThreadId: "native-1",
        watchTimeoutMs: 5_000,
      },
      { kind: "agent" },
    )) as { watch?: unknown };

    expect(started.watch).toMatchObject({
      hostId: remoteHostId,
      threadId: "remote-shared-1",
      notifyThreadId: "native-1",
      state: "watching",
    });
  });

  it("re-reads instead of emitting timedOut when a pre-deadline remote read resolves after deadline", async () => {
    const remoteHostId = "remote-peer:peer-b";
    const localThreads = new Map<string, DelegationThreadSnapshot>([
      ["local-parent", snapshot("local-parent", "completed")],
    ]);
    const sent: Array<{ threadId: string; message: string }> = [];
    let readCount = 0;
    let releasePreDeadlineRead!: () => void;

    const remotePeer: RemotePeerDelegationClient = {
      listHosts: async () => ({ hosts: [] }),
      call: vi.fn(async (req) => {
        if (req.operation !== "read") throw new Error(`Unexpected op ${req.operation}`);
        readCount += 1;
        if (readCount === 1) {
          // Registration read.
          return snapshot("remote-race", "running", { title: "Race Task" });
        }
        if (readCount === 2) {
          // Pre-deadline observation that resolves only after the deadline has passed.
          await new Promise<void>((resolve) => {
            releasePreDeadlineRead = resolve;
          });
          return snapshot("remote-race", "running", { title: "Race Task" });
        }
        // Fresh post-deadline read sees the real completion.
        return snapshot("remote-race", "completed", { title: "Race Task" });
      }),
    };

    const registry = new DelegationControlRegistry({
      remotePeer,
      watchOptions: { pollIntervalMs: 15, remotePollIntervalMs: 60_000 },
    });
    cleanups.push(() => registry.close());
    registry.register(createLocalRegistration({ threads: localThreads, sent }));

    await registry.watch({
      hostId: remoteHostId,
      threadId: "remote-race",
      notifyThreadId: "local-parent",
      timeoutMs: 120,
    });

    // Launch a read before deadline, wait until after deadline, nudge, then release the stale running reply.
    registry.nudgeRemoteWatch(remoteHostId, "remote-race");
    await waitFor(() => typeof releasePreDeadlineRead === "function");
    await new Promise((resolve) => setTimeout(resolve, 150));
    registry.nudgeRemoteWatch(remoteHostId, "remote-race");
    releasePreDeadlineRead();

    await waitFor(() => sent.length === 1);
    const parsed = parseThreadWatchNotice(sent[0]!.message);
    expect(parsed).toEqual([
      {
        hostId: remoteHostId,
        threadId: "remote-race",
        label: "Race Task",
        outcome: "completed",
      },
    ]);
    expect(readCount).toBeGreaterThanOrEqual(3);
  });

  it("does not schedule overlapping ticks while async client event delivery is in progress", async () => {
    const remoteHostId = "remote-peer:peer-b";
    const remoteStatus = new Map<string, DelegationThreadSnapshot["status"]>([
      ["remote-1", "running"],
      ["remote-2", "running"],
    ]);
    let releaseFirstAppend!: () => void;
    let releaseSecondRead!: () => void;
    let secondReadCount = 0;
    const appended: Array<{ client: string; events: readonly { threadId: string }[] }> = [];

    const slowClientEvents = {
      append: vi.fn(async (client: string, events: readonly { threadId: string }[]) => {
        appended.push({ client, events: [...events] });
        if (appended.length === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstAppend = resolve;
          });
        }
      }),
    };

    const remotePeer: RemotePeerDelegationClient = {
      listHosts: async () => ({ hosts: [] }),
      call: vi.fn(async (req) => {
        if (req.operation !== "read") throw new Error(`Unexpected op ${req.operation}`);
        const id = req.input.threadId as string;
        if (id === "remote-2") {
          secondReadCount += 1;
          if (secondReadCount === 2) {
            await new Promise<void>((resolve) => {
              releaseSecondRead = resolve;
            });
          }
        }
        return snapshot(id, remoteStatus.get(id) ?? "running");
      }),
    };

    const registry = new DelegationControlRegistry({
      remotePeer,
      clientEvents: slowClientEvents,
      watchOptions: { pollIntervalMs: 15, remotePollIntervalMs: 60_000 },
    });
    cleanups.push(() => registry.close());

    await registry.watch({
      hostId: remoteHostId,
      threadId: "remote-1",
      notifyThreadId: "client:slow-bot",
      timeoutMs: 60_000,
    });
    await registry.watch({
      hostId: remoteHostId,
      threadId: "remote-2",
      notifyThreadId: "client:slow-bot",
      timeoutMs: 60_000,
    });

    // Complete remote-1 so #tick() enters slowClientEvents.append (staying in #ticking === true).
    remoteStatus.set("remote-1", "completed");
    registry.nudgeRemoteWatch(remoteHostId, "remote-1");
    registry.nudgeRemoteWatch(remoteHostId, "remote-2");
    await waitFor(
      () => typeof releaseFirstAppend === "function" && typeof releaseSecondRead === "function",
    );

    // While #ticking is still true, finish remote-2's background read (which invokes #schedule() in finally)
    // and send a nudge for remote-2.
    releaseSecondRead();
    await new Promise((resolve) => setTimeout(resolve, 60));

    // Must not have started a concurrent tick that re-delivers remote-1!
    expect(slowClientEvents.append).toHaveBeenCalledTimes(1);

    // Now finish remote-2, nudge while still ticking, and release the first append.
    remoteStatus.set("remote-2", "completed");
    registry.nudgeRemoteWatch(remoteHostId, "remote-2");
    releaseFirstAppend();

    await waitFor(() => appended.length === 2);
    expect(appended[0]?.events.map((e) => e.threadId)).toEqual(["remote-1"]);
    expect(appended[1]?.events.map((e) => e.threadId)).toEqual(["remote-2"]);
  });
});

it("registers and revokes a fixed roster through the CLI, isolated from single watches", async () => {
  const threads = new Map(["lead", "a", "b"].map((id) => [id, snapshot(id, "running")]));
  const registry = new DelegationControlRegistry();
  registry.register(createLocalRegistration({ threads, activeNativeThreadIds: () => ["lead"] }));
  const server = await startDelegationControlServer({
    token: "secret",
    api: registry,
    watchApi: registry,
  });
  const env = {
    CODEXHOST_RUNTIME_ENDPOINT: server.endpoint,
    CODEXHOST_RUNTIME_TOKEN: "secret",
    CODEX_THREAD_ID: "lead",
  };
  try {
    const cmd = [
      "thread",
      "watch-all",
      "a",
      "b",
      "--notify",
      "lead",
      "--turn",
      "a=first",
      "--turn",
      "b=turn-1",
      "--request-id",
      "key",
    ];
    const response = await runCli(cmd, env);
    expect(response.code, response.stderr).toBe(0);
    const set = JSON.parse(response.stdout);
    expect(set).toMatchObject({
      members: [
        { threadId: "a", state: "pending" },
        { threadId: "b", state: "running" },
      ],
    });
    expect(JSON.parse((await runCli([...cmd, "--format", "compact"], env)).stdout)).toMatchObject({
      watchSetId: set.watchSetId,
      notify: "codex://threads/lead",
    });
    await registry.watch({ threadId: "a", notifyThreadId: "lead", timeoutMs: 10000 });
    expect(
      (await registry.unwatch({ threadId: "a", notifyThreadId: "lead" })).removed,
    ).toHaveLength(1);
    const post = async (token: string, body: object) =>
      (
        await fetch(server.endpoint + "/v1/thread/watch-set", {
          method: "POST",
          headers: { authorization: "Bearer " + token },
          body: JSON.stringify(body),
        })
      ).json();
    expect(
      await post("secret", { watchSetId: set.watchSetId, callerThreadId: "lead" }),
    ).toMatchObject({ deliveryState: "watching" });
    expect(
      await post(boundDelegationToken("secret", "other"), {
        watchSetId: set.watchSetId,
        notifyThreadId: "lead",
        callerThreadId: "lead",
      }),
    ).toMatchObject({ error: { code: "FORBIDDEN" } });
    expect(
      await post("secret", {
        watchSetId: set.watchSetId,
        notifyThreadId: "lead",
        callerThreadId: "inactive",
      }),
    ).toMatchObject({ error: { code: "FORBIDDEN" } });
    expect(await post("secret", { watchSetId: set.watchSetId })).toMatchObject({
      error: { code: "FORBIDDEN" },
    });
    await registry.watch({ threadId: "a", notifyThreadId: "lead", timeoutMs: 10000 });
    expect(
      JSON.parse((await runCli(["thread", "unwatch-all", set.watchSetId], env)).stdout),
    ).toMatchObject({ removed: true, inFlight: false });
    expect((await registry.watches()).watches).toHaveLength(1);
  } finally {
    registry.close();
    await server.close();
  }
});

it("requires bound receiver identities when two native Threads share a Runtime token", async () => {
  const owners = ["lead", "other"];
  const threads = new Map([...owners, "child"].map((id) => [id, snapshot(id, "running")]));
  const registry = new DelegationControlRegistry();
  registry.register(createLocalRegistration({ threads, activeNativeThreadIds: () => owners }));
  const server = await startDelegationControlServer({
    token: "shared",
    api: registry,
    watchApi: registry,
  });
  const post = async (route: string, token: string, body: object) =>
    (
      await fetch(server.endpoint + "/v1/thread/" + route, {
        method: "POST",
        headers: { authorization: "Bearer " + token },
        body: JSON.stringify(body),
      })
    ).json();
  const members = [{ threadId: "child" }];
  const forbidden = { error: { code: "FORBIDDEN" } };
  try {
    for (const notifyThreadId of owners) {
      const token = boundDelegationToken("shared", notifyThreadId);
      const successor = owners.find((id) => id !== notifyThreadId)!;
      const other = boundDelegationToken("shared", successor);
      const receiver = { notifyThreadId, callerThreadId: notifyThreadId };
      const register = { ...receiver, members, requestId: notifyThreadId };
      const set = await post("watch-all", token, register);
      expect(set).toMatchObject({ notifyThreadId, deliveryState: "watching" });
      const lookup = { ...receiver, watchSetId: set.watchSetId };
      for (const denied of ["shared", other]) {
        expect(await post("watch-all", denied, { ...receiver, members })).toMatchObject(forbidden);
        expect(await post("watch-all", denied, register)).toMatchObject(forbidden);
        expect(await post("watch-set", denied, lookup)).toMatchObject(forbidden);
        expect(await post("unwatch-all", denied, lookup)).toMatchObject(forbidden);
      }
      const shared = { kind: "agent" as const };
      await expect(
        registry.listWatchSetSnapshots(attachCallerAuthContext({ ...receiver }, shared)),
      ).rejects.toMatchObject(forbidden.error);
      await expect(
        registry.subscribeWatchSet(attachCallerAuthContext({ ...lookup }, shared), vi.fn()),
      ).rejects.toMatchObject(forbidden.error);
      const move = {
        fromNotifyThreadId: notifyThreadId,
        toNotifyThreadId: successor,
        watchSetIds: [set.watchSetId],
        callerThreadId: notifyThreadId,
      };
      await expect(
        registry.rebindNotifyThread(attachCallerAuthContext(move, shared)),
      ).rejects.toMatchObject(forbidden.error);
      expect(await post("watch-all", token, register)).toMatchObject({
        watchSetId: set.watchSetId,
      });
      expect(await post("watch-set", token, lookup)).toMatchObject({ notifyThreadId });
      const ownerAuth = { kind: "agent" as const, boundThreadId: notifyThreadId };
      const successorAuth = { kind: "agent" as const, boundThreadId: successor };
      await expect(
        registry.rebindNotifyThread(attachCallerAuthContext({ ...move }, successorAuth)),
      ).rejects.toMatchObject(forbidden.error);
      const listener = vi.fn();
      await registry.subscribeWatchSet(attachCallerAuthContext({ ...lookup }, ownerAuth), listener);
      await registry.rebindNotifyThread(attachCallerAuthContext({ ...move }, ownerAuth));
      expect(listener).toHaveBeenCalledWith(undefined);
      expect(await post("watch-set", token, lookup)).toMatchObject(forbidden);
      await registry.rebindNotifyThread(
        attachCallerAuthContext(
          {
            fromNotifyThreadId: successor,
            toNotifyThreadId: notifyThreadId,
            watchSetIds: [set.watchSetId],
          },
          successorAuth,
        ),
      );
      expect(await post("unwatch-all", token, lookup)).toMatchObject({ removed: true });
    }
  } finally {
    registry.close();
    await server.close();
  }
});

it("authenticates MCP set tools, read-only snapshots and client cancellation events", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "watch-set-client-"));
  const clients = new ExternalClientRegistry(path.join(directory, "clients.json"));
  const { token } = await clients.add("agent");
  const stranger = await clients.add("other", "read");
  const events = new ClientEventLog({
    directory: path.join(directory, "events"),
    retentionDays: 1,
  });
  const registry = new DelegationControlRegistry({
    clientEvents: events,
    watchOptions: { pollIntervalMs: 10 },
  });
  const registration = createLocalRegistration({
    threads: new Map([["a", snapshot("a", "running")]]),
  });
  registration.cancel = async () => ({
    threadId: "a",
    turnId: "turn-1",
    harnessId: "pi",
    cancelled: true,
  });
  registry.register(registration);
  const route = externalClientRouter({ api: registry, watchApi: registry, events });
  const server = await startExternalClientServer({
    clients,
    port: 0,
    descriptorPath: path.join(directory, "endpoint.json"),
    route,
    streams: { "/mcp": externalClientMcp(route) },
  });
  const tool = async (name: string, args: object, bearer = token) => {
    const response = await fetch(server.endpoint + "/mcp", {
      method: "POST",
      headers: { authorization: "Bearer " + bearer, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const { result } = await response.json();
    return result.isError ? JSON.parse(result.content[0].text) : result.structuredContent;
  };
  try {
    const input = { members: [{ threadId: "a" }] };
    const { watchSetId } = await tool("thread_watch_all", input);
    await clients.setScope("agent", "read");
    expect(await tool("thread_watch_set", { watchSetId })).toMatchObject({
      deliveryState: "watching",
      notifyThreadId: "client:agent",
    });
    expect(await tool("thread_unwatch_all", { watchSetId })).toMatchObject({
      error: { code: "FORBIDDEN" },
    });
    expect(await tool("thread_watch_all", input)).toMatchObject({ error: { code: "FORBIDDEN" } });
    expect(await tool("thread_watch_set", { watchSetId }, stranger.token)).toMatchObject({
      error: { code: "FORBIDDEN" },
    });
    await clients.setScope("agent", "dispatch");
    const second = await tool("thread_watch_all", input);
    expect(await tool("thread_unwatch_all", { watchSetId: second.watchSetId })).toMatchObject({
      removed: true,
    });
    await registry.cancel({ threadId: "a" });
    await waitFor(async () => (await events.read("agent", 0)).events.length > 0);
    expect((await events.read("agent", 0)).events).toMatchObject([
      {
        type: "watch-all",
        watchSetId,
        reason: "memberCancelled",
        members: [{ state: "cancelled" }],
      },
    ]);
  } finally {
    registry.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("requires the authenticated receiver before joining a keyed registration or reading its retained result", async () => {
  const threads = new Map([
    ["lead", snapshot("lead", "running")],
    ["child", snapshot("child", "completed")],
  ]);
  const runtime = createLocalRegistration({ threads });
  const entered = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const read = runtime.read.bind(runtime);
  runtime.read = async (input) => {
    if (input.threadId === "child") {
      entered.resolve();
      await resume.promise;
    }
    return read(input);
  };
  const registry = new DelegationControlRegistry();
  registry.register(runtime);
  const register = (boundThreadId: string) =>
    registry.watchAll(
      attachCallerAuthContext(
        { notifyThreadId: "lead", requestId: "key", members: [{ threadId: "child" }] },
        { kind: "agent", boundThreadId },
      ),
    );
  try {
    const owner = register("lead");
    await entered.promise;
    const duplicate = register("lead");
    const denied = register("other").then(
      () => "returned a snapshot",
      (error) => error.code,
    );
    // Allow the authorization check to finish while the owner's member read is suspended.
    await new Promise((resolve) => setImmediate(resolve));
    expect(await Promise.race([denied, Promise.resolve("joined pending registration")])).toBe(
      "FORBIDDEN",
    );
    resume.resolve();
    const result = await owner;
    expect(result.deliveryState).toBe("settled");
    expect(await duplicate).toEqual(result);
    await expect(register("other")).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await register("lead")).toEqual(result);
  } finally {
    resume.resolve();
    registry.close();
  }
});

it("polls only the history tail for unseen Turns and finds newly appended Turns", async () => {
  vi.useFakeTimers();
  const threads = new Map(["a", "lead"].map((id) => [id, snapshot(id, "running")]));
  const runtime = createLocalRegistration({ threads });
  let total = 300;
  const ranges: number[] = [];
  runtime.read = async (input) => {
    const current = threads.get(input.threadId)!;
    if (input.view !== "messages") return current;
    const to = input.to ?? total,
      from = Math.max(1, to - 9);
    ranges.push(to);
    return {
      ...current,
      totalTurns: total,
      from,
      to,
      turns: Array.from({ length: to - from + 1 }, (_, i) => ({
        turnNumber: to - i,
        turnId: String(to - i),
        status: "completed",
        messages: [],
      })),
    };
  };
  const registry = new DelegationControlRegistry({ watchOptions: { pollIntervalMs: 20 } });
  registry.register(runtime);
  try {
    const result = await registry.watchAll({
      notifyThreadId: "lead",
      members: [{ threadId: "a", turnId: "301" }],
    });
    expect(result.members[0]?.state).toBe("pending");
    expect(ranges.filter((to) => to === 10)).toHaveLength(1);
    ranges.length = 0;
    await vi.advanceTimersByTimeAsync(41);
    expect(new Set(ranges)).toEqual(new Set([300]));
    total = 302;
    await vi.advanceTimersByTimeAsync(41);
    expect(
      await registry.getWatchSetSnapshot(
        attachCallerAuthContext(
          { watchSetId: result.watchSetId, notifyThreadId: "lead" },
          { kind: "agent", boundThreadId: "lead" },
        ),
      ),
    ).toMatchObject({ reason: "allCompleted" });
  } finally {
    registry.close();
    vi.useRealTimers();
  }
});

it("runs cancel and interrupt while watch set adoption is pending and reconciles the cancel", async () => {
  const restored =
    Promise.withResolvers<import("../src/delegation-watch-set-store.js").PersistedWatchSet[]>();
  const registry = new DelegationControlRegistry({
    watchSetStore: { adopt: () => restored.promise, save: async () => {}, remove: async () => {} },
  });
  const runtime = createLocalRegistration({
    threads: new Map(["a", "b", "lead"].map((id) => [id, snapshot(id, "running")])),
  });
  runtime.cancel = async ({ threadId }) => ({
    threadId,
    turnId: "turn-1",
    harnessId: "pi",
    cancelled: true,
  });
  runtime.wait = async ({ threadId }) => ({
    ...snapshot(threadId, "interrupted"),
    timedOut: false,
  });
  registry.register(runtime);
  try {
    const actions = Promise.all([
      registry.cancel({ threadId: "a" }),
      registry.send({ threadId: "b", message: "continue", interrupt: true }),
    ]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(await Promise.race([actions, Promise.resolve("blocked")])).toMatchObject([
      { cancelled: true },
      { threadId: "b", status: "running" },
    ]);
    restored.resolve([
      {
        watchSetId: "set",
        revision: 1,
        notifyThreadId: "lead",
        members: ["a", "b"].map((threadId) => ({
          threadId,
          label: threadId,
          state: "running",
          lastObservedAt: null,
        })),
        deadline: Date.now() + 1000,
        deliveryState: "watching",
      },
    ]);
    expect(
      await registry.getWatchSetSnapshot(
        attachCallerAuthContext(
          { watchSetId: "set", notifyThreadId: "lead" },
          { kind: "agent", boundThreadId: "lead" },
        ),
      ),
    ).toMatchObject({
      reason: "memberCancelled",
      members: [{ state: "cancelled" }, { state: "running" }],
    });
  } finally {
    restored.resolve([]);
    registry.close();
  }
});
