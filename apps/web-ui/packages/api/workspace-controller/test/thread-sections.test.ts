import { describe, expect, it, vi } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import { RemoteMock, openStream } from "@deepseek-ai/dsh-remote-mock";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { RemoteError, type RemoteResult, type TypertCodec } from "@deepseek-ai/dsh-typert-protocol";
import TYPERT_REMOTE from "../generated/remote.js";
import { EAGER_CLIENT_REMOTE_CONTRIBUTIONS } from "../../remotes/src/client/descriptors.ts";
import { apply as applyGateway } from "../../gateway/src/client/index.ts";
import { installConnection } from "../../../client/connection/src/client/index.ts";
import { apply as applyTypert } from "../../../typert/registry/src/client/index.ts";
import { createWorkspaceStateStream } from "../src/client/index.ts";
import { ClientWorkspaceModel, type WorkspaceRemote } from "../src/client/model.ts";
import { WorkspaceController } from "../src/client/service.ts";
import type {
  WorkspaceFollowFrame,
  WorkspaceMoveSessionToSectionRequest,
  WorkspaceMoveSessionToSectionValue,
  WorkspaceThreadSectionMutationValue,
  WorkspaceView,
} from "../src/types.ts";

// The browser export is a loader bundle. Load the same Gateway source in Node.
vi.mock("@deepseek-ai/dsh-api-gateway/client", () => import("../../gateway/src/client/index.ts"));

function descriptor(method: string) {
  const found = TYPERT_REMOTE.descriptors.find(
    (entry) => entry.namespace === "workspace" && entry.method === method,
  );
  if (!found) throw new Error(`missing descriptor for workspace/${method}`);
  return found;
}

function strictSchema(codec: TypertCodec) {
  if (codec.mode !== "strict") throw new Error(`expected strict codec, got ${codec.mode}`);
  return codec.create();
}

describe("workspace-controller thread section contracts", () => {
  it("registers pin reordering in the browser and ignores a reply older than a pushed pin order", async () => {
    const method = "reorderPinnedSession";
    const wire = descriptor(method);
    const browser = EAGER_CLIENT_REMOTE_CONTRIBUTIONS.flatMap((entry) => entry.descriptors).find(
      (entry) => entry.id === wire.id,
    );
    expect(browser?.parameters.map((param) => param.name)).toEqual(["request"]);
    const a = "a" as SessionId,
      b = "b" as SessionId,
      c = "c" as SessionId;
    const request = {
      sessionId: b,
      targetSessionId: a,
      position: "before" as const,
      expectedSessionIds: [a, b],
    };
    expect(strictSchema(wire.parameters[0]!.codec).parse(request)).toEqual(request);
    const reply = Promise.withResolvers<RemoteResult<{ pinnedSessionIds: readonly SessionId[] }>>();
    const model = new ClientWorkspaceModel({
      reorderPinnedSession: () => reply.promise,
    } as unknown as WorkspaceRemote);
    model.replacePinned([a, b]);
    const pending = model.reorderPinnedSession(request);
    model.replacePinned([c, b, a]);
    reply.resolve({ ok: true, value: { pinnedSessionIds: [b, a] } });
    await pending;
    expect(model.getSnapshot().pinnedSessionIds).toEqual([c, b, a]);
  });

  it("preserves explicit project ordering anchors and accepts legacy section moves", () => {
    const schema = strictSchema(descriptor("moveWorkspaceToSection").parameters[0]!.codec);
    const move = { workspaceId: "project-a", sectionId: "release" };
    for (const request of [
      move,
      { ...move, beforeWorkspaceId: "project-b" },
      { ...move, beforeWorkspaceId: null },
    ]) {
      expect(schema.parse(request)).toEqual(request);
    }
  });

  it("exposes section capability and catalog completeness independently on the real Gateway stream", async () => {
    const endpoint = "workspace/follow";
    const sections = [{ id: "s", name: "Research", appearance: null, threadIds: [] }];
    const carrier = RemoteMock.create().stream(
      endpoint,
      openStream([
        {
          type: "baseline",
          value: {
            items: [],
            archivedSessionIds: [],
            pinnedSessionIds: [],
            threadSectionsV1: true,
            threadSectionsComplete: true,
            threadSections: sections,
          },
        },
      ]),
    );
    const ctx = new Context();
    applyTypert(ctx);
    installConnection(ctx, { transport: { rpc: carrier.rpc } });
    applyGateway(ctx);
    await ctx.remote.$mount(TYPERT_REMOTE);
    const model = new ClientWorkspaceModel(ctx.remote.workspace);
    const stream = createWorkspaceStateStream(ctx.remote, {
      accept: model,
      failed: (error) => model.handleStreamFailure(error),
    });
    try {
      stream.start();
      await carrier.streams.opened(endpoint, 1);
      expect(carrier.log.streams(endpoint)[0]?.args).toEqual([{ threadSectionsV1: true }]);
      await vi.waitFor(() => {
        expect(model.getSnapshot()).toMatchObject({
          threadSectionsV1: true,
          threadSectionsComplete: true,
          threadSections: sections,
        });
      });
      carrier.streams.push(endpoint, {
        type: "threadSections",
        threadSectionsV1: true,
        threadSections: [],
      });
      await vi.waitFor(() => {
        expect(model.getSnapshot().threadSections).toEqual([]);
        expect(model.getSnapshot().threadSectionsV1).toBe(true);
        expect(model.getSnapshot().threadSectionsComplete).toBeUndefined();
      });
      carrier.streams.push(endpoint, {
        type: "threadSections",
        threadSectionsV1: true,
        threadSectionsComplete: true,
        threadSections: [],
      });
      await vi.waitFor(() => {
        expect(model.getSnapshot().threadSectionsComplete).toBe(true);
      });
      carrier.streams.push(endpoint, { type: "threadSections", threadSections: [] });
      await vi.waitFor(() => {
        expect(model.getSnapshot().threadSections).toEqual([]);
        expect(model.getSnapshot().threadSectionsV1).toBeUndefined();
        expect(model.getSnapshot().threadSectionsComplete).toBeUndefined();
      });
    } finally {
      await stream.dispose();
      await ctx.fiber.dispose();
    }
  });

  it("decodes follow frames with known, null, unknown, or omitted appearance", () => {
    const schema = strictSchema(descriptor("follow").result);
    const baseline = schema.parse({
      type: "baseline",
      value: {
        items: [],
        archivedSessionIds: [],
        pinnedSessionIds: [],
        threadSectionsV1: true,
        threadSections: [
          { id: "sec-legacy", name: "Legacy", threadIds: [] },
          { id: "sec-null", name: "Plain", appearance: null, threadIds: [] },
          {
            id: "sec-styled",
            name: "Styled",
            appearance: { icon: "star", color: "blue" },
            threadIds: ["s1"],
          },
          {
            id: "sec-future",
            name: "Future",
            appearance: { icon: "future-v2", color: "ultraviolet" },
            threadIds: [],
          },
        ],
      },
    }) as WorkspaceFollowFrame;
    expect(baseline.type).toBe("baseline");
    if (baseline.type !== "baseline") throw new Error("expected baseline");
    expect(baseline.value.threadSectionsV1).toBe(true);
    expect(baseline.value.threadSections).toHaveLength(4);

    const increment = schema.parse({
      type: "threadSections",
      threadSectionsV1: true,
      threadSections: [
        {
          id: "sec-empty",
          name: "Empty",
          appearance: { icon: null, color: "green" },
          threadIds: [],
        },
      ],
    }) as WorkspaceFollowFrame;
    expect(increment.type).toBe("threadSections");
    expect(increment).toMatchObject({ threadSectionsV1: true });
    const model = new ClientWorkspaceModel({} as WorkspaceRemote);
    model.replaceBaseline(baseline.value);
    expect(model.getSnapshot().threadSectionsV1).toBe(true);
    model.replaceThreadSections([]);
    expect(model.getSnapshot().threadSectionsV1).toBeUndefined();
  });

  const futureAppearance = { icon: "unknown-v9", color: "custom-v9" };
  const mutations = [
    {
      method: "createThreadSection",
      request: { name: "Research" },
      invoke: (controller: WorkspaceController) => controller.createThreadSection("Research"),
      confirmed: {
        status: "confirmed",
        sectionId: "sec-new",
        section: { id: "sec-new", name: "Research", appearance: null },
        syncPending: false,
      },
      error: /workspace create thread section failed: gateway\/bad-request: Official rejected/,
    },
    {
      method: "updateThreadSection",
      request: { sectionId: "sec-1", name: "Renamed" },
      invoke: (controller: WorkspaceController) =>
        controller.updateThreadSection("sec-1", "Renamed"),
      confirmed: {
        status: "confirmed",
        sectionId: "sec-1",
        section: { id: "sec-1", name: "Renamed", appearance: futureAppearance },
        syncPending: true,
      },
      error: /workspace update thread section failed: gateway\/bad-request: Official rejected/,
    },
    {
      method: "deleteThreadSection",
      request: { sectionId: "sec-1" },
      invoke: (controller: WorkspaceController) => controller.deleteThreadSection("sec-1"),
      confirmed: { status: "confirmed", sectionId: "sec-1", section: null, syncPending: true },
      error: /workspace delete thread section failed: gateway\/bad-request: Official rejected/,
    },
  ] as const;

  it.each(mutations)("decodes $method parameters and results", ({ method, request, confirmed }) => {
    const entry = descriptor(method);
    const result = strictSchema(entry.result);
    expect(strictSchema(entry.parameters[0]!.codec).parse(request)).toEqual(request);
    expect(result.parse(confirmed)).toEqual(confirmed);
    expect(result.parse({ status: "unknown" })).toEqual({ status: "unknown" });
  });

  it("rejects a delete result without a status", () => {
    const result = strictSchema(descriptor("deleteThreadSection").result);
    expect(() => result.parse({ sectionId: "sec-1", deleted: true })).toThrow();
  });

  it("preserves unrecognized appearance in the Workspace model", () => {
    const model = new ClientWorkspaceModel({} as WorkspaceRemote);
    model.replaceThreadSections([
      {
        id: "sec-1",
        name: "Original",
        appearance: futureAppearance,
        threadIds: ["t-1" as SessionId],
      },
    ]);
    expect(model.getSnapshot().threadSections?.[0]?.appearance).toEqual(futureAppearance);
  });

  it.each(mutations)(
    "preserves confirmed, unknown and gateway errors for $method",
    async ({ method, request, invoke, confirmed, error }) => {
      const remoteCall =
        vi.fn<
          (input: typeof request) => Promise<RemoteResult<WorkspaceThreadSectionMutationValue>>
        >();
      const model = new ClientWorkspaceModel({
        [method]: remoteCall,
      } as unknown as WorkspaceRemote);
      const controller = new WorkspaceController(new Context(), model);
      remoteCall
        .mockResolvedValueOnce({ ok: true, value: confirmed })
        .mockResolvedValueOnce({ ok: true, value: { status: "unknown" } })
        .mockResolvedValueOnce({
          ok: false,
          error: new RemoteError("gateway/bad-request", "Official rejected", {}),
        });

      await expect(invoke(controller)).resolves.toEqual(confirmed);
      await expect(invoke(controller)).resolves.toEqual({ status: "unknown" });
      await expect(invoke(controller)).rejects.toThrow(error);
      expect(remoteCall.mock.calls).toEqual([[request], [request], [request]]);
    },
  );

  it.each(["gateway/internal", "gateway/cancelled"] as const)(
    "reports %s as an unknown outcome for every section mutation",
    async (code) => {
      const fail = async (): Promise<RemoteResult<never>> => ({
        ok: false,
        error: new RemoteError(code, "No write receipt", {}),
      });
      const model = new ClientWorkspaceModel({
        createThreadSection: fail,
        updateThreadSection: fail,
        deleteThreadSection: fail,
      } as WorkspaceRemote);
      const controller = new WorkspaceController(new Context(), model);
      await expect(controller.createThreadSection("New")).resolves.toEqual({ status: "unknown" });
      await expect(controller.updateThreadSection("sec-1", "Renamed")).resolves.toEqual({
        status: "unknown",
      });
      await expect(controller.deleteThreadSection("sec-1")).resolves.toEqual({ status: "unknown" });
    },
  );

  it("supports optional beforeSessionId on moveSessionToSection while omitting anchor for legacy calls", async () => {
    const moveParam = strictSchema(descriptor("moveSessionToSection").parameters[0]!.codec);
    const parsedLegacy = moveParam.parse({ sessionId: "t-1", sectionId: "sec-1" }) as Record<
      string,
      unknown
    >;
    expect(parsedLegacy).toEqual({ sessionId: "t-1", sectionId: "sec-1" });
    expect(Object.hasOwn(parsedLegacy, "beforeSessionId")).toBe(false);
    expect(
      moveParam.parse({ sessionId: "t-1", sectionId: "sec-1", beforeSessionId: null }),
    ).toEqual({ sessionId: "t-1", sectionId: "sec-1", beforeSessionId: null });
    expect(
      moveParam.parse({ sessionId: "t-1", sectionId: "sec-1", beforeSessionId: "t-2" }),
    ).toEqual({ sessionId: "t-1", sectionId: "sec-1", beforeSessionId: "t-2" });
    expect(moveParam.parse({ sessionId: "t-1", sectionId: null })).toEqual({
      sessionId: "t-1",
      sectionId: null,
    });
    const guardedRemoval = {
      sessionId: "t-2" as SessionId,
      sectionId: null,
      expectedSourceSectionId: "sec-1",
    };
    expect(moveParam.parse(guardedRemoval)).toEqual(guardedRemoval);
    expect(() =>
      moveParam.parse({ sessionId: "t-1", sectionId: "sec-1", beforeSessionId: 42 }),
    ).toThrow();

    const sentMoves: WorkspaceMoveSessionToSectionRequest[] = [];
    const remote = {
      moveSessionToSection: async (
        request: WorkspaceMoveSessionToSectionRequest,
      ): Promise<RemoteResult<WorkspaceMoveSessionToSectionValue>> => {
        sentMoves.push(request);
        if (request.beforeSessionId === ("t-bad" as SessionId)) {
          return {
            ok: false,
            error: new RemoteError("workspace/section-invalid", "Invalid anchor", {}),
          };
        }
        return { ok: true, value: { sectionId: request.sectionId } };
      },
    } as unknown as WorkspaceRemote;

    const model = new ClientWorkspaceModel(remote);
    const ctx = new Context();
    const controller = new WorkspaceController(ctx, model);

    model.replaceThreadSections([
      { id: "sec-1", name: "Work", threadIds: ["t-1" as SessionId, "t-2" as SessionId] },
    ]);

    // Legacy call omits beforeSessionId
    await controller.moveSessionToSection("t-1" as SessionId, "sec-1");
    expect(sentMoves[0]).toEqual({ sessionId: "t-1", sectionId: "sec-1" });
    expect(Object.hasOwn(sentMoves[0]!, "beforeSessionId")).toBe(false);

    // Explicit null appends to end
    await controller.moveSessionToSection("t-1" as SessionId, "sec-1", null);
    expect(sentMoves[1]).toEqual({
      sessionId: "t-1",
      sectionId: "sec-1",
      beforeSessionId: null,
    });

    // Explicit string anchor inserts before target
    await controller.moveSessionToSection("t-2" as SessionId, "sec-1", "t-1" as SessionId);
    expect(sentMoves[2]).toEqual({
      sessionId: "t-2",
      sectionId: "sec-1",
      beforeSessionId: "t-1",
    });

    // Move to unsectioned omits anchor
    await controller.moveSessionToSection("t-2" as SessionId, null);
    expect(sentMoves[3]).toEqual({ sessionId: "t-2", sectionId: null });
    expect(Object.hasOwn(sentMoves[3]!, "beforeSessionId")).toBe(false);
    await controller.moveSessionToSection("t-2" as SessionId, null, undefined, "sec-1");
    expect(sentMoves[4]).toEqual(guardedRemoval);

    // No optimistic reordering: snapshot stays authoritative until stream updates
    expect(model.getSnapshot().threadSections?.[0]?.threadIds).toEqual(["t-1", "t-2"]);

    // Failure propagates and leaves authoritative snapshot intact
    await expect(
      controller.moveSessionToSection("t-1" as SessionId, "sec-1", "t-bad" as SessionId),
    ).rejects.toThrow(
      /workspace move to section failed: workspace\/section-invalid: Invalid anchor/,
    );
    expect(model.getSnapshot().threadSections?.[0]?.threadIds).toEqual(["t-1", "t-2"]);
  });

  it.each([
    { code: "gateway/internal", details: {} },
    { code: "gateway/cancelled", details: {} },
    { code: "host/disconnected", details: {} },
    { code: "host/resync", details: {} },
    { code: "remote/offline", details: {} },
    { code: "host/rejected", details: { hostCode: -32093 } },
    { code: "host/rejected", details: { hostCode: -32094 } },
  ])("preserves unknown move outcomes after $code ($details)", async ({ code, details }) => {
    const moves: WorkspaceMoveSessionToSectionRequest[] = [];
    const model = new ClientWorkspaceModel({
      async moveSessionToSection(request: WorkspaceMoveSessionToSectionRequest) {
        moves.push(request);
        return { ok: false, error: new RemoteError(code as never, "No write receipt", details) };
      },
    } as WorkspaceRemote);
    const controller = new WorkspaceController(new Context(), model);
    const sessionId = "t-1" as SessionId;
    await expect(controller.moveSessionToSection(sessionId, "sec-1")).resolves.toEqual({
      status: "unknown",
    });
    expect(moves).toEqual([{ sessionId, sectionId: "sec-1" }]);
  });

  it("preserves prior threadSections projection across workspace upserts, carrier drops, and stream errors until an authoritative baseline arrives", () => {
    const model = new ClientWorkspaceModel({} as WorkspaceRemote);
    const sections = [
      {
        id: "sec-research",
        name: "Research",
        appearance: null,
        threadIds: ["codex-1" as SessionId, "ext-1" as SessionId, "ext-2" as SessionId],
      },
    ];
    const workspace = {
      workspaceId: "ws-1" as WorkspaceView["workspaceId"],
      path: "/project",
      title: "Project",
      sessionIds: ["codex-1" as SessionId, "ext-1" as SessionId, "ext-2" as SessionId],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:01.000Z",
    };

    model.replaceBaseline({
      items: [workspace],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      threadSections: sections,
      threadSectionsV1: true,
    });

    // Project pagination / workspace membership upserts never overwrite threadSections.
    model.upsertView({
      ...workspace,
      sessionIds: [...workspace.sessionIds, "codex-older" as SessionId],
      updatedAt: "2026-01-01T00:00:02.000Z",
    });
    expect(model.getSnapshot().threadSections).toEqual(sections);
    expect(model.getSnapshot().threadSectionsV1).toBe(true);

    // Transient carrier disconnect keeps the last authoritative section projection visible.
    model.handleCarrierFailure();
    expect(model.getSnapshot().state).toBe("loading");
    expect(model.getSnapshot().threadSections).toEqual(sections);
    expect(model.getSnapshot().threadSectionsV1).toBe(true);

    // Terminal stream error also preserves the last projection rather than unsectioning rows.
    model.handleStreamFailure(new RemoteError("gateway/internal", "Host unavailable", {}));
    expect(model.getSnapshot().state).toBe("error");
    expect(model.getSnapshot().threadSections).toEqual(sections);
    expect(model.getSnapshot().threadSectionsV1).toBe(true);

    // Reconnect/restart baseline installs authoritative state cleanly.
    model.replaceBaseline({
      items: [
        {
          ...workspace,
          sessionIds: [...workspace.sessionIds, "codex-older" as SessionId],
          updatedAt: "2026-01-01T00:00:03.000Z",
        },
      ],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      threadSections: sections,
      threadSectionsV1: true,
    });
    expect(model.getSnapshot().state).toBe("idle");
    expect(model.getSnapshot().threadSections).toEqual(sections);
    expect(model.getSnapshot().threadSectionsV1).toBe(true);
  });

  it("omits scope on the wire for tree archives and applies the full returned archive set", async () => {
    const schema = strictSchema(descriptor("archiveSession").parameters[0]!.codec);
    const sent: unknown[] = [];
    const parent = "parent" as SessionId;
    const loadedChild = "loaded-child" as SessionId;
    const unloadedChild = "unloaded-child" as SessionId;
    const other = "other" as SessionId;
    const model = new ClientWorkspaceModel({
      archiveSession: async (request: unknown) => {
        schema.parse(request);
        sent.push(request);
        return {
          ok: true as const,
          value: { archivedSessionIds: [parent, loadedChild, unloadedChild] },
        };
      },
    } as unknown as WorkspaceRemote);
    model.replacePinned([parent, loadedChild, other]);

    const tree = model.archiveSession(parent, { scope: "tree" });
    const single = model.archiveSession(parent);
    const result = await tree;
    expect(result.ok).toBe(true);
    expect((await single).ok).toBe(true);
    expect(sent).toEqual([{ sessionId: parent }]);
    expect(model.getSnapshot().archivedSessionIds).toEqual([parent, loadedChild, unloadedChild]);
    expect(model.getSnapshot().pinnedSessionIds).toEqual([other]);
  });

  it("keeps scope: single by default and only installs the requested session", async () => {
    const schema = strictSchema(descriptor("archiveSession").parameters[0]!.codec);
    const sent: unknown[] = [];
    const parent = "parent" as SessionId;
    const staleOther = "stale-other" as SessionId;
    const model = new ClientWorkspaceModel({
      archiveSession: async (request: unknown) => {
        schema.parse(request);
        sent.push(request);
        return {
          ok: true as const,
          value: { archivedSessionIds: [parent, staleOther] },
        };
      },
    } as unknown as WorkspaceRemote);

    const result = await model.archiveSession(parent);
    expect(result.ok).toBe(true);
    expect(sent).toEqual([{ sessionId: parent, scope: "single" }]);
    expect(model.getSnapshot().archivedSessionIds).toEqual([parent]);
  });

  it("does not swallow a tree archive behind an in-flight single archive for the same session", async () => {
    const parent = "parent" as SessionId;
    const child = "unloaded-child" as SessionId;
    const singleReply =
      Promise.withResolvers<RemoteResult<{ archivedSessionIds: readonly SessionId[] }>>();
    const sent: unknown[] = [];
    const model = new ClientWorkspaceModel({
      archiveSession: async (request: { scope?: "single" }) => {
        sent.push(request);
        if (request.scope === "single") return singleReply.promise;
        return {
          ok: true as const,
          value: { archivedSessionIds: [parent, child] },
        };
      },
    } as unknown as WorkspaceRemote);

    const first = model.archiveSession(parent, { scope: "single" });
    const second = model.archiveSession(parent, { scope: "tree" });
    await Promise.resolve();
    model.replaceArchived([parent]);
    singleReply.resolve({ ok: true, value: { archivedSessionIds: [parent] } });
    await Promise.all([first, second]);

    expect(sent).toEqual([{ sessionId: parent, scope: "single" }, { sessionId: parent }]);
    expect(model.getSnapshot().archivedSessionIds).toEqual([parent, child]);
  });

  it("keeps a confirmed single archive when the queued tree archive fails", async () => {
    const parent = "parent" as SessionId;
    const model = new ClientWorkspaceModel({
      archiveSession: async ({ scope }: { scope?: "single" }) =>
        scope === "single"
          ? { ok: true, value: { archivedSessionIds: [parent] } }
          : { ok: false, error: new RemoteError("gateway/internal", "Tree failed", {}) },
    } as unknown as WorkspaceRemote);
    model.replacePinned([parent]);
    const single = model.archiveSession(parent);
    const tree = model.archiveSession(parent, { scope: "tree" });
    expect((await single).ok).toBe(true);
    expect((await tree).ok).toBe(false);
    expect(model.getSnapshot()).toMatchObject({
      archivedSessionIds: [parent],
      pinnedSessionIds: [],
    });
  });

  it.each(["unarchiveSession", "deleteSession"] as const)(
    "cancels a queued tree archive on %s",
    async (action) => {
      const parent = "parent" as SessionId;
      const single = Promise.withResolvers<RemoteResult<{ archivedSessionIds: SessionId[] }>>();
      const sent: unknown[] = [];
      const model = new ClientWorkspaceModel({
        archiveSession: (request: unknown) => {
          sent.push(request);
          return single.promise;
        },
        unarchiveSession: async () => ({ ok: true, value: { archivedSessionIds: [] } }),
        deleteSession: async () => ({ ok: true, value: {} }),
      } as unknown as WorkspaceRemote);
      const first = model.archiveSession(parent);
      const tree = model.archiveSession(parent, { scope: "tree" });
      await Promise.resolve();
      await model[action](parent);
      single.resolve({ ok: true, value: { archivedSessionIds: [parent] } });
      await first;
      expect((await tree).ok).toBe(false);
      expect(sent).toEqual([{ sessionId: parent, scope: "single" }]);
      expect(model.getSnapshot().archivedSessionIds).toEqual([]);
    },
  );

  it("preserves a pushed child restore after a tree reply and a late single reply", async () => {
    const parent = "parent" as SessionId;
    const child = "child" as SessionId;
    const reply = Promise.withResolvers<RemoteResult<{ archivedSessionIds: SessionId[] }>>();
    const model = new ClientWorkspaceModel({
      archiveSession: ({ sessionId }: { sessionId: SessionId }) =>
        sessionId === child
          ? reply.promise
          : Promise.resolve({ ok: true, value: { archivedSessionIds: [parent, child] } }),
    } as unknown as WorkspaceRemote);
    const single = model.archiveSession(child);
    await model.archiveSession(parent, { scope: "tree" });
    model.replaceArchived([parent]);
    model.replacePinned([child]);
    reply.resolve({ ok: true, value: { archivedSessionIds: [child] } });
    await single;
    expect(model.getSnapshot().archivedSessionIds).toEqual([parent]);
    expect(model.getSnapshot().pinnedSessionIds).toEqual([child]);
  });

  it.each(["local", "pushed"])(
    "preserves a newer %s child restore across a late tree reply",
    async (source) => {
      const parent = "parent" as SessionId;
      const child = "child" as SessionId;
      const sibling = "sibling" as SessionId;
      const reply = Promise.withResolvers<RemoteResult<{ archivedSessionIds: SessionId[] }>>();
      const model = new ClientWorkspaceModel({
        archiveSession: () => reply.promise,
        unarchiveSession: async () => ({ ok: true, value: { archivedSessionIds: [] } }),
      } as unknown as WorkspaceRemote);
      if (source === "pushed") model.replaceArchived([child]);
      const tree = model.archiveSession(parent, { scope: "tree" });
      await Promise.resolve();
      if (source === "local") await model.unarchiveSession(child);
      else model.replaceArchived([]);
      model.replacePinned([child, sibling]);
      reply.resolve({ ok: true, value: { archivedSessionIds: [parent, child, sibling] } });
      await tree;
      expect(model.getSnapshot().archivedSessionIds).toEqual([parent, sibling]);
      expect(model.getSnapshot().pinnedSessionIds).toEqual([child]);
    },
  );
});
