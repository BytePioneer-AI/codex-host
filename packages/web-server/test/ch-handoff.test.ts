import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { join } from "node:path";
import { setImmediate as nextTick } from "node:timers/promises";
import { it, type TestContext } from "node:test";
import {
  THREAD_HANDOFF_CAPABILITIES_METHOD,
  THREAD_HANDOFF_METHOD,
  THREAD_HANDOFF_CHAIN_METHOD,
  THREAD_HANDOFF_RETURN_METHOD,
  THREAD_HANDOFF_RETURN_PREVIEW_METHOD,
  WEB_HANDOFF_STATE_PROJECTION,
  WEB_HANDOFF_PROJECTION,
  harnessIdSchema,
  hostThreadIdSchema,
  threadHandoffMetadataSchema,
  type ThreadHandoffGroupRebindFailure,
  type ThreadHandoffMetadata,
  type ThreadHandoffReboundGroup,
  type ThreadHandoffResult,
  type WebHandoffState,
} from "@codexhost/shared-contracts";
import { createChHostClient, type ChHostClient } from "../src/ch-host-client.ts";
import { ChSessions } from "../src/ch-sessions.ts";
import { serveChClientGateway } from "../src/ch-client-gateway.ts";
import { servePeerAttachments } from "../src/peer-attachments-http.ts";
import { WebFiles } from "../src/web-files.ts";
import { WebImages } from "../src/web-images.ts";
import { ChThreadHistory } from "../src/ch-thread-history.ts";
import { handoffChThread } from "../src/ch-thread-handoff.ts";
import type { WireEvent } from "../src/session-log.ts";
import { DataDir } from "../src/store.ts";
import {
  EventHub,
  RpcError,
  RpcRegistry,
  StreamRegistry,
  type StreamHandler,
  type StreamSink,
} from "../src/transport.ts";
import { Workspaces } from "../src/workspaces.ts";
import { FakeChHost } from "./support/ch-host.ts";
import { FakeChChannel } from "./support/ch-channel.ts";
import { defined } from "./support/defined.ts";

function sampleMetadata(
  sourceThreadId: string,
  targetHarnessId: string,
  overrides: Partial<ThreadHandoffMetadata> = {},
): ThreadHandoffMetadata {
  return threadHandoffMetadataSchema.parse({
    sourceThreadId: hostThreadIdSchema.parse(sourceThreadId),
    sourceHarnessId: harnessIdSchema.parse("fake"),
    sourceHarnessLabel: "CH Harness",
    targetHarnessId: harnessIdSchema.parse(targetHarnessId),
    targetHarnessLabel: targetHarnessId === "codex" ? "Codex" : targetHarnessId,
    totalTurns: 6,
    boundaryTurnNumber: 6,
    includedTurnNumbers: [1, 5, 6],
    omittedTurns: 3,
    preview: "<handoff_context>\nsummary\n</handoff_context>",
    createdAtMs: 1_700_000_000_000,
    ...overrides,
  });
}

const watchIdentity = {
  id: "w1",
  provider: "delegation",
  kind: "thread",
  threadId: "child",
  hostId: "remote-peer:test",
};
const watchResults = {
  reboundWatches: [
    { ...watchIdentity, previousState: "watching", status: "rebound" },
    { ...watchIdentity, id: "w2", previousState: "pendingDelivery", status: "rebound" },
  ],
  inFlightWatches: [{ ...watchIdentity, id: "w3", reason: "Delivery in progress" }],
  watchRebindFailures: [
    { ...watchIdentity, id: "w4", code: "STORE_BUSY", message: "Store busy" },
    { message: "Provider unavailable" },
  ],
} satisfies Pick<ThreadHandoffResult, "reboundWatches" | "inFlightWatches" | "watchRebindFailures">;

function fixture(
  t: TestContext,
  count = 6,
  watchCapability?: () => unknown,
  host: FakeChHost = new FakeChHost(),
) {
  const root = mkdtempSync(join(tmpdir(), "ch-handoff-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const handoffs = new Map<string, ThreadHandoffMetadata>();
  const source = host.add("source", join(root, "workspace"));
  const initial = defined(source.turns[0]);
  source.turns = Array.from({ length: count }, (_, i) => ({ ...initial, id: `native-${i}` }));

  let handoffCount = 0;
  const baseRequest = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === THREAD_HANDOFF_CAPABILITIES_METHOD) {
      host.requests.push({ method, params: structuredClone(params) });
      if (watchCapability) return watchCapability() as T;
      throw new RpcError("host/rejected", "Client method is not available", { hostCode: -32601 });
    }
    if (method === THREAD_HANDOFF_METHOD) {
      host.requests.push({ method, params: structuredClone(params) });
      handoffCount += 1;
      const targetId = `handoff-${handoffCount}`;
      const targetHarnessId = String(params.targetHarnessId);
      const created = host.add(targetId, source.cwd, source.name ?? source.id, false);
      created.turns = [];
      const meta = sampleMetadata(String(params.sourceThreadId), targetHarnessId, {
        ...(typeof params.targetModel === "string" ? { targetModel: params.targetModel } : {}),
        totalTurns: source.turns.length,
        boundaryTurnNumber:
          source.turns.findIndex((turn) => turn.id === params.lastTurnId) + 1 ||
          source.turns.length,
      });
      handoffs.set(targetId, meta);
      const longTitle = "Squad-".repeat(50);
      const reboundGroups: ThreadHandoffReboundGroup[] | undefined =
        params.rebindGroupMembers === false
          ? undefined
          : [
              {
                roomId: "11111111-1111-4111-8111-111111111111",
                roomTitle: longTitle,
                memberId: "22222222-2222-4222-8222-222222222222",
                displayName: "Worker",
              },
            ];
      const groupRebindFailures: ThreadHandoffGroupRebindFailure[] | undefined =
        params.expectedGroupMember !== undefined
          ? [
              {
                roomId: "33333333-3333-4333-8333-333333333333",
                roomTitle: "Secondary Squad",
                memberId: "44444444-4444-4444-8444-444444444444",
                displayName: "Worker",
                message: "disk write error",
              },
            ]
          : undefined;
      return {
        threadId: targetId,
        handoff: meta,
        ...(reboundGroups ? { reboundGroups } : {}),
        ...(groupRebindFailures ? { groupRebindFailures } : {}),
        ...(params.rebindWatches === true ? watchResults : {}),
      } as T;
    }
    const result = await baseRequest<T>(method, params);
    if (method === "codexhost/thread/inspect") {
      const meta = handoffs.get(String(params.threadId));
      if (meta && result && typeof result === "object") {
        return { ...(result as Record<string, unknown>), handoff: meta } as T;
      }
    }
    return result;
  };

  const makeSessions = () => {
    const sessions = new ChSessions(
      host,
      new Workspaces(new DataDir(root), root),
      new EventHub(root),
    );
    t.after(() => sessions.close());
    const rpc = new RpcRegistry();
    const handlers = new Map<string, StreamHandler>();
    const streams = new StreamRegistry();
    const origRegister = streams.register.bind(streams);
    streams.register = (endpoint, handler) => {
      handlers.set(endpoint, handler);
      origRegister(endpoint, handler);
    };
    sessions.register(rpc, streams);
    const call = async <T>(method: string, request: object = {}): Promise<T> => {
      const result = await rpc.dispatch(method, { args: { request } });
      assert.ok(result.ok, result.ok ? undefined : result.error.message);
      return result.value as T;
    };
    return { sessions, rpc, streams, handlers, call };
  };

  return { root, host, handoffs, source, makeSessions };
}

it("hands off at latest or exact atSeq boundary and forwards target harness/model/thinking", async (t) => {
  const { host, source, makeSessions } = fixture(t, 8);
  const { call } = makeSessions();

  const latest = await call<{
    sessionId: string;
    handoff: ThreadHandoffMetadata;
    reboundGroups?: ThreadHandoffReboundGroup[];
    groupRebindFailures?: ThreadHandoffGroupRebindFailure[];
  }>("session/handoff", {
    sessionId: source.id,
    targetHarnessId: "codex",
    targetModel: "gpt-5.4",
    targetThinkingOptionId: "high",
    rebindGroupMembers: true,
    expectedGroupMember: {
      roomId: "11111111-1111-4111-8111-111111111111",
      memberId: "22222222-2222-4222-8222-222222222222",
    },
  });
  assert.equal(latest.sessionId, "handoff-1");
  assert.equal(latest.handoff.targetHarnessId, "codex");
  assert.equal(latest.handoff.targetModel, "gpt-5.4");
  assert.deepEqual(latest.reboundGroups, [
    {
      roomId: "11111111-1111-4111-8111-111111111111",
      roomTitle: "Squad-".repeat(50),
      memberId: "22222222-2222-4222-8222-222222222222",
      displayName: "Worker",
    },
  ]);
  assert.deepEqual(latest.groupRebindFailures, [
    {
      roomId: "33333333-3333-4333-8333-333333333333",
      roomTitle: "Secondary Squad",
      memberId: "44444444-4444-4444-8444-444444444444",
      displayName: "Worker",
      message: "disk write error",
    },
  ]);
  assert.deepEqual(host.requests.find((r) => r.method === THREAD_HANDOFF_METHOD)?.params, {
    sourceThreadId: source.id,
    lastTurnId: "native-7",
    targetHarnessId: "codex",
    targetModel: "gpt-5.4",
    targetThinkingOptionId: "high",
    rebindGroupMembers: true,
    expectedGroupMember: {
      roomId: "11111111-1111-4111-8111-111111111111",
      memberId: "22222222-2222-4222-8222-222222222222",
    },
  });

  // Load an older page and hand off at an exact earlier turn boundary.
  const page = (beforeSeq?: number) =>
    call<{ records: Array<{ event: WireEvent }> }>("session/page", {
      address: { sessionId: source.id },
      throughSeq: Number.MAX_SAFE_INTEGER,
      ...(beforeSeq === undefined ? {} : { beforeSeq }),
      maxMessages: 1000,
    });
  const tail = await page();
  const older = await page(defined(tail.records[0]).event.seq);
  const oldEnd = defined(older.records.find((r) => r.event.type === "turn/end")).event.seq;

  const cut = await call<{
    sessionId: string;
    handoff: ThreadHandoffMetadata;
    reboundGroups?: ThreadHandoffReboundGroup[];
  }>("session/handoff", {
    sessionId: source.id,
    atSeq: oldEnd,
    targetHarnessId: "pi",
    rebindGroupMembers: false,
  });
  assert.equal(cut.sessionId, "handoff-2");
  assert.equal(cut.reboundGroups, undefined);
  assert.deepEqual(host.requests.filter((r) => r.method === THREAD_HANDOFF_METHOD).at(-1)?.params, {
    sourceThreadId: source.id,
    lastTurnId: "native-0",
    targetHarnessId: "pi",
    rebindGroupMembers: false,
  });

  const list = await call<{ items: Array<{ sessionId: string }> }>("session/list");
  assert.ok(list.items.some((row) => row.sessionId === "handoff-1"));
  assert.ok(!host.requests.some((r) => r.method === THREAD_HANDOFF_CAPABILITIES_METHOD));
});

it("negotiates watch rebinding for the source Thread and preserves watch outcomes", async (t) => {
  const { host, source, makeSessions } = fixture(t, 2, () => ({ watchRebindV1: true }));
  const { call } = makeSessions();
  for (const rebindWatches of [true, false]) {
    const request = { sessionId: source.id, targetHarnessId: "pi", rebindWatches };
    const result = await call<Omit<ThreadHandoffResult, "threadId"> & { sessionId: string }>(
      "session/handoff",
      request,
    );
    assert.ok(result.sessionId && result.sessionId !== source.id);
    assert.deepEqual(
      result.reboundWatches,
      rebindWatches ? watchResults.reboundWatches : undefined,
    );
    if (!rebindWatches) {
      assert.equal("reboundWatches" in result, false);
      assert.equal("inFlightWatches" in result, false);
      assert.equal("watchRebindFailures" in result, false);
    }
    assert.deepEqual(
      result.inFlightWatches,
      rebindWatches ? watchResults.inFlightWatches : undefined,
    );
    assert.deepEqual(
      result.watchRebindFailures,
      rebindWatches ? watchResults.watchRebindFailures : undefined,
    );
    assert.deepEqual(
      host.requests.filter((r) =>
        [THREAD_HANDOFF_CAPABILITIES_METHOD, THREAD_HANDOFF_METHOD].includes(r.method),
      ),
      [
        { method: THREAD_HANDOFF_CAPABILITIES_METHOD, params: { sourceThreadId: source.id } },
        {
          method: THREAD_HANDOFF_METHOD,
          params: {
            sourceThreadId: source.id,
            lastTurnId: "native-1",
            targetHarnessId: "pi",
            rebindWatches,
          },
        },
      ],
    );
    host.requests.length = 0;
  }
});

it("blocks requested watch rebinding and omits an explicit false for unsupported Hosts", async (t) => {
  for (const capability of [undefined, () => ({ watchRebindV1: false })]) {
    const { host, source, makeSessions } = fixture(t, 2, capability);
    const { rpc, call } = makeSessions();
    const request = { sessionId: source.id, targetHarnessId: "pi" };
    const result = await rpc.dispatch("session/handoff", {
      args: { request: { ...request, rebindWatches: true } },
    });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "session/handoff-unavailable");
    assert.match(result.error.message, /does not support watch rebinding/i);
    assert.ok(!host.requests.some((r) => r.method === THREAD_HANDOFF_METHOD));
    const created = await call<{ sessionId: string }>("session/handoff", {
      ...request,
      rebindWatches: false,
    });
    assert.equal(created.sessionId, "handoff-1");
    assert.deepEqual(host.requests.find((r) => r.method === THREAD_HANDOFF_METHOD)?.params, {
      sourceThreadId: source.id,
      lastTurnId: "native-1",
      targetHarnessId: "pi",
    });
  }
});

it("stops before handoff when capability discovery fails", async (t) => {
  const { host, source, makeSessions } = fixture(t, 2, () => {
    throw new RpcError("host/disconnected", "Connection lost");
  });
  const result = await makeSessions().rpc.dispatch("session/handoff", {
    args: { request: { sessionId: source.id, targetHarnessId: "pi", rebindWatches: false } },
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "host/disconnected");
  assert.ok(!host.requests.some((r) => r.method === THREAD_HANDOFF_METHOD));
});

it("negotiates handback watch moves for preview and commit and preserves the Host outcomes", async (t) => {
  let capable = false;
  const { host, makeSessions } = fixture(t, 1, () => ({ watchRebindV1: capable }));
  const { rpc, call } = makeSessions();
  const pair = { sourceThreadId: "successor", targetThreadId: "original" };
  const handoffReturn = {
    sourceThreadId: pair.sourceThreadId,
    sourceHarnessId: "fake",
    targetHarnessId: "codex",
    includedTurns: 1,
    omittedTurns: 0,
    preview: "Release notes reviewed.",
    createdAtMs: 80,
  };
  const nativeRequest = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>) => {
    if (method !== THREAD_HANDOFF_RETURN_PREVIEW_METHOD && method !== THREAD_HANDOFF_RETURN_METHOD)
      return nativeRequest<T>(method, params);
    host.requests.push({ method, params });
    if (!capable && "rebindWatches" in params) throw new Error("Unknown handback option.");
    if (method === THREAD_HANDOFF_RETURN_PREVIEW_METHOD)
      return { handoffReturn, legCount: 1, canRebindGroupMembers: false } as T;
    return {
      threadId: pair.targetThreadId,
      handoffReturn,
      ...(params.rebindWatches === true && watchResults),
    } as T;
  };
  for (const [name, method] of [
    ["session/handbackPreview", THREAD_HANDOFF_RETURN_PREVIEW_METHOD],
    ["session/handback", THREAD_HANDOFF_RETURN_METHOD],
  ] as const) {
    capable = false;
    const refused = await rpc.dispatch(name, {
      args: { request: { ...pair, rebindWatches: true } },
    });
    assert.equal(refused.ok, false);
    assert.match(refused.error.message, /does not support watch rebinding/i);
    assert.ok(!host.requests.some((request) => request.method === method));
    await call(name, { ...pair, rebindWatches: false });
    assert.deepEqual(host.requests.at(-1), { method, params: pair });
    capable = true;
    const result = await call(name, { ...pair, rebindWatches: true });
    assert.deepEqual(host.requests.at(-2), {
      method: THREAD_HANDOFF_CAPABILITIES_METHOD,
      params: { sourceThreadId: pair.sourceThreadId },
    });
    assert.deepEqual(host.requests.at(-1), { method, params: { ...pair, rebindWatches: true } });
    if (method === THREAD_HANDOFF_RETURN_METHOD)
      assert.deepEqual(result, { threadId: pair.targetThreadId, handoffReturn, ...watchResults });
    host.requests.length = 0;
  }
});

it("exposes codexhostHandoff projection immediately and after a fresh server reload", async (t) => {
  const { handoffs, source, makeSessions } = fixture(t, 2);
  const first = makeSessions();
  const created = await first.call<{ sessionId: string; handoff: ThreadHandoffMetadata }>(
    "session/handoff",
    { sessionId: source.id, targetHarnessId: "codex" },
  );
  assert.ok(handoffs.has(created.sessionId));

  // Fresh ChSessions simulates a page/server reload with no in-memory handoff cache.
  const reloaded = makeSessions();
  const pushed: Array<{
    type?: string;
    key?: string;
    value?: unknown;
    sessionId?: string;
  }> = [];
  const sink: StreamSink = {
    id: "handoff-sink",
    push(event: unknown) {
      pushed.push(event as { type?: string; key?: string; value?: unknown; sessionId?: string });
    },
    end() {},
    fail() {},
    onClose() {},
    closed: false,
  };
  await defined(reloaded.handlers.get("session/control"))({}, sink);

  await reloaded.call("session/page", {
    address: { sessionId: created.sessionId },
    throughSeq: Number.MAX_SAFE_INTEGER,
  });

  // Allow async control load to settle if needed.
  await new Promise((resolve) => setTimeout(resolve, 20));
  const handoffProjection = pushed.find(
    (entry) => entry.sessionId === created.sessionId && entry.key === WEB_HANDOFF_PROJECTION,
  );
  assert.deepEqual(handoffProjection?.value, created.handoff);
});

it("exposes codexhostHandoff from realtime ClientThreadSnapshot on reload", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-handoff-rt-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChHost();
  const target = host.add("handoff-rt", join(root, "ws"));
  target.turns = [];
  const meta = sampleMetadata("source-rt", "fake");

  const realtimeHost: ChHostClient = Object.assign(host, {
    realtime: {
      subscribe: () => () => {},
      request: <T = unknown>(method: string, params: Record<string, unknown>) =>
        host.request<T>(method, params),
      snapshot: async (threadId: string) => ({
        cursor: { epoch: "00000000-0000-4000-8000-000000000001", sequence: 1 },
        thread: { ...structuredClone(target), id: threadId, turns: [] },
        turnsPage: { data: [], nextCursor: null },
        configuration: {},
        interactions: [],
        handoff: meta,
      }),
      respond: async () => ({ resolved: true }),
    },
  });

  const view = new ChThreadHistory(realtimeHost, target, "fake", () => {});
  await view.refresh(true);
  assert.deepEqual(view.log.projections[WEB_HANDOFF_PROJECTION], meta);
});

it("rejects drafts, invalid params, empty histories, and retired views without calling Host", async (t) => {
  const { host, source, makeSessions } = fixture(t, 0);
  const { rpc, call } = makeSessions();
  const draft = await call<{ sessionId: string }>("session/create", { cwd: source.cwd });

  const draftRes = await rpc.dispatch("session/handoff", {
    args: { request: { sessionId: draft.sessionId, targetHarnessId: "codex" } },
  });
  assert.equal(draftRes.ok, false);
  assert.equal(draftRes.error.code, "session/handoff-unavailable");

  const emptyRes = await rpc.dispatch("session/handoff", {
    args: { request: { sessionId: source.id, targetHarnessId: "codex" } },
  });
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.error.code, "session/handoff-unavailable");

  // Use a source session WITH completed turns so invalid-param checks cannot be masked by empty history.
  const populated = fixture(t, 2);
  const populatedRpc = populated.makeSessions().rpc;

  const emptyHarnessRes = await populatedRpc.dispatch("session/handoff", {
    args: { request: { sessionId: populated.source.id, targetHarnessId: "" } },
  });
  assert.equal(emptyHarnessRes.ok, false);
  assert.equal(emptyHarnessRes.error.code, "session/handoff-invalid");

  const badRebindFlagRes = await populatedRpc.dispatch("session/handoff", {
    args: {
      request: {
        sessionId: populated.source.id,
        targetHarnessId: "codex",
        rebindGroupMembers: "yes",
      },
    },
  });
  assert.equal(badRebindFlagRes.ok, false);
  assert.equal(badRebindFlagRes.error.code, "session/handoff-invalid");

  const badWatchFlag = await populatedRpc.dispatch("session/handoff", {
    args: {
      request: { sessionId: populated.source.id, targetHarnessId: "codex", rebindWatches: "false" },
    },
  });
  assert.equal(badWatchFlag.ok, false);
  assert.equal(badWatchFlag.error.code, "session/handoff-invalid");
  assert.ok(!populated.host.requests.some((r) => r.method === THREAD_HANDOFF_CAPABILITIES_METHOD));

  const badExpectedMemberRes = await populatedRpc.dispatch("session/handoff", {
    args: {
      request: {
        sessionId: populated.source.id,
        targetHarnessId: "codex",
        expectedGroupMember: { roomId: "", memberId: "m1" },
      },
    },
  });
  assert.equal(badExpectedMemberRes.ok, false);
  assert.equal(badExpectedMemberRes.error.code, "session/handoff-invalid");

  // Retired view rejected before hitting Host.
  const host2 = new FakeChHost();
  const thread2 = host2.add("source-2", "/project");
  const view2 = new ChThreadHistory(host2, thread2, "fake", () => {});
  await view2.refresh();
  const seq = defined(view2.log.events.find((e) => e.type === "turn/end")).seq;
  view2.retire();
  await assert.rejects(
    handoffChThread(host2, view2, { atSeq: seq, targetHarnessId: "codex" }),
    /superseded/,
  );
  assert.equal(
    host.requests.some((r) => r.method === THREAD_HANDOFF_METHOD),
    false,
  );
  assert.equal(
    populated.host.requests.some((r) => r.method === THREAD_HANDOFF_METHOD),
    false,
  );
  assert.equal(
    host2.requests.some((r) => r.method === THREAD_HANDOFF_METHOD),
    false,
  );
});

it(
  "recovers a followed realtime handoff after transient chain and inspection errors",
  { timeout: 5000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const { host, source: original, makeSessions } = fixture(t, 1, undefined, new FakeChChannel());
    const relay = host.add("relay", original.cwd, "Release notes");
    const metadata = {
      sourceThreadId: relay.id,
      sourceHarnessId: "fake",
      targetHarnessId: "fake",
      includedTurns: 1,
      omittedTurns: 0,
      preview: "The draft is ready.",
      createdAtMs: 80,
    };
    const request = host.request.bind(host);
    let returned = false;
    let failing: string | undefined = THREAD_HANDOFF_CHAIN_METHOD;
    host.request = async <T>(method: string, params: Record<string, unknown>) => {
      if (
        method === failing &&
        (method === THREAD_HANDOFF_CHAIN_METHOD || params.threadId === relay.id)
      ) {
        throw new Error("Host reconnecting");
      }
      if (method === THREAD_HANDOFF_CHAIN_METHOD)
        return {
          headThreadId: returned ? original.id : relay.id,
          threads: [{ threadId: original.id }, { threadId: relay.id }],
          links: [
            {
              kind: "handoff",
              sourceThreadId: original.id,
              targetThreadId: relay.id,
              provider: "example-plugin",
              createdAtMs: 50,
            },
            ...(returned
              ? [
                  {
                    kind: "return",
                    sourceThreadId: relay.id,
                    targetThreadId: original.id,
                    createdAtMs: 80,
                  },
                ]
              : []),
          ],
        } as T;
      if (method === THREAD_HANDOFF_RETURN_PREVIEW_METHOD)
        return {
          handoffReturn: metadata,
          legCount: 1,
          lastTurnId: "latest",
          canRebindGroupMembers: false,
        } as T;
      if (method === THREAD_HANDOFF_RETURN_METHOD) {
        if (params.lastTurnId !== "latest") throw new Error("The selected Turn changed.");
        returned = true;
        return { threadId: original.id, handoffReturn: metadata } as T;
      }
      const value = await request<T>(method, params);
      return method === "codexhost/thread/inspect" && returned && params.threadId === original.id
        ? { ...value, handoffReturn: metadata }
        : value;
    };
    const { handlers, call, rpc } = makeSessions();
    const shown: WebHandoffState[] = [];
    const applied = Promise.withResolvers<WebHandoffState>();
    const cleanup: Array<() => void> = [];
    t.after(() => {
      for (const close of cleanup) close();
    });
    const sink: StreamSink = {
      id: "handback-view",
      closed: false,
      end() {},
      fail() {},
      onClose: (listener) => {
        cleanup.push(listener);
      },
      push: (raw) => {
        const event = raw as { type: string; key?: string; value?: WebHandoffState };
        if (
          event.type !== "projection" ||
          event.key !== WEB_HANDOFF_STATE_PROJECTION ||
          !event.value
        )
          return;
        if (event.value.head) shown.push(event.value);
        if (event.value.received) applied.resolve(event.value);
      },
    };
    await defined(handlers.get("session/follow"))(
      { request: { address: { sessionId: original.id } } },
      sink,
    );
    await nextTick();
    assert.equal(shown.length, 0);
    failing = "codexhost/thread/inspect";
    t.mock.timers.tick(10_000);
    await nextTick();
    assert.equal(shown.length, 0);
    failing = undefined;
    t.mock.timers.tick(10_000);
    await nextTick();
    assert.equal(shown.at(-1)?.head?.title, relay.name);
    const pair = { sourceThreadId: relay.id, targetThreadId: original.id };
    const preview = await call<{ lastTurnId: string }>("session/handbackPreview", pair);
    assert.equal(returned, false);
    const stale = await rpc.dispatch("session/handback", {
      args: { request: { ...pair, lastTurnId: "stale" } },
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.error.message, "The selected Turn changed.");
    assert.equal(returned, false);
    await call("session/handback", { ...pair, lastTurnId: preview.lastTurnId });
    assert.deepEqual(await applied.promise, { received: metadata });
  },
);

async function peerInputRequest(
  url: string,
  body: unknown,
  origin: string | undefined,
  serve: (request: IncomingMessage, response: ServerResponse) => Promise<void>,
) {
  const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
    method: "POST",
    url,
    headers: origin ? { "x-codexhost-peer-input": origin } : {},
  });
  let payload = "";
  const response = {
    writeHead() {
      return this;
    },
    end(data: Buffer) {
      payload = data.toString();
    },
  };
  await serve(request as unknown as IncomingMessage, response as unknown as ServerResponse);
  return JSON.parse(payload);
}

it("classifies both Peer input routes at the receiver and preserves direct private prompts", async (t) => {
  const host = new FakeChChannel();
  const source = fixture(t, 1, undefined, host);
  const { sessions, rpc } = source.makeSessions();
  const data = new DataDir(source.root);
  const images = new WebImages(data);
  const files = new WebFiles(data, images);
  const content = [{ type: "text", text: "review" }];
  const wake = "group-wake:3b88a3f9-f26a-4034-8874-50b144dce982";
  for (const [origin, id, expected] of [
    ["group", "opaque", "group"],
    [undefined, wake, "group"],
    [undefined, "group-wake:invalid", "unknown"],
    ["private", wake, "group"],
    ["private", "direct", undefined],
  ] as const) {
    await peerInputRequest(
      "/api/ch/v1/rpc",
      {
        method: "turn/start",
        params: {
          threadId: source.source.id,
          input: content,
          clientUserMessageId: id,
          codexhostPeerInput: "private",
        },
      },
      origin,
      (req, res) => serveChClientGateway(host, req, res),
    );
    assert.equal(
      host.requests.findLast((r) => r.method === "turn/start")?.params.codexhostPeerInput,
      expected,
    );
    const reply = await peerInputRequest(
      "/api/peer/v1/prompt",
      { threadId: source.source.id, content, requestId: id },
      origin,
      (req, res) => servePeerAttachments(req, res, "prompt", { sessions, rpc, files, images }),
    );
    assert.equal(reply.ok, true);
    assert.equal(
      host.requests.findLast((r) => r.method === "turn/start")?.params.codexhostPeerInput,
      expected,
    );
  }
  await rpc.dispatch("session/prompt", {
    args: { request: { sessionId: source.source.id, content } },
  });
  assert.equal(
    host.requests.findLast((r) => r.method === "turn/start")?.params.codexhostPeerInput,
    undefined,
  );
});

it("forwards confirmed busy and published handback receipts only for the matching public RPC", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "peer-busy-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const epoch = randomUUID();
  writeFileSync(
    join(directory, `host-${process.pid}.json`),
    JSON.stringify({
      version: 1,
      pid: process.pid,
      port: 9000,
      token: randomBytes(32).toString("hex"),
      startedAt: Date.now(),
      epoch,
      owner: "service",
    }),
    { mode: 0o600 },
  );
  const proof = { code: "THREAD_BUSY", notStarted: true };
  let data: unknown = { ...proof, internal: "private" };
  t.mock.method(globalThis, "fetch", async (input: string | URL) => {
    if (new URL(input).pathname === "/v1/events") {
      return new Response(
        new ReadableStream({
          start(controller) {
            const frame = {
              type: "hello",
              version: 1,
              cursor: { epoch, sequence: 0 },
              reset: true,
            };
            controller.enqueue(new TextEncoder().encode(JSON.stringify(frame) + "\n"));
          },
        }),
      );
    }
    return Response.json({ error: { code: -32072, message: "Original message", data } });
  });
  const host = await createChHostClient({ directory });
  t.after(() => host.close());
  const submit = (method = "turn/start") =>
    peerInputRequest(
      "/api/ch/v1/rpc",
      {
        method,
        params: { threadId: "worker", input: [] },
      },
      "group",
      (req, res) => serveChClientGateway(host, req, res),
    );
  assert.deepEqual((await submit()).error, {
    code: -32072,
    message: "Original message",
    data: proof,
  });
  data = { code: "THREAD_BUSY", notStarted: false };
  assert.deepEqual((await submit()).error, { code: -32072, message: "Original message" });
  const published = { code: "DELEGATION_FAILED", published: true, retryable: true };
  data = { ...published, diagnostic: "internal detail" };
  assert.deepEqual((await submit(THREAD_HANDOFF_RETURN_METHOD)).error.data, published);
  assert.equal((await submit()).error.data, undefined);
});
