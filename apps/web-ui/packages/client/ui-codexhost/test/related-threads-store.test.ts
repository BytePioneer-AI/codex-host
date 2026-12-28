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
  ...TARGET,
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

function historyPage(from: number, to: number): RelatedThreadReadResponse {
  return {
    ...TARGET,
    epoch: "epoch-1",
    summary: SUMMARY,
    turns: makeTurns(from, to),
    nextCursor: from > 1 ? `before-${from}` : null,
    hasOlder: from > 1,
    liveSupported: true,
  };
}

function viewerWithRead(read: RelatedThreadsTransport["read"]) {
  let publish!: (frame: RelatedThreadFollowFrame) => void;
  const store = new RelatedThreadsStore({
    list: vi.fn(),
    read,
    follow: (_request, callbacks) => {
      publish = callbacks.onFrame;
      return () => {};
    },
  });
  return {
    store,
    push: (page: RelatedThreadReadResponse) => publish({ type: "snapshot", ...page }),
  };
}

describe("RelatedThreadsStore manual image retry", () => {
  it("publishes a retry only with the refreshed history, and ignores a disposed viewer", async () => {
    const first = Promise.withResolvers<RelatedThreadReadResponse>();
    const late = Promise.withResolvers<RelatedThreadReadResponse>();
    const read = vi
      .fn<RelatedThreadsTransport["read"]>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(late.promise);
    const { store, push } = viewerWithRead(read);
    const image = { name: "preview.png", url: "/related-image?id=same-token", available: true };
    const turns: RelatedThreadTurn[] = [
      {
        id: "image-turn",
        status: "completed",
        items: [{ type: "imageView", itemId: "image-1", image }],
      },
    ];
    const payload = { ...historyPage(1, 1), turns };
    const seen: Array<ReturnType<typeof store.getViewerSnapshot>> = [];
    const unsubscribe = store.subscribeViewer(TARGET, () =>
      seen.push(store.getViewerSnapshot(TARGET)),
    );
    push(payload);
    const refresh = store.refreshViewer(TARGET);
    await store.refreshViewer(TARGET);
    expect(store.getViewerSnapshot(TARGET).imageRetryGeneration).toBe(0);
    expect(read).toHaveBeenCalledTimes(1);

    const refreshedTurns = [{ ...turns[0]!, status: "inProgress" as const }];
    first.resolve({ ...payload, turns: refreshedTurns });
    await refresh;
    expect(seen.at(-1)).toMatchObject({ turns: refreshedTurns, imageRetryGeneration: 1 });
    push(payload);
    expect(store.getViewerSnapshot(TARGET).imageRetryGeneration).toBe(1);

    const pending = store.refreshViewer(TARGET);
    unsubscribe();
    store.subscribeViewer(TARGET, () => seen.push(store.getViewerSnapshot(TARGET)));
    push(payload);
    late.resolve({ ...payload, turns: refreshedTurns });
    await pending;
    expect(store.getViewerSnapshot(TARGET)).toMatchObject({ turns, imageRetryGeneration: 0 });
    store.dispose();
  });
});

describe("RelatedThreadsStore contiguous history & epoch isolation", () => {
  it("preserves turn 11 when live snapshot 12-21 arrives after loading 1-10 behind 11-20", async () => {
    const { store, push } = viewerWithRead(async (request) => {
      expect(request.cursor).toBe("before-11");
      return historyPage(1, 10);
    });
    const unsub = store.subscribeViewer(TARGET, () => {});
    push(historyPage(11, 20));
    expect(store.getViewerSnapshot(TARGET).turns).toEqual(makeTurns(11, 20));

    await store.loadOlderTurns(TARGET);
    expect(store.getViewerSnapshot(TARGET).turns).toEqual(makeTurns(1, 20));
    expect(store.getViewerSnapshot(TARGET).hasOlder).toBe(false);

    push({ ...historyPage(12, 21), summary: { ...SUMMARY, status: "completed" } });
    const latest = store.getViewerSnapshot(TARGET);
    expect(latest.turns).toEqual(makeTurns(1, 21));
    expect(latest.hasOlder).toBe(false);
    unsub();
    store.dispose();
  });

  it("retries a canceled older page after a same-epoch reconnect without accepting its late result", async () => {
    const first = Promise.withResolvers<RelatedThreadReadResponse>();
    const second = Promise.withResolvers<RelatedThreadReadResponse>();
    const read = vi
      .fn<RelatedThreadsTransport["read"]>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { store, push } = viewerWithRead(read);
    const snapshots: boolean[] = [];
    store.subscribeViewer(TARGET, () =>
      snapshots.push(store.getViewerSnapshot(TARGET).loadingOlder),
    );
    const head = historyPage(11, 20);
    push(head);
    const stale = store.loadOlderTurns(TARGET);
    expect(snapshots.at(-1)).toBe(true);
    store.handleReconnect();
    expect(snapshots.at(-1)).toBe(false);
    push(head);
    const retry = store.loadOlderTurns(TARGET);
    const older = historyPage(1, 11);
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
    const late = Promise.withResolvers<RelatedThreadReadResponse>();
    const { store, push } = viewerWithRead(() => late.promise);
    const unsub = store.subscribeViewer(TARGET, () => {});
    push(historyPage(11, 20));
    const inFlight = store.loadOlderTurns(TARGET);

    push(historyPage(31, 40));
    expect(store.getViewerSnapshot(TARGET)).toMatchObject({
      turns: makeTurns(31, 40),
      hasOlder: true,
      loadingOlder: false,
    });
    late.resolve(historyPage(1, 10));
    await inFlight;
    expect(store.getViewerSnapshot(TARGET).turns).toEqual(makeTurns(31, 40));

    push({ ...historyPage(51, 60), epoch: "epoch-2" });
    expect(store.getViewerSnapshot(TARGET).epoch).toBe("epoch-2");
    expect(store.getViewerSnapshot(TARGET).turns).toEqual(makeTurns(51, 60));
    unsub();
    store.dispose();
  });

  it("drops the previously loaded prefix and cursor after a reordered or empty live head", () => {
    const { store, push } = viewerWithRead(vi.fn());
    store.subscribeViewer(TARGET, () => {});
    push(historyPage(11, 13));

    const reordered = {
      ...historyPage(12, 13),
      turns: [...makeTurns(12, 13), ...makeTurns(11, 11)],
    };
    push(reordered);
    expect(store.getViewerSnapshot(TARGET)).toMatchObject({
      turns: reordered.turns,
      nextCursor: "before-12",
    });

    push({ ...reordered, turns: [] });
    expect(store.getViewerSnapshot(TARGET)).toMatchObject({
      turns: [],
      nextCursor: null,
      hasOlder: false,
    });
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
    expect(parseRelatedDeepLink(new URL("http://127.0.0.1:4400/?session=p1#sidechat=sc1"))).toEqual(
      {
        kind: "explicit-related",
        target: { hostId: "local", parentId: "p1", childId: "sc1", kind: "sidechat" },
      },
    );
    expect(parseRelatedDeepLink(new URL("http://127.0.0.1:4400/#sidechat=sc1"))).toEqual({
      kind: "invalid-related",
    });
    expect(parseRelatedDeepLink(new URL("http://127.0.0.1:4400/?session=p1#sidechat="))).toEqual({
      kind: "invalid-related",
    });
    expect(parseRelatedDeepLink(new URL("http://127.0.0.1:4400/?session=p1#sidechat=p1"))).toEqual({
      kind: "invalid-related",
    });
    expect(
      parseRelatedDeepLink(new URL("http://127.0.0.1:4400/?session=web-remote:p1#sidechat=sc1")),
    ).toEqual({ kind: "invalid-related" });
    expect(
      parseRelatedDeepLink(new URL("http://127.0.0.1:4400/?room=r1&session=p1&relatedKind=bogus")),
    ).toEqual({ kind: "room", roomId: "r1" });
    expect(parseRelatedDeepLink(new URL("http://127.0.0.1:4400/?session=ordinary-1"))).toEqual({
      kind: "session",
      sessionId: "ordinary-1",
    });
    expect(
      parseRelatedDeepLink(
        new URL("http://127.0.0.1:4400/?session=web-remote:peer-target&fallbackSession=local-1"),
      ),
    ).toEqual({
      kind: "session",
      sessionId: "web-remote:peer-target",
      fallbackSessionId: "local-1",
    });
    expect(
      parseRelatedDeepLink(
        new URL("http://127.0.0.1:4400/?session=ordinary-1&fallbackSession=local-1"),
      ),
    ).toEqual({
      kind: "session",
      sessionId: "ordinary-1",
    });
    expect(
      parseRelatedDeepLink(
        new URL(
          "http://127.0.0.1:4400/?session=web-remote:peer-target&fallbackSession=web-remote:other",
        ),
      ),
    ).toEqual({
      kind: "session",
      sessionId: "web-remote:peer-target",
    });
  });

  it("parses new-session folder links only for the shell", () => {
    const shellLink = (query: string) =>
      parseRelatedDeepLink(new URL(`http://127.0.0.1:4400/?${query}`), true);
    expect(shellLink("newSessionPath=%2FUsers%2Fme%2Fa+folder")).toEqual({
      kind: "new-session",
      path: "/Users/me/a folder",
    });
    expect(shellLink("newSessionPath=C%3A%5Cwork%5Crepo")).toEqual({
      kind: "new-session",
      path: "C:\\work\\repo",
    });
    for (const query of [
      "newSessionPath=",
      "newSessionPath=relative",
      "newSessionPath=%2Ftmp%00",
      "newSessionPath=%2Ftmp&newSessionPath=%2F",
    ]) {
      expect(shellLink(query)).toEqual({ kind: "invalid-new-session" });
    }
    expect(
      shellLink(
        "newSessionPath=%2Ftmp&newSessionHarness=claude-code&newSessionModel=sonnet&newSessionPrompt=Line+1%0ALine+2%2B",
      ),
    ).toEqual({
      kind: "new-session",
      path: "/tmp",
      harnessId: "claude-code",
      model: "sonnet",
      prompt: "Line 1\nLine 2+",
    });
    expect(shellLink("newSessionPath=%2Ftmp&newSessionModel=a&newSessionModel=b")).toEqual({
      kind: "invalid-new-session",
    });
    const query = "newSessionPath=%2Ftmp&session=p1";
    expect(shellLink(query)).toEqual({ kind: "new-session", path: "/tmp" });
    expect(parseRelatedDeepLink(new URL(`http://127.0.0.1:4400/?${query}`))).toEqual({
      kind: "session",
      sessionId: "p1",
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

  it.each(["ready", "timeout"])(
    "keeps a notification pending until sidebar %s",
    async (outcome) => {
      vi.useFakeTimers();
      const probe = { hidden: true, viewable: true, target: TARGET };
      vi.stubGlobal("fetch", async () => Response.json({ result: { ok: true, value: probe } }));
      try {
        const navigation = new AbortController();
        const waiting = Promise.withResolvers<() => void>();
        let readyId: string | undefined;
        const unsubscribe = vi.fn();
        const ready = {
          getSnapshot: () => readyId,
          subscribe: (check: () => void) => {
            waiting.resolve(check);
            return unsubscribe;
          },
        };
        const events: string[] = [];
        const path = navigateRelatedLink(TARGET.childId, navigation.signal, {
          openSession: () => {
            throw new Error("unexpected main session");
          },
          showUnavailable: () => {
            throw new Error("unexpected rejection");
          },
          openRelated: (target, signal) =>
            waitForRelatedParent(
              target.parentId,
              ready,
              signal,
              () => events.push(target.childId),
              () => {},
            ),
        }).then((result) => events.push(String(result)));
        const check = await waiting.promise;
        await Promise.resolve();
        expect(events).toEqual([]);
        if (outcome === "ready") {
          readyId = TARGET.parentId;
          check();
        } else {
          vi.advanceTimersByTime(10_000);
        }
        await path;
        expect(events).toEqual(outcome === "ready" ? [TARGET.childId, "related"] : ["retry"]);
        expect(unsubscribe).toHaveBeenCalledOnce();
      } finally {
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    },
  );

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
      const pending = waitForRelatedParent(TARGET.parentId, ready, next.signal, open, () =>
        route.showUnavailable(false),
      );
      next.abort();
      lateProbe.resolve(Response.json({ result: { ok: true, value: { hidden: false } } }));
      lateRead.reject(new TypeError("Failed to fetch"));
      readyId = TARGET.parentId;
      for (const listener of watchers) listener();
      expect(await Promise.all([probe, read, pending])).toEqual(["cancelled", "cancelled", false]);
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

  it.each(["during", "after"] as const)(
    "refreshes a known receiver on remount after a notice %s catalog read",
    async (timing) => {
      const first = Promise.withResolvers<RelatedThreadListResponse>();
      const page: RelatedThreadListResponse = {
        hostId: "local",
        parentId: TARGET.parentId,
        kind: "subagent",
        epoch: "e1",
        items: [SUMMARY],
        nextCursor: null,
      };
      const updated = { ...SUMMARY, title: "New title" };
      const list = vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockResolvedValue({ ...page, items: [updated] });
      const store = new RelatedThreadsStore({
        list,
        read: async () => {
          throw new Error("unused");
        },
      });
      const unsub = store.subscribeCatalog(TARGET.parentId, "subagent", () => {});
      store.ensureCatalogForReceivers(TARGET.parentId, [TARGET.childId]);
      if (timing === "during") store.handleServerChanged(TARGET);
      unsub();
      first.resolve(page);
      await vi.waitFor(() =>
        expect(store.findVerifiedChild(TARGET.parentId, "subagent", TARGET.childId)).toEqual(
          SUMMARY,
        ),
      );
      if (timing === "after") store.handleServerChanged(TARGET);
      expect(list).toHaveBeenCalledTimes(1);
      const resub = store.subscribeCatalog(TARGET.parentId, "subagent", () => {});
      store.ensureCatalogForReceivers(TARGET.parentId, [TARGET.childId]);
      await vi.waitFor(() =>
        expect(store.findVerifiedChild(TARGET.parentId, "subagent", TARGET.childId)).toEqual(
          updated,
        ),
      );
      resub();
      store.dispose();
    },
  );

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
