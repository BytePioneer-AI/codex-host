import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import { MappingStore } from "@codexhost/mapping-store";
import {
  CLAUDE_CODE_NATIVE_TRANSPORT_MODEL_ID,
  type ExternalHarnessId,
  type JsonObject,
} from "@codexhost/protocol-core";
import {
  harnessIdSchema,
  harnessModelRefSchema,
  harnessThinkingOptionIdSchema,
  hostItemIdSchema,
  hostThreadIdSchema,
  jsonObjectSchema,
  hostTurnIdSchema,
  ROLES_SAVE_METHOD,
} from "@codexhost/shared-contracts";
import {
  AUTOMATIC_THREAD_DELIVERY,
  type DelegationControlApi,
  type DelegationThreadSnapshot,
} from "../src/delegation-types.js";
import { boundDelegationToken } from "../src/bearer-token.js";
import { DelegationControlRegistry } from "../src/delegation-control-registry.js";
import { DelegationWatchService } from "../src/delegation-watch.js";
import { type CodexAccountControl } from "../src/account/codex-account-control.js";
import { OfficialRuntimeScope } from "../src/codex-runtime/official-runtime-scope.js";
import type { OwnedOfficialBackend } from "../src/codex-runtime/official-runtime-owner.js";
import type {
  OfficialAppServerConnection,
  OfficialAppServerExit,
} from "../src/official-app-server-connection.js";
import { writeDesktopGlobalStateDatabase } from "../../../tests/fixtures/desktop-global-state.js";

import {
  FailingOwnershipMappingStore,
  FailingArchiveMappingStore,
  FailingListMappingStore,
  FailingDelegationMappingStore,
  JsonLineCollector,
  method,
  requestId,
  messageParams,
  turnEvent,
  writeRequest,
  readJsonLine,
  WebUiHarnessAdapter,
  ModernSessionImportAdapter,
  createFixture,
  startExternalThread,
  startPiThread,
  startPiTurn,
  completePiTurn,
  closeFixture,
  stopFixture,
  bindOfficialThread,
  answerOfficialParentCwd,
} from "./app-server-host-fixture.js";

async function answerOfficialChildName(
  fixture: ReturnType<typeof createFixture>,
  name?: string,
): Promise<void> {
  const request = await readJsonLine(fixture.official.stdin);
  expect(request).toMatchObject({ method: "thread/name/set" });
  expect(request.params).toHaveProperty("name", name ?? expect.any(String));
  fixture.official.stdout.write(`${JSON.stringify({ id: request.id, result: {} })}\n`);
}

async function answerOfficialAccountRead(
  fixture: ReturnType<typeof createFixture>,
  account: unknown,
  requiresOpenaiAuth = true,
): Promise<void> {
  const request = await readJsonLine(fixture.official.stdin);
  expect(request).toMatchObject({ method: "account/read", params: { refreshToken: false } });
  fixture.official.stdout.write(
    `${JSON.stringify({ id: request.id, result: { requiresOpenaiAuth, account } })}\n`,
  );
}

async function nativeSendFixture(): Promise<{
  fixture: ReturnType<typeof createFixture>;
  api: DelegationControlApi;
}> {
  let api: DelegationControlApi | undefined;
  const fixture = createFixture({
    onDelegationApi: (registration) => {
      api = registration;
      return undefined;
    },
  });
  await fixture.ready;
  await vi.waitFor(async () => expect(await fixture.mappingStore.listThreads()).toEqual([]));
  if (!api) throw new Error("Delegation API was not registered");
  await bindOfficialThread(fixture, "native-thread");
  return { fixture, api };
}

function officialLine(id: unknown, body: JsonObject): string {
  return `${JSON.stringify({ id, ...body })}\n`;
}

async function expectNoFurtherOfficialRequest(stream: PassThrough): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  expect(stream.read()).toBeNull();
}

describe("AppServerHost HarnessAdapter projection", () => {
  it("dispatches inspection by registered Harness ID and rejects unknown Harnesses", async () => {
    const pi = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const claude = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
    const fixture = createFixture({
      externalAdapters: new Map<ExternalHarnessId, FakeHarnessAdapter>([
        ["pi", pi],
        ["claude-code", claude],
      ]),
    });

    writeRequest(fixture.desktopInput, {
      id: 31,
      method: "codexhost/harness/inspect",
      params: { harnessId: "claude-code", cwd: "/synthetic-claude" },
    });
    await expect(
      fixture.collector.waitFor((message) => requestId(message, 31)),
    ).resolves.toMatchObject({ result: { status: "ready" } });
    expect(claude.inspectionCalls).toBe(1);
    expect(pi.inspectionCalls).toBe(0);

    const inspect = vi.spyOn(pi, "inspect");
    writeRequest(fixture.desktopInput, {
      id: 33,
      method: "codexhost/harness/inspect",
      params: { harnessId: "pi", refresh: true, purpose: "availability" },
    });
    await expect(
      fixture.collector.waitFor((message) => requestId(message, 33)),
    ).resolves.toMatchObject({ result: { status: "ready" } });
    expect(inspect).toHaveBeenCalledWith({ refresh: true, purpose: "availability" });

    writeRequest(fixture.desktopInput, {
      id: 32,
      method: "codexhost/harness/inspect",
      params: { harnessId: "unregistered" },
    });
    await expect(
      fixture.collector.waitFor((message) => requestId(message, 32)),
    ).resolves.toMatchObject({
      error: { code: -32077, message: "Harness 'unregistered' is unavailable" },
    });
    await stopFixture(fixture);
  });

  it("opens a Harness Web UI without returning or echoing its credential", async () => {
    const adapter = new WebUiHarnessAdapter(harnessIdSchema.parse("deepseek-harness"));
    const fixture = createFixture({
      externalAdapters: new Map<ExternalHarnessId, FakeHarnessAdapter>([
        ["deepseek-harness", adapter],
      ]),
    });

    writeRequest(fixture.desktopInput, {
      id: 37,
      method: "codexhost/harness/web-ui/open",
      params: { harnessId: "deepseek-harness" },
    });
    await expect(fixture.collector.waitFor((message) => requestId(message, 37))).resolves.toEqual({
      id: 37,
      result: {},
    });
    expect(adapter.openCalls).toBe(1);

    const canary = "SECRET_CANARY";
    writeRequest(fixture.desktopInput, {
      id: 38,
      method: "codexhost/harness/web-ui/open",
      params: { harnessId: "deepseek-harness", url: `http://127.0.0.1/?token=${canary}` },
    });
    await expect(
      fixture.collector.waitFor((message) => requestId(message, 38)),
    ).resolves.toMatchObject({ error: { code: -32602 } });
    expect(adapter.openCalls).toBe(1);

    adapter.failureMessage = `failed near ?token=${canary}`;
    writeRequest(fixture.desktopInput, {
      id: 39,
      method: "codexhost/harness/web-ui/open",
      params: { harnessId: "deepseek-harness" },
    });
    await expect(fixture.collector.waitFor((message) => requestId(message, 39))).resolves.toEqual({
      id: 39,
      error: { code: -32092, message: "Harness Web UI could not be opened" },
    });
    expect(JSON.stringify(fixture.collector.messages)).not.toContain(canary);
    await stopFixture(fixture);
  });

  it("lists and imports a Modern DeepSeek Session as notLoaded metadata", async () => {
    const adapter = new ModernSessionImportAdapter(harnessIdSchema.parse("deepseek-harness"));
    adapter.candidates = [
      {
        nativeSessionId: "native-import",
        title: "Imported history",
        updatedAt: 123,
        cwd: path.resolve("import-workspace"),
        running: false,
      },
    ];
    const fixture = createFixture({
      externalAdapters: new Map<ExternalHarnessId, FakeHarnessAdapter>([
        ["deepseek-harness", adapter],
      ]),
    });
    const officialWrite = vi.fn();
    fixture.official.stdin.on("data", officialWrite);

    writeRequest(fixture.desktopInput, {
      id: 40,
      method: "codexhost/deepseek/modern-session/list",
      params: {},
    });
    await expect(fixture.collector.waitFor((message) => requestId(message, 40))).resolves.toEqual({
      id: 40,
      result: { candidates: adapter.candidates },
    });
    writeRequest(fixture.desktopInput, {
      id: 41,
      method: "codexhost/deepseek/modern-session/import",
      params: { nativeSessionId: "native-import" },
    });
    const response = await fixture.collector.waitFor((message) => requestId(message, 41));
    expect(response).toMatchObject({ result: { threadId: expect.any(String) } });
    const threadId = (response.result as JsonObject).threadId;
    const started = await fixture.collector.waitFor(
      (message) =>
        method(message, "thread/started") &&
        (messageParams(message).thread as JsonObject | undefined)?.id === threadId,
    );
    expect(messageParams(started).thread).toMatchObject({
      id: threadId,
      status: { type: "notLoaded" },
      cwd: path.resolve("import-workspace"),
      name: "Imported history",
      turns: [],
    });
    expect(fixture.collector.messages.indexOf(response)).toBeLessThan(
      fixture.collector.messages.indexOf(started),
    );
    expect(adapter.sessions).toHaveLength(0);
    expect(officialWrite).not.toHaveBeenCalled();

    writeRequest(fixture.desktopInput, {
      id: 43,
      method: "codexhost/deepseek/modern-session/import",
      params: { nativeSessionId: "native-import" },
    });
    await expect(fixture.collector.waitFor((message) => requestId(message, 43))).resolves.toEqual({
      id: 43,
      result: { threadId },
    });
    expect(
      fixture.collector.messages.filter(
        (message) =>
          method(message, "thread/started") &&
          (messageParams(message).thread as JsonObject | undefined)?.id === threadId,
      ),
    ).toHaveLength(1);
    await stopFixture(fixture);
  });

  it("rejects invalid Modern DeepSeek import params before calling the Adapter", async () => {
    const adapter = new ModernSessionImportAdapter(harnessIdSchema.parse("deepseek-harness"));
    const fixture = createFixture({
      externalAdapters: new Map<ExternalHarnessId, FakeHarnessAdapter>([
        ["deepseek-harness", adapter],
      ]),
    });

    writeRequest(fixture.desktopInput, {
      id: 42,
      method: "codexhost/deepseek/modern-session/import",
      params: { nativeSessionId: "", cwd: "/untrusted" },
    });
    await expect(
      fixture.collector.waitFor((message) => requestId(message, 42)),
    ).resolves.toMatchObject({ error: { code: -32602 } });
    expect(adapter.listCandidates).not.toHaveBeenCalled();
    await stopFixture(fixture);
  });

  it("answers a later Harness inspect while an earlier inspect is still running", async () => {
    const pi = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const claude = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
    let releaseClaude = (): void => undefined;
    const claudeReady = new Promise<void>((resolve) => {
      releaseClaude = resolve;
    });
    const inspectClaude = claude.inspect.bind(claude);
    claude.inspect = async (input) => {
      await claudeReady;
      return inspectClaude(input);
    };
    const fixture = createFixture({
      externalAdapters: new Map<ExternalHarnessId, FakeHarnessAdapter>([
        ["pi", pi],
        ["claude-code", claude],
      ]),
    });

    writeRequest(fixture.desktopInput, {
      id: 33,
      method: "codexhost/harness/inspect",
      params: { harnessId: "claude-code" },
    });
    writeRequest(fixture.desktopInput, {
      id: 34,
      method: "codexhost/harness/inspect",
      params: { harnessId: "pi" },
    });
    await expect(
      fixture.collector.waitFor((message) => requestId(message, 34)),
    ).resolves.toMatchObject({ result: { status: "ready" } });
    expect(fixture.collector.messages.some((message) => requestId(message, 33))).toBe(false);
    expect(pi.inspectionCalls).toBe(1);

    releaseClaude();
    await expect(
      fixture.collector.waitFor((message) => requestId(message, 33)),
    ).resolves.toMatchObject({ result: { status: "ready" } });
    await stopFixture(fixture);
  });

  it("answers a Harness inspect while official thread/list is still pending", async () => {
    const fixture = createFixture();
    writeRequest(fixture.desktopInput, {
      id: 35,
      method: "thread/list",
      params: { limit: 10, sortKey: "created_at", sortDirection: "desc" },
    });
    writeRequest(fixture.desktopInput, {
      id: 36,
      method: "codexhost/harness/inspect",
      params: { harnessId: "pi" },
    });
    await expect(
      fixture.collector.waitFor((message) => requestId(message, 36)),
    ).resolves.toMatchObject({ result: { status: "ready" } });
    expect(fixture.collector.messages.some((message) => requestId(message, 35))).toBe(false);
    await stopFixture(fixture);
  });

  it("reads the projected failed Turn without native history only until a later start fails", async () => {
    let delegationApi: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi: (api) => {
        delegationApi = api;
        return undefined;
      },
    });
    try {
      await fixture.ready;
      if (!delegationApi) throw new Error("Delegation API was not registered");
      const starting = delegationApi.start({
        harnessId: "pi",
        task: "review auth",
        cwd: "/synthetic",
        parentThreadId: "parent-thread",
      });
      await answerOfficialParentCwd(fixture);
      const started = await starting;
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Delegated Session was not opened");
      session.failTurn({ code: "nativeFailure", message: "process exited", retryable: false });
      await fixture.collector.waitFor((message) =>
        turnEvent(message, "turn/completed", started.turnId),
      );
      vi.spyOn(session, "readSnapshot").mockResolvedValue({
        ok: false,
        error: { code: "nativeFailure", message: "Harness is gone", retryable: false },
      });
      await expect(
        delegationApi.read({ threadId: started.threadId, view: "result" }),
      ).resolves.toMatchObject({
        status: "failed",
        turn: { turnId: started.turnId, status: "failed" },
      });

      session.rejectNextTurn({
        code: "nativeFailure",
        message: "synthetic start failure",
        retryable: false,
      });
      await expect(
        delegationApi.send({ threadId: started.threadId, message: "retry" }),
      ).rejects.toMatchObject({ code: "DELEGATION_FAILED" });
      // The earlier failed Turn must not answer for the start that never ran.
      await expect(
        delegationApi.wait({ threadId: started.threadId, view: "result", timeoutMs: 1_000 }),
      ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    } finally {
      await stopFixture(fixture);
    }
  });

  it("projects delegated input while reading visible progress from a running external Turn", async () => {
    let delegationApi: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi: (api) => {
        delegationApi = api;
        return undefined;
      },
    });
    await fixture.ready;
    await vi.waitFor(async () => expect(await fixture.mappingStore.listThreads()).toEqual([]));
    if (!delegationApi) throw new Error("Delegation API was not registered");
    const starting = delegationApi.start({
      harnessId: "pi",
      task: "review auth",
      cwd: "/synthetic",
      parentThreadId: "parent-thread",
    });
    await answerOfficialParentCwd(fixture);
    const started = await starting;
    const session = fixture.adapter.sessions[0];
    if (!session) throw new Error("Delegated Session was not opened");
    await expect(
      fixture.collector.waitFor(
        (message) =>
          method(message, "turn/started") &&
          (message.params as JsonObject).threadId === started.threadId,
      ),
    ).resolves.toMatchObject({
      params: {
        turn: {
          items: [
            {
              type: "userMessage",
              content: [{ type: "text", text: "review auth" }],
            },
          ],
        },
      },
    });
    session.appendText("Checking auth.");
    await expect(
      delegationApi.read({ threadId: started.threadId, view: "result" }),
    ).resolves.toMatchObject({
      status: "running",
      progress: [expect.objectContaining({ text: "Checking auth." })],
      result: { availability: "pending" },
    });
    session.succeedTurn();
    const completed = await fixture.collector.waitFor(
      (message) =>
        method(message, "turn/completed") &&
        (message.params as JsonObject).threadId === started.threadId,
    );
    expect(completed).toMatchObject({
      params: {
        turn: {
          items: [
            {
              type: "userMessage",
              content: [{ type: "text", text: "review auth" }],
            },
            { type: "agentMessage", text: "Checking auth." },
          ],
        },
      },
    });
    const completedItems = (
      (completed.params as JsonObject).turn as { items: Array<{ id?: string; type?: string }> }
    ).items;
    expect(completedItems.filter((item) => item.type === "userMessage")).toHaveLength(1);
    expect(new Set(completedItems.map((item) => item.id)).size).toBe(completedItems.length);

    // Delegated external Threads use paginated history; read via turns/list.
    writeRequest(fixture.desktopInput, {
      id: 1057,
      method: "thread/turns/list",
      params: { threadId: started.threadId, limit: 20, itemsView: "full" },
    });
    const listed = await fixture.collector.waitFor((message) => requestId(message, 1057));
    expect(listed).toMatchObject({
      result: {
        data: [
          {
            items: [
              {
                type: "userMessage",
                content: [{ type: "text", text: "review auth" }],
              },
              { type: "agentMessage", text: "Checking auth." },
            ],
          },
        ],
      },
    });
    const storedItems =
      (listed as { result: { data: Array<{ items: Array<{ id?: string; type?: string }> }> } })
        .result.data[0]?.items ?? [];
    expect(storedItems.filter((item) => item.type === "userMessage")).toHaveLength(1);
    expect(new Set(storedItems.map((item) => item.id)).size).toBe(storedItems.length);
    await stopFixture(fixture);
  });

  it("keeps a delegated first Turn's streamed Item IDs across native history reads", async () => {
    let delegationApi: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi: (api) => {
        delegationApi = api;
        return undefined;
      },
    });
    try {
      await fixture.ready;
      if (!delegationApi) throw new Error("Delegation API was not registered");
      const starting = delegationApi.start({
        harnessId: "pi",
        task: "review auth",
        cwd: "/synthetic",
        parentThreadId: "parent-thread",
      });
      await answerOfficialParentCwd(fixture);
      const started = await starting;
      const { threadId } = started;
      const turnId = hostTurnIdSchema.parse(started.turnId);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Delegated Session was not opened");
      const liveItems = [
        { type: "reasoning", itemId: hostItemIdSchema.parse("live-r-1"), text: "Checking auth\n" },
        {
          type: "agentMessage",
          itemId: hostItemIdSchema.parse("live-a-1"),
          text: "Auth is correct.",
        },
      ] as const;
      const outcome = { status: "succeeded" } as const;
      const readSnapshot = session.readSnapshot.bind(session);
      vi.spyOn(session, "readSnapshot").mockImplementation(async () => {
        const snapshot = await readSnapshot();
        if (!snapshot.ok) return snapshot;
        return {
          ok: true,
          value: {
            ...snapshot.value,
            turns: snapshot.value.turns.map((turn) => ({
              ...turn,
              items: [
                {
                  item: { ...liveItems[0], itemId: hostItemIdSchema.parse("turn-0-item-0") },
                  outcome,
                },
                {
                  item: {
                    ...liveItems[1],
                    itemId: hostItemIdSchema.parse("turn-0-item-1"),
                    phase: "final_answer",
                  },
                  outcome,
                },
              ],
            })),
          },
        };
      });
      for (const item of liveItems) {
        session.emitEvent({ type: "item.started", turnId, item });
        session.emitEvent({ type: "item.completed", turnId, snapshot: { item, outcome } });
      }
      session.succeedTurn();
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
      const liveIds = fixture.collector.messages
        .filter((message) => turnEvent(message, "item/started", turnId))
        .map((message) => (messageParams(message).item as JsonObject).id)
        .filter((id) => id !== `${turnId}-user`);
      expect(liveIds).toEqual(["live-r-1-summary", "live-r-1", "live-a-1"]);

      const rpc = async (id: number, method: string, params: JsonObject = {}) => {
        writeRequest(fixture.desktopInput, { id, method, params: { threadId, ...params } });
        return fixture.collector.waitFor((message) => requestId(message, id));
      };
      const items = [`${turnId}-user`, ...liveIds].map((id) => ({ id }));
      await expect(delegationApi.read({ threadId, view: "result" })).resolves.toMatchObject({
        status: "completed",
        result: { availability: "available", text: "Auth is correct." },
      });
      // Inspect the stored history before resume triggers another native read.
      await expect(rpc(1058, "thread/turns/list", { itemsView: "full" })).resolves.toMatchObject({
        result: { data: [{ id: turnId, items }] },
      });
      const resumed = await rpc(1059, "thread/resume", {
        excludeTurns: true,
        initialTurnsPage: { itemsView: "full" },
      });
      expect(resumed).toMatchObject({
        result: { initialTurnsPage: { data: [{ id: turnId, items }] } },
      });
      await expect(rpc(1060, "thread/turns/list", { itemsView: "full" })).resolves.toMatchObject({
        result: { data: [{ id: turnId, items }] },
      });
      await expect(rpc(1061, "thread/items/list", { turnId })).resolves.toMatchObject({
        result: { data: items.map((item) => ({ turnId, item })) },
      });
      const cursor = (resumed.result as JsonObject).itemsBackwardsCursor;
      if (typeof cursor !== "string") throw new Error("Paginated resume omitted the Item cursor");
      await expect(
        rpc(1062, "thread/items/list", { turnId, cursor, sortDirection: "desc" }),
      ).resolves.toMatchObject({
        result: { data: items.toReversed().map((item) => ({ turnId, item })) },
      });
    } finally {
      await stopFixture(fixture);
    }
  });

  it("inherits cwd from a native Codex parent when delegation omits cwd", async () => {
    let delegationApi: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi: (api) => {
        delegationApi = api;
        return undefined;
      },
    });
    await fixture.ready;
    if (!delegationApi) throw new Error("Delegation API was not registered");
    await bindOfficialThread(fixture, "native-parent");

    const pending = delegationApi.start({
      harnessId: "pi",
      task: "inherit workspace",
      parentThreadId: "native-parent",
    });
    const read = await readJsonLine(fixture.official.stdin);
    expect(read).toMatchObject({
      method: "thread/read",
      params: { threadId: "native-parent", includeTurns: false },
    });
    fixture.official.stdout.write(
      `${JSON.stringify({
        id: read.id,
        result: {
          thread: {
            id: "native-parent",
            cwd: "/native-workspace",
            name: "Native project",
            preview: "Original task text",
          },
        },
      })}\n`,
    );

    await expect(pending).resolves.toMatchObject({ harnessId: "pi", status: "running" });
    expect(fixture.adapter.sessions[0]?.cwd).toBe(path.resolve("/native-workspace"));
    expect((await fixture.mappingStore.listThreads())[0]?.title).toBe("inherit workspace");
    fixture.adapter.sessions[0]?.succeedTurn();
    await stopFixture(fixture);
  });

  it("reports a native Codex read failure as not found only when the Thread is missing", async () => {
    let delegationApi: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi: (api) => {
        delegationApi = api;
        return undefined;
      },
    });
    await fixture.ready;
    if (!delegationApi) throw new Error("Delegation API was not registered");
    await bindOfficialThread(fixture, "native-thread");
    const answer = async (error: { code: number; message: string }) => {
      const read = await readJsonLine(fixture.official.stdin);
      expect(read).toMatchObject({ method: "thread/read", params: { threadId: "native-thread" } });
      fixture.official.stdout.write(`${JSON.stringify({ id: read.id, error })}\n`);
    };

    const failing = delegationApi.read({ threadId: "native-thread", view: "result" });
    await answer({ code: -32603, message: "internal error" });
    await expect(failing).rejects.toMatchObject({ code: "INTERNAL_ERROR" });

    const missing = delegationApi.read({ threadId: "native-thread", view: "result" });
    await answer({ code: -32600, message: "no rollout found for thread id native-thread" });
    await expect(missing).rejects.toMatchObject({ code: "THREAD_NOT_FOUND" });

    const sending = delegationApi.send({ threadId: "native-thread", message: "notify" });
    await answer({ code: -32603, message: "internal error" });
    await expect(sending).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    await stopFixture(fixture);
  });

  it("marks a native Codex turn/start refusal as not started", async () => {
    let delegationApi: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi: (api) => {
        delegationApi = api;
        return undefined;
      },
    });
    await fixture.ready;
    if (!delegationApi) throw new Error("Delegation API was not registered");
    await bindOfficialThread(fixture, "native-thread");

    const sending = delegationApi.send({ threadId: "native-thread", message: "notify" });
    const read = await readJsonLine(fixture.official.stdin);
    expect(read).toMatchObject({ method: "thread/read" });
    fixture.official.stdout.write(
      `${JSON.stringify({
        id: read.id,
        result: { thread: { id: "native-thread", status: { type: "idle" }, turns: [] } },
      })}\n`,
    );
    const resume = await readJsonLine(fixture.official.stdin);
    expect(resume).toMatchObject({
      method: "thread/resume",
      params: { threadId: "native-thread", excludeTurns: true },
    });
    fixture.official.stdout.write(
      officialLine(resume.id, {
        result: { thread: { id: "native-thread", status: { type: "idle" }, turns: [] } },
      }),
    );
    const start = await readJsonLine(fixture.official.stdin);
    expect(start).toMatchObject({ method: "turn/start" });
    fixture.official.stdout.write(
      `${JSON.stringify({ id: start.id, error: { code: -32600, message: "refused" } })}\n`,
    );
    await expect(sending).rejects.toMatchObject({
      code: "DELEGATION_FAILED",
      details: { notStarted: true },
    });
    await stopFixture(fixture);
  });

  it("does not resend a watch notification after an external start with an unknown outcome", async () => {
    let delegationApi: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi: (api) => {
        delegationApi = api;
        return undefined;
      },
    });
    let service: DelegationWatchService | undefined;
    try {
      await fixture.ready;
      if (!delegationApi) throw new Error("Delegation API was not registered");
      const api = delegationApi;
      const starting = api.start({
        harnessId: "pi",
        task: "coordinate",
        cwd: "/synthetic",
        parentThreadId: "parent-thread",
      });
      await answerOfficialParentCwd(fixture);
      const notified = await starting;
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Delegated Session was not opened");
      session.succeedTurn();
      await fixture.collector.waitFor((message) =>
        turnEvent(message, "turn/completed", notified.turnId),
      );

      // The watched Thread is synthetic; the notification goes through the real Host send.
      let watchedStatus: "running" | "completed" = "running";
      service = new DelegationWatchService(
        {
          read: async (input) =>
            input.threadId === "watched"
              ? ({
                  threadId: "watched",
                  harnessId: "pi",
                  status: watchedStatus,
                  turn: { turnId: "watched-turn", status: watchedStatus },
                  progress: [],
                  result: { availability: "pending" },
                  nextCursor: null,
                } as DelegationThreadSnapshot)
              : api.read(input),
          send: (input) => api.send(input),
        },
        { pollIntervalMs: 10 },
      );
      await service.watch({
        threadId: "watched",
        notifyThreadId: notified.threadId,
        timeoutMs: 60_000,
      });

      // A broker timeout reaches the Host as a failed start, although the native
      // Harness may already have accepted the Turn.
      session.rejectNextTurn({
        code: "unavailable",
        message: "Aqua Harness broker session.execute timed out",
        retryable: true,
      });
      const execute = vi.spyOn(session, "execute");
      watchedStatus = "completed";
      await vi.waitFor(async () =>
        expect((await service?.watches())?.watches).toMatchObject([{ state: "undeliverable" }]),
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(execute).toHaveBeenCalledOnce();
      expect(execute).toHaveBeenCalledWith(expect.objectContaining({ type: "turn.start" }));
    } finally {
      service?.close();
      await stopFixture(fixture);
    }
  });

  it("lists native and external Threads through the delegation CLI list surface", async () => {
    let delegationApi: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi: (api) => {
        delegationApi = api;
        return undefined;
      },
    });
    await fixture.ready;
    await vi.waitFor(async () => expect(await fixture.mappingStore.listThreads()).toEqual([]));
    if (!delegationApi) throw new Error("Delegation API was not registered");
    const role = {
      slug: "reviewer",
      name: "Reviewer",
      avatar: "builtin:reviewer-otter",
      accentColor: "sage",
      description: "Check the evidence",
      harnessId: "pi",
      instructions: "# Review",
    } as const;
    expect(await fixture.host.handleClientRequest(ROLES_SAVE_METHOD, role)).toMatchObject({
      result: { role },
    });
    const externalThreadId = await startPiThread(fixture);
    const roleThreadId = await startExternalThread(fixture, "codexhost/pi-native", 2, {
      roleSlug: role.slug,
    });
    await fixture.mappingStore.saveOfficialRoleSnapshot(hostThreadIdSchema.parse("native-thread"), {
      slug: role.slug,
      name: role.name,
      avatar: role.avatar,
      accentColor: role.accentColor,
    });

    const pending = delegationApi.list({ cwd: "/synthetic", limit: 25, sort: "created-desc" });
    const request = await readJsonLine(fixture.official.stdin);
    expect(request).toMatchObject({
      method: "thread/list",
      params: { cwd: ["/synthetic"], limit: 25, sortKey: "created_at", sortDirection: "desc" },
    });
    fixture.official.stdout.write(
      `${JSON.stringify({
        id: request.id,
        result: {
          data: [
            {
              id: "native-thread",
              cwd: "/synthetic",
              name: "Native",
              createdAt: 2_000,
              updatedAt: 2_000,
              status: { type: "idle" },
            },
            {
              id: "native-error",
              cwd: "/synthetic",
              createdAt: 1_000,
              updatedAt: 1_000,
              status: { type: "systemError" },
            },
          ],
          nextCursor: null,
        },
      })}\n`,
    );
    const listed = await pending;
    expect(listed).toMatchObject({
      threads: expect.arrayContaining([
        expect.objectContaining({ threadId: externalThreadId, harnessId: "pi" }),
        expect.objectContaining({
          threadId: roleThreadId,
          roleSlug: "reviewer",
          roleName: "Reviewer",
        }),
        expect.objectContaining({
          threadId: "native-thread",
          harnessId: "codex",
          status: "completed",
          roleSlug: "reviewer",
          roleName: "Reviewer",
        }),
        expect.objectContaining({ threadId: "native-error", harnessId: "codex", status: "failed" }),
      ]),
    });
    for (const id of [externalThreadId, "native-error"]) {
      const row = listed.threads.find((thread) => thread.threadId === id);
      expect(row).toBeDefined();
      expect(row).not.toHaveProperty("roleSlug");
      expect(row).not.toHaveProperty("roleName");
    }

    await expect(
      delegationApi.read({ threadId: roleThreadId, view: "result" }),
    ).resolves.toMatchObject({ roleSlug: "reviewer", roleName: "Reviewer" });
    const plainRead = await delegationApi.read({ threadId: externalThreadId, view: "result" });
    expect(plainRead).not.toHaveProperty("roleSlug");
    expect(plainRead).not.toHaveProperty("roleName");
    await stopFixture(fixture);
  });

  it("uses native systemError only when a delegation read has no Turn", async () => {
    const { fixture, api } = await nativeSendFixture();
    try {
      for (const status of ["completed", "interrupted", "failed", null]) {
        const pending = api.read({ threadId: "native-thread", view: "result" });
        const request = await readJsonLine(fixture.official.stdin);
        expect(request.method).toBe("thread/read");
        const turns = status ? [{ id: "turn", status, items: [] }] : [];
        fixture.official.stdout.write(
          officialLine(request.id, {
            result: { thread: { id: "native-thread", status: { type: "systemError" }, turns } },
          }),
        );
        await expect(pending).resolves.toMatchObject({ status: status ?? "failed" });
      }
    } finally {
      await stopFixture(fixture);
    }
  });

  it("merges native Threads from several sessions in the order each session page is sorted by", async () => {
    const registry = new DelegationControlRegistry();
    const sessions = [];
    for (let index = 0; index < 2; index++) {
      const fixture = createFixture({
        onDelegationApi: (api) => registry.register(api),
      });
      await fixture.ready;
      await vi.waitFor(async () => expect(await fixture.mappingStore.listThreads()).toEqual([]));
      sessions.push(fixture);
    }
    // Each official page is already newest first; the IDs sort the other way across sessions.
    const pages = [
      [{ id: "a-newest", cwd: "/synthetic", createdAt: 4_000, updatedAt: 4_000 }],
      [{ id: "b-newer", cwd: "/synthetic", createdAt: 3_000, updatedAt: 3_000 }],
    ];
    try {
      const pending = registry.list({ cwd: "/synthetic", limit: 2, sort: "created-desc" });
      await Promise.all(
        sessions.map(async (fixture, index) => {
          const request = await readJsonLine(fixture.official.stdin);
          expect(request).toMatchObject({
            method: "thread/list",
            params: { sortKey: "created_at", sortDirection: "desc" },
          });
          const data = (pages[index] ?? []).map((row) => ({ ...row, status: { type: "idle" } }));
          fixture.official.stdout.write(
            `${JSON.stringify({ id: request.id, result: { data, nextCursor: null } })}\n`,
          );
        }),
      );
      const page = await pending;
      expect(page.threads.map((thread) => thread.threadId)).toEqual(["a-newest", "b-newer"]);
      expect(page.threads[1]).toMatchObject({ createdAt: new Date(3_000_000).toISOString() });
    } finally {
      registry.close();
      for (const fixture of sessions) await stopFixture(fixture);
    }
  });

  it("merges native recency pages from several sessions by recencyAt before updatedAt", async () => {
    const registry = new DelegationControlRegistry();
    const sessions = [];
    for (let index = 0; index < 2; index++) {
      const fixture = createFixture({
        onDelegationApi: (api) => registry.register(api),
      });
      await fixture.ready;
      await vi.waitFor(async () => expect(await fixture.mappingStore.listThreads()).toEqual([]));
      sessions.push(fixture);
    }
    // updatedAt alone would put "b-updated" first; the native recency order is recencyAt.
    const pages = [
      [{ id: "a-recent", cwd: "/synthetic", createdAt: 1, updatedAt: 100, recencyAt: 300 }],
      [{ id: "b-updated", cwd: "/synthetic", createdAt: 1, updatedAt: 400, recencyAt: 200 }],
    ];
    try {
      const pending = registry.list({ cwd: "/synthetic", limit: 1, sort: "recency-desc" });
      await Promise.all(
        sessions.map(async (fixture, index) => {
          const request = await readJsonLine(fixture.official.stdin);
          expect(request).toMatchObject({
            method: "thread/list",
            params: { sortKey: "recency_at", sortDirection: "desc" },
          });
          const data = (pages[index] ?? []).map((row) => ({ ...row, status: { type: "idle" } }));
          fixture.official.stdout.write(
            `${JSON.stringify({ id: request.id, result: { data, nextCursor: null } })}\n`,
          );
        }),
      );
      const page = await pending;
      expect(page.threads.map((thread) => thread.threadId)).toEqual(["a-recent"]);
      expect(page.threads[0]).toMatchObject({
        updatedAt: new Date(100_000).toISOString(),
        recencyAt: new Date(300_000).toISOString(),
      });
    } finally {
      registry.close();
      for (const fixture of sessions) await stopFixture(fixture);
    }
  });

  it("leaves out native list timestamps a Date cannot hold instead of failing the list", async () => {
    let delegationApi: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi: (api) => {
        delegationApi = api;
      },
    });
    await fixture.ready;
    await vi.waitFor(async () => expect(await fixture.mappingStore.listThreads()).toEqual([]));
    try {
      if (!delegationApi) throw new Error("Delegation API was not registered");
      const pending = delegationApi.list({ cwd: "/synthetic", limit: 1, sort: "created-desc" });
      const request = await readJsonLine(fixture.official.stdin);
      // A safe integer of seconds, but past the largest time a Date can represent.
      const outOfRange = 8_640_000_000_001;
      fixture.official.stdout.write(
        `${JSON.stringify({
          id: request.id,
          result: {
            data: [
              {
                id: "far-future",
                cwd: "/synthetic",
                createdAt: outOfRange,
                updatedAt: 2_000,
                recencyAt: outOfRange,
                status: { type: "idle" },
              },
            ],
            nextCursor: null,
          },
        })}\n`,
      );
      const page = await pending;
      expect(page.threads).toHaveLength(1);
      expect(page.threads[0]).toMatchObject({
        threadId: "far-future",
        updatedAt: new Date(2_000_000).toISOString(),
      });
      expect(page.threads[0]).not.toHaveProperty("createdAt");
      expect(page.threads[0]).not.toHaveProperty("recencyAt");
    } finally {
      await stopFixture(fixture);
    }
  });

  it("orders an out-of-range native timestamp by its native seconds across sessions", async () => {
    const registry = new DelegationControlRegistry();
    const sessions = [];
    for (let index = 0; index < 2; index++) {
      const fixture = createFixture({
        onDelegationApi: (api) => registry.register(api),
      });
      await fixture.ready;
      await vi.waitFor(async () => expect(await fixture.mappingStore.listThreads()).toEqual([]));
      sessions.push(fixture);
    }
    // A safe integer of seconds past the largest Date: native recency order puts it first, and
    // its recencyAt (not its older updatedAt) is what native sorts by.
    const outOfRange = 8_640_000_000_001;
    const pages = [
      [{ id: "a-recent", cwd: "/synthetic", createdAt: 1, updatedAt: 5, recencyAt: 300 }],
      [{ id: "b-far", cwd: "/synthetic", createdAt: 1, updatedAt: 100, recencyAt: outOfRange }],
    ];
    try {
      const pending = registry.list({ cwd: "/synthetic", limit: 1, sort: "recency-desc" });
      await Promise.all(
        sessions.map(async (fixture, index) => {
          const request = await readJsonLine(fixture.official.stdin);
          expect(request).toMatchObject({
            method: "thread/list",
            params: { sortKey: "recency_at", sortDirection: "desc" },
          });
          const data = (pages[index] ?? []).map((row) => ({ ...row, status: { type: "idle" } }));
          fixture.official.stdout.write(
            `${JSON.stringify({ id: request.id, result: { data, nextCursor: null } })}\n`,
          );
        }),
      );
      const page = await pending;
      expect(page.threads.map((thread) => thread.threadId)).toEqual(["b-far"]);
      // The raw seconds order the merge but never reach the list contract.
      expect(page.threads[0]).toEqual({
        threadId: "b-far",
        harnessId: "codex",
        deepLink: "codex://threads/b-far",
        status: "completed",
        cwd: "/synthetic",
        createdAt: new Date(1_000).toISOString(),
        updatedAt: new Date(100_000).toISOString(),
      });
      expect(JSON.parse(JSON.stringify(page.threads[0]))).not.toHaveProperty("recencyAt");
    } finally {
      registry.close();
      for (const fixture of sessions) await stopFixture(fixture);
    }
  });

  it("sends and cancels follow-up Turns on a native Codex Thread", async () => {
    let delegationApi: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi: (api) => {
        delegationApi = api;
        return undefined;
      },
    });
    await fixture.ready;
    await vi.waitFor(async () => expect(await fixture.mappingStore.listThreads()).toEqual([]));
    if (!delegationApi) throw new Error("Delegation API was not registered");
    await bindOfficialThread(fixture, "native-child");

    const send = delegationApi.send({ threadId: "native-child", message: "continue" });
    const read = await readJsonLine(fixture.official.stdin);
    expect(read).toMatchObject({
      method: "thread/read",
      params: { threadId: "native-child", includeTurns: false },
    });
    fixture.official.stdout.write(
      `${JSON.stringify({
        id: read.id,
        result: { thread: { id: "native-child", status: { type: "idle" } } },
      })}\n`,
    );
    const resume = await readJsonLine(fixture.official.stdin);
    expect(resume).toMatchObject({ method: "thread/resume" });
    expect(resume.params).toEqual({ threadId: "native-child", excludeTurns: true });
    fixture.official.stdout.write(
      `${JSON.stringify({
        id: resume.id,
        result: { thread: { id: "native-child", status: { type: "idle" }, turns: [] } },
      })}\n`,
    );
    const turnStart = await readJsonLine(fixture.official.stdin);
    expect(turnStart).toMatchObject({
      method: "turn/start",
      params: { threadId: "native-child", input: [{ type: "text", text: "continue" }] },
    });
    fixture.official.stdout.write(
      `${JSON.stringify({ id: turnStart.id, result: { turn: { id: "native-turn-2" } } })}\n`,
    );
    await expect(send).resolves.toMatchObject({ turnId: "native-turn-2", status: "running" });
    const second = delegationApi.send({ threadId: "native-child", message: "again" });
    const secondRead = await readJsonLine(fixture.official.stdin);
    expect(secondRead).toMatchObject({
      method: "thread/read",
      params: { threadId: "native-child", includeTurns: false },
    });
    fixture.official.stdout.write(
      `${JSON.stringify({
        id: secondRead.id,
        result: { thread: { id: "native-child", status: { type: "idle" }, turns: [] } },
      })}\n`,
    );
    const secondTurns = await readJsonLine(fixture.official.stdin);
    expect(secondTurns).toMatchObject({
      method: "thread/turns/list",
      params: {
        threadId: "native-child",
        limit: 5,
        sortDirection: "desc",
        itemsView: "notLoaded",
      },
    });
    fixture.official.stdout.write(
      `${JSON.stringify({
        id: secondTurns.id,
        result: { data: [{ id: "native-turn-2", status: "inProgress" }], nextCursor: null },
      })}\n`,
    );
    await expect(second).rejects.toMatchObject({ code: "THREAD_BUSY" });

    const cancel = delegationApi.cancel({ threadId: "native-child" });
    const interrupt = await readJsonLine(fixture.official.stdin);
    expect(interrupt).toMatchObject({
      method: "turn/interrupt",
      params: { threadId: "native-child", turnId: "native-turn-2" },
    });
    fixture.official.stdout.write(`${JSON.stringify({ id: interrupt.id, result: {} })}\n`);
    await expect(cancel).resolves.toMatchObject({ turnId: "native-turn-2", cancelled: true });
    await stopFixture(fixture);
  });

  it("resumes a native Thread that still reads as idle after unsubscribe", async () => {
    const { fixture, api } = await nativeSendFixture();
    const send = api.send({ threadId: "native-thread", message: "notify" });
    const read = await readJsonLine(fixture.official.stdin);
    expect(read).toMatchObject({
      method: "thread/read",
      params: { threadId: "native-thread", includeTurns: false },
    });
    fixture.official.stdout.write(
      officialLine(read.id, {
        result: {
          thread: {
            id: "native-thread",
            status: { type: "idle" },
            historyMode: "paginated",
            model: "probe-target-model",
            turns: [{ id: "stored-turn", status: "completed", items: [] }],
          },
        },
      }),
    );
    const resume = await readJsonLine(fixture.official.stdin);
    expect(resume).toMatchObject({ method: "thread/resume" });
    expect(resume.params).toEqual({ threadId: "native-thread", excludeTurns: true });
    fixture.official.stdout.write(
      officialLine(resume.id, {
        result: {
          thread: { id: "native-thread", status: { type: "idle" }, turns: [] },
          model: "probe-target-model",
          modelProvider: "probe-provider",
          approvalPolicy: "on-request",
          sandbox: { type: "readOnly", networkAccess: false },
        },
      }),
    );
    const turnStart = await readJsonLine(fixture.official.stdin);
    expect(turnStart).toMatchObject({
      method: "turn/start",
      params: { threadId: "native-thread", input: [{ type: "text", text: "notify" }] },
    });
    expect(turnStart.params).not.toHaveProperty("model");
    fixture.official.stdout.write(
      officialLine(turnStart.id, { result: { turn: { id: "resumed-turn" } } }),
    );
    await expect(send).resolves.toMatchObject({ turnId: "resumed-turn", status: "running" });
    await stopFixture(fixture);
  });

  it("resumes a notLoaded native Thread before starting a Turn", async () => {
    const { fixture, api } = await nativeSendFixture();
    const send = api.send({ threadId: "native-thread", message: "continue" });
    const read = await readJsonLine(fixture.official.stdin);
    fixture.official.stdout.write(
      officialLine(read.id, {
        result: { thread: { id: "native-thread", status: { type: "notLoaded" }, turns: [] } },
      }),
    );
    const resume = await readJsonLine(fixture.official.stdin);
    expect(resume.params).toEqual({ threadId: "native-thread", excludeTurns: true });
    fixture.official.stdout.write(
      officialLine(resume.id, {
        result: { thread: { id: "native-thread", status: { type: "idle" }, turns: [] } },
      }),
    );
    const turnStart = await readJsonLine(fixture.official.stdin);
    expect(turnStart).toMatchObject({ method: "turn/start" });
    fixture.official.stdout.write(
      officialLine(turnStart.id, { result: { turn: { id: "loaded-turn" } } }),
    );
    await expect(send).resolves.toMatchObject({ turnId: "loaded-turn" });
    await stopFixture(fixture);
  });

  it.each([
    {
      label: "active",
      thread: { id: "native-thread", status: { type: "active" }, turns: [] },
    },
    {
      label: "in-progress Turn",
      thread: {
        id: "native-thread",
        status: { type: "idle" },
        turns: [{ id: "live-turn", status: "inProgress" }],
      },
    },
  ])("does not resume or start a loaded native Thread with an $label", async ({ thread }) => {
    const { fixture, api } = await nativeSendFixture();
    const send = api.send({ threadId: "native-thread", message: "continue" });
    const read = await readJsonLine(fixture.official.stdin);
    expect(read).toMatchObject({ method: "thread/read" });
    fixture.official.stdout.write(officialLine(read.id, { result: { thread } }));
    if (thread.status.type === "active" && thread.turns.length === 0) {
      const turns = await readJsonLine(fixture.official.stdin);
      expect(turns).toMatchObject({
        method: "thread/turns/list",
        params: {
          threadId: "native-thread",
          limit: 5,
          sortDirection: "desc",
          itemsView: "notLoaded",
        },
      });
      fixture.official.stdout.write(
        officialLine(turns.id, { result: { data: [], nextCursor: null } }),
      );
    }
    await expect(send).rejects.toMatchObject({ code: "THREAD_BUSY" });
    await expectNoFurtherOfficialRequest(fixture.official.stdin);
    await stopFixture(fixture);
  });

  it.each([
    "usageLimitExceeded",
    "sessionBudgetExceeded",
    "apiKeySpendLimitExceeded",
    "projectSpendLimitExceeded",
    "organizationSpendLimitExceeded",
    "rateLimitExceeded",
    "serverOverloaded",
  ])("starts a new Turn for a failed Thread with %s", async (codexErrorInfo) => {
    const { fixture, api } = await nativeSendFixture();
    const send = api.send({ threadId: "native-thread", message: "continue" });
    const read = await readJsonLine(fixture.official.stdin);
    fixture.official.stdout.write(
      officialLine(read.id, {
        result: {
          thread: {
            id: "native-thread",
            status: { type: "systemError" },
            turns: [{ id: "failed-turn", status: "failed", error: { codexErrorInfo } }],
          },
        },
      }),
    );
    const resume = await readJsonLine(fixture.official.stdin);
    expect(resume).toMatchObject({ method: "thread/resume" });
    fixture.official.stdout.write(
      officialLine(resume.id, {
        result: { thread: { id: "native-thread", status: { type: "systemError" }, turns: [] } },
      }),
    );
    const turnStart = await readJsonLine(fixture.official.stdin);
    expect(turnStart).toMatchObject({ method: "turn/start" });
    fixture.official.stdout.write(
      officialLine(turnStart.id, { result: { turn: { id: "retry-turn" } } }),
    );
    await expect(send).resolves.toMatchObject({ turnId: "retry-turn", status: "running" });
    await stopFixture(fixture);
  });

  it.each([
    { label: "a different error", error: { codexErrorInfo: "unauthorized" } },
    { label: "an unclassified error", error: { message: "request failed" } },
    {
      label: "HTTP 529 alone",
      error: { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 529 } } },
    },
    { label: "an unknown code", error: { codexErrorInfo: "unknown" } },
    { label: "automatic delivery", error: { codexErrorInfo: "serverOverloaded" }, automatic: true },
    { label: "steering", error: { codexErrorInfo: "serverOverloaded" }, steer: true },
    {
      label: "a completed Turn",
      error: { codexErrorInfo: "serverOverloaded" },
      status: "completed",
    },
    { label: "a mismatched read", error: { codexErrorInfo: "serverOverloaded" }, id: "other" },
  ])("does not retry a SystemError with $label", async (scenario) => {
    const { error, automatic, steer, status, id } = scenario;
    const { fixture, api } = await nativeSendFixture();
    const send = api.send({
      threadId: "native-thread",
      message: "continue",
      ...(automatic ? { [AUTOMATIC_THREAD_DELIVERY]: true as const } : {}),
      ...(steer ? { steer: true } : {}),
    });
    const read = await readJsonLine(fixture.official.stdin);
    fixture.official.stdout.write(
      officialLine(read.id, {
        result: {
          thread: {
            id: id ?? "native-thread",
            status: { type: "systemError" },
            turns: [{ id: "failed-turn", status: status ?? "failed", error }],
          },
        },
      }),
    );
    const resume = await readJsonLine(fixture.official.stdin);
    fixture.official.stdout.write(
      officialLine(resume.id, {
        result: { thread: { id: "native-thread", status: { type: "systemError" }, turns: [] } },
      }),
    );
    await expect(send).rejects.toMatchObject({
      code: "DELEGATION_FAILED",
      details: { notStarted: true },
    });
    await expectNoFurtherOfficialRequest(fixture.official.stdin);
    await stopFixture(fixture);
  });

  it("blocks a second overload send while turn/start is pending", async () => {
    const { fixture, api } = await nativeSendFixture();
    const thread = { id: "native-thread", status: { type: "systemError" } };
    const failed = {
      id: "failed",
      status: "failed",
      error: { codexErrorInfo: "serverOverloaded" },
    };
    const reply = async () => {
      for (const turns of [[failed], []]) {
        const request = await readJsonLine(fixture.official.stdin);
        fixture.official.stdout.write(
          officialLine(request.id, { result: { thread: { ...thread, turns } } }),
        );
      }
    };
    const first = api.send({ threadId: thread.id, message: "continue" });
    await reply();
    const start = await readJsonLine(fixture.official.stdin);
    expect(start.method).toBe("turn/start");
    const second = api.send({ threadId: thread.id, message: "again" });
    await reply();
    await expect(second).rejects.toMatchObject({ code: "THREAD_BUSY" });
    await expectNoFurtherOfficialRequest(fixture.official.stdin);
    fixture.official.stdout.write(officialLine(start.id, { result: { turn: { id: "new" } } }));
    await expect(first).resolves.toMatchObject({ turnId: "new" });
    await stopFixture(fixture);
  });

  it("does not start a Turn when resume returns an active Thread", async () => {
    const { fixture, api } = await nativeSendFixture();
    const send = api.send({ threadId: "native-thread", message: "continue" });
    const read = await readJsonLine(fixture.official.stdin);
    fixture.official.stdout.write(
      officialLine(read.id, {
        result: { thread: { id: "native-thread", status: { type: "idle" }, turns: [] } },
      }),
    );
    const resume = await readJsonLine(fixture.official.stdin);
    expect(resume).toMatchObject({ method: "thread/resume" });
    fixture.official.stdout.write(
      officialLine(resume.id, {
        result: { thread: { id: "native-thread", status: { type: "active" }, turns: [] } },
      }),
    );
    await expect(send).rejects.toMatchObject({ code: "THREAD_BUSY" });
    await expectNoFurtherOfficialRequest(fixture.official.stdin);
    await stopFixture(fixture);
  });

  it("does not start a Turn when native resume fails", async () => {
    const { fixture, api } = await nativeSendFixture();
    const send = api.send({ threadId: "native-thread", message: "continue" });
    const read = await readJsonLine(fixture.official.stdin);
    fixture.official.stdout.write(
      officialLine(read.id, {
        result: { thread: { id: "native-thread", status: { type: "idle" }, turns: [] } },
      }),
    );
    const resume = await readJsonLine(fixture.official.stdin);
    expect(resume).toMatchObject({ method: "thread/resume" });
    fixture.official.stdout.write(
      officialLine(resume.id, { error: { message: "resume rejected" } }),
    );
    await expect(send).rejects.toMatchObject({
      code: "DELEGATION_FAILED",
      message: "resume rejected",
      details: { notStarted: true },
    });
    await expectNoFurtherOfficialRequest(fixture.official.stdin);
    await stopFixture(fixture);
  });

  it("inspects native Codex Models and starts with explicit Model and Thinking", async () => {
    const xaiModel = { id: "xai/grok-4.6" };
    const kimiModel = harnessModelRefSchema.parse({ id: "kimi/k3[1m]" });
    let delegationApi: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi: (api) => {
        delegationApi = api;
        return undefined;
      },
    });
    await fixture.ready;
    await vi.waitFor(async () => expect(await fixture.mappingStore.listThreads()).toEqual([]));
    if (!delegationApi) throw new Error("Delegation API was not registered");

    const inspection = delegationApi.inspect({ harnessId: "codex" });
    const modelList = await readJsonLine(fixture.official.stdin);
    expect(modelList).toMatchObject({ method: "model/list", params: {} });
    fixture.official.stdout.write(
      `${JSON.stringify({
        id: modelList.id,
        result: {
          data: [
            {
              model: "xai/grok-4.6",
              displayName: "Grok 4.6",
              isDefault: true,
              supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }],
            },
            {
              model: "kimi/k3[1m]",
              displayName: "Kimi K3",
              supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }],
            },
          ],
        },
      })}\n`,
    );
    await answerOfficialAccountRead(fixture, {
      type: "chatgpt",
      email: "a@example.com",
      accountId: "account-a",
    });
    const inspectConfig = await readJsonLine(fixture.official.stdin);
    expect(inspectConfig).toMatchObject({
      method: "config/read",
      params: { includeLayers: false },
    });
    fixture.official.stdout.write(
      `${JSON.stringify({ id: inspectConfig.id, result: { config: {}, origins: {} } })}\n`,
    );
    await expect(inspection).resolves.toMatchObject({
      harnessId: "codex",
      inspection: {
        status: "ready",
        catalog: {
          models: [
            { ref: xaiModel, label: "Grok 4.6" },
            { ref: kimiModel, label: "Kimi K3" },
          ],
          defaultModel: xaiModel,
          thinkingOptions: [{ id: "high", label: "High" }],
        },
        capabilities: {
          configuration: { selectPermissionMode: false },
          history: { fork: true, forkAcrossCwd: true, rollbackLastTurn: true },
        },
      },
    });

    const pending = delegationApi.start({
      harnessId: "codex",
      task: "review auth",
      cwd: "/synthetic",
      parentThreadId: "parent-thread",
      model: kimiModel,
      thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
    });
    await answerOfficialParentCwd(fixture);
    const validationList = await readJsonLine(fixture.official.stdin);
    expect(validationList).toMatchObject({ method: "model/list" });
    fixture.official.stdout.write(
      `${JSON.stringify({
        id: validationList.id,
        result: {
          data: [
            {
              model: "xai/grok-4.6",
              supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }],
            },
            {
              model: "kimi/k3[1m]",
              isDefault: true,
              supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }],
            },
          ],
        },
      })}\n`,
    );
    await answerOfficialAccountRead(fixture, {
      type: "chatgpt",
      email: "a@example.com",
      accountId: "account-a",
    });
    const validationConfig = await readJsonLine(fixture.official.stdin);
    expect(validationConfig).toMatchObject({
      method: "config/read",
      params: { includeLayers: false, cwd: "/synthetic" },
    });
    fixture.official.stdout.write(
      `${JSON.stringify({ id: validationConfig.id, result: { config: {}, origins: {} } })}\n`,
    );
    const threadStart = await readJsonLine(fixture.official.stdin);
    expect(threadStart).toMatchObject({
      method: "thread/start",
      params: { model: "kimi/k3[1m]" },
    });
    expect(threadStart.params).not.toHaveProperty("reasoningEffort");
    fixture.official.stdout.write(
      `${JSON.stringify({
        id: threadStart.id,
        result: {
          thread: { id: "native-configured" },
          model: "kimi/k3[1m]",
        },
      })}\n`,
    );
    await answerOfficialChildName(fixture);
    const turnStart = await readJsonLine(fixture.official.stdin);
    expect(turnStart).toMatchObject({
      method: "turn/start",
      params: { model: "kimi/k3[1m]", effort: "high" },
    });
    fixture.official.stdout.write(
      `${JSON.stringify({ id: turnStart.id, result: { turn: { id: "native-turn" } } })}\n`,
    );
    await expect(pending).resolves.toMatchObject({
      configuration: {
        requested: { model: kimiModel, thinkingOptionId: "high" },
        effective: {
          effectiveModel: kimiModel,
        },
      },
    });
    await stopFixture(fixture);
  });

  it("normalizes encoded Codex Model refs before delegation", async () => {
    const legacyModel = harnessModelRefSchema.parse({ id: "codex-model-v1.Z3B0LTUuNi1sdW5h" });
    const canonicalModel = { id: "gpt-5.6-luna" };
    let delegationApi: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi: (api) => {
        delegationApi = api;
        return undefined;
      },
    });
    await fixture.ready;
    await vi.waitFor(async () => expect(await fixture.mappingStore.listThreads()).toEqual([]));
    if (!delegationApi) throw new Error("Delegation API was not registered");

    const pending = delegationApi.start({
      harnessId: "codex",
      task: "review auth",
      cwd: "/synthetic",
      parentThreadId: "parent-thread",
      model: legacyModel,
    });
    const modelList = await readJsonLine(fixture.official.stdin);
    expect(modelList).toMatchObject({ method: "model/list", params: {} });
    fixture.official.stdout.write(
      `${JSON.stringify({
        id: modelList.id,
        result: { data: [{ model: "gpt-5.6-luna", isDefault: true }] },
      })}\n`,
    );
    await answerOfficialAccountRead(fixture, {
      type: "chatgpt",
      email: "a@example.com",
      accountId: "account-a",
    });
    const configRead = await readJsonLine(fixture.official.stdin);
    expect(configRead).toMatchObject({
      method: "config/read",
      params: { includeLayers: false, cwd: "/synthetic" },
    });
    fixture.official.stdout.write(
      `${JSON.stringify({ id: configRead.id, result: { config: {}, origins: {} } })}\n`,
    );
    await answerOfficialParentCwd(fixture);
    const threadStart = await readJsonLine(fixture.official.stdin);
    expect(threadStart).toMatchObject({
      method: "thread/start",
      params: { model: "gpt-5.6-luna" },
    });
    fixture.official.stdout.write(
      `${JSON.stringify({
        id: threadStart.id,
        result: {
          thread: { id: "native-legacy-configured" },
          model: "gpt-5.6-luna",
        },
      })}\n`,
    );
    await answerOfficialChildName(fixture);
    const turnStart = await readJsonLine(fixture.official.stdin);
    expect(turnStart).toMatchObject({
      method: "turn/start",
      params: { model: "gpt-5.6-luna" },
    });
    fixture.official.stdout.write(
      `${JSON.stringify({ id: turnStart.id, result: { turn: { id: "native-legacy-turn" } } })}\n`,
    );
    await expect(pending).resolves.toMatchObject({
      configuration: {
        requested: { model: canonicalModel },
        effective: { effectiveModel: canonicalModel },
      },
    });
    await stopFixture(fixture);
  });

  it("reports official Codex unavailable when account/read reports no account", async () => {
    let delegationApi: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi: (api) => {
        delegationApi = api;
        return undefined;
      },
    });
    await fixture.ready;
    await vi.waitFor(async () => expect(await fixture.mappingStore.listThreads()).toEqual([]));
    if (!delegationApi) throw new Error("Delegation API was not registered");

    const inspection = delegationApi.inspect({ harnessId: "codex" });
    const modelList = await readJsonLine(fixture.official.stdin);
    expect(modelList).toMatchObject({ method: "model/list", params: {} });
    fixture.official.stdout.write(
      `${JSON.stringify({
        id: modelList.id,
        result: { data: [{ model: "gpt-5", displayName: "GPT-5" }] },
      })}\n`,
    );
    await answerOfficialAccountRead(fixture, null);
    await expect(inspection).resolves.toMatchObject({
      harnessId: "codex",
      inspection: {
        status: "unavailable",
        error: { code: "authenticationRequired", retryable: false },
      },
    });
    await expect(readJsonLine(fixture.official.stdin)).rejects.toThrow();
    await stopFixture(fixture);
  });

  it("stays ready when account/read needs no OpenAI auth and reports no account", async () => {
    let delegationApi: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi: (api) => {
        delegationApi = api;
        return undefined;
      },
    });
    await fixture.ready;
    await vi.waitFor(async () => expect(await fixture.mappingStore.listThreads()).toEqual([]));
    if (!delegationApi) throw new Error("Delegation API was not registered");

    const inspection = delegationApi.inspect({ harnessId: "codex" });
    const modelList = await readJsonLine(fixture.official.stdin);
    expect(modelList).toMatchObject({ method: "model/list", params: {} });
    fixture.official.stdout.write(
      `${JSON.stringify({
        id: modelList.id,
        result: { data: [{ model: "gpt-5", displayName: "GPT-5", isDefault: true }] },
      })}\n`,
    );
    await answerOfficialAccountRead(fixture, null, false);
    const inspectConfig = await readJsonLine(fixture.official.stdin);
    expect(inspectConfig).toMatchObject({
      method: "config/read",
      params: { includeLayers: false },
    });
    fixture.official.stdout.write(
      `${JSON.stringify({ id: inspectConfig.id, result: { config: {}, origins: {} } })}\n`,
    );
    await expect(inspection).resolves.toMatchObject({
      harnessId: "codex",
      inspection: { status: "ready" },
    });
    await stopFixture(fixture);
  });

  it("returns the existing child on a ~fast replay after logout hides the catalog", async () => {
    let delegationApi: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi: (api) => {
        delegationApi = api;
        return undefined;
      },
    });
    await fixture.ready;
    await vi.waitFor(async () => expect(await fixture.mappingStore.listThreads()).toEqual([]));
    if (!delegationApi) throw new Error("Delegation API was not registered");
    const start = {
      harnessId: "codex" as const,
      task: "review auth",
      cwd: "/synthetic",
      parentThreadId: "parent-thread",
      requestId: "fast-replay-request",
      model: "gpt-5~fast",
    };
    const answerModelList = async () => {
      const modelList = await readJsonLine(fixture.official.stdin);
      expect(modelList).toMatchObject({ method: "model/list", params: {} });
      fixture.official.stdout.write(
        `${JSON.stringify({
          id: modelList.id,
          result: {
            data: [
              {
                model: "gpt-5",
                displayName: "GPT-5",
                isDefault: true,
                serviceTiers: [{ id: "priority" }],
              },
            ],
          },
        })}\n`,
      );
    };

    const pending = delegationApi.start(start);
    await answerModelList();
    await answerOfficialAccountRead(fixture, {
      type: "chatgpt",
      email: "a@example.com",
      accountId: "account-a",
    });
    const inspectConfig = await readJsonLine(fixture.official.stdin);
    expect(inspectConfig).toMatchObject({ method: "config/read" });
    fixture.official.stdout.write(
      `${JSON.stringify({ id: inspectConfig.id, result: { config: {}, origins: {} } })}\n`,
    );
    await answerOfficialParentCwd(fixture);
    const threadStart = await readJsonLine(fixture.official.stdin);
    expect(threadStart).toMatchObject({
      method: "thread/start",
      params: { model: "gpt-5", serviceTier: "priority" },
    });
    fixture.official.stdout.write(
      `${JSON.stringify({ id: threadStart.id, result: { thread: { id: "fast-child" } } })}\n`,
    );
    await answerOfficialChildName(fixture);
    const turnStart = await readJsonLine(fixture.official.stdin);
    expect(turnStart).toMatchObject({ method: "turn/start" });
    fixture.official.stdout.write(
      `${JSON.stringify({ id: turnStart.id, result: { turn: { id: "fast-turn" } } })}\n`,
    );
    await expect(pending).resolves.toMatchObject({ threadId: "fast-child", turnId: "fast-turn" });

    const replay = delegationApi.start(start);
    await answerModelList();
    await answerOfficialAccountRead(fixture, null);
    await expect(replay).resolves.toMatchObject({ threadId: "fast-child", turnId: "fast-turn" });
    expect(fixture.official.stdin.readableLength).toBe(0);

    const crossParent = delegationApi.start({ ...start, parentThreadId: "other-parent" });
    await answerModelList();
    await answerOfficialAccountRead(fixture, null);
    await expect(crossParent).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await stopFixture(fixture);
  });

  it("returns the existing child on an object-form legacy model replay after logout", async () => {
    let delegationApi: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi: (api) => {
        delegationApi = api;
        return undefined;
      },
    });
    await fixture.ready;
    await vi.waitFor(async () => expect(await fixture.mappingStore.listThreads()).toEqual([]));
    if (!delegationApi) throw new Error("Delegation API was not registered");
    const start = {
      harnessId: "codex" as const,
      task: "review auth",
      cwd: "/synthetic",
      parentThreadId: "parent-thread",
      requestId: "legacy-object-replay-request",
      model: { id: "codex-fast-model-v1.Z3B0LTU" },
    };
    const answerModelList = async () => {
      const modelList = await readJsonLine(fixture.official.stdin);
      expect(modelList).toMatchObject({ method: "model/list", params: {} });
      fixture.official.stdout.write(
        `${JSON.stringify({
          id: modelList.id,
          result: {
            data: [{ model: "codex-fast-model-v1.Z3B0LTU", displayName: "Legacy GPT-5" }],
          },
        })}\n`,
      );
    };

    const pending = delegationApi.start(start);
    await answerModelList();
    await answerOfficialAccountRead(fixture, {
      type: "chatgpt",
      email: "a@example.com",
      accountId: "account-a",
    });
    const inspectConfig = await readJsonLine(fixture.official.stdin);
    expect(inspectConfig).toMatchObject({ method: "config/read" });
    fixture.official.stdout.write(
      `${JSON.stringify({ id: inspectConfig.id, result: { config: {}, origins: {} } })}\n`,
    );
    await answerOfficialParentCwd(fixture);
    const threadStart = await readJsonLine(fixture.official.stdin);
    expect(threadStart).toMatchObject({
      method: "thread/start",
      params: { model: "codex-fast-model-v1.Z3B0LTU" },
    });
    fixture.official.stdout.write(
      `${JSON.stringify({ id: threadStart.id, result: { thread: { id: "legacy-child" } } })}\n`,
    );
    await answerOfficialChildName(fixture);
    const turnStart = await readJsonLine(fixture.official.stdin);
    expect(turnStart).toMatchObject({ method: "turn/start" });
    fixture.official.stdout.write(
      `${JSON.stringify({ id: turnStart.id, result: { turn: { id: "legacy-turn" } } })}\n`,
    );
    await expect(pending).resolves.toMatchObject({
      threadId: "legacy-child",
      turnId: "legacy-turn",
    });

    const replay = delegationApi.start(start);
    await answerModelList();
    await answerOfficialAccountRead(fixture, null);
    await expect(replay).resolves.toMatchObject({
      threadId: "legacy-child",
      turnId: "legacy-turn",
    });
    expect(fixture.official.stdin.readableLength).toBe(0);
    await stopFixture(fixture);
  });

  it("rejects a ~fast replay that resolves differently while the catalog is ready", async () => {
    let delegationApi: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi: (api) => {
        delegationApi = api;
        return undefined;
      },
    });
    await fixture.ready;
    await vi.waitFor(async () => expect(await fixture.mappingStore.listThreads()).toEqual([]));
    if (!delegationApi) throw new Error("Delegation API was not registered");
    const start = {
      harnessId: "codex" as const,
      task: "review auth",
      cwd: "/synthetic",
      parentThreadId: "parent-thread",
      requestId: "literal-fast-request",
      model: "gpt-5~fast",
    };
    const answerModelList = async (withPriority: boolean) => {
      const modelList = await readJsonLine(fixture.official.stdin);
      expect(modelList).toMatchObject({ method: "model/list", params: {} });
      fixture.official.stdout.write(
        `${JSON.stringify({
          id: modelList.id,
          result: {
            data: [
              {
                model: "gpt-5",
                displayName: "GPT-5",
                isDefault: true,
                ...(withPriority ? { serviceTiers: [{ id: "priority" }] } : {}),
              },
              { model: "gpt-5~fast", displayName: "GPT-5 Fast (literal)" },
            ],
          },
        })}\n`,
      );
    };
    const answerInspect = async () => {
      await answerOfficialAccountRead(fixture, {
        type: "chatgpt",
        email: "a@example.com",
        accountId: "account-a",
      });
      const inspectConfig = await readJsonLine(fixture.official.stdin);
      expect(inspectConfig).toMatchObject({ method: "config/read" });
      fixture.official.stdout.write(
        `${JSON.stringify({ id: inspectConfig.id, result: { config: {}, origins: {} } })}\n`,
      );
    };

    const pending = delegationApi.start(start);
    await answerModelList(false);
    await answerInspect();
    await answerOfficialParentCwd(fixture);
    const threadStart = await readJsonLine(fixture.official.stdin);
    expect(threadStart).toMatchObject({
      method: "thread/start",
      params: { model: "gpt-5~fast" },
    });
    fixture.official.stdout.write(
      `${JSON.stringify({ id: threadStart.id, result: { thread: { id: "literal-child" } } })}\n`,
    );
    await answerOfficialChildName(fixture);
    const turnStart = await readJsonLine(fixture.official.stdin);
    expect(turnStart).toMatchObject({ method: "turn/start" });
    fixture.official.stdout.write(
      `${JSON.stringify({ id: turnStart.id, result: { turn: { id: "literal-turn" } } })}\n`,
    );
    await expect(pending).resolves.toMatchObject({
      threadId: "literal-child",
      turnId: "literal-turn",
    });

    const replay = delegationApi.start(start);
    await answerModelList(true);
    await answerInspect();
    await expect(replay).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await stopFixture(fixture);
  });

  it.each([
    { cwd: "/synthetic", expected: "project-a", otherProjectRoot: undefined },
    { cwd: "/synthetic/", expected: "project-a", otherProjectRoot: undefined },
    { cwd: "/elsewhere", expected: "project-a", otherProjectRoot: undefined },
    { cwd: "/other-project", expected: undefined, otherProjectRoot: "/other-project" },
  ])(
    "preserves the external parent's project when delegating Codex in $cwd",
    async ({ cwd, expected, otherProjectRoot }) => {
      let api: DelegationControlApi | undefined;
      const fixture = createFixture({
        onDelegationApi(value) {
          api = value;
          return undefined;
        },
      });
      try {
        await fixture.ready;
        if (!api) throw new Error("Missing delegation API");
        if (otherProjectRoot) {
          const codexHome = path.join(fixture.mappingStoreDirectory, ".codex");
          mkdirSync(codexHome, { recursive: true });
          writeFileSync(
            path.join(codexHome, ".codex-global-state.json"),
            JSON.stringify({
              "project-order": ["legacy-b"],
              "local-projects": {
                "legacy-b": {
                  id: "legacy-b",
                  name: "Other Project",
                  rootPaths: [path.resolve(otherProjectRoot)],
                },
              },
              "app-server-project-id-by-legacy-project-id-by-host": {
                [`local:${path.resolve(codexHome)}`]: {
                  "legacy-b": "project-b",
                },
              },
            }),
          );
        }
        const parent = await fixture.mappingStore.createProvisional({
          hostThreadId: hostThreadIdSchema.parse("external-parent"),
          createRequestId: "external-parent",
          harnessId: harnessIdSchema.parse("pi"),
          cwd: "/synthetic",
          projectId: "project-a",
          title: "Parent",
          transportModelId: "codexhost/pi-native",
          ephemeral: false,
          historyMode: "paginated",
        });
        const started = api.start({
          harnessId: "codex",
          parentThreadId: parent.hostThreadId,
          task: "review",
          cwd,
        });
        const request = await readJsonLine(fixture.official.stdin);
        const rejected = expect(started).rejects.toThrow();
        fixture.official.stdout.write(
          JSON.stringify({ id: request.id, error: { code: -32000, message: "fixture stop" } }) +
            "\n",
        );
        await rejected;
        expect(request.method).toBe("thread/start");
        expect((request.params as JsonObject).projectId).toBe(expected);
      } finally {
        await stopFixture(fixture);
      }
    },
  );

  it("uses native project/list and SQLite assignments for external, official null-project, stale-parent, and worktree delegations", async () => {
    let api: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi(value) {
        api = value;
        return undefined;
      },
    });
    const repoDir = mkdtempSync(path.join(tmpdir(), "codexhost-worktree-proj-"));
    try {
      await fixture.ready;
      if (!api) throw new Error("Missing delegation API");

      // Create a real Git repository registered under native project "project-dolibarr".
      execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: repoDir,
        stdio: "ignore",
      });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "ignore" });
      writeFileSync(path.join(repoDir, "README.md"), "# repo\n");
      execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

      const nativeOnlyRoot = path.resolve("/projects/native-only-b");
      const codexHome = path.join(fixture.mappingStoreDirectory, ".codex");
      mkdirSync(codexHome, { recursive: true });
      // Note: legacy local-projects intentionally omits native-only project B and only keeps
      // a migration alias + SQLite assignments for legacy-parent and official-parent.
      writeDesktopGlobalStateDatabase(codexHome, [
        [
          "global",
          "app-server-project-id-by-legacy-project-id-by-host",
          {
            [`local:${path.resolve(codexHome)}`]: {
              "legacy-dolibarr": "project-dolibarr",
            },
          },
        ],
        [
          "global",
          "thread-project-assignments",
          {
            "legacy-parent": { projectKind: "local", projectId: "legacy-dolibarr" },
            "official-parent": { projectKind: "local", projectId: "legacy-dolibarr" },
          },
        ],
      ]);

      const nativeProjects = [
        { id: "project-dolibarr", name: "dolibarr", roots: [{ path: repoDir }] },
        { id: "project-native-b", name: "native-b", roots: [{ path: nativeOnlyRoot }] },
      ];
      const threadStartProjectIds: Array<{ cwd: string; projectId: unknown }> = [];
      let officialCounter = 0;
      const officialRequests = new JsonLineCollector(fixture.official.stdin);
      fixture.official.stdin.on("data", () => {
        for (const req of officialRequests.messages.splice(0)) {
          if (req.id === undefined) continue;
          const params = messageParams(req);
          if (req.method === "initialize") {
            fixture.official.stdout.write(
              `${JSON.stringify({ id: req.id, result: { userAgent: "fake" } })}\n`,
            );
          } else if (req.method === "project/list") {
            fixture.official.stdout.write(
              `${JSON.stringify({ id: req.id, result: { data: nativeProjects, nextCursor: null } })}\n`,
            );
          } else if (req.method === "thread/read") {
            fixture.official.stdout.write(
              `${JSON.stringify({
                id: req.id,
                result: {
                  thread: {
                    id: params.threadId,
                    cwd: repoDir,
                    name: "Official Parent",
                    projectId: null,
                  },
                },
              })}\n`,
            );
          } else if (req.method === "thread/start") {
            officialCounter += 1;
            threadStartProjectIds.push({
              cwd: String(params.cwd ?? ""),
              projectId: params.projectId,
            });
            fixture.official.stdout.write(
              `${JSON.stringify({
                id: req.id,
                result: {
                  thread: {
                    id: `official-child-${officialCounter}`,
                    cwd: params.cwd,
                    projectId: params.projectId ?? null,
                  },
                },
              })}\n`,
            );
          } else if (req.method === "thread/name/set") {
            fixture.official.stdout.write(`${JSON.stringify({ id: req.id, result: {} })}\n`);
          } else if (req.method === "turn/start") {
            fixture.official.stdout.write(
              `${JSON.stringify({ id: req.id, result: { turn: { id: `turn-${officialCounter}` } } })}\n`,
            );
          } else {
            fixture.official.stdout.write(`${JSON.stringify({ id: req.id, result: {} })}\n`);
          }
        }
      });

      // Complete Desktop initialize handshake so official project/list is active.
      writeRequest(fixture.desktopInput, { id: 901, method: "initialize", params: {} });
      await fixture.collector.waitFor((message) => requestId(message, 901));

      await fixture.mappingStore.createProvisional({
        hostThreadId: hostThreadIdSchema.parse("legacy-parent"),
        createRequestId: "legacy-parent",
        harnessId: harnessIdSchema.parse("pi"),
        cwd: repoDir,
        title: "Legacy Parent",
        transportModelId: "codexhost/pi-native",
        ephemeral: false,
        historyMode: "paginated",
      });
      await fixture.mappingStore.createProvisional({
        hostThreadId: hostThreadIdSchema.parse("stale-parent"),
        createRequestId: "stale-parent",
        harnessId: harnessIdSchema.parse("pi"),
        cwd: repoDir,
        projectId: "deleted-project",
        title: "Stale Parent",
        transportModelId: "codexhost/pi-native",
        ephemeral: false,
        historyMode: "paginated",
      });

      // 1) External child in unregistered checkout inherits migrated SQLite assignment.
      const extChild = await api.start({
        harnessId: "pi",
        parentThreadId: "legacy-parent",
        task: "review cross-directory checkout",
        cwd: path.resolve("/scratch/review-checkout"),
      });
      const extRecord = await fixture.mappingStore.getThread(
        hostThreadIdSchema.parse(extChild.threadId),
      );
      expect(extRecord?.projectId).toBe("project-dolibarr");
      await expect(
        fixture.collector.waitFor(
          (message) =>
            method(message, "thread/started") &&
            (messageParams(message).thread as JsonObject | undefined)?.id === extChild.threadId,
        ),
      ).resolves.toMatchObject({
        params: { thread: { id: extChild.threadId, projectId: "project-dolibarr" } },
      });

      // 2) External child in native-only project B (absent from legacy local-projects) yields undefined.
      const otherExtChild = await api.start({
        harnessId: "pi",
        parentThreadId: "legacy-parent",
        task: "work in native-only project B",
        cwd: nativeOnlyRoot,
      });
      const otherExtRecord = await fixture.mappingStore.getThread(
        hostThreadIdSchema.parse(otherExtChild.threadId),
      );
      expect(otherExtRecord?.projectId).toBeUndefined();

      // 3) Official parent with thread/read projectId: null + SQLite assignment: unregistered checkout
      // inherits project-dolibarr, while native-only project B yields undefined.
      await api.start({
        harnessId: "codex",
        parentThreadId: "official-parent",
        task: "codex review outside project",
        cwd: path.resolve("/scratch/review-checkout"),
      });
      await api.start({
        harnessId: "codex",
        parentThreadId: "official-parent",
        task: "codex review in native-only project B",
        cwd: nativeOnlyRoot,
      });

      // 4) Stale persisted parent projectId (deleted without notification) is omitted on both
      // same-directory external and cross-directory Codex delegations.
      const staleExtChild = await api.start({
        harnessId: "pi",
        parentThreadId: "stale-parent",
        task: "same-dir child of stale parent",
        cwd: repoDir,
      });
      expect(
        (await fixture.mappingStore.getThread(hostThreadIdSchema.parse(staleExtChild.threadId)))
          ?.projectId,
      ).toBeUndefined();
      await api.start({
        harnessId: "codex",
        parentThreadId: "stale-parent",
        task: "cross-dir codex child of stale parent",
        cwd: path.resolve("/scratch/review-checkout"),
      });

      // 5) Real Git --worktree delegation inherits the parent's project despite its managed worktree cwd.
      const worktreeChild = await api.start({
        harnessId: "pi",
        parentThreadId: "legacy-parent",
        task: "isolated worktree review",
        cwd: repoDir,
        worktree: "review/project-inherit",
      });
      expect(worktreeChild.cwd).not.toBe(repoDir);
      expect(
        (await fixture.mappingStore.getThread(hostThreadIdSchema.parse(worktreeChild.threadId)))
          ?.projectId,
      ).toBe("project-dolibarr");

      expect(threadStartProjectIds).toEqual([
        { cwd: path.resolve("/scratch/review-checkout"), projectId: "project-dolibarr" },
        { cwd: nativeOnlyRoot, projectId: undefined },
        { cwd: path.resolve("/scratch/review-checkout"), projectId: undefined },
      ]);
    } finally {
      await stopFixture(fixture);
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("keeps querying native project/list for delegations after official backend recovery", async () => {
    const mappingStoreDirectory = mkdtempSync(
      path.join(tmpdir(), "codexhost-delegation-recovery-"),
    );
    const codexHome = path.join(mappingStoreDirectory, ".codex");
    mkdirSync(codexHome, { recursive: true });
    const repoDir = path.resolve("/projects/dolibarr");
    const nativeOnlyRoot = path.resolve("/projects/native-only-b");
    writeDesktopGlobalStateDatabase(codexHome, [
      [
        "global",
        "app-server-project-id-by-legacy-project-id-by-host",
        {
          [`local:${path.resolve(codexHome)}`]: {
            "legacy-dolibarr": "project-dolibarr",
          },
        },
      ],
      [
        "global",
        "thread-project-assignments",
        {
          "legacy-parent": { projectKind: "local", projectId: "legacy-dolibarr" },
        },
      ],
    ]);

    const nativeProjects = [
      { id: "project-dolibarr", name: "dolibarr", roots: [{ path: repoDir }] },
      { id: "project-native-b", name: "native-b", roots: [{ path: nativeOnlyRoot }] },
    ];
    const generations: Array<{
      exit: PromiseWithResolvers<OfficialAppServerExit>;
      connections: OfficialAppServerConnection[];
    }> = [];
    const createConnection = (): OfficialAppServerConnection => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const closed = Promise.withResolvers<OfficialAppServerExit>();
      let buffer = "";
      stdin.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (!line) continue;
          const req = JSON.parse(line) as JsonObject;
          if (req.id === undefined) continue;
          if (req.method === "initialize") {
            stdout.write(`${JSON.stringify({ id: req.id, result: { userAgent: "fake" } })}\n`);
          } else if (req.method === "project/list") {
            stdout.write(
              `${JSON.stringify({ id: req.id, result: { data: nativeProjects, nextCursor: null } })}\n`,
            );
          } else {
            stdout.write(`${JSON.stringify({ id: req.id, result: {} })}\n`);
          }
        }
      });
      return {
        stdin,
        stdout,
        stderr,
        closed: closed.promise,
        close: () => {
          stdin.end();
          stdout.end();
          stderr.end();
          closed.resolve({ code: 0, signal: null });
        },
      };
    };

    const scope = new OfficialRuntimeScope({
      permanentHome: codexHome,
      diagnosticOutput: new PassThrough(),
      recovery: { delaysMs: [5] },
      createBackend: (): OwnedOfficialBackend => {
        const exit = Promise.withResolvers<OfficialAppServerExit>();
        const connections: OfficialAppServerConnection[] = [];
        generations.push({ exit, connections });
        return {
          closed: exit.promise,
          async start() {},
          async connect() {
            const conn = createConnection();
            connections.push(conn);
            return conn;
          },
          async stop() {
            for (const conn of connections) conn.close();
            exit.resolve({ code: 0, signal: null });
          },
        };
      },
    });

    await scope.start();
    let api: DelegationControlApi | undefined;
    const fixture = createFixture({
      mappingStoreDirectory,
      officialRuntimeScope: scope,
      onDelegationApi(value) {
        api = value;
        return undefined;
      },
    });
    try {
      await fixture.ready;
      if (!api) throw new Error("Missing delegation API");

      // Desktop sends initialize once against generation 1.
      writeRequest(fixture.desktopInput, {
        id: 901,
        method: "initialize",
        params: { clientInfo: { name: "codex_desktop", version: "synthetic" } },
      });
      await fixture.collector.waitFor((message) => requestId(message, 901));
      writeRequest(fixture.desktopInput, { method: "initialized" });

      await fixture.mappingStore.createProvisional({
        hostThreadId: hostThreadIdSchema.parse("legacy-parent"),
        createRequestId: "legacy-parent",
        harnessId: harnessIdSchema.parse("pi"),
        cwd: repoDir,
        title: "Legacy Parent",
        transportModelId: "codexhost/pi-native",
        ephemeral: false,
        historyMode: "paginated",
      });

      // Crash generation 1 and wait for automatic recovery into generation 2 without Desktop re-initializing.
      generations[0]?.exit.resolve({ code: 1, signal: null });
      await vi.waitFor(() => {
        expect(scope.owner.generation).toBe(2);
        expect(scope.gate.phase).toBe("ready");
      });

      const inheritedChild = await api.start({
        harnessId: "pi",
        parentThreadId: "legacy-parent",
        task: "delegate after backend recovery",
        cwd: path.resolve("/scratch/after-recovery"),
      });
      expect(
        (await fixture.mappingStore.getThread(hostThreadIdSchema.parse(inheritedChild.threadId)))
          ?.projectId,
      ).toBe("project-dolibarr");

      const otherProjectChild = await api.start({
        harnessId: "pi",
        parentThreadId: "legacy-parent",
        task: "delegate into native-only project B after recovery",
        cwd: nativeOnlyRoot,
      });
      expect(
        (await fixture.mappingStore.getThread(hostThreadIdSchema.parse(otherProjectChild.threadId)))
          ?.projectId,
      ).toBeUndefined();
    } finally {
      fixture.host.close();
      await fixture.running;
      await scope.close();
      rmSync(mappingStoreDirectory, { recursive: true, force: true });
    }
  });

  it("rejects native delegation when its parent's project cannot be read", async () => {
    let api: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi(value) {
        api = value;
        return undefined;
      },
    });
    try {
      await fixture.ready;
      if (!api) throw new Error("Missing delegation API");
      const pending = api.start({
        harnessId: "codex",
        task: "Review",
        parentThreadId: "parent-thread",
        cwd: "/synthetic",
      });
      const request = await readJsonLine(fixture.official.stdin);
      expect(request.method).toBe("thread/read");
      const rejected = expect(pending).rejects.toMatchObject({ code: "DELEGATION_FAILED" });
      fixture.official.stdout.write(
        JSON.stringify({ id: request.id, error: { code: -32000, message: "Parent unavailable" } }) +
          "\n",
      );
      await rejected;
    } finally {
      await stopFixture(fixture);
    }
  });

  it("delegates to native Codex through brokered official requests without echoing internal responses", async () => {
    let delegationApi: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi: (api) => {
        delegationApi = api;
        return undefined;
      },
    });
    await fixture.ready;
    await vi.waitFor(async () => expect(await fixture.mappingStore.listThreads()).toEqual([]));
    if (!delegationApi) throw new Error("Delegation API was not registered");

    const pending = delegationApi.start({
      harnessId: "codex",
      task: "review auth",
      taskName: "Auth review",
      cwd: "/synthetic",
      parentThreadId: "parent-thread",
      requestId: "native-request-1",
    });
    await answerOfficialParentCwd(fixture, "parent-thread", "Main review", " project-a ");
    const threadStart = await readJsonLine(fixture.official.stdin);
    expect(threadStart).toMatchObject({
      method: "thread/start",
      params: {
        cwd: path.resolve("/synthetic"),
        projectId: "project-a",
        approvalPolicy: "never",
        sandbox: "danger-full-access",
      },
    });
    fixture.official.stdout.write(
      `${JSON.stringify({ id: threadStart.id, result: { thread: { id: "native-child" } } })}\n`,
    );
    await answerOfficialChildName(fixture, "Auth review");
    const turnStart = await readJsonLine(fixture.official.stdin);
    expect(turnStart).toMatchObject({
      method: "turn/start",
      params: { threadId: "native-child", input: [{ type: "text", text: "review auth" }] },
    });
    fixture.official.stdout.write(
      `${JSON.stringify({ id: turnStart.id, result: { turn: { id: "native-turn" } } })}\n`,
    );
    await expect(pending).resolves.toMatchObject({
      threadId: "native-child",
      turnId: "native-turn",
      status: "running",
    });
    expect(
      fixture.collector.messages.some(
        (message) => message.id === threadStart.id || message.id === turnStart.id,
      ),
    ).toBe(false);
    await expect(
      fixture.mappingStore.findDelegationByRequest("native-request-1"),
    ).resolves.toMatchObject({
      childHostThreadId: "native-child",
      targetHarnessId: "codex",
      status: "running",
    });
    fixture.official.stdout.write(
      `${JSON.stringify({
        method: "turn/completed",
        params: {
          threadId: "native-child",
          turn: { id: "native-turn", status: "completed" },
        },
      })}\n`,
    );
    await vi.waitFor(async () =>
      expect(await fixture.mappingStore.findDelegationByRequest("native-request-1")).toMatchObject({
        status: "completed",
      }),
    );
    const duplicate = delegationApi.start({
      harnessId: "codex",
      task: "review auth",
      cwd: "/synthetic",
      parentThreadId: "parent-thread",
      requestId: "native-request-1",
    });
    const duplicateRead = await readJsonLine(fixture.official.stdin);
    expect(duplicateRead).toMatchObject({
      method: "thread/read",
      params: { threadId: "native-child", includeTurns: false },
    });
    fixture.official.stdout.write(
      `${JSON.stringify({
        id: duplicateRead.id,
        result: { thread: { id: "native-child", turns: [{ id: "native-turn" }] } },
      })}\n`,
    );
    await expect(duplicate).resolves.toMatchObject({
      threadId: "native-child",
      turnId: "native-turn",
    });
    await expect(
      delegationApi.start({
        harnessId: "codex",
        task: "different task",
        cwd: "/synthetic",
        parentThreadId: "parent-thread",
        requestId: "native-request-1",
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(fixture.official.stdin.readableLength).toBe(0);

    const implicitPending = delegationApi.start({
      harnessId: "codex",
      task: "implicit native task",
      cwd: "/synthetic",
      parentThreadId: "parent-thread",
    });
    await answerOfficialParentCwd(fixture);
    const implicitThreadStart = await readJsonLine(fixture.official.stdin);
    fixture.official.stdout.write(
      `${JSON.stringify({ id: implicitThreadStart.id, result: { thread: { id: "implicit-child" } } })}\n`,
    );
    await answerOfficialChildName(fixture);
    const implicitTurnStart = await readJsonLine(fixture.official.stdin);
    fixture.official.stdout.write(
      `${JSON.stringify({ id: implicitTurnStart.id, result: { turn: { id: "implicit-turn" } } })}\n`,
    );
    await expect(implicitPending).resolves.toMatchObject({ threadId: "implicit-child" });
    const implicitDuplicate = delegationApi.start({
      harnessId: "codex",
      task: "implicit native task",
      cwd: "/synthetic",
      parentThreadId: "parent-thread",
    });
    await expect(implicitDuplicate).resolves.toMatchObject({ threadId: "implicit-child" });
    expect(fixture.official.stdin.readableLength).toBe(0);
    await stopFixture(fixture);
  });

  it("still delivers the task with the default title if the native child title cannot be set", async () => {
    let api: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi: (registration) => {
        api = registration;
      },
    });
    await fixture.ready;
    if (!api) throw new Error("Delegation API was not registered");
    const pending = api.start({
      harnessId: "codex",
      task: "Task",
      parentThreadId: "parent-thread",
    });
    await answerOfficialParentCwd(fixture);
    const start = await readJsonLine(fixture.official.stdin);
    fixture.official.stdout.write(
      `${JSON.stringify({ id: start.id, result: { thread: { id: "unnamed-child" } } })}\n`,
    );
    const name = await readJsonLine(fixture.official.stdin);
    expect(name).toMatchObject({ method: "thread/name/set" });
    fixture.official.stdout.write(
      `${JSON.stringify({ id: name.id, error: { code: -1, message: "name failed" } })}\n`,
    );
    const turnStart = await readJsonLine(fixture.official.stdin);
    expect(turnStart).toMatchObject({
      method: "turn/start",
      params: { threadId: "unnamed-child", input: [{ type: "text", text: "Task" }] },
    });
    fixture.official.stdout.write(
      `${JSON.stringify({ id: turnStart.id, result: { turn: { id: "unnamed-turn" } } })}\n`,
    );
    await expect(pending).resolves.toMatchObject({
      threadId: "unnamed-child",
      turnId: "unnamed-turn",
      status: "running",
    });
    expect(await fixture.mappingStore.listDelegations()).toEqual([
      expect.objectContaining({ childHostThreadId: "unnamed-child", status: "running" }),
    ]);
    expect(fixture.official.stdin.readableLength).toBe(0);
    await stopFixture(fixture);
  });

  it("deletes a native Codex Thread when Delegation persistence fails", async () => {
    let delegationApi: DelegationControlApi | undefined;
    const directory = mkdtempSync(path.join(tmpdir(), "codexhost-delegation-write-failure-"));
    const fixture = createFixture({
      mappingStore: new FailingDelegationMappingStore({ directory }),
      mappingStoreDirectory: directory,
      onDelegationApi: (api) => {
        delegationApi = api;
        return undefined;
      },
    });
    await fixture.ready;
    await vi.waitFor(async () => expect(await fixture.mappingStore.listThreads()).toEqual([]));
    if (!delegationApi) throw new Error("Delegation API was not registered");
    const pending = delegationApi.start({
      harnessId: "codex",
      task: "review auth",
      cwd: "/synthetic",
      parentThreadId: "parent-thread",
    });
    await answerOfficialParentCwd(fixture);
    const threadStart = await readJsonLine(fixture.official.stdin);
    fixture.official.stdout.write(
      `${JSON.stringify({ id: threadStart.id, result: { thread: { id: "native-child" } } })}\n`,
    );
    const deletion = await readJsonLine(fixture.official.stdin);
    expect(deletion).toMatchObject({
      method: "thread/delete",
      params: { threadId: "native-child" },
    });
    fixture.official.stdout.write(`${JSON.stringify({ id: deletion.id, result: {} })}\n`);
    await expect(pending).rejects.toThrow("Synthetic Delegation write failure");
    await stopFixture(fixture);
  });

  it("preserves a terminal native status observed before Delegation persistence", async () => {
    let delegationApi: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi: (api) => {
        delegationApi = api;
        return undefined;
      },
    });
    await fixture.ready;
    await vi.waitFor(async () => expect(await fixture.mappingStore.listThreads()).toEqual([]));
    if (!delegationApi) throw new Error("Delegation API was not registered");
    const pending = delegationApi.start({
      harnessId: "codex",
      task: "fast task",
      cwd: "/synthetic",
      parentThreadId: "parent-thread",
      requestId: "fast-native-request",
    });
    await answerOfficialParentCwd(fixture);
    const threadStart = await readJsonLine(fixture.official.stdin);
    fixture.official.stdout.write(
      `${JSON.stringify({ id: threadStart.id, result: { thread: { id: "fast-child" } } })}\n`,
    );
    await answerOfficialChildName(fixture);
    const turnStart = await readJsonLine(fixture.official.stdin);
    fixture.official.stdout.write(
      `${JSON.stringify({
        method: "turn/completed",
        params: {
          threadId: "fast-child",
          turn: { id: "fast-turn", status: "completed" },
        },
      })}\n`,
    );
    fixture.official.stdout.write(
      `${JSON.stringify({ id: turnStart.id, result: { turn: { id: "fast-turn" } } })}\n`,
    );
    await expect(pending).resolves.toMatchObject({ status: "completed" });
    await expect(
      fixture.mappingStore.findDelegationByRequest("fast-native-request"),
    ).resolves.toMatchObject({ status: "completed" });
    await stopFixture(fixture);
  });

  it("proxies native Codex reads into the visible result shape", async () => {
    let delegationApi: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi: (api) => {
        delegationApi = api;
        return undefined;
      },
    });
    await fixture.ready;
    await vi.waitFor(async () => expect(await fixture.mappingStore.listThreads()).toEqual([]));
    if (!delegationApi) throw new Error("Delegation API was not registered");
    await bindOfficialThread(fixture, "native-child");
    const pending = delegationApi.read({ threadId: "native-child", view: "result" });
    const request = await readJsonLine(fixture.official.stdin);
    expect(request).toMatchObject({
      method: "thread/read",
      params: { threadId: "native-child", includeTurns: true },
    });
    fixture.official.stdout.write(
      `${JSON.stringify({
        id: request.id,
        result: {
          thread: {
            id: "native-child",
            status: { type: "idle" },
            turns: [
              {
                id: "native-turn",
                status: "completed",
                items: [
                  { id: "reasoning", type: "reasoning", summary: ["hidden"] },
                  { id: "final", type: "agentMessage", phase: "final", text: "done" },
                ],
              },
            ],
          },
        },
      })}\n`,
    );
    const snapshot = await pending;
    expect(snapshot).toMatchObject({
      harnessId: "codex",
      status: "completed",
      result: { availability: "available", text: "done" },
    });
    expect(JSON.stringify(snapshot)).not.toContain("hidden");
    await stopFixture(fixture);
  });

  it("deletes a native Codex Thread when initial task delivery fails", async () => {
    let delegationApi: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi: (api) => {
        delegationApi = api;
        return undefined;
      },
    });
    await fixture.ready;
    await vi.waitFor(async () => expect(await fixture.mappingStore.listThreads()).toEqual([]));
    if (!delegationApi) throw new Error("Delegation API was not registered");
    const pending = delegationApi.start({
      harnessId: "codex",
      task: "review auth",
      cwd: "/synthetic",
      parentThreadId: "parent-thread",
    });
    await answerOfficialParentCwd(fixture);
    const threadStart = await readJsonLine(fixture.official.stdin);
    fixture.official.stdout.write(
      `${JSON.stringify({ id: threadStart.id, result: { thread: { id: "native-child" } } })}\n`,
    );
    await answerOfficialChildName(fixture);
    const turnStart = await readJsonLine(fixture.official.stdin);
    fixture.official.stdout.write(
      `${JSON.stringify({ id: turnStart.id, error: { code: -1, message: "delivery failed" } })}\n`,
    );
    const deletion = await readJsonLine(fixture.official.stdin);
    expect(deletion).toMatchObject({
      method: "thread/delete",
      params: { threadId: "native-child" },
    });
    fixture.official.stdout.write(`${JSON.stringify({ id: deletion.id, result: {} })}\n`);
    await expect(pending).rejects.toThrow("no Turn identity");
    await expect(fixture.mappingStore.listDelegations()).resolves.toHaveLength(0);
    await stopFixture(fixture);
  });

  it("passes Runtime connection and current Thread identity when manually creating an external Thread", async () => {
    class RecordingAdapter extends FakeHarnessAdapter {
      openedInputs: Parameters<FakeHarnessAdapter["open"]>[0][] = [];

      override async open(input: Parameters<FakeHarnessAdapter["open"]>[0]) {
        this.openedInputs.push(input);
        return super.open(input);
      }
    }
    const adapter = new RecordingAdapter(harnessIdSchema.parse("pi"));
    const fixture = createFixture({
      environment: {
        CODEXHOST_CLI_PATH: "/opt/codexhost",
        CODEXHOST_RUNTIME_ENDPOINT: "http://127.0.0.1:43123",
        CODEXHOST_RUNTIME_TOKEN: "token",
      },
      externalAdapters: new Map([["pi", adapter]]),
    });
    const threadId = await startPiThread(fixture);
    expect(adapter.openedInputs[0]).toMatchObject({
      environment: {
        CODEXHOST_CLI_PATH: "/opt/codexhost",
        CODEXHOST_RUNTIME_ENDPOINT: "http://127.0.0.1:43123",
        CODEXHOST_RUNTIME_TOKEN: boundDelegationToken("token", threadId),
        CODEXHOST_THREAD_ID: threadId,
      },
    });
    await stopFixture(fixture);
  });

  it("inspects authoritative external and Codex Thread ownership locally", async () => {
    const fixture = createFixture({
      accountControl: {
        currentAccountId: () => null,
        snapshot: () => ({
          version: 2,
          currentAccountId: null,
          phase: "unavailable",
          revision: 0,
          accounts: [],
        }),
      },
    });
    const officialWrite = vi.fn();
    fixture.official.stdin.on("data", officialWrite);
    const threadId = await startPiThread(fixture);

    writeRequest(fixture.desktopInput, {
      id: 40,
      method: "codexhost/thread/inspect",
      params: { threadId },
    });
    await expect(
      fixture.collector.waitFor((message) => requestId(message, 40)),
    ).resolves.toMatchObject({
      result: {
        owner: "external",
        harnessId: "pi",
        transportModelId: "codexhost/pi-native",
        effectiveModel: { id: "fake-model-v1.primary" },
        history: { fork: true, forkAcrossCwd: true, rollbackLastTurn: false },
        locked: true,
      },
    });

    writeRequest(fixture.desktopInput, {
      id: 41,
      method: "codexhost/thread/inspect",
      params: { threadId: "official-thread" },
    });
    await expect(fixture.collector.waitFor((message) => requestId(message, 41))).resolves.toEqual({
      id: 41,
      result: { owner: "codex", locked: true, roleSnapshot: null },
    });
    writeRequest(fixture.desktopInput, {
      id: 42,
      method: "codexhost/thread/usage/inspect",
      params: { threadId: "official-thread" },
    });
    await expect(fixture.collector.waitFor((message) => requestId(message, 42))).resolves.toEqual({
      id: 42,
      result: { threadId: "official-thread", usage: null, accountCreditsSupported: true },
    });

    writeRequest(fixture.desktopInput, {
      id: 43,
      method: "codexhost/thread/usage/inspect",
      params: { threadId: 42 },
    });
    await expect(
      fixture.collector.waitFor((message) => requestId(message, 43)),
    ).resolves.toMatchObject({ error: { code: -32602 } });

    // An unavailable current Account must never query native quota.
    expect(officialWrite).not.toHaveBeenCalled();
    await stopFixture(fixture);
  });

  it("keeps the Host alive when inspecting a Thread without a local Account binding", async () => {
    const fixture = createFixture();
    const officialWrite = vi.fn();
    fixture.official.stdin.on("data", officialWrite);
    try {
      await bindOfficialThread(fixture, "bound-local-thread");
      writeRequest(fixture.desktopInput, {
        id: 40,
        method: "codexhost/thread/inspect",
        params: { threadId: "remote-thread-without-local-account" },
      });
      await expect(fixture.collector.waitFor((message) => requestId(message, 40))).resolves.toEqual(
        {
          id: 40,
          result: { owner: "codex", locked: true, roleSnapshot: null },
        },
      );
      writeRequest(fixture.desktopInput, {
        id: 41,
        method: "codexhost/thread/inspect",
        params: { threadId: "bound-local-thread" },
      });
      await expect(fixture.collector.waitFor((message) => requestId(message, 41))).resolves.toEqual(
        {
          id: 41,
          result: { owner: "codex", locked: true, roleSnapshot: null },
        },
      );
      expect(officialWrite).not.toHaveBeenCalled();
    } finally {
      fixture.desktopInput.end();
      await fixture.running;
      rmSync(fixture.mappingStoreDirectory, { recursive: true, force: true });
    }
  });

  it("projects official Codex token Usage and account rate limits for inspection", async () => {
    const fixture = createFixture({ codexUsage: true });
    fixture.official.stdin.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (!line) continue;
        const message = JSON.parse(line) as JsonObject;
        if (message.method === "account/read") {
          fixture.official.stdout.write(
            `${JSON.stringify({
              id: message.id,
              result: {
                requiresOpenaiAuth: true,
                account: { type: "chatgpt", email: "a@example.com", accountId: "account-a" },
              },
            })}\n`,
          );
          continue;
        }
        if (message.method !== "account/rateLimits/read") continue;
        fixture.official.stdout.write(
          `${JSON.stringify({
            id: message.id,
            result: {
              rateLimits: {
                primary: { usedPercent: 3, windowDurationMins: 300, resetsAt: 1_800 },
                secondary: { usedPercent: 9, windowDurationMins: 10_080, resetsAt: 2_400 },
              },
              rateLimitsByLimitId: null,
            },
          })}\n`,
        );
      }
    });
    fixture.official.stdout.write(
      `${JSON.stringify({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: "official-thread",
          turnId: "official-turn",
          tokenUsage: {
            total: {
              totalTokens: 1_000,
              inputTokens: 800,
              cachedInputTokens: 600,
              cacheWriteInputTokens: 10,
              outputTokens: 200,
              reasoningOutputTokens: 50,
            },
            last: {
              totalTokens: 240,
              inputTokens: 200,
              cachedInputTokens: 150,
              cacheWriteInputTokens: 5,
              outputTokens: 40,
              reasoningOutputTokens: 10,
            },
            modelContextWindow: 2_000,
          },
        },
      })}\n`,
    );
    await fixture.collector.waitFor((message) => method(message, "thread/tokenUsage/updated"));

    writeRequest(fixture.desktopInput, {
      id: 44,
      method: "codexhost/thread/usage/inspect",
      params: { threadId: "official-thread" },
    });
    await expect(fixture.collector.waitFor((message) => requestId(message, 44))).resolves.toEqual({
      id: 44,
      result: {
        threadId: "official-thread",
        accountCreditsSupported: true,
        accountCredits: {
          usedPercent: 3,
          periodType: "five_hour",
          resetsAt: new Date(1_800 * 1_000).toISOString(),
          productUsage: [
            {
              product: "7-day window",
              periodType: "seven_day",
              usagePercent: 9,
              resetsAt: new Date(2_400 * 1_000).toISOString(),
            },
          ],
        },
        usage: {
          totalTokens: 1_000,
          inputTokens: 800,
          cachedInputTokens: 600,
          cacheWriteInputTokens: 10,
          outputTokens: 200,
          reasoningOutputTokens: 50,
          contextUsedTokens: 240,
          contextWindowTokens: 2_000,
          cacheHitRatePercent: 75,
          sessionCacheHitRatePercent: 75,
        },
      },
    });
    await stopFixture(fixture);
  });

  it("inspects current Account quota and treats other Account ids as unknown", async () => {
    const snapshot = () => ({
      version: 2 as const,
      currentAccountId: "account-a",
      phase: "ready" as const,
      revision: 1,
      accounts: [{ accountId: "account-a", label: "A", email: "a@example.com" }],
    });
    const accountControl: CodexAccountControl = {
      snapshot,
      currentAccountId: () => "account-a",
    };
    const fixture = createFixture({ accountControl });
    fixture.official.stdin.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (!line) continue;
        const message = JSON.parse(line) as JsonObject;
        if (message.method !== "account/rateLimits/read") continue;
        fixture.official.stdout.write(
          `${JSON.stringify({
            id: message.id,
            result: {
              rateLimits: {
                primary: { usedPercent: 12, windowDurationMins: 300 },
                secondary: { usedPercent: 34, windowDurationMins: 10_080 },
              },
            },
          })}\n`,
        );
      }
    });
    try {
      writeRequest(fixture.desktopInput, {
        id: 46,
        method: "codexhost/account/usage/inspect",
        params: { accountId: "account-b", refresh: true },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 46)),
      ).resolves.toMatchObject({
        id: 46,
        error: { code: -32086, message: "Unknown Codex Account" },
      });

      writeRequest(fixture.desktopInput, {
        id: 47,
        method: "codexhost/account/usage/inspect",
        params: { accountId: "account-a" },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 47)),
      ).resolves.toMatchObject({
        id: 47,
        result: {
          accountId: "account-a",
          freshness: "live",
          accountCredits: { usedPercent: 12, periodType: "five_hour" },
        },
      });
    } finally {
      await stopFixture(fixture);
    }
  });

  it("keeps cumulative Thread Usage independent from native Account changes", async () => {
    const fixture = createFixture({
      codexUsage: true,
      accountControl: {
        currentAccountId: () => null,
        snapshot: () => ({
          version: 2,
          currentAccountId: null,
          phase: "unavailable",
          revision: 0,
          accounts: [],
        }),
      },
    });
    fixture.official.stdin.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (!line) continue;
        const message = JSON.parse(line) as JsonObject;
        if (message.method !== "account/read") continue;
        fixture.official.stdout.write(
          `${JSON.stringify({
            id: message.id,
            result: {
              requiresOpenaiAuth: true,
              account: { type: "chatgpt", email: "a@example.com", accountId: "account-a" },
            },
          })}\n`,
        );
      }
    });
    fixture.official.stdout.write(
      `${JSON.stringify({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: "official-thread",
          turnId: "official-turn",
          tokenUsage: {
            total: { totalTokens: 100, inputTokens: 80, outputTokens: 20 },
            last: { totalTokens: 100, inputTokens: 80, outputTokens: 20 },
            modelContextWindow: 1_000,
          },
        },
      })}\n`,
    );
    await fixture.collector.waitFor((message) => method(message, "thread/tokenUsage/updated"));

    fixture.official.stdout.write(`${JSON.stringify({ method: "account/updated", params: {} })}\n`);
    await fixture.collector.waitFor((message) => method(message, "account/updated"));

    writeRequest(fixture.desktopInput, {
      id: 45,
      method: "codexhost/thread/usage/inspect",
      params: { threadId: "official-thread" },
    });
    await expect(fixture.collector.waitFor((message) => requestId(message, 45))).resolves.toEqual({
      id: 45,
      result: {
        threadId: "official-thread",
        accountCreditsSupported: true,
        usage: {
          totalTokens: 100,
          inputTokens: 80,
          outputTokens: 20,
          contextUsedTokens: 100,
          contextWindowTokens: 1_000,
        },
      },
    });
    await stopFixture(fixture);
  });

  it("lists persisted ownership without restoring external Sessions", async () => {
    const pi = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const claude = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
    const first = createFixture({
      externalAdapters: new Map([
        ["pi", pi],
        ["claude-code", claude],
      ]),
    });
    const piThreadId = await startExternalThread(first, "codexhost/pi-native", 1);
    const claudeThreadId = await startExternalThread(
      first,
      CLAUDE_CODE_NATIVE_TRANSPORT_MODEL_ID,
      2,
    );
    const directory = first.mappingStoreDirectory;
    await closeFixture(first);

    const restartedPi = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const restartedClaude = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
    const restarted = createFixture({
      externalAdapters: new Map([
        ["pi", restartedPi],
        ["claude-code", restartedClaude],
      ]),
      mappingStoreDirectory: directory,
    });
    const officialWrite = vi.fn();
    restarted.official.stdin.on("data", officialWrite);

    writeRequest(restarted.desktopInput, {
      id: 42,
      method: "codexhost/thread/ownership/list",
      params: { threadIds: ["official-thread", piThreadId, claudeThreadId] },
    });
    await expect(restarted.collector.waitFor((message) => requestId(message, 42))).resolves.toEqual(
      {
        id: 42,
        result: {
          threads: [
            { threadId: "official-thread", owner: "codex" },
            { threadId: piThreadId, owner: "external", harnessId: "pi" },
            { threadId: claudeThreadId, owner: "external", harnessId: "claude-code" },
          ],
        },
      },
    );
    expect(restartedPi.sessions).toHaveLength(0);
    expect(restartedClaude.sessions).toHaveLength(0);
    expect(officialWrite).not.toHaveBeenCalled();
    await stopFixture(restarted);
  });

  it("rejects invalid or unreadable ownership-list metadata locally", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "codexhost-host-test-"));
    const mappingStore = new FailingOwnershipMappingStore({ directory });
    const fixture = createFixture({ mappingStore, mappingStoreDirectory: directory });
    const officialWrite = vi.fn();
    fixture.official.stdin.on("data", officialWrite);

    writeRequest(fixture.desktopInput, {
      id: 43,
      method: "codexhost/thread/ownership/list",
      params: { threadIds: ["duplicate", "duplicate"] },
    });
    await expect(
      fixture.collector.waitFor((message) => requestId(message, 43)),
    ).resolves.toMatchObject({ error: { code: -32602 } });

    writeRequest(fixture.desktopInput, {
      id: 44,
      method: "codexhost/thread/ownership/list",
      params: { threadIds: ["unreadable-thread"] },
    });
    await expect(
      fixture.collector.waitFor((message) => requestId(message, 44)),
    ).resolves.toMatchObject({ error: { code: -32081 } });
    expect(fixture.adapter.sessions).toHaveLength(0);
    expect(officialWrite).not.toHaveBeenCalled();
    await stopFixture(fixture);
  });

  it("aggregates official and External Thread rows through an internal official request", async () => {
    const fixture = createFixture();
    const threadId = await startPiThread(fixture);
    const session = fixture.adapter.sessions[0];
    if (!session) throw new Error("Fake Pi Session was not opened");
    const snapshotReads = session.snapshotReads;
    const internalRequest = new Promise<JsonObject>((resolve) => {
      fixture.official.stdin.once("data", (chunk: Buffer) => {
        const request = JSON.parse(chunk.toString("utf8")) as JsonObject;
        resolve(request);
        fixture.official.stdout.write(
          `${JSON.stringify({
            id: request.id,
            result: {
              data: [{ id: "official-thread", createdAt: 1, updatedAt: 1, recencyAt: 1 }],
              nextCursor: null,
              backwardsCursor: "official-backwards",
            },
          })}\n`,
        );
      });
    });

    writeRequest(fixture.desktopInput, {
      id: 45,
      method: "thread/list",
      params: { limit: 10, sortKey: "created_at", sortDirection: "desc" },
    });
    await expect(internalRequest).resolves.toMatchObject({
      method: "thread/list",
      params: { cursor: null, limit: 10, sortKey: "created_at", sortDirection: "desc" },
    });
    const response = await fixture.collector.waitFor((message) => requestId(message, 45));
    const result = response.result as JsonObject;
    const data = result.data as JsonObject[];
    expect(data.map((thread) => thread.id)).toEqual([threadId, "official-thread"]);
    expect(data[0]).toMatchObject({
      status: { type: "idle" },
      turns: [],
      preview: "",
      isPinned: false,
    });
    expect(session.snapshotReads).toBe(snapshotReads);
    expect(
      fixture.collector.messages.filter(
        (message) => typeof message.id === "string" && message.id.startsWith("codexhost:official:"),
      ),
    ).toEqual([]);
    await stopFixture(fixture);
  });

  it("fails the complete aggregated list when Store or official listing fails", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "codexhost-host-test-"));
    const failingStore = new FailingListMappingStore({ directory });
    const storeFailure = createFixture({
      mappingStore: failingStore,
      mappingStoreDirectory: directory,
    });
    const officialWrite = vi.fn();
    storeFailure.official.stdin.on("data", officialWrite);
    writeRequest(storeFailure.desktopInput, { id: 46, method: "thread/list", params: {} });
    await expect(
      storeFailure.collector.waitFor((message) => requestId(message, 46)),
    ).resolves.toMatchObject({ error: { code: -32082 } });
    expect(officialWrite).not.toHaveBeenCalled();
    await stopFixture(storeFailure);

    const officialFailure = createFixture();
    officialFailure.official.stdin.once("data", (chunk: Buffer) => {
      const internal = JSON.parse(chunk.toString("utf8")) as JsonObject;
      officialFailure.official.stdout.write(
        `${JSON.stringify({ id: internal.id, error: { code: -32000, message: "official failed" } })}\n`,
      );
    });
    writeRequest(officialFailure.desktopInput, { id: 47, method: "thread/list", params: {} });
    await expect(
      officialFailure.collector.waitFor((message) => requestId(message, 47)),
    ).resolves.toEqual({ id: 47, error: { code: -32000, message: "official failed" } });
    await stopFixture(officialFailure);
  });

  it("lists an unloaded External Thread after restart without restoring its Adapter", async () => {
    const first = createFixture();
    const threadId = await startPiThread(first);
    const directory = first.mappingStoreDirectory;
    await closeFixture(first);

    const restartedAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const restarted = createFixture({
      externalAdapters: new Map([["pi", restartedAdapter]]),
      mappingStoreDirectory: directory,
    });
    restarted.official.stdin.once("data", (chunk: Buffer) => {
      const request = JSON.parse(chunk.toString("utf8")) as JsonObject;
      restarted.official.stdout.write(
        `${JSON.stringify({
          id: request.id,
          result: { data: [], nextCursor: null, backwardsCursor: null },
        })}\n`,
      );
    });
    writeRequest(restarted.desktopInput, {
      id: 46,
      method: "thread/list",
      params: { limit: 10 },
    });
    const response = await restarted.collector.waitFor((message) => requestId(message, 46));
    const result = response.result as JsonObject;
    expect(result.data).toEqual([
      expect.objectContaining({
        id: threadId,
        status: { type: "notLoaded" },
        canAcceptDirectInput: null,
        turns: [],
      }),
    ]);
    expect(restartedAdapter.sessions).toHaveLength(0);
    await stopFixture(restarted);
  });

  it("forwards a future official Thread list filter unchanged without External injection", async () => {
    const fixture = createFixture();
    const request = {
      id: 47,
      method: "thread/list",
      params: { limit: 3, futureOfficialFilter: { keep: true } },
    };
    const forwarded = new Promise<JsonObject>((resolve) => {
      fixture.official.stdin.once("data", (chunk: Buffer) => {
        const value = JSON.parse(chunk.toString("utf8")) as JsonObject;
        resolve(value);
        fixture.official.stdout.write(
          `${JSON.stringify({ id: 47, result: { data: [], nextCursor: null } })}\n`,
        );
      });
    });
    writeRequest(fixture.desktopInput, request);
    await expect(forwarded).resolves.toEqual(request);
    await expect(fixture.collector.waitFor((message) => requestId(message, 47))).resolves.toEqual({
      id: 47,
      result: { data: [], nextCursor: null },
    });
    expect(fixture.adapter.sessions).toHaveLength(0);
    await stopFixture(fixture);
  });

  it("archives and unarchives an active External Thread without closing its Session", async () => {
    const fixture = createFixture();
    const threadId = await startPiThread(fixture);
    const turnId = await startPiTurn(fixture, threadId, 48);
    const session = fixture.adapter.sessions[0];
    if (!session) throw new Error("Fake Pi Session was not opened");
    const close = vi.spyOn(session, "close");
    await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
    const before = await fixture.mappingStore.getThread(hostThreadIdSchema.parse(threadId));

    writeRequest(fixture.desktopInput, {
      id: 49,
      method: "thread/archive",
      params: { threadId },
    });
    await expect(fixture.collector.waitFor((message) => requestId(message, 49))).resolves.toEqual({
      id: 49,
      result: {},
    });
    await fixture.collector.waitFor((message) => method(message, "thread/archived"));
    await expect(
      fixture.mappingStore.getThread(hostThreadIdSchema.parse(threadId)),
    ).resolves.toMatchObject({ archived: true, nativeSessionRef: before?.nativeSessionRef });
    const archiveResponseIndex = fixture.collector.messages.findIndex(
      (message) => message.id === 49,
    );
    const archiveNotificationIndex = fixture.collector.messages.findIndex((message) =>
      method(message, "thread/archived"),
    );
    expect(archiveResponseIndex).toBeLessThan(archiveNotificationIndex);

    session.appendText("still running after archive");
    session.succeedTurn();
    await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
    expect(close).not.toHaveBeenCalled();

    writeRequest(fixture.desktopInput, {
      id: 50,
      method: "thread/unarchive",
      params: { threadId },
    });
    const unarchive = await fixture.collector.waitFor((message) => requestId(message, 50));
    expect(unarchive).toMatchObject({
      result: { thread: { id: threadId, status: { type: "idle" }, turns: [] } },
    });
    await fixture.collector.waitFor((message) => method(message, "thread/unarchived"));
    await expect(
      fixture.mappingStore.getThread(hostThreadIdSchema.parse(threadId)),
    ).resolves.toMatchObject({ archived: false, nativeSessionRef: before?.nativeSessionRef });
    const unarchiveResponseIndex = fixture.collector.messages.findIndex(
      (message) => message.id === 50,
    );
    const unarchiveNotificationIndex = fixture.collector.messages.findIndex((message) =>
      method(message, "thread/unarchived"),
    );
    expect(unarchiveResponseIndex).toBeLessThan(unarchiveNotificationIndex);
    expect(fixture.adapter.sessions).toHaveLength(1);
    await stopFixture(fixture);
  });

  it("does not emit an archive notification when persistence fails", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "codexhost-host-test-"));
    const mappingStore = new FailingArchiveMappingStore({ directory });
    const fixture = createFixture({ mappingStore, mappingStoreDirectory: directory });
    const threadId = await startPiThread(fixture);
    writeRequest(fixture.desktopInput, {
      id: 51,
      method: "thread/archive",
      params: { threadId },
    });
    await expect(
      fixture.collector.waitFor((message) => requestId(message, 51)),
    ).resolves.toMatchObject({ error: { code: -32081 } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fixture.collector.messages.some((message) => method(message, "thread/archived"))).toBe(
      false,
    );
    await expect(
      fixture.mappingStore.getThread(hostThreadIdSchema.parse(threadId)),
    ).resolves.toMatchObject({ archived: false });
    await stopFixture(fixture);
  });

  it("manages persisted External metadata even when its Harness is not registered", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "codexhost-host-test-"));
    const seed = new MappingStore({ directory });
    await seed.initialize();
    const threadId = hostThreadIdSchema.parse("unregistered-external");
    await seed.createProvisional({
      hostThreadId: threadId,
      createRequestId: "unregistered-create",
      harnessId: harnessIdSchema.parse("pi"),
      cwd: "/synthetic",
      transportModelId: "codexhost/pi-native",
      ephemeral: false,
      historyMode: "legacy",
    });
    await seed.commitReady({
      hostThreadId: threadId,
      nativeSessionRef: {
        harnessId: harnessIdSchema.parse("pi"),
        nativeSessionId: "unregistered-native",
        formatVersion: 1,
      },
    });
    await seed.close();

    const fixture = createFixture({
      externalAdapters: new Map(),
      mappingStoreDirectory: directory,
    });
    writeRequest(fixture.desktopInput, {
      id: 52,
      method: "thread/archive",
      params: { threadId },
    });
    await expect(fixture.collector.waitFor((message) => requestId(message, 52))).resolves.toEqual({
      id: 52,
      result: {},
    });
    await expect(fixture.mappingStore.getThread(threadId)).resolves.toMatchObject({
      archived: true,
    });
    await stopFixture(fixture);
  });

  it("forwards official Archive, Unarchive, and metadata updates unchanged", async () => {
    const fixture = createFixture();
    await bindOfficialThread(fixture, "official-thread");
    const officialRequests = new JsonLineCollector(fixture.official.stdin);
    const requests: JsonObject[] = [
      { id: 55, method: "thread/archive", params: { threadId: "official-thread" } },
      { id: 56, method: "thread/unarchive", params: { threadId: "official-thread" } },
      {
        id: 57,
        method: "thread/metadata/update",
        params: { threadId: "official-thread", isPinned: true },
      },
    ];
    for (const request of requests) {
      writeRequest(fixture.desktopInput, request);
      await expect(
        officialRequests.waitFor((message) => message.id === request.id),
      ).resolves.toEqual(request);
      const result = request.id === 55 ? {} : { thread: { id: "official-thread" } };
      fixture.official.stdout.write(`${JSON.stringify({ id: request.id, result })}\n`);
      await fixture.collector.waitFor((message) => message.id === request.id);
    }
    const notification = {
      method: "thread/archived",
      params: { threadId: "official-thread" },
    };
    fixture.official.stdout.write(`${JSON.stringify(notification)}\n`);
    await expect(
      fixture.collector.waitFor((message) => method(message, "thread/archived")),
    ).resolves.toEqual(notification);
    expect(fixture.adapter.sessions).toHaveLength(0);
    await stopFixture(fixture);
  });

  it("preserves the Desktop Thread persistence mode for an external Harness", async () => {
    const fixture = createFixture();
    writeRequest(fixture.desktopInput, {
      id: 1,
      method: "thread/start",
      params: {
        model: "codexhost/pi-native",
        cwd: "/synthetic",
        ephemeral: false,
        historyMode: "legacy",
      },
    });
    await expect(
      fixture.collector.waitFor((message) => requestId(message, 1)),
    ).resolves.toMatchObject({
      result: {
        thread: { ephemeral: false, historyMode: "legacy", source: "vscode" },
      },
    });
    await expect(
      fixture.collector.waitFor((message) => method(message, "thread/started")),
    ).resolves.toMatchObject({
      params: {
        thread: { ephemeral: false, historyMode: "legacy", source: "vscode" },
      },
    });

    writeRequest(fixture.desktopInput, {
      id: 2,
      method: "thread/start",
      params: {
        model: "codexhost/pi-native",
        cwd: "/synthetic",
        ephemeral: true,
        historyMode: "paginated",
      },
    });
    await expect(
      fixture.collector.waitFor((message) => requestId(message, 2)),
    ).resolves.toMatchObject({
      result: {
        thread: { ephemeral: true, historyMode: "paginated", source: "vscode" },
      },
    });
    await stopFixture(fixture);
  });

  it("pages external Turns and Items with paginated resume bootstrap", async () => {
    const fixture = createFixture();
    const officialWrite = vi.fn();
    fixture.official.stdin.on("data", officialWrite);
    writeRequest(fixture.desktopInput, {
      id: 10,
      method: "thread/start",
      params: {
        model: "codexhost/pi-native",
        cwd: "/synthetic",
        historyMode: "paginated",
      },
    });
    const started = await fixture.collector.waitFor((message) => requestId(message, 10));
    const threadId = ((started.result as JsonObject).thread as JsonObject).id;
    if (typeof threadId !== "string") throw new Error("Paginated Thread has no ID");
    const firstTurnId = await completePiTurn(fixture, threadId, 11);
    const secondTurnId = await completePiTurn(fixture, threadId, 12);
    const thirdTurnId = await completePiTurn(fixture, threadId, 13);
    const session = fixture.adapter.sessions[0];
    if (!session) throw new Error("Paginated Session was not opened");

    writeRequest(fixture.desktopInput, {
      id: 14,
      method: "thread/read",
      params: { threadId, includeTurns: true },
    });
    await expect(
      fixture.collector.waitFor((message) => requestId(message, 14)),
    ).resolves.toMatchObject({ error: { code: -32602 } });

    writeRequest(fixture.desktopInput, {
      id: 15,
      method: "thread/turns/list",
      params: { threadId, limit: 2, itemsView: "summary" },
    });
    const turnsPage = await fixture.collector.waitFor((message) => requestId(message, 15));
    expect(turnsPage).toMatchObject({
      result: {
        data: [
          {
            id: thirdTurnId,
            itemsView: "summary",
            items: [{ type: "userMessage" }, { type: "agentMessage" }],
          },
          {
            id: secondTurnId,
            itemsView: "summary",
            items: [{ type: "userMessage" }, { type: "agentMessage" }],
          },
        ],
        nextCursor: expect.any(String),
        backwardsCursor: expect.any(String),
      },
    });
    expect(session.snapshotReads).toBe(1);

    writeRequest(fixture.desktopInput, {
      id: 16,
      method: "thread/items/list",
      params: { threadId, turnId: thirdTurnId },
    });
    await expect(
      fixture.collector.waitFor((message) => requestId(message, 16)),
    ).resolves.toMatchObject({
      result: {
        data: [
          { turnId: thirdTurnId, item: { type: "userMessage" } },
          { turnId: thirdTurnId, item: { type: "agentMessage" } },
        ],
      },
    });
    expect(session.snapshotReads).toBe(1);

    writeRequest(fixture.desktopInput, {
      id: 17,
      method: "thread/resume",
      params: {
        threadId,
        excludeTurns: true,
        initialTurnsPage: { limit: 1, itemsView: "summary" },
      },
    });
    const resumed = await fixture.collector.waitFor((message) => requestId(message, 17));
    expect(resumed).toMatchObject({
      result: {
        thread: { id: threadId, turns: [] },
        initialTurnsPage: { data: [{ id: thirdTurnId }] },
        turnsBackwardsCursor: expect.any(String),
        itemsBackwardsCursor: expect.any(String),
      },
    });
    expect(session.snapshotReads).toBe(2);

    const itemsBackwardsCursor = (resumed.result as JsonObject).itemsBackwardsCursor;
    if (typeof itemsBackwardsCursor !== "string") {
      throw new Error("Paginated resume did not return an Item head cursor");
    }
    writeRequest(fixture.desktopInput, {
      id: 18,
      method: "thread/items/list",
      params: {
        threadId,
        turnId: firstTurnId,
        cursor: itemsBackwardsCursor,
      },
    });
    await expect(
      fixture.collector.waitFor((message) => requestId(message, 18)),
    ).resolves.toMatchObject({
      result: { data: [], nextCursor: null, backwardsCursor: null },
    });

    expect(officialWrite).not.toHaveBeenCalled();
    await stopFixture(fixture);
  });

  it("resolves an official Item anchor on the first history request after a Turn completes", async () => {
    const fixture = createFixture();
    try {
      const threadId = await startExternalThread(fixture, "codexhost/pi-native", 1, {
        historyMode: "paginated",
      });
      const turnId = await completePiTurn(fixture, threadId, 2);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Pi Session was not opened");
      const snapshot = session.persistedSnapshot();
      const turn = snapshot.turns[0];
      if (!turn) throw new Error("Fake Pi Session did not persist the Turn");
      // This Item exists in native history but was not streamed to the Host.
      const itemId = hostItemIdSchema.parse("native-history-anchor");
      turn.items.push({
        item: { type: "agentMessage", itemId, text: "native follow-up" },
        outcome: { status: "succeeded" },
      });
      vi.spyOn(session, "readSnapshot").mockResolvedValue({ ok: true, value: snapshot });

      writeRequest(fixture.desktopInput, {
        id: 3,
        method: "thread/items/list",
        params: { threadId, turnId, sortDirection: "desc", cursor: { type: "item", itemId } },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 3)),
      ).resolves.toMatchObject({
        result: {
          data: [
            { turnId, item: { type: "agentMessage", text: "answer 2" } },
            { turnId, item: { type: "userMessage" } },
          ],
          nextCursor: null,
        },
      });
    } finally {
      await stopFixture(fixture);
    }
  });

  it("selects an existing Pi Thread Model from ordered Session state", async () => {
    const fixture = createFixture();
    const officialWrite = vi.fn();
    fixture.official.stdin.on("data", officialWrite);
    const threadId = await startPiThread(fixture);
    const model = fixture.adapter.catalog.models[1]?.ref;
    if (!model) throw new Error("Fake catalog has no secondary Model");

    writeRequest(fixture.desktopInput, {
      id: 31,
      method: "codexhost/thread/model/select",
      params: jsonObjectSchema.parse({ threadId, model }),
    });
    await expect(
      fixture.collector.waitFor((message) => requestId(message, 31)),
    ).resolves.toMatchObject({
      id: 31,
      result: {
        effectiveModel: model,
        effectiveThinkingOptionId: "off",
        availableThinkingOptions: [
          { id: "off", label: "Off" },
          { id: "low", label: "Low" },
        ],
      },
    });
    expect(fixture.adapter.sessions[0]?.state.effectiveModel).toEqual(model);
    expect(officialWrite).not.toHaveBeenCalled();
    await stopFixture(fixture);
  });
});
