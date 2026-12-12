// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  RelatedThreadSummary,
  WatchSetProgress,
  WatchSetsListResponse,
} from "@codexhost/shared-contracts";
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { HostObservable, TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  localThreadId,
  threadReferenceUri,
} from "@deepseek-ai/dsh-client-ui-conversation/thread-reference";
import { RelatedThreadsStore } from "../src/client/related-threads/related-threads-store.ts";
import {
  WATCH_SETS_LOCALE_NS,
  zh,
  type WatchSetsLocaleKey,
} from "../src/client/watch-sets/watch-sets-locales.ts";
import {
  WatchSetsStore,
  type WatchSetsTransport,
} from "../src/client/watch-sets/watch-sets-store.ts";
import {
  WatchSetProgressDock,
  type WatchSetProgressDockProps,
} from "../src/client/watch-sets/WatchSetProgressDock.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createZhTranslator(): TranslateNS<typeof WATCH_SETS_LOCALE_NS> {
  return ((key: WatchSetsLocaleKey, params?: Record<string, string>) => {
    let text = zh[key];
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replaceAll(`{${k}}`, v);
      }
    }
    return text;
  }) as TranslateNS<typeof WATCH_SETS_LOCALE_NS>;
}

function makeSessionsObservable(
  items: readonly SessionSummary[] = [],
): HostObservable<SessionListState> {
  const byId: Record<string, SessionSummary> = {};
  for (const item of items) byId[item.id] = item;
  const state = {
    phase: "ready",
    ids: items.map((item) => item.id),
    byId,
  } as unknown as SessionListState;
  return {
    getSnapshot: () => state,
    subscribe: () => () => {},
  };
}

function makeSessionSummary(id: string, title: string, roleName?: string): SessionSummary {
  return {
    id: id as SessionId,
    title,
    displayTitle: title,
    cwd: "/repo",
    blank: false,
    running: false,
    updatedAt: 1000,
    retainedBy: {},
    projectionValues: roleName
      ? {
          roleSnapshot: {
            slug: "designer",
            name: roleName,
            avatar: "builtin:spark",
            accentColor: "blue",
          },
        }
      : {},
  } as unknown as SessionSummary;
}

function makeWave(watchSetId: string, overrides: Partial<WatchSetProgress> = {}): WatchSetProgress {
  return {
    watchSetId,
    revision: 1,
    members: [
      {
        threadId: "child-done",
        label: "Fallback Done",
        state: "completed",
        startedAt: 10_000,
        lastObservedAt: new Date(75_000).toISOString(),
      },
      {
        threadId: "child-run",
        label: "Fallback Subagent",
        state: "running",
        startedAt: 20_000,
        lastObservedAt: null,
      },
      {
        threadId: "child-remote",
        hostId: "remote-peer:peer-1",
        label: "Remote Worker",
        state: "needsInput",
        startedAt: 15_000,
        lastObservedAt: new Date(25_000).toISOString(),
      },
    ],
    completedCount: 1,
    startedAt: 10_000,
    updatedAt: 25_000,
    deliveryState: "watching",
    ...overrides,
  };
}

function makeDockProps(
  sessionId: string | undefined,
  store: WatchSetsStore,
  overrides: Partial<WatchSetProgressDockProps> = {},
): WatchSetProgressDockProps {
  const relatedStore =
    overrides.relatedStore ??
    new RelatedThreadsStore({
      list: vi.fn(),
      read: vi.fn(),
      follow: () => () => {},
    });
  return {
    sessionId: sessionId as SessionId | undefined,
    store,
    sessionsList: overrides.sessionsList ?? makeSessionsObservable(),
    relatedStore,
    openRelatedAside: overrides.openRelatedAside ?? vi.fn(),
    navigateRelated: overrides.navigateRelated ?? vi.fn(),
    openSession: overrides.openSession ?? vi.fn(),
    t: createZhTranslator(),
  } as unknown as WatchSetProgressDockProps;
}

describe("WatchSetProgressDock", () => {
  let container: HTMLDivElement | undefined;
  let root: Root | undefined;

  afterEach(() => {
    vi.useRealTimers();
    if (root) {
      act(() => root!.unmount());
      root = undefined;
    }
    container?.remove();
    container = undefined;
  });

  it("renders nothing when there are no watch sets and skips draft/web-remote sessions", async () => {
    const list = vi
      .fn<WatchSetsTransport["list"]>()
      .mockResolvedValue({ hostId: "local", threadId: "parent-empty", watchSets: [] });
    const store = new WatchSetsStore({ list });

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(createElement(WatchSetProgressDock, makeDockProps("draft-123", store)));
    });
    expect(container.innerHTML).toBe("");
    expect(list).not.toHaveBeenCalled();

    await act(async () => {
      root!.render(
        createElement(WatchSetProgressDock, makeDockProps("web-remote:peer-1:abc", store)),
      );
    });
    expect(container.innerHTML).toBe("");
    expect(list).not.toHaveBeenCalled();

    await act(async () => {
      root!.render(createElement(WatchSetProgressDock, makeDockProps("parent-empty", store)));
    });
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    expect(container.querySelector('[data-testid="watch-set-progress-dock"]')).toBeNull();

    store.dispose();
  });

  it("renders compact collapsed summary, expands with enriched rows & live local elapsed timer, and routes clicks", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(45_000));

    const wave = makeWave("ws-1");
    const list = vi
      .fn<WatchSetsTransport["list"]>()
      .mockResolvedValue({ hostId: "local", threadId: "parent-1", watchSets: [wave] });
    const store = new WatchSetsStore({ list });

    const remoteHref = threadReferenceUri({
      threadId: "child-remote",
      hostId: "remote-peer:peer-1",
      title: "",
    });
    const resolvedRemoteId = localThreadId(remoteHref)!;

    const sessionsList = makeSessionsObservable([
      makeSessionSummary("child-done", "API Contract Audit", "后端工程师"),
      makeSessionSummary(resolvedRemoteId, "Remote Perf Bench"),
    ]);

    const verifiedSubagent: RelatedThreadSummary = {
      hostId: "local",
      parentId: "parent-1",
      childId: "child-run",
      kind: "subagent",
      title: "UI Component Builder",
      harnessId: "codex",
      harnessName: "Codex",
      status: "running",
      updatedAt: 30_000,
      agentRole: "前端设计师",
    };
    const relatedStore = new RelatedThreadsStore({
      list: vi.fn().mockResolvedValue({
        hostId: "local",
        parentId: "parent-1",
        kind: "subagent",
        epoch: "ep-1",
        items: [verifiedSubagent],
        nextCursor: null,
      }),
      read: vi.fn(),
      follow: () => () => {},
    });
    const unsubRel = relatedStore.subscribeCatalog("parent-1", "subagent", () => {});
    relatedStore.ensureLoaded("parent-1", "subagent");
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const openRelatedAside = vi.fn();
    const navigateRelated = vi.fn();
    const openSession = vi.fn();

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        createElement(
          WatchSetProgressDock,
          makeDockProps("parent-1", store, {
            sessionsList,
            relatedStore,
            openRelatedAside,
            navigateRelated,
            openSession,
          }),
        ),
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const dock = container.querySelector('[data-testid="watch-set-progress-dock"]');
    expect(dock).not.toBeNull();
    // Collapsed by default: summary shown, member rows hidden, no token text, no dismiss button on active wave
    expect(dock!.textContent).toContain("1/3 已完成 · 1 进行中 · 1 待回复");
    expect(dock!.textContent?.toLowerCase()).not.toContain("token");
    expect(container.querySelector('[data-watch-set-dismiss="ws-1"]')).toBeNull();
    expect(container.querySelectorAll("[data-watch-set-member]")).toHaveLength(0);

    // Expand wave
    const toggle = container.querySelector<HTMLButtonElement>("button[aria-expanded]");
    expect(toggle).not.toBeNull();
    await act(async () => {
      toggle!.click();
    });

    const memberButtons = container.querySelectorAll<HTMLButtonElement>("[data-watch-set-member]");
    expect(memberButtons).toHaveLength(3);

    // Enriched titles, roles, and elapsed times:
    // child-done: terminal 75_000 - 10_000 = 65s -> 1m 5s
    expect(memberButtons[0]!.textContent).toContain("API Contract Audit");
    expect(memberButtons[0]!.textContent).toContain("后端工程师");
    expect(memberButtons[0]!.textContent).toContain("已完成");
    expect(memberButtons[0]!.textContent).toContain("1m 5s");

    // child-run: active 45_000 - 20_000 = 25s -> ticks locally with zero extra RPCs
    expect(memberButtons[1]!.textContent).toContain("UI Component Builder");
    expect(memberButtons[1]!.textContent).toContain("前端设计师");
    expect(memberButtons[1]!.textContent).toContain("进行中");
    expect(memberButtons[1]!.textContent).toContain("25s");

    await act(async () => {
      vi.advanceTimersByTime(3_000);
    });
    expect(memberButtons[1]!.textContent).toContain("28s");
    expect(list).toHaveBeenCalledTimes(1); // Strictly zero polling!

    // child-remote: terminal 25_000 - 15_000 = 10s
    expect(memberButtons[2]!.textContent).toContain("Remote Perf Bench");
    expect(memberButtons[2]!.textContent).toContain("待回复");
    expect(memberButtons[2]!.textContent).toContain("10s");

    // Click routing:
    // 1. Ordinary/unverified local member -> navigateRelated
    await act(async () => {
      memberButtons[0]!.click();
    });
    expect(navigateRelated).toHaveBeenCalledWith("child-done");

    // 2. Verified hidden subagent -> openRelatedAside
    await act(async () => {
      memberButtons[1]!.click();
    });
    expect(openRelatedAside).toHaveBeenCalledWith({
      hostId: "local",
      parentId: "parent-1",
      childId: "child-run",
      kind: "subagent",
    });

    // 3. Remote member -> threadReferenceUri -> localThreadId -> openSession
    await act(async () => {
      memberButtons[2]!.click();
    });
    expect(openSession).toHaveBeenCalledWith(resolvedRemoteId);

    unsubRel();
    relatedStore.dispose();
    store.dispose();
  });

  it("isolates expanded state across session switches and dismisses only terminal waves", async () => {
    const byThread: Record<string, WatchSetsListResponse> = {
      "parent-a": {
        hostId: "local",
        threadId: "parent-a",
        watchSets: [
          makeWave("ws-active", {
            deliveryState: "watching",
            updatedAt: 100,
          }),
          makeWave("ws-settled", {
            deliveryState: "settled",
            completedCount: 3,
            updatedAt: 200,
            members: [
              {
                threadId: "c1",
                label: "Done Worker",
                state: "completed",
                startedAt: 100,
                lastObservedAt: new Date(1_100).toISOString(),
              },
            ],
          }),
        ],
      },
      "parent-b": {
        hostId: "local",
        threadId: "parent-b",
        watchSets: [
          makeWave("ws-b-only", {
            deliveryState: "delivered",
            completedCount: 1,
            members: [
              {
                threadId: "b1",
                label: "B Worker",
                state: "completed",
                startedAt: 100,
                lastObservedAt: new Date(2_100).toISOString(),
              },
            ],
          }),
        ],
      },
    };

    const list = vi.fn<WatchSetsTransport["list"]>(async ({ threadId }) => byThread[threadId]!);
    const store = new WatchSetsStore({ list });

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(createElement(WatchSetProgressDock, makeDockProps("parent-a", store)));
    });
    await vi.waitFor(() =>
      expect(container!.querySelectorAll("[data-watch-set-id]")).toHaveLength(2),
    );

    // Active wave first, terminal wave second
    const waveIds = Array.from(container.querySelectorAll("[data-watch-set-id]")).map((el) =>
      el.getAttribute("data-watch-set-id"),
    );
    expect(waveIds).toEqual(["ws-active", "ws-settled"]);

    // Expand first wave in parent-a
    const firstToggle = container.querySelector<HTMLButtonElement>("button[aria-expanded]");
    await act(async () => {
      firstToggle!.click();
    });
    expect(firstToggle!.getAttribute("aria-expanded")).toBe("true");

    // Dismiss terminal wave in parent-a; active wave remains and has no dismiss button
    expect(container.querySelector('[data-watch-set-dismiss="ws-active"]')).toBeNull();
    const dismissBtn = container.querySelector<HTMLButtonElement>(
      '[data-watch-set-dismiss="ws-settled"]',
    );
    expect(dismissBtn).not.toBeNull();
    await act(async () => {
      dismissBtn!.click();
    });
    expect(
      Array.from(container.querySelectorAll("[data-watch-set-id]")).map((el) =>
        el.getAttribute("data-watch-set-id"),
      ),
    ).toEqual(["ws-active"]);

    // Switch to parent-b: expanded state resets (key={sessionId}) and shows parent-b wave only
    await act(async () => {
      root!.render(createElement(WatchSetProgressDock, makeDockProps("parent-b", store)));
    });
    await vi.waitFor(() =>
      expect(container!.querySelector('[data-watch-set-id="ws-b-only"]')).not.toBeNull(),
    );
    expect(container.querySelector('[data-watch-set-id="ws-active"]')).toBeNull();
    const toggleB = container.querySelector<HTMLButtonElement>("button[aria-expanded]");
    expect(toggleB!.getAttribute("aria-expanded")).toBe("false");

    store.dispose();
  });

  it("freezes elapsed time at lastObservedAt for non-watching waves instead of ticking", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(60_000));

    const revokedWave = makeWave("ws-revoked", {
      deliveryState: "revoked",
      completedCount: 0,
      startedAt: 10_000,
      updatedAt: 22_000,
      members: [
        {
          threadId: "child-midflight",
          label: "Interrupted Worker",
          state: "running",
          startedAt: 10_000,
          lastObservedAt: new Date(22_000).toISOString(),
        },
      ],
    });
    const list = vi
      .fn<WatchSetsTransport["list"]>()
      .mockResolvedValue({ hostId: "local", threadId: "parent-1", watchSets: [revokedWave] });
    const store = new WatchSetsStore({ list });

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(createElement(WatchSetProgressDock, makeDockProps("parent-1", store)));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const toggle = container.querySelector<HTMLButtonElement>("button[aria-expanded]");
    await act(async () => {
      toggle!.click();
    });

    const memberBtn = container.querySelector<HTMLButtonElement>("[data-watch-set-member]");
    expect(memberBtn).not.toBeNull();
    // Frozen at 22_000 - 10_000 = 12s (not 60_000 - 10_000 = 50s)
    expect(memberBtn!.textContent).toContain("12s");

    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(memberBtn!.textContent).toContain("12s");
    expect(memberBtn!.textContent).not.toContain("17s");

    store.dispose();
  });
});
