import assert from "node:assert/strict";
import { it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { ChThreadHistory } from "../src/ch-thread-history.ts";
import { RpcError } from "../src/transport.ts";
import { FakeChHost } from "./support/ch-host.ts";

function barrier() {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return {
    entered: entered.promise,
    release: release.resolve,
    reject: release.reject,
    pause: () => {
      entered.resolve();
      return release.promise;
    },
  };
}

function historyFixture() {
  const host = new FakeChHost();
  const row = host.add("history", "/project");
  row.turns = Array.from({ length: 12 }, (_, i) => ({
    id: `turn-${i}`,
    status: "completed",
    startedAt: 1000 + i * 60,
    completedAt: 1030 + i * 60,
    items: [{ id: `agent-${i}`, type: "agentMessage", text: `Answer ${i}` }],
  }));
  return { host, row };
}

it("a slow background older page does not block new tail output", async (t) => {
  const host = new FakeChHost();
  const row = host.add("history", "/project");
  const initial = row.turns[0];
  assert.ok(initial);
  row.turns = Array.from({ length: 12 }, (_, i) => ({ ...initial, id: `turn-${i}` }));
  const view = new ChThreadHistory(host, row, "fake", () => {});
  await view.refresh();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  t.after(() => release());
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "thread/turns/list" && params.cursor) await gate;
    return request<T>(method, params);
  };
  const older = view.prefetchOlder();
  row.turns.push({ ...initial, id: "new-turn" });
  row.updatedAt++;
  let timeout: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      view.refresh(),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Tail blocked by background history")), 500);
      }),
    ]);
    assert.equal(view.thread.turns.at(-1)?.id, "new-turn");
  } finally {
    clearTimeout(timeout);
    release();
    await older;
  }
  assert.equal(view.thread.turns[0]?.id, "turn-2");
  const count = host.requests.length;
  await view.prefetchOlder();
  assert.equal(host.requests.length, count, "reopening does not drain another older page");
});

it("preserves turns prepended during async prewarmImages and discards stale refreshes after invalidateRefresh", async (t) => {
  const host = new FakeChHost();
  const row = host.add("prewarm-race", "/project");
  const initial = row.turns[0];
  assert.ok(initial);
  row.turns = Array.from({ length: 12 }, (_, i) => ({ ...initial, id: `turn-${i}` }));

  let releasePrewarm: (() => void) | undefined;
  let prewarmEntered: (() => void) | undefined;
  let blockPrewarm = false;
  const view = new ChThreadHistory(host, row, "fake", () => {}, undefined, undefined, undefined, {
    prewarmImages: async () => {
      if (!blockPrewarm) return;
      prewarmEntered?.();
      await new Promise<void>((resolve) => {
        releasePrewarm = resolve;
      });
    },
  });
  t.after(() => releasePrewarm?.());

  await view.refresh();
  assert.equal(view.thread.turns[0]?.id, "turn-7");

  // Start a tail refresh and pause inside prewarmImages while loadOlder() prepends older turns.
  row.turns.push({ ...initial, id: "turn-12" });
  row.updatedAt++;
  blockPrewarm = true;
  const entered = new Promise<void>((resolve) => {
    prewarmEntered = resolve;
  });
  const refreshing = view.refresh(true);
  await entered;

  blockPrewarm = false;
  await view.loadOlder();
  assert.equal(view.thread.turns[0]?.id, "turn-2");

  releasePrewarm?.();
  await refreshing;
  assert.equal(
    view.thread.turns[0]?.id,
    "turn-2",
    "refresh finishing after prewarmImages must keep turns prepended while awaiting prewarm",
  );
  assert.equal(view.thread.turns.at(-1)?.id, "turn-12");

  // If invalidateRefresh() fires while prewarmImages is awaiting, the stale refresh must not write back.
  row.turns.push({ ...initial, id: "turn-stale" });
  row.updatedAt++;
  blockPrewarm = true;
  const staleEntered = new Promise<void>((resolve) => {
    prewarmEntered = resolve;
  });
  const staleRefresh = view.refresh(true);
  await staleEntered;
  view.invalidateRefresh();
  releasePrewarm?.();
  await staleRefresh;
  assert.equal(
    view.thread.turns.at(-1)?.id,
    "turn-12",
    "invalidated refresh must abort after prewarmImages instead of applying stale turns",
  );
});

for (const invalidate of ["invalidateRefresh", "forgetKnownTurns"] as const) {
  for (const pauseAt of ["page", "prewarm"] as const) {
    it(`discards an older page paused at ${pauseAt} after ${invalidate}`, async (t) => {
      const { host, row } = historyFixture();
      const changed = row.turns[3]?.items[0];
      assert.ok(changed);
      changed.text = "BEFORE-RESET";
      const stale = barrier();
      t.after(() => stale.release());
      let paused = false;
      const pauseOnce = async () => {
        if (paused) return;
        paused = true;
        await stale.pause();
      };
      const request = host.request.bind(host);
      host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
        const result = await request<T>(method, params);
        if (pauseAt === "page" && method === "thread/turns/list" && params.cursor)
          await pauseOnce();
        return result;
      };
      const view = new ChThreadHistory(
        host,
        row,
        "fake",
        () => {},
        undefined,
        undefined,
        undefined,
        {
          prewarmImages: async (turns) => {
            if (pauseAt === "prewarm" && turns.some((turn) => turn.id === "turn-3"))
              await pauseOnce();
          },
        },
      );
      await view.refresh();
      const tail = structuredClone(view.log.events);
      const through = view.log.lastSeq;
      const boundary = view.log.firstSeq;

      const prefetch = view.prefetchOlder();
      await stale.entered;
      const stalePage = view.olderPage(through, boundary).then(
        () => undefined,
        (error: unknown) => error,
      );
      changed.text = "AFTER-RESET";
      row.updatedAt++;
      view[invalidate]();
      await view.refresh(true);

      // Only the obsolete request is gated. The fresh fake RPC and image prewarm
      // both finish in microtasks, before the next event-loop turn.
      const page = await Promise.race([view.olderPage(through, boundary), setImmediate()]);
      assert.ok(page, "new paging must finish independently of the obsolete request");
      assert.match(JSON.stringify(page.records), /AFTER-RESET/);
      assert.doesNotMatch(JSON.stringify(page.records), /BEFORE-RESET/);
      assert.equal(page.hasMore, true);
      assert.deepEqual(view.thread.turns, row.turns.slice(-10));
      assert.deepEqual(view.log.events.slice(-tail.length), tail);
      assert.equal(view.log.lastSeq, through);
      const events = structuredClone(view.log.events);

      stale.release();
      await prefetch;
      const error = await stalePage;
      assert.ok(error instanceof RpcError);
      assert.equal(error.code, "host/resync");
      assert.deepEqual(view.thread.turns, row.turns.slice(-10));
      assert.deepEqual(view.log.events, events);

      // A discarded prefetch has not used up the window's one background page.
      await view.prefetchOlder();
      assert.deepEqual(view.thread.turns, row.turns);
      assert.equal(view.hasMoreHistory, false);
    });
  }
}

it("keeps a replacement prefetch and its shared page in flight when an obsolete prefetch fails", async (t) => {
  const { host, row } = historyFixture();
  const view = new ChThreadHistory(host, row, "fake", () => {});
  await view.refresh();
  host.historyError = "temporary failure";
  await assert.rejects(view.prefetchOlder(), /temporary failure/);
  host.historyError = undefined;

  const stale = barrier();
  const fresh = barrier();
  t.after(() => {
    stale.release();
    fresh.release();
  });
  const gates = [stale, fresh];
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    const result = await request<T>(method, params);
    if (method === "thread/turns/list" && params.cursor) await gates.shift()?.pause();
    return result;
  };
  const through = view.log.lastSeq;
  const boundary = view.log.firstSeq;
  const obsolete = view.prefetchOlder();
  await stale.entered;
  view.invalidateRefresh();
  await view.refresh(true);
  const replacement = view.prefetchOlder();
  assert.equal(await Promise.race([fresh.entered.then(() => true), setImmediate()]), true);

  const rejected = assert.rejects(obsolete, /obsolete failure/);
  stale.reject(new Error("obsolete failure"));
  await rejected;
  const page = view.olderPage(through, boundary);
  assert.equal(await Promise.race([page, setImmediate()]), undefined);
  assert.equal(
    await Promise.race([view.prefetchOlder().then(() => true), setImmediate()]),
    true,
    "the obsolete rejection must not reset the replacement's prefetch marker",
  );
  fresh.release();
  await replacement;
  assert.equal((await page).hasMore, true);
  assert.deepEqual(view.thread.turns, row.turns.slice(-10));

  await view.prefetchOlder();
  assert.deepEqual(view.thread.turns, row.turns.slice(-10));
  view.invalidateRefresh();
  await view.prefetchOlder();
  assert.deepEqual(view.thread.turns, row.turns.slice(-10));
  await view.loadOlder();
  assert.deepEqual(view.thread.turns, row.turns);
});
