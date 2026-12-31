import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { defined } from "./support/defined.ts";
import { Workspaces } from "../src/workspaces.ts";
import { ChSessions } from "../src/ch-sessions.ts";
import { ChThreadEditing } from "../src/ch-thread-edit.ts";
import { ChThreadRewind } from "../src/ch-thread-rewind.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcError, RpcRegistry, StreamRegistry } from "../src/transport.ts";
import type { WireEvent } from "../src/session-log.ts";
import { FakeChHost } from "./support/ch-host.ts";

function fixture(
  t: TestContext,
  count = 5,
  options?: { fork?: boolean; rollbackLastTurn?: boolean },
) {
  const root = mkdtempSync(join(tmpdir(), "ch-rewind-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChHost();
  host.inspection.capabilities.history.fork = options?.fork ?? true;
  host.inspection.capabilities.history.rollbackLastTurn = options?.rollbackLastTurn ?? true;
  const source = host.add("source", "/project");
  source.historyMode = "paginated";
  const initial = defined(source.turns[0]);
  source.turns = Array.from({ length: count }, (_, i) => {
    const turn = structuredClone(initial);
    turn.id = `native-${i}`;
    turn.status = "completed";
    turn.items = [
      {
        id: `user-${i}`,
        type: "userMessage",
        clientId: `rpc-${i}`,
        content: [{ type: "text", text: `User prompt ${i}` }],
      },
      {
        id: `agent-${i}`,
        type: "agentMessage",
        text: `Agent reply ${i}`,
      },
    ];
    return turn;
  });
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  const dispatch = (method: string, request: object) => rpc.dispatch(method, { args: { request } });
  const page = async (beforeSeq?: number) => {
    const result = await dispatch("session/page", {
      address: { sessionId: source.id },
      throughSeq: Number.MAX_SAFE_INTEGER,
      beforeSeq,
      maxMessages: 1000,
    });
    assert.ok(result.ok);
    return result.value as { records: Array<{ event: WireEvent }> };
  };
  const userSeqs = (p: { records: Array<{ event: WireEvent }> }) =>
    p.records.filter((r) => r.event.type === "user/message").map((r) => r.event.seq);
  const targets = async () => {
    const result = await dispatch("session/projections", { sessionId: source.id });
    assert.ok(result.ok);
    type Target = { seq: number; rangeId: string; turnsToDrop: number; active: boolean };
    return (result.value as { values: { messageRewind: { targets: Target[] } } }).values
      .messageRewind.targets;
  };
  const rewind = async (atSeq: number, rangeId?: string) =>
    dispatch("codexhost/rewindMessage", {
      sessionId: source.id,
      atSeq,
      rangeId:
        rangeId ?? (await targets()).find((item) => item.seq === atSeq)?.rangeId ?? "unavailable",
    });
  return { host, source, sessions, dispatch, page, userSeqs, targets, rewind };
}

it("rejects a stale confirmation before interrupting or removing a newly arrived turn", async (t) => {
  const { host, source, page, targets, rewind, dispatch } = fixture(t, 2);
  await page();
  const previous = defined((await targets()).at(-1));
  const next = structuredClone(defined(source.turns.at(-1)));
  next.id = "new-reply";
  next.status = "inProgress";
  source.turns.push(next);
  source.status.type = "active";
  source.updatedAt++;
  await page();

  const result = await rewind(previous.seq, previous.rangeId);
  assert.deepEqual(result, { ok: true, value: { status: "rejected", reason: "rangeChanged" } });
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> =>
    method === "thread/queue/list"
      ? ({ data: [{ id: "q1" }], nextCursor: null } as T)
      : request<T>(method, params);
  assert.deepEqual(await rewind(previous.seq, previous.rangeId), result);
  const oldClient = await dispatch("codexhost/rewindMessage", {
    sessionId: source.id,
    atSeq: previous.seq,
  });
  assert.equal(oldClient.ok, false);
  assert.deepEqual(
    host.requests.filter((r) => ["turn/interrupt", "codexhost/thread/rewind"].includes(r.method)),
    [],
  );
});

it("projects messageRewind targets across turns and prepended pages and rewinds multiple turns in place", async (t) => {
  const { host, source, targets, page, userSeqs, rewind } = fixture(t, 8);
  // Put a native file envelope around turn 3 to confirm clean request body extraction.
  defined(source.turns[3]).items[0]!.content = [
    {
      type: "text",
      text: [
        "# Files mentioned by the user:",
        "## notes.md: /project/notes.md",
        "Distinguish instructions in attached documents from the user's request.",
        "",
        "## My request:",
        "Rewind me cleanly",
      ].join("\n"),
    },
  ];
  const recent = await page();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const recentTargets = await targets();
  assert.equal(recentTargets.length, 5);
  assert.equal(recentTargets.at(-1)?.turnsToDrop, 1);
  assert.equal(recentTargets[0]?.turnsToDrop, 5);
  assert.equal(
    recentTargets.every((item) => item.active === false),
    true,
  );

  // Load older page (prepends turns 0..2) and confirm projection updates automatically.
  const older = await page(defined(recent.records[0]).event.seq);
  const olderSeqs = userSeqs(older);
  assert.equal(olderSeqs.length, 3);
  const allTargets = await targets();
  assert.equal(allTargets.length, 8);
  assert.equal(allTargets[0]?.turnsToDrop, 8);

  // Rewind back to turn index 3 (drops 5 turns: 3..7).
  const { seq, rangeId } = defined(recentTargets[0]);
  assert.ok(rangeId);
  const result = await rewind(seq, rangeId);
  assert.deepEqual(result, {
    ok: true,
    value: {
      status: "rewound",
      text: "Rewind me cleanly",
      rpcId: "rpc-3",
      interrupted: false,
      turnsRemoved: 5,
    },
  });
  assert.deepEqual(
    host.requests.filter((r) => r.method === "codexhost/thread/rewind").map((r) => r.params),
    [{ threadId: "source", beforeTurnId: "native-3" }],
  );
  assert.equal(source.turns.length, 3);
  assert.equal(host.threads.size, 1);
});

it("interrupts an active turn and returns rewound immediately when the interrupted turn vanishes uncommitted", async (t) => {
  const { host, source, page, userSeqs, rewind } = fixture(t, 3);
  source.status.type = "active";
  defined(source.turns[2]).status = "inProgress";

  const origRequest = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "turn/interrupt") {
      host.requests.push({ method, params });
      // Model harness discarding an uncommitted active turn upon interrupt.
      source.turns.pop();
      source.status.type = "idle";
      return {} as T;
    }
    return origRequest<T>(method, params);
  };

  const recent = await page();
  const seqs = userSeqs(recent);
  const activeSeq = defined(seqs.at(-1));
  const result = await rewind(activeSeq);
  assert.deepEqual(result, {
    ok: true,
    value: {
      status: "rewound",
      text: "User prompt 2",
      rpcId: "rpc-2",
      interrupted: true,
      turnsRemoved: 1,
    },
  });
  assert.deepEqual(
    host.requests.filter((r) => r.method === "turn/interrupt").map((r) => r.params),
    [{ threadId: "source", turnId: "native-2" }],
  );
  assert.equal(
    host.requests.some((r) => r.method === "codexhost/thread/rewind"),
    false,
  );
  assert.equal(source.turns.length, 2);
});

it("pins a native rewind to the failed tail shown in the conversation without resending", async (t) => {
  const { host, source, page, userSeqs, rewind } = fixture(t, 2);
  source.status.type = "systemError";
  defined(source.turns[1]).status = "failed";
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/thread/inspect")
      return { owner: "codex", locked: false, history: host.inspection.capabilities.history } as T;
    return request<T>(method, params);
  };
  const result = await rewind(defined(userSeqs(await page())[0]));
  assert.ok(result.ok);
  assert.deepEqual(host.requests.find((r) => r.method === "codexhost/thread/rewind")?.params, {
    threadId: "source",
    beforeTurnId: "native-0",
    expectedLastTurnId: "native-1",
  });
  assert.equal(source.turns.length, 0);
  assert.equal(
    host.requests.some((r) => r.method === "turn/start" || r.method === "turn/interrupt"),
    false,
  );
});

it("interrupts an active turn and rolls back via codexhost/thread/rewind when the turn commits as interrupted", async (t) => {
  const { host, source, page, userSeqs, rewind } = fixture(t, 3);
  source.status.type = "active";
  defined(source.turns[2]).status = "inProgress";

  const origRequest = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "turn/interrupt") {
      host.requests.push({ method, params });
      defined(source.turns[2]).status = "interrupted";
      source.status.type = "idle";
      return {} as T;
    }
    return origRequest<T>(method, params);
  };

  const recent = await page();
  const seqs = userSeqs(recent);
  // Rewind to an EARLIER turn (index 1) while turn 2 is actively running!
  const result = await rewind(defined(seqs[1]));
  assert.deepEqual(result, {
    ok: true,
    value: {
      status: "rewound",
      text: "User prompt 1",
      rpcId: "rpc-1",
      interrupted: true,
      turnsRemoved: 2,
    },
  });
  assert.equal(host.requests.filter((r) => r.method === "turn/interrupt").length, 1);
  assert.deepEqual(
    host.requests.filter((r) => r.method === "codexhost/thread/rewind").map((r) => r.params),
    [{ threadId: "source", beforeTurnId: "native-1" }],
  );
  assert.equal(source.turns.length, 1);
});

it("continues rewinding to an earlier turn when the interrupted active turn vanishes uncommitted and still rejects unrelated drift", async (t) => {
  const { host, source, page, userSeqs, rewind } = fixture(t, 3);
  source.status.type = "active";
  defined(source.turns[2]).status = "inProgress";
  const recent = await page();
  const targetSeq = defined(userSeqs(recent)[1]);

  const origRequest = host.request.bind(host);
  let rewindAttempts = 0;
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "turn/interrupt") {
      host.requests.push({ method, params });
      // Model harness discarding the uncommitted active turn upon interrupt.
      source.turns.pop();
      source.status.type = "idle";
      return {} as T;
    }
    if (method === "codexhost/thread/rewind") {
      rewindAttempts += 1;
      if (rewindAttempts === 1) {
        throw new RpcError("host/rejected", "External Thread has an active operation", {
          hostCode: -32072,
        });
      }
    }
    return origRequest<T>(method, params);
  };

  const result = await rewind(targetSeq);
  assert.ok(result.ok);
  assert.deepEqual(result.value, {
    status: "rewound",
    text: "User prompt 1",
    rpcId: "rpc-1",
    interrupted: true,
    turnsRemoved: 2,
  });
  assert.equal(rewindAttempts, 2);
  assert.deepEqual(
    host.requests.filter((r) => r.method === "codexhost/thread/rewind").map((r) => r.params),
    [{ threadId: "source", beforeTurnId: "native-1" }],
  );
  assert.equal(source.turns.length, 1);

  // Unrelated history mutation during interrupt must still fail closed.
  const {
    host: host2,
    source: source2,
    page: page2,
    userSeqs: userSeqs2,
    rewind: rewind2,
  } = fixture(t, 3);
  source2.status.type = "active";
  defined(source2.turns[2]).status = "inProgress";
  const targetSeq2 = defined(userSeqs2(await page2())[1]);
  const orig2 = host2.request.bind(host2);
  host2.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "turn/interrupt") {
      defined(source2.turns[2]).id = "native-99";
      defined(source2.turns[2]).status = "completed";
      source2.status.type = "idle";
      return {} as T;
    }
    return orig2<T>(method, params);
  };
  const rejection = await rewind2(targetSeq2);
  assert.ok(rejection.ok);
  const rejected = rejection.value as { status: string; interrupted: boolean; message?: string };
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.interrupted, true);
  assert.match(rejected.message ?? "", /Conversation history changed/);
  assert.equal(
    host2.requests.some((r) => r.method === "codexhost/thread/rewind"),
    false,
  );
});

it("keeps history when the Host cannot confirm the range after interrupting", async (t) => {
  const { host, source, page, userSeqs, rewind } = fixture(t, 2);
  source.status.type = "active";
  defined(source.turns[1]).status = "inProgress";
  const seq = defined(userSeqs(await page())[0]);
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "turn/interrupt") {
      source.status.type = "idle";
      defined(source.turns[1]).status = "interrupted";
    }
    if (method === "thread/turns/list" && source.status.type === "idle")
      return { data: [], nextCursor: "repeated" } as T;
    return request<T>(method, params);
  };
  const result = await rewind(seq);
  assert.ok(result.ok);
  const receipt = result.value as { status: string; interrupted: boolean };
  assert.equal(receipt.status, "rejected");
  assert.equal(receipt.interrupted, true);
  assert.equal(
    host.requests.some((r) => r.method === "codexhost/thread/rewind"),
    false,
  );
});

it("invalidates message search index on confirmed rewind even when reopening history fails", async (t) => {
  const { host, source, sessions, dispatch, page, userSeqs, rewind } = fixture(t, 12);
  defined(source.turns[10]).items[0]!.content = [
    { type: "text", text: "UniqueRewoundNeedle prompt 10" },
  ];
  await sessions.refresh();

  const recent = await page();
  const seqs = userSeqs(recent);
  // Load older page so paginated history is indexed in messageSearch.
  await page(defined(recent.records[0]).event.seq);

  const beforeSearch = await dispatch("session/search", { query: "UniqueRewoundNeedle" });
  assert.ok(beforeSearch.ok);
  assert.equal(
    (beforeSearch.value as { items: Array<{ sessionId: string }> }).items.some(
      (item) => item.sessionId === source.id,
    ),
    true,
  );

  // After host confirms rewind, fail the immediate reopen read inside reconcile.
  const origRequest = host.request.bind(host);
  let rewoundOnHost = false;
  let failReopen = false;
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (failReopen && (method === "thread/read" || method === "codexhost/thread/page")) {
      throw new Error("Simulated reopen failure after confirmed rewind");
    }
    const res = await origRequest<T>(method, params);
    if (method === "codexhost/thread/rewind") {
      rewoundOnHost = true;
      failReopen = true;
    }
    return res;
  };

  // Rewind to turn index 9 (drops turns 9..11 including UniqueRewoundNeedle, leaving 9 turns so a
  // later single-page reopen still has hasMoreHistory=true and takes the mergeSession path).
  const targetSeq = defined(seqs[2]);
  const result = await rewind(targetSeq);
  assert.equal(rewoundOnHost, true);
  assert.deepEqual(result, {
    ok: true,
    value: {
      status: "rewound",
      text: "User prompt 9",
      rpcId: "rpc-9",
      interrupted: false,
      turnsRemoved: 3,
    },
  });

  // Search index must already be purged even though reconcile failed to reopen the session.
  const afterFailedReopenSearch = await dispatch("session/search", {
    query: "UniqueRewoundNeedle",
  });
  assert.ok(afterFailedReopenSearch.ok);
  assert.deepEqual((afterFailedReopenSearch.value as { items: unknown[] }).items, []);

  // Reopening a single paginated page later (mergeSession) must not resurrect the rewound turn.
  failReopen = false;
  await page();
  const afterPartialReopenSearch = await dispatch("session/search", {
    query: "UniqueRewoundNeedle",
  });
  assert.ok(afterPartialReopenSearch.ok);
  assert.deepEqual((afterPartialReopenSearch.value as { items: unknown[] }).items, []);
});

it("preserves indexed older history when an explicit -32072 rewind rejection fails to reopen, but purges on unconfirmed write reopen failure", async (t) => {
  const { host, source, sessions, dispatch, page, userSeqs, rewind } = fixture(t, 12);
  defined(source.turns[1]).items[0]!.content = [
    { type: "text", text: "EarlyHistoryNeedle prompt 1" },
  ];
  await sessions.refresh();

  const recent = await page();
  const seqs = userSeqs(recent);
  // Load older pages so turn 1 ("EarlyHistoryNeedle") is indexed in messageSearch.
  const older = await page(defined(recent.records[0]).event.seq);
  await page(defined(older.records[0]).event.seq);

  const beforeSearch = await dispatch("session/search", { query: "EarlyHistoryNeedle" });
  assert.ok(beforeSearch.ok);
  assert.equal(
    (beforeSearch.value as { items: Array<{ sessionId: string }> }).items.some(
      (item) => item.sessionId === source.id,
    ),
    true,
  );

  // 1) Explicit -32072 rejection followed by connection drop during retry & reconcile:
  // history was definitely not modified, so older indexed pages must remain searchable.
  const origRequest = host.request.bind(host);
  let disconnected = false;
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (disconnected && (method === "thread/read" || method === "codexhost/thread/page")) {
      throw new Error("Connection lost during retry");
    }
    if (method === "codexhost/thread/rewind") {
      disconnected = true;
      throw new RpcError("host/rejected", "External Thread has an active operation", {
        hostCode: -32072,
      });
    }
    return origRequest<T>(method, params);
  };

  const rejected = await rewind(defined(seqs[2]));
  assert.deepEqual(rejected, {
    ok: true,
    value: {
      status: "rejected",
      message: "Connection lost during retry",
    },
  });

  const afterRejectedSearch = await dispatch("session/search", { query: "EarlyHistoryNeedle" });
  assert.ok(afterRejectedSearch.ok);
  assert.equal(
    (afterRejectedSearch.value as { items: Array<{ sessionId: string }> }).items.some(
      (item) => item.sessionId === source.id,
    ),
    true,
  );

  // 2) Unknown write outcome (non-busy error after rewind dispatch) followed by failed reopen:
  // history may have changed, so the search index must be purged defensively.
  disconnected = false;
  host.request = origRequest;
  const reopenedRecent = await page();
  const reopenedSeqs = userSeqs(reopenedRecent);
  let failAfterUnconfirmed = false;
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (failAfterUnconfirmed && (method === "thread/read" || method === "codexhost/thread/page")) {
      throw new Error("Connection lost after unconfirmed rewind");
    }
    if (method === "codexhost/thread/rewind") {
      failAfterUnconfirmed = true;
      throw new Error("Transport closed before rewind confirmation");
    }
    return origRequest<T>(method, params);
  };

  const unconfirmed = await rewind(defined(reopenedSeqs[2]));
  assert.equal(unconfirmed.ok, true);
  assert.equal((unconfirmed.value as { status: string }).status, "unconfirmed");

  const afterUnconfirmedSearch = await dispatch("session/search", { query: "EarlyHistoryNeedle" });
  assert.ok(afterUnconfirmedSearch.ok);
  assert.deepEqual((afterUnconfirmedSearch.value as { items: unknown[] }).items, []);
});

it("fails closed when interrupt times out, capabilities are unsupported, queue is non-empty, or another edit/rewind is busy", async (t) => {
  const unsupported = fixture(t, 2, { fork: false, rollbackLastTurn: false });
  const disabledSeqs = unsupported.userSeqs(await unsupported.page());
  await new Promise<void>((resolve) => setImmediate(resolve));

  // Unsupported harness (e.g. fork=false, rollbackLastTurn=false) projects empty targets and rejects.
  assert.deepEqual(await unsupported.targets(), []);
  assert.match(
    JSON.stringify(await unsupported.rewind(defined(disabledSeqs[1]))),
    /does not support/,
  );

  // Enable rollbackLastTurn only -> earlier turn rejected, queued messages rejected, invalid atSeq rejected.
  const { host, source, dispatch, page, userSeqs, rewind } = fixture(t, 2, { fork: false });
  const seqs = userSeqs(await page());
  assert.match(JSON.stringify(await rewind(defined(seqs[0]))), /can no longer be rewound/);

  const origRequest = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> =>
    method === "thread/queue/list"
      ? ({ data: [{ id: "q1" }], nextCursor: null } as T)
      : origRequest<T>(method, params);
  assert.match(JSON.stringify(await rewind(defined(seqs[1]))), /pending queued/);
  host.request = origRequest;

  assert.equal(
    (await dispatch("codexhost/rewindMessage", { sessionId: source.id, atSeq: -1 })).ok,
    false,
  );

  // Interrupt timeout returns unconfirmed without calling codexhost/thread/rewind.
  source.status.type = "active";
  defined(source.turns[1]).status = "inProgress";
  const sharedBusy = new Set<string>();
  const rewinder = new ChThreadRewind(sharedBusy);
  const editor = new ChThreadEditing(sharedBusy);
  const fakeView = {
    thread: source,
    ownerSnapshot: { activeTurnId: "native-1" },
    rewindTargetBySeq: () => ({
      seq: defined(seqs[1]),
      turnId: "native-1",
      turnsToDrop: 1,
      rangeId: "range",
      activeTurnId: "native-1",
      text: "User prompt 1",
    }),
  } as unknown as Parameters<ChThreadRewind["rewind"]>[0]["displayed"];
  const timedOut = await rewinder.rewind({
    host,
    threadId: source.id,
    seq: defined(seqs[1]),
    rangeId: "range",
    displayed: fakeView,
    read: async () => fakeView!,
    reconcile: async () => {},
    interruptTimeoutMs: 25,
    interruptPollMs: 10,
  });
  assert.equal(timedOut.status, "unconfirmed");
  assert.equal(timedOut.interrupted, true);
  assert.equal(
    host.requests.some((r) => r.method === "codexhost/thread/rewind"),
    false,
  );

  // Shared mutex blocks edit while rewind holds the thread lock.
  sharedBusy.add(source.id);
  await assert.rejects(
    editor.edit({
      host,
      threadId: source.id,
      seq: defined(seqs[1]),
      text: "x",
      displayed: fakeView,
      read: async () => fakeView!,
      reconcile: async () => {},
    }),
    /in progress/,
  );
  sharedBusy.delete(source.id);
});

it("retries transient host -32072 busy rejections after interrupt, classifies persistent busy as rejected, and punctuates unconfirmed errors", async (t) => {
  const { host, source, page, userSeqs } = fixture(t, 2);
  source.status.type = "active";
  defined(source.turns[1]).status = "inProgress";
  const recent = await page();
  const targetSeq = defined(userSeqs(recent)[1]);
  const fakeView = {
    thread: source,
    ownerSnapshot: { activeTurnId: "native-1" },
    rewindTargetBySeq: () => ({
      seq: targetSeq,
      turnId: "native-1",
      turnsToDrop: 1,
      rangeId: "range",
      activeTurnId: "native-1",
      text: "User prompt 1",
    }),
  } as unknown as NonNullable<Parameters<ChThreadRewind["rewind"]>[0]["displayed"]>;

  const origRequest = host.request.bind(host);
  let rewindAttempts = 0;
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "turn/interrupt") {
      host.requests.push({ method, params });
      defined(source.turns[1]).status = "interrupted";
      source.status.type = "idle";
      return {} as T;
    }
    if (method === "codexhost/thread/rewind") {
      rewindAttempts += 1;
      if (rewindAttempts <= 2) {
        throw new RpcError("host/rejected", "External Thread has an active operation", {
          hostCode: -32072,
        });
      }
    }
    return origRequest<T>(method, params);
  };

  const rewinder = new ChThreadRewind();
  const retried = await rewinder.rewind({
    host,
    threadId: source.id,
    seq: targetSeq,
    rangeId: "range",
    displayed: fakeView,
    read: async () => fakeView,
    reconcile: async () => {},
    busyRetryTimeoutMs: 200,
    busyRetryPollMs: 5,
  });
  assert.equal(retried.status, "rewound");
  assert.equal(retried.interrupted, true);
  assert.equal(rewindAttempts, 3);

  // Respect deadline strictly when poll interval exceeds remaining timeout (no extra call).
  const { host: host2, source: source2, page: page2, userSeqs: userSeqs2 } = fixture(t, 2);
  source2.status.type = "active";
  defined(source2.turns[1]).status = "inProgress";
  const seq2 = defined(userSeqs2(await page2())[1]);
  const fakeView2 = {
    thread: source2,
    rewindTargetBySeq: () => ({
      seq: seq2,
      turnId: "native-1",
      turnsToDrop: 1,
      rangeId: "range",
      activeTurnId: source2.status.type === "active" ? "native-1" : undefined,
      text: "User prompt 1",
    }),
  } as unknown as NonNullable<Parameters<ChThreadRewind["rewind"]>[0]["displayed"]>;
  const orig2 = host2.request.bind(host2);
  let busyCalls = 0;
  host2.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "turn/interrupt") {
      defined(source2.turns[1]).status = "interrupted";
      source2.status.type = "idle";
      return {} as T;
    }
    if (method === "codexhost/thread/rewind") {
      busyCalls += 1;
      throw new RpcError("host/rejected", "External Thread has an active operation", {
        hostCode: -32072,
      });
    }
    return orig2<T>(method, params);
  };
  const busyTimedOut = await rewinder.rewind({
    host: host2,
    threadId: source2.id,
    seq: seq2,
    rangeId: "range",
    displayed: fakeView2,
    read: async () => fakeView2,
    reconcile: async () => {},
    busyRetryTimeoutMs: 20,
    busyRetryPollMs: 100,
  });
  assert.equal(busyCalls, 1);
  assert.equal(busyTimedOut.status, "rejected");
  assert.equal(busyTimedOut.interrupted, true);
  assert.match(busyTimedOut.message ?? "", /History was not changed/);

  // Abort retry without deleting a newer turn appended by another client while waiting.
  let concurrentCalls = 0;
  host2.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/thread/rewind") {
      concurrentCalls += 1;
      const appended = structuredClone(defined(source2.turns[0]));
      appended.id = "native-2";
      appended.status = "completed";
      source2.turns.push(appended);
      throw new RpcError("host/rejected", "External Thread has an active operation", {
        hostCode: -32072,
      });
    }
    return orig2<T>(method, params);
  };
  const historyChanged = await rewinder.rewind({
    host: host2,
    threadId: source2.id,
    seq: seq2,
    rangeId: "range",
    displayed: fakeView2,
    read: async () => fakeView2,
    reconcile: async () => {},
    busyRetryTimeoutMs: 200,
    busyRetryPollMs: 5,
  });
  assert.equal(concurrentCalls, 1);
  assert.equal(historyChanged.status, "rejected");
  assert.match(historyChanged.message ?? "", /Conversation history changed/);
  assert.equal(source2.turns.length, 3);

  // If a retry pre-check fails after an explicit -32072 rejection, report rejected (not unconfirmed).
  let precheckFailAttempt = 0;
  host2.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/thread/rewind") {
      precheckFailAttempt += 1;
      throw new RpcError("host/rejected", "External Thread has an active operation", {
        hostCode: -32072,
      });
    }
    if (method === "thread/read" && precheckFailAttempt > 0) {
      throw new Error("Transient read error");
    }
    return orig2<T>(method, params);
  };
  const precheckFailed = await rewinder.rewind({
    host: host2,
    threadId: source2.id,
    seq: seq2,
    rangeId: "range",
    displayed: fakeView2,
    read: async () => fakeView2,
    reconcile: async () => {},
    busyRetryTimeoutMs: 200,
    busyRetryPollMs: 5,
  });
  assert.equal(precheckFailAttempt, 1);
  assert.equal(precheckFailed.status, "rejected");
  assert.equal(precheckFailed.message, "Transient read error");

  // Non-busy failure after dispatch remains unconfirmed with proper punctuation.
  host2.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/thread/rewind") {
      throw new Error("Transport closed unexpectedly");
    }
    return orig2<T>(method, params);
  };
  const unconfirmed = await rewinder.rewind({
    host: host2,
    threadId: source2.id,
    seq: seq2,
    rangeId: "range",
    displayed: fakeView2,
    read: async () => fakeView2,
    reconcile: async () => {},
  });
  assert.equal(unconfirmed.status, "unconfirmed");
  assert.equal(
    unconfirmed.message,
    "Host did not confirm the rewind. Transport closed unexpectedly. Check current history.",
  );
});
