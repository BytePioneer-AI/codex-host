import assert from "node:assert/strict";
import { it } from "node:test";
import { ChThreadHistory } from "../src/ch-thread-history.ts";
import { estimateApproxBytes } from "../src/view-memory-budget.ts";
import {
  IDLE_VIEW_MS,
  MAX_RETIRED_VIEW_ORIGINS,
  VIEW_OPEN_GRACE_MS,
  WebThreadStates,
} from "../src/web-thread-state.ts";
import { FakeChHost } from "./support/ch-host.ts";
import { defined } from "./support/defined.ts";

function tracked(states: WebThreadStates, id: string) {
  const host = new FakeChHost();
  const view = new ChThreadHistory(host, host.add(id, "/project"), "fake", () => {});
  const state = states.ensure(id);
  state.view = view;
  state.reading = Promise.resolve(view);
  state.controls = Promise.resolve();
  state.usageReadAt = 1;
  state.historyReadAt = 2;
  state.harnessId = "fake";
  return view;
}

it("clears every derived field for all Threads on a new Host generation, keeping owners and origins", () => {
  const states = new WebThreadStates();
  const a = tracked(states, "a");
  const b = tracked(states, "b");
  assert.deepEqual(states.newHostGeneration(), [a, b]);
  for (const [id, view] of [
    ["a", a],
    ["b", b],
  ] as const) {
    const state = states.get(id);
    assert.deepEqual(Object.keys(state ?? {}).sort(), ["harnessId", "viewOrigin"]);
    assert.equal(state?.viewOrigin, view.log.lastSeq + 2);
  }
  assert.deepEqual(states.views(), []);
});

it("discards one view without touching its in-flight read or other Threads", () => {
  const states = new WebThreadStates();
  const a = tracked(states, "a");
  const b = tracked(states, "b");
  states.discardView("a", a);
  assert.equal(states.view("a"), undefined);
  assert.ok(states.get("a")?.reading, "an in-flight read settles on its own");
  assert.equal(states.get("a")?.usageReadAt, undefined);
  assert.equal(states.get("a")?.controls, undefined);
  assert.equal(states.get("a")?.viewOrigin, a.log.lastSeq + 2);
  assert.equal(states.view("b"), b);
});

it("drops only the views that stayed unfollowed, unread and idle for ten minutes", () => {
  const states = new WebThreadStates();
  const views = Object.fromEntries(
    ["idle", "followed", "reading", "swr-reading", "running"].map((id) => [
      id,
      tracked(states, id),
    ]),
  );
  for (const id of ["idle", "followed", "running"]) delete states.get(id)?.reading;
  defined(states.get("swr-reading")).swrReading = true;
  const start = 1_800_000_000_000;
  let unfollow = () => {};
  views.followed?.log.follow(
    {
      id: "browser",
      closed: false,
      push: () => {},
      onClose: (cleanup) => (unfollow = cleanup),
      end: () => {},
      fail: () => {},
    },
    {},
  );
  const check = (elapsed: number) =>
    states.discardIdleViews(start + elapsed, (id) => id === "running");
  const live = () => states.views().map(([id]) => id);
  check(0);
  check(IDLE_VIEW_MS - 1);
  assert.deepEqual(live(), ["idle", "followed", "reading", "swr-reading", "running"]);
  check(IDLE_VIEW_MS);
  assert.deepEqual(live(), ["followed", "reading", "swr-reading", "running"]);
  assert.deepEqual(Object.keys(states.get("idle") ?? {}).sort(), ["harnessId", "viewOrigin"]);
  assert.equal(states.get("idle")?.viewOrigin, (views.idle?.log.lastSeq ?? 0) + 2);
  // Leaving starts the ten minutes; time spent followed does not count.
  unfollow();
  check(IDLE_VIEW_MS + 1);
  // A browser that opens and leaves between two checks is seen by its read.
  defined(states.get("followed")).historyReadAt = start + IDLE_VIEW_MS + 5;
  check(2 * IDLE_VIEW_MS + 4);
  assert.deepEqual(live(), ["followed", "reading", "swr-reading", "running"]);
  check(2 * IDLE_VIEW_MS + 5);
  assert.deepEqual(live(), ["reading", "swr-reading", "running"]);
  // Once the in-flight SWR reading settles, the view becomes eligible for idle eviction.
  delete defined(states.get("swr-reading")).reading;
  delete defined(states.get("swr-reading")).swrReading;
  check(2 * IDLE_VIEW_MS + 6);
  check(3 * IDLE_VIEW_MS + 6);
  assert.deepEqual(live(), ["reading", "running"]);
});

it("replaces confirmed owners as a whole and forgets Threads nothing else tracks", () => {
  const states = new WebThreadStates();
  tracked(states, "kept-with-view");
  states.setHarness("only-owner", "fake");
  states.replaceHarnesses(new Map([["new", "other"]]));
  assert.equal(states.harnessId("only-owner"), undefined);
  assert.equal(states.get("only-owner"), undefined);
  assert.equal(states.harnessId("kept-with-view"), undefined);
  assert.ok(states.view("kept-with-view"), "a followed view survives a catalog refresh");
  assert.equal(states.harnessId("new"), "other");
  states.ensure("unknown");
  states.prune("unknown");
  assert.equal(states.get("unknown"), undefined);
});

it("forgets known Turns on every live view", () => {
  const states = new WebThreadStates();
  const a = tracked(states, "a");
  a.thread.turns = [{ id: "t", status: "completed", items: [], fingerprint: "f" }];
  states.forgetKnownTurns();
  assert.equal(a.thread.turns[0]?.fingerprint, undefined);
});

it("bounds retired-only viewOrigin entries with LRU eviction and preserves a monotonic floor", () => {
  const states = new WebThreadStates();
  const total = MAX_RETIRED_VIEW_ORIGINS + 32;
  let evictedOrigin = 0;
  for (let i = 0; i < total; i++) {
    const id = `retired-${i}`;
    const view = tracked(states, id);
    if (i === 0) {
      for (let seq = 0; seq < 60; seq++) {
        view.log.setProjection(`k-${seq}`, seq);
      }
      evictedOrigin = view.log.lastSeq + 2;
    }
    const state = states.get(id)!;
    delete state.reading;
    delete state.harnessId;
    states.discardView(id, view);
  }
  assert.equal(states.droppedViewIds().length, MAX_RETIRED_VIEW_ORIGINS);
  assert.equal(states.get("retired-0"), undefined);
  assert.ok(states.get(`retired-${total - 1}`)?.viewOrigin !== undefined);
  assert.ok(evictedOrigin >= 62);
  // Evicted threads and rebuilt journals never regress below the evicted watermark floor.
  assert.ok((states.originFor("retired-0") ?? 0) >= evictedOrigin);
  assert.ok((states.originFor("brand-new") ?? 0) >= evictedOrigin);
  const droppedSeq = states.reserveDroppedProjectionSeq(`retired-${total - 1}`);
  assert.ok(droppedSeq !== undefined && droppedSeq >= evictedOrigin - 1);
});

it("estimates approximate bytes without JSON.stringify, honors bounds, and caches unchanged views", () => {
  // Cyclic object + BigInt would throw under JSON.stringify; estimator terminates safely.
  const cyclic: Record<string, unknown> = { count: 42n, payload: "x".repeat(500) };
  cyclic.self = cyclic;
  const cyclicBytes = estimateApproxBytes(cyclic, { maxDepth: 4, maxNodes: 64 });
  assert.ok(cyclicBytes > 1000 && cyclicBytes < 20_000);

  const capped = estimateApproxBytes({ text: "a".repeat(50_000) }, { maxBytes: 4096 });
  assert.equal(capped, 4096);

  const host = new FakeChHost();
  const thread = host.add("est-1", "/project");
  const view = new ChThreadHistory(host, thread, "fake", () => {});
  const emptyBytes = view.estimatedBytes();
  assert.ok(emptyBytes >= 1024);
  assert.equal(view.estimatedBytes(), emptyBytes);

  view.update({
    ...thread,
    turns: [
      {
        id: "t-1",
        status: "completed",
        items: [
          { id: "u-1", type: "userMessage", content: [{ type: "text", text: "hello" }] },
          { id: "a-1", type: "agentMessage", text: "y".repeat(8192) },
        ],
      },
    ],
  });
  const grownBytes = view.estimatedBytes();
  assert.ok(grownBytes > emptyBytes + 16_000);
  assert.equal(view.estimatedBytes(), grownBytes);
});

it("evicts oldest idle views by historyReadAt under byte/count pressure without waiting IDLE_VIEW_MS", () => {
  const states = new WebThreadStates({ maxBytes: 25_000, maxViews: 24, openGraceMs: 30_000 });
  const makeLoaded = (id: string, readAt: number, payloadChars: number) => {
    const host = new FakeChHost();
    const row = host.add(id, "/project");
    const view = new ChThreadHistory(host, row, "fake", () => {});
    view.update({
      ...row,
      turns: [
        {
          id: `${id}-turn`,
          status: "completed",
          items: [
            { id: `${id}-u`, type: "userMessage", content: [{ type: "text", text: "q" }] },
            { id: `${id}-a`, type: "agentMessage", text: "z".repeat(payloadChars) },
          ],
        },
      ],
    });
    const state = states.ensure(id);
    state.view = view;
    state.harnessId = "fake";
    state.followedOnce = true;
    state.historyReadAt = readAt;
    states.markViewInstalled(view, readAt);
    return view;
  };

  // Insertion order in Map is a -> b -> c, while true last-read order is b (oldest) < c < a (newest).
  const now = 1_800_000_000_000;
  const a = makeLoaded("a", now - 10_000, 3_000);
  const b = makeLoaded("b", now - 30_000, 3_000);
  const c = makeLoaded("c", now - 20_000, 3_000);
  assert.ok(a.estimatedBytes() + b.estimatedBytes() + c.estimatedBytes() > 25_000);

  const result = states.evictUnderPressure(now, () => false);
  assert.equal(
    result.evictedIds[0],
    "b",
    "must evict oldest historyReadAt, not Map insertion order",
  );
  assert.equal(result.softOverflow, false);
  assert.equal(states.view("b"), undefined);
  assert.ok(states.view("a") === a, "most recently accessed idle view stays live");
  assert.equal(states.originFor("b"), b.log.lastSeq + 2);
  // Reopening an evicted Thread with originFor("b") advances sequences strictly past prior tail.
  const reopenedHost = new FakeChHost();
  const reopenedRow = reopenedHost.add("b", "/project");
  const reopenedB = new ChThreadHistory(
    reopenedHost,
    reopenedRow,
    "fake",
    () => {},
    states.originFor("b"),
  );
  reopenedB.update({
    ...reopenedRow,
    turns: [
      {
        id: "b-turn-reopen",
        status: "completed",
        items: [
          { id: "b-u2", type: "userMessage", content: [{ type: "text", text: "again" }] },
          { id: "b-a2", type: "agentMessage", text: "ok" },
        ],
      },
    ],
  });
  assert.ok(reopenedB.log.firstSeq >= b.log.lastSeq + 2);
  assert.ok(reopenedB.log.lastSeq > b.log.lastSeq + 2);

  // Count pressure also evicts oldest remaining idle view while keeping origins monotonic.
  const countStates = new WebThreadStates({ maxBytes: 64 * 1024 * 1024, maxViews: 1 });
  const x = tracked(countStates, "x");
  const y = tracked(countStates, "y");
  delete countStates.get("x")!.reading;
  delete countStates.get("y")!.reading;
  countStates.get("x")!.followedOnce = true;
  countStates.get("y")!.followedOnce = true;
  countStates.get("x")!.historyReadAt = now - 5_000;
  countStates.get("y")!.historyReadAt = now - 15_000;
  const countResult = countStates.evictUnderPressure(now, () => false);
  assert.deepEqual(countResult.evictedIds, ["y"]);
  assert.equal(countStates.view("x"), x);
  assert.equal(countStates.view("y"), undefined);
  assert.equal(countStates.originFor("y"), y.log.lastSeq + 2);
});

it("protects followed, running, any reading (including SWR), paging, and pre-first-follow views from pressure eviction", async () => {
  const states = new WebThreadStates({ maxBytes: 1, maxViews: 0, openGraceMs: VIEW_OPEN_GRACE_MS });
  const now = 1_800_000_000_000;
  const setup = (id: string, followedOnce = true) => {
    const view = tracked(states, id);
    const state = states.get(id)!;
    delete state.reading;
    state.followedOnce = followedOnce;
    state.historyReadAt = now - 60_000;
    states.markViewInstalled(view, now);
    return view;
  };

  const followed = setup("followed");
  const running = setup("running");
  const fgReading = setup("fg-reading");
  const swrReading = setup("swr-reading");
  const paging = setup("paging");
  const opening = setup("opening", false);

  let unfollow = () => {};
  followed.log.follow(
    {
      id: "browser",
      closed: false,
      push: () => {},
      onClose: (cleanup) => (unfollow = cleanup),
      end: () => {},
      fail: () => {},
    },
    {},
  );
  states.get("fg-reading")!.reading = Promise.resolve(fgReading);
  states.get("swr-reading")!.reading = Promise.resolve(swrReading);
  states.get("swr-reading")!.swrReading = true;

  const pagingGate = Promise.withResolvers<void>();
  const pagingRun = states.trackPageRead("paging", paging, () => pagingGate.promise);

  // Every view is protected: pressure eviction soft-overflows cleanly without evicting any.
  const first = states.evictUnderPressure(now, (id) => id === "running");
  assert.deepEqual(first.evictedIds, []);
  assert.equal(first.softOverflow, true);
  assert.equal(states.pressureDiagnostics().softOverflows, 1);
  assert.equal(states.views().length, 6);

  // After openGraceMs passes, the never-followed view becomes evictable while others stay protected.
  const afterGrace = states.evictUnderPressure(now + VIEW_OPEN_GRACE_MS, (id) => id === "running");
  assert.deepEqual(afterGrace.evictedIds, ["opening"]);
  assert.equal(states.view("opening"), undefined);
  assert.equal(states.originFor("opening"), opening.log.lastSeq + 2);
  assert.equal(states.views().length, 5);

  // Release SWR reading, foreground reading, paging, and follower; only running remains protected.
  delete states.get("swr-reading")!.reading;
  delete states.get("swr-reading")!.swrReading;
  delete states.get("fg-reading")!.reading;
  pagingGate.resolve();
  await pagingRun;
  unfollow();

  const afterRelease = states.evictUnderPressure(
    now + VIEW_OPEN_GRACE_MS + 1,
    (id) => id === "running",
  );
  assert.deepEqual(
    new Set(afterRelease.evictedIds),
    new Set(["followed", "fg-reading", "swr-reading", "paging"]),
  );
  assert.equal(afterRelease.softOverflow, true);
  assert.deepEqual(
    states.views().map(([id]) => id),
    ["running"],
  );
  assert.equal(states.view("running"), running);
});
