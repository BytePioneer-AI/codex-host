import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import {
  THREAD_HANDOFF_CAPABILITIES_METHOD,
  THREAD_HANDOFF_METHOD,
  WEB_HANDOFF_PROJECTION,
  harnessIdSchema,
  hostThreadIdSchema,
  threadHandoffMetadataSchema,
  type ThreadHandoffGroupRebindFailure,
  type ThreadHandoffMetadata,
  type ThreadHandoffReboundGroup,
  type ThreadHandoffResult,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "../src/ch-host-client.ts";
import { ChSessions } from "../src/ch-sessions.ts";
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

function fixture(t: TestContext, count = 6, watchCapability?: () => unknown) {
  const root = mkdtempSync(join(tmpdir(), "ch-handoff-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChHost();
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
    const events = new EventHub(root);
    const sessions = new ChSessions(host, new Workspaces(new DataDir(root), root), events);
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
    return { sessions, events, rpc, streams, handlers, call };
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
    targetRoleSlug: "reviewer",
    rebindGroupMembers: false,
  });
  assert.equal(cut.sessionId, "handoff-2");
  assert.equal(cut.reboundGroups, undefined);
  assert.deepEqual(host.requests.filter((r) => r.method === THREAD_HANDOFF_METHOD).at(-1)?.params, {
    sourceThreadId: source.id,
    lastTurnId: "native-0",
    targetHarnessId: "pi",
    targetRoleSlug: "reviewer",
    rebindGroupMembers: false,
  });

  const list = await call<{ items: Array<{ sessionId: string }> }>("session/list");
  assert.ok(list.items.some((row) => row.sessionId === "handoff-1"));
  assert.deepEqual(
    host.requests.filter((r) => r.method === THREAD_HANDOFF_CAPABILITIES_METHOD),
    [{ method: THREAD_HANDOFF_CAPABILITIES_METHOD, params: { sourceThreadId: source.id } }],
  );
});

it("auto-enables watch rebinding for regular and group member handoffs while skipping role handoffs and degrading on unsupported Hosts", async (t) => {
  const { host, source, makeSessions } = fixture(t, 2, () => ({ watchRebindV1: true }));
  const { call } = makeSessions();

  // Regular 1:1 handoff with omitted rebindWatches auto-enables watch rebinding when supported.
  const direct = await call<Omit<ThreadHandoffResult, "threadId"> & { sessionId: string }>(
    "session/handoff",
    {
      sessionId: source.id,
      targetHarnessId: "pi",
      rebindGroupMembers: false,
    },
  );
  assert.deepEqual(direct.reboundWatches, watchResults.reboundWatches);
  assert.deepEqual(direct.inFlightWatches, watchResults.inFlightWatches);
  assert.deepEqual(direct.watchRebindFailures, watchResults.watchRebindFailures);
  assert.deepEqual(host.requests.filter((r) => r.method === THREAD_HANDOFF_METHOD).at(-1)?.params, {
    sourceThreadId: source.id,
    lastTurnId: "native-1",
    targetHarnessId: "pi",
    rebindGroupMembers: false,
    rebindWatches: true,
  });

  // Group member handoff with expectedGroupMember also auto-enables watch rebinding.
  host.requests.length = 0;
  const expectedGroupMember = {
    roomId: "11111111-1111-4111-8111-111111111111",
    memberId: "22222222-2222-4222-8222-222222222222",
  };
  const groupMember = await call<Omit<ThreadHandoffResult, "threadId"> & { sessionId: string }>(
    "session/handoff",
    {
      sessionId: source.id,
      targetHarnessId: "codex",
      rebindGroupMembers: true,
      expectedGroupMember,
    },
  );
  assert.deepEqual(groupMember.reboundWatches, watchResults.reboundWatches);
  assert.ok(groupMember.reboundGroups?.length);
  assert.deepEqual(host.requests.filter((r) => r.method === THREAD_HANDOFF_METHOD).at(-1)?.params, {
    sourceThreadId: source.id,
    lastTurnId: "native-1",
    targetHarnessId: "codex",
    rebindGroupMembers: true,
    expectedGroupMember,
    rebindWatches: true,
  });

  // Role handoff omits watch rebinding and skips capability probing even on a capable Host.
  host.requests.length = 0;
  const roleHandoff = await call<Omit<ThreadHandoffResult, "threadId"> & { sessionId: string }>(
    "session/handoff",
    {
      sessionId: source.id,
      targetHarnessId: "pi",
      targetRoleSlug: "reviewer",
      rebindGroupMembers: false,
    },
  );
  assert.equal("reboundWatches" in roleHandoff, false);
  assert.equal(
    host.requests.some((r) => r.method === THREAD_HANDOFF_CAPABILITIES_METHOD),
    false,
  );
  assert.deepEqual(host.requests.filter((r) => r.method === THREAD_HANDOFF_METHOD).at(-1)?.params, {
    sourceThreadId: source.id,
    lastTurnId: "native-1",
    targetHarnessId: "pi",
    targetRoleSlug: "reviewer",
    rebindGroupMembers: false,
  });

  // Legacy or restricted Hosts degrade cleanly without failing regular handoffs.
  for (const capability of [
    undefined,
    () => ({ watchRebindV1: false }),
    () => {
      throw new RpcError(
        "host/rejected",
        `Invalid request: unknown variant \`${THREAD_HANDOFF_CAPABILITIES_METHOD}\``,
        { hostCode: -32600 },
      );
    },
  ]) {
    const legacy = fixture(t, 2, capability);
    const created = await legacy
      .makeSessions()
      .call<Omit<ThreadHandoffResult, "threadId"> & { sessionId: string }>("session/handoff", {
        sessionId: legacy.source.id,
        targetHarnessId: "pi",
        rebindGroupMembers: true,
        expectedGroupMember,
      });
    assert.equal(created.sessionId, "handoff-1");
    assert.equal("reboundWatches" in created, false);
    assert.deepEqual(legacy.host.requests.find((r) => r.method === THREAD_HANDOFF_METHOD)?.params, {
      sourceThreadId: legacy.source.id,
      lastTurnId: "native-1",
      targetHarnessId: "pi",
      rebindGroupMembers: true,
      expectedGroupMember,
    });
  }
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
  const badRoleRes = await populatedRpc.dispatch("session/handoff", {
    args: {
      request: { sessionId: populated.source.id, targetHarnessId: "pi", targetRoleSlug: " " },
    },
  });
  assert.equal(badRoleRes.ok, false);
  assert.equal(badRoleRes.error.code, "session/handoff-invalid");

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

it("hands off at the latest settled failed, interrupted, or unknown Turn and skips trailing in-progress Turns", async (t) => {
  for (const [trailingStatus, trailingError] of [
    ["interrupted", undefined],
    ["failed", { message: "429 rate limit exceeded" }],
  ] as const) {
    const { host, source, makeSessions } = fixture(t, 4);
    defined(source.turns[1]).codexhostTurnOutcome = { status: "unknown" };
    defined(source.turns[2]).status = trailingStatus;
    if (trailingError) defined(source.turns[2]).error = trailingError;
    defined(source.turns[3]).status = "inProgress";
    const { call } = makeSessions();

    const created = await call<{ sessionId: string }>("session/handoff", {
      sessionId: source.id,
      targetHarnessId: "codex",
    });
    assert.equal(created.sessionId, "handoff-1");
    assert.deepEqual(host.requests.find((r) => r.method === THREAD_HANDOFF_METHOD)?.params, {
      sourceThreadId: source.id,
      lastTurnId: "native-2",
      targetHarnessId: "codex",
    });
  }
});

it("omits lastTurnId when all loaded Turns are inProgress but earlier history exists", async (t) => {
  // PAGE_TURNS is 5, so 6 Turns leaves the settled Turn in an unloaded earlier page.
  const { host, source, makeSessions } = fixture(t, 6);
  for (let i = 1; i < source.turns.length; i += 1) {
    defined(source.turns[i]).status = "inProgress";
  }
  const { call } = makeSessions();

  const created = await call<{ sessionId: string }>("session/handoff", {
    sessionId: source.id,
    targetHarnessId: "codex",
  });
  assert.equal(created.sessionId, "handoff-1");
  const params = defined(host.requests.find((r) => r.method === THREAD_HANDOFF_METHOD)).params;
  assert.deepEqual(params, {
    sourceThreadId: source.id,
    targetHarnessId: "codex",
  });
  assert.equal("lastTurnId" in params, false);
});

it("allows session/handoff when all Turns failed or were interrupted, and blocks when only inProgress Turns exist", async (t) => {
  const { host, source, makeSessions } = fixture(t, 2);
  defined(source.turns[0]).status = "failed";
  defined(source.turns[0]).error = { message: "rate limited" };
  defined(source.turns[1]).status = "interrupted";
  const { call } = makeSessions();

  const created = await call<{ sessionId: string }>("session/handoff", {
    sessionId: source.id,
    targetHarnessId: "codex",
  });
  assert.equal(created.sessionId, "handoff-1");
  assert.deepEqual(host.requests.find((r) => r.method === THREAD_HANDOFF_METHOD)?.params, {
    sourceThreadId: source.id,
    lastTurnId: "native-1",
    targetHarnessId: "codex",
  });

  const activeOnly = fixture(t, 1);
  defined(activeOnly.source.turns[0]).status = "inProgress";
  const activeRpc = activeOnly.makeSessions().rpc;
  const result = await activeRpc.dispatch("session/handoff", {
    args: { request: { sessionId: activeOnly.source.id, targetHarnessId: "codex" } },
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "session/handoff-unavailable");
  assert.equal(
    activeOnly.host.requests.some((r) => r.method === THREAD_HANDOFF_METHOD),
    false,
  );
});

it("refreshes Web threadTreeParent and threadTreeDescendantCount projections after session/handoff reparents direct children", async (t) => {
  const { host, source, makeSessions } = fixture(t, 2);
  const child = host.add("child-1", source.cwd, "Worker Child", false);
  const grandchild = host.add("grandchild-1", source.cwd, "Grandchild", false);
  const treeParents: Record<string, string> = {
    [child.id]: source.id,
    [grandchild.id]: child.id,
  };
  const handoffEdges: Record<string, { sourceThreadId: string; createdAtMs: number }> = {};

  const prevRequest = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/thread/tree/read") {
      return {
        parents: { ...treeParents },
        ...(params.includeHandoffs ? { handoffs: { ...handoffEdges } } : {}),
      } as T;
    }
    const result = await prevRequest<T>(method, params);
    if (method === THREAD_HANDOFF_METHOD) {
      const targetId = (result as { threadId: string; handoff: ThreadHandoffMetadata }).threadId;
      const meta = (result as { threadId: string; handoff: ThreadHandoffMetadata }).handoff;
      for (const [childId, parentId] of Object.entries(treeParents)) {
        if (parentId === String(params.sourceThreadId)) {
          treeParents[childId] = targetId;
        }
      }
      handoffEdges[targetId] = {
        sourceThreadId: String(params.sourceThreadId),
        createdAtMs: meta.createdAtMs,
      };
    }
    return result;
  };

  const { call, handlers } = makeSessions();
  type ListItem = {
    sessionId: string;
    projections: {
      values: {
        threadTreeParent?: string | null;
        threadTreeDescendantCount?: number;
        codexhostHandoffTarget?: string | null;
      };
    };
  };
  const listBefore = await call<{ items: ListItem[] }>("session/list", {});
  const beforeById = new Map(
    listBefore.items.map((item) => [item.sessionId, item.projections.values]),
  );
  assert.equal(beforeById.get(child.id)?.threadTreeParent, source.id);
  assert.equal(beforeById.get(grandchild.id)?.threadTreeParent, child.id);
  assert.equal(beforeById.get(source.id)?.threadTreeDescendantCount, 2);

  // Also subscribe to live control projections for an already-opened child session.
  const pushed: Array<{ type?: string; key?: string; value?: unknown; sessionId?: string }> = [];
  const sink: StreamSink = {
    id: "reparent-sink",
    push(event: unknown) {
      pushed.push(event as { type?: string; key?: string; value?: unknown; sessionId?: string });
    },
    end() {},
    fail() {},
    onClose() {},
    closed: false,
  };
  await defined(handlers.get("session/control"))({}, sink);
  await call("session/page", {
    address: { sessionId: child.id },
    throughSeq: Number.MAX_SAFE_INTEGER,
  });

  const created = await call<{ sessionId: string }>("session/handoff", {
    sessionId: source.id,
    targetHarnessId: "codex",
  });
  const targetId = created.sessionId;

  // Verify live control projection updated during session/handoff's own refresh before any session/list call.
  assert.equal(
    pushed.findLast((entry) => entry.sessionId === child.id && entry.key === "threadTreeParent")
      ?.value,
    targetId,
  );

  const listAfter = await call<{ items: ListItem[] }>("session/list", {});
  const afterById = new Map(
    listAfter.items.map((item) => [item.sessionId, item.projections.values]),
  );
  assert.equal(afterById.get(child.id)?.threadTreeParent, targetId);
  assert.equal(afterById.get(grandchild.id)?.threadTreeParent, child.id);
  assert.equal(afterById.get(source.id)?.threadTreeDescendantCount, 0);
  assert.equal(afterById.get(targetId)?.threadTreeDescendantCount, 2);
  assert.equal(afterById.get(source.id)?.codexhostHandoffTarget, targetId);
});

it("hands off an unopened delegated child session during an in-flight stale refresh and proactively publishes the successor under the same parent", async (t) => {
  const { host, source, makeSessions } = fixture(t, 2);
  const parent = host.add("parent-root", source.cwd, "Parent Task", false);
  const treeParents: Record<string, string> = {
    [source.id]: parent.id,
  };
  const handoffEdges: Record<string, { sourceThreadId: string; createdAtMs: number }> = {};

  let gateNextThreadList = false;
  let markStaleListStarted!: () => void;
  const staleListStarted = new Promise<void>((resolve) => {
    markStaleListStarted = resolve;
  });
  let releaseStaleList!: () => void;
  const staleListGate = new Promise<void>((resolve) => {
    releaseStaleList = resolve;
  });
  let markHandoffRpcDone!: () => void;
  const handoffRpcDone = new Promise<void>((resolve) => {
    markHandoffRpcDone = resolve;
  });

  const prevRequest = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/thread/catalog/read" && gateNextThreadList) {
      gateNextThreadList = false;
      // Capture the pre-handoff thread snapshot before suspending so releasing after handoff
      // simulates a stale in-flight refresh that predates the new target thread.
      const staleResult = await prevRequest<T>(method, params);
      markStaleListStarted();
      await staleListGate;
      return staleResult;
    }
    if (method === "codexhost/thread/tree/read") {
      return {
        parents: { ...treeParents },
        ...(params.includeHandoffs ? { handoffs: { ...handoffEdges } } : {}),
      } as T;
    }
    const result = await prevRequest<T>(method, params);
    if (method === THREAD_HANDOFF_METHOD) {
      const targetId = (result as { threadId: string; handoff: ThreadHandoffMetadata }).threadId;
      const meta = (result as { threadId: string; handoff: ThreadHandoffMetadata }).handoff;
      const sourceParent = treeParents[String(params.sourceThreadId)];
      if (sourceParent !== undefined) {
        treeParents[targetId] = sourceParent;
      }
      handoffEdges[targetId] = {
        sourceThreadId: String(params.sourceThreadId),
        createdAtMs: meta.createdAtMs,
      };
      markHandoffRpcDone();
    }
    return result;
  };

  const { call, events } = makeSessions();
  // Prime publishedCatalog so subsequent catalog diffs emit api-session/added proactively.
  await call("session/list", {});

  type SummaryEvent = {
    sessionId: string;
    projections?: {
      values?: {
        threadTreeParent?: string | null;
        threadTreeDescendantCount?: number;
        codexhostHandoffTarget?: string | null;
      };
    };
  };
  const addedSummaries: SummaryEvent[] = [];
  const origEmit = events.emit.bind(events);
  events.emit = ((event: string, ...args: unknown[]) => {
    if (event === "api-session/added" && args[0] && typeof args[0] === "object") {
      addedSummaries.push(args[0] as SummaryEvent);
    }
    return origEmit(event, ...args);
  }) as typeof events.emit;

  // Start a stale catalog refresh before session/handoff begins.
  gateNextThreadList = true;
  const staleListPromise = call("session/list", { refresh: true });
  await staleListStarted;

  // Hand off directly from sidebar without ever opening source via session/page.
  const handoffPromise = call<{ sessionId: string }>("session/handoff", {
    sessionId: source.id,
    targetHarnessId: "codex",
  });
  await handoffRpcDone;

  // Release the stale pre-handoff refresh; session/handoff must NOT settle on that stale snapshot
  // and must run a follow-up refreshAfterCurrent() that proactively publishes the successor.
  releaseStaleList();
  await staleListPromise;
  const created = await handoffPromise;
  const targetId = created.sessionId;

  // Verify proactive api-session/added publication WITHOUT making another session/list request.
  const publishedTarget = addedSummaries.findLast((row) => row.sessionId === targetId);
  assert.ok(publishedTarget, "expected target session to be proactively published after handoff");
  assert.equal(publishedTarget.projections?.values?.threadTreeParent, parent.id);

  const publishedSource = addedSummaries.findLast((row) => row.sessionId === source.id);
  assert.equal(publishedSource?.projections?.values?.codexhostHandoffTarget, targetId);

  const publishedParent = addedSummaries.findLast((row) => row.sessionId === parent.id);
  assert.equal(publishedParent?.projections?.values?.threadTreeDescendantCount, 2);
});
