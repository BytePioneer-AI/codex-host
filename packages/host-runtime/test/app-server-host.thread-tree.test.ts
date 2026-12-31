import {
  HOST_EXTENSIONS_RPC,
  THREAD_TREE_ATTACH_METHOD,
  THREAD_TREE_DETACH_METHOD,
  clientThreadTreeAttachResultSchema,
  clientThreadTreeDetachResultSchema,
  harnessIdSchema,
  hostThreadIdSchema,
  threadHandoffMetadataSchema,
  threadTreeSnapshotSchema,
  threadTreeWatchResultSchema,
  THREAD_TREE_WATCH_METHOD,
  THREAD_TREE_SNAPSHOT_METHOD,
} from "@codexhost/shared-contracts";
import { limitTreeParents } from "../src/thread-tree-watch.js";
import { DelegationControlRegistry } from "../src/delegation-control-registry.js";
import type { DelegationControlRegistration } from "../src/delegation-types.js";
import type { JsonObject } from "@codexhost/protocol-core";
import { afterEach, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";
import { OfficialAdmissionError } from "../src/codex-runtime/official-work-gate.js";
import {
  createOwnedConnectionBackend,
  OfficialRuntimeClient,
  OfficialRuntimeScope,
} from "../src/codex-runtime/official-runtime-scope.js";
import {
  createFixture,
  readJsonLine,
  startPiThread,
  startPiTurn,
  stopFixture,
  writeRequest,
} from "./app-server-host-fixture.js";
import {
  PINNED_THREAD_SECTION_ID as PINNED,
  runInCachedPinRead,
  ThreadPins,
} from "../src/external-thread-pins.js";
import { ExternalThreadRepository } from "../src/external-thread-repository.js";

function nativePins(pinned: string[] = [], states: Record<string, JsonObject> = {}) {
  return vi
    .spyOn(OfficialRuntimeClient.prototype, "request")
    .mockImplementation(async (method, params) => {
      if (method === "threadSection/list")
        return {
          result: { data: [{ id: PINNED, name: "Pinned", appearance: null }], nextCursor: null },
        };
      if (method === "thread/list")
        return { result: { data: pinned.map((id) => ({ id })), nextCursor: null } };
      const id = String(params.threadId);
      if (method === "thread/read")
        return {
          result: {
            thread: {
              id,
              section: pinned.includes(id) ? { id: PINNED } : null,
              ...(states[id] ? { status: states[id] } : {}),
            },
          },
        };
      if (method === "thread/section/move") {
        const index = pinned.indexOf(id);
        if (index >= 0) pinned.splice(index, 1);
        if (params.sectionId === PINNED) pinned.unshift(id);
      }
      return { result: {} };
    });
}

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0)) await close();
});

it("reads external delegation parents and durable pins while Codex is unavailable", async () => {
  const fixture = createFixture();
  cleanup.push(() => stopFixture(fixture));
  const child = await startPiThread(fixture);
  await fixture.mappingStore.createDelegation({
    delegationId: hostThreadIdSchema.parse("external-delegation"),
    parentHostThreadId: hostThreadIdSchema.parse("external-parent"),
    childHostThreadId: hostThreadIdSchema.parse(child),
    sourceHarnessId: harnessIdSchema.parse("pi"),
    targetHarnessId: harnessIdSchema.parse("pi"),
    taskDigest: "a".repeat(64),
  });
  const saved = await fixture.mappingStore.listDelegations();
  const native = vi
    .spyOn(OfficialRuntimeClient.prototype, "request")
    .mockRejectedValue(new OfficialAdmissionError("unavailable"));
  const read = () => fixture.host.handleClientRequest("codexhost/thread/tree/read", {});
  expect(await read()).toEqual({ result: { parents: { [child]: "external-parent" } } });
  await fixture.mappingStore.replaceSectionPlacements([
    {
      hostThreadId: hostThreadIdSchema.parse(child),
      section: { id: PINNED, name: "Pinned", appearance: null },
      enteredAt: new Date().toISOString(),
      beforeThreadId: null,
    },
  ]);
  expect(await read()).toEqual({ result: { parents: {} } });
  expect(await fixture.mappingStore.listDelegations()).toEqual(saved);
  native.mockRejectedValue(new OfficialAdmissionError("busy"));
  expect(await read()).toMatchObject({ error: { message: "Codex is busy" } });
  native.mockRejectedValue(new Error("Native sections failed"));
  expect(await read()).toMatchObject({ error: { message: "Native sections failed" } });
  native.mockRestore();
  await fixture.mappingStore.replaceSectionPlacements([]);
  nativePins();
  expect(await read()).toEqual({ result: { parents: { [child]: "external-parent" } } });
});

it("bounds nodes without emitting dangling relationships", () => {
  const edges = Object.fromEntries(
    Array.from({ length: 5000 }, (_, index) => [`child-${index}`, "parent"]),
  );
  const bounded = limitTreeParents(edges);
  expect(bounded.ids.size).toBe(5000);
  expect(Object.keys(bounded.parents)).toHaveLength(4999);
  expect(bounded.truncated).toBe(true);
});

it("publishes full snapshots for delegation, Turn, multi-select and pin changes", async () => {
  const fixture = createFixture();
  cleanup.push(() => stopFixture(fixture));
  const child = await startPiThread(fixture);
  const pinned: string[] = [];
  const native = nativePins(pinned, {
    parent: { type: "systemError" },
    "official-child": { type: "active", activeFlags: ["waitingOnUserInput"] },
  });
  const addChild = async (id: string) => {
    const record = await fixture.mappingStore.createDelegation({
      delegationId: hostThreadIdSchema.parse(`delegation-${id}`),
      parentHostThreadId: hostThreadIdSchema.parse("parent"),
      childHostThreadId: hostThreadIdSchema.parse(id),
      sourceHarnessId: harnessIdSchema.parse("codex"),
      targetHarnessId: harnessIdSchema.parse(id === child ? "pi" : "codex"),
      taskDigest: "a".repeat(64),
    });
    fixture.host.clientEvents.changed(id, "codexhost/thread/tree/changed");
    return Date.parse(record.createdAt);
  };
  const childCreatedAtMs = await addChild(child);
  writeRequest(fixture.desktopInput, { id: 930, method: THREAD_TREE_WATCH_METHOD, params: {} });
  const initial = threadTreeWatchResultSchema.parse(
    (await fixture.collector.waitFor((m) => m.id === 930)).result,
  );
  expect(initial.snapshot).toMatchObject({
    parents: { [child]: "parent" },
    delegations: { [child]: { createdAtMs: childCreatedAtMs } },
    nodes: { [child]: { status: "idle" }, parent: { status: "unknown", harnessId: "codex" } },
  });
  let revision = initial.snapshot.revision;
  async function next(check: (snapshot: typeof initial.snapshot) => boolean) {
    const update = await fixture.collector.waitFor((m) => {
      if (m.method !== THREAD_TREE_SNAPSHOT_METHOD) return false;
      const result = threadTreeWatchResultSchema.parse(m.params);
      return (
        result.subscriptionId === initial.subscriptionId &&
        result.snapshot.revision > revision &&
        check(result.snapshot)
      );
    });
    const { snapshot } = threadTreeWatchResultSchema.parse(update.params);
    revision = snapshot.revision;
    if (Object.hasOwn(snapshot.parents, child)) {
      expect(snapshot.delegations).toHaveProperty([child, "createdAtMs"], childCreatedAtMs);
    }
  }
  await addChild("official-child");
  await next(
    (snapshot) => snapshot.nodes[hostThreadIdSchema.parse("official-child")]?.status === "waiting",
  );
  const turnId = await startPiTurn(fixture, child);
  const session = fixture.adapter.sessions[0];
  if (!session) throw new Error("Missing fixture Session");
  const status = (wanted: string) => (snapshot: typeof initial.snapshot) =>
    snapshot.nodes[hostThreadIdSchema.parse(child)]?.status === wanted;
  await next(status("running"));
  const interactionId = session.askQuestion({
    id: "pick",
    type: "choice",
    prompt: "Pick",
    multiple: true,
    optional: false,
    allowOther: false,
    options: [
      { value: "a", label: "A" },
      { value: "b", label: "B" },
    ],
  });
  await next(status("waiting"));
  writeRequest(fixture.desktopInput, {
    id: 931,
    method: "codexhost/thread/question/respond",
    params: { threadId: child, turnId, interactionId, answers: { pick: ["a", "b"] } },
  });
  expect(await fixture.collector.waitFor((m) => m.id === 931)).toHaveProperty("result");
  session.succeedTurn();
  await next(status("idle"));
  await fixture.host.handleClientRequest("codexhost/thread/pins/set", {
    threadId: child,
    pinned: true,
  });
  await next(
    (snapshot) =>
      !Object.hasOwn(snapshot.parents, child) && !Object.hasOwn(snapshot.delegations ?? {}, child),
  );
  expect(
    native.mock.calls.filter(
      ([method, params]) => method === "thread/read" && params.threadId === "parent",
    ),
  ).toHaveLength(1);
  fixture.desktopInput.end();
  await fixture.running;
  const count = fixture.collector.messages.length;
  fixture.host.clientEvents.changed(child, "codexhost/thread/tree/changed");
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(fixture.collector.messages).toHaveLength(count);
});

it("publishes official delegation tree changes after persistence even though native creation happens first", async () => {
  let api: DelegationControlRegistration | undefined;
  const fixture = createFixture({
    onDelegationApi: (value) => {
      api = value;
      return undefined;
    },
  });
  cleanup.push(() => stopFixture(fixture));
  await fixture.ready;
  const changed = vi.spyOn(fixture.host.clientEvents, "changed");
  vi.spyOn(OfficialRuntimeClient.prototype, "request").mockImplementation(async (method) => {
    if (method === "thread/start") {
      expect(await fixture.mappingStore.listDelegations()).toEqual([]);
      fixture.official.stdout.write(
        `${JSON.stringify({ method: "thread/started", params: { thread: { id: "official-child", cwd: "/synthetic" } } })}\n`,
      );
      return { result: { thread: { id: "official-child", cwd: "/synthetic" } } };
    }
    if (method === "threadSection/list")
      return {
        result: { data: [{ id: PINNED, name: "Pinned", appearance: null }], nextCursor: null },
      };
    if (method === "thread/list") return { result: { data: [], nextCursor: null } };
    if (method === "thread/read")
      return { result: { thread: { id: "parent", cwd: "/synthetic" } } };
    if (method === "turn/start") return { result: { turn: { id: "official-turn" } } };
    return { result: {} };
  });
  const written = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  cleanup.push(async () => {
    release.resolve(undefined);
  });
  const create = fixture.mappingStore.createDelegation.bind(fixture.mappingStore);
  vi.spyOn(fixture.mappingStore, "createDelegation").mockImplementation(async (input) => {
    const record = await create(input);
    written.resolve(undefined);
    await release.promise;
    return record;
  });
  if (!api) throw new Error("Missing delegation API");
  const starting = api.start({
    harnessId: "codex",
    parentThreadId: "parent",
    cwd: "/synthetic",
    task: "Create child",
  });
  await written.promise;
  await fixture.collector.waitFor((message) => message.method === "thread/started");
  expect(changed).not.toHaveBeenCalledWith("official-child", "codexhost/thread/tree/changed");
  release.resolve(undefined);
  await starting;
  expect(changed).toHaveBeenCalledWith("official-child", "codexhost/thread/tree/changed");
  expect(await fixture.host.handleClientRequest("codexhost/thread/tree/read", {})).toEqual({
    result: { parents: { "official-child": "parent" } },
  });
});

it("reads delegation parents on client and Desktop channels while native archive remains non-cascading", async () => {
  let api: DelegationControlRegistration | undefined;
  const fixture = createFixture({
    onDelegationApi: (value) => {
      api = value;
      return undefined;
    },
  });
  cleanup.push(() => stopFixture(fixture));
  await fixture.ready;
  const ids: string[] = [];
  for (let i = 0; i < 2; i++) {
    const started = await fixture.host.handleClientRequest("thread/start", {
      model: "codexhost/pi-native",
      cwd: "/synthetic",
    });
    if (!("result" in started)) throw new Error(started.error.message);
    ids.push(String(((started.result as JsonObject).thread as JsonObject).id));
  }
  nativePins();
  const [parent, child] = ids;
  if (!parent || !child || !api) throw new Error("Missing fixture identities");
  const delegationApi = api;
  await fixture.mappingStore.createDelegation({
    delegationId: hostThreadIdSchema.parse("delegation-test"),
    parentHostThreadId: hostThreadIdSchema.parse(parent),
    childHostThreadId: hostThreadIdSchema.parse(child),
    sourceHarnessId: harnessIdSchema.parse("pi"),
    targetHarnessId: harnessIdSchema.parse("pi"),
    taskDigest: "a".repeat(64),
  });
  const listChildren = () =>
    delegationApi.list({ parentThreadId: parent, limit: 20, sort: "updated-desc" });
  const delegated = await listChildren();
  expect(delegated.threads.map((thread) => thread.threadId)).toEqual([child]);
  expect(await fixture.host.handleClientRequest("codexhost/thread/tree/read", {})).toEqual({
    result: { parents: { [child]: parent } },
  });
  expect(await listChildren()).toEqual(delegated);
  writeRequest(fixture.desktopInput, { id: 901, method: "codexhost/thread/tree/read", params: {} });
  expect(await fixture.collector.waitFor((message) => message.id === 901)).toMatchObject({
    result: { parents: { [child]: parent } },
  });
  writeRequest(fixture.desktopInput, {
    id: 902,
    method: "thread/archive",
    params: { threadId: parent },
  });
  expect(await fixture.collector.waitFor((message) => message.id === 902)).toHaveProperty("result");
  const records = await fixture.mappingStore.listThreads();
  expect(records.find((record) => record.hostThreadId === parent)?.archived).toBe(true);
  expect(records.find((record) => record.hostThreadId === child)?.archived).toBe(false);
});

it.each(["official", "external"])(
  "promotes and restores %s children on Web and Desktop pin changes, preserving descendants",
  async (kind) => {
    const fixture = createFixture();
    cleanup.push(() => stopFixture(fixture));
    await fixture.ready;
    const child = kind === "external" ? await startPiThread(fixture) : "official-child";
    nativePins();
    for (const [parent, id] of [
      ["parent", child],
      [child, "grandchild"],
    ]) {
      await fixture.mappingStore.createDelegation({
        delegationId: hostThreadIdSchema.parse(`delegation-${id}`),
        parentHostThreadId: hostThreadIdSchema.parse(parent),
        childHostThreadId: hostThreadIdSchema.parse(id),
        sourceHarnessId: harnessIdSchema.parse("pi"),
        targetHarnessId: harnessIdSchema.parse(kind === "official" ? "codex" : "pi"),
        taskDigest: "a".repeat(64),
      });
    }
    const readTree = () => fixture.host.handleClientRequest("codexhost/thread/tree/read", {});
    const original = { result: { parents: { [child]: "parent", grandchild: child } } };
    expect(await readTree()).toEqual(original);
    const changed = vi.spyOn(fixture.host.clientEvents, "changed");
    for (const source of ["web", "desktop"]) {
      for (const pinned of [true, false]) {
        changed.mockClear();
        if (source === "web") {
          expect(
            await fixture.host.handleClientRequest("codexhost/thread/pins/set", {
              threadId: child,
              pinned,
            }),
          ).toHaveProperty("result");
        } else {
          const id = pinned ? 911 : 912;
          writeRequest(fixture.desktopInput, {
            id,
            method: "thread/section/move",
            params: { threadId: child, sectionId: pinned ? PINNED : null },
          });
          expect(await fixture.collector.waitFor((message) => message.id === id)).toHaveProperty(
            "result",
          );
        }
        await vi.waitFor(() =>
          expect(changed).toHaveBeenCalledWith(child, "codexhost/thread/tree/changed"),
        );
        expect(await readTree()).toEqual(
          pinned ? { result: { parents: { grandchild: child } } } : original,
        );
      }
    }
  },
);

it("observes out-of-process Desktop pin membership on canonical reads, without events on unchanged membership or reorder", async () => {
  const fixture = createFixture();
  cleanup.push(() => stopFixture(fixture));
  await fixture.ready;
  const pinned: string[] = [];
  nativePins(pinned);
  const changed = vi.spyOn(fixture.host.clientEvents, "changed");
  const read = () => fixture.host.handleClientRequest("codexhost/thread/pins/list", {});
  await read();
  changed.mockClear();
  pinned.push("official-child", "official-other");
  await read();
  expect(changed).toHaveBeenCalledWith("official-child", "codexhost/thread/tree/changed");
  expect(changed).toHaveBeenCalledWith("official-other", "codexhost/thread/tree/changed");
  changed.mockClear();
  pinned.reverse();
  await read();
  expect(changed).not.toHaveBeenCalled();
  pinned.splice(pinned.indexOf("official-child"), 1);
  await read();
  expect(changed).toHaveBeenCalledExactlyOnceWith(
    "official-child",
    "codexhost/thread/tree/changed",
  );

  const external = await startPiThread(fixture);
  await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(external, "thread/started"));
  changed.mockClear();
  await fixture.mappingStore.replaceSectionPlacements([
    {
      hostThreadId: hostThreadIdSchema.parse(external),
      section: { id: PINNED, name: "Pinned", appearance: null },
      enteredAt: new Date().toISOString(),
      beforeThreadId: null,
    },
  ]);
  await read();
  expect(changed).toHaveBeenCalledExactlyOnceWith(external, "codexhost/thread/tree/changed");
  changed.mockClear();
  await fixture.mappingStore.replaceSectionPlacements([]);
  await read();
  expect(changed).toHaveBeenCalledExactlyOnceWith(external, "codexhost/thread/tree/changed");
});

async function delegateBelowParent(fixture: ReturnType<typeof createFixture>, child: string) {
  for (const [parent, id] of [
    ["parent", child],
    [child, "grandchild"],
  ]) {
    await fixture.mappingStore.createDelegation({
      delegationId: hostThreadIdSchema.parse(`delegation-${id}`),
      parentHostThreadId: hostThreadIdSchema.parse(parent),
      childHostThreadId: hostThreadIdSchema.parse(id),
      sourceHarnessId: harnessIdSchema.parse("pi"),
      targetHarnessId: harnessIdSchema.parse("codex"),
      taskDigest: "a".repeat(64),
    });
  }
}

it.each(["official", "external"])(
  "drops a deleted %s Thread and its Delegations from the Thread tree",
  async (kind) => {
    const fixture = createFixture();
    cleanup.push(() => stopFixture(fixture));
    await fixture.ready;
    const child = kind === "external" ? await startPiThread(fixture) : "official-child";
    nativePins();
    await delegateBelowParent(fixture, child);
    const readTree = () => fixture.host.handleClientRequest("codexhost/thread/tree/read", {});
    expect(await readTree()).toEqual({
      result: { parents: { [child]: "parent", grandchild: child } },
    });
    const detachedId = hostThreadIdSchema.parse("independent-delegation");
    await fixture.mappingStore.createDelegation({
      delegationId: detachedId,
      parentHostThreadId: hostThreadIdSchema.parse(child),
      childHostThreadId: hostThreadIdSchema.parse("independent"),
      sourceHarnessId: harnessIdSchema.parse("pi"),
      targetHarnessId: harnessIdSchema.parse("pi"),
      status: "completed",
      requestId: "independent-start",
      taskDigest: "b".repeat(64),
    });
    await fixture.mappingStore.detachDelegation(detachedId);
    const changed = vi.spyOn(fixture.host.clientEvents, "changed");

    const request = { id: 921, method: "thread/delete", params: { threadId: child } };
    writeRequest(fixture.desktopInput, request);
    if (kind === "official") {
      expect(await readJsonLine(fixture.official.stdin)).toEqual(request);
      // A colliding server-initiated request ID must not retire the pending delete.
      fixture.official.stdout.write(
        `${JSON.stringify({ id: 921, method: "item/tool/requestUserInput", params: { threadId: "other", questions: [] } })}\n`,
      );
      fixture.official.stdout.write(`${JSON.stringify({ id: 921, result: {} })}\n`);
    }
    expect(
      await fixture.collector.waitFor((message) => message.id === 921 && !("method" in message)),
    ).toEqual({
      id: 921,
      result: {},
    });

    await vi.waitFor(() =>
      expect(changed).toHaveBeenCalledWith(child, "codexhost/thread/tree/changed"),
    );
    // Its own Delegation and its children's go: the grandchild now stands at the top.
    expect(await fixture.mappingStore.listDelegations()).toEqual([]);
    await expect(
      fixture.mappingStore.findDelegationByRequest("independent-start"),
    ).resolves.toMatchObject({
      childHostThreadId: "independent",
      detached: true,
    });
    expect(await readTree()).toEqual({ result: { parents: {} } });
  },
);

it("keeps an official Thread's Delegations when its deletion fails", async () => {
  const fixture = createFixture();
  cleanup.push(() => stopFixture(fixture));
  await fixture.ready;
  await delegateBelowParent(fixture, "official-child");
  const request = { id: 922, method: "thread/delete", params: { threadId: "official-child" } };
  writeRequest(fixture.desktopInput, request);
  expect(await readJsonLine(fixture.official.stdin)).toEqual(request);
  const failure = { id: 922, error: { code: -32600, message: "Thread not found" } };
  fixture.official.stdout.write(`${JSON.stringify(failure)}\n`);
  expect(await fixture.collector.waitFor((message) => message.id === 922)).toEqual(failure);
  expect(
    (await fixture.mappingStore.listDelegations()).map(
      ({ childHostThreadId }) => childHostThreadId,
    ),
  ).toEqual(expect.arrayContaining(["official-child", "grandchild"]));
});

it("serves handoffs and nodes through codexhost/extensions/threadTree for Web extensions", async () => {
  const fixture = createFixture();
  cleanup.push(() => stopFixture(fixture));
  const target = await startPiThread(fixture);
  const source = hostThreadIdSchema.parse("official-handoff-source");
  nativePins([], { [source]: { type: "idle" } });

  await fixture.mappingStore.saveThreadHandoff(
    hostThreadIdSchema.parse(target),
    threadHandoffMetadataSchema.parse({
      sourceThreadId: source,
      sourceHarnessId: harnessIdSchema.parse("codex"),
      targetHarnessId: harnessIdSchema.parse("pi"),
      totalTurns: 2,
      boundaryTurnNumber: 2,
      includedTurnNumbers: [1, 2],
      omittedTurns: 0,
      preview: "handoff summary",
      createdAtMs: 1_764_300_000_000,
    }),
  );

  const reply = await fixture.host.handleClientRequest(HOST_EXTENSIONS_RPC.threadTree, {});
  expect("result" in reply).toBe(true);
  if (!("result" in reply)) return;
  const snapshot = threadTreeSnapshotSchema.parse(reply.result);
  expect(snapshot.handoffs).toEqual({
    [target]: { sourceThreadId: source, createdAtMs: 1_764_300_000_000 },
  });
  expect(snapshot.nodes[hostThreadIdSchema.parse(target)]).toMatchObject({
    harnessId: "pi",
    status: "idle",
    archived: false,
  });
  expect(snapshot.nodes[source]).toMatchObject({
    harnessId: "codex",
    status: "idle",
    archived: false,
  });
});

it("drains multi-wave official tree reads without re-querying ThreadPins per wave", async () => {
  const fixture = createFixture();
  cleanup.push(() => stopFixture(fixture));
  await fixture.ready;
  const states: Record<string, JsonObject> = { parent: { type: "idle" } };
  for (let i = 0; i < 40; i++) {
    const childId = `official-wave-${i}`;
    states[childId] = { type: "idle" };
    await fixture.mappingStore.createDelegation({
      delegationId: hostThreadIdSchema.parse(`del-wave-${i}`),
      parentHostThreadId: hostThreadIdSchema.parse("parent"),
      childHostThreadId: hostThreadIdSchema.parse(childId),
      sourceHarnessId: harnessIdSchema.parse("codex"),
      targetHarnessId: harnessIdSchema.parse("codex"),
      taskDigest: "a".repeat(64),
    });
  }
  const native = nativePins([], states);
  writeRequest(fixture.desktopInput, { id: 980, method: THREAD_TREE_WATCH_METHOD, params: {} });
  const initial = threadTreeWatchResultSchema.parse(
    (await fixture.collector.waitFor((m) => m.id === 980)).result,
  );
  await vi.waitFor(
    () => {
      const readCount = native.mock.calls.filter(([method]) => method === "thread/read").length;
      expect(readCount).toBe(41);
    },
    { timeout: 3000 },
  );
  await new Promise((resolve) => setTimeout(resolve, 350));
  const pinSectionReads = native.mock.calls.filter(
    ([method]) => method === "threadSection/list",
  ).length;
  expect(pinSectionReads).toBe(1);
  expect(initial.subscriptionId).toBeTruthy();
});

it("does not starve the event loop when a second watch arrives while all official read slots are occupied", async () => {
  const fixture = createFixture();
  cleanup.push(() => stopFixture(fixture));
  await fixture.ready;
  for (let i = 0; i < 8; i++) {
    await fixture.mappingStore.createDelegation({
      delegationId: hostThreadIdSchema.parse(`del-slot-${i}`),
      parentHostThreadId: hostThreadIdSchema.parse("parent-slot"),
      childHostThreadId: hostThreadIdSchema.parse(`official-slot-${i}`),
      sourceHarnessId: harnessIdSchema.parse("codex"),
      targetHarnessId: harnessIdSchema.parse("codex"),
      taskDigest: "b".repeat(64),
    });
  }
  const readIds = new Set<string>();
  vi.spyOn(OfficialRuntimeClient.prototype, "request").mockImplementation(
    async (method, params) => {
      if (method === "threadSection/list")
        return {
          result: { data: [{ id: PINNED, name: "Pinned", appearance: null }], nextCursor: null },
        };
      if (method === "thread/list") return { result: { data: [], nextCursor: null } };
      if (method === "thread/read") {
        const id = String(params.threadId);
        await new Promise((resolve) => setTimeout(resolve, 120));
        readIds.add(id);
        return { result: { thread: { id, section: null, status: { type: "idle" } } } };
      }
      return { result: {} };
    },
  );

  writeRequest(fixture.desktopInput, { id: 981, method: THREAD_TREE_WATCH_METHOD, params: {} });
  await new Promise((resolve) => setTimeout(resolve, 25));
  writeRequest(fixture.desktopInput, { id: 982, method: THREAD_TREE_WATCH_METHOD, params: {} });

  const [first, second] = await Promise.all([
    fixture.collector.waitFor((m) => m.id === 981, 3000),
    fixture.collector.waitFor((m) => m.id === 982, 3000),
  ]);
  expect(threadTreeWatchResultSchema.parse(first.result).subscriptionId).toBeTruthy();
  expect(threadTreeWatchResultSchema.parse(second.result).subscriptionId).toBeTruthy();

  await vi.waitFor(
    () => {
      expect(readIds.size).toBe(9);
    },
    { timeout: 3000 },
  );
});

it("prevents stale in-flight ThreadPins reads from overwriting newer cached order and notifies on reorder", async () => {
  const fixture = createFixture();
  cleanup.push(() => stopFixture(fixture));
  await fixture.ready;
  const repo = new ExternalThreadRepository(fixture.mappingStore, () => undefined);
  const firstList = Promise.withResolvers<JsonObject>();
  let listCalls = 0;
  let pinsChangedCount = 0;
  const pins = new ThreadPins(
    repo,
    async (method) => {
      if (method === "threadSection/list") {
        return {
          result: { data: [{ id: PINNED, name: "Pinned", appearance: null }], nextCursor: null },
        };
      }
      if (method === "thread/list") {
        listCalls += 1;
        if (listCalls === 1) return firstList.promise;
        return { result: { data: [{ id: "b" }, { id: "a" }], nextCursor: null } };
      }
      return { result: {} };
    },
    () => undefined,
    { onPinsChanged: () => (pinsChangedCount += 1) },
  );

  // Start slow read #1 (old order ["a", "b"]).
  const staleRead = pins.list();
  await vi.waitFor(() => expect(listCalls).toBe(1));

  // Explicit newer read #2 finishes first with ["b", "a"].
  expect(await pins.list()).toEqual(["b", "a"]);

  // Now resolve stale read #1 with old order ["a", "b"].
  firstList.resolve({ result: { data: [{ id: "a" }, { id: "b" }], nextCursor: null } });
  expect(await staleRead).toEqual(["a", "b"]);

  // Cached internal read must still return the newer order ["b", "a"], not stale ["a", "b"].
  expect(await runInCachedPinRead(() => pins.list())).toEqual(["b", "a"]);
  expect(pinsChangedCount).toBe(1);
});

it("invalidates ThreadPins and ThreadTreeWatch cached structure on official reconnect and sectionsChanged", async () => {
  const scope = new OfficialRuntimeScope({
    permanentHome: "/tmp/codexhost-tree-reconnect-test",
    diagnosticOutput: new PassThrough(),
    createBackend: () =>
      createOwnedConnectionBackend(() => {
        const closed = Promise.withResolvers<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>();
        return {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          closed: closed.promise,
          close: () => closed.resolve({ code: 0, signal: null }),
        };
      }),
  });
  await scope.start();
  const fixture = createFixture({ officialRuntimeScope: scope });
  cleanup.push(async () => {
    await stopFixture(fixture);
    await scope.close();
  });
  await fixture.ready;
  // An injected runtime scope resolves `ready` before the Host initializes its Mapping Store.
  await vi.waitFor(() => fixture.mappingStore.listDelegations());
  await delegateBelowParent(fixture, "official-child");
  const pinned: string[] = [];
  nativePins(pinned, {
    parent: { type: "idle" },
    "official-child": { type: "idle" },
    grandchild: { type: "idle" },
  });

  writeRequest(fixture.desktopInput, { id: 990, method: THREAD_TREE_WATCH_METHOD, params: {} });
  const initialReply = threadTreeWatchResultSchema.parse(
    (await fixture.collector.waitFor((m) => m.id === 990)).result,
  );
  expect(initialReply.snapshot.parents).toEqual({
    "official-child": "parent",
    grandchild: "official-child",
  });

  // Out-of-band pin change followed by sectionsChanged() must invalidate cached structure and push updated parents.
  pinned.push("official-child");
  const beforeSectionsCount = fixture.collector.messages.length;
  fixture.host.clientEvents.sectionsChanged();
  const afterSectionsPush = await fixture.collector.waitFor(
    (m) =>
      fixture.collector.messages.indexOf(m) >= beforeSectionsCount &&
      m.method === THREAD_TREE_SNAPSHOT_METHOD,
    3000,
  );
  const afterSectionsSnapshot = threadTreeSnapshotSchema.parse(
    (afterSectionsPush.params as JsonObject).snapshot,
  );
  expect(afterSectionsSnapshot.parents).toEqual({ grandchild: "official-child" });

  // Simulate official backend disconnect/reconnect with unpinned state: cached pins & tree structure must refresh.
  pinned.length = 0;
  const beforeReconnectCount = fixture.collector.messages.length;
  await scope.stop();
  await scope.start();
  const afterReconnectPush = await fixture.collector.waitFor(
    (m) =>
      fixture.collector.messages.indexOf(m) >= beforeReconnectCount &&
      m.method === THREAD_TREE_SNAPSHOT_METHOD,
    3000,
  );
  const afterReconnectSnapshot = threadTreeSnapshotSchema.parse(
    (afterReconnectPush.params as JsonObject).snapshot,
  );
  expect(afterReconnectSnapshot.parents).toEqual({
    "official-child": "parent",
    grandchild: "official-child",
  });
});

it("detaches a delegated child to top level while keeping its subtree, pushing live snapshots, and protecting peer/subagent boundaries", async () => {
  let api: DelegationControlRegistration | undefined;
  const fixture = createFixture({
    onDelegationApi: (value) => {
      api = value;
      return undefined;
    },
  });
  cleanup.push(() => stopFixture(fixture));
  await fixture.ready;
  nativePins();

  const start = async () => {
    const started = await fixture.host.handleClientRequest("thread/start", {
      model: "codexhost/pi-native",
      cwd: "/synthetic",
    });
    if (!("result" in started)) throw new Error(started.error.message);
    return String(((started.result as JsonObject).thread as JsonObject).id);
  };
  const parent = await start();
  const child = await start();
  const grandchild = await start();
  const sibling = await start();
  const peerRoot = await start();
  const peerChild = await start();
  const clientChild = await start();
  const creatingChild = await start();
  const officialChild = "official-codex-child-1";

  // Native read-only subagent thread record (cannot be detached).
  const subagentId = hostThreadIdSchema.parse("subagent-thread-1");
  await fixture.mappingStore.createProvisional({
    hostThreadId: subagentId,
    createRequestId: "subagent-req-1",
    harnessId: harnessIdSchema.parse("pi"),
    cwd: "/synthetic",
    title: "Native subagent",
    transportModelId: "codexhost/pi-native",
    ephemeral: false,
    historyMode: "paginated",
    subagent: {
      parentHostThreadId: hostThreadIdSchema.parse(parent),
      nativeSubagentId: "native-sub-1",
    },
  });

  const link = (
    delegationId: string,
    parentId: string,
    childId: string,
    status: "creating" | "completed" = "completed",
  ) =>
    fixture.mappingStore.createDelegation({
      delegationId: hostThreadIdSchema.parse(delegationId),
      parentHostThreadId: hostThreadIdSchema.parse(parentId),
      childHostThreadId: hostThreadIdSchema.parse(childId),
      sourceHarnessId: harnessIdSchema.parse("pi"),
      targetHarnessId: harnessIdSchema.parse("pi"),
      status,
      taskDigest: "a".repeat(64),
    });
  await link("del-child", parent, child);
  await link("del-grandchild", child, grandchild);
  await link("del-sibling", parent, sibling);
  await link("del-peer-root", "peer:remote-host-1", peerRoot);
  await link("del-peer-child", peerRoot, peerChild);
  await link("del-client-child", "client:cli", clientChild);
  await link("del-creating-child", parent, creatingChild, "creating");
  await link("del-official-child", parent, officialChild);

  writeRequest(fixture.desktopInput, { id: 991, method: THREAD_TREE_WATCH_METHOD, params: {} });
  const initialReply = threadTreeWatchResultSchema.parse(
    (await fixture.collector.waitFor((m) => m.id === 991)).result,
  );
  expect(initialReply.snapshot.parents).toEqual({
    [child]: parent,
    [grandchild]: child,
    [sibling]: parent,
    [peerChild]: peerRoot,
    [creatingChild]: parent,
    [officialChild]: parent,
  });

  // 1. Detach `child`: promoted to top-level root, `grandchild` stays under `child`, `sibling` stays under `parent`.
  const beforeDetachCount = fixture.collector.messages.length;
  const detachReply = await fixture.host.handleClientRequest(THREAD_TREE_DETACH_METHOD, {
    threadId: child,
  });
  expect("result" in detachReply).toBe(true);
  expect(
    clientThreadTreeDetachResultSchema.parse((detachReply as { result: unknown }).result),
  ).toEqual({
    detached: true,
    previousParentThreadId: parent,
  });
  expect(await fixture.host.handleClientRequest("codexhost/thread/tree/read", {})).toEqual({
    result: {
      parents: {
        [grandchild]: child,
        [sibling]: parent,
        [peerChild]: peerRoot,
        [creatingChild]: parent,
        [officialChild]: parent,
      },
    },
  });
  if (!api) throw new Error("Missing delegation API");
  expect(
    (await api.list({ parentThreadId: parent, limit: 20, sort: "created-asc" })).threads.map(
      (t) => t.threadId,
    ),
  ).toEqual([sibling, creatingChild, officialChild]);
  expect(
    (await api.list({ parentThreadId: child, limit: 20, sort: "created-asc" })).threads.map(
      (t) => t.threadId,
    ),
  ).toEqual([grandchild]);
  const snapshotPush = await fixture.collector.waitFor(
    (m) =>
      fixture.collector.messages.indexOf(m) >= beforeDetachCount &&
      m.method === THREAD_TREE_SNAPSHOT_METHOD,
    3000,
  );
  expect(
    threadTreeSnapshotSchema.parse((snapshotPush.params as JsonObject).snapshot).parents,
  ).toEqual({
    [grandchild]: child,
    [sibling]: parent,
    [peerChild]: peerRoot,
    [creatingChild]: parent,
    [officialChild]: parent,
  });

  // 1b. Detach an official Codex delegated child through ClientChannelHost as well.
  expect(
    await fixture.host.handleClientRequest(THREAD_TREE_DETACH_METHOD, {
      threadId: officialChild,
    }),
  ).toEqual({
    result: { detached: true, previousParentThreadId: parent },
  });
  expect(await fixture.host.handleClientRequest("codexhost/thread/tree/read", {})).toEqual({
    result: {
      parents: {
        [grandchild]: child,
        [sibling]: parent,
        [peerChild]: peerRoot,
        [creatingChild]: parent,
      },
    },
  });

  // 1c. A delegation still in its initial `creating` window cannot be detached yet.
  expect(
    await fixture.host.handleClientRequest(THREAD_TREE_DETACH_METHOD, {
      threadId: creatingChild,
    }),
  ).toMatchObject({ error: { code: -32078 } });

  // 2. Repeating detach on an already top-level thread is idempotent.
  expect(
    await fixture.host.handleClientRequest(THREAD_TREE_DETACH_METHOD, { threadId: child }),
  ).toEqual({
    result: { detached: false, previousParentThreadId: null },
  });

  // 3. External client (`client:*`) delegation is already top-level in tree and left untouched.
  expect(
    await fixture.host.handleClientRequest(THREAD_TREE_DETACH_METHOD, { threadId: clientChild }),
  ).toEqual({
    result: { detached: false, previousParentThreadId: null },
  });
  await expect(
    fixture.mappingStore.getDelegationByChild(hostThreadIdSchema.parse(clientChild)),
  ).resolves.toMatchObject({ parentHostThreadId: "client:cli" });

  // 4. Native read-only subagent cannot be detached.
  expect(
    await fixture.host.handleClientRequest(THREAD_TREE_DETACH_METHOD, { threadId: subagentId }),
  ).toMatchObject({ error: { code: -32078 } });

  // 5. Direct and multi-hop remote peer-originated threads cannot be detached (preserves 1-hop lineage).
  expect(
    await fixture.host.handleClientRequest(THREAD_TREE_DETACH_METHOD, { threadId: peerRoot }),
  ).toMatchObject({ error: { code: -32078 } });
  expect(
    await fixture.host.handleClientRequest(THREAD_TREE_DETACH_METHOD, { threadId: peerChild }),
  ).toMatchObject({ error: { code: -32078 } });
  await expect(
    fixture.mappingStore.getDelegationByChild(hostThreadIdSchema.parse(peerRoot)),
  ).resolves.toMatchObject({ parentHostThreadId: "peer:remote-host-1" });
  await expect(
    fixture.mappingStore.getDelegationByChild(hostThreadIdSchema.parse(peerChild)),
  ).resolves.toMatchObject({ parentHostThreadId: peerRoot });

  await link("cycle-a", "cycle-b", "cycle-a");
  await link("cycle-b", "cycle-a", "cycle-b");
  expect(
    await fixture.host.handleClientRequest(THREAD_TREE_DETACH_METHOD, { threadId: "cycle-a" }),
  ).toMatchObject({ error: { code: -32078, message: expect.stringContaining("lineage") } });

  // 6. Invalid parameters / synthetic threadId rejected.
  expect(
    await fixture.host.handleClientRequest(THREAD_TREE_DETACH_METHOD, {
      threadId: "peer:remote-host-1",
    }),
  ).toMatchObject({ error: { code: -32602 } });
});

it("keeps a running child and its request identity across concurrent detach and completion", async () => {
  const registry = new DelegationControlRegistry();
  let api: DelegationControlRegistration | undefined;
  const fixture = createFixture({
    onDelegationApi: (value) => {
      api = value;
      return registry.register(value);
    },
  });
  cleanup.push(() => stopFixture(fixture));
  const parentThreadId = await startPiThread(fixture);
  if (!api) throw new Error("Missing Delegation API");
  const input = {
    parentThreadId,
    harnessId: "pi" as const,
    task: "continue",
    cwd: "/synthetic",
    requestId: "retry-detached",
  };
  const { threadId, delegationId } = await api.start(input);
  await expect(
    registry.watch({ threadId, notifyThreadId: parentThreadId, timeoutMs: 60_000 }),
  ).resolves.toMatchObject({ state: "watching", status: "running" });
  const waiting = api.wait({ threadId, view: "result", timeoutMs: 3000 });
  const detach = () => fixture.host.handleClientRequest(THREAD_TREE_DETACH_METHOD, { threadId });
  const replies = await Promise.all([detach(), detach()]);
  fixture.adapter.sessions[1]!.succeedTurn();
  await expect(waiting).resolves.toMatchObject({ status: "completed", timedOut: false });
  expect(replies).toEqual(
    expect.arrayContaining([
      { result: { detached: true, previousParentThreadId: parentThreadId } },
      { result: { detached: false, previousParentThreadId: null } },
    ]),
  );
  await fixture.collector.waitFor((message) => {
    const params = message.params as JsonObject | undefined;
    return (
      message.method === "item/started" &&
      params?.threadId === parentThreadId &&
      JSON.stringify(params.item).includes(`(thread://${threadId}): completed`)
    );
  });
  const retry = await api.start(input);
  expect(retry).toMatchObject({ threadId, delegationId, status: "completed" });
  expect(retry.parentThreadId).toBeUndefined();
  expect((await api.list({ parentThreadId, limit: 20, sort: "created-asc" })).threads).toEqual([]);
});

it("attaches standalone, pinned, and delegated threads under a target parent, blocks cycles/peers, and supports detach", async () => {
  const fixture = createFixture();
  cleanup.push(() => stopFixture(fixture));
  await fixture.ready;
  nativePins([]);

  const start = async () => {
    const started = await fixture.host.handleClientRequest("thread/start", {
      model: "codexhost/pi-native",
      cwd: "/synthetic",
    });
    if (!("result" in started)) throw new Error(started.error.message);
    return String(((started.result as JsonObject).thread as JsonObject).id);
  };
  const rootA = await start();
  const rootB = await start();
  const standalone = await start();
  const delegatedChild = await start();
  const grandchild = await start();
  const peerRoot = await start();
  const archivedThread = await start();

  await fixture.mappingStore.setArchived(hostThreadIdSchema.parse(archivedThread), true);
  const link = async (delegationId: string, parentId: string, childId: string) =>
    fixture.mappingStore.createDelegation({
      delegationId: hostThreadIdSchema.parse(delegationId),
      parentHostThreadId: hostThreadIdSchema.parse(parentId),
      childHostThreadId: hostThreadIdSchema.parse(childId),
      sourceHarnessId: harnessIdSchema.parse("codex"),
      targetHarnessId: harnessIdSchema.parse("pi"),
      status: "completed",
      taskDigest: "e".repeat(64),
    });
  await link("del-child", rootA, delegatedChild);
  await link("del-grandchild", delegatedChild, grandchild);
  await link("del-peer", "peer:remote-host-1", peerRoot);

  // Pin both rootA and standalone (reproduces dragging a pinned thread under a pinned parent).
  await fixture.host.handleClientRequest("codexhost/thread/pins/set", {
    threadId: rootA,
    pinned: true,
  });
  await fixture.host.handleClientRequest("codexhost/thread/pins/set", {
    threadId: standalone,
    pinned: true,
  });

  // 1. Attach pinned standalone thread under pinned rootA -> auto-unpins standalone and nests it under rootA.
  const attachStandalone = await fixture.host.handleClientRequest(THREAD_TREE_ATTACH_METHOD, {
    threadId: standalone,
    parentThreadId: rootA,
  });
  expect("result" in attachStandalone).toBe(true);
  expect(
    clientThreadTreeAttachResultSchema.parse((attachStandalone as { result: unknown }).result),
  ).toEqual({
    attached: true,
    parentThreadId: rootA,
    previousParentThreadId: null,
  });
  expect(await fixture.host.handleClientRequest("codexhost/thread/pins/list", {})).toEqual({
    result: { threadIds: [rootA] },
  });
  expect(await fixture.host.handleClientRequest("codexhost/thread/tree/read", {})).toEqual({
    result: {
      parents: {
        [standalone]: rootA,
        [delegatedChild]: rootA,
        [grandchild]: delegatedChild,
      },
    },
  });

  // 2. Move delegatedChild under rootB (grandchild stays under delegatedChild).
  expect(
    await fixture.host.handleClientRequest(THREAD_TREE_ATTACH_METHOD, {
      threadId: delegatedChild,
      parentThreadId: rootB,
    }),
  ).toEqual({
    result: {
      attached: true,
      parentThreadId: rootB,
      previousParentThreadId: rootA,
    },
  });
  expect(await fixture.host.handleClientRequest("codexhost/thread/tree/read", {})).toEqual({
    result: {
      parents: {
        [standalone]: rootA,
        [delegatedChild]: rootB,
        [grandchild]: delegatedChild,
      },
    },
  });

  // 3. Reject cycles (rootB -> grandchild), self-attach, archived, and peer-originated threads.
  expect(
    await fixture.host.handleClientRequest(THREAD_TREE_ATTACH_METHOD, {
      threadId: rootB,
      parentThreadId: grandchild,
    }),
  ).toMatchObject({ error: { code: -32078 } });
  expect(
    await fixture.host.handleClientRequest(THREAD_TREE_ATTACH_METHOD, {
      threadId: rootB,
      parentThreadId: rootB,
    }),
  ).toMatchObject({ error: { code: -32602 } });
  expect(
    await fixture.host.handleClientRequest(THREAD_TREE_ATTACH_METHOD, {
      threadId: archivedThread,
      parentThreadId: rootA,
    }),
  ).toMatchObject({ error: { code: -32078 } });
  expect(
    await fixture.host.handleClientRequest(THREAD_TREE_ATTACH_METHOD, {
      threadId: peerRoot,
      parentThreadId: rootA,
    }),
  ).toMatchObject({ error: { code: -32078 } });

  // 4. Detach the manually placed standalone thread -> promoted back to top level cleanly.
  expect(
    await fixture.host.handleClientRequest(THREAD_TREE_DETACH_METHOD, {
      threadId: standalone,
    }),
  ).toEqual({
    result: { detached: true, previousParentThreadId: rootA },
  });
  expect(await fixture.host.handleClientRequest("codexhost/thread/tree/read", {})).toEqual({
    result: {
      parents: {
        [delegatedChild]: rootB,
        [grandchild]: delegatedChild,
      },
    },
  });

  // 5. Re-attach standalone under rootA, then pin standalone -> pinning temporarily masks
  // the manual parent without deleting it, and unpinning restores standalone under rootA.
  await fixture.host.handleClientRequest(THREAD_TREE_ATTACH_METHOD, {
    threadId: standalone,
    parentThreadId: rootA,
  });
  await fixture.host.handleClientRequest("codexhost/thread/pins/set", {
    threadId: standalone,
    pinned: true,
  });
  expect(await fixture.host.handleClientRequest("codexhost/thread/tree/read", {})).toEqual({
    result: {
      parents: {
        [delegatedChild]: rootB,
        [grandchild]: delegatedChild,
      },
    },
  });
  await expect(
    fixture.mappingStore.getThreadTreePlacement?.(hostThreadIdSchema.parse(standalone)),
  ).resolves.toMatchObject({ hostThreadId: standalone, parentThreadId: rootA });
  await fixture.host.handleClientRequest("codexhost/thread/pins/set", {
    threadId: standalone,
    pinned: false,
  });
  expect(await fixture.host.handleClientRequest("codexhost/thread/tree/read", {})).toEqual({
    result: {
      parents: {
        [standalone]: rootA,
        [delegatedChild]: rootB,
        [grandchild]: delegatedChild,
      },
    },
  });
});

it("rejects attaching across peer-originated targets, creating delegations, path-archived native threads, and source-only native subagents", async () => {
  const fixture = createFixture();
  cleanup.push(() => stopFixture(fixture));
  await fixture.ready;

  const start = async () => {
    const started = await fixture.host.handleClientRequest("thread/start", {
      model: "codexhost/pi-native",
      cwd: "/synthetic",
    });
    if (!("result" in started)) throw new Error(started.error.message);
    return String(((started.result as JsonObject).thread as JsonObject).id);
  };
  const localA = await start();
  const localB = await start();
  const peerChild = await start();
  const peerGrandchild = await start();
  const creatingChild = await start();

  const link = async (
    delegationId: string,
    parentId: string,
    childId: string,
    status: "creating" | "completed" = "completed",
  ) =>
    fixture.mappingStore.createDelegation({
      delegationId: hostThreadIdSchema.parse(delegationId),
      parentHostThreadId: hostThreadIdSchema.parse(parentId),
      childHostThreadId: hostThreadIdSchema.parse(childId),
      sourceHarnessId: harnessIdSchema.parse("codex"),
      targetHarnessId: harnessIdSchema.parse("pi"),
      status,
      taskDigest: "f".repeat(64),
    });
  await link("del-peer-1", "peer:remote-host-1", peerChild);
  await link("del-peer-2", peerChild, peerGrandchild);
  await link("del-creating", localA, creatingChild, "creating");

  vi.spyOn(OfficialRuntimeClient.prototype, "request").mockImplementation(
    async (method, params) => {
      if (method === "threadSection/list") {
        return {
          result: { data: [{ id: PINNED, name: "Pinned", appearance: null }], nextCursor: null },
        };
      }
      if (method === "thread/list") {
        return { result: { data: [], nextCursor: null } };
      }
      if (method === "thread/read") {
        const id = String(params.threadId);
        if (id === "native-archived-path") {
          return {
            result: {
              thread: {
                id,
                path: "/tmp/.codex/archived_sessions/2026/rollout-native-archived-path.jsonl",
                section: null,
              },
            },
          };
        }
        if (id === "native-source-subagent") {
          return {
            result: {
              thread: {
                id,
                source: { subAgent: { thread_spawn: { parent_thread_id: localA } } },
                section: null,
              },
            },
          };
        }
        return { result: { thread: { id, section: null } } };
      }
      return { result: {} };
    },
  );

  for (const [threadId, parentThreadId] of [
    [localB, peerChild],
    [localB, peerGrandchild],
    [localB, creatingChild],
    [creatingChild, localB],
    ["native-archived-path", localA],
    [localA, "native-archived-path"],
    ["native-source-subagent", localA],
    [localA, "native-source-subagent"],
  ] as const) {
    expect(
      await fixture.host.handleClientRequest(THREAD_TREE_ATTACH_METHOD, {
        threadId,
        parentThreadId,
      }),
    ).toMatchObject({ error: { code: -32078 } });
  }
});

it("preserves custom section anchors when attaching out of a mixed section and rolls back manual placement if unpinning fails", async () => {
  const fixture = createFixture();
  cleanup.push(() => stopFixture(fixture));
  await fixture.ready;

  const start = async () => {
    const started = await fixture.host.handleClientRequest("thread/start", {
      model: "codexhost/pi-native",
      cwd: "/synthetic",
    });
    if (!("result" in started)) throw new Error(started.error.message);
    return String(((started.result as JsonObject).thread as JsonObject).id);
  };
  const extA = await start();
  const extB = await start();
  const targetRoot = await start();
  const customSection = { id: "sec-work", name: "Work", appearance: null };

  await fixture.mappingStore.replaceSectionPlacements([
    {
      hostThreadId: hostThreadIdSchema.parse(extA),
      section: customSection,
      enteredAt: "2026-01-01T00:00:01.000Z",
      beforeThreadId: hostThreadIdSchema.parse(extB),
    },
    {
      hostThreadId: hostThreadIdSchema.parse(extB),
      section: customSection,
      enteredAt: "2026-01-01T00:00:00.000Z",
      beforeThreadId: hostThreadIdSchema.parse("native-c"),
    },
  ]);

  vi.spyOn(OfficialRuntimeClient.prototype, "request").mockImplementation(
    async (method, params) => {
      if (method === "threadSection/list") {
        return {
          result: {
            data: [{ id: PINNED, name: "Pinned", appearance: null }, customSection],
            nextCursor: null,
          },
        };
      }
      if (method === "thread/list") {
        const sectionId = typeof params.sectionId === "string" ? params.sectionId : null;
        return {
          result: {
            data: sectionId === customSection.id ? [{ id: "native-c" }] : [],
            nextCursor: null,
          },
        };
      }
      if (method === "thread/read") {
        return { result: { thread: { id: String(params.threadId), section: null } } };
      }
      return { result: {} };
    },
  );

  // Attaching extB out of sec-work rewrites extA's anchor to point before native-c instead of dangling on extB.
  expect(
    await fixture.host.handleClientRequest(THREAD_TREE_ATTACH_METHOD, {
      threadId: extB,
      parentThreadId: targetRoot,
    }),
  ).toEqual({
    result: { attached: true, parentThreadId: targetRoot, previousParentThreadId: null },
  });
  expect(await fixture.mappingStore.listSectionPlacements()).toEqual([
    expect.objectContaining({
      hostThreadId: extA,
      beforeThreadId: "native-c",
      section: expect.objectContaining({ id: customSection.id }),
    }),
  ]);

  // Pin extA, then simulate unpin failure during attach -> manual placement must roll back cleanly.
  await fixture.host.handleClientRequest("codexhost/thread/pins/set", {
    threadId: extA,
    pinned: true,
  });
  const replaceSpy = vi
    .spyOn(fixture.mappingStore, "replaceSectionPlacements")
    .mockRejectedValueOnce(new Error("Simulated unpin persistence failure"));
  expect(
    await fixture.host.handleClientRequest(THREAD_TREE_ATTACH_METHOD, {
      threadId: extA,
      parentThreadId: targetRoot,
    }),
  ).toMatchObject({ error: { code: -32603 } });
  expect(replaceSpy).toHaveBeenCalledTimes(1);
  await expect(
    fixture.mappingStore.getThreadTreePlacement?.(hostThreadIdSchema.parse(extA)),
  ).resolves.toBeNull();
  expect(await fixture.host.handleClientRequest("codexhost/thread/pins/list", {})).toEqual({
    result: { threadIds: [extA] },
  });
  expect(await fixture.host.handleClientRequest("codexhost/thread/tree/read", {})).toEqual({
    result: { parents: { [extB]: targetRoot } },
  });

  // Also verify rollback restores a prior manual placement if unpin fails on reparent.
  await fixture.host.handleClientRequest("codexhost/thread/pins/set", {
    threadId: extA,
    pinned: false,
  });
  await fixture.host.handleClientRequest(THREAD_TREE_ATTACH_METHOD, {
    threadId: extA,
    parentThreadId: extB,
  });
  await fixture.host.handleClientRequest("codexhost/thread/pins/set", {
    threadId: extA,
    pinned: true,
  });
  replaceSpy.mockRejectedValueOnce(new Error("Simulated reparent unpin failure"));
  expect(
    await fixture.host.handleClientRequest(THREAD_TREE_ATTACH_METHOD, {
      threadId: extA,
      parentThreadId: targetRoot,
    }),
  ).toMatchObject({ error: { code: -32603 } });
  await expect(
    fixture.mappingStore.getThreadTreePlacement?.(hostThreadIdSchema.parse(extA)),
  ).resolves.toMatchObject({ hostThreadId: extA, parentThreadId: extB });
});

it("attaches pure external threads while native Codex is unavailable and restores a committed unpin if post-unpin refresh fails", async () => {
  const fixture = createFixture();
  cleanup.push(() => stopFixture(fixture));
  await fixture.ready;

  const start = async () => {
    const started = await fixture.host.handleClientRequest("thread/start", {
      model: "codexhost/pi-native",
      cwd: "/synthetic",
    });
    if (!("result" in started)) throw new Error(started.error.message);
    return String(((started.result as JsonObject).thread as JsonObject).id);
  };
  const extParent = await start();
  const extChild = await start();
  const pinnedOther = await start();

  // 1. Pure external attach succeeds while native Codex is unavailable.
  const native = vi
    .spyOn(OfficialRuntimeClient.prototype, "request")
    .mockRejectedValue(new OfficialAdmissionError("unavailable"));
  expect(
    await fixture.host.handleClientRequest(THREAD_TREE_ATTACH_METHOD, {
      threadId: extChild,
      parentThreadId: extParent,
    }),
  ).toEqual({
    result: { attached: true, parentThreadId: extParent, previousParentThreadId: null },
  });
  expect(await fixture.host.handleClientRequest("codexhost/thread/tree/read", {})).toEqual({
    result: { parents: { [extChild]: extParent } },
  });

  // Non-unavailable native errors must still propagate.
  native.mockRejectedValue(new OfficialAdmissionError("busy"));
  expect(
    await fixture.host.handleClientRequest(THREAD_TREE_ATTACH_METHOD, {
      threadId: pinnedOther,
      parentThreadId: extParent,
    }),
  ).toMatchObject({ error: { code: -32603, message: "Codex is busy" } });
  native.mockRejectedValue(new Error("Native sections failed"));
  expect(
    await fixture.host.handleClientRequest(THREAD_TREE_ATTACH_METHOD, {
      threadId: pinnedOther,
      parentThreadId: extParent,
    }),
  ).toMatchObject({ error: { code: -32603, message: "Native sections failed" } });

  // 2. If unpin commits in storage but the trailing refresh throws, rollback restores both
  // the prior manual placement and the original pin state/order.
  native.mockRestore();
  nativePins([]);
  await fixture.host.handleClientRequest("codexhost/thread/pins/set", {
    threadId: pinnedOther,
    pinned: true,
  });
  await fixture.host.handleClientRequest("codexhost/thread/pins/set", {
    threadId: extChild,
    pinned: true,
  });
  const placementsBeforeAttach = await fixture.mappingStore.listSectionPlacements();

  let sectionListCalls = 0;
  vi.restoreAllMocks();
  vi.spyOn(OfficialRuntimeClient.prototype, "request").mockImplementation(
    async (method, params) => {
      if (method === "threadSection/list") {
        sectionListCalls += 1;
        // Call 1: attach pin list; call 2: ThreadPins.set pre-move read; call 3: post-unpin refresh.
        if (sectionListCalls === 3) {
          throw new Error("Simulated post-unpin refresh failure");
        }
        return {
          result: { data: [{ id: PINNED, name: "Pinned", appearance: null }], nextCursor: null },
        };
      }
      if (method === "thread/list") {
        return { result: { data: [], nextCursor: null } };
      }
      if (method === "thread/read") {
        return { result: { thread: { id: String(params.threadId), section: null } } };
      }
      return { result: {} };
    },
  );

  expect(
    await fixture.host.handleClientRequest(THREAD_TREE_ATTACH_METHOD, {
      threadId: extChild,
      parentThreadId: extParent,
    }),
  ).toMatchObject({ error: { code: -32603, message: "Simulated post-unpin refresh failure" } });
  await expect(
    fixture.mappingStore.getThreadTreePlacement?.(hostThreadIdSchema.parse(extChild)),
  ).resolves.toMatchObject({ hostThreadId: extChild, parentThreadId: extParent });
  expect(await fixture.mappingStore.listSectionPlacements()).toEqual(placementsBeforeAttach);
  expect(await fixture.host.handleClientRequest("codexhost/thread/pins/list", {})).toEqual({
    result: { threadIds: [extChild, pinnedOther] },
  });
});
