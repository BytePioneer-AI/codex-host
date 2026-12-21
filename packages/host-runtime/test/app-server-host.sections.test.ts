import { PassThrough } from "node:stream";
import type { JsonObject } from "@codexhost/protocol-core";
import { hostThreadIdSchema } from "@codexhost/shared-contracts";
import { describe, expect, it, vi } from "vitest";
import { OfficialRuntimeScope } from "../src/codex-runtime/official-runtime-scope.js";
import { OfficialStartupError } from "../src/official-process-lifecycle.js";
import { SharedThreadBridge } from "../src/shared-thread-bridge.js";
import { SharedThreadOwner } from "../src/shared-thread-owner.js";
import {
  SHARED_THREAD_LIST_METHOD,
  SHARED_THREAD_OWNERSHIP_METHOD,
} from "../src/shared-thread-peer.js";

import {
  closeFixture,
  createFixture,
  requestId,
  startExternalThread,
  startPiThread,
  stopFixture,
  writeRequest,
} from "./app-server-host-fixture.js";

const PINNED = "01984de2-8f74-7c91-a3b2-5c5e937cf318";

/** Synthetic native section definitions and member order. */
function serveOfficialSections(
  fixture: ReturnType<typeof createFixture>,
  pinned: string[],
  custom: Readonly<Record<string, readonly string[]>> = {},
  options: {
    reject?: (method: string) => boolean;
    loseCreateReply?: (section: JsonObject) => void;
    deleteReply?: () => JsonObject;
    loseMoveReply?: () => boolean;
    incompleteList?: () => boolean;
    listIncludes?: (id: string) => boolean;
  } = {},
) {
  const moves: JsonObject[] = [];
  const sectionReads: JsonObject[] = [];
  const mutations: Array<{ method: string; params: JsonObject }> = [];
  const sections = new Map(Object.entries(custom).map(([id, members]) => [id, [...members]]));
  const definitions = new Map<string, JsonObject>(
    Object.keys(custom).map((id) => [id, { id, name: id, appearance: null }]),
  );
  const deleteSection = (id: string) => {
    definitions.delete(id);
    sections.delete(id);
  };
  let sectionNumber = 0;
  let definitionReads = 0;
  let buffer = "";
  fixture.official.stdin.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const request = JSON.parse(line) as JsonObject;
      const params = (request.params ?? {}) as JsonObject;
      let result: JsonObject | undefined;
      const method = String(request.method);
      const reply = (value: JsonObject) =>
        fixture.official.stdout.write(`${JSON.stringify({ id: request.id, ...value })}\n`);
      if (method === "initialize") {
        result = {};
      } else if (method === "threadSection/list") {
        definitionReads++;
        result = {
          data: [
            { id: PINNED, name: "Pinned", appearance: null },
            ...(options.incompleteList?.()
              ? []
              : [...definitions]
                  .filter(([id]) => options.listIncludes?.(id) !== false)
                  .map(([, definition]) => definition)),
          ],
          nextCursor: options.incompleteList?.() ? "loop" : null,
        };
      } else if (
        method === "threadSection/create" ||
        method === "threadSection/update" ||
        method === "threadSection/delete"
      ) {
        mutations.push({ method, params });
        if (options.reject?.(method)) {
          reply({ error: { code: -32005, message: "Native section write rejected" } });
          continue;
        }
        const id =
          method === "threadSection/create" ? `new-${++sectionNumber}` : String(params.sectionId);
        if (method === "threadSection/delete") {
          deleteSection(id);
          if (options.deleteReply) {
            reply(options.deleteReply());
            continue;
          }
          result = {};
        } else {
          const definition = {
            id,
            name: String(params.name),
            appearance:
              "appearance" in params
                ? (params.appearance ?? null)
                : (definitions.get(id)?.appearance ?? null),
          };
          definitions.set(id, definition);
          if (method === "threadSection/create") {
            sections.set(id, []);
            if (options.loseCreateReply) {
              options.loseCreateReply(definition);
              continue;
            }
          }
          result = { section: definition };
        }
      } else if (request.method === "project/read") {
        result = { project: { id: String(params.projectId) } };
      } else if (request.method === "thread/list" && params.sectionId === PINNED) {
        result = { data: pinned.map((id) => ({ id })), nextCursor: null, backwardsCursor: null };
      } else if (method === "thread/list") {
        if (typeof params.sectionId === "string") sectionReads.push(params);
        result = {
          data: (sections.get(String(params.sectionId)) ?? []).map((id) => ({ id })),
          nextCursor: null,
          backwardsCursor: null,
        };
      } else if (method === "thread/read") {
        const threadId = String(params.threadId);
        const section = [...sections].find(([, members]) => members.includes(threadId))?.[0];
        result = {
          thread: {
            id: threadId,
            section: pinned.includes(threadId)
              ? { id: PINNED, name: "Pinned", appearance: null }
              : section
                ? (definitions.get(section) ?? null)
                : null,
          },
        };
      } else if (request.method === "thread/section/move") {
        moves.push(params);
        if (options.loseMoveReply?.() === false) continue;
        const threadId = String(params.threadId);
        const index = pinned.indexOf(threadId);
        if (index >= 0) pinned.splice(index, 1);
        if (params.sectionId === PINNED) {
          const before = (params.beforeThreadId as string | null | undefined) ?? null;
          pinned.splice(before === null ? pinned.length : pinned.indexOf(before), 0, threadId);
        }
        for (const [id, members] of sections)
          sections.set(
            id,
            members.filter((member) => member !== threadId),
          );
        const destination = sections.get(String(params.sectionId));
        if (destination) {
          const before = params.beforeThreadId;
          const index =
            typeof before === "string" ? destination.indexOf(before) : destination.length;
          destination.splice(index, 0, threadId);
        }
        if (options.loseMoveReply) continue;
        result = {};
      }
      if (result === undefined) continue;
      reply({ result });
    }
  });
  return { moves, mutations, sectionReads, deleteSection, definitionReads: () => definitionReads };
}

async function call(
  fixture: ReturnType<typeof createFixture>,
  id: number,
  method: string,
  params?: JsonObject,
): Promise<JsonObject> {
  writeRequest(fixture.desktopInput, { id, method, ...(params ? { params } : {}) });
  return fixture.collector.waitFor((message) => requestId(message, id));
}

const pinnedList = {
  cursor: null,
  limit: 100,
  modelProviders: [],
  sectionId: PINNED,
  sortKey: "section_position",
  useStateDbOnly: true,
};

function sectionRpc(
  fixture: { host: { handleClientRequest(method: string, input: unknown): Promise<unknown> } },
  operation: "list" | "create" | "update" | "delete" | "move",
  params: JsonObject,
) {
  return fixture.host.handleClientRequest(`codexhost/thread/sections/${operation}`, params);
}

describe("External Thread sections through AppServerHost", () => {
  it("creates distinct empty sections with the same trimmed name and gates appearance", async () => {
    const fixture = createFixture();
    const appearance = { icon: "future-icon", color: "future-color" };
    const native = serveOfficialSections(fixture, []);
    try {
      await fixture.ready;
      await expect(call(fixture, 229, "codexhost/thread/sections/list")).resolves.toEqual({
        id: 229,
        result: { sections: [] },
      });
      await expect(sectionRpc(fixture, "list", { threadSectionsV1: true })).resolves.toEqual({
        result: { threadSectionsV1: true, sections: [] },
      });
      await expect(sectionRpc(fixture, "create", { name: " \t " })).resolves.toMatchObject({
        error: { code: -32602 },
      });
      await expect(
        sectionRpc(fixture, "update", { sectionId: PINNED, name: "Other" }),
      ).resolves.toMatchObject({ error: { code: -32602 } });
      await expect(sectionRpc(fixture, "delete", { sectionId: PINNED })).resolves.toMatchObject({
        error: { code: -32602 },
      });
      await expect(sectionRpc(fixture, "create", { name: " Research " })).resolves.toEqual({
        result: {
          status: "confirmed",
          sectionId: "new-1",
          syncPending: false,
          section: { id: "new-1", name: "Research", appearance: null },
        },
      });
      expect(
        await call(fixture, 201, "threadSection/create", { name: "Research", appearance }),
      ).toEqual({ id: 201, result: { section: { id: "new-2", name: "Research", appearance } } });
      expect(await call(fixture, 230, "codexhost/thread/sections/list")).toEqual({
        id: 230,
        result: {
          sections: [
            { id: "new-1", name: "Research", threads: [] },
            { id: "new-2", name: "Research", threads: [] },
          ],
        },
      });
      await expect(
        sectionRpc(fixture, "update", { sectionId: "new-2", name: " Renamed " }),
      ).resolves.toEqual({
        result: {
          status: "confirmed",
          sectionId: "new-2",
          syncPending: false,
          section: { id: "new-2", name: "Renamed", appearance },
        },
      });
      await expect(sectionRpc(fixture, "list", { threadSectionsV1: true })).resolves.toEqual({
        result: {
          threadSectionsV1: true,
          sections: [
            { id: "new-1", name: "Research", appearance: null, threads: [] },
            { id: "new-2", name: "Renamed", appearance, threads: [] },
          ],
        },
      });
      await expect(
        sectionRpc(fixture, "update", { sectionId: "new-2", name: "Renamed", appearance: null }),
      ).resolves.toMatchObject({
        result: { status: "confirmed", section: { id: "new-2", appearance: null } },
      });
      expect(native.mutations).toEqual([
        { method: "threadSection/create", params: { name: "Research" } },
        { method: "threadSection/create", params: { name: "Research", appearance } },
        { method: "threadSection/update", params: { sectionId: "new-2", name: "Renamed" } },
        {
          method: "threadSection/update",
          params: { sectionId: "new-2", name: "Renamed", appearance: null },
        },
      ]);
    } finally {
      await stopFixture(fixture);
    }
  });

  it("does not infer or replay a lost create reply even after refreshing duplicate names", async () => {
    const fixture = createFixture();
    const submitted = Promise.withResolvers<JsonObject>();
    const native = serveOfficialSections(
      fixture,
      [],
      { Research: [] },
      {
        loseCreateReply: submitted.resolve,
      },
    );
    try {
      await fixture.ready;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const result = sectionRpc(fixture, "create", { name: "Research" });
      expect((await submitted.promise).id).toBe("new-1");
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(result).resolves.toEqual({ result: { status: "unknown" } });
      await expect(sectionRpc(fixture, "list", {})).resolves.toEqual({
        result: {
          sections: [
            { id: "Research", name: "Research", threads: [] },
            { id: "new-1", name: "Research", threads: [] },
          ],
        },
      });
      expect(native.mutations).toEqual([
        { method: "threadSection/create", params: { name: "Research" } },
      ]);
    } finally {
      vi.useRealTimers();
      await stopFixture(fixture);
    }
  });

  it("keeps Threads and project/archives intact when deletion is pending, then recovers on startup", async () => {
    let fixture = createFixture();
    let incomplete = false;
    let reject = true;
    serveOfficialSections(
      fixture,
      [],
      { Research: ["native"], Review: ["anchor"] },
      {
        reject: () => reject,
        incompleteList: () => incomplete,
      },
    );
    try {
      const active = await startPiThread(fixture);
      const archived = await startExternalThread(fixture, "codexhost/pi-native", 2);
      const moved = await startExternalThread(fixture, "codexhost/pi-native", 3);
      await call(fixture, 211, "thread/metadata/update", {
        threadId: active,
        projectId: "project-a",
      });
      for (const [index, threadId] of [active, archived, moved].entries()) {
        expect(
          await call(fixture, 212 + index, "thread/section/move", {
            threadId,
            sectionId: "Research",
          }),
        ).toHaveProperty("result");
      }
      await call(fixture, 215, "thread/archive", { threadId: archived });
      const original = await fixture.mappingStore.listSectionPlacements();
      await expect(sectionRpc(fixture, "delete", { sectionId: "Research" })).resolves.toEqual({
        error: { code: -32005, message: "Native section write rejected" },
      });
      expect(await fixture.mappingStore.listSectionPlacements()).toEqual(original);
      expect(
        await call(fixture, 216, "thread/section/move", {
          threadId: moved,
          sectionId: "Review",
        }),
      ).toHaveProperty("result");
      const review = (await fixture.mappingStore.listSectionPlacements()).find(
        ({ hostThreadId }) => hostThreadId === moved,
      );
      expect(review).toMatchObject({ section: { id: "Review" } });

      reject = false;
      incomplete = true;
      const complete = await fixture.mappingStore.listSectionPlacements();
      await expect(sectionRpc(fixture, "delete", { sectionId: "Research" })).resolves.toEqual({
        result: { status: "confirmed", sectionId: "Research", section: null, syncPending: true },
      });
      // The repeated cursor is not a complete list. Even with no fresh list,
      // the confirmed deletion is authoritative for its own section.
      expect(await fixture.mappingStore.listSectionPlacements()).toEqual(complete);
      const unsectioned = {
        id: active,
        projectId: "project-a",
        section: null,
        sectionEnteredAt: null,
      };
      expect(await call(fixture, 217, "thread/read", { threadId: active })).toMatchObject({
        result: { thread: unsectioned },
      });
      expect((await fixture.host.clientSnapshot(active)).thread).toMatchObject(unsectioned);
      expect(
        await call(fixture, 218, "thread/list", { ...pinnedList, sectionId: "Research" }),
      ).toMatchObject({ result: { data: [] } });

      incomplete = false;
      const save = vi
        .spyOn(fixture.mappingStore, "replaceSectionPlacements")
        .mockRejectedValue(new Error("Synthetic placement disk failure"));
      // Trigger the owner with a complete list, then leave its writes failing until restart.
      expect(
        await call(fixture, 219, "threadSection/update", { sectionId: "Review", name: "Review" }),
      ).toMatchObject({ result: { section: { id: "Review" } } });
      expect(await fixture.mappingStore.listSectionPlacements()).toEqual(complete);
      await expect(sectionRpc(fixture, "list", {})).resolves.toMatchObject({
        result: { sections: [{ id: "Review", threads: [{ id: "anchor" }, { id: moved }] }] },
      });
      const mappingStoreDirectory = fixture.mappingStoreDirectory;
      await closeFixture(fixture);
      save.mockRestore();
      fixture = createFixture({ mappingStoreDirectory });
      serveOfficialSections(fixture, [], { Review: ["anchor"] });
      await fixture.ready;
      await vi.waitFor(async () => {
        expect(await fixture.mappingStore.listSectionPlacements()).toEqual([review]);
      });
      expect(await call(fixture, 220, "thread/read", { threadId: active })).toMatchObject({
        result: { thread: unsectioned },
      });
      expect(await call(fixture, 221, "thread/unarchive", { threadId: archived })).toMatchObject({
        result: { thread: { id: archived, section: null } },
      });
    } finally {
      await stopFixture(fixture);
    }
  });

  it("retries placement persistence after repeated failures without replaying the delete", async () => {
    const fixture = createFixture();
    const native = serveOfficialSections(fixture, [], { Research: [] });
    try {
      const threadId = await startPiThread(fixture);
      await expect(
        sectionRpc(fixture, "move", { threadId, sectionId: "Research" }),
      ).resolves.toEqual({ result: {} });
      vi.spyOn(fixture.mappingStore, "replaceSectionPlacements")
        .mockRejectedValueOnce(new Error("Storage unavailable"))
        .mockRejectedValueOnce(new Error("Storage still unavailable"));
      await expect(sectionRpc(fixture, "delete", { sectionId: "Research" })).resolves.toMatchObject(
        {
          result: { status: "confirmed", syncPending: true },
        },
      );
      await vi.waitFor(async () => {
        expect(await fixture.mappingStore.listSectionPlacements()).toEqual([]);
      });
      expect(native.mutations).toEqual([
        { method: "threadSection/delete", params: { sectionId: "Research" } },
      ]);
    } finally {
      await stopFixture(fixture);
    }
  });

  it("reconciles an unknown delete only after a complete read and retries placement cleanup", async () => {
    const fixture = createFixture();
    let incompleteList = false;
    const native = serveOfficialSections(
      fixture,
      [],
      { Research: [] },
      {
        deleteReply: () => {
          incompleteList = true;
          return { error: { message: "Malformed reply" } };
        },
        incompleteList: () => incompleteList,
      },
    );
    try {
      const threadId = await startPiThread(fixture);
      await expect(
        sectionRpc(fixture, "move", { threadId, sectionId: "Research" }),
      ).resolves.toEqual({ result: {} });
      const original = await fixture.mappingStore.listSectionPlacements();
      vi.spyOn(fixture.mappingStore, "replaceSectionPlacements").mockRejectedValueOnce(
        new Error("Storage unavailable"),
      );
      await expect(sectionRpc(fixture, "delete", { sectionId: "Research" })).resolves.toEqual({
        result: { status: "unknown" },
      });
      expect(await fixture.mappingStore.listSectionPlacements()).toEqual(original);
      incompleteList = false;
      await vi.waitFor(async () => {
        expect(await fixture.mappingStore.listSectionPlacements()).toEqual([]);
      });
      expect(native.mutations).toEqual([
        { method: "threadSection/delete", params: { sectionId: "Research" } },
      ]);
    } finally {
      await stopFixture(fixture);
    }
  });

  it("notifies clients when a shared reconciliation retry changes stale placements", async () => {
    const fixture = createFixture({ externalOnly: true });
    let incompleteList = false;
    const native = serveOfficialSections(
      fixture,
      [],
      { Research: [] },
      { incompleteList: () => incompleteList },
    );
    const changes: number[] = [];
    const stop = fixture.host.clientEvents.subscribe((event) => {
      if (event.type === "sections-changed") changes.push(event.cursor.sequence);
    });
    try {
      await vi.waitFor(() => fixture.mappingStore.listSectionPlacements());
      await expect(sectionRpc(fixture, "list", {})).resolves.toHaveProperty("result");
      const threadId = await startPiThread(fixture);
      await expect(
        sectionRpc(fixture, "move", { threadId, sectionId: "Research" }),
      ).resolves.toEqual({ result: {} });

      changes.length = 0;
      native.deleteSection("Research");
      incompleteList = true;
      await expect(
        call(fixture, 231, "codexhost/shared-threads/sections/reconcile", {}),
      ).resolves.toEqual({ id: 231, result: { syncPending: true } });
      expect(changes).toHaveLength(1);
      expect((await fixture.host.clientSnapshot(threadId)).thread).toMatchObject({
        section: { id: "Research" },
      });

      incompleteList = false;
      await vi.waitFor(() => expect(changes).toHaveLength(2));
      expect(await fixture.mappingStore.listSectionPlacements()).toEqual([]);
      expect((await fixture.host.clientSnapshot(threadId)).thread).toMatchObject({ section: null });
      expect(native.mutations).toEqual([]);
    } finally {
      stop();
      await stopFixture(fixture);
    }
  });

  it("keeps a move made after deletion when the owner reconciles again", async () => {
    const fixture = createFixture();
    serveOfficialSections(fixture, [], { Research: [], Review: ["anchor"] });
    try {
      const threadId = await startPiThread(fixture);
      expect(
        await call(fixture, 222, "thread/section/move", { threadId, sectionId: "Research" }),
      ).toHaveProperty("result");
      const save = vi
        .spyOn(fixture.mappingStore, "replaceSectionPlacements")
        .mockRejectedValue(new Error("Synthetic placement disk failure"));
      await expect(sectionRpc(fixture, "delete", { sectionId: "Research" })).resolves.toMatchObject(
        {
          result: { status: "confirmed", syncPending: true },
        },
      );
      expect(await fixture.mappingStore.listSectionPlacements()).toMatchObject([
        { hostThreadId: threadId, section: { id: "Research" } },
      ]);
      save.mockRestore();
      expect(
        await call(fixture, 223, "thread/section/move", {
          threadId,
          sectionId: "Review",
        }),
      ).toHaveProperty("result");
      const [placement] = await fixture.mappingStore.listSectionPlacements();
      expect(placement).toMatchObject({
        hostThreadId: threadId,
        section: { id: "Review" },
      });
      expect(
        await call(fixture, 224, "threadSection/update", { sectionId: "Review", name: "Renamed" }),
      ).toHaveProperty("result");
      expect(await fixture.mappingStore.listSectionPlacements()).toMatchObject([
        { ...placement, section: { id: "Review", name: "Renamed" } },
      ]);
    } finally {
      await stopFixture(fixture);
    }
  });

  it.each(["unreachable", "RPC error"])(
    "reports pending on shared reconciliation failure (%s) despite local success",
    async (failure) => {
      const fixture = createFixture({
        sharedThreads: new SharedThreadBridge({
          connect: async () =>
            failure === "unreachable"
              ? null
              : {
                  request: async (method) =>
                    method === "codexhost/shared-threads/sections/reconcile"
                      ? { error: { code: -32601, message: "Method not found" } }
                      : { result: { threads: [] } },
                  respond: async () => undefined,
                  subscribe: () => () => undefined,
                  closed: Promise.withResolvers<undefined>().promise,
                  close: () => undefined,
                },
          delegateCreates: false,
          diagnose: () => undefined,
        }),
      });
      serveOfficialSections(fixture, [], { Research: [] });
      try {
        const threadId = await startPiThread(fixture);
        expect(
          await call(fixture, 225, "thread/section/move", { threadId, sectionId: "Research" }),
        ).toHaveProperty("result");
        await expect(
          sectionRpc(fixture, "update", { sectionId: "Research", name: "Renamed" }),
        ).resolves.toMatchObject({ result: { status: "confirmed", syncPending: true } });
        expect(await fixture.mappingStore.listSectionPlacements()).toMatchObject([
          { hostThreadId: threadId, section: { id: "Research", name: "Renamed" } },
        ]);
      } finally {
        await stopFixture(fixture);
      }
    },
  );

  it("refreshes shared rows after a different connection changes section membership or definitions", async () => {
    const fixture = createFixture({ externalOnly: true });
    const owner = new SharedThreadOwner();
    fixture.desktopOutput.pipe(owner.output, { end: false });
    owner.input.pipe(fixture.desktopInput, { end: false });
    const stock = owner.connect();
    const viewer = owner.connect();
    const bridge = new SharedThreadBridge({
      connect: async () => viewer,
      delegateCreates: true,
      diagnose: (error) => {
        throw error;
      },
    });
    serveOfficialSections(fixture, [], { Research: [], Review: [] });
    try {
      await vi.waitFor(() => fixture.mappingStore.listSectionPlacements());
      const boot = await sectionRpc(fixture, "list", {});
      expect(boot, fixture.diagnosticOutput.read()?.toString()).toHaveProperty("result");
      const threadId = await startPiThread(fixture);
      expect(
        await stock.request("thread/section/move", { threadId, sectionId: "Research" }),
      ).toHaveProperty("result");
      const list = () => bridge.list({ archived: false });
      expect(await list()).toMatchObject([{ id: threadId, section: { name: "Research" } }]);
      expect(await stock.request("threadSection/create", { name: "Empty" })).toHaveProperty(
        "result",
      );
      expect(
        await stock.request("threadSection/update", { sectionId: "new-1", name: "Still empty" }),
      ).toHaveProperty("result");
      expect(await stock.request("threadSection/delete", { sectionId: "new-1" })).toHaveProperty(
        "result",
      );
      expect(await list()).toMatchObject([{ id: threadId, section: { name: "Research" } }]);

      const move = (sectionId: string) =>
        stock.request("codexhost/thread/sections/move", { threadId, sectionId });
      expect(await move("Research")).toHaveProperty("result");
      expect(await list()).toMatchObject([{ id: threadId, section: { id: "Research" } }]);
      expect(await move("Review")).toHaveProperty("result");
      expect(await list()).toMatchObject([{ id: threadId, section: { id: "Review" } }]);
      expect(await move("Research")).toHaveProperty("result");
      expect(await list()).toMatchObject([{ id: threadId, section: { id: "Research" } }]);

      const appearance = { icon: "star", color: "red" };
      expect(
        await stock.request("threadSection/update", {
          sectionId: "Research",
          name: "New",
          appearance,
        }),
      ).toHaveProperty("result");
      expect(await list()).toMatchObject([{ id: threadId, section: { name: "New", appearance } }]);
      expect(await fixture.mappingStore.listSectionPlacements()).toMatchObject([
        { hostThreadId: threadId, section: { name: "New", appearance } },
      ]);
      vi.spyOn(fixture.mappingStore, "listSectionPlacements").mockRejectedValueOnce(
        new Error("Cannot read placements during delete"),
      );
      expect(await stock.request("threadSection/delete", { sectionId: "Research" })).toHaveProperty(
        "result",
      );
      expect(await list()).toMatchObject([{ id: threadId, section: null }]);
      await vi.waitFor(async () => {
        expect(await fixture.mappingStore.listSectionPlacements()).toEqual([]);
      });
    } finally {
      bridge.close();
      owner.close();
      await stopFixture(fixture);
    }
  });

  it("falls back to native sections when a nested shared list fails and then disconnects", async () => {
    const ended = Promise.withResolvers<undefined>();
    let online = true;
    let failList = false;
    let failNativeDefinitions = false;
    const downstream = {
      request: async (method: string, params: JsonObject): Promise<JsonObject> => {
        if (method === SHARED_THREAD_LIST_METHOD || method === "thread/list") {
          if (failList) return { error: { code: -32082, message: "Nested Thread list failed" } };
          return {
            result: {
              ...(method === SHARED_THREAD_LIST_METHOD ? { complete: true } : {}),
              data: [],
              nextCursor: null,
            },
          };
        }
        if (
          method === SHARED_THREAD_OWNERSHIP_METHOD ||
          method === "codexhost/thread/ownership/list"
        ) {
          const threadIds = params.threadIds as string[];
          return {
            result: { threads: threadIds.map((threadId) => ({ threadId, owner: "codex" })) },
          };
        }
        if (method === "codexhost/shared-threads/placements") return { result: { placements: [] } };
        return { result: {} };
      },
      respond: async () => undefined,
      subscribe: () => () => undefined,
      closed: ended.promise,
      close: () => {
        online = false;
        ended.resolve(undefined);
      },
    };
    const middle = createFixture({
      externalOnly: true,
      sharedThreads: new SharedThreadBridge({
        connect: async () => (online ? downstream : null),
        delegateCreates: false,
        diagnose: () => undefined,
      }),
    });
    const owner = new SharedThreadOwner();
    middle.desktopOutput.pipe(owner.output, { end: false });
    owner.input.pipe(middle.desktopInput, { end: false });
    const viewer = createFixture({
      sharedThreads: new SharedThreadBridge({
        connect: async () => owner.connect(),
        delegateCreates: false,
        diagnose: () => undefined,
      }),
    });
    serveOfficialSections(middle, [], { Research: [], Review: [] });
    const native = serveOfficialSections(
      viewer,
      [],
      { Research: ["official-2", "official-1"], Review: [] },
      { incompleteList: () => failNativeDefinitions },
    );
    const placement = (threadId: string, sectionId: string) => ({
      hostThreadId: hostThreadIdSchema.parse(threadId),
      section: { id: sectionId, name: sectionId, appearance: null },
      enteredAt: new Date().toISOString(),
      beforeThreadId: null,
    });
    try {
      await vi.waitFor(() => middle.mappingStore.listSectionPlacements());
      const boot = await sectionRpc(middle, "list", {});
      expect(boot, middle.diagnosticOutput.read()?.toString()).toHaveProperty("result");
      const shared = await startPiThread(middle);
      const local = await startPiThread(viewer);
      const sharedPlacements = [placement(shared, "Research")];
      const localPlacements = [placement(local, "Review")];
      await middle.mappingStore.replaceSectionPlacements(sharedPlacements);
      await viewer.mappingStore.replaceSectionPlacements(localPlacements);
      const list = (params: JsonObject = {}) => sectionRpc(viewer, "list", params);
      const complete = { requireComplete: true };
      const full = await list(complete);
      expect(full).toMatchObject({
        result: {
          sections: [
            {
              id: "Research",
              threads: [{ id: "official-2" }, { id: "official-1" }, { id: shared }],
            },
            { id: "Review", threads: [{ id: local }] },
          ],
        },
      });
      expect(full).not.toHaveProperty("result.complete");
      await expect(list()).resolves.toEqual(full);

      failList = true;
      await expect(call(viewer, 240, "thread/list", {})).resolves.toMatchObject({
        result: {
          data: expect.arrayContaining([
            expect.objectContaining({ id: shared }),
            expect.objectContaining({ id: local }),
          ]),
        },
      });
      const incomplete = {
        result: {
          sections: [
            {
              id: "Research",
              name: "Research",
              threads: [{ id: "official-2" }, { id: "official-1" }],
            },
            { id: "Review", name: "Review", threads: [] },
          ],
        },
      };
      const capable = { threadSectionsV1: true };
      const incompleteCapable = {
        result: {
          threadSectionsV1: true,
          complete: false,
          sections: incomplete.result.sections.map((section) => ({ ...section, appearance: null })),
        },
      };
      await expect(list()).resolves.toEqual(incomplete);
      await expect(list(capable)).resolves.toEqual(incompleteCapable);
      await expect(list(complete)).resolves.toMatchObject({ error: { code: -32081 } });

      downstream.close();
      await downstream.closed;
      await expect(list()).resolves.toEqual(incomplete);
      await expect(list(capable)).resolves.toEqual(incompleteCapable);
      await expect(list(complete)).resolves.toMatchObject({ error: { code: -32081 } });
      await expect(
        sectionRpc(viewer, "move", {
          threadId: "official-1",
          sectionId: "Review",
          beforeThreadId: null,
        }),
      ).resolves.toMatchObject({ error: { code: -32078 } });
      expect(native.moves).toEqual([]);
      expect(native.sectionReads).not.toContainEqual(
        expect.objectContaining({ requireComplete: expect.anything() }),
      );
      expect(await middle.mappingStore.listSectionPlacements()).toEqual(sharedPlacements);
      expect(await viewer.mappingStore.listSectionPlacements()).toEqual(localPlacements);

      failNativeDefinitions = true;
      await expect(list()).resolves.toMatchObject({ error: { code: -32081 } });
    } finally {
      await stopFixture(viewer);
      owner.close();
      await stopFixture(middle);
    }
  });

  it("lists mixed custom sections in placement order without archived or pinned members", async () => {
    const fixture = createFixture();
    serveOfficialSections(fixture, ["pinned-1"], {
      Research: ["official-2", "official-1"],
      Empty: [],
    });
    try {
      const external = await startPiThread(fixture);
      const archived = await startExternalThread(fixture, "codexhost/pi-native", 2);
      await expect(
        call(fixture, 91, "thread/section/move", {
          threadId: external,
          sectionId: "Research",
          beforeThreadId: "official-1",
        }),
      ).resolves.toEqual({ id: 91, result: {} });
      await expect(
        call(fixture, 92, "thread/section/move", { threadId: archived, sectionId: "Research" }),
      ).resolves.toEqual({ id: 92, result: {} });
      await expect(call(fixture, 93, "thread/archive", { threadId: archived })).resolves.toEqual({
        id: 93,
        result: {},
      });
      await expect(
        fixture.host.handleClientRequest("codexhost/thread/sections/list", {}),
      ).resolves.toEqual({
        result: {
          sections: [
            {
              id: "Research",
              name: "Research",
              threads: [
                { id: "official-2" },
                expect.objectContaining({ id: external, modelProvider: "codexhost" }),
                { id: "official-1" },
              ],
            },
            { id: "Empty", name: "Empty", threads: [] },
          ],
        },
      });
    } finally {
      await stopFixture(fixture);
    }
  });

  it.each(["external", "official"])(
    "preserves mixed section order when moving an %s anchor",
    async (kind) => {
      const fixture = createFixture();
      try {
        const follower = await startPiThread(fixture);
        const moving =
          kind === "external"
            ? await startExternalThread(fixture, "codexhost/pi-native", 2)
            : "official-moving";
        const targetMember = await startExternalThread(fixture, "codexhost/pi-native", 3);
        const native = serveOfficialSections(fixture, [], {
          Source:
            kind === "external"
              ? ["official-left", "official-right"]
              : ["official-left", moving, "official-right"],
          Target: ["official-target"],
        });
        const fixtureMove = (id: number, threadId: string, beforeThreadId: string) =>
          call(fixture, id, "thread/section/move", {
            threadId,
            sectionId: "Source",
            beforeThreadId,
          });
        if (kind === "external")
          expect(await fixtureMove(801, moving, "official-right")).toHaveProperty("result");
        expect(await fixtureMove(802, follower, moving)).toHaveProperty("result");
        await expect(
          sectionRpc(fixture, "move", { threadId: targetMember, sectionId: "Target" }),
        ).resolves.toEqual({ result: {} });
        const move = (sectionId: string) =>
          sectionRpc(fixture, "move", { threadId: moving, sectionId });
        await expect(move("Missing")).resolves.toMatchObject({ error: { code: -32602 } });
        await expect(move("Target")).resolves.toEqual({ result: {} });
        const order = async (id: number, sectionId: string) => {
          const { result } = await call(fixture, id, "thread/list", { ...pinnedList, sectionId });
          if (
            !result ||
            typeof result !== "object" ||
            !("data" in result) ||
            !Array.isArray(result.data)
          )
            throw new Error("Missing Thread list");
          return result.data.map((row) => row?.id);
        };
        expect(await order(803, "Source")).toEqual(["official-left", follower, "official-right"]);
        expect(await order(804, "Target")).toEqual(["official-target", targetMember, moving]);
        expect(native.moves).toEqual(
          kind === "external"
            ? []
            : [{ threadId: moving, sectionId: "Target", beforeThreadId: null }],
        );
      } finally {
        await stopFixture(fixture);
      }
    },
  );

  it("reads a new external section from snapshots and Thread reads without listing definitions", async () => {
    const fixture = createFixture();
    try {
      const threadId = await startPiThread(fixture);
      const native = serveOfficialSections(fixture, [], { Existing: [] });
      await expect(sectionRpc(fixture, "list", {})).resolves.toHaveProperty("result");
      await expect(sectionRpc(fixture, "create", { name: "New section" })).resolves.toMatchObject({
        result: { status: "confirmed", sectionId: "new-1" },
      });
      await expect(sectionRpc(fixture, "move", { threadId, sectionId: "new-1" })).resolves.toEqual({
        result: {},
      });
      const reads = native.definitionReads();
      const section = { id: "new-1", name: "New section" };
      expect((await fixture.host.clientSnapshot(threadId)).thread).toMatchObject({ section });
      expect(await call(fixture, 805, "thread/read", { threadId })).toMatchObject({
        result: { thread: { section } },
      });
      expect(native.definitionReads()).toBe(reads);
    } finally {
      await stopFixture(fixture);
    }
  });

  it("moves active unpinned Threads through the Web custom-section command", async () => {
    const fixture = createFixture();
    try {
      const external = await startPiThread(fixture);
      const secondExternal = await startExternalThread(fixture, "codexhost/pi-native", 2);
      const official = serveOfficialSections(fixture, ["pinned-thread"], {
        Research: [],
        Review: [],
      });
      const move = (threadId: string, sectionId: string | null) =>
        fixture.host.handleClientRequest("codexhost/thread/sections/move", { threadId, sectionId });
      await expect(move("official-thread", "Research")).resolves.toEqual({ result: {} });
      await expect(
        sectionRpc(fixture, "move", {
          threadId: "official-thread",
          sectionId: null,
          expectedSourceSectionId: "Review",
        }),
      ).resolves.toMatchObject({ error: { code: -32078, message: /drag source section/ } });
      await expect(move("official-thread", null)).resolves.toEqual({ result: {} });
      await expect(move(external, "Research")).resolves.toEqual({ result: {} });
      await expect(move(secondExternal, "Research")).resolves.toEqual({ result: {} });
      await expect(move(external, "Research")).resolves.toEqual({ result: {} });
      const desktop = await call(fixture, 94, "thread/list", {
        ...pinnedList,
        sectionId: "Research",
      });
      expect(desktop.result).toMatchObject({
        data: expect.arrayContaining([
          expect.objectContaining({ id: external }),
          expect.objectContaining({ id: secondExternal }),
        ]),
      });

      await expect(move(external, "Missing")).resolves.toMatchObject({ error: { code: -32602 } });
      await expect(move(external, "Review")).resolves.toEqual({ result: {} });
      const moved = await fixture.mappingStore.listSectionPlacements();
      expect(moved.find((row) => row.hostThreadId === external)?.section.id).toBe("Review");
      await expect(
        sectionRpc(fixture, "move", {
          threadId: external,
          sectionId: null,
          expectedSourceSectionId: "Research",
        }),
      ).resolves.toMatchObject({ error: { code: -32078, message: /drag source section/ } });
      expect(await fixture.mappingStore.listSectionPlacements()).toEqual(moved);
      await expect(
        sectionRpc(fixture, "move", {
          threadId: external,
          sectionId: null,
          expectedSourceSectionId: "Review",
        }),
      ).resolves.toEqual({ result: {} });
      expect(
        (await fixture.mappingStore.listSectionPlacements()).map((row) => row.hostThreadId),
      ).toEqual([secondExternal]);

      await expect(
        call(fixture, 95, "thread/section/move", { threadId: external, sectionId: PINNED }),
      ).resolves.toEqual({ id: 95, result: {} });
      await expect(move(external, "Research")).resolves.toMatchObject({ error: { code: -32078 } });
      await expect(
        call(fixture, 96, "thread/archive", { threadId: secondExternal }),
      ).resolves.toEqual({ id: 96, result: {} });
      await expect(move(secondExternal, null)).resolves.toMatchObject({ error: { code: -32078 } });
      await expect(move("pinned-thread", "Research")).resolves.toMatchObject({
        error: { code: -32078 },
      });
      await expect(move("official-thread", PINNED)).resolves.toMatchObject({
        error: { code: -32602 },
      });
      expect(official.moves).toEqual([
        { threadId: "official-thread", sectionId: "Research", beforeThreadId: null },
        { threadId: "official-thread", sectionId: null, beforeThreadId: null },
      ]);
    } finally {
      await stopFixture(fixture);
    }
  });

  it("applies precise moves to the full mixed order and skips only true no-ops", async () => {
    const fixture = createFixture();
    const native = serveOfficialSections(fixture, [], {
      Research: ["official-1", "official-2"],
      Review: ["other"],
    });
    const move = (threadId: string, sectionId: string | null, beforeThreadId?: string | null) =>
      sectionRpc(fixture, "move", {
        threadId,
        sectionId,
        ...(beforeThreadId === undefined ? {} : { beforeThreadId }),
      });
    const order = async (sectionId = "Research") => {
      const listed = (await sectionRpc(fixture, "list", {})) as {
        result: { sections: { id: string; threads: { id: string }[] }[] };
      };
      return listed.result.sections.find(({ id }) => id === sectionId)?.threads.map(({ id }) => id);
    };
    try {
      const external = await startPiThread(fixture);
      const ok = { result: {} };
      await expect(move(external, "Research")).resolves.toEqual(ok);
      expect(await order()).toEqual(["official-1", "official-2", external]);
      await expect(move("official-1", "Research", "official-2")).resolves.toEqual(ok);
      expect(native.moves).toEqual([]);
      await expect(move("official-2", "Research", null)).resolves.toEqual(ok);
      expect(native.sectionReads).toContainEqual(
        expect.objectContaining({ sectionId: "Research", sortDirection: "asc" }),
      );
      expect(await order()).toEqual(["official-1", external, "official-2"]);
      // A legacy same-section move does not depend on a complete placement view.
      const unreadablePlacements = vi
        .spyOn(fixture.mappingStore, "listSectionPlacements")
        .mockRejectedValue(new Error("placements unavailable"));
      try {
        await expect(move("official-1", "Research")).resolves.toEqual(ok);
      } finally {
        unreadablePlacements.mockRestore();
      }
      await expect(move("official-1", "Research", external)).resolves.toEqual(ok);
      expect(native.moves).toEqual([]);

      const before = await fixture.mappingStore.listSectionPlacements();
      const unavailableDisk = vi
        .spyOn(fixture.mappingStore, "replaceSectionPlacements")
        .mockRejectedValue(new Error("unexpected placement write"));
      try {
        await expect(move(external, "Research", "official-2")).resolves.toEqual(ok);
        await expect(move("official-2", "Research", null)).resolves.toEqual(ok);
        for (const [section, anchor] of [
          ["Research", external],
          ["Research", "other"],
          ["Research", "missing"],
          [null, "official-1"],
        ] as const) {
          await expect(move(external, section, anchor)).resolves.toHaveProperty("error");
        }
        await expect(move("official-1", "Research", "other")).resolves.toHaveProperty("error");
      } finally {
        unavailableDisk.mockRestore();
      }
      expect(await fixture.mappingStore.listSectionPlacements()).toEqual(before);
      expect(native.moves).toEqual([]);
      expect(await order()).toEqual(["official-1", external, "official-2"]);

      const failedSave = vi
        .spyOn(fixture.mappingStore, "replaceSectionPlacements")
        .mockRejectedValue(new Error("Cannot write exact order"));
      try {
        await expect(move("official-2", "Research", external)).resolves.toMatchObject({
          error: { message: "Thread section could not be moved" },
        });
        expect(native.moves).toEqual([]);
        expect(await order()).toEqual(["official-1", external, "official-2"]);
      } finally {
        failedSave.mockRestore();
      }

      await expect(move("official-2", "Research", external)).resolves.toEqual(ok);
      expect(await order()).toEqual(["official-1", "official-2", external]);
      expect(await call(fixture, 97, "thread/archive", { threadId: external })).toHaveProperty(
        "result",
      );
      expect(await order()).toEqual(["official-1", "official-2"]);
      // The visible last row is not last in the persisted order.
      await expect(move("official-2", "Research", null)).resolves.toEqual(ok);
      expect(await fixture.mappingStore.listSectionPlacements()).toMatchObject([
        { hostThreadId: external, beforeThreadId: "official-2" },
      ]);
      expect(await call(fixture, 98, "thread/unarchive", { threadId: external })).toHaveProperty(
        "result",
      );
      await expect(move(external, "Review", "other")).resolves.toEqual(ok);
      expect(await order()).toEqual(["official-1", "official-2"]);
      expect(await order("Review")).toEqual([external, "other"]);
      await expect(move("official-2", "Review", external)).resolves.toEqual(ok);
      expect(await order()).toEqual(["official-1"]);
      expect(await order("Review")).toEqual(["official-2", external, "other"]);
      expect(native.moves).toEqual([
        { threadId: "official-2", sectionId: "Review", beforeThreadId: "other" },
      ]);
    } finally {
      await stopFixture(fixture);
    }
  });

  it("serves external reads and the shared catalog without a native section list", async () => {
    const fixture = createFixture({ externalOnly: true });
    let showReview = false;
    let offline = false;
    let offlineReads = 0;
    serveOfficialSections(
      fixture,
      [],
      { Research: [], Review: [] },
      {
        listIncludes: (id) => id !== "Review" || showReview,
        incompleteList: () => {
          if (offline) offlineReads++;
          return offline;
        },
      },
    );
    try {
      await vi.waitFor(() => fixture.mappingStore.listSectionPlacements());
      const boot = await sectionRpc(fixture, "list", {});
      expect(boot, fixture.diagnosticOutput.read()?.toString()).toHaveProperty("result");
      const external = await startPiThread(fixture);
      const pinned = await startExternalThread(fixture, "codexhost/pi-native", 2);
      expect(
        await call(fixture, 301, "thread/section/move", { threadId: pinned, sectionId: PINNED }),
      ).toHaveProperty("result");
      expect(
        await sectionRpc(fixture, "update", { sectionId: "Research", name: "Research" }),
      ).toHaveProperty("result");
      showReview = true;
      expect(
        await sectionRpc(fixture, "move", { threadId: external, sectionId: "Review" }),
      ).toHaveProperty("result");
      offline = true;
      expect(
        await call(fixture, 302, "thread/section/move", { threadId: pinned, sectionId: null }),
      ).toHaveProperty("result");
      expect(await fixture.mappingStore.listSectionPlacements()).toMatchObject([
        { hostThreadId: external, section: { id: "Review" } },
      ]);
      const thread = { id: external, section: { id: "Review" } };
      expect(await call(fixture, 303, "thread/read", { threadId: external })).toMatchObject({
        result: { thread },
      });
      expect(await call(fixture, 304, "thread/resume", { threadId: external })).toMatchObject({
        result: { thread },
      });
      expect((await fixture.host.clientSnapshot(external)).thread).toMatchObject(thread);
      const list = await call(fixture, 305, "thread/list", { archived: false });
      const rows = (list.result as { data: JsonObject[] } | undefined)?.data;
      expect(rows?.find((row) => row.id === external)).toMatchObject(thread);
      expect(offlineReads).toBe(0);
    } finally {
      await stopFixture(fixture);
    }
  });

  it.each([
    { name: "removal", sectionId: null },
    { name: "move into another section", sectionId: "Review" },
    { name: "move before an anchor", sectionId: "Review", beforeThreadId: "N4" },
    { name: "reorder within the same section", sectionId: "Research", beforeThreadId: "N1" },
    { name: "move superseded by native order", sectionId: "Review", changed: "native" },
    { name: "move superseded by external anchors", sectionId: "Review", changed: "external" },
  ])("checks a retried $name without replaying the native move", async (scenario) => {
    const { sectionId, beforeThreadId, changed } = scenario;
    const fixture = createFixture();
    const native = serveOfficialSections(fixture, [], {
      Research: ["N1", "N2", "N3"],
      Review: ["N4"],
    });
    try {
      const external = await startPiThread(fixture);
      await expect(
        sectionRpc(fixture, "move", {
          threadId: external,
          sectionId: "Research",
          beforeThreadId: "N2",
        }),
      ).resolves.toEqual({ result: {} });
      const readPlacements = () => fixture.mappingStore.listSectionPlacements();
      const original = await readPlacements();
      const save = vi
        .spyOn(fixture.mappingStore, "replaceSectionPlacements")
        .mockRejectedValueOnce(new Error("Storage offline"))
        .mockRejectedValueOnce(new Error("Storage still offline"));
      const retry = (verifySource = false) =>
        sectionRpc(fixture, "move", {
          threadId: "N2",
          sectionId,
          ...(beforeThreadId === undefined ? {} : { beforeThreadId }),
          ...(verifySource ? { expectedSourceSectionId: "Research" } : {}),
        });
      const partial = {
        error: { code: -32081, message: expect.stringContaining("Native Thread moved") },
      };
      await expect(retry(sectionId === null)).resolves.toMatchObject(partial);
      expect(await readPlacements()).toEqual(original);
      if (sectionId === "Research") {
        await expect(sectionRpc(fixture, "list", {})).resolves.toMatchObject({
          result: {
            sections: expect.arrayContaining([
              expect.objectContaining({
                id: "Research",
                threads: [external, "N2", "N1", "N3"].map((id) => expect.objectContaining({ id })),
              }),
            ]),
          },
        });
      }

      if (changed === "native") {
        await expect(
          call(fixture, 228, "thread/section/move", {
            threadId: "N4",
            sectionId: "Review",
            beforeThreadId: null,
          }),
        ).resolves.toHaveProperty("result");
      } else if (changed === "external") {
        await fixture.mappingStore.replaceSectionPlacements(
          original.map((placement) => ({ ...placement, beforeThreadId: "N1" })),
        );
      }

      if (changed) {
        const superseding = await readPlacements();
        await expect(retry()).resolves.toMatchObject(partial);
        expect(await readPlacements()).toEqual(superseding);
      } else {
        await expect(retry(sectionId === null)).resolves.toEqual({ result: {} });
        expect(await readPlacements()).toMatchObject([
          { hostThreadId: external, section: { id: "Research" }, beforeThreadId: "N3" },
        ]);
        save.mockRejectedValue(new Error("Storage offline again"));
        await expect(retry()).resolves.toEqual({ result: {} });
      }
      const moves =
        changed === "native"
          ? native.moves.filter(({ threadId }) => threadId === "N2")
          : native.moves;
      expect(moves).toEqual([
        { threadId: "N2", sectionId, beforeThreadId: beforeThreadId ?? null },
      ]);
    } finally {
      await stopFixture(fixture);
    }
  });

  it("reads back an unacknowledged native-only move without resending it", async () => {
    const fixture = createFixture();
    const submitted = Promise.withResolvers<undefined>();
    const native = serveOfficialSections(
      fixture,
      [],
      { Research: ["N1"], Review: ["N2"] },
      {
        loseMoveReply: () => {
          submitted.resolve(undefined);
          return true;
        },
      },
    );
    try {
      await fixture.ready;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const move = { threadId: "N1", sectionId: "Review", beforeThreadId: "N2" };
      writeRequest(fixture.desktopInput, { id: 229, method: "thread/section/move", params: move });
      await submitted.promise;
      await vi.advanceTimersByTimeAsync(30_000);
      vi.useRealTimers();
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 229)),
      ).resolves.toEqual({
        id: 229,
        result: {},
      });
      expect(native.moves).toEqual([move]);
      expect(native.sectionReads).toContainEqual(expect.objectContaining({ sectionId: "Review" }));
    } finally {
      vi.useRealTimers();
      await stopFixture(fixture);
    }
  });

  it.each([true, false])(
    "reads back a timed-out native removal without replaying it (committed: %s)",
    async (committed) => {
      const fixture = createFixture();
      const submitted = Promise.withResolvers<undefined>();
      const native = serveOfficialSections(
        fixture,
        [],
        { Research: ["N1", "N2", "N3"] },
        {
          loseMoveReply: () => {
            submitted.resolve(undefined);
            return committed;
          },
        },
      );
      try {
        const external = await startPiThread(fixture);
        await expect(
          sectionRpc(fixture, "move", {
            threadId: external,
            sectionId: "Research",
            beforeThreadId: "N2",
          }),
        ).resolves.toEqual({ result: {} });
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const result = sectionRpc(fixture, "move", { threadId: "N2", sectionId: null });
        await submitted.promise;
        await vi.advanceTimersByTimeAsync(30_000);
        if (committed) {
          await expect(result).resolves.toEqual({ result: {} });
        } else {
          await expect(result).resolves.toMatchObject({
            error: { code: -32081, message: expect.stringContaining("outcome is unknown") },
          });
        }
        expect(
          native.sectionReads.filter(({ sectionId }) => sectionId === "Research"),
        ).toHaveLength(3);
        expect(native.moves).toEqual([{ threadId: "N2", sectionId: null, beforeThreadId: null }]);
        expect(await fixture.mappingStore.listSectionPlacements()).toMatchObject([
          { hostThreadId: external, beforeThreadId: committed ? "N3" : "N2" },
        ]);
      } finally {
        vi.useRealTimers();
        await stopFixture(fixture);
      }
    },
  );

  it("rejects split-owner anchors and source or destination members before either owner writes", async () => {
    const ownerFixture = createFixture({ externalOnly: true });
    const owner = new SharedThreadOwner();
    ownerFixture.desktopOutput.pipe(owner.output, { end: false });
    owner.input.pipe(ownerFixture.desktopInput, { end: false });
    const ownerNative = serveOfficialSections(ownerFixture, [], { Research: [], Review: [] });
    let firstConnection = true;
    let sharedSocketReady = false;
    const local = createFixture({
      sharedThreads: new SharedThreadBridge({
        connect: async () => {
          if (firstConnection) {
            firstConnection = false;
            throw new Error("Shared Unix socket refused the connection");
          }
          return sharedSocketReady ? owner.connect() : null;
        },
        delegateCreates: false,
        diagnose: () => undefined,
      }),
    });
    const localNative = serveOfficialSections(local, [], {
      Research: ["local-thread"],
      Review: ["local-review"],
      Empty: [],
    });
    try {
      await vi.waitFor(() => ownerFixture.mappingStore.listSectionPlacements());
      expect(await sectionRpc(ownerFixture, "list", {})).toHaveProperty("result");
      const shared = await startPiThread(ownerFixture);
      expect(
        await sectionRpc(ownerFixture, "move", { threadId: shared, sectionId: "Research" }),
      ).toHaveProperty("result");
      const before = await ownerFixture.mappingStore.listSectionPlacements();
      const move = (params: JsonObject) => sectionRpc(local, "move", params);
      await expect(
        move({ threadId: "local-review", sectionId: "Research" }),
      ).resolves.toMatchObject({
        error: { code: -32078, message: expect.stringContaining("across owners") },
      });
      sharedSocketReady = true;
      await expect(move({ threadId: "local-thread", sectionId: "Research" })).resolves.toEqual({
        result: {},
      });
      await expect(move({ threadId: shared, sectionId: "Research" })).resolves.toEqual({
        result: {},
      });
      for (const params of [
        { threadId: "local-thread", sectionId: "Research", beforeThreadId: shared },
        { threadId: "local-thread", sectionId: "Research", beforeThreadId: null },
        { threadId: "local-thread", sectionId: "Review" },
        { threadId: "local-review", sectionId: "Research" },
        { threadId: shared, sectionId: "Review" },
      ]) {
        await expect(move(params)).resolves.toMatchObject({
          error: { code: -32078, message: expect.stringContaining("across owners") },
        });
      }
      expect(localNative.moves).toEqual([]);
      expect(ownerNative.moves).toEqual([]);
      expect(await local.mappingStore.listSectionPlacements()).toEqual([]);
      expect(await ownerFixture.mappingStore.listSectionPlacements()).toEqual(before);
      await expect(move({ threadId: "local-review", sectionId: "Empty" })).resolves.toEqual({
        result: {},
      });
    } finally {
      await stopFixture(local);
      owner.close();
      await stopFixture(ownerFixture);
    }
  });

  it.each([true, false])(
    "uses Desktop's native Owner for section moves and pins when the peer is separate or offline (offline: %s)",
    async (offline) => {
      const ended = Promise.withResolvers<undefined>();
      const peerRequest = vi.fn(async (method: string): Promise<JsonObject> => {
        if (method === "codexhost/shared-threads/sections/watch") return { result: {} };
        if (method === "codexhost/thread/ownership/list") return { result: { threads: [] } };
        return { error: { code: -32601, message: "Not owned by the shared Host" } };
      });
      const fixture = createFixture({
        sharedThreads: new SharedThreadBridge({
          connect: async () =>
            offline
              ? null
              : {
                  request: peerRequest,
                  respond: async () => undefined,
                  subscribe: () => () => undefined,
                  closed: ended.promise,
                  close: () => ended.resolve(undefined),
                },
          delegateCreates: true,
          diagnose: () => undefined,
        }),
      });
      const native = serveOfficialSections(fixture, [], { Research: ["local"], Review: [] });
      try {
        const move = { threadId: "local", sectionId: "Review" };
        await expect(call(fixture, 230, "thread/section/move", move)).resolves.toEqual({
          id: 230,
          result: {},
        });
        await expect(
          call(fixture, 231, "codexhost/thread/pins/set", { threadId: "local", pinned: true }),
        ).resolves.toEqual({ id: 231, result: { threadIds: ["local"] } });
        expect(native.moves).toEqual([
          move,
          { threadId: "local", sectionId: PINNED, beforeThreadId: null },
        ]);
      } finally {
        await stopFixture(fixture);
      }
    },
  );

  it("preserves a shared Owner rejection and never replays a lost shared write locally", async () => {
    const ended = Promise.withResolvers<undefined>();
    const rejection = { code: -32602, message: "Owner rejected the move" };
    const fixture = createFixture({
      sharedThreads: new SharedThreadBridge({
        connect: async () => ({
          request: async (method) => {
            if (method === "thread/section/move") return { error: rejection };
            if (method === "codexhost/thread/pins/set") throw new Error("Owner disconnected");
            return { result: {} };
          },
          respond: async () => undefined,
          subscribe: () => () => undefined,
          closed: ended.promise,
          close: () => ended.resolve(undefined),
        }),
        delegateCreates: true,
        ownsNativeSections: true,
        diagnose: () => undefined,
      }),
    });
    const native = serveOfficialSections(fixture, [], { Research: ["local"], Review: [] });
    try {
      await expect(
        call(fixture, 232, "thread/section/move", { threadId: "local", sectionId: "Review" }),
      ).resolves.toEqual({ id: 232, error: rejection });
      await expect(
        call(fixture, 233, "codexhost/thread/pins/set", { threadId: "local", pinned: true }),
      ).resolves.toEqual({ id: 233, error: { code: -32090, message: "Owner disconnected" } });
      expect(native.moves).toEqual([]);
    } finally {
      await stopFixture(fixture);
    }
  });

  it("pins, orders, reads and unpins an External Thread beside official Threads", async () => {
    const fixture = createFixture();
    const threadId = await startPiThread(fixture);
    const official = serveOfficialSections(fixture, ["official-1"]);

    await expect(
      call(fixture, 101, "thread/section/move", {
        threadId,
        sectionId: PINNED,
        beforeThreadId: "official-1",
      }),
    ).resolves.toEqual({ id: 101, result: {} });
    expect(official.moves).toEqual([]);

    const read = await call(fixture, 102, "thread/read", { threadId });
    expect(read.result).toMatchObject({
      thread: {
        id: threadId,
        section: { id: PINNED, name: "Pinned", appearance: null },
        sectionEnteredAt: expect.any(Number),
      },
    });

    const listed = await call(fixture, 103, "thread/list", pinnedList);
    expect(((listed.result as JsonObject).data as JsonObject[]).map((row) => row.id)).toEqual([
      threadId,
      "official-1",
    ]);

    // Official Thread dragged before the External Thread: the official order only sees officials.
    await expect(
      call(fixture, 104, "thread/section/move", {
        threadId: "official-2",
        sectionId: PINNED,
        beforeThreadId: threadId,
      }),
    ).resolves.toEqual({ id: 104, result: {} });
    expect(official.moves).toEqual([
      { threadId: "official-2", sectionId: PINNED, beforeThreadId: "official-1" },
    ]);
    const reordered = await call(fixture, 105, "thread/list", pinnedList);
    expect(((reordered.result as JsonObject).data as JsonObject[]).map((row) => row.id)).toEqual([
      "official-2",
      threadId,
      "official-1",
    ]);

    await expect(
      call(fixture, 106, "thread/section/move", { threadId, sectionId: null }),
    ).resolves.toEqual({ id: 106, result: {} });
    const unpinned = await call(fixture, 107, "thread/read", { threadId });
    expect(unpinned.result).toMatchObject({
      thread: { id: threadId, section: null, sectionEnteredAt: null },
    });
    const remaining = await call(fixture, 108, "thread/list", pinnedList);
    expect(((remaining.result as JsonObject).data as JsonObject[]).map((row) => row.id)).toEqual([
      "official-2",
      "official-1",
    ]);
    await stopFixture(fixture);
  });

  it("reports the saved section on resume and unarchive responses", async () => {
    const fixture = createFixture();
    const threadId = await startPiThread(fixture);
    serveOfficialSections(fixture, []);
    await call(fixture, 121, "thread/section/move", { threadId, sectionId: PINNED });
    const pinned = { section: { id: PINNED, name: "Pinned", appearance: null } };

    const resumed = await call(fixture, 122, "thread/resume", { threadId });
    expect(resumed.result).toMatchObject({ thread: { id: threadId, ...pinned } });

    await expect(call(fixture, 123, "thread/archive", { threadId })).resolves.toEqual({
      id: 123,
      result: {},
    });
    const unarchived = await call(fixture, 124, "thread/unarchive", { threadId });
    expect(unarchived.result).toMatchObject({ thread: { id: threadId, ...pinned } });
    await stopFixture(fixture);
  });

  it.each([false, true])(
    "keeps section placement when metadata changes (restarted: %s)",
    async (restarted) => {
      let fixture = createFixture();
      const threadId = await startPiThread(fixture);
      serveOfficialSections(fixture, []);
      await call(fixture, 131, "thread/section/move", { threadId, sectionId: PINNED });
      const read = await call(fixture, 132, "thread/read", { threadId });
      const { section, sectionEnteredAt } = (read.result as JsonObject).thread as JsonObject;

      if (restarted) {
        const mappingStoreDirectory = fixture.mappingStoreDirectory;
        await closeFixture(fixture);
        fixture = createFixture({ mappingStoreDirectory });
        serveOfficialSections(fixture, []);
      }

      try {
        const updated = await call(fixture, 133, "thread/metadata/update", {
          threadId,
          projectId: "project-a",
          daybreakEnabled: true,
          gitInfo: { branch: "main" },
        });
        const expectedThread = {
          id: threadId,
          projectId: "project-a",
          daybreakEnabled: true,
          gitInfo: { branch: "main" },
          section,
          sectionEnteredAt,
        };
        expect(updated.result).toMatchObject({ thread: expectedThread });

        const listed = await call(fixture, 134, "thread/list", {
          ...pinnedList,
          projectId: "project-a",
        });
        expect((listed.result as JsonObject).data).toMatchObject([expectedThread]);
        const excluded = await call(fixture, 135, "thread/list", {
          ...pinnedList,
          projectId: "project-b",
        });
        expect((excluded.result as JsonObject).data).toEqual([]);

        await call(fixture, 136, "thread/section/move", { threadId, sectionId: null });
        const unpinned = await call(fixture, 137, "thread/metadata/update", {
          threadId,
          daybreakEnabled: false,
        });
        expect(unpinned.result).toMatchObject({
          thread: {
            ...expectedThread,
            daybreakEnabled: false,
            section: null,
            sectionEnteredAt: null,
          },
        });
      } finally {
        await stopFixture(fixture);
      }
    },
  );

  it("returns the official error for a missing section", async () => {
    const fixture = createFixture();
    const threadId = await startPiThread(fixture);
    serveOfficialSections(fixture, []);
    await expect(
      call(fixture, 111, "thread/section/move", {
        threadId,
        sectionId: "019b0000-0000-7000-8000-00000000dead",
      }),
    ).resolves.toEqual({
      id: 111,
      error: {
        code: -32600,
        message: "section 019b0000-0000-7000-8000-00000000dead does not exist",
      },
    });
    await stopFixture(fixture);
  });

  it("supports full local section CRUD and External Thread moves without official Codex", async () => {
    const unavailableScope = () =>
      new OfficialRuntimeScope({
        permanentHome: "/synthetic/missing-codex-home",
        diagnosticOutput: new PassThrough(),
        createBackend: () => {
          throw new OfficialStartupError("no compatible Codex executable found");
        },
      });
    let scope = unavailableScope();
    let fixture = createFixture({ externalOnly: true, officialRuntimeScope: scope });
    try {
      await vi.waitFor(() => fixture.mappingStore.listSectionDefinitions());
      const t1 = await startPiThread(fixture);
      const t2 = await startExternalThread(fixture, "codexhost/pi-native", 2);

      // Listing succeeds without official Codex and still advertises threadSectionsV1.
      await expect(
        sectionRpc(fixture, "list", { threadSectionsV1: true, requireComplete: true }),
      ).resolves.toEqual({
        result: { threadSectionsV1: true, officialUnavailable: true, sections: [] },
      });

      // Native Desktop threadSection/create must not silently fall back to Host-local definitions.
      await expect(
        call(fixture, 301, "threadSection/create", { name: "Desktop Only" }),
      ).resolves.toMatchObject({
        id: 301,
        error: { code: -32093 },
      });
      expect(await fixture.mappingStore.listSectionDefinitions()).toEqual([]);

      // Creating a section persists locally and returns confirmed.
      const created = (await sectionRpc(fixture, "create", { name: " Local Work " })) as {
        result: {
          status: string;
          sectionId: string;
          syncPending: boolean;
          section: { id: string; name: string; appearance: null };
        };
      };
      expect(created.result).toMatchObject({
        status: "confirmed",
        syncPending: false,
        section: { name: "Local Work", appearance: null },
      });
      const localId = created.result.sectionId;
      expect(await fixture.mappingStore.listSectionDefinitions()).toEqual([created.result.section]);

      // Move external threads into the local section and reorder them without official Codex.
      await expect(
        sectionRpc(fixture, "move", { threadId: t1, sectionId: localId, beforeThreadId: null }),
      ).resolves.toEqual({ result: {} });
      await expect(
        sectionRpc(fixture, "move", { threadId: t2, sectionId: localId, beforeThreadId: t1 }),
      ).resolves.toEqual({ result: {} });
      await expect(
        sectionRpc(fixture, "list", { threadSectionsV1: true, requireComplete: true }),
      ).resolves.toMatchObject({
        result: {
          threadSectionsV1: true,
          sections: [
            {
              id: localId,
              name: "Local Work",
              appearance: null,
              threads: [expect.objectContaining({ id: t2 }), expect.objectContaining({ id: t1 })],
            },
          ],
        },
      });

      // Moving an official thread while official Codex is unavailable fails explicitly.
      await expect(
        sectionRpc(fixture, "move", {
          threadId: "official-thread-1",
          sectionId: localId,
          beforeThreadId: null,
        }),
      ).resolves.toMatchObject({ error: { code: -32081 } });

      // Rename + appearance update persists locally and updates placements.
      const appearance = { icon: "star", color: "amber" };
      await expect(
        sectionRpc(fixture, "update", { sectionId: localId, name: "Renamed", appearance }),
      ).resolves.toEqual({
        result: {
          status: "confirmed",
          sectionId: localId,
          syncPending: false,
          section: { id: localId, name: "Renamed", appearance },
        },
      });

      // Restart preserves local sections and placements; diagnostics carry sanitized cause.
      const diagnostics = fixture.diagnosticOutput.read()?.toString() ?? "";
      expect(diagnostics).toContain("no compatible Codex executable found");
      const mappingStoreDirectory = fixture.mappingStoreDirectory;
      await closeFixture(fixture);
      await scope.close();

      scope = unavailableScope();
      fixture = createFixture({
        externalOnly: true,
        mappingStoreDirectory,
        officialRuntimeScope: scope,
      });
      await vi.waitFor(() => fixture.mappingStore.listSectionDefinitions());
      await expect(
        sectionRpc(fixture, "list", { threadSectionsV1: true, requireComplete: true }),
      ).resolves.toMatchObject({
        result: {
          threadSectionsV1: true,
          sections: [
            {
              id: localId,
              name: "Renamed",
              appearance,
              threads: [expect.objectContaining({ id: t2 }), expect.objectContaining({ id: t1 })],
            },
          ],
        },
      });

      // Deleting the local section removes it and cleans up placements.
      await expect(sectionRpc(fixture, "delete", { sectionId: localId })).resolves.toEqual({
        result: { status: "confirmed", sectionId: localId, section: null, syncPending: false },
      });
      expect(await fixture.mappingStore.listSectionDefinitions()).toEqual([]);
      expect(await fixture.mappingStore.listSectionPlacements()).toEqual([]);

      // Non-official errors must not leak arbitrary error.cause payloads into diagnosticOutput.
      const listSpy = vi
        .spyOn(fixture.mappingStore, "listSectionDefinitions")
        .mockRejectedValueOnce(
          new Error("Synthetic store failure", {
            cause: new Error('{"access_token":"ghp_secret_leak_check_12345"}'),
          }),
        );
      await expect(sectionRpc(fixture, "list", { threadSectionsV1: true })).resolves.toMatchObject({
        error: { code: -32081 },
      });
      listSpy.mockRestore();
      const leakCheckDiagnostics = fixture.diagnosticOutput.read()?.toString() ?? "";
      expect(leakCheckDiagnostics).toContain("Synthetic store failure");
      expect(leakCheckDiagnostics).not.toContain("ghp_secret_leak_check_12345");
      expect(leakCheckDiagnostics).not.toContain("access_token");
    } finally {
      await stopFixture(fixture);
      await scope.close();
    }
  });

  it("preserves unrelated sibling external anchors when moving out of an official section during an outage", async () => {
    let fixture = createFixture();
    serveOfficialSections(fixture, [], { Official: ["official-X", "official-Y"] });
    try {
      await fixture.ready;
      const extA = await startPiThread(fixture);
      const extB = await startExternalThread(fixture, "codexhost/pi-native", 2);
      const extC = await startExternalThread(fixture, "codexhost/pi-native", 3);

      // Build mixed official section order: [extC, extA, official-X, extB, official-Y].
      await expect(
        sectionRpc(fixture, "move", {
          threadId: extA,
          sectionId: "Official",
          beforeThreadId: "official-X",
        }),
      ).resolves.toEqual({ result: {} });
      await expect(
        sectionRpc(fixture, "move", {
          threadId: extC,
          sectionId: "Official",
          beforeThreadId: extA,
        }),
      ).resolves.toEqual({ result: {} });
      await expect(
        sectionRpc(fixture, "move", {
          threadId: extB,
          sectionId: "Official",
          beforeThreadId: "official-Y",
        }),
      ).resolves.toEqual({ result: {} });

      await fixture.mappingStore.createSectionDefinition({
        id: "local-dest",
        name: "Local Dest",
        appearance: null,
      });

      // Official Codex goes unavailable; move extA from Official into local-dest.
      const mappingStoreDirectory = fixture.mappingStoreDirectory;
      await closeFixture(fixture);

      const outageScope = new OfficialRuntimeScope({
        permanentHome: "/synthetic/missing-codex-home",
        diagnosticOutput: new PassThrough(),
        createBackend: () => {
          throw new OfficialStartupError("no compatible Codex executable found");
        },
      });
      fixture = createFixture({
        externalOnly: true,
        mappingStoreDirectory,
        officialRuntimeScope: outageScope,
      });
      try {
        await vi.waitFor(() => fixture.mappingStore.listSectionDefinitions());
        await expect(
          sectionRpc(fixture, "move", {
            threadId: extA,
            sectionId: "local-dest",
            beforeThreadId: null,
          }),
        ).resolves.toEqual({ result: {} });

        // Sibling extB must retain its official anchor (official-Y); extC inherits extA's anchor (official-X).
        const placements = await fixture.mappingStore.listSectionPlacements();
        expect(placements.find((p) => p.hostThreadId === extB)?.beforeThreadId).toBe("official-Y");
        expect(placements.find((p) => p.hostThreadId === extC)?.beforeThreadId).toBe("official-X");
        expect(placements.find((p) => p.hostThreadId === extA)?.section.id).toBe("local-dest");
      } finally {
        await closeFixture(fixture);
        await outageScope.close();
      }

      // When official recovers, Official preserves exact order [extC, official-X, extB, official-Y].
      fixture = createFixture({ mappingStoreDirectory });
      serveOfficialSections(fixture, [], { Official: ["official-X", "official-Y"] });
      await fixture.ready;
      await expect(
        sectionRpc(fixture, "list", { threadSectionsV1: true, requireComplete: true }),
      ).resolves.toMatchObject({
        result: {
          threadSectionsV1: true,
          sections: [
            {
              id: "Official",
              threads: [
                expect.objectContaining({ id: extC }),
                { id: "official-X" },
                expect.objectContaining({ id: extB }),
                { id: "official-Y" },
              ],
            },
            {
              id: "local-dest",
              threads: [expect.objectContaining({ id: extA })],
            },
          ],
        },
      });
    } finally {
      await stopFixture(fixture);
    }
  });

  it("reads official section order after native thread/section/move starts official Codex on demand", async () => {
    const fixture = createFixture({ externalOnly: true });
    serveOfficialSections(fixture, [], { Official: ["official-1", "official-2"] });
    try {
      await vi.waitFor(() => fixture.mappingStore.listSectionDefinitions());
      // Official backend has not started yet on a cold externalOnly Host.
      expect(fixture.spawnOfficial).not.toHaveBeenCalled();

      writeRequest(fixture.desktopInput, {
        id: 401,
        method: "thread/start",
        params: { model: "codexhost/pi-native", cwd: "/synthetic" },
      });
      const started = await fixture.collector.waitFor((message) => requestId(message, 401));
      const externalId = String(((started.result as JsonObject).thread as JsonObject).id);
      expect(fixture.spawnOfficial).not.toHaveBeenCalled();

      // Native thread/section/move starts official Codex on demand via findOfficialSection
      // and must read the live official member order so anchoring before official-2 succeeds.
      await expect(
        call(fixture, 402, "thread/section/move", {
          threadId: externalId,
          sectionId: "Official",
          beforeThreadId: "official-2",
        }),
      ).resolves.toEqual({ id: 402, result: {} });
      expect(fixture.spawnOfficial).toHaveBeenCalledOnce();

      await expect(
        sectionRpc(fixture, "list", { threadSectionsV1: true, requireComplete: true }),
      ).resolves.toMatchObject({
        result: {
          threadSectionsV1: true,
          sections: [
            {
              id: "Official",
              threads: [
                { id: "official-1" },
                expect.objectContaining({ id: externalId }),
                { id: "official-2" },
              ],
            },
          ],
        },
      });
    } finally {
      await stopFixture(fixture);
    }
  });

  it("merges official and local sections when official Codex is available and keeps official placements intact during outages", async () => {
    let fixture = createFixture();
    let native = serveOfficialSections(fixture, [], { Official: ["official-1"] });
    try {
      await fixture.ready;
      const inOfficial = await startPiThread(fixture);
      const inLocal = await startExternalThread(fixture, "codexhost/pi-native", 2);

      // Seed a local section definition (as if created while official was unavailable).
      await fixture.mappingStore.createSectionDefinition({
        id: "local-section-1",
        name: "Local Only",
        appearance: null,
      });

      // Place one external thread in the official section and one in the local section.
      await expect(
        sectionRpc(fixture, "move", {
          threadId: inOfficial,
          sectionId: "Official",
          beforeThreadId: "official-1",
        }),
      ).resolves.toEqual({ result: {} });
      await expect(
        sectionRpc(fixture, "move", {
          threadId: inLocal,
          sectionId: "local-section-1",
          beforeThreadId: null,
        }),
      ).resolves.toEqual({ result: {} });

      // Moving an official thread into a local-only section is rejected.
      await expect(
        sectionRpc(fixture, "move", {
          threadId: "official-1",
          sectionId: "local-section-1",
          beforeThreadId: null,
        }),
      ).resolves.toMatchObject({ error: { code: -32602 } });

      // Listing merges official + local sections without querying official rows for local-only sections.
      await expect(
        sectionRpc(fixture, "list", { threadSectionsV1: true, requireComplete: true }),
      ).resolves.toMatchObject({
        result: {
          threadSectionsV1: true,
          sections: [
            {
              id: "Official",
              name: "Official",
              threads: [expect.objectContaining({ id: inOfficial }), { id: "official-1" }],
            },
            {
              id: "local-section-1",
              name: "Local Only",
              threads: [expect.objectContaining({ id: inLocal })],
            },
          ],
        },
      });
      expect(native.sectionReads.some((params) => params.sectionId === "local-section-1")).toBe(
        false,
      );

      // Updating a local section updates locally without calling official threadSection/update.
      await expect(
        sectionRpc(fixture, "update", { sectionId: "local-section-1", name: "Local Updated" }),
      ).resolves.toMatchObject({
        result: { status: "confirmed", section: { id: "local-section-1", name: "Local Updated" } },
      });
      expect(native.mutations).toEqual([]);

      // Simulate official Codex going unavailable: list returns local sections without pruning official placements.
      const mappingStoreDirectory = fixture.mappingStoreDirectory;
      await closeFixture(fixture);

      const outageScope = new OfficialRuntimeScope({
        permanentHome: "/synthetic/missing-codex-home",
        diagnosticOutput: new PassThrough(),
        createBackend: () => {
          throw new OfficialStartupError("no compatible Codex executable found");
        },
      });
      fixture = createFixture({
        externalOnly: true,
        mappingStoreDirectory,
        officialRuntimeScope: outageScope,
      });
      try {
        await vi.waitFor(() => fixture.mappingStore.listSectionDefinitions());
        await expect(
          sectionRpc(fixture, "list", { threadSectionsV1: true, requireComplete: true }),
        ).resolves.toMatchObject({
          result: {
            threadSectionsV1: true,
            sections: [
              {
                id: "local-section-1",
                name: "Local Updated",
                threads: [expect.objectContaining({ id: inLocal })],
              },
            ],
          },
        });
        // Official section placement is still preserved in placements.json!
        expect(await fixture.mappingStore.listSectionPlacements()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              hostThreadId: inOfficial,
              section: expect.objectContaining({ id: "Official" }),
            }),
          ]),
        );
      } finally {
        await closeFixture(fixture);
        await outageScope.close();
      }

      // When official recovers, both Official (with inOfficial) and local-section-1 reappear intact.
      fixture = createFixture({ mappingStoreDirectory });
      native = serveOfficialSections(fixture, [], { Official: ["official-1"] });
      await fixture.ready;
      await expect(
        sectionRpc(fixture, "list", { threadSectionsV1: true, requireComplete: true }),
      ).resolves.toMatchObject({
        result: {
          threadSectionsV1: true,
          sections: [
            {
              id: "Official",
              threads: [expect.objectContaining({ id: inOfficial }), { id: "official-1" }],
            },
            {
              id: "local-section-1",
              name: "Local Updated",
              threads: [expect.objectContaining({ id: inLocal })],
            },
          ],
        },
      });
    } finally {
      await stopFixture(fixture);
    }
  });
});
