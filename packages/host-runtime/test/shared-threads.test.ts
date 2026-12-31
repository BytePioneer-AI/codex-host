import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import { MappingStore } from "@codexhost/mapping-store";
import {
  HARNESS_ACCOUNTS_CHANGED_METHOD,
  IDLE_RELEASE_SETTINGS_METHOD,
  SESSIONS_RECYCLE_METHOD,
  THREAD_PREWARM_DISCARD_METHOD,
  harnessIdSchema,
  hostThreadIdSchema,
  type ClientChannelEvent,
  type HarnessAccountSnapshot,
} from "@codexhost/shared-contracts";
import type { JsonObject } from "@codexhost/protocol-core";
import { AppServerHost } from "../src/app-server-host.js";
import type { DelegationControlRegistration } from "../src/delegation-types.js";
import { HarnessAccountInspectionCache } from "../src/harness-accounts.js";
import { SharedThreadOwner } from "../src/shared-thread-owner.js";
import {
  SharedThreadBridge,
  connectSharedThreads,
  sharedThreadSocketPath,
} from "../src/shared-thread-bridge.js";
import type { SharedThreadPeer } from "../src/shared-thread-peer.js";
import {
  createRemoteAppServerWebSocketListener,
  prepareRemoteAppServerSocketDirectory,
} from "../src/remote-app-server.js";
import {
  createFixture,
  FakeOfficialProcess,
  JsonLineCollector,
  startExternalThread,
  startPiThread,
  startPiTurn,
  writeRequest,
} from "./app-server-host-fixture.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function session(adapter: FakeHarnessAdapter) {
  const value = adapter.sessions[0];
  if (!value) throw new Error("Expected one running Harness Session");
  return value;
}

function setup(options: { accountInspections?: HarnessAccountInspectionCache } = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), "shared-threads-"));
  const owner = new SharedThreadOwner();
  const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
  const open = vi.spyOn(adapter, "open");
  const diagnosticOutput = new PassThrough();
  const store = new MappingStore({ directory });
  const host = new AppServerHost({
    stockCodexPath: "/unused",
    arguments: [],
    externalOnly: true,
    environment: {
      HOME: directory,
      CODEX_HOME: path.join(directory, "codex"),
      CODEXHOST_DATA_DIR: directory,
    },
    desktopInput: owner.input,
    desktopOutput: owner.output,
    diagnosticOutput,
    mappingStore: store,
    externalAdapters: new Map([["pi", adapter]]),
    ...(options.accountInspections ? { accountInspections: options.accountInspections } : {}),
  });
  const running = host.run();
  cleanup.push(async () => {
    host.close();
    await running;
    owner.close();
    owner.output.end();
    rmSync(directory, { recursive: true, force: true });
  });
  function front(
    delegateCreates: boolean,
    connect: () => Promise<SharedThreadPeer | null> = async () => owner.connect(),
    mappingStoreDirectory?: string,
  ) {
    const bridge = new SharedThreadBridge({ connect, delegateCreates, diagnose: () => undefined });
    let delegationApi!: DelegationControlRegistration;
    const fixture = createFixture({
      sharedThreads: bridge,
      onDelegationApi: (api) => {
        delegationApi = api;
        return undefined;
      },
      ...(mappingStoreDirectory ? { mappingStoreDirectory } : {}),
    });
    const official = new JsonLineCollector(fixture.official.stdin);
    fixture.official.stdin.on("data", () => {
      for (const request of official.messages.splice(0)) {
        fixture.official.stdout.write(
          `${JSON.stringify({
            id: request.id,
            result: { data: [], nextCursor: null, backwardsCursor: null },
          })}\n`,
        );
      }
    });
    cleanup.push(async () => {
      fixture.host.close();
      await fixture.running;
      rmSync(fixture.mappingStoreDirectory, { recursive: true, force: true });
    });
    return { ...fixture, delegationApi };
  }
  return { owner, adapter, open, front, host, directory, diagnosticOutput };
}

async function rpc(
  front: { desktopInput: PassThrough; collector: JsonLineCollector },
  id: number,
  method: string,
  params: JsonObject,
) {
  writeRequest(front.desktopInput, { id, method, params });
  return front.collector.waitFor((message) => message.id === id);
}

/** A Desktop viewer built outside `createFixture`, which cannot share the owner's Account cache. */
function cacheSharingViewer(input: {
  accountInspections: HarnessAccountInspectionCache;
  sharedThreads: SharedThreadBridge;
}) {
  const directory = mkdtempSync(path.join(tmpdir(), "shared-cache-viewer-"));
  const desktopInput = new PassThrough();
  const desktopOutput = new PassThrough();
  const official = new FakeOfficialProcess();
  const startup = Promise.withResolvers<undefined>();
  const host = new AppServerHost({
    stockCodexPath: "/synthetic/codex",
    arguments: ["app-server"],
    desktopInput,
    desktopOutput,
    diagnosticOutput: new PassThrough(),
    mappingStore: new MappingStore({ directory }),
    environment: {
      HOME: directory,
      CODEX_HOME: path.join(directory, ".codex"),
      CODEXHOST_DATA_DIR: directory,
    },
    externalAdapters: new Map([["pi", new FakeHarnessAdapter(harnessIdSchema.parse("pi"))]]),
    spawnOfficial: vi.fn(() => {
      startup.resolve(undefined);
      return official as unknown as ChildProcessWithoutNullStreams;
    }) as unknown as typeof spawn,
    officialCloseTimeoutMs: 50,
    accountInspections: input.accountInspections,
    sharedThreads: input.sharedThreads,
  });
  const collector = new JsonLineCollector(desktopOutput);
  const requests = new JsonLineCollector(official.stdin);
  official.stdin.on("data", () => {
    for (const request of requests.messages.splice(0)) {
      official.stdout.write(
        `${JSON.stringify({
          id: request.id,
          result: { data: [], nextCursor: null, backwardsCursor: null },
        })}\n`,
      );
    }
  });
  const running = host.run();
  cleanup.push(async () => {
    host.close();
    await running;
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    host,
    collector,
    desktopInput,
    ready: startup.promise.then(
      () => new Promise<undefined>((resolve) => setImmediate(resolve, undefined)),
    ),
  };
}

const accountChanges = (host: AppServerHost) => {
  const events: ClientChannelEvent[] = [];
  host.clientEvents.subscribe((event) => {
    if (event.type === "harness-accounts-changed") events.push(event);
  });
  return events;
};
const accountNotifications = (collector: JsonLineCollector) =>
  collector.messages.filter((message) => message.method === HARNESS_ACCOUNTS_CHANGED_METHOD);

describe("shared external Threads", () => {
  it.each(["submit", "discard"])(
    "keeps SSH prewarms out of every viewer's history until used (%s)",
    async (action) => {
      const { front, adapter } = setup();
      const ssh = front(true);
      const desktop = front(false);
      const threadId = await startExternalThread(ssh, "codexhost/pi-native", 1, {
        codexhostPrewarm: true,
      });
      const late = front(false);
      for (const viewer of [ssh, desktop, late]) {
        await viewer.ready;
        expect(await rpc(viewer, 10, "thread/list", {})).toMatchObject({ result: { data: [] } });
        expect(viewer.collector.messages.filter((m) => m.method === "thread/started")).toEqual([]);
      }
      if (action === "submit") {
        await startPiTurn(ssh, threadId);
        for (const viewer of [ssh, desktop, late]) {
          await viewer.collector.waitFor((m) => m.method === "thread/started");
          expect(await rpc(viewer, 11, "thread/list", {})).toMatchObject({
            result: { data: [{ id: threadId }] },
          });
          expect(
            viewer.collector.messages.filter((m) => m.method === "thread/started"),
          ).toHaveLength(1);
        }
        session(adapter).succeedTurn();
      } else {
        expect(await rpc(ssh, 12, "codexhost/thread/prewarm/discard", { threadId })).toMatchObject({
          result: { discarded: true },
        });
        for (const viewer of [ssh, desktop, late]) {
          expect(await rpc(viewer, 13, "thread/list", {})).toMatchObject({ result: { data: [] } });
          expect(viewer.collector.messages.filter((m) => m.method === "thread/started")).toEqual(
            [],
          );
        }
      }
    },
  );

  it("steers from the other GUI through the same cancellation and replacement sequence", async () => {
    const { front, adapter, open } = setup();
    const ssh = front(true);
    const desktop = front(false);
    const threadId = await startPiThread(ssh);
    const turnId = await startPiTurn(ssh, threadId);
    session(adapter).completeCancellationOnRequest();
    const result = await rpc(desktop, 30, "turn/steer", {
      threadId,
      expectedTurnId: turnId,
      clientUserMessageId: "from-other-viewer",
      input: [{ type: "text", text: "change direction" }],
    });
    expect(result).not.toHaveProperty("error");
    for (const viewer of [ssh, desktop]) {
      const next = await viewer.collector.waitFor(
        (m) =>
          m.method === "turn/started" &&
          ((m.params as JsonObject).turn as JsonObject).id !== turnId,
      );
      expect(next).toMatchObject({
        params: { turn: { items: [{ type: "userMessage", clientId: "from-other-viewer" }] } },
      });
    }
    expect(open).toHaveBeenCalledOnce();
    session(adapter).succeedTurn();
  });

  it("routes multi-select cards through the shared owner and accepts only one GUI answer", async () => {
    const { front, adapter } = setup();
    const ssh = front(true);
    const desktop = front(false);
    const threadId = await startPiThread(ssh);
    const turnId = await startPiTurn(ssh, threadId);
    const interactionId = session(adapter).askQuestion({
      id: "pick",
      type: "choice",
      prompt: "Pick",
      multiple: true,
      optional: false,
      allowOther: false,
      options: [
        { value: "a", label: "Alpha" },
        { value: "b", label: "Beta" },
      ],
    });
    let id = 100;
    for (const viewer of [ssh, desktop]) {
      await vi.waitFor(async () =>
        expect(
          await rpc(viewer, id++, "codexhost/thread/questions/list", { threadId }),
        ).toMatchObject({
          result: { questions: [{ interactionId, turnId }] },
        }),
      );
      expect(viewer.collector.messages.some((m) => m.method === "item/tool/requestUserInput")).toBe(
        false,
      );
    }
    const params = { threadId, turnId, interactionId, answers: { pick: ["a", "b"] } };
    expect(await rpc(desktop, id++, "codexhost/thread/question/respond", params)).toMatchObject({
      result: { accepted: true },
    });
    expect(await rpc(ssh, id++, "codexhost/thread/question/respond", params)).toHaveProperty(
      "error",
    );
    expect(session(adapter).interactionResponses).toHaveLength(1);
    expect(await rpc(ssh, id++, "codexhost/thread/questions/list", { threadId })).toMatchObject({
      result: { questions: [] },
    });
    session(adapter).succeedTurn();
  });

  it("shows one approval on both GUIs and accepts only one answer", async () => {
    const { front, adapter } = setup();
    const ssh = front(true);
    const desktop = front(false);
    const threadId = await startPiThread(ssh);
    session(adapter).requestApprovalOnNextTurn("Allow shared action?");
    await startPiTurn(ssh, threadId);
    const a = await ssh.collector.waitFor((m) => m.method === "mcpServer/elicitation/request");
    const b = await desktop.collector.waitFor((m) => m.method === "mcpServer/elicitation/request");
    expect(a).toEqual(b);
    expect(String(a.id)).toMatch(/^shared-interaction:/);
    const late = front(false);
    const c = await late.collector.waitFor((m) => m.method === "mcpServer/elicitation/request");
    expect(c).toEqual(a);
    writeRequest(desktop.desktopInput, {
      id: String(b.id),
      result: { action: "accept", content: {}, _meta: null },
    });
    writeRequest(ssh.desktopInput, {
      id: String(a.id),
      result: { action: "accept", content: {}, _meta: null },
    });
    await vi.waitFor(() => expect(session(adapter).interactionResponses).toHaveLength(1));
    for (const viewer of [ssh, desktop, late]) {
      expect(
        await viewer.collector.waitFor((m) => m.method === "serverRequest/resolved"),
      ).toMatchObject({ params: { requestId: a.id, threadId } });
    }
    session(adapter).succeedTurn();
  });

  it("fails a disconnected shared operation without falling back to another Session", async () => {
    const { front, owner, adapter } = setup();
    const ssh = front(true);
    const desktop = front(false);
    const threadId = await startPiThread(ssh);
    await rpc(desktop, 10, "codexhost/thread/ownership/list", { threadIds: [threadId] });
    owner.close();
    const result = await rpc(desktop, 20, "turn/start", {
      threadId,
      input: [{ type: "text", text: "do not duplicate" }],
    });
    expect(result).toHaveProperty("error");
    expect(desktop.adapter.sessions).toHaveLength(0);
    expect(adapter.sessions).toHaveLength(1);
    writeRequest(desktop.desktopInput, {
      id: "shared-interaction:expired:1",
      result: { action: "accept", content: {}, _meta: null },
    });
    expect(await rpc(desktop, 21, "model/list", {})).toHaveProperty("result");
  });

  it("broadcasts rename and archive changes and filters subsequent lists", async () => {
    const { front } = setup();
    const ssh = front(true);
    const desktop = front(false);
    const threadId = await startPiThread(ssh);
    expect(
      await rpc(desktop, 20, "thread/name/set", { threadId, name: "shared title" }),
    ).not.toHaveProperty("error");
    expect(await rpc(ssh, 21, "thread/list", {})).toMatchObject({
      result: { data: [{ id: threadId, name: "shared title" }] },
    });
    expect(await rpc(desktop, 22, "thread/archive", { threadId })).not.toHaveProperty("error");
    await ssh.collector.waitFor((m) => m.method === "thread/archived");
    expect(await rpc(ssh, 23, "thread/list", {})).toMatchObject({ result: { data: [] } });
    expect(await rpc(desktop, 24, "thread/list", { archived: true })).toMatchObject({
      result: { data: [{ id: threadId }] },
    });
  });

  it("does not revive an archived shared Thread from a pinned legacy copy after reconnecting", async () => {
    const { front, directory, owner } = setup();
    const ssh = front(true);
    const threadId = await startPiThread(ssh);
    // A viewer's own Mapping Store can still hold a pre-sharing copy of the same Thread.
    const legacyDirectory = mkdtempSync(path.join(directory, "legacy-"));
    cpSync(path.join(directory, "threads"), path.join(legacyDirectory, "threads"), {
      recursive: true,
    });
    const pinned = "01984de2-8f74-7c91-a3b2-5c5e937cf318";
    mkdirSync(path.join(legacyDirectory, "sections"));
    writeFileSync(
      path.join(legacyDirectory, "sections", "placements.json"),
      JSON.stringify({
        formatVersion: 1,
        placements: [
          {
            hostThreadId: threadId,
            section: { id: pinned, name: "Pinned", appearance: null },
            enteredAt: new Date().toISOString(),
            beforeThreadId: null,
          },
        ],
      }),
    );
    await rpc(ssh, 40, "thread/name/set", { threadId, name: "canonical title" });
    await rpc(ssh, 41, "thread/archive", { threadId });
    let online = false;
    let viewer = front(true, async () => (online ? owner.connect() : null), legacyDirectory);
    expect(await rpc(viewer, 39, "thread/list", {})).toMatchObject({
      result: { data: [{ id: threadId }] },
    });
    online = true;
    const pinnedList = { sectionId: pinned, sortKey: "section_position" };
    for (let reconnect = 0; reconnect < 2; reconnect++) {
      expect(await rpc(viewer, 42, "thread/list", {})).toMatchObject({ result: { data: [] } });
      expect(await rpc(viewer, 43, "thread/list", pinnedList)).toMatchObject({
        result: { data: [] },
      });
      expect(await rpc(viewer, 44, "thread/list", { archived: true })).toMatchObject({
        result: { data: [{ id: threadId, name: "canonical title" }] },
      });
      expect(await rpc(viewer, 45, "codexhost/thread/catalog/read", {})).toMatchObject({
        result: { threads: [] },
      });
      expect(
        await rpc(viewer, 46, "codexhost/thread/catalog/read", { includeArchived: true }),
      ).toMatchObject({
        result: {
          threads: [{ id: threadId, name: "canonical title" }],
          archivedThreadIds: [threadId],
        },
      });
      if (reconnect === 0) {
        viewer.host.close();
        await viewer.running;
        viewer = front(true, undefined, legacyDirectory);
      }
    }
    await rpc(viewer, 47, "thread/unarchive", { threadId });
    expect(await rpc(viewer, 48, "thread/list", {})).toMatchObject({
      result: { data: [{ id: threadId, name: "canonical title" }] },
    });
    expect(await rpc(viewer, 49, "thread/list", pinnedList)).toMatchObject({
      result: { data: [] },
    });
    await expect(
      viewer.delegationApi.list({ limit: 25, sort: "updated-desc" }),
    ).resolves.toMatchObject({
      threads: [{ threadId, harnessId: "pi", title: "canonical title" }],
    });
  });

  it("renders the same accepted user message and streamed reply in both GUIs with one Session", async () => {
    const { front, adapter, open } = setup();
    const ssh = front(true);
    const desktop = front(false);
    // Wait for Desktop to subscribe before SSH emits thread/started, which is not replayed.
    await desktop.ready;
    expect(await rpc(desktop, 19, "thread/list", {})).toMatchObject({ result: { data: [] } });
    const threadId = await startPiThread(ssh);
    await desktop.collector.waitFor(
      (m) => m.method === "thread/started" && (m.params as JsonObject).thread !== undefined,
    );
    const accepted = await rpc(ssh, 20, "turn/start", {
      threadId,
      clientUserMessageId: "message-a",
      input: [{ type: "text", text: "hello from SSH" }],
    });
    expect(accepted).not.toHaveProperty("error");
    const ownStart = await ssh.collector.waitFor((m) => m.method === "turn/started");
    expect(ssh.collector.messages.indexOf(accepted)).toBeLessThan(
      ssh.collector.messages.indexOf(ownStart),
    );
    for (const viewer of [ssh, desktop]) {
      const start = await viewer.collector.waitFor((m) => m.method === "turn/started");
      expect(start).toMatchObject({
        params: {
          threadId,
          turn: {
            items: [
              { type: "userMessage", clientId: "message-a", content: [{ text: "hello from SSH" }] },
            ],
          },
        },
      });
    }
    session(adapter).appendText("same reply");
    for (const viewer of [ssh, desktop]) {
      await expect(
        viewer.collector.waitFor((m) => m.method === "item/agentMessage/delta"),
      ).resolves.toMatchObject({ params: { threadId, delta: "same reply" } });
    }
    expect(desktop.collector.messages.some((m) => m.id === 20)).toBe(false);
    expect(open).toHaveBeenCalledTimes(1);
    expect(ssh.adapter.sessions).toHaveLength(0);
    expect(desktop.adapter.sessions).toHaveLength(0);
    session(adapter).succeedTurn();
    await desktop.collector.waitFor((m) => m.method === "turn/completed");
  });

  it("deduplicates accepted message IDs across clients without replaying a Turn", async () => {
    const { owner, front, adapter } = setup();
    const ssh = front(true);
    const threadId = await startPiThread(ssh);
    const a = owner.connect();
    const b = owner.connect();
    const params = {
      threadId,
      clientUserMessageId: "same",
      input: [{ type: "text", text: "once" }],
    };
    const [one, two] = await Promise.all([
      a.request("turn/start", params),
      b.request("turn/start", params),
    ]);
    expect(one.result).toEqual(two.result);
    expect(one).not.toHaveProperty("error");
    session(adapter).succeedTurn();
    await ssh.collector.waitFor((m) => m.method === "turn/completed");
    expect((await b.request("turn/start", params)).result).toEqual(one.result);
    expect(
      await b.request("turn/start", { ...params, input: [{ type: "text", text: "different" }] }),
    ).toMatchObject({ error: { code: -32602 } });
    a.close();
    b.close();
  });

  it("keeps an active Session alive after a viewer disconnects and resumes its accumulated output", async () => {
    const { front, adapter, open } = setup();
    const ssh = front(true);
    const threadId = await startPiThread(ssh);
    await startPiTurn(ssh, threadId);
    session(adapter).appendText("before disconnect");
    ssh.host.disconnect();
    await ssh.running;
    session(adapter).appendText(" after disconnect");
    const desktop = front(false);
    await desktop.ready;
    const resume = await rpc(desktop, 20, "thread/resume", { threadId });
    expect(resume).not.toHaveProperty("error");
    expect(JSON.stringify(resume.result)).toContain("before disconnect after disconnect");
    expect(open).toHaveBeenCalledTimes(1);
    session(adapter).succeedTurn();
    await desktop.collector.waitFor((m) => m.method === "turn/completed");
  });

  it("merges shared Threads into the local list without importing them or changing native routing", async () => {
    const { front } = setup();
    const ssh = front(true);
    const threadId = await startPiThread(ssh);
    const desktop = front(false);
    await desktop.ready;
    expect(await rpc(desktop, 20, "thread/list", { cwd: ["/synthetic"] })).toMatchObject({
      result: { data: [{ id: threadId }] },
    });
    expect(await rpc(desktop, 21, "thread/list", { cwd: ["/other"] })).toMatchObject({
      result: { data: [] },
    });
    expect(
      await rpc(desktop, 22, "codexhost/thread/ownership/list", { threadIds: [threadId] }),
    ).toMatchObject({ result: { threads: [{ threadId, owner: "external", harnessId: "pi" }] } });
    expect(await desktop.mappingStore.listThreads()).toEqual([]);
    expect(await rpc(desktop, 23, "model/list", {})).toHaveProperty("result");
  });

  it.skipIf(process.platform === "win32")(
    "shares the same execution through the private Unix socket",
    async () => {
      const { owner, front, adapter, directory } = setup();
      // Unix socket paths are bounded; use a short real directory, not the macOS temp prefix.
      const environment = { CODEX_HOME: path.join("/tmp", path.basename(directory)) };
      const socketPath = sharedThreadSocketPath(environment);
      await prepareRemoteAppServerSocketDirectory(socketPath);
      const listener = createRemoteAppServerWebSocketListener({
        socketPath,
        diagnosticOutput: new PassThrough(),
        createSession: (streams) => owner.createSession(streams),
      });
      await listener.listen();
      cleanup.push(async () => {
        await listener.close();
        rmSync(environment.CODEX_HOME, { recursive: true, force: true });
      });
      const ssh = front(true);
      const threadId = await startPiThread(ssh);
      const peer = await connectSharedThreads(environment);
      expect(peer).not.toBeNull();
      if (!peer) throw new Error("Shared Thread socket did not connect");
      const events: JsonObject[] = [];
      peer.subscribe((m) => events.push(m));
      const accepted = await peer.request("turn/start", {
        threadId,
        input: [{ type: "text", text: "via socket" }],
      });
      expect(accepted).not.toHaveProperty("error");
      session(adapter).appendText("socket output");
      await vi.waitFor(() =>
        expect(events.some((m) => m.method === "item/agentMessage/delta")).toBe(true),
      );
      peer.close();
      session(adapter).succeedTurn();
      await ssh.collector.waitFor((m) => m.method === "turn/completed");
    },
  );

  it("reads the shared Mapping Store directly with live owner state when in-process", async () => {
    const sharedDir = mkdtempSync(path.join(tmpdir(), "shared-inproc-"));
    const sharedStore = new MappingStore({ directory: sharedDir });
    await sharedStore.initialize();
    const inprocOwner = new SharedThreadOwner();
    const inprocAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const inprocHost = new AppServerHost({
      stockCodexPath: "/unused",
      arguments: [],
      externalOnly: true,
      mappingStore: sharedStore,
      closeMappingStoreOnExit: false,
      desktopInput: inprocOwner.input,
      desktopOutput: inprocOwner.output,
      diagnosticOutput: new PassThrough(),
      externalAdapters: new Map([["pi", inprocAdapter]]),
    });
    const inprocRun = inprocHost.run();
    const inprocPeer = inprocOwner.connect();
    const inprocPeerRequestSpy = vi.spyOn(inprocPeer, "request");
    const inprocBridge = new SharedThreadBridge({
      connect: async () => inprocPeer,
      delegateCreates: true,
      ownsNativeSections: true,
      diagnose: () => undefined,
    });
    const inprocListSpy = vi.spyOn(inprocBridge, "list");
    const inprocOwnershipSpy = vi.spyOn(inprocBridge, "ownership");
    const desktop = createFixture({
      mappingStore: sharedStore,
      closeMappingStoreOnExit: false,
      sharedThreads: inprocBridge,
      sharedExternalStoreOwner: inprocHost.sharedExternalStoreOwner(),
    });
    const official = new JsonLineCollector(desktop.official.stdin);
    desktop.official.stdin.on("data", () => {
      for (const request of official.messages.splice(0)) {
        desktop.official.stdout.write(
          `${JSON.stringify({
            id: request.id,
            result: { data: [], nextCursor: null, backwardsCursor: null },
          })}\n`,
        );
      }
    });
    cleanup.push(async () => {
      desktop.host.close();
      await desktop.running;
      inprocHost.close();
      await inprocRun;
      inprocOwner.close();
      inprocOwner.output.end();
      await sharedStore.close();
      rmSync(sharedDir, { recursive: true, force: true });
    });

    await desktop.ready;
    const threadId = await startPiThread(desktop);
    await rpc(desktop, 20, "turn/start", {
      threadId,
      input: [{ type: "text", text: "running turn" }],
    });
    await desktop.collector.waitFor((m) => m.method === "turn/started");

    const listed = await rpc(desktop, 21, "thread/list", {});
    expect(listed).toMatchObject({
      result: { data: [{ id: threadId, status: { type: "active" } }] },
    });
    const catalog = await rpc(desktop, 22, "codexhost/thread/catalog/read", {});
    expect(catalog).toMatchObject({
      result: {
        threads: [{ id: threadId, status: { type: "active" } }],
        ownership: [{ threadId, owner: "external", harnessId: "pi" }],
      },
    });
    expect(inprocListSpy).not.toHaveBeenCalled();
    expect(inprocOwnershipSpy).not.toHaveBeenCalled();

    const read = await rpc(desktop, 23, "thread/read", { threadId, includeTurns: true });
    expect(read).not.toHaveProperty("error");

    // Official Desktop requests resolve ownership directly from the shared MappingStore without RPC.
    inprocPeerRequestSpy.mockClear();
    const ownership = await rpc(desktop, 24, "codexhost/thread/ownership/list", {
      threadIds: ["official-inproc-thread", threadId],
    });
    expect(ownership).toMatchObject({
      result: {
        threads: [
          { threadId: "official-inproc-thread", owner: "codex" },
          { threadId, owner: "external", harnessId: "pi" },
        ],
      },
    });
    expect(inprocPeerRequestSpy).not.toHaveBeenCalled();

    session(inprocAdapter).succeedTurn();
    await desktop.collector.waitFor((m) => m.method === "turn/completed");
  });

  it.each(["submit", "discard"] as const)(
    "routes an idle-reclaimed shared prewarm back to the external owner (%s)",
    async (action) => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
      const sharedDir = mkdtempSync(path.join(tmpdir(), "shared-prewarm-idle-"));
      const sharedStore = new MappingStore({ directory: sharedDir });
      await sharedStore.initialize();
      const inprocOwner = new SharedThreadOwner();
      const inprocAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
      const inprocHost = new AppServerHost({
        stockCodexPath: "/unused",
        arguments: [],
        externalOnly: true,
        environment: {
          HOME: sharedDir,
          CODEX_HOME: path.join(sharedDir, "codex"),
          CODEXHOST_DATA_DIR: sharedDir,
        },
        mappingStore: sharedStore,
        closeMappingStoreOnExit: false,
        desktopInput: inprocOwner.input,
        desktopOutput: inprocOwner.output,
        diagnosticOutput: new PassThrough(),
        externalAdapters: new Map([["pi", inprocAdapter]]),
      });
      const inprocRun = inprocHost.run();
      const desktopBridge = new SharedThreadBridge({
        connect: async () => inprocOwner.connect(),
        delegateCreates: true,
        ownsNativeSections: true,
        diagnose: () => undefined,
      });
      const desktop = createFixture({
        mappingStore: sharedStore,
        closeMappingStoreOnExit: false,
        sharedThreads: desktopBridge,
        sharedExternalStoreOwner: inprocHost.sharedExternalStoreOwner(),
      });
      const peerViewer = createFixture({
        sharedThreads: new SharedThreadBridge({
          connect: async () => inprocOwner.connect(),
          delegateCreates: false,
          diagnose: () => undefined,
        }),
      });
      const officialMethods: string[] = [];
      for (const viewer of [desktop, peerViewer]) {
        const official = new JsonLineCollector(viewer.official.stdin);
        viewer.official.stdin.on("data", () => {
          for (const request of official.messages.splice(0)) {
            if (typeof request.method === "string") officialMethods.push(request.method);
            viewer.official.stdout.write(
              `${JSON.stringify({
                id: request.id,
                result: { data: [], nextCursor: null, backwardsCursor: null },
              })}\n`,
            );
          }
        });
      }
      try {
        await desktop.ready;
        await peerViewer.ready;
        expect(
          await rpc(desktop, 5, IDLE_RELEASE_SETTINGS_METHOD, {
            enabled: true,
            timeoutMinutes: 5,
          }),
        ).not.toHaveProperty("error");

        const threadId = await startExternalThread(desktop, "codexhost/pi-native", 10, {
          codexhostPrewarm: true,
        });
        expect(await sharedStore.getThread(hostThreadIdSchema.parse(threadId))).not.toBeNull();

        await vi.advanceTimersByTimeAsync(2 * 60_000 + 1_000);
        await vi.waitFor(async () =>
          expect(await sharedStore.getThread(hostThreadIdSchema.parse(threadId))).toBeNull(),
        );

        // Both in-process direct lookup and cross-process ownership RPC must still see the suspended draft.
        for (const viewer of [desktop, peerViewer]) {
          for (const includeRoleSnapshots of [false, true]) {
            expect(
              await rpc(
                viewer,
                includeRoleSnapshots ? 111 : 11,
                "codexhost/thread/ownership/list",
                {
                  threadIds: [threadId],
                  ...(includeRoleSnapshots ? { includeRoleSnapshots: true } : {}),
                },
              ),
            ).toMatchObject({
              result: { threads: [{ threadId, owner: "external", harnessId: "pi" }] },
            });
          }
        }
        // A second viewer without a cached `#known` entry still routes reads of the suspended draft externally.
        expect(
          await rpc(peerViewer, 112, "thread/turns/list", { threadId, itemsView: "full" }),
        ).toMatchObject({ result: { data: [] } });
        expect(officialMethods).not.toContain("thread/turns/list");

        if (action === "submit") {
          const started = await rpc(desktop, 12, "turn/start", {
            threadId,
            input: [{ type: "text", text: "after idle suspend" }],
          });
          expect(started).not.toHaveProperty("error");
          expect(officialMethods).not.toContain("turn/start");
          expect(inprocAdapter.sessions).toHaveLength(2);
          for (const viewer of [desktop, peerViewer]) {
            await viewer.collector.waitFor((m) => m.method === "thread/started");
          }
          inprocAdapter.sessions.at(-1)?.succeedTurn();
          await desktop.collector.waitFor((m) => m.method === "turn/completed");
        } else {
          expect(await rpc(desktop, 12, THREAD_PREWARM_DISCARD_METHOD, { threadId })).toMatchObject(
            { result: { discarded: true } },
          );
          for (const viewer of [desktop, peerViewer]) {
            expect(
              await rpc(viewer, 13, "codexhost/thread/ownership/list", { threadIds: [threadId] }),
            ).toMatchObject({
              result: { threads: [{ threadId, owner: "codex" }] },
            });
          }
          expect(await rpc(desktop, 14, THREAD_PREWARM_DISCARD_METHOD, { threadId })).toMatchObject(
            { result: { discarded: false } },
          );
        }
      } finally {
        vi.useRealTimers();
        desktop.host.close();
        peerViewer.host.close();
        await Promise.all([desktop.running, peerViewer.running]);
        inprocHost.close();
        await inprocRun;
        inprocOwner.close();
        inprocOwner.output.end();
        await sharedStore.close();
        rmSync(sharedDir, { recursive: true, force: true });
        rmSync(peerViewer.mappingStoreDirectory, { recursive: true, force: true });
      }
    },
  );

  it("delegates the session recycle from a Desktop viewer to the shared owner", async () => {
    const { front, adapter } = setup();
    const desktop = front(true);
    const threadId = await startExternalThread(desktop, "codexhost/pi-native", 1, {
      codexhostPrewarm: true,
    });
    const close = vi.spyOn(session(adapter), "close");

    expect(await rpc(desktop, 60, SESSIONS_RECYCLE_METHOD, {})).toMatchObject({
      result: {
        released: [],
        skipped: [],
        prewarmsSkipped: [],
        prewarmsDiscarded: [{ threadId, harnessId: "pi" }],
        harnesses: [{ harnessId: "pi", status: "recycled", prewarmsDiscardedCount: 1 }],
      },
    });
    expect(close).toHaveBeenCalledOnce();
    expect(desktop.adapter.sessions).toHaveLength(0);
    expect(await rpc(desktop, 61, "thread/list", {})).toMatchObject({ result: { data: [] } });
    expect(await rpc(desktop, 62, SESSIONS_RECYCLE_METHOD, { harnessId: "unknown" })).toMatchObject(
      { error: { code: -32077 } },
    );
  });

  const account: HarnessAccountSnapshot = {
    email: "person@example.com",
    plan: "max",
    credits: { usedPercent: 25, periodType: "five_hour" },
  };
  const forcedRefresh = {
    id: 1,
    method: "codexhost/harness/accounts/inspect",
    params: { harnessId: "pi", refresh: true },
  };

  it("delivers one account change to a Desktop viewer that shares the owner's Account cache", async () => {
    const accountInspections = new HarnessAccountInspectionCache();
    const { host: owner, owner: shared, adapter } = setup({ accountInspections });
    const inspectAccount = vi.fn(async () => account);
    Object.assign(adapter, { inspectAccount });
    const desktop = cacheSharingViewer({
      accountInspections,
      sharedThreads: new SharedThreadBridge({
        connect: async () => shared.connect(),
        delegateCreates: true,
        ownsNativeSections: true,
        diagnose: () => undefined,
      }),
    });
    const ownerChanges = accountChanges(owner);
    const viewerChanges = accountChanges(desktop.host);
    await desktop.ready;

    writeRequest(shared.input, forcedRefresh);
    await vi.waitFor(() => expect(accountNotifications(desktop.collector)).toHaveLength(1));
    expect(accountNotifications(desktop.collector)).toEqual([
      { method: HARNESS_ACCOUNTS_CHANGED_METHOD, params: { harnessId: "pi" } },
    ]);
    // The re-read a client does after the notification reuses the shared snapshot and stays silent.
    expect(
      await rpc(desktop, 10, "codexhost/harness/accounts/inspect", { harnessId: "pi" }),
    ).toMatchObject({ result: { harnessId: "pi", account } });
    expect(accountNotifications(desktop.collector)).toHaveLength(1);
    expect(ownerChanges).toMatchObject([{ harnessId: "pi" }]);
    expect(viewerChanges).toMatchObject([{ harnessId: "pi" }]);
    expect(inspectAccount).toHaveBeenCalledOnce();
    expect(inspectAccount).toHaveBeenLastCalledWith({ refresh: true });
  });

  it("forwards one account change to a Desktop viewer with a private Account cache and drops its stale snapshot", async () => {
    const { front, host: owner, owner: shared, adapter } = setup();
    Object.assign(adapter, { inspectAccount: vi.fn(async () => account) });
    const desktop = front(false);
    const fresh: HarnessAccountSnapshot = {
      ...account,
      credits: { usedPercent: 75, periodType: "five_hour" },
    };
    const viewerReads = vi.fn(async () => fresh);
    Object.assign(desktop.adapter, { inspectAccount: viewerReads });
    const ownerChanges = accountChanges(owner);
    const viewerChanges = accountChanges(desktop.host);
    const read = { harnessId: "pi" };

    // The viewer's private cache holds a snapshot read from its own Harness.
    expect(await rpc(desktop, 10, "codexhost/harness/accounts/inspect", read)).toMatchObject({
      result: { account: fresh },
    });
    expect(await rpc(desktop, 11, "codexhost/harness/accounts/inspect", read)).toMatchObject({
      result: { account: fresh },
    });
    expect(viewerReads).toHaveBeenCalledOnce();

    writeRequest(shared.input, forcedRefresh);
    await vi.waitFor(() => expect(viewerChanges).toHaveLength(1));
    // The next read goes native again: the stale private snapshot was dropped.
    expect(await rpc(desktop, 12, "codexhost/harness/accounts/inspect", read)).toMatchObject({
      result: { account: fresh },
    });
    expect(viewerReads).toHaveBeenCalledTimes(2);
    expect(accountNotifications(desktop.collector)).toEqual([
      { method: HARNESS_ACCOUNTS_CHANGED_METHOD, params: { harnessId: "pi" } },
    ]);
    expect(ownerChanges).toMatchObject([{ harnessId: "pi" }]);
    expect(viewerChanges).toMatchObject([{ harnessId: "pi" }]);
  });
});
