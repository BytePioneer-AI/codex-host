import type { JsonObject } from "@codexhost/protocol-core";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  THREAD_TREE_SNAPSHOT_METHOD,
  THREAD_TREE_WATCH_METHOD,
  harnessIdSchema,
  hostThreadIdSchema,
  threadTreeSnapshotSchema,
  threadTreeWatchResultSchema,
} from "@codexhost/shared-contracts";
import { expect, it, vi } from "vitest";
import { ClientChannelEvents } from "../src/client-channel-events.js";
import { SharedThreadBridge } from "../src/shared-thread-bridge.js";
import {
  ThreadTreeWatch,
  limitTreeEdges,
  projectDesktopTreeEdges,
} from "../src/thread-tree-watch.js";

it("recognizes an archived session rejection only for the requested child", async () => {
  const send = vi.fn<(message: JsonObject) => Promise<void>>(async () => {});
  const watch = new ThreadTreeWatch({
    codexHome: path.resolve("fixture-codex-home"),
    tree: {
      readWithDelegations: async () => ({
        parents: { child: "parent", sibling: "parent" },
        delegations: {},
      }),
    },
    repository: { listSummaries: async () => [] },
    events: new ClientChannelEvents(),
    localStatus: () => undefined,
    waiting: () => false,
    readOfficial: async (id: string) =>
      id === "parent"
        ? { result: { thread: { id } } }
        : {
            error: {
              message:
                "session child is archived. Run `codex unarchive child` to unarchive it first.",
            },
          },
    send,
    diagnose: (error: unknown) => {
      throw error;
    },
  });
  try {
    await watch.handle({ id: 1, method: THREAD_TREE_WATCH_METHOD, params: {} });
    expect(
      threadTreeWatchResultSchema.parse(send.mock.lastCall?.[0].result).snapshot.nodes,
    ).toMatchObject({
      child: { archived: true },
      sibling: { archived: false },
    });
  } finally {
    watch.close();
  }
});

it("detects native archives on a cold watch even when status arrived first", async () => {
  vi.useFakeTimers();
  const codexHome = path.resolve("fixture-codex-home");
  const send = vi.fn<(message: JsonObject) => Promise<void>>(async () => {});
  const watch = new ThreadTreeWatch({
    codexHome,
    tree: {
      readWithDelegations: async () => ({
        parents: { archived: "parent", active: "parent" },
        delegations: {},
      }),
    },
    repository: { listSummaries: async () => [] },
    events: new ClientChannelEvents(),
    localStatus: () => undefined,
    waiting: () => false,
    readOfficial: async (id: string) => ({
      result: {
        thread: {
          id,
          status: { type: "notLoaded" },
          path: path.join(
            codexHome,
            id === "archived" ? "archived_sessions" : "sessions",
            `${id}.jsonl`,
          ),
        },
      },
    }),
    send,
    diagnose: (error: unknown) => {
      throw error;
    },
  });
  try {
    watch.observe(
      {
        method: "thread/status/changed",
        params: { threadId: "archived", status: { type: "idle" } },
      },
      true,
    );
    await watch.handle({ id: 1, method: THREAD_TREE_WATCH_METHOD, params: {} });
    expect(
      threadTreeWatchResultSchema.parse(send.mock.lastCall?.[0].result).snapshot.nodes,
    ).toMatchObject({
      archived: { archived: true, status: "idle" },
      active: { archived: false },
    });
  } finally {
    watch.close();
    vi.useRealTimers();
  }
});

it("reprobes official threads on reconnect and ignores reads from the retired generation", async () => {
  vi.useFakeTimers();
  const stale = Promise.withResolvers<JsonObject>();
  const send = vi.fn<(message: JsonObject) => Promise<void>>(async () => {});
  const officialThread = (name: string, type: string): JsonObject => ({
    result: { thread: { id: "official", name, status: { type } } },
  });
  let reconnected = false;
  const watch = new ThreadTreeWatch({
    codexHome: path.resolve("fixture-codex-home"),
    tree: {
      readWithDelegations: async () => ({ parents: { official: "parent" }, delegations: {} }),
    },
    repository: { listSummaries: async () => [] },
    events: new ClientChannelEvents(),
    localStatus: () => undefined,
    waiting: () => false,
    readOfficial: async (id) => {
      if (id !== "official") return {};
      return reconnected ? officialThread("current", "active") : stale.promise;
    },
    send,
    diagnose: (error) => {
      throw error;
    },
  });
  try {
    const start = watch.handle({ id: 1, method: THREAD_TREE_WATCH_METHOD, params: {} });
    await vi.advanceTimersByTimeAsync(200);
    await start;
    const initial = threadTreeWatchResultSchema.parse(send.mock.lastCall?.[0].result);
    expect(initial.snapshot.nodes).toHaveProperty("official.status", "unknown");
    reconnected = true;
    watch.resetOfficial();
    await vi.advanceTimersByTimeAsync(500);
    const update = send.mock.lastCall?.[0];
    expect(update?.method).toBe(THREAD_TREE_SNAPSHOT_METHOD);
    expect(threadTreeWatchResultSchema.parse(update?.params)).toMatchObject({
      subscriptionId: initial.subscriptionId,
      snapshot: { nodes: { official: { title: "current", status: "running" } } },
    });
    send.mockClear();
    stale.resolve(officialThread("stale", "idle"));
    await vi.advanceTimersByTimeAsync(500);
    expect(send).not.toHaveBeenCalled();
  } finally {
    watch.close();
    vi.useRealTimers();
  }
});

it("drops a deleted Thread from the next snapshot", async () => {
  vi.useFakeTimers();
  const send = vi.fn<(message: JsonObject) => Promise<void>>(async () => {});
  const parents: Record<string, string> = { child: "parent" };
  const watch = new ThreadTreeWatch({
    codexHome: path.resolve("fixture-codex-home"),
    tree: { readWithDelegations: async () => ({ parents: { ...parents }, delegations: {} }) },
    repository: { listSummaries: async () => [] },
    events: new ClientChannelEvents(),
    localStatus: () => undefined,
    waiting: () => false,
    readOfficial: async (id) => ({
      result: { thread: { id, name: `${id} title`, status: { type: "idle" } } },
    }),
    send,
    diagnose: (error) => {
      throw error;
    },
  });
  const latest = () => {
    const message = send.mock.lastCall?.[0];
    return message?.method === THREAD_TREE_SNAPSHOT_METHOD
      ? threadTreeWatchResultSchema.parse(message.params).snapshot
      : threadTreeWatchResultSchema.parse(message?.result).snapshot;
  };
  try {
    const start = watch.handle({ id: 1, method: THREAD_TREE_WATCH_METHOD, params: {} });
    await vi.advanceTimersByTimeAsync(200);
    await start;
    await vi.advanceTimersByTimeAsync(500);
    expect(latest().nodes).toHaveProperty("child.title", "child title");

    delete parents.child;
    watch.observe({ method: "thread/deleted", params: { threadId: "child" } }, true);
    await vi.advanceTimersByTimeAsync(500);
    expect(latest().parents).toEqual({});
    expect(latest().nodes).not.toHaveProperty("child");
  } finally {
    watch.close();
    vi.useRealTimers();
  }
});

it("detects archived_sessions created later and resolves linked thread directories", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-tree-watch-"));
  const realHome = path.join(root, "real-home");
  const linkedHome = path.join(root, "linked-home");
  const altHome = path.join(root, "alt-home");
  const send = vi.fn<(message: JsonObject) => Promise<void>>(async () => {});
  let archiveCreated = false;
  const watch = new ThreadTreeWatch({
    codexHome: linkedHome,
    tree: {
      readWithDelegations: async () => ({ parents: { archived: "parent" }, delegations: {} }),
    },
    repository: { listSummaries: async () => [] },
    events: new ClientChannelEvents(),
    localStatus: () => undefined,
    waiting: () => false,
    readOfficial: async (id) => ({
      result: {
        thread: {
          id,
          status: { type: "notLoaded" },
          path: path.join(archiveCreated ? altHome : realHome, "archived_sessions", `${id}.jsonl`),
        },
      },
    }),
    send,
    diagnose: (error) => {
      throw error;
    },
  });
  try {
    await mkdir(realHome, { recursive: true });
    const linkType = process.platform === "win32" ? "junction" : "dir";
    await symlink(realHome, linkedHome, linkType);
    await symlink(realHome, altHome, linkType);

    // First watch before archived_sessions exists must not permanently cache null.
    await watch.handle({ id: 1, method: THREAD_TREE_WATCH_METHOD, params: {} });
    expect(
      threadTreeWatchResultSchema.parse(send.mock.lastCall?.[0].result).snapshot.nodes,
    ).toHaveProperty("archived.archived", false);

    await mkdir(path.join(realHome, "archived_sessions"), { recursive: true });
    archiveCreated = true;
    watch.resetOfficial();
    await watch.handle({ id: 2, method: THREAD_TREE_WATCH_METHOD, params: {} });
    expect(
      threadTreeWatchResultSchema.parse(send.mock.lastCall?.[0].result).snapshot.nodes,
    ).toHaveProperty("archived.archived", true);
  } finally {
    watch.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("exposes handoffs and updatedAtMs on demand via readSnapshot and bounds handoff edges", async () => {
  const sourceId = hostThreadIdSchema.parse("official-source");
  const targetId = hostThreadIdSchema.parse("external-target");
  const codex = harnessIdSchema.parse("codex");
  const claude = harnessIdSchema.parse("claude");
  const handoffCreatedAtMs = 1_764_300_000_000;
  const externalUpdatedIso = "2026-11-28T08:00:00.000Z";
  const officialUpdatedSeconds = 1_764_290_000;

  const watch = new ThreadTreeWatch({
    codexHome: path.resolve("fixture-codex-home"),
    tree: { readWithDelegations: async () => ({ parents: {}, delegations: {} }) },
    repository: {
      listSummaries: async () => [
        {
          formatVersion: 1,
          state: "ready",
          hostThreadId: targetId,
          harnessId: claude,
          cwd: "/workspace",
          title: "Handed-off task",
          createdAt: externalUpdatedIso,
          updatedAt: externalUpdatedIso,
          archived: false,
          transportModelId: "codexhost/claude",
          ephemeral: false,
          revision: 1,
          historyMode: "paginated",
        },
      ],
      listThreadHandoffs: async () => [
        {
          targetThreadId: targetId,
          handoff: {
            sourceThreadId: sourceId,
            sourceHarnessId: codex,
            targetHarnessId: claude,
            createdAtMs: handoffCreatedAtMs,
          },
        },
      ],
    },
    events: new ClientChannelEvents(),
    // The shared Host that answers Web extensions runs externalOnly.
    externalOnly: true,
    localStatus: () => undefined,
    waiting: () => false,
    readOfficial: async (id) => ({
      result: {
        thread: {
          id,
          name: "Original Codex thread",
          status: { type: "idle" },
          updatedAt: officialUpdatedSeconds,
        },
      },
    }),
    send: async () => {},
    diagnose: (error) => {
      throw error;
    },
  });

  try {
    // On-demand readSnapshot must populate official handoff nodes even with zero Desktop watchers.
    const snapshot = threadTreeSnapshotSchema.parse(await watch.readSnapshot());
    expect(snapshot.handoffs).toEqual({
      [targetId]: { sourceThreadId: sourceId, createdAtMs: handoffCreatedAtMs },
    });
    expect(snapshot.nodes[sourceId]).toEqual({
      harnessId: codex,
      title: "Original Codex thread",
      status: "idle",
      archived: false,
      updatedAtMs: officialUpdatedSeconds * 1_000,
    });
    expect(snapshot.nodes[targetId]).toEqual({
      harnessId: claude,
      title: "Handed-off task",
      status: "idle",
      archived: false,
      updatedAtMs: Date.parse(externalUpdatedIso),
    });

    // limitTreeEdges prefers newer handoffs when hitting the 5,000-node cap.
    const parentEdges = Object.fromEntries(
      Array.from({ length: 4997 }, (_, index) => [`child-${index}`, "root"]),
    );
    const bounded = limitTreeEdges(parentEdges, [
      {
        targetThreadId: hostThreadIdSchema.parse("older-target"),
        handoff: {
          sourceThreadId: hostThreadIdSchema.parse("older-source"),
          sourceHarnessId: codex,
          targetHarnessId: claude,
          createdAtMs: 100,
        },
      },
      {
        targetThreadId: hostThreadIdSchema.parse("newer-target"),
        handoff: {
          sourceThreadId: hostThreadIdSchema.parse("newer-source"),
          sourceHarnessId: codex,
          targetHarnessId: claude,
          createdAtMs: 200,
        },
      },
    ]);
    expect(bounded.ids.size).toBe(5000);
    expect(bounded.truncated).toBe(true);
    expect(Object.keys(bounded.handoffs)).toEqual(["newer-target"]);
  } finally {
    watch.close();
  }
});

it("omits deleted external handoff sources and notifies when slow on-demand official reads finish", async () => {
  vi.useFakeTimers();
  const deletedExternalSource = hostThreadIdSchema.parse("deleted-claude-source");
  const survivingTarget = hostThreadIdSchema.parse("surviving-codex-target");
  const slowOfficialSource = hostThreadIdSchema.parse("slow-official-source");
  const slowExternalTarget = hostThreadIdSchema.parse("slow-external-target");
  const codex = harnessIdSchema.parse("codex");
  const claude = harnessIdSchema.parse("claude");
  const events = new ClientChannelEvents();
  const observedEvents: Array<{ type: string; method?: string }> = [];
  const stopEvents = events.subscribe((event) => {
    observedEvents.push(
      event.type === "changed" ? { type: event.type, method: event.method } : { type: event.type },
    );
  });

  let releaseOfficialRead!: () => void;
  const readOfficialCalls: string[] = [];
  const watch = new ThreadTreeWatch({
    codexHome: path.resolve("fixture-codex-home"),
    tree: { readWithDelegations: async () => ({ parents: {}, delegations: {} }) },
    repository: {
      listSummaries: async () => [
        {
          formatVersion: 1,
          state: "ready",
          hostThreadId: slowExternalTarget,
          harnessId: claude,
          cwd: "/workspace",
          title: "Target thread",
          createdAt: "2026-11-28T08:00:00.000Z",
          updatedAt: "2026-11-28T08:00:00.000Z",
          archived: false,
          transportModelId: "codexhost/claude",
          ephemeral: false,
          revision: 1,
          historyMode: "paginated",
        },
      ],
      listThreadHandoffs: async () => [
        {
          targetThreadId: survivingTarget,
          handoff: {
            sourceThreadId: deletedExternalSource,
            sourceHarnessId: claude,
            targetHarnessId: codex,
            createdAtMs: 1_764_300_000_000,
          },
        },
        {
          targetThreadId: slowExternalTarget,
          handoff: {
            sourceThreadId: slowOfficialSource,
            sourceHarnessId: codex,
            targetHarnessId: claude,
            createdAtMs: 1_764_300_001_000,
          },
        },
      ],
    },
    events,
    localStatus: () => undefined,
    waiting: () => false,
    readOfficial: async (id) => {
      readOfficialCalls.push(id);
      await new Promise<void>((resolve) => {
        releaseOfficialRead = resolve;
      });
      return {
        result: {
          thread: {
            id,
            name: "Delayed official title",
            status: { type: "idle" },
            updatedAt: 1_764_290_000,
          },
        },
      };
    },
    send: async () => {},
    diagnose: (error) => {
      throw error;
    },
  });

  try {
    const firstPromise = watch.readSnapshot();
    await vi.advanceTimersByTimeAsync(250);
    const first = threadTreeSnapshotSchema.parse(await firstPromise);

    // Deleted external source must not appear as a ghost Codex node or trigger readOfficial.
    expect(first.handoffs).toEqual({
      [slowExternalTarget]: { sourceThreadId: slowOfficialSource, createdAtMs: 1_764_300_001_000 },
    });
    expect(first.nodes[deletedExternalSource]).toBeUndefined();
    expect(readOfficialCalls).toEqual([slowOfficialSource]);
    expect(first.nodes[slowOfficialSource]).toMatchObject({ harnessId: codex, status: "unknown" });

    // Once the slow read finishes past the 200ms budget, emit tree/changed so Web can refresh.
    releaseOfficialRead();
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(observedEvents).toContainEqual({
      type: "changed",
      method: "codexhost/thread/tree/changed",
    });

    const refreshed = threadTreeSnapshotSchema.parse(await watch.readSnapshot());
    expect(refreshed.nodes[slowOfficialSource]).toMatchObject({
      harnessId: codex,
      title: "Delayed official title",
      status: "idle",
      updatedAtMs: 1_764_290_000_000,
    });
  } finally {
    stopEvents();
    watch.close();
    vi.useRealTimers();
  }
});

it("bounds delegation metadata with the newest edges, breaking ties by child ID", () => {
  const parents = Object.fromEntries(
    Array.from({ length: 4_997 }, (_, index) => [`dated-${index}`, "root"]),
  );
  Object.assign(parents, { missing: "root", old: "root", b: "root", a: "root", newest: "root" });
  const delegations = Object.fromEntries(
    Object.keys(parents)
      .filter((id) => id !== "missing")
      .map((id) => [id, { createdAtMs: id === "newest" ? 3 : id.startsWith("dated-") ? 2 : 1 }]),
  );
  delegations.old = { createdAtMs: 0 };

  const bounded = limitTreeEdges(parents, [], delegations);
  expect(bounded.truncated).toBe(true);
  expect(bounded.ids.size).toBe(5_000);
  expect(bounded.delegations.newest).toEqual({ createdAtMs: 3 });
  expect(bounded.parents).toMatchObject({ newest: "root", a: "root" });
  expect(Object.keys(bounded.delegations)).toEqual(Object.keys(bounded.parents));
  expect(bounded.parents).not.toHaveProperty("b");
  expect(bounded.parents).not.toHaveProperty("old");
  expect(bounded.parents).not.toHaveProperty("missing");
});

it("notifies Web after a late on-demand read while a Desktop watches the externalOnly Host", async () => {
  vi.useFakeTimers();
  const events = new ClientChannelEvents();
  const changes: string[] = [];
  const stopEvents = events.subscribe((event) => {
    if (event.type === "changed") changes.push(event.method);
    if (event.type === "groups-changed") changes.push(event.type);
  });
  const release = Promise.withResolvers<void>();
  const watch = new ThreadTreeWatch({
    codexHome: path.resolve("fixture-codex-home"),
    tree: { readWithDelegations: async () => ({ delegations: {}, parents: { child: "parent" } }) },
    repository: { listSummaries: async () => [] },
    events,
    externalOnly: true,
    localStatus: () => undefined,
    waiting: () => false,
    readOfficial: async (id) => {
      await release.promise;
      return { result: { thread: { id, name: `${id} title`, status: { type: "idle" } } } };
    },
    send: async () => {},
    diagnose: (error) => {
      throw error;
    },
  });
  try {
    await watch.handle({ id: 1, method: THREAD_TREE_WATCH_METHOD, params: {} });
    const pending = watch.readSnapshot();
    const seats = new Map([["seat", harnessIdSchema.parse("codex")]]);
    const groupsChanged = () => events.groupsChanged();
    const pendingSeat = watch.readNodes(seats, new Map(), groupsChanged);
    await vi.advanceTimersByTimeAsync(250);
    expect(threadTreeSnapshotSchema.parse(await pending).nodes).toHaveProperty(
      "child.status",
      "unknown",
    );
    expect((await pendingSeat).seat?.status).toBe("unknown");
    release.resolve();
    await vi.advanceTimersByTimeAsync(0);
    // The Desktop push does not reach Web; only this event makes Web read the tree again.
    expect(changes).toContain("codexhost/thread/tree/changed");
    expect(changes).toContain("groups-changed");
    expect((await watch.readNodes(seats, new Map(), groupsChanged)).seat?.title).toBe("seat title");
    expect(threadTreeSnapshotSchema.parse(await watch.readSnapshot()).nodes).toHaveProperty(
      "child.title",
      "child title",
    );

    changes.length = 0;
    const rename = (threadId: string, threadName: string) =>
      watch.observe({ method: "thread/name/updated", params: { threadId, threadName } }, true);
    rename("child", "Other title");
    rename("seat", "Renamed seat");
    rename("seat", "Renamed seat");
    expect(changes).toEqual(["groups-changed"]);
    expect((await watch.readNodes(seats, new Map(), groupsChanged)).seat?.title).toBe(
      "Renamed seat",
    );
  } finally {
    stopEvents();
    watch.close();
    vi.useRealTimers();
  }
});

it("refreshes groups only when a watched seat's visible state changes", async () => {
  vi.useFakeTimers();
  const treeRead = Promise.withResolvers<JsonObject>();
  const watch = new ThreadTreeWatch({
    codexHome: path.resolve("fixture-codex-home"),
    tree: { readWithDelegations: async () => ({ delegations: {}, parents: { child: "parent" } }) },
    repository: { listSummaries: async () => [] },
    events: new ClientChannelEvents(),
    localStatus: () => undefined,
    waiting: () => false,
    readOfficial: async (id) =>
      id === "child" ? treeRead.promise : { result: { thread: { id, status: { type: "idle" } } } },
    send: async () => {},
    diagnose: (error) => {
      throw error;
    },
  });
  const seats = new Map([["seat", harnessIdSchema.parse("codex")]]);
  const updates: string[] = [];
  const list = () => watch.readNodes(seats, new Map(), () => updates.push("groups-changed"));
  const observe = (method: string, params: JsonObject = {}, id?: number) =>
    watch.observe({ method, params: { threadId: "seat", ...params }, ...(id ? { id } : {}) }, true);
  const expectUpdate = async (state: JsonObject) => {
    expect(updates.splice(0)).toEqual(["groups-changed"]);
    expect((await list()).seat).toMatchObject(state);
  };
  try {
    const tree = watch.readSnapshot();
    await vi.advanceTimersByTimeAsync(200);
    await tree;
    expect((await list()).seat?.status).toBe("idle");
    treeRead.resolve({ result: { thread: { id: "child", name: "Unrelated" } } });
    await vi.advanceTimersByTimeAsync(1);
    observe("thread/archived", { threadId: "child" });
    observe("thread/status/changed", { status: { type: "idle" } });
    expect(updates).toEqual([]);

    observe("thread/status/changed", { status: { type: "active" } });
    await vi.advanceTimersByTimeAsync(1);
    observe("thread/status/changed", { status: { type: "active" } });
    await expectUpdate({ status: "running" });
    observe("thread/archived");
    observe("thread/archived");
    await expectUpdate({ archived: true });
    observe("thread/unarchived");
    await expectUpdate({ archived: false });
    observe("thread/closed");
    await expectUpdate({ status: "unknown" });

    observe("turn/started", { turn: { id: "current" } });
    observe("turn/completed", { turn: { id: "stale" } });
    await expectUpdate({ status: "running" });
    observe("item/commandExecution/requestApproval", {}, 1);
    observe("item/tool/requestUserInput", {}, 2);
    await expectUpdate({ status: "waiting" });
    watch.resolveOfficial(1);
    expect(updates).toEqual([]);
    observe("serverRequest/resolved", { requestId: 2 });
    watch.resolveOfficial(2);
    await expectUpdate({ status: "running" });
    observe("mcpServer/elicitation/request", {}, 3);
    await expectUpdate({ status: "waiting" });
    watch.resolveOfficial(3);
    await expectUpdate({ status: "running" });
    observe("turn/completed", { turn: { id: "current" } });
    await expectUpdate({ status: "idle" });

    observe("turn/started", { turn: { id: "interrupted" } });
    await expectUpdate({ status: "running" });
    watch.resetOfficial();
    watch.resetOfficial();
    watch.officialReady();
    await expectUpdate({ status: "idle" });
  } finally {
    watch.close();
    vi.useRealTimers();
  }
});

it.each(["missing tree", "missing seats", "failed seats", "reset", "closed"])(
  "only wakes a live blocked reader when all four slots yield no metadata (%s)",
  async (blocker) => {
    vi.useFakeTimers();
    const release = Promise.withResolvers<void>();
    const events = new ClientChannelEvents();
    const changes: string[] = [];
    const stop = events.subscribe((event) => {
      if (event.type === "groups-changed") changes.push(event.type);
      if (event.type === "changed") changes.push(event.method);
    });
    const treeBusy = blocker === "missing tree";
    const seats = new Map(["seat", "seat2", "seat3", "seat4"].map((id) => [id, undefined]));
    const watch = new ThreadTreeWatch({
      codexHome: path.resolve("fixture-codex-home"),
      tree: {
        readWithDelegations: async () => ({
          delegations: {},
          parents: { child: "parent", second: "parent", third: "parent" },
        }),
      },
      repository: { listSummaries: async () => [] },
      events,
      externalOnly: true,
      localStatus: () => undefined,
      waiting: () => false,
      readOfficial: async (id) => {
        if (seats.has(id) !== treeBusy) {
          await release.promise;
          if (blocker === "failed seats") throw new Error("seat read failed");
          return { error: { code: -32600, message: "Thread not found" } };
        }
        return { result: { thread: { id, name: `${id} title` } } };
      },
      send: async () => {},
      diagnose: (error) => {
        throw error;
      },
    });
    const list = () => watch.readNodes(seats, new Map(), () => events.groupsChanged());
    const readBlocked = async () =>
      treeBusy ? (await list()).seat : (await watch.readSnapshot()).nodes.child;
    try {
      const busy = treeBusy ? watch.readSnapshot() : list();
      await vi.advanceTimersByTimeAsync(200);
      await busy;
      expect((await readBlocked())?.status).toBe("unknown");
      expect(changes).toEqual([]);

      if (blocker === "reset") watch.resetOfficial();
      if (blocker === "closed") watch.close();
      release.resolve();
      await vi.advanceTimersByTimeAsync(0);
      if (blocker === "reset" || blocker === "closed") {
        expect(changes).toEqual([]);
        return;
      }
      expect(changes.splice(0)).toEqual([
        treeBusy ? "groups-changed" : "codexhost/thread/tree/changed",
      ]);
      expect((await readBlocked())?.title).toBe(treeBusy ? "seat title" : "child title");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(changes).toEqual(blocker === "failed seats" ? ["groups-changed"] : []);
    } finally {
      release.resolve();
      stop();
      watch.close();
      vi.useRealTimers();
    }
  },
);

it.each([
  "transient",
  "missing",
  "reset",
  "closed",
  "cooldown",
  "cooldown reset",
  "cooldown closed",
  "cooldown ready",
])(
  "wakes Web only for a retryable group read of the same Thread with free slots (%s)",
  async (outcome) => {
    vi.useFakeTimers();
    const seatRead = Promise.withResolvers<JsonObject>();
    const cooldown = outcome.startsWith("cooldown");
    const missing = { error: { code: -32600, message: "Thread not found" } };
    const requests: string[] = [];
    const events = new ClientChannelEvents();
    const changes: string[] = [];
    const stop = events.subscribe((event) => {
      if (event.type === "changed" && event.method === "codexhost/thread/tree/changed") {
        changes.push(event.threadId);
      }
    });
    const watch = new ThreadTreeWatch({
      codexHome: path.resolve("fixture-codex-home"),
      tree: { readWithDelegations: async () => ({ delegations: {}, parents: { seat: "parent" } }) },
      repository: { listSummaries: async () => [] },
      events,
      externalOnly: true,
      localStatus: () => undefined,
      waiting: () => false,
      readOfficial: async (id) => {
        if (id === "parent") {
          if (cooldown && requests.length === 1) throw new Error("tree unavailable");
          return missing;
        }
        requests.push(id);
        if (requests.length === 1) return seatRead.promise;
        return { result: { thread: { id, name: "Recovered" } } };
      },
      send: async () => {},
      diagnose: (error) => {
        throw error;
      },
    });
    try {
      const seats = new Map([["seat", harnessIdSchema.parse("codex")]]);
      const groups = watch.readNodes(seats, new Map(), () => events.groupsChanged());
      await vi.advanceTimersByTimeAsync(200);
      expect((await groups).seat?.status).toBe("unknown");
      expect(requests).toEqual(["seat"]);
      expect((await watch.readSnapshot()).nodes.seat?.status).toBe("unknown");
      expect(requests).toEqual(["seat"]);
      expect(changes).toEqual([]);

      // The parent's failure starts the tree cooldown before the shared group read fails.
      if (cooldown) await vi.advanceTimersByTimeAsync(1_000);
      if (outcome === "reset") watch.resetOfficial();
      if (outcome === "closed") watch.close();
      if (outcome === "missing") seatRead.resolve(missing);
      else seatRead.reject(new Error("temporarily unavailable"));
      await vi.advanceTimersByTimeAsync(0);
      expect(changes).toEqual(outcome === "transient" ? ["seat"] : []);
      if (cooldown) {
        if (outcome === "cooldown reset") watch.resetOfficial();
        if (outcome === "cooldown closed") watch.close();
        if (outcome === "cooldown ready") {
          watch.officialReady();
          watch.officialReady();
          expect(changes).toEqual(["seat"]);
        } else {
          await vi.advanceTimersByTimeAsync(3_999);
          expect(changes).toEqual([]);
          await vi.advanceTimersByTimeAsync(1);
          expect(changes).toEqual(outcome === "cooldown" ? ["seat"] : []);
        }
      }
      if (outcome === "transient" || outcome === "cooldown" || outcome === "cooldown ready") {
        expect((await watch.readSnapshot()).nodes.seat?.title).toBe("Recovered");
        await vi.advanceTimersByTimeAsync(10_000);
        expect(changes).toEqual(["seat"]);
      }
    } finally {
      seatRead.resolve(missing);
      stop();
      watch.close();
      vi.useRealTimers();
    }
  },
);

it("retries seat metadata after cooldown without backing off unrelated tree reads", async () => {
  vi.useFakeTimers();
  const events = new ClientChannelEvents();
  const changes: string[] = [];
  const stop = events.subscribe((event) => {
    if (event.type === "groups-changed") changes.push(event.type);
  });
  const failure = Promise.withResolvers<JsonObject>();
  let available = false;
  const watch = new ThreadTreeWatch({
    codexHome: path.resolve("fixture-codex-home"),
    tree: { readWithDelegations: async () => ({ delegations: {}, parents: { child: "parent" } }) },
    repository: { listSummaries: async () => [] },
    events,
    externalOnly: true,
    localStatus: () => undefined,
    waiting: () => false,
    readOfficial: async (id) => {
      if (id === "seat" && !available) return failure.promise;
      return { result: { thread: { id, name: `${id} title` } } };
    },
    send: async () => {},
    diagnose: (error) => {
      throw error;
    },
  });
  const seats = new Map([["seat", harnessIdSchema.parse("codex")]]);
  const list = () => watch.readNodes(seats, new Map(), () => events.groupsChanged());
  try {
    const pending = list();
    await vi.advanceTimersByTimeAsync(200);
    expect((await pending).seat?.status).toBe("unknown");
    failure.reject(new Error("temporarily unavailable"));
    await vi.advanceTimersByTimeAsync(0);
    const tree = await watch.readSnapshot();
    available = true;
    await vi.advanceTimersByTimeAsync(4_999);
    expect((await list()).seat?.title).toBeUndefined();
    expect(changes).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect({ title: tree.nodes.child?.title, changes: changes.splice(0) }).toEqual({
      title: "child title",
      changes: ["groups-changed"],
    });
    expect((await list()).seat?.title).toBe("seat title");

    // A persistent failure must not drive a groups-changed / groups/list loop.
    watch.resetOfficial();
    expect(changes.splice(0)).toEqual(["groups-changed"]);
    available = false;
    await list();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(changes).toEqual(["groups-changed"]);
    await list();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(changes).toEqual(["groups-changed"]);
    changes.length = 0;
    watch.officialReady();
    watch.officialReady();
    expect(changes).toEqual(["groups-changed"]);
    await list();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(changes).toEqual(["groups-changed"]);

    available = true;
    watch.officialReady();
    expect(changes).toEqual(["groups-changed", "groups-changed"]);
    expect((await list()).seat?.title).toBe("seat title");
    watch.resetOfficial();
    available = false;
    await list();
    // A ready signal before the timer fires replaces, rather than duplicates, its refresh.
    watch.officialReady();
    expect(vi.getTimerCount()).toBe(0);
    available = true;
    expect((await list()).seat?.title).toBe("seat title");
    watch.resetOfficial();
    available = false;
    await list();
    expect(vi.getTimerCount()).toBe(1);
    watch.close();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    stop();
    watch.close();
    vi.useRealTimers();
  }
});

it("stops a failed batch, backs off while native Codex is down, and recovers once it is ready", async () => {
  vi.useFakeTimers();
  const requests: string[] = [];
  let available = false;
  const children = ["a", "b", "c", "d", "e", "f", "g", "gone"];
  const watch = new ThreadTreeWatch({
    codexHome: path.resolve("fixture-codex-home"),
    tree: {
      readWithDelegations: async () => ({
        delegations: {},
        parents: Object.fromEntries(children.map((id) => [id, "root"])),
      }),
    },
    repository: { listSummaries: async () => [] },
    events: new ClientChannelEvents(),
    externalOnly: true,
    localStatus: () => undefined,
    waiting: () => false,
    readOfficial: async (id) => {
      requests.push(id);
      if (id === "gone") {
        return { error: { code: -32600, message: "no rollout found for thread id gone" } };
      }
      if (!available) throw new Error("native Codex is unavailable");
      return { result: { thread: { id, name: `${id} title`, status: { type: "idle" } } } };
    },
    send: async () => {},
    diagnose: (error) => {
      throw error;
    },
  });
  const snapshot = async () => threadTreeSnapshotSchema.parse(await watch.readSnapshot());
  try {
    // Only the first concurrent requests go out; the failure stops the rest of the batch.
    expect((await snapshot()).nodes).not.toHaveProperty("a.title");
    const firstWave = requests.length;
    expect(firstWave).toBeGreaterThan(0);
    expect(firstWave).toBeLessThanOrEqual(4);
    // Within the cooldown, snapshots send no requests.
    await snapshot();
    expect(requests).toHaveLength(firstWave);
    // After 5 s the next snapshot retries; failing again doubles the cooldown to 10 s.
    await vi.advanceTimersByTimeAsync(5_000);
    await snapshot();
    const secondWave = requests.length;
    expect(secondWave).toBeGreaterThan(firstWave);
    await vi.advanceTimersByTimeAsync(5_000);
    await snapshot();
    expect(requests).toHaveLength(secondWave);
    // Native Codex becoming ready ends the cooldown, so it is read at once.
    available = true;
    watch.officialReady();
    expect((await snapshot()).nodes).toHaveProperty("a.title", "a title");
    // A reply without the Thread is final: that Thread is not requested again.
    await snapshot();
    expect(requests.filter((id) => id === "gone")).toHaveLength(1);
  } finally {
    watch.close();
    vi.useRealTimers();
  }
});

it("keeps the current generation's read when a read from the retired generation fails", async () => {
  vi.useFakeTimers();
  const retired = Promise.withResolvers<JsonObject>();
  const current = Promise.withResolvers<JsonObject>();
  let requests = 0;
  const watch = new ThreadTreeWatch({
    codexHome: path.resolve("fixture-codex-home"),
    tree: {
      readWithDelegations: async () => ({ delegations: {}, parents: { official: "parent" } }),
    },
    repository: { listSummaries: async () => [] },
    events: new ClientChannelEvents(),
    externalOnly: true,
    localStatus: () => undefined,
    waiting: () => false,
    readOfficial: async (id) => {
      if (id !== "official") return {};
      requests += 1;
      // A third request would only be a retry; it gets no Thread, so it cannot hide a lost read.
      return requests === 1 ? retired.promise : requests === 2 ? current.promise : {};
    },
    send: async () => {},
    diagnose: (error) => {
      throw error;
    },
  });
  try {
    const first = watch.readSnapshot();
    await vi.advanceTimersByTimeAsync(200);
    await first;
    watch.resetOfficial();
    const second = watch.readSnapshot();
    await vi.advanceTimersByTimeAsync(200);
    await second;
    retired.reject(new Error("official connection closed"));
    await vi.advanceTimersByTimeAsync(0);
    current.resolve({
      result: { thread: { id: "official", name: "current title", status: { type: "idle" } } },
    });
    await vi.advanceTimersByTimeAsync(0);
    const latest = watch.readSnapshot();
    await vi.advanceTimersByTimeAsync(200);
    expect(threadTreeSnapshotSchema.parse(await latest).nodes).toHaveProperty(
      "official.title",
      "current title",
    );
  } finally {
    watch.close();
    vi.useRealTimers();
  }
});

it("notifies Web when a read started for a Desktop watch finishes after an on-demand reply", async () => {
  vi.useFakeTimers();
  const events = new ClientChannelEvents();
  const changes: string[] = [];
  const stopEvents = events.subscribe((event) => {
    if (event.type === "changed") changes.push(event.method);
  });
  const release = Promise.withResolvers<void>();
  const watch = new ThreadTreeWatch({
    codexHome: path.resolve("fixture-codex-home"),
    tree: { readWithDelegations: async () => ({ delegations: {}, parents: { child: "parent" } }) },
    repository: { listSummaries: async () => [] },
    events,
    localStatus: () => undefined,
    waiting: () => false,
    readOfficial: async (id) => {
      await release.promise;
      return { result: { thread: { id, name: `${id} title`, status: { type: "idle" } } } };
    },
    send: async () => {},
    diagnose: (error) => {
      throw error;
    },
  });
  try {
    // The Desktop watch starts the reads, and they outlast its reply budget.
    const watching = watch.handle({ id: 1, method: THREAD_TREE_WATCH_METHOD, params: {} });
    await vi.advanceTimersByTimeAsync(200);
    await watching;
    // Web's on-demand read finds them in flight and replies without their results.
    expect(threadTreeSnapshotSchema.parse(await watch.readSnapshot()).nodes).not.toHaveProperty(
      "child.title",
    );
    release.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(changes).toContain("codexhost/thread/tree/changed");
  } finally {
    stopEvents();
    watch.close();
    vi.useRealTimers();
  }
});

it("sends no new requests from any batch during a cooldown and keeps doubling it", async () => {
  vi.useFakeTimers();
  const requests: string[] = [];
  const failLater = Promise.withResolvers<void>();
  const succeedLater = Promise.withResolvers<void>();
  let parents: Record<string, string> = { a: "root" };
  const watch = new ThreadTreeWatch({
    codexHome: path.resolve("fixture-codex-home"),
    tree: { readWithDelegations: async () => ({ delegations: {}, parents }) },
    repository: { listSummaries: async () => [] },
    events: new ClientChannelEvents(),
    externalOnly: true,
    localStatus: () => undefined,
    waiting: () => false,
    readOfficial: async (id) => {
      requests.push(id);
      if (id === "x" || id === "y") {
        await succeedLater.promise;
        return { result: { thread: { id, name: `${id} title`, status: { type: "idle" } } } };
      }
      await failLater.promise;
      throw new Error("native Codex is unavailable");
    },
    send: async () => {},
    diagnose: (error) => {
      throw error;
    },
  });
  const snapshot = async () => {
    const pending = watch.readSnapshot();
    await vi.advanceTimersByTimeAsync(200);
    return threadTreeSnapshotSchema.parse(await pending);
  };
  try {
    // The first batch reads a and root; a second batch reads x and y, with z queued behind them.
    await snapshot();
    parents = { a: "root", x: "root", y: "root", z: "root" };
    await snapshot();
    expect([...requests].sort()).toEqual(["a", "root", "x", "y"]);
    // The first batch fails and starts a cooldown; the second batch's reads then succeed.
    failLater.resolve();
    await vi.advanceTimersByTimeAsync(0);
    succeedLater.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).not.toContain("z");
    // Those successes landed during the cooldown, so the next failure doubles it to 10 s.
    await vi.advanceTimersByTimeAsync(5_000);
    await snapshot();
    const afterRetry = requests.length;
    expect(afterRetry).toBeGreaterThan(4);
    await vi.advanceTimersByTimeAsync(5_000);
    await snapshot();
    expect(requests).toHaveLength(afterRetry);
  } finally {
    watch.close();
    vi.useRealTimers();
  }
});

it("sends nothing more from a batch whose request failed, even after the cooldown ends", async () => {
  vi.useFakeTimers();
  const requests: string[] = [];
  const slow = Promise.withResolvers<void>();
  const watch = new ThreadTreeWatch({
    codexHome: path.resolve("fixture-codex-home"),
    tree: {
      readWithDelegations: async () => ({
        delegations: {},
        parents: Object.fromEntries(["a", "b", "c", "d", "e"].map((id) => [id, "root"])),
      }),
    },
    repository: { listSummaries: async () => [] },
    events: new ClientChannelEvents(),
    externalOnly: true,
    localStatus: () => undefined,
    waiting: () => false,
    readOfficial: async (id) => {
      requests.push(id);
      if (id === "root" || id === "b" || id === "c") {
        await slow.promise;
        return { result: { thread: { id, name: `${id} title`, status: { type: "idle" } } } };
      }
      throw new Error("native Codex is unavailable");
    },
    send: async () => {},
    diagnose: (error) => {
      throw error;
    },
  });
  try {
    const pending = watch.readSnapshot();
    await vi.advanceTimersByTimeAsync(200);
    await pending;
    // a fails at once; root, b and c stay in flight, with d and e queued behind them.
    expect([...requests].sort()).toEqual(["a", "b", "c", "root"]);
    // The reads in flight succeed only after the 5 s cooldown has ended.
    await vi.advanceTimersByTimeAsync(6_000);
    slow.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).not.toContain("d");
    expect(requests).not.toContain("e");
  } finally {
    watch.close();
    vi.useRealTimers();
  }
});

it("keeps the cooldown when the official backend stops right after a failed request", async () => {
  vi.useFakeTimers();
  const requests: string[] = [];
  const watch = new ThreadTreeWatch({
    codexHome: path.resolve("fixture-codex-home"),
    tree: {
      readWithDelegations: async () => ({ delegations: {}, parents: { child: "parent" } }),
    },
    repository: { listSummaries: async () => [] },
    events: new ClientChannelEvents(),
    externalOnly: true,
    localStatus: () => undefined,
    waiting: () => false,
    readOfficial: async (id) => {
      requests.push(id);
      throw new Error("native Codex exited during startup");
    },
    send: async () => {},
    diagnose: (error) => {
      throw error;
    },
  });
  try {
    await watch.readSnapshot();
    const failedRequests = requests.length;
    expect(failedRequests).toBeGreaterThan(0);
    // The crashed process's teardown drops its caches but keeps the cooldown.
    watch.resetOfficial();
    await watch.readSnapshot();
    expect(requests).toHaveLength(failedRequests);
    // Only native Codex becoming ready ends the cooldown early.
    watch.officialReady();
    await watch.readSnapshot();
    expect(requests.length).toBeGreaterThan(failedRequests);
  } finally {
    watch.close();
    vi.useRealTimers();
  }
});

it("remaps attached external and official Side Chat delegations only for Desktop watch while preserving Web edges", async () => {
  const send = vi.fn<(message: JsonObject) => Promise<void>>(async () => {});
  const readOfficial = vi.fn(async (id: string) => {
    if (id === "official-side-chat") {
      return {
        result: {
          thread: {
            id,
            attachedToThreadId: "official-main",
            forkedFromId: "official-main",
            status: { type: "idle" },
          },
        },
      };
    }
    if (id === "official-main" || id === "official-plain-fork" || id === "codex-child") {
      return {
        result: {
          thread: {
            id,
            ...(id === "official-plain-fork" ? { forkedFromId: "official-main" } : {}),
            status: { type: "idle" },
          },
        },
      };
    }
    return { error: { code: -32600, message: `Thread not found: ${id}` } };
  });
  const watch = new ThreadTreeWatch({
    codexHome: path.resolve("fixture-codex-home"),
    tree: {
      readWithDelegations: async () => ({
        parents: {
          "codex-child": "ext-side-chat",
          grandchild: "codex-child",
          "deepseek-child": "official-side-chat",
          "plain-fork-child": "official-plain-fork",
          "orphan-child": "orphaned-side-chat",
        },
        delegations: {
          "codex-child": { createdAtMs: 100 },
          grandchild: { createdAtMs: 200 },
          "deepseek-child": { createdAtMs: 300 },
          "plain-fork-child": { createdAtMs: 400 },
          "orphan-child": { createdAtMs: 500 },
        },
      }),
    },
    repository: {
      listSummaries: async () => [
        {
          hostThreadId: hostThreadIdSchema.parse("ext-main"),
          harnessId: harnessIdSchema.parse("antigravity"),
          cwd: "/repo",
          ephemeral: false,
          historyMode: "paginated",
          createdAtMs: 10,
          updatedAtMs: 10,
          archived: false,
        },
        {
          hostThreadId: hostThreadIdSchema.parse("ext-side-chat"),
          harnessId: harnessIdSchema.parse("antigravity"),
          cwd: "/repo",
          attachedToThreadId: hostThreadIdSchema.parse("ext-main"),
          forkedFromId: hostThreadIdSchema.parse("ext-main"),
          ephemeral: false,
          historyMode: "paginated",
          createdAtMs: 20,
          updatedAtMs: 20,
          archived: false,
        },
        {
          hostThreadId: hostThreadIdSchema.parse("orphaned-side-chat"),
          harnessId: harnessIdSchema.parse("antigravity"),
          cwd: "/repo",
          attachedToThreadId: hostThreadIdSchema.parse("deleted-main"),
          ephemeral: false,
          historyMode: "paginated",
          createdAtMs: 25,
          updatedAtMs: 25,
          archived: false,
        },
        {
          hostThreadId: hostThreadIdSchema.parse("deepseek-child"),
          harnessId: harnessIdSchema.parse("deepseek"),
          cwd: "/repo",
          ephemeral: false,
          historyMode: "paginated",
          createdAtMs: 30,
          updatedAtMs: 30,
          archived: false,
        },
      ],
    },
    events: new ClientChannelEvents(),
    localStatus: (id) => (id === "ext-main" || id === "deepseek-child" ? "idle" : undefined),
    waiting: () => false,
    readOfficial,
    send,
    diagnose: () => {},
  });

  try {
    watch.officialReady();
    await watch.handle({ id: 1, method: THREAD_TREE_WATCH_METHOD, params: {} });

    const reply = send.mock.calls.find(([message]) => message.id === 1)?.[0];
    const result = threadTreeWatchResultSchema.parse(reply?.result);
    expect(result.snapshot.parents).toEqual({
      "codex-child": "ext-main",
      grandchild: "codex-child",
      "deepseek-child": "official-main",
      "plain-fork-child": "official-plain-fork",
    });
    expect(result.snapshot.delegations).toEqual({
      "codex-child": { createdAtMs: 100 },
      grandchild: { createdAtMs: 200 },
      "deepseek-child": { createdAtMs: 300 },
      "plain-fork-child": { createdAtMs: 400 },
    });
    expect(Object.keys(result.snapshot.nodes)).not.toContain("ext-side-chat");
    expect(Object.keys(result.snapshot.nodes)).not.toContain("official-side-chat");
    expect(Object.keys(result.snapshot.nodes)).not.toContain("orphaned-side-chat");

    // Bounded 1-hop read confirms official-main once for official-side-chat; official-plain-fork does not trigger extra side-chat lookups.
    expect(readOfficial).toHaveBeenCalledWith("official-main");
    expect(readOfficial).toHaveBeenCalledWith("official-side-chat");

    // Web (on-demand readSnapshot) retains the true attachment + delegation topology untouched.
    const webSnapshot = threadTreeSnapshotSchema.parse(await watch.readSnapshot());
    expect(webSnapshot.parents).toEqual({
      "codex-child": "ext-side-chat",
      grandchild: "codex-child",
      "deepseek-child": "official-side-chat",
      "plain-fork-child": "official-plain-fork",
      "orphan-child": "orphaned-side-chat",
    });
    expect(webSnapshot.delegations).toHaveProperty("orphan-child", { createdAtMs: 500 });
  } finally {
    watch.close();
  }
});

it("drops Desktop parent edges when attached Side Chats form a cycle or lack a confirmed source", async () => {
  const send = vi.fn<(message: JsonObject) => Promise<void>>(async () => {});
  const watch = new ThreadTreeWatch({
    codexHome: path.resolve("fixture-codex-home"),
    tree: {
      readWithDelegations: async () => ({
        parents: {
          "cyclic-child": "cycle-a",
          "missing-source-child": "missing-source-side-chat",
        },
        delegations: {
          "cyclic-child": { createdAtMs: 10 },
          "missing-source-child": { createdAtMs: 20 },
        },
      }),
    },
    repository: {
      listSummaries: async () => [
        {
          hostThreadId: hostThreadIdSchema.parse("cycle-a"),
          harnessId: harnessIdSchema.parse("antigravity"),
          cwd: "/repo",
          attachedToThreadId: hostThreadIdSchema.parse("cycle-b"),
          ephemeral: false,
          historyMode: "paginated",
          createdAtMs: 1,
          updatedAtMs: 1,
          archived: false,
        },
        {
          hostThreadId: hostThreadIdSchema.parse("cycle-b"),
          harnessId: harnessIdSchema.parse("antigravity"),
          cwd: "/repo",
          attachedToThreadId: hostThreadIdSchema.parse("cycle-a"),
          ephemeral: false,
          historyMode: "paginated",
          createdAtMs: 2,
          updatedAtMs: 2,
          archived: false,
        },
        {
          hostThreadId: hostThreadIdSchema.parse("missing-source-side-chat"),
          harnessId: harnessIdSchema.parse("antigravity"),
          cwd: "/repo",
          attachedToThreadId: hostThreadIdSchema.parse("never-existed"),
          ephemeral: false,
          historyMode: "paginated",
          createdAtMs: 3,
          updatedAtMs: 3,
          archived: false,
        },
      ],
    },
    events: new ClientChannelEvents(),
    localStatus: () => undefined,
    waiting: () => false,
    readOfficial: async (id) => {
      throw new Error(`Unavailable official thread ${id}`);
    },
    send,
    diagnose: () => {},
  });

  try {
    await watch.handle({ id: 2, method: THREAD_TREE_WATCH_METHOD, params: {} });
    const reply = send.mock.calls.find(([message]) => message.id === 2)?.[0];
    const result = threadTreeWatchResultSchema.parse(reply?.result);
    expect(result.snapshot.parents).toEqual({});
    expect(result.snapshot.delegations).toBeUndefined();
    expect(Object.keys(result.snapshot.nodes)).toEqual([]);
  } finally {
    watch.close();
  }
});

it("preserves deep un-remapped delegation chains while guarding remapped self-loops", () => {
  const parents: Record<string, string> = {};
  const delegations: Record<string, { createdAtMs: number }> = {};
  for (let depth = 1; depth <= 20; depth += 1) {
    const child = `hop-${depth}`;
    parents[child] = `hop-${depth - 1}`;
    delegations[child] = { createdAtMs: depth };
  }
  parents["self-loop-target"] = "loop-side-chat";
  delegations["self-loop-target"] = { createdAtMs: 99 };
  parents["incoming-child"] = "loop-side-chat";
  delegations["incoming-child"] = { createdAtMs: 100 };

  const projected = projectDesktopTreeEdges({
    parents,
    delegations,
    external: new Map([
      [
        "loop-side-chat",
        {
          attachedToThreadId: hostThreadIdSchema.parse("self-loop-target"),
        },
      ],
    ]),
    official: new Map([["self-loop-target", {}]]),
    read: new Set(),
  });

  expect(projected.parents["hop-20"]).toBe("hop-19");
  expect(Object.keys(projected.parents)).toHaveLength(21);
  expect(projected.delegations["hop-20"]).toEqual({ createdAtMs: 20 });
  expect(projected.parents["self-loop-target"]).toBeUndefined();
  expect(projected.delegations["self-loop-target"]).toBeUndefined();
  expect(projected.parents["incoming-child"]).toBe("self-loop-target");
  expect(projected.delegations["incoming-child"]).toEqual({ createdAtMs: 100 });
});

it("does not confirm an official Side Chat source from a shared placeholder", async () => {
  const owner = threadTreeSnapshotSchema.parse({
    revision: 1,
    parents: { unrelated: "main" },
    nodes: {
      main: { harnessId: "codex", status: "unknown", archived: false },
      unrelated: { harnessId: "codex", status: "unknown", archived: false },
    },
    truncated: false,
  });
  const shared = new SharedThreadBridge({
    connect: async () => ({
      request: async (method) =>
        method === THREAD_TREE_WATCH_METHOD
          ? { result: { subscriptionId: "owner-watch", snapshot: owner } }
          : { result: {} },
      respond: async () => {},
      subscribe: () => () => {},
      closed: new Promise<void>(() => {}),
      close: () => {},
    }),
    diagnose: (error) => {
      throw error;
    },
  });
  const send = vi.fn<(message: JsonObject) => Promise<void>>(async () => {});
  const watch = new ThreadTreeWatch({
    codexHome: path.resolve("fixture-codex-home"),
    tree: {
      readWithDelegations: async () => ({
        parents: { child: "side", unrelated: "main" },
        delegations: {},
      }),
    },
    repository: { listSummaries: async () => [] },
    events: new ClientChannelEvents(),
    shared,
    localStatus: () => undefined,
    waiting: () => false,
    readOfficial: async (id) => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      return id === "side"
        ? { result: { thread: { id, attachedToThreadId: "main" } } }
        : { error: { code: -32600, message: "Thread not found" } };
    },
    send,
    diagnose: (error: unknown) => {
      throw error;
    },
  });
  try {
    await watch.handle({ id: 1, method: THREAD_TREE_WATCH_METHOD, params: {} });
    const { snapshot } = threadTreeWatchResultSchema.parse(send.mock.lastCall?.[0].result);
    expect(snapshot.parents).toEqual({ unrelated: "main" });
  } finally {
    watch.close();
    shared.close();
  }
});

it.each(["timeout", "RPC error", "unwatch", "batch limit", "busy slots"])(
  "handles unresolved Side Chat sources across Desktop watch scans (%s)",
  async (scenario) => {
    vi.useFakeTimers();
    const send = vi.fn<(message: JsonObject) => Promise<void>>(async () => {});
    const events = new ClientChannelEvents();
    const releaseSlots = Promise.withResolvers<void>();
    const missing = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`missing-${i}`, "missing-root"]));
    const side = { child: "side" };
    let parents: Record<string, string> = {};
    let available = false;
    const readOfficial = vi.fn(async (id: string): Promise<JsonObject> => {
      if (id === "side") return { result: { thread: { id, attachedToThreadId: "main" } } };
      if (id === "main") {
        if (!available && scenario === "RPC error") {
          return { error: { code: -32603, message: "Internal error" } };
        }
        if (!available) throw new Error("Official thread/read timed out");
        return { result: { thread: { id, status: { type: "notLoaded" } } } };
      }
      if (scenario === "busy slots" && id.startsWith("missing-")) await releaseSlots.promise;
      return { error: { code: -32600, message: "Thread not found" } };
    });
    const watch = new ThreadTreeWatch({
      codexHome: path.resolve("fixture-codex-home"),
      tree: { readWithDelegations: async () => ({ delegations: {}, parents }) },
      repository: { listSummaries: async () => [] },
      events,
      localStatus: () => undefined,
      waiting: () => false,
      readOfficial,
      send,
      diagnose: (error: unknown) => {
        throw error;
      },
    });
    const treeChanged = () => events.changed("child", "codexhost/thread/tree/changed");
    try {
      await watch.handle({ id: 1, method: THREAD_TREE_WATCH_METHOD, params: {} });
      const { subscriptionId } = threadTreeWatchResultSchema.parse(send.mock.lastCall?.[0].result);
      if (scenario === "busy slots") {
        parents = missing(3);
        treeChanged();
        await vi.advanceTimersByTimeAsync(250);
      }
      parents = { ...parents, ...(scenario === "batch limit" ? missing(31) : {}), ...side };
      treeChanged();
      if (scenario === "timeout" || scenario === "RPC error" || scenario === "unwatch") {
        await vi.advanceTimersByTimeAsync(750);
        expect(readOfficial).toHaveBeenCalledWith("main");
        readOfficial.mockClear();
        if (scenario === "unwatch") watch.release(subscriptionId);
      } else if (scenario === "busy slots") {
        await vi.advanceTimersByTimeAsync(250);
        expect(readOfficial).not.toHaveBeenCalledWith("side");
        releaseSlots.resolve();
      }
      available = true;
      await vi.advanceTimersByTimeAsync(4_000);
      if (scenario === "RPC error") expect(readOfficial).not.toHaveBeenCalledWith("main");
      await vi.advanceTimersByTimeAsync(2_000);
      if (scenario === "unwatch") {
        expect(readOfficial).not.toHaveBeenCalled();
      } else {
        const { snapshot } = threadTreeWatchResultSchema.parse(send.mock.lastCall?.[0].params);
        expect(snapshot.parents.child).toBe("main");
        expect(snapshot.nodes.main?.status).toBe("unknown");
      }
    } finally {
      releaseSlots.resolve();
      watch.close();
      vi.useRealTimers();
    }
  },
);
