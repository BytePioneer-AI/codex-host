import { describe, expect, it, vi } from "vitest";
import type {
  RelatedThreadFollowFrame,
  RelatedThreadReadResponse,
  RelatedThreadSummary,
  RelatedThreadTarget,
  RelatedThreadTurn,
} from "@codexhost/shared-contracts";
import { RelatedThreadsApiError } from "../src/client/related-threads/related-threads-api.ts";
import {
  classifyRelatedProbeError,
  navigateRelatedLink,
  parseRelatedDeepLink,
  waitForRelatedParent,
} from "../src/client/related-threads/related-threads-deeplink.ts";
import {
  RelatedThreadsStore,
  type RelatedThreadsTransport,
} from "../src/client/related-threads/related-threads-store.ts";

const TARGET: RelatedThreadTarget = {
  hostId: "local",
  parentId: "parent-1",
  childId: "sub-1",
  kind: "subagent",
};

const SUMMARY: RelatedThreadSummary = {
  hostId: "local",
  parentId: "parent-1",
  childId: "sub-1",
  kind: "subagent",
  title: "Planck",
  harnessId: "codex",
  harnessName: "Codex",
  status: "running",
  updatedAt: 1_765_200_000_000,
};

function makeTurns(from: number, to: number): RelatedThreadTurn[] {
  const out: RelatedThreadTurn[] = [];
  for (let i = from; i <= to; i += 1) {
    out.push({
      id: `t-${i}`,
      status: "completed",
      items: [{ type: "agentMessage", itemId: `m-${i}`, text: `Turn ${i}` }],
    });
  }
  return out;
}

describe("RelatedThreadsStore manual image retry", () => {
  it("publishes a retry only with the refreshed history, and ignores a disposed viewer", async () => {
    const first = Promise.withResolvers<RelatedThreadReadResponse>();
    const late = Promise.withResolvers<RelatedThreadReadResponse>();
    const read = vi
      .fn<RelatedThreadsTransport["read"]>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(late.promise);
    let pushFrame!: (frame: RelatedThreadFollowFrame) => void;
    const store = new RelatedThreadsStore({
      list: vi.fn(),
      read,
      follow: (_request, callbacks) => {
        pushFrame = callbacks.onFrame;
        return () => {};
      },
    });
    const image = { name: "preview.png", url: "/related-image?id=same-token", available: true };
    const turns: RelatedThreadTurn[] = [
      {
        id: "image-turn",
        status: "completed",
        items: [{ type: "imageView", itemId: "image-1", image }],
      },
    ];
    const payload = {
      epoch: "epoch-1",
      summary: SUMMARY,
      turns,
      nextCursor: null,
      hasOlder: false,
      liveSupported: true,
    };
    const seen: Array<ReturnType<typeof store.getViewerSnapshot>> = [];
    const unsubscribe = store.subscribeViewer(TARGET, () =>
      seen.push(store.getViewerSnapshot(TARGET)),
    );
    pushFrame({ type: "snapshot", ...payload });
    const refresh = store.refreshViewer(TARGET);
    await store.refreshViewer(TARGET);
    expect(store.getViewerSnapshot(TARGET).imageRetryGeneration).toBe(0);
    expect(read).toHaveBeenCalledTimes(1);

    const refreshedTurns = [{ ...turns[0]!, status: "inProgress" as const }];
    first.resolve({ ...TARGET, ...payload, turns: refreshedTurns });
    await refresh;
    expect(seen.at(-1)).toMatchObject({ turns: refreshedTurns, imageRetryGeneration: 1 });
    pushFrame({ type: "snapshot", ...payload });
    expect(store.getViewerSnapshot(TARGET).imageRetryGeneration).toBe(1);

    const pending = store.refreshViewer(TARGET);
    unsubscribe();
    store.subscribeViewer(TARGET, () => seen.push(store.getViewerSnapshot(TARGET)));
    pushFrame({ type: "snapshot", ...payload });
    late.resolve({ ...TARGET, ...payload, turns: refreshedTurns });
    await pending;
    expect(store.getViewerSnapshot(TARGET)).toMatchObject({ turns, imageRetryGeneration: 0 });
    store.dispose();
  });
});

describe("RelatedThreadsStore contiguous history & epoch isolation", () => {
  it("preserves turn 11 when live snapshot 12-21 arrives after loading 1-10 behind 11-20", async () => {
    let pushFrame!: (frame: RelatedThreadFollowFrame) => void;
    const transport: RelatedThreadsTransport = {
      list: vi.fn(),
      read: vi.fn(async (req) => {
        expect(req.cursor).toBe("before-11");
        return {
          hostId: "local",
          parentId: "parent-1",
          childId: "sub-1",
          kind: "subagent",
          epoch: "epoch-1",
          summary: SUMMARY,
          turns: makeTurns(1, 10),
          nextCursor: null,
          hasOlder: false,
          liveSupported: true,
        } satisfies RelatedThreadReadResponse;
      }),
      follow: (_req, cb) => {
        pushFrame = cb.onFrame;
        return () => {};
      },
    };

    const store = new RelatedThreadsStore(transport);
    const unsub = store.subscribeViewer(TARGET, () => {});

    // 1. Initial snapshot: turns 11..20
    pushFrame({
      type: "snapshot",
      epoch: "epoch-1",
      summary: SUMMARY,
      turns: makeTurns(11, 20),
      nextCursor: "before-11",
      hasOlder: true,
      liveSupported: true,
    });
    expect(store.getViewerSnapshot(TARGET).turns.map((t) => t.id)).toEqual(
      makeTurns(11, 20).map((t) => t.id),
    );

    // 2. Load older page: turns 1..10 -> full 1..20
    await store.loadOlderTurns(TARGET);
    expect(store.getViewerSnapshot(TARGET).turns.map((t) => t.id)).toEqual(
      makeTurns(1, 20).map((t) => t.id),
    );
    expect(store.getViewerSnapshot(TARGET).hasOlder).toBe(false);

    // 3. Live update arrives with sliding head window 12..21 -> MUST produce contiguous 1..21 (turn 11 preserved!)
    pushFrame({
      type: "snapshot",
      epoch: "epoch-1",
      summary: { ...SUMMARY, status: "completed" },
      turns: makeTurns(12, 21),
      nextCursor: "before-12",
      hasOlder: true,
      liveSupported: true,
    });
    const finalSnap = store.getViewerSnapshot(TARGET);
    expect(finalSnap.turns.map((t) => t.id)).toEqual(makeTurns(1, 21).map((t) => t.id));
    expect(finalSnap.hasOlder).toBe(false);

    unsub();
    store.dispose();
  });

  it("retries a canceled older page after a same-epoch reconnect without accepting its late result", async () => {
    let pushFrame!: (frame: RelatedThreadFollowFrame) => void;
    const first = Promise.withResolvers<RelatedThreadReadResponse>();
    const second = Promise.withResolvers<RelatedThreadReadResponse>();
    const read = vi
      .fn<RelatedThreadsTransport["read"]>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const store = new RelatedThreadsStore({
      list: vi.fn(),
      read,
      follow: (_request, callbacks) => {
        pushFrame = callbacks.onFrame;
        return () => {};
      },
    });
    const snapshots: boolean[] = [];
    store.subscribeViewer(TARGET, () =>
      snapshots.push(store.getViewerSnapshot(TARGET).loadingOlder),
    );
    const head = {
      type: "snapshot",
      epoch: "epoch-1",
      summary: SUMMARY,
      turns: makeTurns(11, 20),
      nextCursor: "before-11",
      hasOlder: true,
      liveSupported: true,
    } as const;
    pushFrame(head);
    const stale = store.loadOlderTurns(TARGET);
    expect(snapshots.at(-1)).toBe(true);
    store.handleReconnect();
    expect(snapshots.at(-1)).toBe(false);
    pushFrame(head);
    const retry = store.loadOlderTurns(TARGET);
    const older = {
      ...TARGET,
      ...head,
      turns: makeTurns(1, 11),
      nextCursor: null,
      hasOlder: false,
    };
    first.resolve({ ...older, turns: makeTurns(91, 99) });
    await stale;
    expect(store.getViewerSnapshot(TARGET)).toMatchObject({
      loadingOlder: true,
      turns: head.turns,
    });
    second.resolve(older);
    await retry;
    expect(store.getViewerSnapshot(TARGET)).toMatchObject({
      loadingOlder: false,
      hasOlder: false,
      turns: makeTurns(1, 20),
    });
    store.dispose();
  });

  it("resets cleanly on same-epoch cross-page gap and purges old-epoch turns + discards late in-flight older reads", async () => {
    let pushFrame!: (frame: RelatedThreadFollowFrame) => void;
    let resolveLateOlder!: (res: RelatedThreadReadResponse) => void;

    const transport: RelatedThreadsTransport = {
      list: vi.fn(),
      read: vi.fn(
        () =>
          new Promise<RelatedThreadReadResponse>((resolve) => {
            resolveLateOlder = resolve;
          }),
      ),
      follow: (_req, cb) => {
        pushFrame = cb.onFrame;
        return () => {};
      },
    };

    const store = new RelatedThreadsStore(transport);
    const unsub = store.subscribeViewer(TARGET, () => {});

    // Start on epoch-1 with 11..20 and begin an in-flight older-page request
    pushFrame({
      type: "snapshot",
      epoch: "epoch-1",
      summary: SUMMARY,
      turns: makeTurns(11, 20),
      nextCursor: "before-11",
      hasOlder: true,
      liveSupported: true,
    });
    const inFlight = store.loadOlderTurns(TARGET);

    // Same-epoch cross-page gap (31..40 has no overlap with 11..20) -> resets cleanly to 31..40 with hasOlder=true
    pushFrame({
      type: "snapshot",
      epoch: "epoch-1",
      summary: SUMMARY,
      turns: makeTurns(31, 40),
      nextCursor: "before-31",
      hasOlder: true,
      liveSupported: true,
    });
    expect(store.getViewerSnapshot(TARGET).turns.map((t) => t.id)).toEqual(
      makeTurns(31, 40).map((t) => t.id),
    );
    expect(store.getViewerSnapshot(TARGET).hasOlder).toBe(true);
    expect(store.getViewerSnapshot(TARGET).loadingOlder).toBe(false);

    // Late epoch-1 older response resolves -> MUST be discarded!
    resolveLateOlder({
      hostId: "local",
      parentId: "parent-1",
      childId: "sub-1",
      kind: "subagent",
      epoch: "epoch-1",
      summary: SUMMARY,
      turns: makeTurns(1, 10),
      nextCursor: null,
      hasOlder: false,
      liveSupported: true,
    });
    await inFlight;
    expect(store.getViewerSnapshot(TARGET).turns.map((t) => t.id)).toEqual(
      makeTurns(31, 40).map((t) => t.id),
    );

    // Host epoch changes to epoch-2 with 51..60 -> NEVER mixes epoch-1 and epoch-2!
    pushFrame({
      type: "snapshot",
      epoch: "epoch-2",
      summary: SUMMARY,
      turns: makeTurns(51, 60),
      nextCursor: "before-51",
      hasOlder: true,
      liveSupported: true,
    });
    expect(store.getViewerSnapshot(TARGET).epoch).toBe("epoch-2");
    expect(store.getViewerSnapshot(TARGET).turns.map((t) => t.id)).toEqual(
      makeTurns(51, 60).map((t) => t.id),
    );

    unsub();
    store.dispose();
  });
});

describe("Related deep-link parsing & error classification", () => {
  it("rejects partial, wrong-kind, and remote explicit related links without falling back to parent navigation", () => {
    expect(
      parseRelatedDeepLink(new URL("http://127.0.0.1:4400/?session=p1&relatedKind=subagent")),
    ).toEqual({ kind: "invalid-related" });
    expect(
      parseRelatedDeepLink(new URL("http://127.0.0.1:4400/?session=p1&relatedChild=c1")),
    ).toEqual({ kind: "invalid-related" });
    expect(
      parseRelatedDeepLink(
        new URL("http://127.0.0.1:4400/?session=p1&relatedKind=bogus&relatedChild=c1"),
      ),
    ).toEqual({ kind: "invalid-related" });
    expect(
      parseRelatedDeepLink(
        new URL(
          "http://127.0.0.1:4400/?session=web-remote:p1&relatedKind=subagent&relatedChild=c1",
        ),
      ),
    ).toEqual({ kind: "invalid-related" });
    expect(
      parseRelatedDeepLink(
        new URL("http://127.0.0.1:4400/?session=p1&relatedKind=sidechat&relatedChild=sc1"),
      ),
    ).toEqual({
      kind: "explicit-related",
      target: { hostId: "local", parentId: "p1", childId: "sc1", kind: "sidechat" },
    });
    expect(
      parseRelatedDeepLink(new URL("http://127.0.0.1:4400/?room=r1&session=p1&relatedKind=bogus")),
    ).toEqual({ kind: "room", roomId: "r1" });
    expect(parseRelatedDeepLink(new URL("http://127.0.0.1:4400/?session=ordinary-1"))).toEqual({
      kind: "session",
      sessionId: "ordinary-1",
    });
  });

  it("distinguishes unsupported legacy Host from offline and relation errors", () => {
    expect(
      classifyRelatedProbeError(new RelatedThreadsApiError("no handler", "gateway/not-found")),
    ).toBe("unsupported");
    expect(
      classifyRelatedProbeError(new RelatedThreadsApiError("Unknown", "gateway/unknown-method")),
    ).toBe("unsupported");
    expect(classifyRelatedProbeError(new RelatedThreadsApiError("Offline", "host/offline"))).toBe(
      "offline",
    );
    expect(classifyRelatedProbeError(new TypeError("Failed to fetch"))).toBe("offline");
    expect(
      classifyRelatedProbeError(
        new RelatedThreadsApiError("Mismatch", "related-thread/parent-unavailable"),
      ),
    ).toBe("unavailable");
  });
});

describe("related navigation", () => {
  it("only falls back to ordinary sessions for a missing legacy probe and leaves remote sessions alone", async () => {
    const fetch = vi.fn(async () =>
      Response.json({
        result: { ok: false, error: { code: "gateway/not-found", message: "no handler" } },
      }),
    );
    vi.stubGlobal("fetch", fetch);
    try {
      const route = { openSession: vi.fn(), openRelated: vi.fn(), showUnavailable: vi.fn() };
      const signal = new AbortController().signal;
      await navigateRelatedLink("normal", signal, route);
      await navigateRelatedLink(TARGET, signal, route);
      await navigateRelatedLink("web-remote:peer/thread", signal, route);
      expect(route.openSession.mock.calls).toEqual([["normal"], ["web-remote:peer/thread"]]);
      expect(route.showUnavailable.mock.calls).toEqual([[false]]);
      expect(route.openRelated).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("ignores delayed probes, verification errors and a sidebar that becomes ready after leaving", async () => {
    vi.useFakeTimers();
    const lateProbe = Promise.withResolvers<Response>();
    const lateRead = Promise.withResolvers<Response>();
    const fetch = vi
      .fn()
      .mockReturnValueOnce(lateProbe.promise)
      .mockReturnValueOnce(lateRead.promise);
    vi.stubGlobal("fetch", fetch);
    try {
      const route = { openSession: vi.fn(), openRelated: vi.fn(), showUnavailable: vi.fn() };
      const next = new AbortController();
      const probe = navigateRelatedLink(TARGET.childId, next.signal, route);
      const read = navigateRelatedLink(TARGET, next.signal, route);
      let readyId: string | undefined;
      const watchers = new Set<() => void>();
      const ready = {
        getSnapshot: () => readyId,
        subscribe: (listener: () => void) => {
          watchers.add(listener);
          return () => {
            watchers.delete(listener);
          };
        },
      };
      const open = vi.fn();
      waitForRelatedParent(TARGET.parentId, ready, next.signal, open, () =>
        route.showUnavailable(false),
      );
      next.abort();
      lateProbe.resolve(Response.json({ result: { ok: true, value: { hidden: false } } }));
      lateRead.reject(new TypeError("Failed to fetch"));
      readyId = TARGET.parentId;
      for (const listener of watchers) listener();
      await Promise.all([probe, read]);
      vi.runAllTimers();
      expect(open).not.toHaveBeenCalled();
      expect(route.openSession).not.toHaveBeenCalled();
      expect(route.openRelated).not.toHaveBeenCalled();
      expect(route.showUnavailable).not.toHaveBeenCalled();
      expect(watchers.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("refreshes only subscribed catalogs on handleServerChanged and coalesces burst notifications", async () => {
    const first = Promise.withResolvers<RelatedThreadListResponse>();
    let calls = 0;
    const store = new RelatedThreadsStore({
      list: async (req) => {
        calls += 1;
        if (calls === 1) return first.promise;
        return {
          hostId: "local",
          parentId: req.parentId,
          kind: req.kind,
          epoch: "e1",
          items: [
            {
              hostId: "local",
              parentId: req.parentId,
              childId: "child-live-1",
              kind: req.kind,
              title: "AI News Researcher",
              harnessId: "antigravity",
              harnessName: "Antigravity CLI",
              status: "running",
              updatedAt: 20,
            },
          ],
          nextCursor: null,
        };
      },
      read: async () => {
        throw new Error("unused");
      },
    });
    const unsub = store.subscribeCatalog("parent-live", "subagent", () => {});
    store.ensureLoaded("parent-live", "subagent");
    // Unrelated parent event should be ignored
    store.handleServerChanged({ parentId: "other-parent", kind: "subagent" });
    // Burst of matching server push events while first load is in flight coalesces into 1 trailing refresh
    store.handleServerChanged({
      parentId: "parent-live",
      kind: "subagent",
      childId: "child-live-1",
    });
    store.handleServerChanged({
      parentId: "parent-live",
      kind: "subagent",
      childId: "child-live-2",
    });
    expect(calls).toBe(1);
    first.resolve({
      hostId: "local",
      parentId: "parent-live",
      kind: "subagent",
      epoch: "e1",
      items: [],
      nextCursor: null,
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toBe(2);
    expect(store.getCatalogSnapshot("parent-live", "subagent").items.map((i) => i.title)).toEqual([
      "AI News Researcher",
    ]);
    unsub();
    store.dispose();
  });

  it("coalesces concurrent CollabToolRow mounts into one request and skips refresh when receivers are verified", async () => {
    const first = Promise.withResolvers<RelatedThreadListResponse>();
    let calls = 0;
    const store = new RelatedThreadsStore({
      list: async (req) => {
        calls += 1;
        if (calls === 1) return first.promise;
        return {
          hostId: "local",
          parentId: req.parentId,
          kind: req.kind,
          epoch: "e1",
          items: [],
          nextCursor: null,
        };
      },
      read: async () => {
        throw new Error("unused");
      },
    });
    // Simulate 5 sibling CollabToolRow cards mounting in the same render frame.
    store.ensureCatalogForReceivers("parent-burst", ["child-1"]);
    store.ensureCatalogForReceivers("parent-burst", ["child-2"]);
    store.ensureCatalogForReceivers("parent-burst", ["child-3"]);
    store.ensureCatalogForReceivers("parent-burst", ["child-4"]);
    store.ensureCatalogForReceivers("parent-burst", ["child-5"]);
    expect(calls).toBe(1);

    first.resolve({
      hostId: "local",
      parentId: "parent-burst",
      kind: "subagent",
      epoch: "e1",
      items: [
        {
          hostId: "local",
          parentId: "parent-burst",
          childId: "child-1",
          kind: "subagent",
          title: "Worker 1",
          harnessId: "codex",
          harnessName: "Codex",
          status: "completed",
          updatedAt: 10,
        },
      ],
      nextCursor: null,
    });
    await new Promise((r) => setTimeout(r, 10));
    // Re-mounting a row whose receiver is already verified triggers zero extra requests.
    store.ensureCatalogForReceivers("parent-burst", ["child-1"]);
    expect(calls).toBe(1);
    // Only an unverified receiver triggers a fresh request.
    store.ensureCatalogForReceivers("parent-burst", ["child-unknown"]);
    expect(calls).toBe(2);
    store.dispose();
  });

  it("refreshes a cached unsubscribed catalog when returning after a server change event", async () => {
    let calls = 0;
    const store = new RelatedThreadsStore({
      list: async (req) => {
        calls += 1;
        return {
          hostId: "local",
          parentId: req.parentId,
          kind: req.kind,
          epoch: "e1",
          items:
            calls === 1
              ? []
              : [
                  {
                    hostId: "local",
                    parentId: req.parentId,
                    childId: "side-new",
                    kind: "sidechat",
                    title: "New Side Chat",
                    harnessId: "codex",
                    harnessName: "Codex",
                    status: "idle",
                    updatedAt: 20,
                  },
                ],
          nextCursor: null,
        };
      },
      read: async () => {
        throw new Error("unused");
      },
    });
    const unsubscribe = store.subscribeCatalog("parent-stale", "sidechat", () => {});
    store.ensureLoaded("parent-stale", "sidechat");
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toBe(1);
    expect(store.getCatalogSnapshot("parent-stale", "sidechat").items).toHaveLength(0);

    // User switches away (no subscribers), then Host reports a new Side Chat.
    unsubscribe();
    store.handleServerChanged({ parentId: "parent-stale", kind: "sidechat", childId: "side-new" });
    expect(calls).toBe(1);

    // Returning to parent-stale calls ensureLoaded and refreshes the stale empty catalog.
    const resub = store.subscribeCatalog("parent-stale", "sidechat", () => {});
    store.ensureLoaded("parent-stale", "sidechat");
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toBe(2);
    expect(store.getCatalogSnapshot("parent-stale", "sidechat").items).toHaveLength(1);
    resub();
    store.dispose();
  });
});
