import { describe, expect, it } from "vitest";
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  archiveParentWithChildren,
  buildArchiveChildrenRequest,
  partialArchiveFailedIds,
} from "../src/client/session-actions/archive-subtree.ts";
import { unloadedArchiveDescendantCount } from "../src/client/thread-tree-catalog.ts";

const sid = (value: string): SessionId => value as SessionId;

function makeSession(
  id: string,
  options: {
    parent?: string | null;
    forkParent?: string | null;
    descendantCount?: number;
    archiveCount?: number;
    running?: boolean;
  } = {},
): SessionSummary {
  return {
    id: sid(id),
    title: id,
    displayTitle: id,
    running: options.running ?? false,
    blank: false,
    retainedBy: {},
    updatedAt: 1,
    projectionValues: {
      threadTreeParent: options.parent ?? null,
      ...(options.archiveCount !== undefined
        ? { threadTreeArchiveDescendantCount: options.archiveCount }
        : {}),
      ...(options.forkParent !== undefined ? { archiveForkParent: options.forkParent } : {}),
      ...(options.descendantCount !== undefined
        ? { threadTreeDescendantCount: options.descendantCount }
        : {}),
    },
  };
}

function makeList(rows: readonly SessionSummary[]): SessionListState {
  return {
    ids: rows.map((row) => row.id),
    phase: "ready",
    projectionsBySession: {},
    byId: Object.fromEntries(rows.map((row) => [row.id, row])),
  };
}

function makePartialArchiveError(failedSessionIds: readonly string[]): Error {
  const error = new Error(
    "workspace session archive failed: session/archive-partial: Some Threads could not be archived or restored.",
  ) as Error & {
    rpcError: { code: string; message: string; details: { failedSessionIds: readonly string[] } };
  };
  error.name = "WorkspaceArchiveError";
  error.rpcError = {
    code: "session/archive-partial",
    message: "Some Threads could not be archived or restored.",
    details: { failedSessionIds },
  };
  return error;
}

describe("parent session subtree archiving", () => {
  it("counts unloaded delegation descendants even when none are in the sidebar cache", () => {
    const parent = makeSession("parent", { descendantCount: 0, archiveCount: 4 });
    const list = makeList([parent]);
    expect(unloadedArchiveDescendantCount(list, sid("parent"), new Set())).toBe(4);
    const request = buildArchiveChildrenRequest(list, sid("parent"), new Set());
    expect(request).toEqual({
      sessionId: sid("parent"),
      title: "parent",
      children: [],
      unloadedCount: 4,
    });
  });

  it("combines loaded delegated children, loaded forks, and unloaded server descendants accurately", () => {
    const list = makeList([
      makeSession("parent", { descendantCount: 88 }),
      makeSession("loaded-child-1", { parent: "parent" }),
      makeSession("loaded-child-2", { parent: "parent" }),
      makeSession("loaded-archived", { parent: "parent" }),
      makeSession("loaded-fork", { parent: null, forkParent: "parent" }),
    ]);
    const archived = new Set<SessionId>([sid("loaded-archived")]);
    expect(unloadedArchiveDescendantCount(list, sid("parent"), archived)).toBe(86);
    const request = buildArchiveChildrenRequest(list, sid("parent"), archived);
    expect(request?.sessionId).toBe(sid("parent"));
    expect(request?.title).toBe("parent");
    expect(request?.unloadedCount).toBe(86);
    expect(request?.children.map((child) => child.id).sort((a, b) => a.localeCompare(b))).toEqual([
      sid("loaded-child-1"),
      sid("loaded-child-2"),
      sid("loaded-fork"),
    ]);
  });

  it("returns null when a session has neither loaded nor unloaded descendants", () => {
    const list = makeList([makeSession("solo", { descendantCount: 0 })]);
    expect(buildArchiveChildrenRequest(list, sid("solo"), new Set())).toBeNull();
  });

  it("delegates full tree archive to the server when includeChildren is true even with no loaded children", async () => {
    const calls: Array<{
      id: SessionId;
      options: { readonly stopActivity?: boolean; readonly scope?: "single" | "tree" } | undefined;
    }> = [];
    let archived: SessionId[] = [];
    const outcome = await archiveParentWithChildren(
      {
        archiveSession: async (id, options) => {
          calls.push({ id, options });
          archived = [sid("parent"), sid("unloaded-1"), sid("unloaded-2")];
        },
        archivedSessionIds: () => archived,
        sessionList: () => makeList([makeSession("parent", { descendantCount: 2 })]),
      },
      sid("parent"),
      [],
      { includeChildren: true, stopActivity: true },
    );

    expect(calls).toEqual([{ id: sid("parent"), options: { stopActivity: true, scope: "tree" } }]);
    expect(outcome).toEqual({ archived: true, failedChildren: 0 });
  });

  it("archives only the parent when includeChildren is false", async () => {
    const calls: Array<{
      id: SessionId;
      options: { readonly stopActivity?: boolean; readonly scope?: "single" | "tree" } | undefined;
    }> = [];
    const outcome = await archiveParentWithChildren(
      {
        archiveSession: async (id, options) => {
          calls.push({ id, options });
        },
        archivedSessionIds: () => [sid("parent")],
        sessionList: () => makeList([makeSession("parent", { descendantCount: 5 })]),
      },
      sid("parent"),
      [],
      { includeChildren: false },
    );

    expect(calls).toEqual([{ id: sid("parent"), options: { stopActivity: false } }]);
    expect(outcome).toEqual({ archived: true, failedChildren: 0 });
  });

  it("reports server partial failures without double-counting and still archives remaining loaded forks", async () => {
    const calls: Array<{
      id: SessionId;
      options: { readonly stopActivity?: boolean; readonly scope?: "single" | "tree" } | undefined;
    }> = [];
    const archived = new Set<SessionId>();
    const partialError = makePartialArchiveError(["running-child"]);

    expect(partialArchiveFailedIds(partialError)).toEqual(["running-child"]);
    expect(partialArchiveFailedIds(new Error("other"))).toBeUndefined();

    const outcome = await archiveParentWithChildren(
      {
        archiveSession: async (id, options) => {
          calls.push({ id, options });
          if (id === sid("parent")) {
            archived.add(sid("parent"));
            archived.add(sid("loaded-delegated"));
            throw partialError;
          }
          archived.add(id);
        },
        archivedSessionIds: () => [...archived],
        sessionList: () =>
          makeList([
            makeSession("parent", { descendantCount: 3 }),
            makeSession("loaded-delegated", { parent: "parent" }),
            makeSession("running-child", { parent: "parent", running: true }),
            makeSession("loaded-fork", { parent: null, forkParent: "parent" }),
          ]),
      },
      sid("parent"),
      [sid("loaded-delegated"), sid("running-child"), sid("loaded-fork")],
      { includeChildren: true },
    );

    expect(calls).toEqual([
      { id: sid("parent"), options: { stopActivity: false, scope: "tree" } },
      { id: sid("loaded-fork"), options: undefined },
    ]);
    expect(outcome).toEqual({ archived: true, failedChildren: 1 });
    expect([...archived]).toEqual([sid("parent"), sid("loaded-delegated"), sid("loaded-fork")]);
  });
});
