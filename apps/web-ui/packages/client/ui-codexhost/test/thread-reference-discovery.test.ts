import type { Context } from "@deepseek-ai/cordis";
import type { ParentChildrenState } from "@deepseek-ai/dsh-api-session-controller/client";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { InputTriggerSource } from "@deepseek-ai/dsh-client-ui-input-trigger/client";
import { THREAD_REFERENCE_SOURCE } from "@deepseek-ai/dsh-client-ui-conversation/thread-reference";
import { describe, expect, it, vi } from "vitest";
import {
  CHILD_THREAD_REFERENCE_SOURCE,
  EMPTY_QUERY_CHILD_THREAD_LIMIT,
  NON_EMPTY_QUERY_THREAD_LIMIT,
  registerThreadReferenceDiscovery,
} from "../src/client/thread-reference-discovery.tsx";

interface MockSessionRow {
  id: SessionId;
  cwd: string;
  title: string;
  updatedAt: number;
  blank: boolean;
  running?: boolean;
  origin?: string;
  projectionValues: {
    threadReference: {
      threadId: string;
      hostId: string;
    };
    threadTreeParent?: string | null;
    threadTreeDescendantCount?: number | null;
    roleSnapshot?: {
      slug: string;
      name: string;
      avatar: "builtin:otter-coder";
      accentColor: "amber";
    } | null;
    harnessIdentity?: {
      id: string;
      name: string;
    } | null;
    remoteHost?: {
      hostId: string;
      displayName: string;
      state: string;
    } | null;
  };
}

function makeRow(index: number, overrides: Partial<MockSessionRow> = {}): MockSessionRow {
  const id = `session-${index}` as SessionId;
  return {
    id,
    cwd: `/repo/work-${index}`,
    title: `Task alpha ${index}`,
    updatedAt: 1000 + index,
    blank: false,
    projectionValues: {
      threadReference: {
        threadId: `thread-${String(index).padStart(3, "0")}`,
        hostId: "local",
      },
    },
    ...overrides,
  };
}

interface HarnessOptions {
  archived?: SessionId[];
  workspaces?: Array<{ title: string; sessionIds: SessionId[] }>;
  loadMoreChildren?: (parentSessionId: SessionId, limit?: number) => Promise<void>;
  refresh?: () => Promise<void>;
  sessionStatuses?: ReadonlyMap<
    SessionId,
    { running?: boolean; pendingInteraction?: { kind: string } | null }
  >;
  parentChildrenHistory?: Partial<Record<SessionId, ParentChildrenState>>;
  headRefreshRevision?: number;
}

/** Mimics real ClientSessions where `loadMoreChildren` is an instance method reading `this.manager`. */
class MockClientSessions {
  constructor(
    readonly list: ReturnType<
      typeof createSnapshotStore<{
        ids: SessionId[];
        byId: Record<SessionId, MockSessionRow>;
        parentChildrenHistory?: Partial<Record<SessionId, ParentChildrenState>>;
        headRefreshRevision?: number;
      }>
    >,
    readonly refresh: () => Promise<void>,
    private readonly manager?: {
      loadMoreChildren: (parentSessionId: SessionId, limit?: number) => Promise<void>;
    },
  ) {}

  subagentAddress() {
    return undefined;
  }

  loadMoreChildren(parentSessionId: SessionId, limit?: number): Promise<void> {
    if (!this.manager) return Promise.resolve();
    return this.manager.loadMoreChildren(parentSessionId, limit);
  }
}

function createDiscoveryHarness(rows: MockSessionRow[], options: HarnessOptions = {}) {
  const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
  const sessionsList = createSnapshotStore<{
    ids: SessionId[];
    byId: Record<SessionId, MockSessionRow>;
    parentChildrenHistory?: Partial<Record<SessionId, ParentChildrenState>>;
    headRefreshRevision?: number;
  }>({
    ids: rows.map((row) => row.id),
    byId,
    ...(options.parentChildrenHistory !== undefined
      ? { parentChildrenHistory: options.parentChildrenHistory }
      : {}),
    ...(options.headRefreshRevision !== undefined
      ? { headRefreshRevision: options.headRefreshRevision }
      : {}),
  });
  const workspacesList = createSnapshotStore({
    items: options.workspaces ?? [
      {
        title: "Workspace One",
        sessionIds: rows.slice(0, 5).map((row) => row.id),
      },
    ],
    archivedSessionIds: options.archived ?? [],
  });
  const statusStore = createSnapshotStore(options.sessionStatuses ?? new Map());
  const registered = new Map<string, InputTriggerSource>();
  const refresh = options.refresh ?? vi.fn(async () => {});
  const sessions = new MockClientSessions(
    sessionsList,
    refresh,
    options.loadMoreChildren ? { loadMoreChildren: options.loadMoreChildren } : undefined,
  );
  const uiSession = {
    sessionStatus: statusStore,
  };
  const ctx = {
    locale: { bind: () => (key: string) => key },
    sessions,
    get: (name: string) => (name === "uiSession" ? uiSession : undefined),
    get uiSession(): never {
      throw new Error('cannot get property "uiSession" without inject');
    },
    workspaces: {
      list: workspacesList,
    },
    inputTriggers: {
      registerSource: (source: InputTriggerSource) => {
        registered.set(source.name, source);
        return () => {};
      },
    },
    effect: (fn: () => void) => fn(),
  } as unknown as Context;

  registerThreadReferenceDiscovery(ctx);
  const source = registered.get(THREAD_REFERENCE_SOURCE);
  const childSource = registered.get(CHILD_THREAD_REFERENCE_SOURCE);
  if (!source) throw new Error("Expected thread reference source to register");
  if (!childSource) throw new Error("Expected child thread reference source to register");
  return { source, childSource, sessionsList, workspacesList, statusStore, refresh };
}

describe("registerThreadReferenceDiscovery caching and limits", () => {
  it("caps empty queries at 5 and non-empty queries at NON_EMPTY_QUERY_THREAD_LIMIT", async () => {
    const rows = Array.from({ length: 40 }, (_, i) => makeRow(i));
    const currentId = rows[0]!.id;
    const archivedId = rows[39]!.id;
    const { source, childSource } = createDiscoveryHarness(rows, { archived: [archivedId] });
    const signal = new AbortController().signal;
    const epoch = {};

    const childResults = await childSource.candidates(
      { sessionId: currentId },
      { query: "", quoted: false, position: "inline", drilled: false, menuEpoch: epoch, signal },
    );
    expect(childResults).toEqual([]);

    const emptyResults = await source.candidates(
      { sessionId: currentId },
      { query: "", quoted: false, position: "inline", drilled: false, menuEpoch: epoch, signal },
    );
    expect(emptyResults).toHaveLength(5);
    expect(emptyResults.map((item) => item.name)).toEqual([
      "session-38",
      "session-37",
      "session-36",
      "session-35",
      "session-34",
    ]);

    const searchResults = await source.candidates(
      { sessionId: currentId },
      {
        query: "alpha",
        quoted: false,
        position: "inline",
        drilled: false,
        menuEpoch: epoch,
        signal,
      },
    );
    expect(searchResults).toHaveLength(NON_EMPTY_QUERY_THREAD_LIMIT);
    expect(searchResults.some((item) => item.name === currentId)).toBe(false);
    expect(searchResults.some((item) => item.name === archivedId)).toBe(false);
  });

  it("reuses the derived index across queries on unchanged snapshots and invalidates on snapshot update", async () => {
    const rows = [makeRow(0), makeRow(1), makeRow(2)];
    const titleReads = vi.fn();
    Object.defineProperty(rows[1]!, "title", {
      enumerable: true,
      get() {
        titleReads();
        return "Cached Title";
      },
    });
    const { source, sessionsList } = createDiscoveryHarness(rows);
    const signal = new AbortController().signal;
    const epoch = {};

    const first = await source.candidates(
      { sessionId: rows[0]!.id },
      {
        query: "cached",
        quoted: false,
        position: "inline",
        drilled: false,
        menuEpoch: epoch,
        signal,
      },
    );
    expect(first).toHaveLength(1);
    const readsAfterFirst = titleReads.mock.calls.length;

    // Repeated query against the same snapshot hits the cached derived index.
    const second = await source.candidates(
      { sessionId: rows[0]!.id },
      {
        query: "title",
        quoted: false,
        position: "inline",
        drilled: false,
        menuEpoch: epoch,
        signal,
      },
    );
    expect(second).toHaveLength(1);
    expect(titleReads.mock.calls.length).toBe(readsAfterFirst);

    // Updating the sessions snapshot rebuilds the index and surfaces the new thread.
    const added = makeRow(3, {
      title: "Fresh Thread",
      updatedAt: 9999,
      projectionValues: {
        threadReference: {
          threadId: "thread-003",
          hostId: "local",
        },
      },
    });
    sessionsList.set({
      ids: [...rows.map((r) => r.id), added.id],
      byId: { ...sessionsList.getSnapshot().byId, [added.id]: added },
    });

    const third = await source.candidates(
      { sessionId: rows[0]!.id },
      {
        query: "fresh",
        quoted: false,
        position: "inline",
        drilled: false,
        menuEpoch: epoch,
        signal,
      },
    );
    expect(third.map((item) => item.label)).toEqual(["Fresh Thread"]);
  });

  it("returns existing session candidates immediately without blocking on background refresh", async () => {
    const rows = [makeRow(0), makeRow(1)];
    let resolveRefresh: (() => void) | undefined;
    const refresh = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    const { source } = createDiscoveryHarness(rows, { refresh });

    const epoch = {};
    const items = await source.candidates(
      { sessionId: rows[0]!.id },
      {
        query: "",
        quoted: false,
        position: "inline",
        drilled: false,
        menuEpoch: epoch,
        signal: new AbortController().signal,
      },
    );
    expect(items.map((item) => item.name)).toEqual(["session-1"]);
    expect(refresh).toHaveBeenCalledTimes(1);
    resolveRefresh?.();
  });

  it("waits for refresh when no referencable session matches yet so newly loaded sessions appear", async () => {
    const current = makeRow(0);
    const loaded = makeRow(1, { title: "Newly Loaded" });
    let sessionsListRef: ReturnType<typeof createDiscoveryHarness>["sessionsList"] | undefined;
    const refresh = vi.fn(async () => {
      sessionsListRef?.set({
        ids: [current.id, loaded.id],
        byId: { [current.id]: current, [loaded.id]: loaded },
      });
    });
    const harness = createDiscoveryHarness([current], { refresh });
    sessionsListRef = harness.sessionsList;

    const items = await harness.source.candidates(
      { sessionId: current.id },
      {
        query: "",
        quoted: false,
        position: "inline",
        drilled: false,
        menuEpoch: {},
        signal: new AbortController().signal,
      },
    );
    expect(items.map((item) => item.label)).toEqual(["Newly Loaded"]);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe("registerThreadReferenceDiscovery child session mentions", () => {
  it("prioritizes current child sessions above roles, deduplicates general sessions, and inserts native thread:// links", async () => {
    const parent = makeRow(0, {
      title: "主控开发",
      projectionValues: {
        threadReference: { threadId: "parent-000", hostId: "local" },
        threadTreeDescendantCount: 4,
      },
    });
    const idleChild = makeRow(1, {
      title: "审查 PR #2508",
      cwd: "/repo/backend-core",
      updatedAt: 2000,
      projectionValues: {
        threadReference: { threadId: "01a29187-child", hostId: "local" },
        threadTreeParent: parent.id,
        roleSnapshot: {
          slug: "refinement-engineer",
          name: "二次开发工程师",
          avatar: "builtin:otter-coder",
          accentColor: "amber",
        },
        harnessIdentity: { id: "codex", name: "Codex" },
      },
    });
    const runningChild = makeRow(2, {
      title: "实现子会话菜单",
      cwd: "/repo/frontend-web",
      updatedAt: 1500,
      running: true,
      projectionValues: {
        threadReference: { threadId: "01a29199-running", hostId: "local" },
        threadTreeParent: parent.id,
        harnessIdentity: { id: "claude-code", name: "Claude Code" },
      },
    });
    const waitingChild = makeRow(3, {
      title: "确认方案细节",
      cwd: "/repo/spec-review",
      updatedAt: 1200,
      projectionValues: {
        threadReference: { threadId: "01a291aa-waiting", hostId: "local" },
        threadTreeParent: parent.id,
        roleSnapshot: {
          slug: "reviewer",
          name: "代码审查员",
          avatar: "builtin:otter-coder",
          accentColor: "amber",
        },
        harnessIdentity: { id: "pi", name: "Pi" },
      },
    });
    const grandChild = makeRow(4, {
      title: "孙会话单测",
      cwd: "/repo/tests-only",
      updatedAt: 5000,
      running: true,
      projectionValues: {
        threadReference: { threadId: "01a291bb-grand", hostId: "local" },
        threadTreeParent: idleChild.id,
        harnessIdentity: { id: "codex", name: "Codex" },
      },
    });
    const unrelated = makeRow(5, {
      title: "无关顶层会话",
      updatedAt: 9000,
    });
    const archivedChild = makeRow(6, {
      title: "已归档子会话",
      updatedAt: 9500,
      projectionValues: {
        threadReference: { threadId: "01a291cc-archived", hostId: "local" },
        threadTreeParent: parent.id,
      },
    });
    const nativeSubagent = makeRow(7, {
      title: "只读原生子代理",
      origin: "subagent",
      updatedAt: 9600,
      projectionValues: {
        threadReference: { threadId: "01a291dd-subagent", hostId: "local" },
        threadTreeParent: parent.id,
      },
    });

    const { source, childSource, statusStore } = createDiscoveryHarness(
      [
        parent,
        idleChild,
        runningChild,
        waitingChild,
        grandChild,
        unrelated,
        archivedChild,
        nativeSubagent,
      ],
      {
        archived: [archivedChild.id],
        workspaces: [
          { title: "Backend Space", sessionIds: [idleChild.id] },
          { title: "Frontend Space", sessionIds: [runningChild.id] },
        ],
        sessionStatuses: new Map([
          [waitingChild.id, { running: true, pendingInteraction: { kind: "question" } }],
        ]),
      },
    );

    expect(childSource.order).toBeLessThan(5);
    expect(source.order).toBe(25);

    const epoch = {};
    const signal = new AbortController().signal;
    const childItems = await childSource.candidates(
      { sessionId: parent.id },
      { query: "", quoted: false, position: "inline", drilled: false, menuEpoch: epoch, signal },
    );

    // Direct children first (waiting > running > idle), then grandchildren; archived & native subagents excluded.
    expect(childItems.map((item) => item.name)).toEqual([
      waitingChild.id,
      runningChild.id,
      idleChild.id,
      grandChild.id,
    ]);
    expect(childItems[0]).toMatchObject({
      label: "确认方案细节",
      section: "discovery.childSessions",
      description: "代码审查员 · discovery.childWaiting",
      hint: "Pi",
    });
    expect(typeof childItems[0]!.icon).toBe("function");
    expect(childItems[1]).toMatchObject({
      label: "实现子会话菜单",
      description: "discovery.childRunning",
      hint: "Claude Code",
    });
    expect(childItems[2]).toMatchObject({
      label: "审查 PR #2508",
      description: "二次开发工程师",
      hint: "Codex",
    });

    // Live status change during the same menuEpoch notifies subscribers and updates
    // descriptions without reordering rows (reading uiSession via ctx.get, not ctx.uiSession).
    const onInvalidate = vi.fn();
    const offInvalidate = childSource.subscribeCandidates?.({ sessionId: parent.id }, onInvalidate);
    statusStore.set(
      new Map([
        [waitingChild.id, { running: false, pendingInteraction: null }],
        [idleChild.id, { running: true, pendingInteraction: { kind: "approval" } }],
      ]),
    );
    expect(onInvalidate).toHaveBeenCalledTimes(1);
    offInvalidate?.();
    const afterStatusUpdate = await childSource.candidates(
      { sessionId: parent.id },
      { query: "", quoted: false, position: "inline", drilled: false, menuEpoch: epoch, signal },
    );
    expect(afterStatusUpdate.map((item) => item.name)).toEqual([
      waitingChild.id,
      runningChild.id,
      idleChild.id,
      grandChild.id,
    ]);
    expect(afterStatusUpdate[2]!.description).toBe("二次开发工程师 · discovery.childWaiting");

    // General sessions group excludes child sessions already shown above (no duplicates).
    const generalItems = await source.candidates(
      { sessionId: parent.id },
      { query: "", quoted: false, position: "inline", drilled: false, menuEpoch: epoch, signal },
    );
    expect(generalItems.map((item) => item.name)).toEqual([nativeSubagent.id, unrelated.id]);

    // Independent query field checks: role name, role slug, title, harness name, workspace, and ID prefix.
    const expectations: Array<[string, SessionId[]]> = [
      ["二次开发工程师", [idleChild.id]],
      ["refinement-engineer", [idleChild.id]],
      ["2508", [idleChild.id]],
      ["claude code", [runningChild.id]],
      ["frontend space", [runningChild.id]],
      ["01a29187", [idleChild.id]],
      // Mid-ID substring must NOT match when threadId uses prefix matching.
      ["9187-child", []],
    ];
    for (const [query, expectedIds] of expectations) {
      const filtered = await childSource.candidates(
        { sessionId: parent.id },
        { query, quoted: false, position: "inline", drilled: false, menuEpoch: epoch, signal },
      );
      expect(filtered.map((item) => item.name)).toEqual(expectedIds);
    }

    // Picking a child inserts the same native thread:// chip as sidebar reference drag.
    const outcome = childSource.onPick({
      trigger: "@",
      candidate: childItems[2]!,
      session: { sessionId: parent.id },
      position: "inline",
      via: "menu",
      action: "pick",
      span: { start: 0, end: 1, draftRev: 1 },
    });
    expect(outcome).toEqual({
      insert: {
        source: THREAD_REFERENCE_SOURCE,
        ref: "[@审查 PR \\#2508](thread://01a29187-child?hostId=local)",
        label: "审查 PR #2508",
        appearance: "session",
        clipboardText: "[@审查 PR \\#2508](thread://01a29187-child?hostId=local)",
      },
    });
  });

  it("calls loadMoreChildren as a bound ClientSessions instance method, respects ParentChildrenState strings, and paginates past 150 items on search", async () => {
    const parent = makeRow(0, {
      title: "父会话",
      projectionValues: {
        threadReference: { threadId: "parent-000", hostId: "local" },
        threadTreeDescendantCount: 200,
      },
    });
    const allChildren = Array.from({ length: 200 }, (_, idx) =>
      makeRow(100 + idx, {
        title: idx === 175 ? "Needle Target Page 4" : `Bulk Child ${idx}`,
        updatedAt: 5000 - idx,
        projectionValues: {
          threadReference: { threadId: `child-${String(idx).padStart(3, "0")}`, hostId: "local" },
          threadTreeParent: parent.id,
        },
      }),
    );

    let cursor = 0;
    let firstCallSimulatedRefresh = false;
    let sessionsListRef: ReturnType<typeof createDiscoveryHarness>["sessionsList"] | undefined;
    const loadMoreChildren = vi.fn(async (parentId: SessionId, limit = 50) => {
      expect(parentId).toBe(parent.id);
      if (!firstCallSimulatedRefresh) {
        firstCallSimulatedRefresh = true;
        // Simulate concurrent head refresh bumping headRefreshRevision before children landed.
        sessionsListRef?.set({
          ...sessionsListRef.getSnapshot(),
          headRefreshRevision: 2,
        });
        return;
      }
      const nextChunk = allChildren.slice(cursor, cursor + limit);
      cursor += nextChunk.length;
      const prev = sessionsListRef!.getSnapshot();
      const nextById = { ...prev.byId };
      const nextIds = [...prev.ids];
      for (const row of nextChunk) {
        nextById[row.id] = row;
        if (!nextIds.includes(row.id)) nextIds.push(row.id);
      }
      sessionsListRef!.set({
        ids: nextIds,
        byId: nextById,
        parentChildrenHistory: {
          [parent.id]: cursor >= allChildren.length ? "done" : "idle",
        },
        headRefreshRevision: 2,
      });
    });

    const harness = createDiscoveryHarness([parent], {
      loadMoreChildren,
      headRefreshRevision: 1,
    });
    sessionsListRef = harness.sessionsList;

    const epoch = {};
    const signal = new AbortController().signal;

    // 1. Empty query auto-loads bounded initial pages (first aborted by refresh, then 3 pages = 150 children).
    const initial = await harness.childSource.candidates(
      { sessionId: parent.id },
      { query: "", quoted: false, position: "inline", drilled: false, menuEpoch: epoch, signal },
    );
    expect(initial).toHaveLength(EMPTY_QUERY_CHILD_THREAD_LIMIT);
    expect(loadMoreChildren).toHaveBeenCalledTimes(4);

    // 2. Non-empty search continues past page 3 in the same menuEpoch to find item #175 on page 4!
    const found = await harness.childSource.candidates(
      { sessionId: parent.id },
      {
        query: "needle target",
        quoted: false,
        position: "inline",
        drilled: false,
        menuEpoch: epoch,
        signal,
      },
    );
    expect(found.map((item) => item.label)).toEqual(["Needle Target Page 4"]);
    expect(harness.sessionsList.getSnapshot().parentChildrenHistory?.[parent.id]).toBe("done");

    // 3. Once parentChildrenHistory[parent.id] === "done", further queries do not re-trigger loadMoreChildren.
    const callsAfterDone = loadMoreChildren.mock.calls.length;
    await harness.childSource.candidates(
      { sessionId: parent.id },
      {
        query: "missing",
        quoted: false,
        position: "inline",
        drilled: false,
        menuEpoch: {},
        signal,
      },
    );
    expect(loadMoreChildren).toHaveBeenCalledTimes(callsAfterDone);
  });

  it("enforces epoch page budgets across live subscribeCandidates re-fetches and stops on menu close", async () => {
    const parent = makeRow(0, {
      title: "大型父会话",
      projectionValues: {
        threadReference: { threadId: "parent-big", hostId: "local" },
        threadTreeDescendantCount: 1250,
      },
    });
    const allChildren = Array.from({ length: 1250 }, (_, idx) =>
      makeRow(1000 + idx, {
        title: `Bulk Child ${idx}`,
        updatedAt: 9000 - idx,
        projectionValues: {
          threadReference: { threadId: `bulk-${String(idx).padStart(4, "0")}`, hostId: "local" },
          threadTreeParent: parent.id,
        },
      }),
    );

    let cursor = 0;
    let inFlight: Promise<void> | null = null;
    let networkPages = 0;
    let sessionsListRef: ReturnType<typeof createDiscoveryHarness>["sessionsList"] | undefined;
    const loadMoreChildren = vi.fn(async (parentId: SessionId, limit = 50) => {
      if (inFlight !== null) return inFlight;
      networkPages += 1;
      const before = sessionsListRef!.getSnapshot();
      sessionsListRef!.set({
        ...before,
        parentChildrenHistory: { ...before.parentChildrenHistory, [parentId]: "loading" },
      });
      inFlight = (async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        const nextChunk = allChildren.slice(cursor, cursor + limit);
        cursor += nextChunk.length;
        const cur = sessionsListRef!.getSnapshot();
        const nextById = { ...cur.byId };
        const nextIds = [...cur.ids];
        for (const row of nextChunk) {
          nextById[row.id] = row;
          if (!nextIds.includes(row.id)) nextIds.push(row.id);
        }
        // Clear inFlight before notifying subscribers, matching SessionManager's
        // `delete page.pending` -> batched notifier flush ordering.
        inFlight = null;
        sessionsListRef!.set({
          ids: nextIds,
          byId: nextById,
          parentChildrenHistory: {
            ...cur.parentChildrenHistory,
            [parentId]: cursor >= allChildren.length ? "done" : "idle",
          },
          headRefreshRevision: cur.headRefreshRevision,
        });
      })();
      return inFlight;
    });

    const harness = createDiscoveryHarness([parent], {
      loadMoreChildren,
      headRefreshRevision: 1,
    });
    sessionsListRef = harness.sessionsList;

    // Simulate InputTriggerController invalidation loop, including controller.ts:700-703
    // dropping `activeController` once `candidates()` settles (so closing after an immediate
    // return cannot abort that settled request's signal).
    const driveMenu = async (
      epoch: object,
      query: string,
      options: { closeAfterPages?: number; closeOnceSettled?: boolean } = {},
    ) => {
      let open = true;
      let activeController: AbortController | null = null;
      let scheduled = false;
      let closedAfterControllerDropped = false;
      const startPages = networkPages;
      const pending = new Set<Promise<unknown>>();
      const triggerFetch = () => {
        scheduled = false;
        if (!open) return;
        activeController?.abort();
        const controller = new AbortController();
        activeController = controller;
        const p = harness.childSource
          .candidates(
            { sessionId: parent.id },
            {
              query,
              quoted: false,
              position: "inline",
              drilled: false,
              menuEpoch: epoch,
              signal: controller.signal,
            },
          )
          .then(
            () => {
              if (activeController === controller) activeController = null;
              if (controller.signal.aborted) return;
              if (options.closeOnceSettled && open) {
                // Mirror menu close after `candidates()` settled live and controller.ts
                // removed the AbortController from `sourceFetches` while page 2 is in flight.
                closedAfterControllerDropped = activeController === null && inFlight !== null;
                open = false;
              }
            },
            () => {
              if (activeController === controller) activeController = null;
            },
          )
          .finally(() => {
            pending.delete(p);
          });
        pending.add(p);
      };
      const unsubscribe = harness.childSource.subscribeCandidates?.(
        { sessionId: parent.id },
        () => {
          if (
            options.closeAfterPages !== undefined &&
            networkPages - startPages >= options.closeAfterPages &&
            inFlight === null
          ) {
            open = false;
            activeController?.abort();
            return;
          }
          if (!scheduled) {
            scheduled = true;
            queueMicrotask(triggerFetch);
          }
        },
      );
      triggerFetch();
      for (let tick = 0; tick < 200; tick += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (!scheduled && pending.size === 0 && inFlight === null) break;
      }
      unsubscribe?.();
      activeController?.abort();
      return { closedAfterControllerDropped };
    };

    // Case 1: closing the menu right after page 1 stops immediately (no extra pages fetched).
    await driveMenu({}, "", { closeAfterPages: 1 });
    expect(networkPages).toBe(1);

    // Case 2: when immediate rows exist (cursor=50 already loaded), `candidates()` settles
    // immediately and controller.ts drops its AbortController. Closing the menu before the
    // background page resolves must NOT trigger any further pages beyond that single page.
    networkPages = 0;
    const immediateClose = await driveMenu({}, "", { closeOnceSettled: true });
    expect(immediateClose.closedAfterControllerDropped).toBe(true);
    expect(networkPages).toBe(1);

    // Case 3: empty query in a fresh menuEpoch caps total pages at 3 (not scanning all 25 pages).
    networkPages = 0;
    const epoch = {};
    await driveMenu(epoch, "");
    expect(networkPages).toBe(3);

    // Case 4: unmatched search in the same menuEpoch caps at 20 search pages (never exceeds budget).
    networkPages = 0;
    await driveMenu(epoch, "totally-nonexistent-title");
    expect(networkPages).toBe(20);
  });

  it("ranks newly loaded direct children ahead of previously shown grandchildren within the same menuEpoch", async () => {
    const parent = makeRow(0, {
      title: "父会话",
      projectionValues: {
        threadReference: { threadId: "parent-depth", hostId: "local" },
        threadTreeDescendantCount: 11,
      },
    });
    const initialDirect = Array.from({ length: 6 }, (_, idx) =>
      makeRow(10 + idx, {
        title: `Direct ${idx}`,
        updatedAt: 3000 - idx,
        projectionValues: {
          threadReference: { threadId: `direct-${idx}`, hostId: "local" },
          threadTreeParent: parent.id,
        },
      }),
    );
    const grandChildren = Array.from({ length: 3 }, (_, idx) =>
      makeRow(20 + idx, {
        title: `Grandchild ${idx}`,
        updatedAt: 4000 - idx,
        projectionValues: {
          threadReference: { threadId: `grand-${idx}`, hostId: "local" },
          threadTreeParent: initialDirect[0]!.id,
        },
      }),
    );
    const { childSource, sessionsList } = createDiscoveryHarness([
      parent,
      ...initialDirect,
      ...grandChildren,
    ]);
    const epoch = {};
    const signal = new AbortController().signal;

    // Initial empty query shows 6 direct children + 2 grandchildren (capped at 8).
    const first = await childSource.candidates(
      { sessionId: parent.id },
      { query: "", quoted: false, position: "inline", drilled: false, menuEpoch: epoch, signal },
    );
    expect(first.map((item) => item.name)).toEqual([
      ...initialDirect.map((row) => row.id),
      grandChildren[0]!.id,
      grandChildren[1]!.id,
    ]);

    // Later page delivers 2 more direct children during the same menuEpoch.
    const lateDirect = [
      makeRow(30, {
        title: "Late Direct A",
        updatedAt: 5000,
        projectionValues: {
          threadReference: { threadId: "late-direct-a", hostId: "local" },
          threadTreeParent: parent.id,
        },
      }),
      makeRow(31, {
        title: "Late Direct B",
        updatedAt: 4900,
        projectionValues: {
          threadReference: { threadId: "late-direct-b", hostId: "local" },
          threadTreeParent: parent.id,
        },
      }),
    ];
    const prev = sessionsList.getSnapshot();
    sessionsList.set({
      ids: [...prev.ids, ...lateDirect.map((row) => row.id)],
      byId: {
        ...prev.byId,
        [lateDirect[0]!.id]: lateDirect[0]!,
        [lateDirect[1]!.id]: lateDirect[1]!,
      },
    });

    // Newly loaded direct children rank ahead of already-seen grandchildren (not truncated),
    // while existing direct children keep their relative order.
    const second = await childSource.candidates(
      { sessionId: parent.id },
      { query: "", quoted: false, position: "inline", drilled: false, menuEpoch: epoch, signal },
    );
    expect(second.map((item) => item.name)).toEqual([
      ...initialDirect.map((row) => row.id),
      lateDirect[0]!.id,
      lateDirect[1]!.id,
    ]);
  });

  it("isolates child sessions across local and multiple remote peers, handles cycles safely, and caps empty queries", async () => {
    const peerA = "remote-peer:peer-a";
    const peerB = "remote-peer:peer-b";
    const localParent = makeRow(0, {
      title: "Local Parent",
      projectionValues: { threadReference: { threadId: "shared-id", hostId: "local" } },
    });
    const peerAParent = makeRow(1, {
      id: "web-remote:peer-a-parent" as SessionId,
      title: "Peer A Parent",
      projectionValues: {
        threadReference: { threadId: "shared-id", hostId: peerA },
        remoteHost: { hostId: peerA, displayName: "Peer A", state: "connected" },
      },
    });
    const peerAChild = makeRow(2, {
      id: "web-remote:peer-a-child" as SessionId,
      title: "Peer A Child",
      projectionValues: {
        threadReference: { threadId: "shared-child-id", hostId: peerA },
        threadTreeParent: peerAParent.id,
        remoteHost: { hostId: peerA, displayName: "Peer A", state: "connected" },
      },
    });
    const peerBChild = makeRow(3, {
      id: "web-remote:peer-b-child" as SessionId,
      title: "Peer B Child",
      projectionValues: {
        threadReference: { threadId: "shared-child-id", hostId: peerB },
        threadTreeParent: peerAParent.id,
        remoteHost: { hostId: peerB, displayName: "Peer B", state: "connected" },
      },
    });
    const remoteImpostorOnLocalParent = makeRow(4, {
      title: "Remote Impostor",
      projectionValues: {
        threadReference: { threadId: "remote-child", hostId: peerA },
        threadTreeParent: localParent.id,
        remoteHost: { hostId: peerA, displayName: "Peer A", state: "connected" },
      },
    });
    const cycleA = makeRow(5, {
      title: "Cycle A",
      projectionValues: {
        threadReference: { threadId: "cycle-a", hostId: "local" },
        threadTreeParent: "session-6",
      },
    });
    const cycleB = makeRow(6, {
      title: "Cycle B",
      projectionValues: {
        threadReference: { threadId: "cycle-b", hostId: "local" },
        threadTreeParent: "session-5",
      },
    });
    const manyChildren = Array.from({ length: 12 }, (_, idx) =>
      makeRow(10 + idx, {
        title: `Child ${idx}`,
        updatedAt: 2000 + idx,
        projectionValues: {
          threadReference: { threadId: `child-${idx}`, hostId: "local" },
          threadTreeParent: localParent.id,
        },
      }),
    );

    const { childSource } = createDiscoveryHarness([
      localParent,
      peerAParent,
      peerAChild,
      peerBChild,
      remoteImpostorOnLocalParent,
      cycleA,
      cycleB,
      ...manyChildren,
    ]);
    const epoch = {};
    const signal = new AbortController().signal;

    const empty = await childSource.candidates(
      { sessionId: localParent.id },
      { query: "", quoted: false, position: "inline", drilled: false, menuEpoch: epoch, signal },
    );
    expect(empty).toHaveLength(EMPTY_QUERY_CHILD_THREAD_LIMIT);
    expect(empty.some((item) => item.name === remoteImpostorOnLocalParent.id)).toBe(false);
    expect(empty.some((item) => item.name === cycleA.id || item.name === cycleB.id)).toBe(false);

    // Peer A sees only Peer A's child and generates Peer A's host-qualified URI.
    const peerAItems = await childSource.candidates(
      { sessionId: peerAParent.id },
      { query: "", quoted: false, position: "inline", drilled: false, menuEpoch: epoch, signal },
    );
    expect(peerAItems.map((item) => item.name)).toEqual([peerAChild.id]);
    const peerAPick = childSource.onPick({
      trigger: "@",
      candidate: peerAItems[0]!,
      session: { sessionId: peerAParent.id },
      position: "inline",
      via: "menu",
      action: "pick",
      span: { start: 0, end: 1, draftRev: 1 },
    });
    expect(peerAPick).toEqual({
      insert: {
        source: THREAD_REFERENCE_SOURCE,
        ref: "[@Peer A Child](thread://shared-child-id?hostId=remote-peer%3Apeer-a)",
        label: "Peer A Child",
        appearance: "session",
        clipboardText: "[@Peer A Child](thread://shared-child-id?hostId=remote-peer%3Apeer-a)",
      },
    });

    const searched = await childSource.candidates(
      { sessionId: localParent.id },
      {
        query: "child",
        quoted: false,
        position: "inline",
        drilled: false,
        menuEpoch: epoch,
        signal,
      },
    );
    expect(searched).toHaveLength(12);
  });
});
