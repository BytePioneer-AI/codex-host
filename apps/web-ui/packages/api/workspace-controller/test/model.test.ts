import { describe, expect, it, vi } from "vitest";
import { ClientWorkspaceModel, type WorkspaceRemote } from "../src/client/model.ts";
import type { WorkspaceArchiveSessionRequest, WorkspaceId, WorkspaceView } from "../src/types.ts";

// The browser export is a loader bundle. Load the same Gateway source in Node.
vi.mock("@deepseek-ai/dsh-api-gateway/client", () => import("../../gateway/src/client/index.ts"));

function makeWorkspace(input: {
  id: string;
  title?: string;
  path?: string;
  remote?: WorkspaceView["remote"];
}): WorkspaceView {
  return {
    workspaceId: input.id as WorkspaceId,
    title: input.title ?? input.id,
    path: input.path ?? `/work/${input.id}`,
    sessionIds: [],
    createdAt: "1970-01-01T00:00:00.000Z",
    updatedAt: "1970-01-01T00:00:00.000Z",
    ...(input.remote ? { remote: input.remote } : {}),
  };
}

function createRemoteStub(overrides: Partial<WorkspaceRemote> = {}): WorkspaceRemote {
  return {
    delete: async () => ({ ok: true, value: { deleted: true } }),
    ...overrides,
  } as unknown as WorkspaceRemote;
}

describe("ClientWorkspaceModel removedIds lifecycle", () => {
  it("restores deterministic remote workspaces after server-pushed remove via upsert and baseline", () => {
    const model = new ClientWorkspaceModel(createRemoteStub());
    const remoteWs = makeWorkspace({
      id: "remote-workspace:W2hvbWUsIHByb2oxXQ",
      title: "proj1",
      remote: { hostId: "remote-peer:home", displayName: "home", state: "connected" },
    });

    model.replaceBaseline({
      items: [remoteWs],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    });
    expect(model.getSnapshot().items.map((item) => item.workspaceId)).toEqual([
      remoteWs.workspaceId,
    ]);

    model.removeView(remoteWs.workspaceId);
    expect(model.getSnapshot().items).toEqual([]);

    model.upsertView(remoteWs);
    expect(model.getSnapshot().items.map((item) => item.workspaceId)).toEqual([
      remoteWs.workspaceId,
    ]);

    model.removeView(remoteWs.workspaceId);
    expect(model.getSnapshot().items).toEqual([]);

    model.replaceBaseline({
      items: [remoteWs],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    });
    expect(model.getSnapshot().items.map((item) => item.workspaceId)).toEqual([
      remoteWs.workspaceId,
    ]);
  });

  it("keeps locally deleted workspaces suppressed against delayed upserts and baselines", async () => {
    const model = new ClientWorkspaceModel(createRemoteStub());
    const localWs = makeWorkspace({ id: "ws-local-1", title: "local" });

    model.replaceBaseline({
      items: [localWs],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    });

    const result = await model.delete(localWs.workspaceId);
    expect(result.ok).toBe(true);
    expect(model.getSnapshot().items).toEqual([]);

    model.upsertView(localWs);
    expect(model.getSnapshot().items).toEqual([]);

    model.replaceBaseline({
      items: [localWs],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    });
    expect(model.getSnapshot().items).toEqual([]);
  });
});

describe("ClientWorkspaceModel mixed local+remote insertBefore", () => {
  it("optimistically reorders mixed workspaces without bounce on stream replay and rolls back on failure", async () => {
    const remoteA = makeWorkspace({
      id: "remote-workspace:a",
      title: "remote-a",
      remote: { hostId: "remote-peer:a", displayName: "a", state: "connected" },
    });
    const remoteB = makeWorkspace({
      id: "remote-workspace:b",
      title: "remote-b",
      remote: { hostId: "remote-peer:b", displayName: "b", state: "connected" },
    });
    const local1 = makeWorkspace({ id: "local-1", title: "local-1" });
    const local2 = makeWorkspace({ id: "local-2", title: "local-2" });

    let resolveRpc!: (
      value:
        | { ok: true; value: { workspaceIds: WorkspaceId[] } }
        | { ok: false; error: { code: string; message: string } },
    ) => void;
    const insertBeforeMock = vi.fn(
      () =>
        new Promise<
          | { ok: true; value: { workspaceIds: WorkspaceId[] } }
          | { ok: false; error: { code: string; message: string } }
        >((resolve) => {
          resolveRpc = resolve;
        }),
    );
    const model = new ClientWorkspaceModel(
      createRemoteStub({
        insertBefore: insertBeforeMock as unknown as WorkspaceRemote["insertBefore"],
      }),
    );
    model.replaceBaseline({
      items: [remoteA, remoteB, local1, local2],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    });

    // Drag local1 before remoteA -> optimistic order updates immediately.
    const pending = model.insertBefore(local1.workspaceId, remoteA.workspaceId);
    expect(model.getSnapshot().items.map((w) => w.workspaceId)).toEqual([
      local1.workspaceId,
      remoteA.workspaceId,
      remoteB.workspaceId,
      local2.workspaceId,
    ]);

    // Stream order frame arrives before unary RPC reply with identical mixed order -> no bounce.
    const expectedOrder = [
      local1.workspaceId,
      remoteA.workspaceId,
      remoteB.workspaceId,
      local2.workspaceId,
    ];
    model.replaceOrder(expectedOrder);
    resolveRpc({ ok: true, value: { workspaceIds: expectedOrder } });
    await pending;
    expect(model.getSnapshot().items.map((w) => w.workspaceId)).toEqual(expectedOrder);

    // Failed reorder rolls back cleanly to last committed mixed order.
    const failing = model.insertBefore(remoteB.workspaceId, local1.workspaceId);
    expect(model.getSnapshot().items.map((w) => w.workspaceId)).toEqual([
      remoteB.workspaceId,
      local1.workspaceId,
      remoteA.workspaceId,
      local2.workspaceId,
    ]);
    resolveRpc({ ok: false, error: { code: "workspace/not-found", message: "boom" } });
    await failing;
    expect(model.getSnapshot().items.map((w) => w.workspaceId)).toEqual(expectedOrder);
  });
});

describe("ClientWorkspaceModel pinnedWorkspaceIds", () => {
  it("hydrates from baseline, updates via setWorkspacePinned and stream, and suppresses stale unary echoes", async () => {
    const atlas = makeWorkspace({ id: "codex-project:atlas", title: "Atlas" });
    const boreal = makeWorkspace({ id: "codex-project:boreal", title: "Boreal" });
    let resolveRpc!: (value: { ok: true; value: { pinnedWorkspaceIds: WorkspaceId[] } }) => void;
    const setWorkspacePinnedMock = vi.fn(
      () =>
        new Promise<{ ok: true; value: { pinnedWorkspaceIds: WorkspaceId[] } }>((resolve) => {
          resolveRpc = resolve;
        }),
    );
    const model = new ClientWorkspaceModel(
      createRemoteStub({
        setWorkspacePinned:
          setWorkspacePinnedMock as unknown as WorkspaceRemote["setWorkspacePinned"],
      }),
    );
    model.replaceBaseline({
      items: [atlas, boreal],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      pinnedWorkspaceIds: [atlas.workspaceId],
    });
    expect(model.getSnapshot().pinnedWorkspaceIds).toEqual([atlas.workspaceId]);

    const pending = model.setWorkspacePinned({ workspaceId: boreal.workspaceId, pinned: true });
    // Stream push arrives before unary reply -> unary reply must not clobber newer stream state.
    model.replacePinnedWorkspaces([boreal.workspaceId]);
    resolveRpc({
      ok: true,
      value: { pinnedWorkspaceIds: [boreal.workspaceId, atlas.workspaceId] },
    });
    await pending;
    expect(model.getSnapshot().pinnedWorkspaceIds).toEqual([boreal.workspaceId]);

    // Removing a workspace strips it from pinnedWorkspaceIds immediately.
    model.removeView(boreal.workspaceId);
    expect(model.getSnapshot().pinnedWorkspaceIds).toEqual([]);
  });
});

describe("ClientWorkspaceModel archiveSession scope", () => {
  const root = "root" as WorkspaceArchiveSessionRequest["sessionId"];
  const child = "child" as WorkspaceArchiveSessionRequest["sessionId"];

  it("sends tree scope and merges confirmed descendants while dropping their pins", async () => {
    let resolveRpc!: (value: { ok: true; value: { archivedSessionIds: string[] } }) => void;
    const archiveSessionMock = vi.fn(
      () =>
        new Promise<{ ok: true; value: { archivedSessionIds: string[] } }>((resolve) => {
          resolveRpc = resolve;
        }),
    );
    const model = new ClientWorkspaceModel(
      createRemoteStub({
        archiveSession: archiveSessionMock as unknown as WorkspaceRemote["archiveSession"],
      }),
    );
    model.replaceBaseline({
      items: [],
      archivedSessionIds: [],
      pinnedSessionIds: [child],
    });

    const pending = model.archiveSession(root, { scope: "tree" });
    await Promise.resolve();
    expect(archiveSessionMock).toHaveBeenCalledWith({ sessionId: "root", scope: "tree" });
    expect(model.getSnapshot().archivedSessionIds).toEqual(["root"]);

    resolveRpc({ ok: true, value: { archivedSessionIds: ["root", "child"] } });
    await pending;
    expect(model.getSnapshot().archivedSessionIds).toEqual(["root", "child"]);
    expect(model.getSnapshot().pinnedSessionIds).toEqual([]);
  });

  it("merges confirmed tree descendants when a restored root is omitted from the response", async () => {
    let resolveRpc!: (value: { ok: true; value: { archivedSessionIds: string[] } }) => void;
    const archiveSessionMock = vi.fn(
      () =>
        new Promise<{ ok: true; value: { archivedSessionIds: string[] } }>((resolve) => {
          resolveRpc = resolve;
        }),
    );
    const model = new ClientWorkspaceModel(
      createRemoteStub({
        archiveSession: archiveSessionMock as unknown as WorkspaceRemote["archiveSession"],
      }),
    );
    model.replaceBaseline({
      items: [],
      archivedSessionIds: [],
      pinnedSessionIds: [child],
    });

    const pending = model.archiveSession(root, { scope: "tree" });
    await Promise.resolve();
    expect(model.getSnapshot().archivedSessionIds).toEqual(["root"]);

    resolveRpc({ ok: true, value: { archivedSessionIds: ["child"] } });
    await pending;
    expect(model.getSnapshot().archivedSessionIds).toEqual(["child"]);
    expect(model.getSnapshot().pinnedSessionIds).toEqual([]);
  });

  it("defaults to single scope and applies only the requested Session", async () => {
    const archiveSessionMock = vi.fn(async () => ({
      ok: true as const,
      value: { archivedSessionIds: ["root", "child"] },
    }));
    const model = new ClientWorkspaceModel(
      createRemoteStub({
        archiveSession: archiveSessionMock as unknown as WorkspaceRemote["archiveSession"],
      }),
    );
    model.replaceBaseline({ items: [], archivedSessionIds: [], pinnedSessionIds: [] });

    await model.archiveSession(root);
    expect(archiveSessionMock).toHaveBeenCalledWith({ sessionId: "root", scope: "single" });
    expect(model.getSnapshot().archivedSessionIds).toEqual(["root"]);
  });

  it("runs a tree archive after an in-flight single archive settles", async () => {
    const resolvers: Array<(value: { ok: true; value: { archivedSessionIds: string[] } }) => void> =
      [];
    const archiveSessionMock = vi.fn(
      () =>
        new Promise<{ ok: true; value: { archivedSessionIds: string[] } }>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const model = new ClientWorkspaceModel(
      createRemoteStub({
        archiveSession: archiveSessionMock as unknown as WorkspaceRemote["archiveSession"],
      }),
    );
    model.replaceBaseline({ items: [], archivedSessionIds: [], pinnedSessionIds: [child] });

    const single = model.archiveSession(root);
    await Promise.resolve();
    expect(archiveSessionMock).toHaveBeenCalledTimes(1);
    expect(archiveSessionMock).toHaveBeenCalledWith({ sessionId: "root", scope: "single" });

    const tree = model.archiveSession(root, { scope: "tree" });
    await Promise.resolve();
    expect(archiveSessionMock).toHaveBeenCalledTimes(1);

    resolvers[0]?.({ ok: true, value: { archivedSessionIds: ["root"] } });
    expect(await single).toEqual({ ok: true, value: { archivedSessionIds: ["root"] } });
    await vi.waitFor(() => expect(archiveSessionMock).toHaveBeenCalledTimes(2));
    expect(archiveSessionMock).toHaveBeenLastCalledWith({ sessionId: "root", scope: "tree" });

    resolvers[1]?.({ ok: true, value: { archivedSessionIds: ["root", "child"] } });
    expect(await tree).toEqual({
      ok: true,
      value: { archivedSessionIds: ["root", "child"] },
    });
    expect(model.getSnapshot().archivedSessionIds).toEqual(["root", "child"]);
    expect(model.getSnapshot().pinnedSessionIds).toEqual([]);
  });

  it("merges the full tree response after a pushed root marks the request observed", async () => {
    let resolveRpc!: (value: { ok: true; value: { archivedSessionIds: string[] } }) => void;
    const archiveSessionMock = vi.fn(
      () =>
        new Promise<{ ok: true; value: { archivedSessionIds: string[] } }>((resolve) => {
          resolveRpc = resolve;
        }),
    );
    const model = new ClientWorkspaceModel(
      createRemoteStub({
        archiveSession: archiveSessionMock as unknown as WorkspaceRemote["archiveSession"],
      }),
    );
    model.replaceBaseline({ items: [], archivedSessionIds: [], pinnedSessionIds: [child] });

    const pending = model.archiveSession(root, { scope: "tree" });
    await Promise.resolve();
    model.replaceArchived([root]);
    expect(model.getSnapshot().archivedSessionIds).toEqual(["root"]);

    resolveRpc({ ok: true, value: { archivedSessionIds: ["root", "child"] } });
    await pending;
    expect(model.getSnapshot().archivedSessionIds).toEqual(["root", "child"]);
    expect(model.getSnapshot().pinnedSessionIds).toEqual([]);
  });

  it("keeps a restored root out of a tree response that predates the restore", async () => {
    let resolveRpc!: (value: { ok: true; value: { archivedSessionIds: string[] } }) => void;
    const archiveSessionMock = vi.fn(
      () =>
        new Promise<{ ok: true; value: { archivedSessionIds: string[] } }>((resolve) => {
          resolveRpc = resolve;
        }),
    );
    const model = new ClientWorkspaceModel(
      createRemoteStub({
        archiveSession: archiveSessionMock as unknown as WorkspaceRemote["archiveSession"],
      }),
    );
    model.replaceBaseline({ items: [], archivedSessionIds: [], pinnedSessionIds: [] });

    const pending = model.archiveSession(root, { scope: "tree" });
    await Promise.resolve();
    model.replaceArchived([root]);
    model.replaceArchived([]);

    resolveRpc({ ok: true, value: { archivedSessionIds: ["root", "child"] } });
    await pending;
    expect(model.getSnapshot().archivedSessionIds).toEqual(["child"]);
  });

  it("drops a locally archived root omitted from a tree response", async () => {
    let resolveRpc!: (value: { ok: true; value: { archivedSessionIds: string[] } }) => void;
    const archiveSessionMock = vi.fn(
      () =>
        new Promise<{ ok: true; value: { archivedSessionIds: string[] } }>((resolve) => {
          resolveRpc = resolve;
        }),
    );
    const model = new ClientWorkspaceModel(
      createRemoteStub({
        archiveSession: archiveSessionMock as unknown as WorkspaceRemote["archiveSession"],
      }),
    );
    model.replaceBaseline({ items: [], archivedSessionIds: [root], pinnedSessionIds: [] });

    const pending = model.archiveSession(root, { scope: "tree" });
    await Promise.resolve();
    expect(model.getSnapshot().archivedSessionIds).toEqual(["root"]);

    resolveRpc({ ok: true, value: { archivedSessionIds: ["child"] } });
    await pending;
    expect(model.getSnapshot().archivedSessionIds).toEqual(["child"]);
  });

  it("clears a locally archived root when a tree response confirms no archives", async () => {
    let resolveRpc!: (value: { ok: true; value: { archivedSessionIds: string[] } }) => void;
    const archiveSessionMock = vi.fn(
      () =>
        new Promise<{ ok: true; value: { archivedSessionIds: string[] } }>((resolve) => {
          resolveRpc = resolve;
        }),
    );
    const model = new ClientWorkspaceModel(
      createRemoteStub({
        archiveSession: archiveSessionMock as unknown as WorkspaceRemote["archiveSession"],
      }),
    );
    model.replaceBaseline({ items: [], archivedSessionIds: [root], pinnedSessionIds: [] });

    const pending = model.archiveSession(root, { scope: "tree" });
    await Promise.resolve();

    resolveRpc({ ok: true, value: { archivedSessionIds: [] } });
    await pending;
    expect(model.getSnapshot().archivedSessionIds).toEqual([]);
  });

  it("keeps a root re-archived by a push when the tree response omits it", async () => {
    let resolveRpc!: (value: { ok: true; value: { archivedSessionIds: string[] } }) => void;
    const archiveSessionMock = vi.fn(
      () =>
        new Promise<{ ok: true; value: { archivedSessionIds: string[] } }>((resolve) => {
          resolveRpc = resolve;
        }),
    );
    const model = new ClientWorkspaceModel(
      createRemoteStub({
        archiveSession: archiveSessionMock as unknown as WorkspaceRemote["archiveSession"],
      }),
    );
    model.replaceBaseline({ items: [], archivedSessionIds: [], pinnedSessionIds: [] });

    const pending = model.archiveSession(root, { scope: "tree" });
    await Promise.resolve();
    model.replaceArchived([root]);

    resolveRpc({ ok: true, value: { archivedSessionIds: ["child"] } });
    await pending;
    expect(model.getSnapshot().archivedSessionIds).toEqual(["root", "child"]);
  });

  it("does not re-archive a descendant restored while a tree archive is in flight", async () => {
    let resolveRpc!: (value: { ok: true; value: { archivedSessionIds: string[] } }) => void;
    const archiveSessionMock = vi.fn(
      () =>
        new Promise<{ ok: true; value: { archivedSessionIds: string[] } }>((resolve) => {
          resolveRpc = resolve;
        }),
    );
    const unarchiveSessionMock = vi.fn(async () => ({
      ok: true as const,
      value: { archivedSessionIds: [] },
    }));
    const model = new ClientWorkspaceModel(
      createRemoteStub({
        archiveSession: archiveSessionMock as unknown as WorkspaceRemote["archiveSession"],
        unarchiveSession: unarchiveSessionMock as unknown as WorkspaceRemote["unarchiveSession"],
      }),
    );
    model.replaceBaseline({ items: [], archivedSessionIds: [], pinnedSessionIds: [child] });

    const pending = model.archiveSession(root, { scope: "tree" });
    await Promise.resolve();
    await model.unarchiveSession(child);

    resolveRpc({ ok: true, value: { archivedSessionIds: ["root", "child"] } });
    await pending;
    expect(model.getSnapshot().archivedSessionIds).toEqual(["root"]);
    expect(model.getSnapshot().pinnedSessionIds).toEqual([child]);
  });

  it("skips a tree descendant deleted while a tree archive is in flight", async () => {
    let resolveRpc!: (value: { ok: true; value: { archivedSessionIds: string[] } }) => void;
    const archiveSessionMock = vi.fn(
      () =>
        new Promise<{ ok: true; value: { archivedSessionIds: string[] } }>((resolve) => {
          resolveRpc = resolve;
        }),
    );
    const deleteSessionMock = vi.fn(async () => ({ ok: true as const, value: {} }));
    const model = new ClientWorkspaceModel(
      createRemoteStub({
        archiveSession: archiveSessionMock as unknown as WorkspaceRemote["archiveSession"],
        deleteSession: deleteSessionMock as unknown as WorkspaceRemote["deleteSession"],
      }),
    );
    const kept = "kept" as WorkspaceArchiveSessionRequest["sessionId"];
    model.replaceBaseline({
      items: [],
      archivedSessionIds: [],
      pinnedSessionIds: [child, kept],
    });

    const pending = model.archiveSession(root, { scope: "tree" });
    await Promise.resolve();
    await model.deleteSession(child);
    expect(model.getSnapshot().archivedSessionIds).toEqual(["root"]);
    expect(model.getSnapshot().pinnedSessionIds).toEqual([kept]);

    // The Host built this reply before the deletion, so it still lists the child.
    resolveRpc({ ok: true, value: { archivedSessionIds: ["root", "child", "kept"] } });
    await pending;
    expect(model.getSnapshot().archivedSessionIds).toEqual(["root", "kept"]);
    expect(model.getSnapshot().pinnedSessionIds).toEqual([]);
  });

  it("merges tree descendants confirmed after the root was deleted while the archive was in flight", async () => {
    let resolveArchive!: (value: { ok: true; value: { archivedSessionIds: string[] } }) => void;
    const archiveSessionMock = vi.fn(
      () =>
        new Promise<{ ok: true; value: { archivedSessionIds: string[] } }>((resolve) => {
          resolveArchive = resolve;
        }),
    );
    const deleteSessionMock = vi.fn(async () => ({ ok: true as const, value: {} }));
    const model = new ClientWorkspaceModel(
      createRemoteStub({
        archiveSession: archiveSessionMock as unknown as WorkspaceRemote["archiveSession"],
        deleteSession: deleteSessionMock as unknown as WorkspaceRemote["deleteSession"],
      }),
    );
    const kept = "kept" as WorkspaceArchiveSessionRequest["sessionId"];
    model.replaceBaseline({
      items: [],
      archivedSessionIds: [],
      pinnedSessionIds: [child, kept],
    });

    const pending = model.archiveSession(root, { scope: "tree" });
    await Promise.resolve();
    await model.deleteSession(root);
    expect(model.getSnapshot().archivedSessionIds).toEqual([]);
    expect(model.getSnapshot().pinnedSessionIds).toEqual([child, kept]);

    // The Host confirmed descendants before the root deletion; the root itself stays deleted.
    resolveArchive({ ok: true, value: { archivedSessionIds: ["root", "child", "kept"] } });
    await pending;
    expect(model.getSnapshot().archivedSessionIds).toEqual(["child", "kept"]);
    expect(model.getSnapshot().pinnedSessionIds).toEqual([]);
  });

  it("keeps a newer restore record when a superseded unarchive resolves later", async () => {
    let resolveArchive!: (value: { ok: true; value: { archivedSessionIds: string[] } }) => void;
    const archiveSessionMock = vi.fn(
      () =>
        new Promise<{ ok: true; value: { archivedSessionIds: string[] } }>((resolve) => {
          resolveArchive = resolve;
        }),
    );
    let resolveUnarchive!: (value: { ok: true; value: { archivedSessionIds: string[] } }) => void;
    const unarchiveSessionMock = vi.fn(
      () =>
        new Promise<{ ok: true; value: { archivedSessionIds: string[] } }>((resolve) => {
          resolveUnarchive = resolve;
        }),
    );
    const model = new ClientWorkspaceModel(
      createRemoteStub({
        archiveSession: archiveSessionMock as unknown as WorkspaceRemote["archiveSession"],
        unarchiveSession: unarchiveSessionMock as unknown as WorkspaceRemote["unarchiveSession"],
      }),
    );
    model.replaceBaseline({ items: [], archivedSessionIds: [child], pinnedSessionIds: [child] });

    const unarchive = model.unarchiveSession(child);
    const pending = model.archiveSession(root, { scope: "tree" });
    await Promise.resolve();
    model.replaceArchived([]);

    resolveUnarchive({ ok: true, value: { archivedSessionIds: [] } });
    await unarchive;
    resolveArchive({ ok: true, value: { archivedSessionIds: ["root", "child"] } });
    await pending;
    expect(model.getSnapshot().archivedSessionIds).toEqual(["root"]);
    expect(model.getSnapshot().pinnedSessionIds).toEqual([child]);
  });

  it("skips a tree descendant restored before a reconnect baseline that arrived mid-request", async () => {
    let resolveRpc!: (value: { ok: true; value: { archivedSessionIds: string[] } }) => void;
    const archiveSessionMock = vi.fn(
      () =>
        new Promise<{ ok: true; value: { archivedSessionIds: string[] } }>((resolve) => {
          resolveRpc = resolve;
        }),
    );
    const model = new ClientWorkspaceModel(
      createRemoteStub({
        archiveSession: archiveSessionMock as unknown as WorkspaceRemote["archiveSession"],
      }),
    );
    model.replaceBaseline({ items: [], archivedSessionIds: [], pinnedSessionIds: [child] });

    const pending = model.archiveSession(root, { scope: "tree" });
    await Promise.resolve();
    // The local side missed the child's archive push, then another client restored it.
    model.replaceBaseline({ items: [], archivedSessionIds: [root], pinnedSessionIds: [child] });

    resolveRpc({ ok: true, value: { archivedSessionIds: ["root", "child"] } });
    await pending;
    expect(model.getSnapshot().archivedSessionIds).toEqual(["root"]);
    expect(model.getSnapshot().pinnedSessionIds).toEqual([child]);
  });

  it("merges tree descendants confirmed after the root was restored while the archive was in flight", async () => {
    let resolveArchive!: (value: { ok: true; value: { archivedSessionIds: string[] } }) => void;
    const archiveSessionMock = vi.fn(
      () =>
        new Promise<{ ok: true; value: { archivedSessionIds: string[] } }>((resolve) => {
          resolveArchive = resolve;
        }),
    );
    let resolveUnarchive!: (value: { ok: true; value: { archivedSessionIds: string[] } }) => void;
    const unarchiveSessionMock = vi.fn(
      () =>
        new Promise<{ ok: true; value: { archivedSessionIds: string[] } }>((resolve) => {
          resolveUnarchive = resolve;
        }),
    );
    const model = new ClientWorkspaceModel(
      createRemoteStub({
        archiveSession: archiveSessionMock as unknown as WorkspaceRemote["archiveSession"],
        unarchiveSession: unarchiveSessionMock as unknown as WorkspaceRemote["unarchiveSession"],
      }),
    );
    model.replaceBaseline({ items: [], archivedSessionIds: [], pinnedSessionIds: [child] });

    const pending = model.archiveSession(root, { scope: "tree" });
    await Promise.resolve();
    const restoring = model.unarchiveSession(root);
    await Promise.resolve();

    // The restore reply installs an empty archive set before the tree request confirms the child.
    resolveUnarchive({ ok: true, value: { archivedSessionIds: [] } });
    await restoring;
    expect(model.getSnapshot().archivedSessionIds).toEqual([]);

    resolveArchive({ ok: true, value: { archivedSessionIds: ["child"] } });
    await pending;
    expect(model.getSnapshot().archivedSessionIds).toEqual(["child"]);
    expect(model.getSnapshot().pinnedSessionIds).toEqual([]);
  });

  it("keeps a newer root archive push when a detached tree response arrives late", async () => {
    let resolveArchive!: (value: { ok: true; value: { archivedSessionIds: string[] } }) => void;
    const archiveSessionMock = vi.fn(
      () =>
        new Promise<{ ok: true; value: { archivedSessionIds: string[] } }>((resolve) => {
          resolveArchive = resolve;
        }),
    );
    const unarchiveSessionMock = vi.fn(async () => ({
      ok: true as const,
      value: { archivedSessionIds: [] },
    }));
    const model = new ClientWorkspaceModel(
      createRemoteStub({
        archiveSession: archiveSessionMock as unknown as WorkspaceRemote["archiveSession"],
        unarchiveSession: unarchiveSessionMock as unknown as WorkspaceRemote["unarchiveSession"],
      }),
    );
    model.replaceBaseline({ items: [], archivedSessionIds: [], pinnedSessionIds: [child] });

    const pending = model.archiveSession(root, { scope: "tree" });
    await Promise.resolve();
    await model.unarchiveSession(root);
    // Another client archives the root after the restore; the old request is no longer pending.
    model.replaceArchived([root]);

    resolveArchive({ ok: true, value: { archivedSessionIds: ["child"] } });
    await pending;
    expect(model.getSnapshot().archivedSessionIds).toEqual(["root", "child"]);
    expect(model.getSnapshot().pinnedSessionIds).toEqual([]);
  });

  it("merges detached tree descendants when a newer archive request is pending", async () => {
    const resolvers: Array<(value: { ok: true; value: { archivedSessionIds: string[] } }) => void> =
      [];
    const archiveSessionMock = vi.fn(
      () =>
        new Promise<{ ok: true; value: { archivedSessionIds: string[] } }>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const unarchiveSessionMock = vi.fn(async () => ({
      ok: true as const,
      value: { archivedSessionIds: [] },
    }));
    const model = new ClientWorkspaceModel(
      createRemoteStub({
        archiveSession: archiveSessionMock as unknown as WorkspaceRemote["archiveSession"],
        unarchiveSession: unarchiveSessionMock as unknown as WorkspaceRemote["unarchiveSession"],
      }),
    );
    model.replaceBaseline({ items: [], archivedSessionIds: [], pinnedSessionIds: [child] });

    const tree = model.archiveSession(root, { scope: "tree" });
    await Promise.resolve();
    await model.unarchiveSession(root);
    // A newer single archive occupies the pending slot before the detached tree reply lands.
    const single = model.archiveSession(root);
    await Promise.resolve();

    resolvers[0]?.({ ok: true, value: { archivedSessionIds: ["child"] } });
    await tree;
    // The newer pending request still overlays its optimistic root on the snapshot.
    expect(model.getSnapshot().archivedSessionIds).toEqual(["child", "root"]);
    expect(model.getSnapshot().pinnedSessionIds).toEqual([]);

    resolvers[1]?.({ ok: true, value: { archivedSessionIds: ["root"] } });
    await single;
    expect(model.getSnapshot().archivedSessionIds).toEqual(["child", "root"]);
  });

  it("shares one request for repeated equivalent options", async () => {
    let resolveRpc!: (value: { ok: true; value: { archivedSessionIds: string[] } }) => void;
    const archiveSessionMock = vi.fn(
      () =>
        new Promise<{ ok: true; value: { archivedSessionIds: string[] } }>((resolve) => {
          resolveRpc = resolve;
        }),
    );
    const model = new ClientWorkspaceModel(
      createRemoteStub({
        archiveSession: archiveSessionMock as unknown as WorkspaceRemote["archiveSession"],
      }),
    );
    model.replaceBaseline({ items: [], archivedSessionIds: [], pinnedSessionIds: [] });

    const first = model.archiveSession(root);
    const second = model.archiveSession(root, { scope: "single", stopActivity: false });
    expect(second).toBe(first);
    await Promise.resolve();
    expect(archiveSessionMock).toHaveBeenCalledTimes(1);
    expect(archiveSessionMock).toHaveBeenCalledWith({ sessionId: "root", scope: "single" });

    resolveRpc({ ok: true, value: { archivedSessionIds: ["root"] } });
    await Promise.all([first, second]);
    expect(model.getSnapshot().archivedSessionIds).toEqual(["root"]);
  });
});
