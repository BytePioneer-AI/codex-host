import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, it } from "node:test";
import type { HostClientUpdate } from "@codexhost/desktop-control";
import {
  SCHEDULES_CAPABILITY,
  SCHEDULES_CHANGED_EVENT,
  SCHEDULES_CREATE_METHOD,
  SCHEDULES_DELETE_METHOD,
  SCHEDULES_GET_METHOD,
  SCHEDULES_LIST_METHOD,
  SCHEDULES_PAUSE_METHOD,
  SCHEDULES_RESET_BINDING_METHOD,
  SCHEDULES_RESUME_METHOD,
  SCHEDULES_RUNS_LIST_METHOD,
  SCHEDULES_RUN_NOW_METHOD,
  SCHEDULES_UPDATE_METHOD,
  type ScheduleRecord,
  type ScheduleRunRecord,
} from "@codexhost/shared-contracts";
import { serveChClientGateway } from "../src/ch-client-gateway.ts";
import { ChThreadView } from "../src/ch-thread-view.ts";
import { remoteGroupRoomId } from "../src/groups.ts";
import { peerEndpoint } from "../src/peer-manifest.ts";
import { remoteSessionId } from "../src/remote-sessions.ts";
import {
  WebSchedules,
  remoteScheduleId,
  remoteScheduleIdentity,
  type RemoteSchedulePeer,
  type ScheduleHostClient,
} from "../src/schedules.ts";
import {
  stateVectorKeysForEvent,
  stateVectorKeysForRealtimeEvent,
  stateVectorKeysForRpcMutation,
} from "../src/state-vector.ts";
import { EventHub, RpcError, RpcRegistry } from "../src/transport.ts";

const LOCAL_SCHED_ID = "11111111-1111-4111-8111-111111111111";
const REMOTE_SCHED_ID = "22222222-2222-4222-8222-222222222222";
const REMOTE_GROUP_SCHED_ID = "33333333-3333-4333-8333-333333333333";
const REMOTE_ROOM_ID = "44444444-4444-4444-8444-444444444444";
const PEER_HOST_ID = "remote-peer:peer-alpha";
const OLD_PEER_HOST_ID = "remote-peer:peer-legacy";
const NOW_MS = Date.parse("2026-06-15T10:00:00.000Z");

function makeSchedule(overrides: Partial<ScheduleRecord> = {}): ScheduleRecord {
  return {
    formatVersion: 1,
    id: LOCAL_SCHED_ID,
    name: "Local Job",
    prompt: "Check local build",
    enabled: true,
    status: "active",
    trigger: { kind: "every", intervalMinutes: 15, anchorAt: NOW_MS, timezone: "UTC" },
    target: { kind: "thread", threadId: "local-thread-1" },
    busyPolicy: "queue",
    misfirePolicy: "skip",
    silentNoReply: true,
    completedRuns: 0,
    consecutiveFailures: 0,
    runNumber: 0,
    checkedThrough: NOW_MS,
    nextRunAt: NOW_MS + 15 * 60_000,
    createdBy: "user",
    createdAt: NOW_MS,
    updatedAt: NOW_MS,
    ...overrides,
  };
}

function makeHostClient(
  handler: (method: string, params: Record<string, unknown>) => Promise<unknown>,
): {
  readonly client: ScheduleHostClient;
  readonly emitRealtime: (event: HostClientUpdate) => void;
} {
  const listeners = new Set<(event: HostClientUpdate) => void>();
  return {
    client: {
      request: <T>(method: string, params: Record<string, unknown>) =>
        handler(method, params) as Promise<T>,
      realtime: {
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    },
    emitRealtime: (event) => {
      for (const listener of listeners) listener(event);
    },
  };
}

describe("WebSchedules Peer Hub aggregation", () => {
  it("encodes/decodes canonical remote schedule IDs and rejects forged identities", () => {
    const encoded = remoteScheduleId(PEER_HOST_ID, REMOTE_SCHED_ID);
    assert.equal(encoded.startsWith("remote:"), true);
    assert.deepEqual(remoteScheduleIdentity(encoded), {
      hostId: PEER_HOST_ID,
      scheduleId: REMOTE_SCHED_ID,
    });
    assert.equal(remoteScheduleIdentity(LOCAL_SCHED_ID), undefined);

    const forgedCases = [
      "remote:not-valid-json",
      `remote:${Buffer.from(JSON.stringify(["local", REMOTE_SCHED_ID])).toString("base64url")}`,
      `remote:${Buffer.from(JSON.stringify([PEER_HOST_ID, "not-a-uuid"])).toString("base64url")}`,
      `remote:${Buffer.from(JSON.stringify(["bad-host", REMOTE_SCHED_ID])).toString("base64url")}`,
      `${encoded}=`,
    ];
    for (const forged of forgedCases) {
      assert.throws(() => remoteScheduleIdentity(forged), RpcError);
    }
  });

  it("aggregates local + online schedules-capable peers, projects targets, and degrades -32601 peers gracefully", async () => {
    const localSchedule = makeSchedule({ id: LOCAL_SCHED_ID, updatedAt: NOW_MS + 100 });
    const remoteThreadSchedule = makeSchedule({
      id: REMOTE_SCHED_ID,
      name: "Remote Thread Job",
      target: {
        kind: "new_thread",
        sessionMode: "reuse",
        boundThreadId: "peer-thread-9",
        harnessId: "pi",
        cwd: "/remote/repo",
      },
      updatedAt: NOW_MS + 200,
    });
    const remoteGroupSchedule = makeSchedule({
      id: REMOTE_GROUP_SCHED_ID,
      name: "Remote Group Job",
      target: {
        kind: "group",
        roomId: REMOTE_ROOM_ID,
        mentionMode: "room_default",
      },
      updatedAt: NOW_MS + 50,
    });

    const local = makeHostClient(async (method) => {
      if (method === SCHEDULES_LIST_METHOD) return { schedules: [localSchedule] };
      throw new Error(`unexpected local ${method}`);
    });
    const remoteAlpha = makeHostClient(async (method) => {
      if (method === SCHEDULES_LIST_METHOD) {
        return { schedules: [remoteThreadSchedule, remoteGroupSchedule] };
      }
      throw new Error(`unexpected remote ${method}`);
    });
    const legacyPeerReturning32601 = makeHostClient(async () => {
      const error = new Error("Method not found") as Error & { code?: number };
      error.code = -32601;
      throw error;
    });
    let capabilityDisabledCalled = false;
    const capabilityDisabledPeer = makeHostClient(async () => {
      capabilityDisabledCalled = true;
      return { schedules: [] };
    });

    const peers: RemoteSchedulePeer[] = [
      {
        hostId: PEER_HOST_ID,
        displayName: "Alpha",
        state: "connected",
        online: true,
        schedules: true,
        host: remoteAlpha.client,
      },
      {
        hostId: OLD_PEER_HOST_ID,
        displayName: "Legacy 32601",
        state: "connected",
        online: true,
        schedules: true,
        host: legacyPeerReturning32601.client,
      },
      {
        hostId: "remote-peer:peer-no-cap",
        displayName: "Old Manifest",
        state: "connected",
        online: true,
        schedules: false,
        host: capabilityDisabledPeer.client,
      },
    ];

    const events = new EventHub("/tmp");
    const rpc = new RpcRegistry();
    const schedules = new WebSchedules(local.client, events, {
      peers: () => peers,
      peer: (hostId) => peers.find((p) => p.hostId === hostId),
    });
    schedules.register(rpc);

    try {
      const reply = await rpc.dispatch(SCHEDULES_LIST_METHOD, { args: {} });
      assert.equal(reply.ok, true);
      if (!reply.ok) throw new Error("expected ok");
      const result = reply.value as { schedules: ScheduleRecord[]; failedHostIds?: string[] };
      assert.equal(capabilityDisabledCalled, false);
      assert.equal(result.failedHostIds, undefined);
      assert.deepEqual(
        result.schedules.map((s) => s.name),
        ["Remote Thread Job", "Local Job", "Remote Group Job"],
      );

      const [rThread, loc, rGroup] = result.schedules;
      assert.equal(loc!.hostId, undefined);
      assert.equal(loc!.id, LOCAL_SCHED_ID);

      assert.equal(rThread!.hostId, PEER_HOST_ID);
      assert.equal(rThread!.id, remoteScheduleId(PEER_HOST_ID, REMOTE_SCHED_ID));
      assert.equal(rThread!.target.kind, "new_thread");
      if (rThread!.target.kind === "new_thread") {
        assert.equal(rThread!.target.boundThreadId, remoteSessionId(PEER_HOST_ID, "peer-thread-9"));
      }

      assert.equal(rGroup!.hostId, PEER_HOST_ID);
      assert.equal(rGroup!.id, remoteScheduleId(PEER_HOST_ID, REMOTE_GROUP_SCHED_ID));
      assert.equal(rGroup!.target.kind, "group");
      if (rGroup!.target.kind === "group") {
        assert.equal(rGroup!.target.roomId, remoteGroupRoomId(PEER_HOST_ID, REMOTE_ROOM_ID));
      }
    } finally {
      schedules.close();
    }
  });

  it("routes all 10 schedule RPCs, unwraps remote target IDs on create/update, and forwards change events", async () => {
    const remoteCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const remoteRecord = makeSchedule({
      id: REMOTE_SCHED_ID,
      name: "Remote Target Job",
      target: { kind: "thread", threadId: "raw-peer-thread" },
    });
    const remoteRun: ScheduleRunRecord = {
      runId: "run-1",
      runNumber: 1,
      scheduleId: REMOTE_SCHED_ID,
      triggerKind: "manual",
      scheduledFor: NOW_MS,
      startedAt: NOW_MS,
      status: "completed",
      deliveryRef: { threadId: "raw-peer-thread", roomId: REMOTE_ROOM_ID },
    };

    const local = makeHostClient(async (method) => {
      throw new Error(`local should not be called for remote ops: ${method}`);
    });
    const remote = makeHostClient(async (method, params) => {
      remoteCalls.push({ method, params });
      switch (method) {
        case SCHEDULES_CREATE_METHOD:
        case SCHEDULES_GET_METHOD:
        case SCHEDULES_UPDATE_METHOD:
        case SCHEDULES_PAUSE_METHOD:
        case SCHEDULES_RESUME_METHOD:
        case SCHEDULES_RESET_BINDING_METHOD:
          return { schedule: remoteRecord };
        case SCHEDULES_DELETE_METHOD:
          return { deleted: true };
        case SCHEDULES_RUN_NOW_METHOD:
          return { runId: "run-1", runNumber: 1, status: "running" };
        case SCHEDULES_RUNS_LIST_METHOD:
          return { runs: [remoteRun] };
        default:
          throw new Error(`unexpected ${method}`);
      }
    });

    const peer: RemoteSchedulePeer = {
      hostId: PEER_HOST_ID,
      displayName: "Alpha",
      state: "connected",
      online: true,
      schedules: true,
      host: remote.client,
    };
    const peerListeners = new Set<(e: { hostId: string; scheduleId?: string }) => void>();
    const emitted: Array<{ event: string; payload: unknown }> = [];
    const events = {
      emit: (event: string, payload?: unknown) => {
        emitted.push({ event, payload });
      },
    };
    const rpc = new RpcRegistry();
    const schedules = new WebSchedules(local.client, events, {
      peers: () => [peer],
      peer: (hostId) => (hostId === PEER_HOST_ID ? peer : undefined),
      subscribe: (listener) => {
        peerListeners.add(listener);
        return () => peerListeners.delete(listener);
      },
    });
    schedules.register(rpc);

    try {
      const projectedId = remoteScheduleId(PEER_HOST_ID, REMOTE_SCHED_ID);

      // create targeting remote thread ID automatically routes to peer with unwrapped threadId
      const created = await rpc.dispatch(SCHEDULES_CREATE_METHOD, {
        args: {
          name: "Remote Target Job",
          prompt: "Ping",
          trigger: { kind: "every", intervalMinutes: 10, timezone: "UTC" },
          target: { kind: "thread", threadId: remoteSessionId(PEER_HOST_ID, "raw-peer-thread") },
        },
      });
      assert.equal(created.ok, true);
      assert.equal(remoteCalls[0]?.method, SCHEDULES_CREATE_METHOD);
      assert.deepEqual(remoteCalls[0]?.params.target, {
        kind: "thread",
        threadId: "raw-peer-thread",
      });
      if (created.ok) {
        assert.equal((created.value as { schedule: ScheduleRecord }).schedule.id, projectedId);
      }

      // create targeting remote group room ID also routes to peer with unwrapped roomId
      const createdGroup = await rpc.dispatch(SCHEDULES_CREATE_METHOD, {
        args: {
          name: "Remote Group Target",
          prompt: "Ping group",
          trigger: { kind: "every", intervalMinutes: 10, timezone: "UTC" },
          target: {
            kind: "group",
            roomId: remoteGroupRoomId(PEER_HOST_ID, REMOTE_ROOM_ID),
            mentionMode: "room_default",
          },
        },
      });
      assert.equal(createdGroup.ok, true);
      assert.deepEqual(remoteCalls[1]?.params.target, {
        kind: "group",
        roomId: REMOTE_ROOM_ID,
        mentionMode: "room_default",
      });

      // update rejecting local thread target on a remote schedule (never attribute local target to remote host)
      const crossHostUpdate = await rpc.dispatch(SCHEDULES_UPDATE_METHOD, {
        args: {
          id: projectedId,
          target: { kind: "thread", threadId: "local-native-thread" },
        },
      });
      assert.equal(crossHostUpdate.ok, false);

      // get, update, pause, resume, run-now, runs/list, reset-binding, delete
      assert.equal(
        (await rpc.dispatch(SCHEDULES_GET_METHOD, { args: { id: projectedId } })).ok,
        true,
      );
      assert.equal(
        (
          await rpc.dispatch(SCHEDULES_UPDATE_METHOD, {
            args: { id: projectedId, name: "Updated Name" },
          })
        ).ok,
        true,
      );
      assert.equal(
        (await rpc.dispatch(SCHEDULES_PAUSE_METHOD, { args: { id: projectedId } })).ok,
        true,
      );
      assert.equal(
        (await rpc.dispatch(SCHEDULES_RESUME_METHOD, { args: { id: projectedId } })).ok,
        true,
      );
      assert.equal(
        (await rpc.dispatch(SCHEDULES_RUN_NOW_METHOD, { args: { id: projectedId } })).ok,
        true,
      );
      const runs = await rpc.dispatch(SCHEDULES_RUNS_LIST_METHOD, {
        args: { scheduleId: projectedId, limit: 10 },
      });
      assert.equal(runs.ok, true);
      if (runs.ok) {
        const list = (runs.value as { runs: ScheduleRunRecord[] }).runs;
        assert.equal(list[0]!.scheduleId, projectedId);
        assert.deepEqual(list[0]!.deliveryRef, {
          threadId: remoteSessionId(PEER_HOST_ID, "raw-peer-thread"),
          roomId: remoteGroupRoomId(PEER_HOST_ID, REMOTE_ROOM_ID),
        });
      }
      assert.equal(
        (await rpc.dispatch(SCHEDULES_RESET_BINDING_METHOD, { args: { id: projectedId } })).ok,
        true,
      );
      assert.equal(
        (await rpc.dispatch(SCHEDULES_DELETE_METHOD, { args: { id: projectedId } })).ok,
        true,
      );

      // Realtime schedule events from local & remote forward to EventHub
      emitted.length = 0;
      local.emitRealtime({
        type: "schedules-changed",
        scheduleId: LOCAL_SCHED_ID,
        cursor: { epoch: "ep-1", sequence: 1 },
      });
      for (const listener of peerListeners) {
        listener({ hostId: PEER_HOST_ID, scheduleId: REMOTE_SCHED_ID });
      }
      assert.deepEqual(emitted, [
        { event: SCHEDULES_CHANGED_EVENT, payload: { scheduleId: LOCAL_SCHED_ID } },
        { event: SCHEDULES_CHANGED_EVENT, payload: { scheduleId: projectedId } },
      ]);
    } finally {
      schedules.close();
    }
  });

  it("advertises schedules capability in peer manifest, gates legacy gateway streams, maps state-vector, and keeps sidebar metadata", async () => {
    // 1. Peer manifest capability
    const manifest = (await peerEndpoint(
      "GET",
      new URL("http://localhost/api/peer/v1/manifest"),
      {},
      { list: () => [] } as unknown as Parameters<typeof peerEndpoint>[3],
      new RpcRegistry(),
      "epoch-1",
      "1.0.0",
      { schedules: true },
    )) as { capabilities?: { schedules?: number } };
    assert.equal(manifest.capabilities?.schedules, 1);

    // 2. Gateway capability gating: hides schedules-changed for legacy clients while advancing cursor
    const runGateway = async (query: string) => {
      const frames: unknown[] = [];
      let listener: ((event: HostClientUpdate) => void) | undefined;
      const req = new EventEmitter() as IncomingMessage;
      req.method = "GET";
      req.url = `/api/ch/v1/events${query}`;
      req.headers = {};
      const res = new EventEmitter() as ServerResponse & {
        writableLength: number;
        writableEnded: boolean;
        destroyed: boolean;
        headersSent: boolean;
      };
      res.writableLength = 0;
      res.writableEnded = false;
      res.destroyed = false;
      res.headersSent = false;
      res.writeHead = (() => {
        res.headersSent = true;
        return res;
      }) as unknown as ServerResponse["writeHead"];
      res.write = ((chunk: string) => {
        const trimmed = chunk.trim();
        if (trimmed) frames.push(JSON.parse(trimmed));
        return true;
      }) as unknown as ServerResponse["write"];
      res.end = (() => {
        res.writableEnded = true;
        return res;
      }) as unknown as ServerResponse["end"];

      await serveChClientGateway(
        {
          request: async () => ({}),
          projects: async () => ({ projects: [], assignments: {}, projectless: [] }),
          pins: async () => [],
          close: () => {},
          realtime: {
            subscribe: (cb) => {
              listener = cb;
              return () => {};
            },
            request: async () => ({}),
            snapshot: async () => {
              throw new Error("unused");
            },
            respond: async () => ({ resolved: true }),
          },
        },
        req,
        res,
      );
      listener?.({
        type: "schedules-changed",
        scheduleId: LOCAL_SCHED_ID,
        cursor: { epoch: "ep-1", sequence: 7 },
      });
      res.emit("close");
      return frames;
    };

    assert.deepEqual(await runGateway(""), [
      { type: "hello", version: 1, cursor: { epoch: "ep-1", sequence: 7 }, reset: true },
    ]);
    assert.deepEqual(await runGateway(`?${SCHEDULES_CAPABILITY}=1`), [
      {
        type: "schedules-changed",
        scheduleId: LOCAL_SCHED_ID,
        cursor: { epoch: "ep-1", sequence: 7 },
      },
    ]);

    // 3. State-vector mappings
    assert.deepEqual(stateVectorKeysForEvent(SCHEDULES_CHANGED_EVENT), ["catalogRev"]);
    assert.deepEqual(stateVectorKeysForRealtimeEvent({ type: "schedules-changed" }), [
      "catalogRev",
    ]);
    assert.deepEqual(stateVectorKeysForRpcMutation(SCHEDULES_CREATE_METHOD), ["catalogRev"]);
    assert.deepEqual(stateVectorKeysForRpcMutation(SCHEDULES_LIST_METHOD), []);
    assert.deepEqual(stateVectorKeysForRpcMutation(SCHEDULES_RUNS_LIST_METHOD), []);

    // 4. ChThreadView preserves showInSidebar and scheduleRef (including composite remote scheduleId)
    const view = new ChThreadView(
      {
        id: "sched-thread-1",
        cwd: "/workspace/repo",
        modelProvider: "codexhost",
        createdAt: 1000,
        updatedAt: 1000,
        status: { type: "idle" },
        turns: [],
        showInSidebar: false,
        scheduleRef: { scheduleId: LOCAL_SCHED_ID, runId: "run-9", runNumber: 3 },
      },
      "pi",
      () => {},
    );
    view.update(view.thread);
    assert.deepEqual(view.log.projections.sessionListMetadata, {
      blank: true,
      lastPromptAt: 1_000_000,
      showInSidebar: false,
      scheduleRef: { scheduleId: LOCAL_SCHED_ID, runId: "run-9", runNumber: 3 },
    });

    const remoteView = new ChThreadView(
      {
        id: "sched-thread-remote-1",
        cwd: "/workspace/repo",
        modelProvider: "codexhost",
        createdAt: 1000,
        updatedAt: 1000,
        status: { type: "idle" },
        turns: [],
        showInSidebar: false,
        scheduleRef: { scheduleId: REMOTE_SCHED_ID, runId: "run-9", runNumber: 3 },
      },
      "pi",
      () => {},
      0,
      0,
      () => false,
      (content) => content,
      () => undefined,
      { remoteHostId: PEER_HOST_ID },
    );
    remoteView.update(remoteView.thread);
    assert.deepEqual(remoteView.log.projections.sessionListMetadata, {
      blank: true,
      lastPromptAt: 1_000_000,
      showInSidebar: false,
      scheduleRef: {
        scheduleId: remoteScheduleId(PEER_HOST_ID, REMOTE_SCHED_ID),
        runId: "run-9",
        runNumber: 3,
      },
    });
  });
});
