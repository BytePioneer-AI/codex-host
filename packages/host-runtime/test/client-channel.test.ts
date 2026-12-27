import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostTurnSnapshot } from "@codexhost/harness-adapter";
import {
  HostClientChannel,
  discoverHostClientChannel,
  type HostClientUpdate,
} from "@codexhost/desktop-control";
import { decodeExternalTransportSelection } from "@codexhost/protocol-core";
import {
  GROUP_ROOMS_CAPABILITY,
  GROUP_TURN_NOTIFICATIONS_CAPABILITY,
  HARNESS_ACCOUNTS_CHANGED_CAPABILITY,
  LIVE_DELTA_CAPABILITY,
  COMPOSER_SUGGESTION_CAPABILITY,
  REASONING_TRANSCRIPT_COMMAND,
  RELATED_THREADS_CHANGED_CAPABILITY,
  WATCH_SETS_CHANGED_CAPABILITY,
  WATCH_SETS_HOST_LIST_METHOD,
  THREAD_STEER_STRICT_TARGET_PARAM,
  clientChannelEventSchema,
  harnessIdSchema,
  clientThreadSnapshotSchema,
  harnessModelRefIdSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  hostThreadIdSchema,
  hostTurnIdSchema,
  jsonObjectSchema,
  type ClientChannelCursor,
  type ClientChannelEvent,
} from "@codexhost/shared-contracts";
import { ClientChannelEvents, ItemDeltaOffsetTracker } from "../src/client-channel-events.js";
import { routeDelegationRequest } from "../src/delegation-control-server.js";
import { DelegationControlRegistry } from "../src/delegation-control-registry.js";
import { ClientCommandReceipts } from "../src/client-command-receipts.js";
import { startClientChannelServer } from "../src/client-channel-server.js";
import { formatHostSkillsPrompt } from "../src/host-skills-prompt.js";
import { compactClientSnapshot } from "../src/client-snapshot-compaction.js";
import type { ExternalHistoryPage } from "../src/external-thread-history.js";
import { PINNED_THREAD_SECTION_ID } from "../src/external-thread-pins.js";
import {
  createOwnedConnectionBackend,
  OfficialRuntimeScope,
} from "../src/codex-runtime/official-runtime-scope.js";
import type { OfficialAppServerExit } from "../src/official-app-server-connection.js";
import {
  createFixture,
  JsonLineCollector,
  startPiThread,
  startExternalThread,
  completePiTurn,
  rollbackCapableAdapter,
  startPiTurn,
  stopFixture,
  writeRequest,
  requiredMessageId,
  readJsonLine,
} from "./app-server-host-fixture.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function setup(
  options: Parameters<typeof createFixture>[0] = {},
  owner?: "service",
  watchSets?: DelegationControlRegistry,
) {
  const fixture = createFixture(options);
  cleanup.push(() => stopFixture(fixture));
  await fixture.ready;
  const directory = mkdtempSync(path.join(tmpdir(), "client-channel-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const server = await startClientChannelServer({
    target: fixture.host,
    environment: {},
    directory,
    ...(owner ? { owner } : {}),
    ...(watchSets ? { watchSets } : {}),
  });
  cleanup.push(() => server.close());
  const a = new HostClientChannel(directory, server.descriptor),
    b = new HostClientChannel(directory, server.descriptor);
  cleanup.push(() => {
    a.close();
    b.close();
  });
  const events: HostClientUpdate[] = [];
  a.subscribe((event) => events.push(event));
  await Promise.all([a.start(), b.start()]);
  return { fixture, directory, server, a, b, events };
}
function current(fixture: ReturnType<typeof createFixture>) {
  const session = fixture.adapter.sessions[0];
  if (!session) throw new Error("Missing fake Session");
  return session;
}

describe("public authenticated owner channel", () => {
  it.each(["end", "error"])("reports independent follow stream %s", async (outcome) => {
    const { a } = await setup({}, "service");
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
      },
    });
    const fetchResponse = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(body));
    const controller = new AbortController();
    const disconnected = vi.fn();
    try {
      await a.followThread("native-test", controller.signal, disconnected);
    } finally {
      fetchResponse.mockRestore();
    }
    stream.enqueue(new TextEncoder().encode("\n"));
    if (outcome === "end") stream.close();
    else stream.error(new Error("Follow transport was lost"));
    await vi.waitFor(() => expect(disconnected).toHaveBeenCalledOnce());
    // The other RPCs still use the live event channel.
    await expect(
      a.request("codexhost/thread/ownership/list", { threadIds: ["native-test"] }),
    ).resolves.toEqual({ threads: [{ threadId: "native-test", owner: "codex" }] });
  });

  it("reads an external Adapter's draft command catalog without inspecting or starting a Session", async () => {
    const { fixture, a } = await setup();
    const inspect = vi.spyOn(fixture.adapter, "inspect");
    const catalog = {
      commands: [
        { id: "pi.plan", invocation: "/plan", label: "Plan", argumentMode: "text" as const },
      ],
    };
    Object.assign(fixture.adapter, { commandCatalog: catalog, liveCommandCatalog: true });

    await expect(
      a.request("codexhost/harness/commands/inspect", { harnessId: "pi", cwd: "/synthetic" }),
    ).resolves.toEqual({ ...catalog, source: "static" });
    expect(inspect).not.toHaveBeenCalled();
    expect(fixture.adapter.sessions).toHaveLength(0);
    await expect(
      a.request("codexhost/harness/commands/inspect", { harnessId: "pi", extra: true }),
    ).rejects.toMatchObject({ code: -32602 });
  });

  it("broadcasts completed explicit inspection refreshes, including normalized failures", async () => {
    const { fixture, a, events } = await setup();
    const inspect = vi.spyOn(fixture.adapter, "inspect");
    const changes = () => events.filter((event) => event.type === "harness-inspection-changed");
    await a.request("codexhost/harness/inspect", { harnessId: "pi" });
    expect(changes()).toHaveLength(0);
    const ready = await fixture.adapter.inspect();
    const pending = Promise.withResolvers<typeof ready>();
    inspect.mockReturnValueOnce(pending.promise);
    const refreshed = a.request("codexhost/harness/inspect", {
      harnessId: "pi",
      refresh: true,
      purpose: "availability",
    });
    await vi.waitFor(() =>
      expect(inspect).toHaveBeenCalledWith({ refresh: true, purpose: "availability" }),
    );
    expect(changes()).toHaveLength(0);
    pending.resolve(ready);
    await refreshed;
    await vi.waitFor(() => expect(changes()).toHaveLength(1));
    inspect.mockResolvedValueOnce({
      status: "unavailable",
      error: { code: "authenticationRequired", message: "Please log in", retryable: true },
    });
    await fixture.host.handleConsoleRequest("codexhost/harness/inspect", {
      harnessId: "pi",
      refresh: true,
      credentialAccess: "retry",
    });
    expect(inspect).toHaveBeenLastCalledWith({ refresh: true, credentialAccess: "retry" });
    await vi.waitFor(() => expect(changes()).toHaveLength(2));
    expect(changes()).toEqual([
      expect.objectContaining({
        harnessId: "pi",
        cursor: expect.objectContaining({ epoch: expect.any(String) }),
      }),
      expect.objectContaining({ harnessId: "pi" }),
    ]);
    expect(fixture.adapter.sessions).toHaveLength(0);
  });

  it("notifies Web clients when the CLI control route refreshes a project catalog", async () => {
    const api = new DelegationControlRegistry();
    const { fixture, events } = await setup({
      onDelegationApi: (registration) => api.register(registration, { harnessCatalog: true }),
    });
    const inspect = vi.spyOn(fixture.adapter, "inspect");
    const call = (refresh: boolean, credentialAccess?: "retry") =>
      routeDelegationRequest({ api }, "/v1/harness/inspect", {
        harnessId: "pi",
        cwd: process.cwd(),
        refresh,
        ...(credentialAccess ? { credentialAccess } : {}),
      });
    const changes = () => events.filter((event) => event.type === "harness-inspection-changed");
    await call(false);
    expect(changes()).toHaveLength(0);
    await call(true); // MCP also uses this route for a refresh, not for re-detect.
    expect(inspect).toHaveBeenLastCalledWith({ cwd: process.cwd(), refresh: true });
    await call(true, "retry");
    expect(inspect).toHaveBeenLastCalledWith({
      cwd: process.cwd(),
      refresh: true,
      credentialAccess: "retry",
    });
    await vi.waitFor(() =>
      expect(changes()).toEqual([
        expect.objectContaining({ harnessId: "pi" }),
        expect.objectContaining({ harnessId: "pi" }),
      ]),
    );
  });

  it.each([false, true])(
    "broadcasts a Codex refresh after its failure=%s result",
    async (fails) => {
      const { fixture, a, events } = await setup();
      const response = a.request("codexhost/harness/inspect", {
        harnessId: "codex",
        refresh: true,
      });
      let request = await readJsonLine(fixture.official.stdin);
      if (request.method === "initialize") {
        fixture.official.stdout.write(
          `${JSON.stringify({ id: request.id, result: { userAgent: "fixture" } })}\n`,
        );
        request = await readJsonLine(fixture.official.stdin);
        if (request.method === "initialized") request = await readJsonLine(fixture.official.stdin);
      }
      expect(request.method).toBe("model/list");
      fixture.official.stdout.write(
        `${JSON.stringify({
          id: request.id,
          ...(fails ? { error: { code: -1, message: "unavailable" } } : { result: { data: [] } }),
        })}\n`,
      );
      if (!fails) {
        const account = await readJsonLine(fixture.official.stdin);
        expect(account.method).toBe("account/read");
        fixture.official.stdout.write(
          `${JSON.stringify({
            id: account.id,
            result: {
              requiresOpenaiAuth: true,
              account: { type: "chatgpt", email: "a@example.com", accountId: "account-a" },
            },
          })}\n`,
        );
        const config = await readJsonLine(fixture.official.stdin);
        expect(config.method).toBe("config/read");
        fixture.official.stdout.write(
          `${JSON.stringify({ id: config.id, result: { config: {}, origins: {} } })}\n`,
        );
        const permission = await readJsonLine(fixture.official.stdin);
        expect(permission.method).toBe("permissionProfile/list");
        fixture.official.stdout.write(
          `${JSON.stringify({ id: permission.id, result: { data: [] } })}\n`,
        );
      }
      expect(await response).toMatchObject({ status: fails ? "error" : "ready" });
      await vi.waitFor(() =>
        expect(events.filter((event) => event.type === "harness-inspection-changed")).toEqual([
          expect.objectContaining({ harnessId: "codex" }),
        ]),
      );
    },
  );

  it("broadcasts one Codex catalog invalidation when the replacement backend is ready", async () => {
    const starting = Promise.withResolvers<undefined>();
    const ready = Promise.withResolvers<undefined>();
    let replace = false;
    const scope = new OfficialRuntimeScope({
      permanentHome: tmpdir(),
      diagnosticOutput: new PassThrough(),
      shouldReplaceIdleBackend: () => replace,
      createBackend: () => {
        const model = replace ? "updated-model" : "original-model";
        replace = false;
        return createOwnedConnectionBackend(async () => {
          if (model === "updated-model") {
            starting.resolve(undefined);
            await ready.promise;
          }
          const stdin = new PassThrough();
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const closed = Promise.withResolvers<OfficialAppServerExit>();
          const requests = new JsonLineCollector(stdin);
          stdin.on("data", () => {
            for (const { id, method } of requests.messages.splice(0)) {
              if (id === undefined) continue;
              const result =
                method === "initialize"
                  ? { userAgent: "fixture" }
                  : { data: method === "model/list" ? [{ model, isDefault: true }] : [] };
              stdout.write(`${JSON.stringify({ id, result })}\n`);
            }
          });
          return {
            stdin,
            stdout,
            stderr,
            closed: closed.promise,
            close() {
              stdin.end();
              stdout.end();
              stderr.end();
              closed.resolve({ code: 0, signal: null });
            },
          };
        });
      },
    });
    cleanup.push(() => scope.close());
    const { fixture, a, events } = await setup({ externalOnly: true, officialRuntimeScope: scope });
    const journal = fixture.host.clientEvents;
    const before = journal.cursor;
    const inspect = () => a.request("codexhost/harness/inspect", { harnessId: "codex" });
    await expect(inspect()).resolves.toMatchObject({
      catalog: { models: [expect.objectContaining({ label: "original-model" })] },
    });
    expect(journal.cursor).toEqual(before);

    replace = true;
    const refreshed = inspect();
    await starting.promise;
    const whileStarting = journal.cursor;
    ready.resolve(undefined);
    await expect(refreshed).resolves.toMatchObject({
      catalog: { models: [expect.objectContaining({ label: "updated-model" })] },
    });
    expect(whileStarting).toEqual(before);
    await inspect();
    await vi.waitFor(() =>
      expect(events.filter((event) => event.type === "harness-inspection-changed")).toEqual([
        expect.objectContaining({ harnessId: "codex" }),
      ]),
    );
    expect(journal.cursor.sequence).toBe(before.sequence + 1);
  });

  it("forwards the GUI's paginated Revert with canonical identities and notifies both clients", async () => {
    const adapter = rollbackCapableAdapter();
    const { fixture, a, b, events } = await setup({ externalAdapters: new Map([["pi", adapter]]) });
    const threadId = await startExternalThread(fixture, "codexhost/pi-native", 1, {
      historyMode: "paginated",
    });
    const first = await completePiTurn(fixture, threadId, 2);
    const last = await completePiTurn(fixture, threadId, 3);
    await expect(a.request("thread/revert", { threadId, beforeTurnId: "stale" })).rejects.toThrow(
      "boundary",
    );
    expect(adapter.sessions).toHaveLength(1);
    await expect(
      a.request("thread/revert", { threadId, beforeTurnId: last }),
    ).resolves.toMatchObject({ thread: { id: threadId, turns: [] } });
    await vi.waitFor(() =>
      expect(
        events.some((event) => event.type === "changed" && event.method === "thread/reverted"),
      ).toBe(true),
    );
    expect((await b.snapshot(threadId)).turnsPage.data.map((turn) => turn.id)).toEqual([first]);
    expect(adapter.sessions).toHaveLength(2);
  });

  it("shares confirmed display order across Desktop, Web and Console without Harness execution", async () => {
    const { fixture, a, b, events } = await setup();
    const get = "codexhost/harness/display-settings/get";
    const set = "codexhost/harness/display-settings/set";
    expect(await a.request("codexhost/harness/display-settings/capabilities", {})).toEqual({
      events: true,
    });
    const first = [{ agent: "pi", section: "more" }];
    writeRequest(fixture.desktopInput, { id: 710, method: set, params: { entries: first } });
    await fixture.collector.waitFor((message) => message.id === 710);
    await vi.waitFor(() =>
      expect(events.some((event) => event.type === "display-settings-changed")).toBe(true),
    );
    expect(await a.request(get, {})).toEqual({ entries: first });
    expect(await fixture.host.handleConsoleRequest(get, {})).toEqual({
      result: { entries: first },
    });
    const second = [{ agent: "grok", section: "main" }];
    await b.request(set, { entries: second });
    expect(
      await fixture.collector.waitFor(
        (message) => message.method === "codexhost/harness/display-settings/changed",
      ),
    ).toMatchObject({ params: {} });
    expect(await fixture.host.handleConsoleRequest(get, {})).toEqual({
      result: { entries: second },
    });
    await fixture.host.handleConsoleRequest(set, { entries: [] });
    expect(await a.request(get, {})).toEqual({ entries: [] });
    await vi.waitFor(() =>
      expect(events.filter((event) => event.type === "display-settings-changed")).toHaveLength(3),
    );
    const before = events.filter((event) => event.type === "display-settings-changed").length;
    await expect(a.request(set, { entries: [{ agent: "", section: "main" }] })).rejects.toThrow();
    expect(events.filter((event) => event.type === "display-settings-changed")).toHaveLength(
      before,
    );
    expect(await b.request(get, {})).toEqual({ entries: [] });
    expect(
      JSON.parse(
        readFileSync(
          path.join(fixture.mappingStoreDirectory, "harness-display-settings-v1.json"),
          "utf8",
        ),
      ),
    ).toEqual([]);
    expect(fixture.adapter.sessions).toHaveLength(0);
  });
  it("shares durable preferences between Desktop and Web without creating Harness sessions", async () => {
    const { fixture, a, b, events } = await setup();
    const model = fixture.adapter.catalog.defaultModel;
    assert(model, "Expected a default Model in the fake catalog");
    const patchMethod = "codexhost/harness/preferences/patch";
    const getMethod = "codexhost/harness/preferences/get";
    writeRequest(fixture.desktopInput, {
      id: 700,
      method: patchMethod,
      params: jsonObjectSchema.parse({
        scope: "external",
        operations: [
          { kind: "idleRelease", value: { enabled: true, timeoutMinutes: 20 } },
          {
            kind: "newThread",
            lastHarness: "pi",
            harnessId: "pi",
            configuration: { model },
          },
        ],
      }),
    });
    await fixture.collector.waitFor((message) => message.id === 700);
    await vi.waitFor(() =>
      expect(events.some((event) => event.type === "preferences-changed")).toBe(true),
    );
    expect(await a.request(getMethod, {})).toMatchObject({
      values: {
        idleRelease: { enabled: true, timeoutMinutes: 20 },
        newThread: { lastHarness: "pi", byHarness: { pi: { model } } },
      },
    });
    await b.request(patchMethod, {
      operations: [{ kind: "favorite", harnessId: "pi", modelId: model.id, enabled: true }],
    });
    writeRequest(fixture.desktopInput, { id: 701, method: getMethod, params: {} });
    expect(await fixture.collector.waitFor((message) => message.id === 701)).toMatchObject({
      result: { values: { favorites: { pi: [model.id] } } },
    });
    expect(
      JSON.parse(
        readFileSync(
          path.join(fixture.mappingStoreDirectory, "harness-preferences-v1.json"),
          "utf8",
        ),
      ).scopes.external.favorites.pi,
    ).toEqual([model.id]);
    const codexDefault = { newThread: { byHarness: { codex: { model: { id: "gpt" } } } } };
    await expect(
      a.request(patchMethod, {
        operations: [
          { kind: "newThread", harnessId: "codex", configuration: { model: { id: "gpt" } } },
        ],
      }),
    ).resolves.toMatchObject({ values: codexDefault });
    const codexPreferences = b.request(getMethod, {});
    let request = await readJsonLine(fixture.official.stdin);
    if (request.method === "initialize") {
      fixture.official.stdout.write(
        `${JSON.stringify({ id: request.id, result: { userAgent: "fixture" } })}\n`,
      );
      request = await readJsonLine(fixture.official.stdin);
      if (request.method === "initialized") request = await readJsonLine(fixture.official.stdin);
    }
    expect(request.method).toBe("model/list");
    fixture.official.stdout.write(
      `${JSON.stringify({ id: request.id, result: { data: [{ model: "gpt", isDefault: true }] } })}\n`,
    );
    const account = await readJsonLine(fixture.official.stdin);
    expect(account.method).toBe("account/read");
    fixture.official.stdout.write(
      `${JSON.stringify({
        id: account.id,
        result: {
          requiresOpenaiAuth: true,
          account: { type: "chatgpt", email: "a@example.com", accountId: "account-a" },
        },
      })}\n`,
    );
    const config = await readJsonLine(fixture.official.stdin);
    expect(config.method).toBe("config/read");
    fixture.official.stdout.write(
      `${JSON.stringify({ id: config.id, result: { config: {}, origins: {} } })}\n`,
    );
    await expect(codexPreferences).resolves.toMatchObject({ values: codexDefault });
    expect(fixture.adapter.sessions).toHaveLength(0);
  });
  it("rejects unauthenticated/browser-origin traffic and official Thread execution", async () => {
    const { server, a, fixture } = await setup();
    const url = `http://127.0.0.1:${server.descriptor.port}/v1/rpc`;
    expect((await fetch(url, { method: "POST", body: "{}" })).status).toBe(401);
    expect(
      (
        await fetch(url, {
          method: "POST",
          headers: {
            authorization: `Bearer ${server.descriptor.token}`,
            origin: "http://untrusted.invalid",
          },
          body: "{}",
        })
      ).status,
    ).toBe(401);
    if (process.platform !== "win32")
      expect(statSync(server.descriptorPath).mode & 0o777).toBe(0o600);
    await expect(a.request("thread/start", { model: "gpt-5", cwd: "/synthetic" })).rejects.toThrow(
      "Only external",
    );
    await expect(
      a.request("thread/read", { threadId: "official", includeTurns: false }),
    ).rejects.toThrow("Only external");
    await expect(a.request("thread/resume", { threadId: "official" })).rejects.toThrow(
      "Only external",
    );
    expect(fixture.adapter.sessions).toHaveLength(0);
  });
  it("streams GUI changes and supplies absolute snapshots without another Adapter", async () => {
    const { fixture, a, b, events } = await setup();
    const id = await startPiThread(fixture);
    await startPiTurn(fixture, id);
    current(fixture).appendText("shared text");
    await vi.waitFor(() =>
      expect(
        events.some(
          (event) => event.type === "changed" && event.method === "item/agentMessage/delta",
        ),
      ).toBe(true),
    );
    const first = await a.snapshot(id),
      second = await b.snapshot(id);
    expect(JSON.stringify(first.turnsPage)).toContain("shared text");
    expect(second.turnsPage).toEqual(first.turnsPage);
    expect(JSON.stringify(first.turnsPage)).toContain("synthetic");
    expect(first.cursor.epoch).toBe(second.cursor.epoch);
    expect(fixture.adapter.sessions).toHaveLength(1);
    current(fixture).succeedTurn();
  });
  it("serves history, queue, and pending approvals when section placement cannot be read", async () => {
    const { fixture, a } = await setup();
    const threadId = await startPiThread(fixture);
    current(fixture).requestApprovalOnNextTurn("Allow test action?");
    const turnId = await startPiTurn(fixture, threadId);
    await fixture.collector.waitFor((value) => value.method === "mcpServer/elicitation/request");
    await a.request("turn/start", {
      threadId,
      delivery: "queue",
      clientUserMessageId: "queued-after-approval",
      input: [{ type: "text", text: "wait for approval" }],
    });

    vi.spyOn(fixture.mappingStore, "listSectionPlacements").mockRejectedValueOnce(
      new Error("Section placements unavailable"),
    );
    const snapshot = await a.snapshot(threadId);
    expect(snapshot.thread).not.toHaveProperty("section");
    expect(snapshot.thread).not.toHaveProperty("sectionEnteredAt");
    expect(snapshot.turnsPage.data.map((turn) => turn.id)).toContain(turnId);
    expect(snapshot.queue?.items).toMatchObject([{ clientUserMessageId: "queued-after-approval" }]);
    expect(snapshot.interactions).toHaveLength(1);
    const request = snapshot.interactions[0];
    assert(request);
    expect(request).toMatchObject({ threadId, kind: "approval" });
    await a.respond({
      epoch: snapshot.cursor.epoch,
      threadId,
      requestId: request.requestId,
      result: { action: "accept", content: {} },
    });
    current(fixture).succeedTurn();
  });
  it("keeps a section change replayable when a snapshot returns an older placement", async () => {
    const { fixture, a } = await setup();
    const threadId = hostThreadIdSchema.parse(await startPiThread(fixture));
    const section = { id: PINNED_THREAD_SECTION_ID, name: "Pinned", appearance: null };
    await fixture.mappingStore.replaceSectionPlacements([
      {
        hostThreadId: threadId,
        section,
        enteredAt: "2026-01-01T00:00:00.000Z",
        beforeThreadId: null,
      },
    ]);
    const readPlacements = fixture.mappingStore.listSectionPlacements.bind(fixture.mappingStore);
    const read = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    vi.spyOn(fixture.mappingStore, "listSectionPlacements").mockImplementationOnce(async () => {
      const placements = await readPlacements();
      read.resolve(undefined);
      await release.promise;
      return placements;
    });

    const pending = a.snapshot(threadId);
    await read.promise;
    const journal = fixture.host.clientEvents;
    const method = "codexhost/thread/tree/changed";
    try {
      await fixture.mappingStore.replaceSectionPlacements([]);
      journal.changed(threadId, method);
    } finally {
      release.resolve(undefined);
    }

    const snapshot = await pending;
    expect(snapshot.thread).toMatchObject({ section });
    const replayed: ClientChannelEvent[] = [];
    journal.subscribe((event) => replayed.push(event), snapshot.cursor)();
    expect(replayed).toContainEqual(expect.objectContaining({ type: "changed", threadId, method }));
    expect((await a.snapshot(threadId)).thread).toMatchObject({
      section: null,
      sectionEnteredAt: null,
    });
  });
  it("includes in-progress reasoning and tool output, not Desktop's partial pending-Turn shape", async () => {
    const { fixture, a } = await setup();
    const id = await startPiThread(fixture);
    await startPiTurn(fixture, id);
    // A settled first sentence titles the preview part, so the live read carries the text.
    current(fixture).startReasoning("thinking snapshot. still streaming");
    const command = current(fixture).startCommandExecution("echo streamed");
    current(fixture).appendCommandOutput(command, "tool progress");
    await fixture.collector.waitFor(
      (value) => value.method === "item/commandExecution/outputDelta",
    );
    const snapshot = await a.snapshot(id);
    expect(JSON.stringify(snapshot.turnsPage)).toContain("thinking snapshot");
    expect(snapshot.turnsPage.data[0]?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "commandExecution",
          aggregatedOutput: "tool progress",
          status: "inProgress",
        }),
      ]),
    );
    current(fixture).completeItem(command, { status: "succeeded" });
    await fixture.collector.waitFor(
      (value) =>
        value.method === "item/completed" &&
        (value.params as { item?: { id?: string } })?.item?.id === command,
    );
    expect((await a.snapshot(id)).turnsPage.data[0]?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "commandExecution", status: "completed" }),
      ]),
    );
    current(fixture).succeedTurn();
  });
  it("serves byte-identical completed Turns, placeholders, and full tool output over HTTP", async () => {
    const { fixture, a } = await setup();
    const id = await startPiThread(fixture);
    const clientId = "snapshot-receipt";
    const { turn } = await a.request<{ turn: { id: string } }>("turn/start", {
      threadId: id,
      clientUserMessageId: clientId,
      input: [{ type: "text", text: "show tool output" }],
    });
    const turnId = hostTurnIdSchema.parse(turn.id);
    const session = current(fixture);
    const command = session.startCommandExecution("cat big");
    const output = 'line of "output"\n'.repeat(66_000);
    session.appendCommandOutput(command, output);
    session.completeItem(command, { status: "succeeded" });
    const detached = session.startCommandExecution("stream later");
    session.detachItem(detached);
    session.succeedTurn();
    await fixture.collector.waitFor(
      (value) =>
        value.method === "turn/completed" &&
        (value.params as { turn?: { id?: string } })?.turn?.id === turnId,
    );

    // Seed the Fake Harness's native history without 200 live submissions and disk writes.
    const readSnapshot = session.readSnapshot.bind(session);
    session.readSnapshot = async () => {
      const result = await readSnapshot();
      if (!result.ok) return result;
      const latest = result.value.turns.at(-1);
      assert(latest);
      const older = Array.from({ length: 200 }, (_, i): HostTurnSnapshot => ({
        nativeTurnRef: { ...latest.nativeTurnRef, nativeTurnKey: `older-${i}` },
        input: [{ type: "text", text: `earlier prompt ${i}` }],
        items: [],
        outcome: { status: "succeeded" },
      }));
      return { ok: true, value: { ...result.value, turns: [...older, ...result.value.turns] } };
    };
    const pageParams = { threadId: id, limit: 5, itemsView: "full", sortDirection: "desc" };
    const page = await a.request<ExternalHistoryPage>("thread/turns/list", pageParams);
    const plain = await a.snapshot(id);
    expect(plain.turnsPage.data).toHaveLength(5);
    expect(plain.turnsPage.nextCursor).not.toBeNull();
    expect(plain.turnsPage.data[0]?.fingerprint).toBeUndefined();
    // The Desktop page exposes the same history before applying client receipts.
    const legacy = clientThreadSnapshotSchema.parse(
      JSON.parse(JSON.stringify({ ...plain, turnsPage: page })),
    );
    const legacyUser = legacy.turnsPage.data[0]?.items.find((item) => item.type === "userMessage");
    assert(legacyUser);
    expect(legacyUser.clientId).toBeNull();
    legacyUser.clientId = clientId;
    assert.equal(JSON.stringify(plain), JSON.stringify(legacy));
    expect(
      plain.turnsPage.data
        .find((turn) => turn.id === turnId)
        ?.items.find((item) => item.type === "commandExecution")?.aggregatedOutput,
    ).toBe(output);

    const options = { knownTurns: [], truncateToolOutput: true };
    const first = await a.snapshot(id, options);
    const legacyServed = clientThreadSnapshotSchema.parse(compactClientSnapshot(legacy, options));
    assert.equal(JSON.stringify(first), JSON.stringify(legacyServed));
    const served = first.turnsPage.data.find((turn) => turn.id === turnId);
    expect(served?.fingerprint).toEqual(expect.any(String));
    const shortened = served?.items.find((item) => item.type === "commandExecution");
    expect((shortened?.aggregatedOutput as string).length).toBeLessThan(output.length);
    expect(shortened?.codexhostTruncated).toEqual({
      fields: [{ path: ["aggregatedOutput"], originalLength: output.length }],
    });

    const second = await a.snapshot(id, {
      knownTurns: [{ id: turnId, fingerprint: served?.fingerprint ?? "" }],
      truncateToolOutput: true,
    });
    expect(second.turnsPage.data.find((turn) => turn.id === turnId)).toMatchObject({
      unchanged: true,
      items: [],
    });
    // Without truncation the served form differs, so the same fingerprint cannot match.
    const untruncated = await a.snapshot(id, {
      knownTurns: [{ id: turnId, fingerprint: served?.fingerprint ?? "" }],
    });
    expect(
      untruncated.turnsPage.data.find((turn) => turn.id === turnId)?.unchanged,
    ).toBeUndefined();

    // An anchored page does not refresh the cache, so it would expose a write-back.
    const after = await a.request<ExternalHistoryPage>("thread/turns/list", {
      ...pageParams,
      cursor: page.backwardsCursor,
    });
    expect(after.data).toEqual(page.data);
    const full = await a.request<{
      data: Array<{ item: { id: string; aggregatedOutput?: string } }>;
    }>("thread/items/list", { threadId: id, turnId });
    expect(full.data.find((entry) => entry.item.id === shortened?.id)?.item.aggregatedOutput).toBe(
      output,
    );

    session.emitEvent({
      type: "item.updated",
      turnId,
      itemId: detached,
      update: { type: "output.append", text: "late output" },
    });
    await fixture.collector.waitFor(
      (value) =>
        value.method === "item/commandExecution/outputDelta" &&
        (value.params as { itemId?: string })?.itemId === detached,
    );
    const changed = await a.snapshot(id, {
      knownTurns: [{ id: turnId, fingerprint: served?.fingerprint ?? "" }],
      truncateToolOutput: true,
    });
    const changedTurn = changed.turnsPage.data[0];
    expect(changedTurn).toMatchObject({ id: turnId, status: "completed" });
    expect(changedTurn?.fingerprint).not.toBe(served?.fingerprint);
    expect(changedTurn?.unchanged).toBeUndefined();
    expect(changedTurn?.items).toContainEqual(
      expect.objectContaining({ id: detached, aggregatedOutput: "late output" }),
    );
  });
  it("publishes GUI model changes and native cancellation to every client", async () => {
    const { fixture, a, b, events } = await setup();
    const id = await startPiThread(fixture);
    writeRequest(fixture.desktopInput, {
      id: 77,
      method: "codexhost/thread/model/select",
      params: { threadId: id, model: { id: "fake-model-v1.secondary" } },
    });
    await fixture.collector.waitFor((value) => value.id === 77);
    await vi.waitFor(() =>
      expect(
        events.some(
          (event) =>
            event.type === "changed" && event.method === "codexhost/thread/configuration/updated",
        ),
      ).toBe(true),
    );
    expect((await a.snapshot(id)).configuration.effectiveModel?.id).toBe("fake-model-v1.secondary");
    const turnId = await startPiTurn(fixture, id);
    current(fixture).completeCancellationOnRequest();
    await b.request("turn/interrupt", { threadId: id, turnId });
    await fixture.collector.waitFor((value) => value.method === "turn/completed");
    expect((await a.snapshot(id)).turnsPage.data[0]?.status).toBe("interrupted");
  });
  it("rejects a competing turn instead of allocating a second execution owner", async () => {
    const { fixture, a, b } = await setup();
    const id = await startPiThread(fixture);
    const results = await Promise.allSettled([
      a.request("turn/start", {
        threadId: id,
        clientUserMessageId: "a",
        input: [{ type: "text", text: "A" }],
      }),
      b.request("turn/start", {
        threadId: id,
        clientUserMessageId: "b",
        input: [{ type: "text", text: "B" }],
      }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(fixture.adapter.sessions).toHaveLength(1);
    current(fixture).succeedTurn();
  });
  it("publishes GUI queue deletion and removes it from both client snapshots", async () => {
    const { fixture, a, b, events } = await setup();
    const id = await startPiThread(fixture);
    await startPiTurn(fixture, id);
    writeRequest(fixture.desktopInput, {
      id: 801,
      method: "thread/queue/add",
      params: {
        threadId: id,
        clientUserMessageId: "gui-queued-message",
        input: [{ type: "text", text: "delete before execution" }],
      },
    });
    await fixture.collector.waitFor((value) => value.id === 801);
    const before = await a.snapshot(id);
    const queued = before.queue?.items[0];
    expect(queued).toBeDefined();
    if (!queued) throw new Error("GUI message did not enter the shared queue");
    expect((await b.snapshot(id)).queue?.items).toEqual(before.queue?.items);
    writeRequest(fixture.desktopInput, {
      id: 802,
      method: "thread/queue/delete",
      params: { threadId: id, queuedSubmissionId: queued.id },
    });
    expect(await fixture.collector.waitFor((value) => value.id === 802)).toMatchObject({
      result: { deleted: true },
    });
    await vi.waitFor(() =>
      expect(
        events.some(
          (event) =>
            event.type === "changed" &&
            event.threadId === id &&
            event.method === "codexhost/thread/queue/updated" &&
            event.cursor.sequence > before.cursor.sequence,
        ),
      ).toBe(true),
    );
    expect((await a.snapshot(id)).queue?.items).toEqual([]);
    expect((await b.snapshot(id)).queue?.items).toEqual([]);
    current(fixture).succeedTurn();
  });
  it("broadcasts Web dequeue and requeue to the GUI without executing the removed text", async () => {
    const { fixture, a, b } = await setup();
    const id = await startPiThread(fixture);
    await startPiTurn(fixture, id);
    writeRequest(fixture.desktopInput, {
      id: 811,
      method: "thread/queue/add",
      params: { threadId: id, input: [{ type: "text", text: "old queued text" }] },
    });
    await fixture.collector.waitFor((value) => value.id === 811);
    const item = (await a.snapshot(id)).queue?.items[0];
    if (!item) throw new Error("Missing queued message");
    const before = fixture.collector.messages.length;
    expect(
      await a.request("thread/queue/delete", { threadId: id, queuedSubmissionId: item.id }),
    ).toEqual({ deleted: true });
    await vi.waitFor(() =>
      expect(
        fixture.collector.messages
          .slice(before)
          .some((value) => value.method === "thread/queue/changed"),
      ).toBe(true),
    );
    writeRequest(fixture.desktopInput, {
      id: 812,
      method: "thread/queue/list",
      params: { threadId: id },
    });
    expect(await fixture.collector.waitFor((value) => value.id === 812)).toMatchObject({
      result: { data: [] },
    });
    expect((await b.snapshot(id)).queue?.items).toEqual([]);
    await a.request("turn/start", {
      threadId: id,
      delivery: "queue",
      clientUserMessageId: "edited-submission",
      input: [{ type: "text", text: "new queued text" }],
    });
    writeRequest(fixture.desktopInput, {
      id: 813,
      method: "thread/queue/list",
      params: { threadId: id },
    });
    const reply = await fixture.collector.waitFor((value) => value.id === 813);
    expect(reply).toMatchObject({
      result: {
        data: [
          expect.objectContaining({
            clientUserMessageId: "edited-submission",
            input: [{ type: "text", text: "new queued text", text_elements: [] }],
          }),
        ],
      },
    });
    const items = (await b.snapshot(id)).queue?.items;
    expect(items).toHaveLength(1);
    expect(items?.[0]?.id).not.toBe(item.id);
    const execute = vi.spyOn(current(fixture), "execute");
    current(fixture).succeedTurn();
    await vi.waitFor(() =>
      expect(execute).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "turn.start",
          input: [{ type: "text", text: "new queued text" }],
        }),
      ),
    );
    expect(execute).toHaveBeenCalledTimes(1);
    current(fixture).succeedTurn();
  });
  it("projects native queue text arrays without discarding annotations or image inputs", async () => {
    const { fixture, a } = await setup();
    const threadId = await startPiThread(fixture);
    const annotation = { byteRange: { start: 0, end: 4 }, placeholder: "native-context" };
    const input = [
      { type: "text", text: "plain" },
      { type: "text", text: "test", text_elements: [annotation] },
      { type: "localImage", path: "/synthetic/image.png" },
    ];
    const result = await a.request<{ queuedSubmission: { id: string; input: unknown[] } }>(
      "thread/queue/add",
      { threadId, input },
    );
    const expected = [{ type: "text", text: "plain", text_elements: [] }, input[1], input[2]];
    expect(result.queuedSubmission.input).toEqual(expected);
    writeRequest(fixture.desktopInput, {
      id: 814,
      method: "thread/queue/list",
      params: { threadId },
    });
    expect(await fixture.collector.waitFor((value) => value.id === 814)).toMatchObject({
      result: { data: [{ input: expected }] },
    });
    await a.request("thread/queue/delete", {
      threadId,
      queuedSubmissionId: result.queuedSubmission.id,
    });
  });
  it("queues a busy Web follow-up and starts it after the active Turn", async () => {
    const { fixture, a } = await setup();
    const id = await startPiThread(fixture);
    await startPiTurn(fixture, id);
    await expect(
      a.request("turn/start", {
        threadId: id,
        delivery: "queue",
        clientUserMessageId: "queued-web-message",
        input: [{ type: "text", text: "next from Web" }],
      }),
    ).resolves.toMatchObject({ queued: true });
    expect((await a.snapshot(id)).queue?.items).toEqual([
      expect.objectContaining({ clientUserMessageId: "queued-web-message" }),
    ]);
    current(fixture).succeedTurn();
    await fixture.collector.waitFor(
      (value) =>
        value.method === "turn/started" && JSON.stringify(value).includes("queued-web-message"),
    );
    expect((await a.snapshot(id)).queue?.items).toEqual([]);
    current(fixture).succeedTurn();
  });
  it("rejects a late targeted steer while retaining the older client-channel behavior", async () => {
    const { fixture, a } = await setup();
    const id = await startPiThread(fixture);
    const completedTurnId = await startPiTurn(fixture, id);
    current(fixture).succeedTurn();
    await fixture.collector.waitFor(
      (value) =>
        value.method === "turn/completed" && JSON.stringify(value).includes(completedTurnId),
    );
    await expect(
      a.request("turn/steer", {
        threadId: id,
        expectedTurnId: completedTurnId,
        [THREAD_STEER_STRICT_TARGET_PARAM]: true,
        clientUserMessageId: "targeted-web-steer",
        input: [{ type: "text", text: "keep this draft" }],
      }),
    ).rejects.toMatchObject({
      code: -32074,
      message: "External steering must reference the active Turn",
    });
    const idle = await a.snapshot(id);
    expect(idle.thread.status.type).toBe("idle");
    expect(idle.queue?.items).toEqual([]);
    await expect(
      a.request("turn/steer", {
        threadId: id,
        expectedTurnId: completedTurnId,
        clientUserMessageId: "late-web-steer",
        input: [{ type: "text", text: "preserve this follow-up" }],
      }),
    ).resolves.toHaveProperty("turn");
    await fixture.collector.waitFor(
      (value) =>
        value.method === "turn/started" && JSON.stringify(value).includes("late-web-steer"),
    );
    current(fixture).succeedTurn();
  });
  it.each(["web", "gui"])(
    "arbitrates %s approval against another client's simultaneous response",
    async (winner) => {
      const { fixture, a, b, server } = await setup();
      const id = await startPiThread(fixture);
      current(fixture).requestApprovalOnNextTurn("Allow test action?");
      await startPiTurn(fixture, id);
      const message = await fixture.collector.waitFor(
        (value) => value.method === "mcpServer/elicitation/request",
      );
      const snapshot = await a.snapshot(id);
      expect(snapshot.interactions).toHaveLength(1);
      const request = snapshot.interactions[0];
      if (!request) throw new Error("Missing approval request");
      const response = {
        epoch: server.descriptor.epoch,
        threadId: id,
        requestId: request.requestId,
        result: { action: "accept", content: {} },
      };
      await expect(a.respond({ ...response, result: { action: "invalid" } })).rejects.toThrow(
        "unsupported action",
      );
      expect((await a.snapshot(id)).interactions).toHaveLength(1);
      if (winner === "gui") {
        writeRequest(fixture.desktopInput, {
          id: requiredMessageId(message),
          result: response.result,
        });
        await fixture.collector.waitFor((value) => value.method === "serverRequest/resolved");
      }
      await Promise.all([a.respond(response), b.respond(response)]);
      writeRequest(fixture.desktopInput, {
        id: requiredMessageId(message),
        result: response.result,
      });
      await vi.waitFor(() => expect(current(fixture).interactionResponses).toHaveLength(1));
      expect((await b.snapshot(id)).interactions).toHaveLength(0);
      expect(
        await fixture.collector.waitFor((value) => value.method === "serverRequest/resolved"),
      ).toMatchObject({ params: { requestId: message.id, threadId: id } });
      current(fixture).succeedTurn();
    },
  );
  it("restores pending questions on reconnect and validates answers in the owner", async () => {
    const { fixture, a, b, directory, server } = await setup();
    const id = await startPiThread(fixture);
    current(fixture).askQuestionOnNextTurn({
      type: "choice",
      id: "choice",
      prompt: "Choose",
      options: [{ value: "native-a", label: "A" }],
      multiple: false,
      allowOther: false,
      optional: false,
    });
    await startPiTurn(fixture, id);
    await fixture.collector.waitFor((value) => value.method === "item/tool/requestUserInput");
    a.close();
    const late = new HostClientChannel(directory, server.descriptor);
    cleanup.push(() => late.close());
    await late.start();
    const snapshot = await late.snapshot(id);
    expect(snapshot.interactions).toHaveLength(1);
    const request = snapshot.interactions[0];
    if (!request) throw new Error("Missing question request");
    const response = {
      epoch: snapshot.cursor.epoch,
      threadId: id,
      requestId: request.requestId,
      result: { answers: { choice: { answers: ["A"] } } },
    };
    await Promise.all([late.respond(response), b.respond(response)]);
    await vi.waitFor(() => expect(current(fixture).interactionResponses).toHaveLength(1));
    expect(current(fixture).interactionResponses[0]).toMatchObject({
      response: { type: "question", answers: { choice: ["native-a"] } },
    });
    current(fixture).succeedTurn();
  });
  it("shares multi-select questions with Web and settles them through the shared owner", async () => {
    const { fixture, a, b } = await setup();
    const id = await startPiThread(fixture);
    current(fixture).askQuestionOnNextTurn({
      type: "choice",
      id: "choice",
      prompt: "Choose several",
      options: [
        { value: "native-a", label: "A" },
        { value: "native-b", label: "B" },
      ],
      multiple: true,
      allowOther: false,
      optional: false,
    });
    await startPiTurn(fixture, id);
    await vi.waitFor(async () => expect((await a.snapshot(id)).interactions).toHaveLength(1));
    const snapshot = await a.snapshot(id);
    const request = snapshot.interactions[0];
    if (!request) throw new Error("Missing multi-select question");
    expect(
      fixture.collector.messages.some((message) => message.method === "item/tool/requestUserInput"),
    ).toBe(false);
    await a.respond({
      epoch: snapshot.cursor.epoch,
      threadId: id,
      requestId: request.requestId,
      result: { answers: { choice: { answers: ["A", "B"] } } },
    });
    expect(current(fixture).interactionResponses).toHaveLength(1);
    expect(current(fixture).interactionResponses[0]).toMatchObject({
      response: { type: "question", answers: { choice: ["native-a", "native-b"] } },
    });
    expect((await b.snapshot(id)).interactions).toHaveLength(0);
    current(fixture).succeedTurn();
  });

  it("deduplicates client message IDs and rejects different text under the same ID", async () => {
    const { fixture, a, b } = await setup();
    const id = await startPiThread(fixture);
    const execute = vi.spyOn(current(fixture), "execute");
    const params = {
      threadId: id,
      clientUserMessageId: "same",
      input: [{ type: "text", text: "one" }],
    };
    const [first, second] = await Promise.all([
      a.request("turn/start", params),
      b.request("turn/start", params),
    ]);
    expect(second).toEqual(first);
    await expect(
      b.request("turn/start", { ...params, input: [{ type: "text", text: "different" }] }),
    ).rejects.toThrow("different input");
    expect(execute).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ type: "turn.start" }));
    const started = await fixture.collector.waitFor((value) => value.method === "turn/started");
    expect(started).toMatchObject({
      params: {
        turn: { items: [{ type: "userMessage", clientId: "same", content: [{ text: "one" }] }] },
      },
    });
    current(fixture).succeedTurn();
    await fixture.collector.waitFor((value) => value.method === "turn/completed");
    await a.request("thread/turns/list", {
      threadId: id,
      limit: 5,
      itemsView: "full",
      sortDirection: "desc",
    });
    expect((await b.snapshot(id)).turnsPage.data[0]?.items).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "userMessage", clientId: "same" })]),
    );
  });
  it("negotiates section and group invalidations without leaving cursor gaps in legacy streams", async () => {
    const { fixture, server, events } = await setup();
    const hub = fixture.host.clientEvents;
    const controller = new AbortController();
    cleanup.push(() => controller.abort());
    async function* legacyEvents(after?: ClientChannelCursor) {
      const url = new URL(`http://127.0.0.1:${server.descriptor.port}/v1/events`);
      if (after) {
        url.searchParams.set("epoch", after.epoch);
        url.searchParams.set("after", String(after.sequence));
      }
      const response = await fetch(url, {
        headers: { authorization: `Bearer ${server.descriptor.token}` },
        signal: controller.signal,
      });
      assert.equal(response.status, 200);
      assert.ok(response.body);
      const decoder = new TextDecoder();
      let buffer = "";
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line) yield clientChannelEventSchema.parse(JSON.parse(line));
        }
      }
    }

    const live = legacyEvents();
    const hello = (await live.next()).value;
    assert.ok(hello?.type === "hello");
    hub.sectionsChanged();
    const sectionCursor = hub.cursor;
    hub.groupsChanged("room-1");
    const groupsCursor = hub.cursor;
    hub.groupTurnNotification({
      threadId: "a",
      turnId: "turn-1",
      roomId: "room-1",
      silent: false,
    });
    const groupNotificationCursor = hub.cursor;
    hub.changed("a", "thread/name/updated");
    const changed = {
      type: "changed",
      cursor: hub.cursor,
      threadId: "a",
      method: "thread/name/updated",
    };
    const sectionReset = { type: "hello", version: 1, cursor: sectionCursor, reset: true };
    const groupsReset = { type: "hello", version: 1, cursor: groupsCursor, reset: true };
    const groupNotificationReset = {
      type: "hello",
      version: 1,
      cursor: groupNotificationCursor,
      reset: true,
    };
    expect((await live.next()).value).toEqual(sectionReset);
    expect((await live.next()).value).toEqual(groupsReset);
    expect((await live.next()).value).toEqual(groupNotificationReset);
    expect((await live.next()).value).toEqual(changed);

    const replay = legacyEvents(hello.cursor);
    expect((await replay.next()).value).toEqual({
      type: "hello",
      version: 1,
      cursor: changed.cursor,
      reset: false,
    });
    expect((await replay.next()).value).toEqual(sectionReset);
    expect((await replay.next()).value).toEqual(groupsReset);
    expect((await replay.next()).value).toEqual(groupNotificationReset);
    expect((await replay.next()).value).toEqual(changed);
    await vi.waitFor(() =>
      expect(events.slice(-4)).toEqual([
        { type: "sections-changed", cursor: sectionCursor },
        { type: "groups-changed", cursor: groupsCursor, roomId: "room-1" },
        {
          type: "group-turn-notification",
          cursor: groupNotificationCursor,
          threadId: "a",
          turnId: "turn-1",
          roomId: "room-1",
          silent: false,
        },
        changed,
      ]),
    );
  });

  it("negotiates role invalidations without leaving cursor gaps in legacy streams", async () => {
    const { fixture, server, events } = await setup();
    const hub = fixture.host.clientEvents;
    const controller = new AbortController();
    cleanup.push(() => controller.abort());
    async function* legacyEvents(after?: ClientChannelCursor) {
      const url = new URL(`http://127.0.0.1:${server.descriptor.port}/v1/events`);
      if (after) {
        url.searchParams.set("epoch", after.epoch);
        url.searchParams.set("after", String(after.sequence));
      }
      const response = await fetch(url, {
        headers: { authorization: `Bearer ${server.descriptor.token}` },
        signal: controller.signal,
      });
      assert.equal(response.status, 200);
      assert.ok(response.body);
      const decoder = new TextDecoder();
      let buffer = "";
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line) yield clientChannelEventSchema.parse(JSON.parse(line));
        }
      }
    }

    const live = legacyEvents();
    const hello = (await live.next()).value;
    assert.ok(hello?.type === "hello");
    hub.rolesChanged();
    const roleCursor = hub.cursor;
    hub.changed("a", "thread/name/updated");
    const changed = {
      type: "changed",
      cursor: hub.cursor,
      threadId: "a",
      method: "thread/name/updated",
    };
    const reset = { type: "hello", version: 1, cursor: roleCursor, reset: true };
    expect((await live.next()).value).toEqual(reset);
    expect((await live.next()).value).toEqual(changed);

    const replay = legacyEvents(hello.cursor);
    expect((await replay.next()).value).toEqual({
      type: "hello",
      version: 1,
      cursor: changed.cursor,
      reset: false,
    });
    expect((await replay.next()).value).toEqual(reset);
    expect((await replay.next()).value).toEqual(changed);
    await vi.waitFor(() =>
      expect(events.slice(-2)).toEqual([{ type: "roles-changed", cursor: roleCursor }, changed]),
    );
  });

  it("delivers groups-changed but folds group-turn-notification for v0.37.0 clients without groupTurnNotificationsV1", async () => {
    const { fixture, server } = await setup();
    const hub = fixture.host.clientEvents;
    const controller = new AbortController();
    cleanup.push(() => controller.abort());
    async function* streamEvents(capabilities: readonly string[], after?: ClientChannelCursor) {
      const url = new URL(`http://127.0.0.1:${server.descriptor.port}/v1/events`);
      for (const capability of capabilities) url.searchParams.set(capability, "1");
      if (after) {
        url.searchParams.set("epoch", after.epoch);
        url.searchParams.set("after", String(after.sequence));
      }
      const response = await fetch(url, {
        headers: { authorization: `Bearer ${server.descriptor.token}` },
        signal: controller.signal,
      });
      assert.equal(response.status, 200);
      assert.ok(response.body);
      const decoder = new TextDecoder();
      let buffer = "";
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line) yield clientChannelEventSchema.parse(JSON.parse(line));
        }
      }
    }

    const v037 = streamEvents([GROUP_ROOMS_CAPABILITY]);
    const capable = streamEvents([GROUP_ROOMS_CAPABILITY, GROUP_TURN_NOTIFICATIONS_CAPABILITY]);
    const v037Hello = (await v037.next()).value;
    const capableHello = (await capable.next()).value;
    assert.ok(v037Hello?.type === "hello");
    assert.ok(capableHello?.type === "hello");

    hub.groupsChanged("room-1");
    const groupsCursor = hub.cursor;
    hub.groupTurnNotification({
      threadId: "a",
      turnId: "turn-1",
      roomId: "room-1",
      silent: false,
    });
    const groupNotificationCursor = hub.cursor;
    hub.changed("a", "thread/name/updated");
    const changed = {
      type: "changed",
      cursor: hub.cursor,
      threadId: "a",
      method: "thread/name/updated",
    };

    const groupsEvent = { type: "groups-changed", cursor: groupsCursor, roomId: "room-1" };
    const groupNotificationEvent = {
      type: "group-turn-notification",
      cursor: groupNotificationCursor,
      threadId: "a",
      turnId: "turn-1",
      roomId: "room-1",
      silent: false,
    };
    const foldedNotification = {
      type: "hello",
      version: 1,
      cursor: groupNotificationCursor,
      reset: true,
    };

    expect((await v037.next()).value).toEqual(groupsEvent);
    expect((await v037.next()).value).toEqual(foldedNotification);
    expect((await v037.next()).value).toEqual(changed);

    expect((await capable.next()).value).toEqual(groupsEvent);
    expect((await capable.next()).value).toEqual(groupNotificationEvent);
    expect((await capable.next()).value).toEqual(changed);

    const v037Replay = streamEvents([GROUP_ROOMS_CAPABILITY], v037Hello.cursor);
    expect((await v037Replay.next()).value).toEqual({
      type: "hello",
      version: 1,
      cursor: changed.cursor,
      reset: false,
    });
    expect((await v037Replay.next()).value).toEqual(groupsEvent);
    expect((await v037Replay.next()).value).toEqual(foldedNotification);
    expect((await v037Replay.next()).value).toEqual(changed);
  });

  it("delivers harness-accounts-changed only to clients that advertise harnessAccountsChangedV1", async () => {
    const { fixture, server } = await setup();
    const hub = fixture.host.clientEvents;
    const controller = new AbortController();
    cleanup.push(() => controller.abort());
    async function* streamEvents(capabilities: readonly string[]) {
      const url = new URL(`http://127.0.0.1:${server.descriptor.port}/v1/events`);
      for (const capability of capabilities) url.searchParams.set(capability, "1");
      const response = await fetch(url, {
        headers: { authorization: `Bearer ${server.descriptor.token}` },
        signal: controller.signal,
      });
      assert.equal(response.status, 200);
      assert.ok(response.body);
      const decoder = new TextDecoder();
      let buffer = "";
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line) yield clientChannelEventSchema.parse(JSON.parse(line));
        }
      }
    }

    const legacy = streamEvents([]);
    const capable = streamEvents([HARNESS_ACCOUNTS_CHANGED_CAPABILITY]);
    const legacyHello = (await legacy.next()).value;
    const capableHello = (await capable.next()).value;
    assert.ok(legacyHello?.type === "hello");
    assert.ok(capableHello?.type === "hello");

    hub.harnessAccountsChanged(harnessIdSchema.parse("pi"));
    const accountsCursor = hub.cursor;
    const accountsEvent = {
      type: "harness-accounts-changed",
      cursor: accountsCursor,
      harnessId: "pi",
    };
    hub.changed("a", "thread/name/updated");
    const changed = {
      type: "changed",
      cursor: hub.cursor,
      threadId: "a",
      method: "thread/name/updated",
    };
    const folded = { type: "hello", version: 1, cursor: accountsCursor, reset: true };

    expect((await legacy.next()).value).toEqual(folded);
    expect((await legacy.next()).value).toEqual(changed);
    expect((await capable.next()).value).toEqual(accountsEvent);
    expect((await capable.next()).value).toEqual(changed);
  });

  it("gates related thread and registry watch set events without breaking legacy cursors", async () => {
    const registry = new DelegationControlRegistry({
      watchSetStore: {
        adopt: async () => [
          {
            watchSetId: "batch",
            notifyThreadId: "parent-1",
            revision: 3,
            deadline: Date.now(),
            members: [
              { threadId: "child-1", label: "private", state: "failed", lastObservedAt: null },
            ],
            deliveryState: "undeliverable",
            reason: "memberFailed",
            deliveryDeadline: Date.now(),
          },
        ],
        save: async () => {},
        remove: async () => {},
      },
    });
    cleanup.push(() => registry.close());
    const { fixture, server, a, events } = await setup({}, "service", registry);
    for (const params of [
      { threadId: "client:owner" },
      { threadId: "peer:owner" },
      { threadId: "parent-1", watchSetId: "batch" },
    ])
      await expect(a.request(WATCH_SETS_HOST_LIST_METHOD, params)).rejects.toMatchObject({
        code: -32602,
      });
    await expect(
      a.request(WATCH_SETS_HOST_LIST_METHOD, { threadId: "parent-1" }),
    ).resolves.toMatchObject({
      threadId: "parent-1",
      watchSets: [{ watchSetId: "batch" }],
    });
    await expect(a.request(WATCH_SETS_HOST_LIST_METHOD, { threadId: "child-1" })).resolves.toEqual({
      threadId: "child-1",
      watchSets: [],
    });
    const hub = fixture.host.clientEvents;
    const controller = new AbortController();
    cleanup.push(() => controller.abort());
    async function* streamEvents(capabilities: readonly string[]) {
      const url = new URL(`http://127.0.0.1:${server.descriptor.port}/v1/events`);
      for (const capability of capabilities) url.searchParams.set(capability, "1");
      const response = await fetch(url, {
        headers: { authorization: `Bearer ${server.descriptor.token}` },
        signal: controller.signal,
      });
      assert.equal(response.status, 200);
      assert.ok(response.body);
      const decoder = new TextDecoder();
      let buffer = "";
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line) yield clientChannelEventSchema.parse(JSON.parse(line));
        }
      }
    }

    const legacy = streamEvents([]);
    const capable = streamEvents([
      RELATED_THREADS_CHANGED_CAPABILITY,
      WATCH_SETS_CHANGED_CAPABILITY,
    ]);
    assert.equal((await legacy.next()).value?.type, "hello");
    assert.equal((await capable.next()).value?.type, "hello");

    hub.relatedThreadsChanged("parent-1", "subagent", "child-1");
    const relatedCursor = hub.cursor;
    const relatedEvent = {
      type: "related-threads-changed",
      cursor: relatedCursor,
      parentId: "parent-1",
      kind: "subagent",
      childId: "child-1",
    };
    await registry.unwatchAll({ notifyThreadId: "parent-1", watchSetId: "batch" });
    const watchEvent = { type: "watch-sets-changed", threadId: "parent-1", cursor: hub.cursor };
    hub.changed("a", "thread/name/updated");
    const changed = {
      type: "changed",
      cursor: hub.cursor,
      threadId: "a",
      method: "thread/name/updated",
    };
    const folded = { type: "projects-changed", cursor: relatedCursor };

    expect((await legacy.next()).value).toEqual(folded);
    expect((await legacy.next()).value).toEqual({
      type: "projects-changed",
      cursor: watchEvent.cursor,
    });
    expect((await legacy.next()).value).toEqual(changed);
    expect((await capable.next()).value).toEqual(relatedEvent);
    expect((await capable.next()).value).toEqual(watchEvent);
    expect((await capable.next()).value).toEqual(changed);
    await vi.waitFor(() => expect(events.slice(-2)).toEqual([watchEvent, changed]));
    expect(fixture.adapter.sessions).toHaveLength(0);
  });

  it("rediscovers a restarted owner and emits a new epoch/reset without replaying writes", async () => {
    const { fixture, server, directory, a, events } = await setup();
    const oldEpoch = server.descriptor.epoch;
    await server.close();
    await vi.waitFor(() => expect(events.at(-1)).toEqual({ type: "connection", online: false }));
    await expect(a.request("turn/start", { threadId: "offline" })).rejects.toThrow("disconnected");
    const nextFixture = createFixture();
    cleanup.push(() => stopFixture(nextFixture));
    await nextFixture.ready;
    const next = await startClientChannelServer({
      target: nextFixture.host,
      environment: {},
      directory,
    });
    cleanup.push(() => next.close());
    await vi.waitFor(
      () =>
        expect(
          events.some(
            (event) => event.type === "hello" && event.reset && event.cursor.epoch !== oldEpoch,
          ),
        ).toBe(true),
      { timeout: 4000 },
    );
    expect((await discoverHostClientChannel(directory))?.epoch).toBe(next.descriptor.epoch);
    expect(nextFixture.adapter.sessions).toHaveLength(0);
    expect(fixture.adapter.sessions).toHaveLength(0);
  });

  it("serves a client snapshot cold for an idle-released external Thread without resuming its Session", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    try {
      const { fixture, a } = await setup();
      const threadId = await startPiThread(fixture);
      const turnId = await completePiTurn(fixture, threadId, 2);
      const source = current(fixture);
      const snapshot = await source.readSnapshot();
      if (!snapshot.ok) throw new Error(snapshot.error.message);

      writeRequest(fixture.desktopInput, {
        id: 901,
        method: "codexhost/settings/idle-release/set",
        params: { enabled: true, timeoutMinutes: 10 },
      });
      await fixture.collector.waitFor((message) => message.id === 901);
      await vi.advanceTimersByTimeAsync(11 * 60_000);
      writeRequest(fixture.desktopInput, {
        id: 902,
        method: "codexhost/sessions/loaded/list",
        params: {},
      });
      expect(await fixture.collector.waitFor((message) => message.id === 902)).toMatchObject({
        result: [],
      });

      const open = vi.spyOn(fixture.adapter, "open");
      const inspect = vi.spyOn(fixture.adapter, "inspect");
      const readSnapshot = vi.fn(async () => snapshot);
      fixture.adapter.readSnapshot = readSnapshot;

      const coldSnapshot = await a.snapshot(threadId);
      expect(coldSnapshot.thread.id).toBe(threadId);
      expect(coldSnapshot.turnsPage.data.map((turn) => turn.id)).toContain(turnId);
      expect(coldSnapshot.activeTurnId).toBeNull();
      expect(coldSnapshot.configuration.effectiveModel).toBeDefined();
      expect(open).not.toHaveBeenCalled();
      expect(inspect).not.toHaveBeenCalled();
      expect(readSnapshot).toHaveBeenCalledTimes(1);
      writeRequest(fixture.desktopInput, {
        id: 903,
        method: "codexhost/sessions/loaded/list",
        params: {},
      });
      expect(await fixture.collector.waitFor((message) => message.id === 903)).toMatchObject({
        result: [],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries an observed configuration after a failed save without changing the saved selection", async () => {
    const { fixture, a } = await setup();
    const id = await startPiThread(fixture);
    const threadId = hostThreadIdSchema.parse(id);
    const original = (await fixture.mappingStore.getThread(threadId))?.transportModelId;
    expect(original).toBeTypeOf("string");
    const session = current(fixture);
    const event = {
      type: "session.state.changed" as const,
      state: {
        ...session.initialState,
        effectiveModel: { id: harnessModelRefIdSchema.parse("confirmed") },
        effectiveThinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
        effectivePermissionModeId: harnessPermissionModeIdSchema.parse("default"),
      },
    };
    vi.spyOn(fixture.mappingStore, "setTransportModelId").mockRejectedValueOnce(
      new Error("Synthetic configuration write failure"),
    );
    const failed = new Promise<void>((resolve) => {
      fixture.diagnosticOutput.on("data", (data) => {
        if (data.toString().includes("Synthetic configuration write failure")) resolve();
      });
    });
    session.emitEvent(event);
    await failed;
    const inspected = await a.request<{ transportModelId: string }>("codexhost/thread/inspect", {
      threadId: id,
    });
    expect(inspected.transportModelId).toBe(original);
    expect((await fixture.mappingStore.getThread(threadId))?.transportModelId).toBe(original);
    session.emitEvent(event);
    await vi.waitFor(async () => {
      expect(
        decodeExternalTransportSelection(
          "pi",
          (await fixture.mappingStore.getThread(threadId))?.transportModelId,
        ),
      ).toEqual({
        model: { id: "confirmed" },
        thinkingOptionId: "high",
        permissionModeId: "default",
      });
    });
  });

  it("saves observed configurations in order and clears old thinking while a model save is pending", async () => {
    const { fixture, a } = await setup();
    const id = await startPiThread(fixture);
    const threadId = hostThreadIdSchema.parse(id);
    const session = current(fixture);
    const emit = (model: string, thinking?: string) =>
      session.emitEvent({
        type: "session.state.changed",
        state: {
          ...(session.initialState.nativeRef ? { nativeRef: session.initialState.nativeRef } : {}),
          effectiveModel: { id: harnessModelRefIdSchema.parse(model) },
          ...(thinking
            ? { effectiveThinkingOptionId: harnessThinkingOptionIdSchema.parse(thinking) }
            : {}),
        },
      });
    emit("old", "high");
    await vi.waitFor(async () => {
      expect(
        decodeExternalTransportSelection(
          "pi",
          (await fixture.mappingStore.getThread(threadId))?.transportModelId,
        )?.thinkingOptionId,
      ).toBe("high");
    });
    const gate = Promise.withResolvers<undefined>();
    const started = Promise.withResolvers<undefined>();
    const completed = Promise.withResolvers<undefined>();
    const save = fixture.mappingStore.setTransportModelId.bind(fixture.mappingStore);
    const persistedModels: string[] = [];
    vi.spyOn(fixture.mappingStore, "setTransportModelId").mockImplementation(async (...args) => {
      const model = decodeExternalTransportSelection("pi", args[1])?.model?.id;
      if (model === "new") {
        started.resolve(undefined);
        await gate.promise;
      }
      const record = await save(...args);
      const persistedModel = decodeExternalTransportSelection("pi", record.transportModelId)?.model
        ?.id;
      if (persistedModel) persistedModels.push(persistedModel);
      if (model === "new") completed.resolve(undefined);
      return record;
    });
    try {
      emit("new");
      await started.promise;
      expect((await a.snapshot(id)).configuration.effectiveThinkingOptionId).toBeUndefined();
      const inspected = await a.request<{ effectiveThinkingOptionId?: string }>(
        "codexhost/thread/inspect",
        { threadId: id },
      );
      expect(inspected.effectiveThinkingOptionId).toBeUndefined();
      emit("latest", "low");
      expect(
        decodeExternalTransportSelection(
          "pi",
          (await fixture.mappingStore.getThread(threadId))?.transportModelId,
        ),
      ).toEqual({
        model: { id: "old" },
        thinkingOptionId: "high",
      });
      gate.resolve(undefined);
      await completed.promise;
      await vi.waitFor(async () => {
        expect(
          decodeExternalTransportSelection(
            "pi",
            (await fixture.mappingStore.getThread(threadId))?.transportModelId,
          ),
        ).toEqual({
          model: { id: "latest" },
          thinkingOptionId: "low",
        });
      });
      expect(persistedModels).toEqual(["new", "latest"]);
    } finally {
      gate.resolve(undefined);
    }
  });

  it("persists observed session.state.changed configuration and falls back to saved permissionModeId in snapshots", async () => {
    const { fixture, a } = await setup();
    const id = await startPiThread(fixture);
    const threadId = hostThreadIdSchema.parse(id);
    const session = current(fixture);

    // Initially no permission mode was passed on create.
    expect(
      decodeExternalTransportSelection(
        "pi",
        (await fixture.mappingStore.getThread(threadId))?.transportModelId,
      )?.permissionModeId,
    ).toBeUndefined();

    // Adapter lazily confirms native permission mode and thinking option via session.state.changed.
    const confirmedMode = harnessPermissionModeIdSchema.parse("dangerously-skip-permissions");
    const confirmedThinking = harnessThinkingOptionIdSchema.parse("xhigh");
    session.emitEvent({
      type: "session.state.changed",
      state: {
        ...session.initialState,
        effectiveModel: { id: harnessModelRefIdSchema.parse("pi/test-model") },
        effectiveThinkingOptionId: confirmedThinking,
        effectivePermissionModeId: confirmedMode,
      },
    });

    await vi.waitFor(async () => {
      const stored = await fixture.mappingStore.getThread(threadId);
      expect(decodeExternalTransportSelection("pi", stored?.transportModelId)).toMatchObject({
        model: { id: "pi/test-model" },
        thinkingOptionId: "xhigh",
        permissionModeId: "dangerously-skip-permissions",
      });
    });

    const liveSnap = await a.snapshot(id);
    expect(liveSnap.configuration.effectivePermissionModeId).toBe("dangerously-skip-permissions");
    expect(liveSnap.configuration.effectiveThinkingOptionId).toBe("xhigh");

    // If a loaded session's stateObserver omits effectivePermissionModeId (e.g., before lazy reconnect),
    // clientSnapshot still falls back to the saved transport selection just like codexhost/thread/inspect.
    session.emitEvent({
      type: "session.state.changed",
      state: {
        ...(session.initialState.nativeRef ? { nativeRef: session.initialState.nativeRef } : {}),
        effectiveModel: { id: harnessModelRefIdSchema.parse("pi/test-model") },
      },
    });
    await vi.waitFor(async () => {
      const snap = await a.snapshot(id);
      expect(snap.configuration.effectivePermissionModeId).toBe("dangerously-skip-permissions");
    });

    const inspected = await a.request<{ effectivePermissionModeId?: string }>(
      "codexhost/thread/inspect",
      { threadId: id },
    );
    expect(inspected.effectivePermissionModeId).toBe("dangerously-skip-permissions");
  });
});

describe("bounded invalidation recovery", () => {
  it("replays a retained cursor, resets gaps, future cursors and previous epochs", () => {
    const hub = new ClientChannelEvents(2);
    hub.changed("a", "item/started");
    const cursor = hub.cursor;
    hub.changed("a", "item/completed");
    const events: ClientChannelEvent[] = [];
    const stop = hub.subscribe((event) => events.push(event), cursor);
    expect(events.map((event) => event.type)).toEqual(["hello", "changed"]);
    expect(events[0]).toMatchObject({ reset: false });
    stop();
    hub.changed("b", "turn/started");
    hub.changed("b", "turn/completed");
    for (const after of [
      cursor,
      { ...hub.cursor, sequence: 99 },
      { ...hub.cursor, epoch: crypto.randomUUID() },
    ]) {
      const reset: ClientChannelEvent[] = [];
      hub.subscribe((event) => reset.push(event), after)();
      expect(reset).toHaveLength(1);
      expect(reset[0]).toMatchObject({ type: "hello", reset: true });
    }
  });
  it("keeps unknown command outcomes and never executes a duplicate", async () => {
    const receipts = new ClientCommandReceipts();
    const submit = vi.fn(async () => ({ error: { code: -32090, message: "outcome unknown" } }));
    expect(await receipts.run("id", { text: "one", mode: "same" }, submit)).toHaveProperty("error");
    await receipts.run("id", { mode: "same", text: "one" }, submit);
    expect(submit).toHaveBeenCalledOnce();
  });
  it("suppresses resolved group turn/completed changed events without attaching groupRoomId and forwards failed on group-turn-notification", () => {
    const hub = new ClientChannelEvents(16);
    const events: ClientChannelEvent[] = [];
    hub.subscribe((event) => events.push(event));
    hub.setTurnNotificationClassifier((_threadId, turnId) => {
      if (turnId === "turn-pending") return { kind: "pending" };
      if (turnId === "turn-resolved-visible") {
        return { kind: "resolved", roomId: "room-1", silent: false };
      }
      if (turnId === "turn-resolved-silent") {
        return { kind: "resolved", roomId: "room-1", silent: true };
      }
      return { kind: "none" };
    });

    hub.changed("t1", "turn/completed", "turn-pending");
    hub.changed("t1", "turn/completed", "turn-resolved-visible");
    hub.changed("t1", "turn/completed", "turn-resolved-silent");
    hub.changed("t1", "turn/completed", "turn-direct");
    hub.groupTurnNotification({
      threadId: "t1",
      turnId: "turn-resolved-visible",
      roomId: "room-1",
      silent: false,
      failed: true,
    });

    const changed = events.filter((event) => event.type === "changed");
    expect(changed[0]).toMatchObject({ groupNotificationPending: true });
    expect(changed[1]).toMatchObject({ groupNotificationSuppressed: true });
    expect(changed[1]).not.toHaveProperty("groupRoomId");
    expect(changed[2]).toMatchObject({ groupNotificationSuppressed: true });
    expect(changed[2]).not.toHaveProperty("groupRoomId");
    expect(changed[3]).not.toHaveProperty("groupNotificationPending");
    expect(changed[3]).not.toHaveProperty("groupNotificationSuppressed");
    expect(changed[3]).not.toHaveProperty("groupRoomId");

    const groupEvent = events.find((event) => event.type === "group-turn-notification");
    expect(groupEvent).toMatchObject({
      type: "group-turn-notification",
      threadId: "t1",
      turnId: "turn-resolved-visible",
      roomId: "room-1",
      silent: false,
      failed: true,
    });
  });

  it("emits opt-in offset-checked item-delta events without evicting durable ring entries", async () => {
    const hub = new ClientChannelEvents(8, 100);
    const tracker = new ItemDeltaOffsetTracker();
    const legacyEvents: ClientChannelEvent[] = [];
    const liveDeltaEvents: ClientChannelEvent[] = [];
    hub.subscribe((event) => legacyEvents.push(event));
    hub.subscribe((event) => liveDeltaEvents.push(event), undefined, { liveDelta: true });

    hub.changed("t1", "turn/started");
    const beforeBurstCursor = hub.cursor;
    hub.changed("t1", "item/started");
    tracker.observe(
      "t1",
      "item/started",
      { turnId: "turn-1", item: { id: "msg-1", type: "agentMessage", text: "" } },
      hub,
    );
    tracker.observe(
      "t1",
      "item/started",
      {
        turnId: "turn-1",
        item: { id: "r-1-summary", type: "reasoning", summary: [], content: [] },
      },
      hub,
    );
    // Reasoning transcript command twin must be skipped from command item-delta emission.
    tracker.observe(
      "t1",
      "item/started",
      {
        turnId: "turn-1",
        item: {
          id: "r-1",
          type: "commandExecution",
          command: REASONING_TRANSCRIPT_COMMAND,
          aggregatedOutput: "",
        },
      },
      hub,
    );
    tracker.observe(
      "t1",
      "item/started",
      {
        turnId: "turn-1",
        item: { id: "cmd-1", type: "commandExecution", command: "ls", aggregatedOutput: "init\n" },
      },
      hub,
    );

    // Burst 100 text deltas (far exceeding capacity = 8).
    for (let i = 0; i < 100; i += 1) {
      hub.changed("t1", "item/agentMessage/delta");
      tracker.observe(
        "t1",
        "item/agentMessage/delta",
        { turnId: "turn-1", itemId: "msg-1", delta: "ab" },
        hub,
      );
    }

    // Multi-part reasoning summary + skipped transcript twin + real command output.
    tracker.observe(
      "t1",
      "item/reasoning/summaryPartAdded",
      { turnId: "turn-1", itemId: "r-1-summary", summaryIndex: 0 },
      hub,
    );
    tracker.observe(
      "t1",
      "item/reasoning/summaryTextDelta",
      { turnId: "turn-1", itemId: "r-1-summary", summaryIndex: 0, delta: "**Plan**" },
      hub,
    );
    tracker.observe(
      "t1",
      "item/reasoning/summaryPartAdded",
      { turnId: "turn-1", itemId: "r-1-summary", summaryIndex: 1 },
      hub,
    );
    tracker.observe(
      "t1",
      "item/reasoning/summaryTextDelta",
      { turnId: "turn-1", itemId: "r-1-summary", summaryIndex: 1, delta: "Step 2" },
      hub,
    );
    tracker.observe(
      "t1",
      "item/commandExecution/outputDelta",
      { turnId: "turn-1", itemId: "r-1", delta: "should be ignored" },
      hub,
    );
    tracker.observe(
      "t1",
      "item/commandExecution/outputDelta",
      { turnId: "turn-1", itemId: "cmd-1", delta: "ok\n" },
      hub,
    );

    // Legacy subscriber never sees item-delta frames.
    expect(legacyEvents.some((event) => event.type === "item-delta")).toBe(false);

    const deltas = liveDeltaEvents.filter(
      (event): event is Extract<ClientChannelEvent, { type: "item-delta" }> =>
        event.type === "item-delta",
    );
    const textDeltas = deltas.filter((d) => d.kind === "text");
    expect(textDeltas).toHaveLength(100);
    expect(textDeltas[0]).toMatchObject({ itemId: "msg-1", offset: 0, delta: "ab" });
    expect(textDeltas[99]).toMatchObject({ itemId: "msg-1", offset: 198, delta: "ab" });

    const reasoningDeltas = deltas.filter((d) => d.kind === "reasoning");
    expect(reasoningDeltas.map(({ offset, delta }) => ({ offset, delta }))).toEqual([
      { offset: 0, delta: "**Plan**" },
      { offset: 8, delta: "\n\n" },
      { offset: 10, delta: "Step 2" },
    ]);

    const commandDeltas = deltas.filter((d) => d.kind === "command");
    expect(commandDeltas).toHaveLength(1);
    expect(commandDeltas[0]).toMatchObject({ itemId: "cmd-1", offset: 5, delta: "ok\n" });

    // Reconnecting from before the 100-delta burst MUST replay with reset: false (ring not overflowed).
    const replayed: ClientChannelEvent[] = [];
    hub.subscribe((event) => replayed.push(event), beforeBurstCursor)();
    expect(replayed[0]).toMatchObject({ type: "hello", reset: false });
    expect(replayed.some((event) => event.type === "item-delta")).toBe(false);
    hub.clear();
  });

  it("gates liveDeltaV1 item-delta delivery on GET /v1/events?liveDeltaV1=1", async () => {
    const hub = new ClientChannelEvents(16);
    const directory = mkdtempSync(path.join(tmpdir(), "codexhost-live-delta-"));
    const server = await startClientChannelServer({
      directory,
      environment: {},
      target: {
        clientEvents: hub,
        handleClientRequest: async () => ({ result: {} }),
        clientSnapshot: async () => {
          throw new Error("unused");
        },
        respondClient: async () => ({ resolved: true }),
      },
    });
    const legacyController = new AbortController();
    const optInController = new AbortController();
    try {
      const readFirstLines = async (
        url: string,
        count: number,
        signal: AbortSignal,
      ): Promise<ClientChannelEvent[]> => {
        const res = await fetch(url, {
          headers: { authorization: `Bearer ${server.descriptor.token}` },
          signal,
        });
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        const events: ClientChannelEvent[] = [];
        while (events.length < count) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          let nl: number;
          while ((nl = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (line) events.push(clientChannelEventSchema.parse(JSON.parse(line)));
          }
        }
        return events;
      };
      const base = `http://127.0.0.1:${server.descriptor.port}/v1/events`;
      const legacyPromise = readFirstLines(base, 2, legacyController.signal);
      const optInPromise = readFirstLines(
        `${base}?${LIVE_DELTA_CAPABILITY}=1`,
        3,
        optInController.signal,
      );
      await vi.waitFor(() => expect(hub.hasLiveDeltaSubscribers).toBe(true));
      hub.emitItemDelta({
        threadId: "t1",
        turnId: "turn-1",
        itemId: "item-1",
        kind: "text",
        offset: 0,
        delta: "hello",
      });
      hub.changed("t1", "turn/completed");

      const [legacyEvents, optInEvents] = await Promise.all([legacyPromise, optInPromise]);
      expect(legacyEvents.map((e) => e.type)).toEqual(["hello", "changed"]);
      expect(optInEvents.map((e) => e.type)).toEqual(["hello", "item-delta", "changed"]);
      expect(optInEvents[1]).toMatchObject({
        type: "item-delta",
        threadId: "t1",
        turnId: "turn-1",
        itemId: "item-1",
        kind: "text",
        offset: 0,
        delta: "hello",
      });
    } finally {
      legacyController.abort();
      optInController.abort();
      hub.clear();
      await server.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("gates composerSuggestionV1 composer-suggestion delivery on GET /v1/events", async () => {
    const hub = new ClientChannelEvents(16);
    const directory = mkdtempSync(path.join(tmpdir(), "codexhost-composer-suggestion-"));
    const server = await startClientChannelServer({
      directory,
      environment: {},
      target: {
        clientEvents: hub,
        handleClientRequest: async () => ({ result: {} }),
        clientSnapshot: async () => {
          throw new Error("unused");
        },
        respondClient: async () => ({ resolved: true }),
      },
    });
    const legacyController = new AbortController();
    const optInController = new AbortController();
    try {
      const base = `http://127.0.0.1:${server.descriptor.port}/v1/events`;
      const readFirstLines = (
        url: string,
        count: number,
        signal: AbortSignal,
      ): { events: Promise<ClientChannelEvent[]>; ready: Promise<void> } => {
        const ready = Promise.withResolvers<void>();
        const events = (async () => {
          const res = await fetch(url, {
            headers: { authorization: `Bearer ${server.descriptor.token}` },
            signal,
          });
          const reader = res.body!.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          const received: ClientChannelEvent[] = [];
          while (received.length < count) {
            const chunk = await reader.read();
            if (chunk.done) break;
            buffer += decoder.decode(chunk.value, { stream: true });
            let nl: number;
            while ((nl = buffer.indexOf("\n")) !== -1) {
              const line = buffer.slice(0, nl).trim();
              buffer = buffer.slice(nl + 1);
              if (line) received.push(clientChannelEventSchema.parse(JSON.parse(line)));
            }
            if (received.length > 0) ready.resolve();
          }
          return received;
        })();
        void events.catch((error: unknown) => ready.reject(error));
        return { events, ready: ready.promise };
      };
      const legacy = readFirstLines(base, 2, legacyController.signal);
      const optIn = readFirstLines(
        `${base}?${COMPOSER_SUGGESTION_CAPABILITY}=1`,
        3,
        optInController.signal,
      );
      await Promise.all([legacy.ready, optIn.ready]);
      hub.composerSuggestion({ threadId: "t1", sourceTurnId: "turn-1", text: "Next step" });
      hub.changed("t1", "turn/completed");

      const [legacyEvents, optInEvents] = await Promise.all([legacy.events, optIn.events]);
      expect(legacyEvents.map((e) => e.type)).toEqual(["hello", "changed"]);
      expect(optInEvents.map((e) => e.type)).toEqual(["hello", "composer-suggestion", "changed"]);
      expect(optInEvents[1]).toMatchObject({
        type: "composer-suggestion",
        cursor: { epoch: hub.cursor.epoch, sequence: 0 },
        threadId: "t1",
        sourceTurnId: "turn-1",
        text: "Next step",
      });
      expect(optInEvents[1]?.cursor.sequence).toBe(0);
      expect(optInEvents[2]?.cursor.sequence).toBe(1);
      expect(hub.cursor.sequence).toBe(1);
    } finally {
      legacyController.abort();
      optInController.abort();
      hub.clear();
      await server.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("allows thread/inject_items over real HostClientChannel for external Threads and rejects invalid params", async () => {
    const { a, fixture } = await setup({}, "service");
    const threadId = await startPiThread(fixture);
    const injected = await a.request("thread/inject_items", {
      threadId,
      items: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "<side_chat_context>note</side_chat_context>" }],
        },
      ],
    });
    expect(injected).toEqual({});

    const turnStarted = await a.request<{ turn: { id: string } }>("turn/start", {
      threadId,
      clientUserMessageId: "inject-items-turn-1",
      input: [{ type: "text", text: "Hello", text_elements: [] }],
    });
    expect(turnStarted.turn.id).toBeTruthy();
    const session = current(fixture);
    session.succeedTurn();
    const snapshot = await session.readSnapshot();
    expect(snapshot.ok).toBe(true);
    if (snapshot.ok) {
      const skillsHint = formatHostSkillsPrompt({
        uiCards: true,
        sidebarBrowser: true,
        artifacts: true,
        dataDirectory: fixture.mappingStoreDirectory,
      });
      expect(snapshot.value.turns[0]?.input[0]?.text).toBe(
        `<side_chat_context>note</side_chat_context>\n\n${skillsHint}\n\nHello`,
      );
    }

    await expect(
      a.request("thread/inject_items", {
        threadId,
        items: [{ type: "function_call_output", call_id: "c1", output: "bad" }],
      }),
    ).rejects.toMatchObject({ code: -32602 });

    await expect(
      a.request("thread/inject_items", {
        threadId: "missing-thread",
        items: [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "hi" }],
          },
        ],
      }),
    ).rejects.toMatchObject({ code: -32078 });
  });

  it("propagates location errors instead of disguising them as -32078 ownership errors", async () => {
    const { fixture } = await setup();
    const threadId = hostThreadIdSchema.parse("broken-creating-thread");
    await fixture.mappingStore.createProvisional({
      hostThreadId: threadId,
      createRequestId: "synthetic-broken-creating",
      harnessId: harnessIdSchema.parse("pi"),
      cwd: tmpdir(),
      title: "Broken creating",
      transportModelId: "codexhost/pi-native",
      ephemeral: false,
      historyMode: "legacy",
    });
    await fixture.mappingStore.setArchived(threadId, true);

    expect(await fixture.host.handleClientRequest("thread/read", { threadId })).toEqual({
      error: { code: -32079, message: "External Native Session is unavailable" },
    });
  });
});
