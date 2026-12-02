import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { HarnessPreferencesStore } from "@codexhost/harness-plugin-files";
import { MappingStore } from "@codexhost/mapping-store";
import type { JsonObject } from "@codexhost/protocol-core";
import {
  harnessModelRefSchema,
  harnessPreferencePatchSchema,
  harnessThinkingOptionIdSchema,
  ROLES_SAVE_METHOD,
} from "@codexhost/shared-contracts";
import { AppServerHost } from "../src/app-server-host.js";
import { OfficialRuntimeScope } from "../src/codex-runtime/official-runtime-scope.js";
import { runDelegationCli } from "../src/delegation-cli.js";
import { routeDelegationRequest } from "../src/delegation-control-server.js";
import type { DelegationControlRegistration } from "../src/delegation-types.js";
import type { OfficialAppServerExit } from "../src/official-app-server-connection.js";
import { JsonLineCollector } from "./app-server-host-fixture.js";

it("supports native and saved defaults for headless Codex delegations and exports their Threads", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "headless-delegation-"));
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const closed = Promise.withResolvers<OfficialAppServerExit>();
  const registration = Promise.withResolvers<DelegationControlRegistration>();
  const requests = new JsonLineCollector(stdin);
  const methods: string[] = [];
  let initialized = false;
  const turns = [
    {
      id: "native-turn",
      status: "inProgress",
      items: [
        { type: "reasoning", summary: ["native reasoning"] },
        { type: "commandExecution", command: "ls", aggregatedOutput: "native tool output" },
      ],
    },
  ];
  const threadReads: unknown[] = [];
  const threadStarts: unknown[] = [];
  const turnStarts: unknown[] = [];
  stdin.on("data", () => {
    for (const request of requests.messages.splice(0)) {
      methods.push(String(request.method));
      if (request.id === undefined) continue;
      let response: JsonObject;
      if (request.method === "initialize") {
        initialized = true;
        response = { result: { userAgent: "fixture" } };
      } else if (!initialized) {
        response = { error: { code: -32002, message: "Not initialized" } };
      } else if (request.method === "model/list") {
        response = {
          result: {
            data: [
              {
                model: "native-default",
                isDefault: true,
                supportedReasoningEfforts: [{ reasoningEffort: "low" }],
              },
              {
                model: "delegated",
                serviceTiers: [{ id: "priority" }, { id: "ultrafast" }],
                supportedReasoningEfforts: [{ reasoningEffort: "high" }],
              },
            ],
          },
        };
      } else if (request.method === "thread/start") {
        const id = threadStarts.length ? `native-child-${threadStarts.length}` : "native-child";
        threadStarts.push(request.params);
        const { model, serviceTier } = request.params as JsonObject;
        response = {
          result: {
            thread: { id },
            ...(typeof model === "string" ? { model, serviceTier: serviceTier ?? null } : {}),
          },
        };
      } else if (request.method === "thread/read") {
        threadReads.push(request.params);
        response = {
          result: {
            thread: {
              id: "native-child",
              cwd: directory,
              title: "Native",
              status: { type: "active" },
              turns,
            },
          },
        };
      } else if (request.method === "turn/start") {
        turnStarts.push(request.params);
        response = { result: { turn: { id: "native-turn" } } };
      } else {
        response = { result: {} };
      }
      stdout.write(`${JSON.stringify({ id: request.id, ...response })}\n`);
    }
  });
  const connection = {
    stdin,
    stdout,
    stderr,
    closed: closed.promise,
    close() {
      stdout.end();
      closed.resolve({ code: 0, signal: null });
    },
  };
  const scope = new OfficialRuntimeScope({
    permanentHome: directory,
    diagnosticOutput: stderr,
    createBackend: () => ({
      closed: closed.promise,
      start: async () => {},
      connect: async () => connection,
      stop: async () => connection.close(),
    }),
  });
  await scope.start();
  const mappingStore = new MappingStore({ directory });
  await mappingStore.initialize();
  const host = new AppServerHost({
    externalOnly: true,
    stockCodexPath: "/unused",
    arguments: [],
    desktopInput: new PassThrough(),
    desktopOutput: new PassThrough(),
    diagnosticOutput: new PassThrough(),
    environment: { CODEXHOST_DATA_DIR: directory },
    mappingStore,
    officialRuntimeScope: scope,
    externalAdapters: new Map(),
    onDelegationApi: (api) => {
      registration.resolve(api);
      return undefined;
    },
  });
  const running = host.run();
  const preferences = new HarnessPreferencesStore(directory);
  const save = (configuration: unknown) =>
    preferences.patch(
      harnessPreferencePatchSchema.parse({
        operations: [{ kind: "delegation", harnessId: "codex", configuration }],
      }),
    );
  const input = {
    harnessId: "codex",
    task: "inspect workspace",
    cwd: directory,
    parentThreadId: "client:grokbot-user",
  };
  try {
    const api = await registration.promise;
    await expect(api.start({ ...input, requestId: "headless-first" })).resolves.toMatchObject({
      threadId: "native-child",
      turnId: "native-turn",
      status: "running",
    });
    const exported = await api.exportThread?.({ threadId: "native-child" });
    expect(exported).toMatchObject({
      threadId: "native-child",
      harnessId: "codex",
      turns: 1,
      complete: false,
    });
    if (!exported) throw new Error("Export unavailable");
    const document = JSON.parse(readFileSync(exported.path, "utf8"));
    expect(document.thread).toMatchObject({
      id: "native-child",
      harnessId: "codex",
      cwd: directory,
      title: "Native",
    });
    expect(document.turns).toEqual(turns);
    expect(threadReads).toContainEqual({ threadId: "native-child", includeTurns: true });
    expect(methods.indexOf("initialize")).toBeLessThan(methods.indexOf("thread/start"));
    expect(methods.filter((method) => method === "initialize")).toHaveLength(1);
    expect(threadStarts[0]).not.toHaveProperty("model");
    expect(turnStarts[0]).not.toHaveProperty("effort");

    const canonicalModel = { id: "delegated" };
    const delegatedInput = { ...input, requestId: "headless-saved" };
    await save({ model: { id: "codex-model-v1.ZGVsZWdhdGVk" }, thinkingOptionId: "high" });
    const delegated = await api.start(delegatedInput);
    expect(delegated.configuration?.requested).toEqual({
      model: canonicalModel,
      thinkingOptionId: "high",
    });
    expect(threadStarts.at(-1)).toMatchObject({ model: "delegated", serviceTier: null });
    expect(turnStarts.at(-1)).toMatchObject({
      threadId: delegated.threadId,
      model: "delegated",
      effort: "high",
    });

    const sameModel = await api.start({
      ...input,
      requestId: "headless-same-model",
      model: harnessModelRefSchema.parse({ id: "delegated" }),
    });
    expect(turnStarts.at(-1)).toMatchObject({ threadId: sameModel.threadId, effort: "high" });
    const differentModel = await api.start({
      ...input,
      requestId: "headless-different-model",
      model: harnessModelRefSchema.parse({ id: "native-default" }),
    });
    expect(turnStarts.at(-1)).toMatchObject({
      threadId: differentModel.threadId,
      model: "native-default",
    });
    expect(turnStarts.at(-1)).not.toHaveProperty("effort");

    const cli = async (...arguments_: string[]) => {
      const output = new PassThrough();
      const diagnosticOutput = new PassThrough();
      const exit = await runDelegationCli({
        arguments: arguments_,
        output,
        diagnosticOutput,
        environment: {
          CODEXHOST_RUNTIME_ENDPOINT: "http://127.0.0.1:4321",
          CODEXHOST_RUNTIME_TOKEN: "test",
          CODEXHOST_THREAD_ID: input.parentThreadId,
        },
        fetchImpl: async (url, init) =>
          Response.json(
            await routeDelegationRequest(
              { api },
              new URL(String(url)).pathname,
              JSON.parse(String(init?.body)),
            ),
          ),
      });
      expect(exit, diagnosticOutput.read()?.toString()).toBe(0);
      return String(output.read());
    };
    const discovered = JSON.parse(await cli("harness", "inspect", "codex"));
    expect(discovered.inspection.catalog.models).toEqual([
      expect.objectContaining({ ref: { id: "native-default" } }),
      expect.objectContaining({ ref: { id: "delegated" }, fastModel: { id: "delegated~fast" } }),
      expect.objectContaining({ ref: { id: "delegated~ultrafast" } }),
    ]);
    const compact = JSON.parse(await cli("harness", "inspect", "codex", "--format", "compact"));
    const fast = compact.models.find(
      (model: { label: string }) => model.label === "delegated (Fast)",
    );
    const args = ["delegate", "start", "--harness", "codex", "--task", "fast", "--cwd", directory];
    expect(
      await cli(...args, "--model", fast.id, "--request-id", "fast", "--format", "text"),
    ).toContain("model: delegated~fast\n");
    expect(threadStarts.at(-1)).toMatchObject({ model: "delegated", serviceTier: "priority" });
    const count = threadStarts.length;
    const retry = { ...input, task: "fast", requestId: "fast" };
    const native = await api.start({
      ...retry,
      model: harnessModelRefSchema.parse({ id: "delegated", serviceTier: "priority" }),
    });
    await expect(
      api.start({
        ...retry,
        model: harnessModelRefSchema.parse({ id: "codex-fast-model-v1.ZGVsZWdhdGVk" }),
      }),
    ).resolves.toMatchObject({
      delegationId: native.delegationId,
      threadId: native.threadId,
    });
    await expect(
      api.start({
        ...retry,
        model: harnessModelRefSchema.parse({ id: "delegated", serviceTier: "ultrafast" }),
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(threadStarts).toHaveLength(count);
    await cli(...args, "--model", discovered.inspection.catalog.models[2].ref.id);
    expect(threadStarts.at(-1)).toMatchObject({ model: "delegated", serviceTier: "ultrafast" });

    await save({ model: { id: "retired" }, thinkingOptionId: "low" });
    await expect(api.start(delegatedInput)).resolves.toMatchObject({
      delegationId: delegated.delegationId,
      threadId: delegated.threadId,
    });
    const fallback = await api.start({ ...input, requestId: "headless-stale" });
    expect(threadStarts.at(-1)).not.toHaveProperty("model");
    expect(turnStarts.at(-1)).toMatchObject({ threadId: fallback.threadId });
    expect(turnStarts.at(-1)).not.toHaveProperty("effort");
    await expect(
      api.start({ ...input, model: harnessModelRefSchema.parse({ id: "retired" }) }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      api.start({ ...input, thinkingOptionId: harnessThinkingOptionIdSchema.parse("high") }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

    const role = {
      slug: "reviewer",
      name: "Reviewer",
      avatar: "builtin:reviewer-otter",
      accentColor: "sage",
      description: "Check the evidence",
      harnessId: "codex",
      instructions: "# Review\n\nVerify claims.",
    };
    expect(await host.handleClientRequest(ROLES_SAVE_METHOD, role)).toMatchObject({
      result: { role },
    });
    const { harnessId: _harness, ...roleInput } = input;
    const roleChild = await api.start({ ...roleInput, roleSlug: role.slug });
    const developerInstructions = `<codexhost_role slug="reviewer" name="Reviewer">\n${role.instructions}\n</codexhost_role>`;
    expect(threadStarts.at(-1)).toMatchObject({ developerInstructions });
    expect(turnStarts.at(-1)).toMatchObject({
      threadId: roleChild.threadId,
      input: [{ type: "text", text: input.task }],
    });
    expect(await mappingStore.getOfficialRoleSnapshot(roleChild.threadId)).toMatchObject({
      slug: role.slug,
      avatar: role.avatar,
    });
    const standalone = await host.handleClientRequest("thread/start", {
      roleSlug: role.slug,
      cwd: directory,
    });
    expect(standalone).toMatchObject({
      result: { thread: { roleSnapshot: { slug: role.slug, avatar: role.avatar } } },
    });
    expect(threadStarts.at(-1)).toMatchObject({ developerInstructions });
  } finally {
    await preferences.close();
    host.close();
    await running;
    await scope.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("shares native question claims across a Desktop-owned API and the Web service", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "shared-native-questions-"));
  const backendExit = Promise.withResolvers<OfficialAppServerExit>();
  const connections: Array<{ stdout: PassThrough; close(): void }> = [];
  const deliveries: JsonObject[] = [];
  const threadId = "native-thread";
  const turnId = "native-turn";
  const questionId = JSON.stringify(["request_user_input_async", "question", 0]);
  const turns = [
    {
      id: turnId,
      status: "inProgress",
      items: [
        {
          id: "question",
          type: "agentMessage",
          delivery: "async",
          text: "",
          questions: [{ title: "Continue?", options: ["Continue", "Stop"] }],
        },
      ],
    },
  ];
  const thread = {
    id: threadId,
    cwd: directory,
    modelProvider: "openai",
    createdAt: 1,
    updatedAt: 1,
    status: { type: "active" },
    turns,
  };
  let announced = false;
  const scope = new OfficialRuntimeScope({
    permanentHome: directory,
    diagnosticOutput: new PassThrough(),
    createBackend: () => ({
      closed: backendExit.promise,
      start: async () => {},
      connect: async () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const exit = Promise.withResolvers<OfficialAppServerExit>();
        const requests = new JsonLineCollector(stdin);
        const connectionIndex = connections.length;
        const connection = {
          stdin,
          stdout,
          stderr,
          closed: exit.promise,
          close() {
            if (!stdout.writableEnded) stdout.end();
            exit.resolve({ code: 0, signal: null });
          },
        };
        connections.push(connection);
        stdin.on("data", () => {
          for (const request of requests.messages.splice(0)) {
            if (request.id === undefined) continue;
            if (request.method === "thread/read" && connectionIndex === 0 && !announced) {
              announced = true;
              stdout.write(
                `${JSON.stringify({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } })}\n`,
              );
            }
            let result: JsonObject = {};
            if (request.method === "thread/read" || request.method === "thread/resume")
              result = { thread };
            else if (request.method === "thread/turns/list")
              result = { data: turns, nextCursor: null };
            else if (request.method === "thread/queue/list")
              result = { data: [], nextCursor: null };
            else if (request.method === "turn/steer") {
              deliveries.push(request);
              result = { turnId };
            }
            stdout.write(`${JSON.stringify({ id: request.id, result })}\n`);
          }
        });
        return connection;
      },
      stop: async () => {
        for (const connection of connections) connection.close();
        backendExit.resolve({ code: 0, signal: null });
      },
    }),
  });
  await scope.start();
  const mappingStore = new MappingStore({ directory });
  await mappingStore.initialize();
  const registration = Promise.withResolvers<DelegationControlRegistration>();
  const sharedRegistration = Promise.withResolvers<DelegationControlRegistration>();
  const common = {
    stockCodexPath: "/unused",
    arguments: [],
    environment: { HOME: directory, CODEX_HOME: directory, CODEXHOST_DATA_DIR: directory },
    mappingStore,
    closeMappingStoreOnExit: false,
    officialRuntimeScope: scope,
    externalAdapters: new Map(),
    diagnosticOutput: new PassThrough(),
  };
  const web = new AppServerHost({
    ...common,
    externalOnly: true,
    desktopInput: new PassThrough(),
    desktopOutput: new PassThrough(),
    onDelegationApi: (api) => {
      sharedRegistration.resolve(api);
      return undefined;
    },
  });
  const webRunning = web.run();
  const shared = await sharedRegistration.promise;
  const desktop = new AppServerHost({
    ...common,
    sharedDelegation: shared,
    desktopInput: new PassThrough(),
    desktopOutput: new PassThrough(),
    onDelegationApi: (api) => {
      registration.resolve(api);
      return undefined;
    },
  });
  const desktopRunning = desktop.run();
  const complete = () => {
    for (const connection of connections)
      if (!connection.stdout.writableEnded)
        connection.stdout.write(
          `${JSON.stringify({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } })}\n`,
        );
  };
  try {
    const api = await registration.promise;
    const pending = (await api.read({ threadId, view: "result" })).pendingQuestions?.[0];
    const snapshot = await web.clientSnapshot(threadId);
    const card = snapshot.interactions[0];
    if (!pending || !card) throw new Error("Missing native question");
    expect(await api.ownsThread(threadId)).toBe(true);
    expect(await shared.ownsThread(threadId)).toBe(false);
    expect(pending.interactionId).not.toBe(card.requestId);
    const answers = await Promise.allSettled([
      api.answer({
        threadId,
        interactionId: pending.interactionId,
        result: { answer: "Continue" },
      }),
      web.respondClient({
        epoch: web.clientEvents.epoch,
        threadId,
        requestId: card.requestId,
        result: { answers: { [questionId]: { answers: ["Stop"] } } },
      }),
    ]);
    expect(answers.some((answer) => answer.status === "fulfilled")).toBe(true);
    expect(deliveries).toHaveLength(1);
    complete();
    desktop.close();
    await desktopRunning;
    expect((await web.clientSnapshot(threadId)).interactions).toEqual([]);
  } finally {
    complete();
    desktop.close();
    web.close();
    await Promise.all([desktopRunning, webRunning]);
    await scope.close();
    await mappingStore.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("unsubscribes a delegated official Thread after its Turn completes", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "headless-unsubscribe-"));
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const closed = Promise.withResolvers<OfficialAppServerExit>();
  const registration = Promise.withResolvers<DelegationControlRegistration>();
  const requests = new JsonLineCollector(stdin);
  const methods: string[] = [];
  let initialized = false;
  let turnStarts = 0;
  stdin.on("data", () => {
    for (const request of requests.messages.splice(0)) {
      methods.push(String(request.method));
      if (request.id === undefined) continue;
      let response: JsonObject;
      if (request.method === "initialize") {
        initialized = true;
        response = { result: { userAgent: "fixture" } };
      } else if (!initialized) {
        response = { error: { code: -32002, message: "Not initialized" } };
      } else if (request.method === "thread/start") {
        response = { result: { thread: { id: "native-child" } } };
      } else if (request.method === "thread/read" || request.method === "thread/resume") {
        response = {
          result: {
            thread: {
              id: "native-child",
              cwd: directory,
              status: { type: "idle" },
              turns: [{ id: "native-turn-0", status: "completed", items: [] }],
            },
          },
        };
      } else if (request.method === "turn/start") {
        response = { result: { turn: { id: `native-turn-${++turnStarts}` } } };
      } else {
        response = { result: {} };
      }
      stdout.write(`${JSON.stringify({ id: request.id, ...response })}\n`);
    }
  });
  const connection = {
    stdin,
    stdout,
    stderr,
    closed: closed.promise,
    close() {
      stdout.end();
      closed.resolve({ code: 0, signal: null });
    },
  };
  const scope = new OfficialRuntimeScope({
    permanentHome: directory,
    diagnosticOutput: stderr,
    createBackend: () => ({
      closed: closed.promise,
      start: async () => {},
      connect: async () => connection,
      stop: async () => connection.close(),
    }),
  });
  await scope.start();
  const mappingStore = new MappingStore({ directory });
  await mappingStore.initialize();
  const host = new AppServerHost({
    externalOnly: true,
    stockCodexPath: "/unused",
    arguments: [],
    desktopInput: new PassThrough(),
    desktopOutput: new PassThrough(),
    diagnosticOutput: new PassThrough(),
    environment: { CODEXHOST_DATA_DIR: directory },
    mappingStore,
    officialRuntimeScope: scope,
    externalAdapters: new Map(),
    onDelegationApi: (api) => {
      registration.resolve(api);
      return undefined;
    },
  });
  const running = host.run();
  try {
    const api = await registration.promise;
    const started = await api.start({
      harnessId: "codex",
      task: "finish quickly",
      cwd: directory,
      parentThreadId: "client:grokbot-user",
      requestId: "headless-unsubscribe",
    });
    expect(started).toMatchObject({ threadId: "native-child", turnId: "native-turn-1" });
    expect(methods).not.toContain("thread/unsubscribe");
    stdout.write(
      `${JSON.stringify({
        method: "turn/completed",
        params: { threadId: "native-child", turn: { id: "native-turn-1", status: "completed" } },
      })}\n`,
    );
    await vi.waitFor(() => expect(methods).toContain("thread/unsubscribe"));
    expect(methods.at(-1)).toBe("thread/unsubscribe");
    // A follow-up send re-subscribes the Thread before starting the next Turn.
    await api.send({ threadId: "native-child", message: "again" });
    expect(methods).toContain("thread/resume");
  } finally {
    host.close();
    await running;
    await scope.close();
    await mappingStore.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
