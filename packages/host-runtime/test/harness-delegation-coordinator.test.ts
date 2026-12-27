import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import type { HarnessAdapter, HarnessSessionState } from "@codexhost/harness-adapter";
import { FakeHarnessAdapter, FakeHarnessSession } from "@codexhost/harness-adapter/testing";
import { HarnessPreferencesStore } from "@codexhost/harness-plugin-files";
import { MappingStore } from "@codexhost/mapping-store";
import {
  CodexTurnProjector,
  decodeExternalTransportSelection,
  type ExternalHarnessId,
} from "@codexhost/protocol-core";
import {
  harnessIdSchema,
  harnessModelCatalogSchema,
  harnessModelRefSchema,
  harnessPermissionModeCatalogSchema,
  harnessPermissionModeIdSchema,
  harnessPreferencePatchSchema,
  harnessThinkingOptionIdSchema,
  hostThreadIdSchema,
  hostItemIdSchema,
  hostTurnIdSchema,
} from "@codexhost/shared-contracts";
import { describe, expect, it, vi } from "vitest";

import { boundDelegationToken } from "../src/bearer-token.js";
import { runDelegationCli } from "../src/delegation-cli.js";
import { startDelegationControlServer } from "../src/delegation-control-server.js";
import {
  DEFAULT_NATIVE_REF_TIMEOUT_MS,
  HarnessDelegationCoordinator,
} from "../src/harness-delegation-coordinator.js";
import type { DelegationPendingQuestion, DelegationStartInput } from "../src/delegation-types.js";
import { ExternalThreadRepository } from "../src/external-thread-repository.js";
import { ExternalThreadRuntime, type ExternalThread } from "../src/external-thread-runtime.js";

async function fixture(
  adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi")),
  officialThreadCwd: (
    threadId: string,
  ) => Promise<string | undefined | { cwd?: string; title?: string }> = async () => undefined,
  environment: NodeJS.ProcessEnv = {},
  externalThreadBusy: (thread: ExternalThread) => boolean = (thread) => thread.running,
  externalQueueWaiting: (thread: ExternalThread) => boolean = () => false,
  externalThreadActive?: (thread: ExternalThread) => boolean,
  activeOfficialThreads?: () => string[],
) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-delegation-coordinator-"));
  const store = new MappingStore({ directory });
  const preferences = new HarnessPreferencesStore(directory);
  await store.initialize();
  const repository = new ExternalThreadRepository(store);
  const adapters = new Map<ExternalHarnessId, HarnessAdapter>([
    [adapter.harnessId as ExternalHarnessId, adapter],
  ]);
  const registered: ReturnType<ExternalThreadRuntime["register"]>[] = [];
  const notifications: unknown[] = [];
  const treeChanged = vi.fn<(threadId: string) => void>();
  const delivered: string[] = [];
  const pending: DelegationPendingQuestion[] = [];
  const activeOfficial = new Set<string>();
  const runtime = new ExternalThreadRuntime({
    adapters,
    environment,
    repository,
    consumeOutputs: async () => undefined,
    diagnose: () => undefined,
  });
  const coordinator = new HarnessDelegationCoordinator({
    adapters,
    environment,
    externalRuntime: runtime,
    repository,
    registerExternalThread: (input) => {
      const thread = runtime.register(input);
      registered.push(thread);
      return thread;
    },
    startExternalTurn: async (thread, text, turnId) => {
      delivered.push(text);
      thread.running = true;
      thread.activeTurnId = hostTurnIdSchema.parse(turnId);
      const result = await thread.session.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse(turnId),
        input: [{ type: "text", text }],
      });
      if (!result.ok) throw new Error(result.error.message);
    },
    steerExternalTurn: async () => {
      throw new Error("Steering belongs to the Host integration fixture");
    },
    notifyThreadStarted: async (thread) => {
      notifications.push(thread);
    },
    notifyTreeChanged: treeChanged,
    readDelegationDefault: async (harnessId) =>
      (await preferences.get()).values.delegation?.byHarness[harnessId],
    inspectOfficial: vi.fn(),
    readOfficial: vi.fn(),
    sendOfficial: vi.fn(),
    cancelOfficial: vi.fn(),
    startOfficial: vi.fn(),
    listOfficial: vi.fn(async () => ({ threads: [], nextCursor: null })),
    officialThreadMetadata: async (threadId) => {
      const metadata = await officialThreadCwd(threadId);
      return typeof metadata === "string" ? { cwd: metadata } : (metadata ?? {});
    },
    activeOfficialParents: () => [...activeOfficial],
    ...(activeOfficialThreads ? { activeOfficialThreads } : {}),
    externalThreadBusy,
    externalQueueWaiting,
    ...(externalThreadActive ? { externalThreadActive } : {}),
    pendingQuestions: () => [...pending],
  });
  return {
    activeOfficial,
    adapter,
    coordinator,
    directory,
    delivered,
    notifications,
    treeChanged,
    pending,
    registered,
    repository,
    runtime,
    store,
    setDelegationDefault: (configuration: unknown) =>
      preferences.patch(
        harnessPreferencePatchSchema.parse({
          operations: [{ kind: "delegation", harnessId: adapter.harnessId, configuration }],
        }),
      ),
    close: async () => {
      runtime.clear();
      await preferences.close();
      await repository.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

class RecordingAdapter extends FakeHarnessAdapter {
  readonly openInputs: Parameters<FakeHarnessAdapter["open"]>[0][] = [];

  override async open(input: Parameters<FakeHarnessAdapter["open"]>[0]) {
    this.openInputs.push(input);
    return super.open(input);
  }
}

class FailingTurnAdapter extends FakeHarnessAdapter {
  override async open(input: Parameters<FakeHarnessAdapter["open"]>[0]) {
    const opened = await super.open(input);
    if (opened.ok) {
      const session = opened.value as FakeHarnessSession;
      session.rejectNextTurn({
        code: "nativeFailure",
        message: "synthetic initial delivery failure",
        retryable: false,
      });
    }
    return opened;
  }
}

describe("HarnessDelegationCoordinator", () => {
  it("invalidates the tree only after the external delegation record write completes", async () => {
    const value = await fixture();
    const written = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const create = value.repository.createDelegation.bind(value.repository);
    vi.spyOn(value.repository, "createDelegation").mockImplementation(async (input) => {
      const record = await create(input);
      written.resolve(undefined);
      await release.promise;
      return record;
    });
    try {
      const starting = value.coordinator.start({
        harnessId: "pi",
        parentThreadId: "parent",
        cwd: "/synthetic",
        task: "Create child",
      });
      await written.promise;
      expect(value.treeChanged).not.toHaveBeenCalled();
      release.resolve(undefined);
      const result = await starting;
      expect(value.treeChanged).toHaveBeenCalledExactlyOnceWith(result.threadId);
      expect(
        await value.repository.getDelegationByChild(hostThreadIdSchema.parse(result.threadId)),
      ).toMatchObject({ parentHostThreadId: "parent" });
      expect(value.notifications).toHaveLength(1);
    } finally {
      release.resolve(undefined);
      await value.close();
    }
  });
  it("carries the display name through the real CLI HTTP endpoint and persists it separately from the task", async () => {
    const value = await fixture(undefined, async () => ({ title: "Main project" }));
    const server = await startDelegationControlServer({
      token: "test-token",
      api: Object.assign(value.coordinator, {
        // AppServerHost wires Questions separately; this fixture only creates Threads.
        answer: async () => {
          throw new Error("No Question responder in this fixture");
        },
      }),
    });
    try {
      const output = new PassThrough();
      const chunks: Buffer[] = [];
      output.on("data", (chunk: Buffer) => chunks.push(chunk));
      expect(
        await runDelegationCli({
          arguments: [
            "delegate",
            "start",
            "--harness",
            "pi",
            "--task-name",
            "Protocol review",
            "--task",
            "Full instructions\nwith details",
            "--parent-thread",
            "parent-thread",
          ],
          environment: {
            CODEXHOST_RUNTIME_ENDPOINT: server.endpoint,
            CODEXHOST_RUNTIME_TOKEN: "test-token",
          },
          output,
        }),
      ).toBe(0);
      const result = JSON.parse(Buffer.concat(chunks).toString()) as {
        threadId: string;
        title: string;
      };
      expect(result.title).toBe("Protocol review");
      expect(await value.repository.find(result.threadId)).toMatchObject({
        title: "Protocol review",
      });
      expect(value.delivered).toEqual(["Full instructions\nwith details"]);
      expect(value.notifications[0]).toMatchObject({ name: "Protocol review" });
    } finally {
      await server.close();
      await value.close();
    }
  });

  it("saves only the subtask name without changing task delivery or retry identity", async () => {
    const value = await fixture();
    try {
      const parent = await value.repository.createProvisional({
        hostThreadId: hostThreadIdSchema.parse("named-parent"),
        createRequestId: "named-parent",
        harnessId: harnessIdSchema.parse("pi"),
        cwd: "/synthetic",
        title: "Project review",
        transportModelId: "codexhost/pi-native",
        ephemeral: false,
        historyMode: "paginated",
      });
      const input = {
        harnessId: "pi" as const,
        task: "Full task instructions\nKeep all details",
        taskName: "Protocol review",
        parentThreadId: parent.hostThreadId,
        requestId: "named-child",
      };
      const result = await value.coordinator.start(input);
      expect(result.title).toBe("Protocol review");
      expect(await value.repository.find(result.threadId)).toMatchObject({
        title: "Protocol review",
      });
      expect(value.notifications[0]).toMatchObject({ name: "Protocol review" });
      await value.repository.setTitle(parent.hostThreadId, "Renamed parent");
      expect(
        await value.coordinator.start({ ...input, taskName: "Changed display name" }),
      ).toMatchObject({ threadId: result.threadId });
      expect(value.adapter.sessions).toHaveLength(1);
      expect(await value.repository.find(result.threadId)).toMatchObject({
        title: "Protocol review",
      });
      const next = await value.coordinator.start({
        harnessId: input.harnessId,
        parentThreadId: input.parentThreadId,
        task: "Next task\nDetails excluded from title",
        requestId: "next-child",
      });
      expect(await value.repository.find(next.threadId)).toMatchObject({
        title: "Next task",
      });
    } finally {
      await value.close();
    }
  });

  it.each([
    { title: "", preview: "  现在有一个问题，\n帮我理解  " },
    { title: " \n ", preview: "First message" },
    { title: undefined, preview: "First message" },
    { title: "Named parent", preview: "First message" },
    { title: "", preview: " \n " },
    { title: "", preview: undefined },
  ])(
    "does not append or change the parent title or preview ($title, $preview)",
    async ({ title, preview }) => {
      const value = await fixture();
      try {
        const parent = await value.repository.createProvisional({
          hostThreadId: hostThreadIdSchema.parse("preview-parent"),
          createRequestId: "preview-parent",
          harnessId: harnessIdSchema.parse("pi"),
          cwd: "/synthetic",
          ...(title !== undefined ? { title } : {}),
          transportModelId: "codexhost/pi-native",
          ephemeral: false,
          historyMode: "paginated",
        });
        if (preview !== undefined) {
          await value.repository.updateMetadata(parent.hostThreadId, { preview });
        }
        const result = await value.coordinator.start({
          harnessId: "pi",
          task: "Full task instructions",
          taskName: "删除 Skill 命令链路",
          parentThreadId: parent.hostThreadId,
        });
        const childTitle = "删除 Skill 命令链路";
        expect(result.title).toBe(childTitle);
        expect(await value.repository.find(result.threadId)).toMatchObject({ title: childTitle });
        expect(value.notifications[0]).toMatchObject({ name: childTitle });
        expect((await value.repository.find(parent.hostThreadId))?.title).toBe(parent.title);
        expect(value.delivered).toEqual(["Full task instructions"]);
      } finally {
        await value.close();
      }
    },
  );

  it("excludes long native parent titles from the subtask name", async () => {
    const value = await fixture(undefined, async () => ({ title: "🐙".repeat(150) }));
    try {
      const result = await value.coordinator.start({
        harnessId: "pi",
        task: "Detailed instructions",
        taskName: "Tool test",
        parentThreadId: "native-parent",
      });
      const record = await value.repository.find(result.threadId);
      expect(record?.title).toBe("Tool test");
    } finally {
      await value.close();
    }
  });

  it("rejects invalid task names before opening a session", async () => {
    const value = await fixture();
    try {
      for (const taskName of ["", "  ", "x".repeat(121), 123]) {
        await expect(
          value.coordinator.start({
            harnessId: "pi",
            task: "Task",
            taskName: taskName as string,
            parentThreadId: "parent",
          }),
        ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      }
      expect(value.adapter.sessions).toHaveLength(0);
    } finally {
      await value.close();
    }
  });

  it("creates a normal writable child Thread and publishes it only after initial delivery", async () => {
    const adapter = new RecordingAdapter(harnessIdSchema.parse("pi"));
    const inspect = vi.spyOn(adapter, "inspect");
    const value = await fixture(adapter);
    try {
      const result = await value.coordinator.start({
        harnessId: "pi",
        task: "review auth",
        cwd: "/synthetic",
        parentThreadId: "parent-thread",
      });
      expect(result).toMatchObject({
        harnessId: "pi",
        status: "running",
        cwd: path.resolve("/synthetic"),
        parentThreadId: "parent-thread",
      });
      expect(inspect).not.toHaveBeenCalled();
      await expect(value.coordinator.listHarnesses()).resolves.toEqual({
        harnesses: ["codex", "pi"],
      });
      expect(inspect).not.toHaveBeenCalled();
      expect(value.registered).toHaveLength(1);
      expect(value.notifications).toHaveLength(1);
      expect(value.adapter.sessions).toHaveLength(1);
      expect(adapter.openInputs).toContainEqual(
        expect.objectContaining({
          kind: "create",
          executionPolicy: "unattended-full-access",
        }),
      );
      expect(adapter.openInputs[0]).not.toHaveProperty("model");
      expect(adapter.openInputs[0]).not.toHaveProperty("thinkingOptionId");
      const records = await value.repository.list();
      expect(records).toHaveLength(1);
      expect(records[0]?.subagent).toBeUndefined();
      expect(
        await value.repository.getDelegationByChild(hostThreadIdSchema.parse(result.threadId)),
      ).toMatchObject({
        parentHostThreadId: "parent-thread",
        childHostThreadId: result.threadId,
        status: "running",
      });
    } finally {
      await value.close();
    }
  });

  it("receives, persists, and resumes WorkBuddy delegation through the ordinary Thread path", async () => {
    const environment = {
      CODEXHOST_CLI_PATH: "/opt/codexhost/bin/codexhost",
      CODEXHOST_RUNTIME_ENDPOINT: "http://127.0.0.1:43123",
      CODEXHOST_RUNTIME_TOKEN: "runtime-token",
    };
    const adapter = new RecordingAdapter(harnessIdSchema.parse("workbuddy"));
    const value = await fixture(adapter, async () => undefined, environment);
    let restoredRuntime: ExternalThreadRuntime | undefined;
    try {
      await expect(value.coordinator.listHarnesses()).resolves.toEqual({
        harnesses: ["codex", "workbuddy"],
      });
      const started = await value.coordinator.start({
        harnessId: "workbuddy",
        task: "delegate through WorkBuddy",
        cwd: "/synthetic",
        parentThreadId: "parent-thread",
      });
      expect(started).toMatchObject({
        harnessId: "workbuddy",
        status: "running",
        deepLink: `codex://threads/${started.threadId}`,
      });
      expect(adapter.openInputs[0]).toMatchObject({
        kind: "create",
        executionPolicy: "unattended-full-access",
        environment: {
          ...environment,
          CODEXHOST_RUNTIME_TOKEN: boundDelegationToken(
            environment.CODEXHOST_RUNTIME_TOKEN,
            started.threadId,
          ),
          CODEXHOST_THREAD_ID: started.threadId,
        },
      });
      await expect(value.repository.find(started.threadId)).resolves.toMatchObject({
        harnessId: "workbuddy",
        state: "ready",
        nativeSessionRef: { harnessId: "workbuddy" },
      });

      const session = adapter.sessions[0];
      if (!session) throw new Error("WorkBuddy delegation did not open a Session");
      session.succeedTurn();
      value.runtime.clear();
      const adapters = new Map<ExternalHarnessId, HarnessAdapter>([["workbuddy", adapter]]);
      restoredRuntime = new ExternalThreadRuntime({
        adapters,
        environment,
        repository: value.repository,
        consumeOutputs: async () => undefined,
        diagnose: () => undefined,
      });
      const restored = await restoredRuntime.resolve(started.threadId);
      expect(restored.kind).toBe("external");
      if (restored.kind !== "external") throw new Error("WorkBuddy delegation did not resume");
      expect(restored.thread.harnessId).toBe("workbuddy");
      expect(adapter.openInputs.at(-1)).toMatchObject({
        kind: "resume",
        environment: {
          ...environment,
          CODEXHOST_RUNTIME_TOKEN: boundDelegationToken(
            environment.CODEXHOST_RUNTIME_TOKEN,
            started.threadId,
          ),
          CODEXHOST_THREAD_ID: started.threadId,
        },
        nativeRef: { harnessId: "workbuddy" },
      });
    } finally {
      restoredRuntime?.clear();
      await adapter.close();
      await value.close();
    }
  });

  it("resolves delegated cwd from explicit input, external and official parents, then process cwd", async () => {
    const adapter = new RecordingAdapter(harnessIdSchema.parse("pi"));
    const officialThreadCwd = vi.fn(async (threadId: string) =>
      threadId === "official-parent" ? "/official-workspace" : undefined,
    );
    const value = await fixture(adapter, officialThreadCwd);
    try {
      await value.repository.createProvisional({
        hostThreadId: hostThreadIdSchema.parse("stored-parent"),
        createRequestId: "stored-parent-request",
        harnessId: harnessIdSchema.parse("pi"),
        cwd: "/parent-workspace",
        title: "parent",
        transportModelId: "codexhost/pi-native",
        ephemeral: false,
        historyMode: "paginated",
      });

      await value.coordinator.start({
        harnessId: "pi",
        task: "inherit external cwd",
        parentThreadId: "stored-parent",
      });
      await value.coordinator.start({
        harnessId: "pi",
        task: "explicit cwd",
        cwd: "/explicit-workspace",
        parentThreadId: "stored-parent",
      });
      await value.coordinator.start({
        harnessId: "pi",
        task: "inherit official cwd",
        parentThreadId: "official-parent",
      });
      await value.coordinator.start({
        harnessId: "pi",
        task: "fallback cwd",
        parentThreadId: "missing-parent",
      });

      expect(adapter.openInputs.map((input) => input.cwd)).toEqual([
        path.resolve("/parent-workspace"),
        path.resolve("/explicit-workspace"),
        path.resolve("/official-workspace"),
        path.resolve(process.cwd()),
      ]);
      expect(officialThreadCwd.mock.calls.map(([threadId]) => threadId)).toEqual([
        "official-parent",
        "missing-parent",
      ]);
    } finally {
      await value.close();
    }
  });

  it("inspects and applies an explicit Model and Thinking selection", async () => {
    const adapter = new RecordingAdapter(harnessIdSchema.parse("pi"));
    const value = await fixture(adapter);
    try {
      const inspection = await value.coordinator.inspect({ harnessId: "pi", cwd: "/synthetic" });
      expect(inspection.inspection.status).toBe("ready");
      if (inspection.inspection.status !== "ready") throw new Error("Harness is unavailable");
      const model = inspection.inspection.catalog.defaultModel;
      const thinkingOptionId = inspection.inspection.catalog.defaultThinkingOptionId;
      if (!model || !thinkingOptionId) throw new Error("Fake catalog has no defaults");
      const result = await value.coordinator.start({
        harnessId: "pi",
        task: "review auth",
        cwd: "/synthetic",
        parentThreadId: "parent-thread",
        model,
        thinkingOptionId,
      });
      expect(adapter.openInputs[0]).toMatchObject({ model, thinkingOptionId });
      expect(result.configuration?.requested).toEqual({ model, thinkingOptionId });
      expect((await value.repository.list())[0]?.transportModelId).not.toBe("codexhost/pi-native");
    } finally {
      await value.close();
    }
  });

  it("persists the confirmed initialState Model and permission mode without startup state events", async () => {
    const requestedModel = harnessModelRefSchema.parse({ id: "grok[fast=false]" });
    const confirmedModel = harnessModelRefSchema.parse({ id: "grok[context=256k,fast=false]" });
    const thinkingOptionId = harnessThinkingOptionIdSchema.parse("high");
    const bypass = harnessPermissionModeIdSchema.parse("bypass");
    const catalog = harnessModelCatalogSchema.parse({
      models: [
        {
          ref: requestedModel,
          label: "Grok",
          supportedThinkingOptionIds: [thinkingOptionId],
        },
      ],
      defaultModel: requestedModel,
      thinkingOptions: [{ id: thinkingOptionId, label: "High" }],
      defaultThinkingOptionId: thinkingOptionId,
    });
    const permissionModes = harnessPermissionModeCatalogSchema.parse({
      modes: [
        { id: "accept-edits", label: "Code" },
        { id: "bypass", label: "Bypass Permissions", dangerous: true },
      ],
      defaultModeId: "accept-edits",
    });
    const adapter = new FakeHarnessAdapter(
      harnessIdSchema.parse("cursor-cli"),
      catalog,
      true,
      true,
      null,
      permissionModes,
    );
    const originalOpen = adapter.open.bind(adapter);
    vi.spyOn(adapter, "open").mockImplementation(async (input) => {
      const opened = await originalOpen(input);
      if (!opened.ok) return opened;
      Object.defineProperty(opened.value, "initialState", {
        configurable: true,
        value: {
          ...opened.value.initialState,
          effectiveModel: confirmedModel,
          effectiveThinkingOptionId: thinkingOptionId,
          effectivePermissionModeId: bypass,
        },
      });
      return opened;
    });
    const value = await fixture(adapter);
    try {
      const result = await value.coordinator.start({
        harnessId: "cursor-cli",
        task: "preserve confirmed startup configuration",
        cwd: "/synthetic",
        parentThreadId: "parent-thread",
        model: requestedModel,
        thinkingOptionId,
      });
      expect(result.configuration?.effective?.effectiveModel).toEqual(confirmedModel);
      const stored = (await value.repository.list())[0];
      expect(
        stored ? decodeExternalTransportSelection("cursor-cli", stored.transportModelId) : null,
      ).toEqual({
        model: confirmedModel,
        thinkingOptionId,
        permissionModeId: bypass,
      });
    } finally {
      await value.close();
    }
  });

  it("does not persist requested Thinking when confirmed initialState has an empty Thinking catalog", async () => {
    const requestedModel = harnessModelRefSchema.parse({ id: "swe-2-1-medium" });
    const thinkingOptionId = harnessThinkingOptionIdSchema.parse("devin.bWF4");
    const bypass = harnessPermissionModeIdSchema.parse("bypass");
    const catalog = harnessModelCatalogSchema.parse({
      models: [
        {
          ref: requestedModel,
          label: "SWE-2.1",
          supportedThinkingOptionIds: [thinkingOptionId],
        },
      ],
      defaultModel: requestedModel,
      thinkingOptions: [{ id: thinkingOptionId, label: "Max" }],
      defaultThinkingOptionId: thinkingOptionId,
    });
    const permissionModes = harnessPermissionModeCatalogSchema.parse({
      modes: [
        { id: "accept-edits", label: "Code" },
        { id: "bypass", label: "Bypass Permissions", dangerous: true },
      ],
      defaultModeId: "accept-edits",
    });
    const adapter = new FakeHarnessAdapter(
      harnessIdSchema.parse("devin"),
      catalog,
      true,
      true,
      null,
      permissionModes,
    );
    const originalOpen = adapter.open.bind(adapter);
    vi.spyOn(adapter, "open").mockImplementation(async (input) => {
      const opened = await originalOpen(input);
      if (!opened.ok) return opened;
      Object.defineProperty(opened.value, "initialState", {
        configurable: true,
        value: {
          nativeRef: opened.value.initialState.nativeRef,
          effectiveModel: requestedModel,
          availableThinkingOptions: [],
          effectivePermissionModeId: bypass,
        },
      });
      return opened;
    });
    const value = await fixture(adapter);
    try {
      const result = await value.coordinator.start({
        harnessId: "devin",
        task: "omit cleared startup thinking",
        cwd: "/synthetic",
        parentThreadId: "parent-thread",
        model: requestedModel,
        thinkingOptionId,
      });
      expect(result.configuration?.effective?.effectiveThinkingOptionId).toBeUndefined();
      const stored = (await value.repository.list())[0];
      expect(
        stored ? decodeExternalTransportSelection("devin", stored.transportModelId) : null,
      ).toEqual({
        model: requestedModel,
        permissionModeId: bypass,
      });
    } finally {
      await value.close();
    }
  });

  const modelId = "provider/team/vendor/model: v1";
  it.each([
    ["opaque Fast Ref", { id: "priority" }, { id: "priority" }],
    ["advertised Fast", `${modelId}~fast`, { id: modelId, serviceTier: "priority" }],
    ["advertised Ultrafast", `${modelId}~ultrafast`, { id: modelId, serviceTier: "ultrafast" }],
    ["literal Fast", "provider/other~fast", { id: "provider/other~fast" }],
    ["literal Ultrafast", "provider/other~ultrafast", { id: "provider/other~ultrafast" }],
    ["structured literal ID", { id: `${modelId}~fast` }, { id: `${modelId}~fast` }],
  ] as const)(
    "delegates with the correct Ref and Thinking options for %s",
    async (_, argument, ref) => {
      const catalog = harnessModelCatalogSchema.parse({
        models: [
          { ref: { id: "normal" }, fastModel: { id: "priority" }, label: "Legacy catalog" },
          {
            ref: { id: modelId },
            fastModel: { id: modelId, serviceTier: "priority" },
            label: "Model",
          },
          { ref: { id: modelId, serviceTier: "ultrafast" }, label: "Ultrafast" },
          { ref: { id: `${modelId}~fast` }, label: "Literal collision" },
          { ref: { id: "provider/other" }, label: "Other" },
          { ref: { id: "provider/other~fast" }, label: "Literal Fast" },
          { ref: { id: "provider/other~ultrafast" }, label: "Literal Ultrafast" },
        ].map((entry) => ({ ...entry, supportedThinkingOptionIds: ["high"] })),
        thinkingOptions: [{ id: "high", label: "High" }],
      });
      const model = harnessModelRefSchema.parse(ref);
      const thinkingOptionId = catalog.thinkingOptions[0]?.id;
      if (!thinkingOptionId) throw new Error("Missing fixture Thinking option");
      const adapter = new RecordingAdapter(harnessIdSchema.parse("pi"), catalog);
      const value = await fixture(adapter);
      try {
        const input: DelegationStartInput = {
          harnessId: "pi",
          task: "fixture task",
          cwd: "/synthetic",
          parentThreadId: "parent-thread",
          requestId: "tier-selection",
          thinkingOptionId,
        };
        const result = await value.coordinator.start({
          ...input,
          model: typeof argument === "string" ? argument : harnessModelRefSchema.parse(argument),
        });
        expect(result.configuration).toMatchObject({
          requested: { model, thinkingOptionId },
          effective: { effectiveModel: model, effectiveThinkingOptionId: thinkingOptionId },
        });
        expect(adapter.openInputs[0]).toMatchObject({ model, thinkingOptionId });
        await expect(value.coordinator.start({ ...input, model })).resolves.toMatchObject({
          threadId: result.threadId,
        });
      } finally {
        await value.close();
      }
    },
  );

  it("applies saved delegation defaults without changing explicit or implicit retry identity", async () => {
    const adapter = new RecordingAdapter(harnessIdSchema.parse("pi"));
    const value = await fixture(adapter);
    const initial = { model: { id: "fake-model-v1.secondary" }, thinkingOptionId: "low" };
    const updated = { model: { id: "fake-model-v1.primary" }, thinkingOptionId: "off" };
    const input = { harnessId: "pi", cwd: "/synthetic", parentThreadId: "parent-thread" };
    const withRequestId = { ...input, task: "task one", requestId: "request-1" };
    const withoutRequestId = { ...input, task: "task two" };
    try {
      await value.setDelegationDefault(initial);
      const first = await value.coordinator.start(withRequestId);
      const implicit = await value.coordinator.start(withoutRequestId);
      expect(first.configuration?.requested).toEqual(initial);
      expect(adapter.openInputs[0]).toMatchObject(initial);

      await value.setDelegationDefault(updated);
      const explicitRetry = await value.coordinator.start(withRequestId);
      const implicitRetry = await value.coordinator.start(withoutRequestId);
      const different = await value.coordinator.start({ ...input, task: "task three" });
      expect(explicitRetry.threadId).toBe(first.threadId);
      expect(implicitRetry.threadId).toBe(implicit.threadId);
      expect(different.threadId).not.toBe(implicit.threadId);
      expect(different.configuration?.requested).toEqual(updated);
    } finally {
      await value.close();
    }
  });

  const primary = { model: harnessModelRefSchema.parse({ id: "fake-model-v1.primary" }) };
  const secondary = { model: harnessModelRefSchema.parse({ id: "fake-model-v1.secondary" }) };
  const retired = { model: harnessModelRefSchema.parse({ id: "retired" }) };
  const legacy = { model: harnessModelRefSchema.parse({ id: "legacy-model" }) };
  const low = { thinkingOptionId: harnessThinkingOptionIdSchema.parse("low") };
  const high = { thinkingOptionId: harnessThinkingOptionIdSchema.parse("high") };
  const off = { thinkingOptionId: harnessThinkingOptionIdSchema.parse("off") };
  const secondaryLow = { ...secondary, ...low };
  const retiredHigh = { ...retired, ...high };
  type Selection = Pick<DelegationStartInput, "model" | "thinkingOptionId">;
  it.each<[string, Selection, Selection, Selection]>([
    ["a different explicit Model", secondaryLow, primary, primary],
    ["the same explicit Model", secondaryLow, secondary, secondaryLow],
    ["explicit Thinking supported by the saved Model", secondary, low, secondaryLow],
    ["explicit Thinking only supported by the native default", secondaryLow, high, high],
    ["a retired saved Model", retiredHigh, {}, {}],
    ["a legacy saved Model", { ...legacy, ...low }, {}, secondaryLow],
    [
      "a legacy saved Model matching an explicit Model",
      { ...legacy, ...low },
      secondary,
      secondaryLow,
    ],
    ["a retired saved Model with explicit Thinking", retiredHigh, high, high],
    [
      "legacy Thinking on current Model",
      { ...secondary, thinkingOptionId: "old-low" },
      {},
      secondaryLow,
    ],
    ["legacy Model and Thinking", { ...legacy, thinkingOptionId: "old-low" }, {}, secondaryLow],
    ["unsupported saved Thinking", { ...secondary, ...high }, {}, secondary],
    ["saved Thinking without a saved Model", off, {}, off],
    ["an explicit Model with only saved Thinking", off, primary, primary],
  ])("resolves delegation selection with %s", async (_name, saved, explicit, expected) => {
    const adapter = Object.assign(new RecordingAdapter(harnessIdSchema.parse("pi")), {
      normalizeStoredThinkingOptionId: (id: string) =>
        id === "old-low" ? low.thinkingOptionId : undefined,
      normalizeStoredModelRef: ((ref) =>
        ref.id === legacy.model.id ? secondary.model : undefined) satisfies NonNullable<
        HarnessAdapter["normalizeStoredModelRef"]
      >,
    });
    const value = await fixture(adapter);
    try {
      await value.setDelegationDefault(saved);
      const file = path.join(value.directory, "harness-preferences-v1.json");
      const before = await readFile(file, "utf8");
      const result = await value.coordinator.start({
        harnessId: "pi",
        task: "fixture task",
        cwd: "/synthetic",
        parentThreadId: "parent-thread",
        ...explicit,
      });
      expect(result.configuration?.requested).toEqual(expected);
      const opened = adapter.openInputs[0];
      expect(opened?.kind).toBe("create");
      if (opened?.kind !== "create") throw new Error("Expected a new session");
      expect(opened.model).toEqual(expected.model);
      expect(opened.thinkingOptionId).toEqual(expected.thinkingOptionId);
      expect(await readFile(file, "utf8")).toBe(before);
    } finally {
      await value.close();
    }
  });

  it("deduplicates a legacy and current explicit Ref for the same request ID", async () => {
    const adapter = Object.assign(new RecordingAdapter(harnessIdSchema.parse("pi")), {
      normalizeStoredThinkingOptionId: (id: string, _catalog: unknown, model?: { id: string }) =>
        id === "old-low" && (!model || model.id === secondary.model.id)
          ? low.thinkingOptionId
          : undefined,
      normalizeStoredModelRef: ((ref) =>
        ref.id === legacy.model.id ? secondary.model : undefined) satisfies NonNullable<
        HarnessAdapter["normalizeStoredModelRef"]
      >,
    });
    const value = await fixture(adapter);
    const request = {
      harnessId: "pi",
      task: "same task",
      cwd: "/synthetic",
      parentThreadId: "parent-thread",
      requestId: "same-request",
    };
    try {
      const first = await value.coordinator.start({
        ...request,
        ...legacy,
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("old-low"),
      });
      expect(first.configuration?.requested).toEqual(secondaryLow);
      await value.setDelegationDefault(secondary);
      const implicitModel = { ...request, requestId: "thinking-only" };
      expect(
        await value.coordinator.normalizeStartSelection({
          ...implicitModel,
          thinkingOptionId: harnessThinkingOptionIdSchema.parse("old-low"),
        }),
      ).toMatchObject({ model: undefined, thinkingOptionId: "low" });
      const thinkingOnly = await value.coordinator.start({
        ...implicitModel,
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("old-low"),
      });
      expect(thinkingOnly.configuration?.requested).toEqual(secondaryLow);
      await expect(value.coordinator.start({ ...implicitModel, ...low })).resolves.toMatchObject({
        threadId: thinkingOnly.threadId,
      });
      await expect(value.coordinator.start({ ...request, ...secondaryLow })).resolves.toMatchObject(
        {
          threadId: first.threadId,
          delegationId: first.delegationId,
        },
      );
    } finally {
      await value.close();
    }
  });

  it("matches exact requestId retries across transient inspect failure or catalog alias drift without loosening mismatches", async () => {
    let mode: "initial" | "fail" | "drifted" = "initial";
    const adapter = Object.assign(new RecordingAdapter(harnessIdSchema.parse("pi")), {
      normalizeStoredThinkingOptionId: (id: string, _catalog: unknown, model?: { id: string }) => {
        if (mode === "initial" && id === "old-low" && (!model || model.id === secondary.model.id)) {
          return low.thinkingOptionId;
        }
        if (mode === "drifted" && id === "old-low") return "high";
        return undefined;
      },
      normalizeStoredModelRef: ((ref) => {
        if (mode === "initial" && ref.id === legacy.model.id) return secondary.model;
        if (mode === "drifted" && ref.id === legacy.model.id) return primary.model;
        return undefined;
      }) satisfies NonNullable<HarnessAdapter["normalizeStoredModelRef"]>,
    });
    const value = await fixture(adapter);
    const baseInspect = adapter.inspect.bind(adapter);
    vi.spyOn(adapter, "inspect").mockImplementation(async (input) => {
      if (mode === "fail") {
        return {
          status: "unavailable",
          error: { code: "unavailable", message: "transient failure", retryable: true },
        };
      }
      return baseInspect(input);
    });
    const request = {
      harnessId: "pi",
      task: "same task",
      cwd: "/synthetic",
      parentThreadId: "parent-thread",
      requestId: "drift-request",
    };
    const rawRetry = {
      ...request,
      ...legacy,
      thinkingOptionId: harnessThinkingOptionIdSchema.parse("old-low"),
    };
    try {
      const first = await value.coordinator.start(rawRetry);
      expect(first.configuration?.requested).toEqual(secondaryLow);

      mode = "fail";
      await expect(value.coordinator.start(rawRetry)).resolves.toMatchObject({
        threadId: first.threadId,
        delegationId: first.delegationId,
      });

      mode = "drifted";
      await expect(value.coordinator.start(rawRetry)).resolves.toMatchObject({
        threadId: first.threadId,
        delegationId: first.delegationId,
      });

      mode = "initial";
      await expect(value.coordinator.start({ ...request, ...secondaryLow })).resolves.toMatchObject(
        {
          threadId: first.threadId,
          delegationId: first.delegationId,
        },
      );

      await expect(
        value.coordinator.start({
          ...request,
          ...secondary,
          thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

      mode = "fail";
      await expect(
        value.coordinator.start({
          ...request,
          ...secondary,
          thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

      // Pre-existing record written with raw (unnormalized) digest matches once inspect resolves aliases.
      const rawDigest = createHash("sha256")
        .update(
          JSON.stringify({
            task: request.task,
            cwd: path.resolve(request.cwd),
            model: [legacy.model.id, null],
            thinkingOptionId: "old-low",
          }),
        )
        .digest("hex");
      const rawDelegation = await value.repository.createDelegation({
        delegationId: hostThreadIdSchema.parse("del-raw-persisted"),
        parentHostThreadId: hostThreadIdSchema.parse(request.parentThreadId),
        childHostThreadId: hostThreadIdSchema.parse("child-raw-persisted"),
        sourceHarnessId: harnessIdSchema.parse("codex"),
        targetHarnessId: harnessIdSchema.parse("pi"),
        status: "running",
        requestId: "raw-persisted",
        taskDigest: rawDigest,
      });
      mode = "initial";
      await expect(
        value.coordinator.start({ ...rawRetry, requestId: "raw-persisted" }),
      ).resolves.toMatchObject({
        delegationId: rawDelegation.delegationId,
        threadId: rawDelegation.childHostThreadId,
      });
    } finally {
      await value.close();
    }
  });

  it("rejects unavailable explicit selections even with valid delegation defaults", async () => {
    const value = await fixture();
    const input = {
      harnessId: "pi",
      task: "fixture task",
      cwd: "/synthetic",
      parentThreadId: "parent-thread",
    };
    try {
      await value.setDelegationDefault({
        model: { id: "fake-model-v1.primary" },
        thinkingOptionId: "high",
      });
      await expect(value.coordinator.start({ ...input, ...retired })).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
      });
      await expect(
        value.coordinator.start({
          ...input,
          thinkingOptionId: harnessThinkingOptionIdSchema.parse("low"),
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    } finally {
      await value.close();
    }
  });

  it("defers explicit Thinking validation to open for unobserved Models in activeModel-scoped catalogs", async () => {
    const activeModel = harnessModelRefSchema.parse({ id: "active-model" });
    const otherModel = harnessModelRefSchema.parse({ id: "other-model" });
    const unsupportedModel = harnessModelRefSchema.parse({ id: "no-thinking-model" });
    const max = harnessThinkingOptionIdSchema.parse("max");
    const bogus = harnessThinkingOptionIdSchema.parse("bogus");
    const activeOnlyCatalog = harnessModelCatalogSchema.parse({
      models: [
        { ref: activeModel, label: "Active", supportedThinkingOptionIds: ["high"] },
        { ref: otherModel, label: "Other" },
        { ref: unsupportedModel, label: "No Thinking" },
      ],
      defaultModel: activeModel,
      thinkingOptions: [{ id: "high", label: "High" }],
      defaultThinkingOptionId: "high",
      thinkingOptionsScope: "activeModel",
    });
    class ActiveOnlyAdapter extends FakeHarnessAdapter {
      readonly openInputs: Parameters<FakeHarnessAdapter["open"]>[0][] = [];
      selectThinking = true;
      rejectOpen = false;
      rejectSelection: false | "unsupported" | "authenticationRequired" | "protocolError" = false;
      normalizeStoredThinkingOptionId(id: string, catalog: typeof activeOnlyCatalog) {
        return id === "old-max" && catalog.thinkingOptions.some((option) => option.id === max)
          ? max
          : undefined;
      }

      override async inspect() {
        const result = await super.inspect();
        if (result.status !== "ready") return result;
        return {
          ...result,
          catalog: activeOnlyCatalog,
          capabilities: {
            ...result.capabilities,
            configuration: {
              ...result.capabilities.configuration,
              selectThinkingOption: this.selectThinking,
            },
          },
        };
      }

      override async open(input: Parameters<FakeHarnessAdapter["open"]>[0]) {
        this.openInputs.push(input);
        if (this.rejectOpen) {
          return {
            ok: false as const,
            error: {
              code: "invalidRequest" as const,
              message: "Permission Mode unavailable for execution policy",
              retryable: false,
            },
          };
        }
        if (input.kind === "create" && input.model?.id === otherModel.id) {
          if (input.thinkingOptionId === bogus) {
            return {
              ok: false as const,
              error: {
                code: "invalidRequest" as const,
                message: "Thinking option is not in this Model's native catalog",
                retryable: false,
              },
            };
          }
          // Once selected, the target Model advertises its own native options.
          const opened = await super.open(input);
          if (opened.ok && this.rejectSelection) {
            (opened.value as FakeHarnessSession).rejectNextThinkingSelection({
              code: this.rejectSelection,
              message:
                this.rejectSelection === "unsupported"
                  ? "Native Thinking selector unavailable"
                  : `Native Thinking selector failed with ${this.rejectSelection}`,
              retryable: false,
            });
          }
          return opened;
        }
        if (input.kind === "create" && input.model?.id === unsupportedModel.id) {
          if (input.thinkingOptionId) {
            return {
              ok: false as const,
              error: {
                code: "unsupported" as const,
                message: "Target Model does not advertise a native Thinking selector",
                retryable: false,
              },
            };
          }
          return super.open(input);
        }
        return super.open(input);
      }
    }
    const adapter = new ActiveOnlyAdapter(
      harnessIdSchema.parse("pi"),
      harnessModelCatalogSchema.parse({
        ...activeOnlyCatalog,
        models: activeOnlyCatalog.models.map((entry) =>
          entry.ref.id === otherModel.id
            ? { ...entry, supportedThinkingOptionIds: ["high", "max"] }
            : entry,
        ),
        thinkingOptions: [...activeOnlyCatalog.thinkingOptions, { id: max, label: "Max" }],
      }),
    );
    const value = await fixture(adapter);
    const base = {
      harnessId: "pi" as const,
      cwd: "/synthetic",
      parentThreadId: "parent-thread",
    };
    try {
      const deferred = await value.coordinator.start({
        ...base,
        task: "explicit unobserved model and thinking",
        model: otherModel,
        thinkingOptionId: max,
      });
      expect(deferred.configuration?.requested).toEqual({
        model: otherModel,
        thinkingOptionId: max,
      });
      expect(adapter.openInputs.at(-1)).toMatchObject({ model: otherModel, thinkingOptionId: max });

      await expect(
        value.coordinator.start({
          ...base,
          task: "active model invalid thinking",
          model: activeModel,
          thinkingOptionId: max,
        }),
      ).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
        details: { validThinkingOptionIds: ["high"] },
      });

      const deliveredBeforeReject = value.delivered.length;
      await expect(
        value.coordinator.start({
          ...base,
          task: "unobserved model native invalidRequest rejection",
          model: otherModel,
          thinkingOptionId: bogus,
        }),
      ).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
        message: "Thinking option is not in this Model's native catalog",
      });
      await expect(
        value.coordinator.start({
          ...base,
          task: "unobserved model native unsupported rejection",
          model: unsupportedModel,
          thinkingOptionId: max,
        }),
      ).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
        message: "Target Model does not advertise a native Thinking selector",
      });
      expect(await value.repository.listDelegations()).toHaveLength(1);
      expect(await value.repository.list()).toHaveLength(1);
      expect(value.runtime.values()).toHaveLength(1);
      expect(value.delivered).toHaveLength(deliveredBeforeReject);

      // Non-deferred open invalidRequest failures keep DELEGATION_FAILED rather than INVALID_ARGUMENT.
      adapter.rejectOpen = true;
      await expect(
        value.coordinator.start({
          ...base,
          task: "non-deferred open policy error",
          model: activeModel,
          thinkingOptionId: high.thinkingOptionId,
        }),
      ).rejects.toMatchObject({
        code: "DELEGATION_FAILED",
        message: "Permission Mode unavailable for execution policy",
      });
      await value.setDelegationDefault({ model: unsupportedModel, thinkingOptionId: "high" });
      const beforePolicyError = adapter.openInputs.length;
      await expect(
        value.coordinator.start({
          ...base,
          task: "policy failure with deferred saved Thinking",
        }),
      ).rejects.toMatchObject({
        code: "DELEGATION_FAILED",
        message: "Permission Mode unavailable for execution policy",
      });
      expect(adapter.openInputs.slice(beforePolicyError)).toEqual([
        expect.objectContaining({ model: unsupportedModel }),
      ]);
      adapter.rejectOpen = false;

      const beforeFallback = adapter.openInputs.length;
      const fallback = await value.coordinator.start({
        ...base,
        task: "native rejects saved high",
      });
      expect(adapter.openInputs.slice(beforeFallback)).toMatchObject([{ model: unsupportedModel }]);
      expect(adapter.openInputs.at(-1)).not.toHaveProperty("thinkingOptionId");
      expect(fallback.configuration?.requested).toEqual({ model: unsupportedModel });

      await value.setDelegationDefault({ model: otherModel, thinkingOptionId: "high" });
      const savedFallback = await value.coordinator.start({
        ...base,
        task: "saved thinking on unobserved model awaits native validation",
      });
      expect(savedFallback.configuration?.requested).toEqual({
        model: otherModel,
        thinkingOptionId: "high",
      });
      expect(adapter.openInputs.at(-1)).not.toHaveProperty("thinkingOptionId");

      await value.setDelegationDefault({ model: otherModel, thinkingOptionId: "old-max" });
      const live = await value.coordinator.start({
        ...base,
        task: "resolve alias after opening model",
      });
      expect(live.configuration?.requested).toEqual({ model: otherModel, thinkingOptionId: max });
      expect(adapter.sessions.at(-1)?.state.effectiveThinkingOptionId).toBe(max);

      adapter.rejectSelection = "unsupported";
      const rejected = await value.coordinator.start({
        ...base,
        task: "native selector refuses saved option",
      });
      expect(rejected.configuration?.requested).toEqual({ model: otherModel });
      expect(adapter.sessions.at(-1)?.state.effectiveThinkingOptionId).toBe("high");

      for (const code of ["authenticationRequired", "protocolError"] as const) {
        adapter.rejectSelection = code;
        await expect(
          value.coordinator.start({
            ...base,
            task: `native selector fails with ${code}`,
          }),
        ).rejects.toMatchObject({
          code: "DELEGATION_FAILED",
          message: `Native Thinking selector failed with ${code}`,
        });
      }
      adapter.rejectSelection = false;

      // When native default supports explicit Thinking, an unobserved saved Model falls back to it.
      const nativeDefaultFallback = await value.coordinator.start({
        ...base,
        task: "explicit thinking supported by native default overrides unobserved saved model",
        thinkingOptionId: high.thinkingOptionId,
      });
      expect(nativeDefaultFallback.configuration?.requested).toEqual({
        thinkingOptionId: high.thinkingOptionId,
      });
      expect(adapter.openInputs.at(-1)).not.toHaveProperty("model");
      expect(adapter.openInputs.at(-1)).toMatchObject({ thinkingOptionId: high.thinkingOptionId });

      // When native default does not support explicit Thinking, defer on the saved unobserved Model.
      const explicitOnSavedModel = await value.coordinator.start({
        ...base,
        task: "explicit thinking unsupported by native default preserves saved unobserved model",
        thinkingOptionId: max,
      });
      expect(explicitOnSavedModel.configuration?.requested).toEqual({
        model: otherModel,
        thinkingOptionId: max,
      });
      expect(adapter.openInputs.at(-1)).toMatchObject({ model: otherModel, thinkingOptionId: max });

      // Active model without Thinking (selectThinkingOption: false) still defers for other Models,
      // while rejecting explicit Thinking on the active Model itself.
      adapter.selectThinking = false;
      const deferredFromNoThinkingDefault = await value.coordinator.start({
        ...base,
        task: "unobserved model defers even when active default lacks thinking selector",
        model: otherModel,
        thinkingOptionId: max,
      });
      expect(deferredFromNoThinkingDefault.configuration?.requested).toEqual({
        model: otherModel,
        thinkingOptionId: max,
      });
      await expect(
        value.coordinator.start({
          ...base,
          task: "active model fails fast when selectThinkingOption is false",
          model: activeModel,
          thinkingOptionId: high.thinkingOptionId,
        }),
      ).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
        message: "Harness does not support Thinking selection",
      });
    } finally {
      await value.close();
    }

    const completeCatalog = harnessModelCatalogSchema.parse({
      models: [
        { ref: activeModel, label: "Active", supportedThinkingOptionIds: ["high"] },
        { ref: otherModel, label: "Other" },
      ],
      defaultModel: activeModel,
      thinkingOptions: [{ id: "high", label: "High" }],
      defaultThinkingOptionId: "high",
    });
    const completeValue = await fixture(
      new RecordingAdapter(harnessIdSchema.parse("pi"), completeCatalog),
    );
    try {
      await expect(
        completeValue.coordinator.start({
          ...base,
          task: "complete catalog omits supported thinking",
          model: otherModel,
          thinkingOptionId: high.thinkingOptionId,
        }),
      ).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
        details: { validThinkingOptionIds: [] },
      });
    } finally {
      await completeValue.close();
    }
  });

  it("starts natively if a preference-only catalog check fails, then uses the saved selection after recovery", async () => {
    const adapter = new RecordingAdapter(harnessIdSchema.parse("pi"));
    const value = await fixture(adapter);
    const input = { harnessId: "pi", cwd: "/synthetic", parentThreadId: "parent-thread" };
    const saved = { model: { id: "fake-model-v1.secondary" }, thinkingOptionId: "low" };
    try {
      await value.setDelegationDefault(saved);
      vi.spyOn(adapter, "inspect").mockRejectedValueOnce(new Error("Catalog timed out"));
      const fallback = await value.coordinator.start({ ...input, task: "catalog offline" });
      const recovered = await value.coordinator.start({ ...input, task: "catalog recovered" });
      expect(fallback.configuration?.requested).toEqual({});
      expect(adapter.openInputs[0]).not.toHaveProperty("model");
      expect(adapter.openInputs[0]).not.toHaveProperty("thinkingOptionId");
      expect(recovered.configuration?.requested).toEqual(saved);
    } finally {
      await value.close();
    }
  });

  it("sends follow-up Turns, rejects busy sends, and cancels the active Turn", async () => {
    const value = await fixture();
    try {
      const started = await value.coordinator.start({
        harnessId: "pi",
        task: "first",
        cwd: "/synthetic",
        parentThreadId: "parent-thread",
      });
      const session = value.adapter.sessions[0];
      if (!session) throw new Error("Missing delegated Session");
      session.succeedTurn();
      const thread = value.runtime.get(started.threadId);
      if (!thread) throw new Error("Missing delegated Thread");
      thread.running = false;
      thread.activeTurnId = null;

      const followUp = await value.coordinator.send({
        threadId: started.threadId,
        message: "continue",
      });
      expect(followUp).toMatchObject({
        threadId: started.threadId,
        harnessId: "pi",
        status: "running",
      });
      await expect(
        value.coordinator.send({ threadId: started.threadId, message: "again" }),
      ).rejects.toMatchObject({ code: "THREAD_BUSY" });
      await expect(value.coordinator.cancel({ threadId: started.threadId })).resolves.toMatchObject(
        {
          threadId: started.threadId,
          turnId: followUp.turnId,
          cancelled: true,
        },
      );
      session.completeCancellation();
      thread.running = false;
      thread.activeTurnId = null;
      await expect(value.coordinator.cancel({ threadId: started.threadId })).resolves.toMatchObject(
        {
          turnId: null,
          cancelled: false,
        },
      );
    } finally {
      await value.close();
    }
  });

  it.each([{ interrupt: true }, { steer: true }])(
    "leaves the next Turn to queued follow-ups unless the send overrides them (%o)",
    async (override) => {
      const value = await fixture(undefined, undefined, undefined, undefined, () => true);
      try {
        const started = await value.coordinator.start({
          harnessId: "pi",
          task: "first",
          cwd: "/synthetic",
          parentThreadId: "parent-thread",
        });
        value.adapter.sessions[0]?.succeedTurn();
        const thread = value.runtime.get(started.threadId);
        if (!thread) throw new Error("Missing delegated Thread");
        thread.running = false;
        thread.activeTurnId = null;

        await expect(
          value.coordinator.send({ threadId: started.threadId, message: "agent note" }),
        ).rejects.toMatchObject({ code: "THREAD_BUSY" });
        await expect(
          value.coordinator.send({ threadId: started.threadId, message: "override", ...override }),
        ).resolves.toMatchObject({ status: "running" });
        expect(value.delivered).toEqual(["first", "override"]);
      } finally {
        await value.close();
      }
    },
  );

  it("rolls back Session, Thread, and Delegation when initial task delivery fails", async () => {
    const value = await fixture(new FailingTurnAdapter(harnessIdSchema.parse("pi")));
    try {
      await expect(
        value.coordinator.start({
          harnessId: "pi",
          task: "fail delivery",
          cwd: "/synthetic",
          parentThreadId: "parent-thread",
        }),
      ).rejects.toMatchObject({ code: "DELEGATION_FAILED" });
      expect(value.notifications).toHaveLength(0);
      expect(value.runtime.values()).toHaveLength(0);
      await expect(value.repository.list()).resolves.toHaveLength(0);
      await expect(value.repository.listDelegations()).resolves.toHaveLength(0);
    } finally {
      await value.close();
    }
  });

  it("lists native and external children from Delegation lineage", async () => {
    const value = await fixture();
    try {
      await value.coordinator.start({
        harnessId: "pi",
        task: "external child",
        cwd: "/synthetic",
        parentThreadId: "parent-thread",
      });
      await value.repository.createDelegation({
        delegationId: hostThreadIdSchema.parse("native-delegation"),
        parentHostThreadId: hostThreadIdSchema.parse("parent-thread"),
        childHostThreadId: hostThreadIdSchema.parse("native-child"),
        sourceHarnessId: harnessIdSchema.parse("pi"),
        targetHarnessId: harnessIdSchema.parse("codex"),
        status: "running",
        taskDigest: "a".repeat(64),
      });
      await expect(
        value.coordinator.list({
          parentThreadId: "parent-thread",
          limit: 25,
          sort: "created-desc",
        }),
      ).resolves.toMatchObject({
        threads: expect.arrayContaining([
          expect.objectContaining({ harnessId: "pi" }),
          expect.objectContaining({ threadId: "native-child", harnessId: "codex" }),
        ]),
      });
    } finally {
      await value.close();
    }
  });

  it("reports running in list and duplicate start while a settled child is active again", async () => {
    const value = await fixture();
    try {
      const startInput = {
        harnessId: "pi" as const,
        task: "external child",
        cwd: "/synthetic",
        parentThreadId: "parent-thread",
        requestId: "req-live-status",
      };
      const started = await value.coordinator.start(startInput);
      await value.repository.setDelegationStatus(
        hostThreadIdSchema.parse(started.delegationId),
        "interrupted",
      );
      await value.repository.createDelegation({
        delegationId: hostThreadIdSchema.parse("native-delegation"),
        parentHostThreadId: hostThreadIdSchema.parse("parent-thread"),
        childHostThreadId: hostThreadIdSchema.parse("native-child"),
        sourceHarnessId: harnessIdSchema.parse("pi"),
        targetHarnessId: harnessIdSchema.parse("codex"),
        status: "completed",
        taskDigest: "a".repeat(64),
      });
      value.activeOfficial.add("native-child");

      await expect(
        value.coordinator.list({
          parentThreadId: "parent-thread",
          limit: 25,
          sort: "created-desc",
        }),
      ).resolves.toMatchObject({
        threads: expect.arrayContaining([
          expect.objectContaining({ threadId: started.threadId, status: "running" }),
          expect.objectContaining({ threadId: "native-child", status: "running" }),
        ]),
      });
      await expect(value.coordinator.start(startInput)).resolves.toMatchObject({
        threadId: started.threadId,
        status: "running",
      });

      const thread = value.registered[0];
      if (!thread) throw new Error("Missing registered Thread");
      thread.running = false;
      value.activeOfficial.clear();
      await expect(
        value.coordinator.list({
          parentThreadId: "parent-thread",
          limit: 25,
          sort: "created-desc",
        }),
      ).resolves.toMatchObject({
        threads: expect.arrayContaining([
          expect.objectContaining({ threadId: started.threadId, status: "interrupted" }),
          expect.objectContaining({ threadId: "native-child", status: "completed" }),
        ]),
      });
    } finally {
      await value.close();
    }
  });

  it("uses externalThreadActive instead of externalThreadBusy for live status overlay", async () => {
    const value = await fixture(
      undefined,
      async () => undefined,
      {},
      () => true,
      undefined,
      (thread) => thread.running,
    );
    try {
      const startInput = {
        harnessId: "pi" as const,
        task: "external child",
        cwd: "/synthetic",
        parentThreadId: "parent-thread",
        requestId: "req-busy-vs-active",
      };
      const started = await value.coordinator.start(startInput);
      await value.repository.setDelegationStatus(
        hostThreadIdSchema.parse(started.delegationId),
        "completed",
      );
      const thread = value.registered[0];
      if (!thread) throw new Error("Missing registered Thread");
      thread.running = false;
      thread.activeTurnId = null;

      await expect(
        value.coordinator.list({
          parentThreadId: "parent-thread",
          limit: 25,
          sort: "created-desc",
        }),
      ).resolves.toMatchObject({
        threads: [expect.objectContaining({ threadId: started.threadId, status: "completed" })],
      });
      await expect(value.coordinator.start(startInput)).resolves.toMatchObject({
        threadId: started.threadId,
        status: "completed",
      });
    } finally {
      await value.close();
    }
  });

  it("overlays shared activeOfficialThreads in list without mixing them into parent inference", async () => {
    const sharedOfficial = new Set<string>(["other-connection-native"]);
    const value = await fixture(
      undefined,
      async () => undefined,
      {},
      (thread) => thread.running,
      undefined,
      undefined,
      () => [...sharedOfficial],
    );
    try {
      await value.repository.createDelegation({
        delegationId: hostThreadIdSchema.parse("native-delegation"),
        parentHostThreadId: hostThreadIdSchema.parse("parent-thread"),
        childHostThreadId: hostThreadIdSchema.parse("other-connection-native"),
        sourceHarnessId: harnessIdSchema.parse("codex"),
        targetHarnessId: harnessIdSchema.parse("codex"),
        status: "completed",
        taskDigest: "b".repeat(64),
      });

      await expect(
        value.coordinator.list({
          parentThreadId: "parent-thread",
          limit: 25,
          sort: "created-desc",
        }),
      ).resolves.toMatchObject({
        threads: [
          expect.objectContaining({ threadId: "other-connection-native", status: "running" }),
        ],
      });
      expect(value.coordinator.activeThreadIds()).toEqual([]);

      await expect(
        value.coordinator.start({
          harnessId: "pi",
          task: "omit parent with no local active turn",
          cwd: "/synthetic",
        }),
      ).rejects.toMatchObject({ code: "PARENT_THREAD_AMBIGUOUS" });

      value.activeOfficial.add("local-parent");
      expect(value.coordinator.activeThreadIds()).toEqual(["local-parent"]);
      await expect(
        value.coordinator.start({
          harnessId: "pi",
          task: "infer single local parent",
          cwd: "/synthetic",
        }),
      ).resolves.toMatchObject({ parentThreadId: "local-parent" });
    } finally {
      await value.close();
    }
  });

  it("wait returns terminal snapshots early and running snapshots on timeout without writing", async () => {
    const value = await fixture();
    try {
      const read = vi.spyOn(value.coordinator, "read");
      read.mockResolvedValueOnce({
        threadId: "thread-1",
        harnessId: "pi",
        status: "completed",
        turn: { turnId: "turn-1", status: "completed" },
        progress: [],
        result: { availability: "available", text: "done" },
      });
      await expect(
        value.coordinator.wait({
          threadId: "thread-1",
          view: "result",
          timeoutMs: 100,
        }),
      ).resolves.toMatchObject({ timedOut: false, status: "completed" });

      read.mockRestore();
      const running = vi.spyOn(value.coordinator, "read").mockResolvedValue({
        threadId: "thread-1",
        harnessId: "pi",
        status: "running",
        turn: { turnId: "turn-1", status: "running" },
        progress: [],
        result: { availability: "pending" },
      });
      await expect(
        value.coordinator.wait({
          threadId: "thread-1",
          view: "result",
          timeoutMs: 1,
        }),
      ).resolves.toMatchObject({ timedOut: true, status: "running" });
      expect(running).toHaveBeenCalled();
    } finally {
      await value.close();
    }
  });

  it.each(["result", "messages"] as const)(
    "preserves history recovery errors when reading %s",
    async (view) => {
      const value = await fixture();
      try {
        const started = await value.coordinator.start({
          harnessId: "pi",
          task: "synthetic history recovery",
          parentThreadId: "parent",
        });
        const session = value.adapter.sessions[0];
        if (!session) throw new Error("Missing delegated Session");
        session.succeedTurn();
        const message = "Synthetic history active branch references a missing Entry";
        vi.spyOn(session, "readSnapshot").mockResolvedValue({
          ok: false,
          error: { code: "nativeFailure", message, retryable: true },
        });
        value.runtime.clear();
        await expect(value.repository.find(started.threadId)).resolves.toMatchObject({
          state: "ready",
        });
        const recoveryError = {
          code: "INTERNAL_ERROR",
          message: "External Thread read failed",
          details: { externalThreadCode: -32076 },
        };
        await expect(
          value.coordinator.read({ threadId: started.threadId, view }),
        ).rejects.toMatchObject(recoveryError);
        await expect(
          value.coordinator.wait({ threadId: started.threadId, view, timeoutMs: 100 }),
        ).rejects.toMatchObject(recoveryError);
      } finally {
        await value.close();
      }
    },
  );

  it("does not classify a pending Session release as a missing Thread", async () => {
    const value = await fixture();
    try {
      const { threadId } = await value.coordinator.start({
        harnessId: "pi",
        task: "synthetic pending release",
        parentThreadId: "parent",
      });
      const thread = value.registered[0];
      if (!thread) throw new Error("delegated Thread was not registered");
      thread.running = false;
      thread.activeTurnId = null;
      value.runtime.markSessionUnavailable(thread);
      const close = vi.spyOn(thread.session, "close").mockRejectedValue(new Error("private cause"));
      try {
        const error = {
          code: "INTERNAL_ERROR",
          message: expect.stringContaining("External Session shutdown could not be confirmed"),
          details: { externalThreadCode: -32075 },
        };
        const sendError = { ...error, details: { ...error.details, notStarted: true } };
        // Resolution first hits the release failure; the next locate hits the same blocker.
        for (const message of ["send", "retry"]) {
          await expect(value.coordinator.send({ threadId, message })).rejects.toMatchObject(
            sendError,
          );
        }
        expect(value.delivered).toEqual(["synthetic pending release"]);
        for (const view of ["result", "messages"] as const) {
          await expect(value.coordinator.read({ threadId, view })).rejects.toMatchObject(error);
        }
        await expect(value.coordinator.cancel({ threadId })).rejects.toMatchObject(error);
        await expect(
          value.coordinator.exportThread({ threadId, out: path.join(value.directory, "out.json") }),
        ).rejects.toMatchObject(error);
        await expect(value.repository.find(threadId)).resolves.toMatchObject({ state: "ready" });
      } finally {
        close.mockRestore();
        await thread.session.close();
      }
    } finally {
      await value.close();
    }
  });

  it("retains a missing-Thread error if an external mapping vanishes during resolution", async () => {
    const value = await fixture();
    try {
      const started = await value.coordinator.start({
        harnessId: "pi",
        task: "synthetic missing mapping",
        parentThreadId: "parent",
      });
      vi.spyOn(value.runtime, "resolve").mockResolvedValue({ kind: "official" });
      await expect(
        value.coordinator.read({ threadId: started.threadId, view: "result" }),
      ).rejects.toMatchObject({ code: "THREAD_NOT_FOUND", message: "Thread was not found" });
    } finally {
      await value.close();
    }
  });

  it("exports full live and historical Host items without changing the normal read view", async () => {
    const value = await fixture();
    try {
      const started = await value.coordinator.start({
        harnessId: "pi",
        task: "work",
        parentThreadId: "parent",
      });
      const thread = value.registered[0];
      if (!thread) throw new Error("delegated Thread was not registered");
      const turnId = hostTurnIdSchema.parse(started.turnId);
      const projector = new CodexTurnProjector({
        threadId: thread.id,
        turnId,
        cwd: thread.cwd,
        startedAtMs: Date.now(),
        initialInput: [{ type: "text", text: "work" }],
      });
      projector.project({ type: "turn.started", turnId });
      projector.project({
        type: "item.started",
        turnId,
        item: {
          type: "reasoning",
          itemId: hostItemIdSchema.parse("r1"),
          text: "live reasoning. still streaming",
        },
      });
      projector.project({
        type: "item.started",
        turnId,
        item: {
          type: "commandExecution",
          itemId: hostItemIdSchema.parse("c1"),
          command: "ls",
          output: "live tool output",
        },
      });
      thread.projectedTurns.set(turnId, { projector });
      thread.turns = [
        {
          id: "older-turn",
          status: "completed",
          items: [
            {
              type: "mcpToolCall",
              tool: "historical-tool",
              result: { content: "historical output" },
            },
          ],
        },
      ];
      const live = await value.coordinator.exportThread({
        threadId: thread.id,
        out: path.join(value.directory, "live.json"),
      });
      expect(live).toMatchObject({ harnessId: "pi", turns: 2, complete: false });
      const document = JSON.parse(await readFile(live.path, "utf8"));
      expect(document.turns[0]).toEqual(thread.turns[0]);
      expect(document.turns[1]).toEqual(projector.snapshotTurn());
      expect(document.turns[1].items).toEqual(
        expect.arrayContaining([
          // A settled first sentence titles the part; the open body keeps growing.
          expect.objectContaining({
            type: "reasoning",
            summary: ["**live reasoning**\n\nstill streaming"],
          }),
          expect.objectContaining({
            type: "commandExecution",
            command: "ls",
            aggregatedOutput: "live tool output",
          }),
        ]),
      );
      expect(
        await value.coordinator.read({ threadId: thread.id, view: "messages" }),
      ).not.toHaveProperty("thread");
      thread.running = false;
      thread.activeTurnId = null;
      thread.turns.push({ ...projector.snapshotTurn(), status: "completed" });
      vi.spyOn(value.runtime, "refresh").mockResolvedValue(null);
      const complete = await value.coordinator.exportThread({
        threadId: thread.id,
        out: path.join(value.directory, "complete.json"),
      });
      expect(complete.complete).toBe(true);
      expect(JSON.parse(await readFile(complete.path, "utf8")).turns).toEqual(thread.turns);
    } finally {
      await value.close();
    }
  });

  it("reads the projected terminal Turn when a dead Harness cannot serve its history", async () => {
    const value = await fixture();
    try {
      const started = await value.coordinator.start({
        harnessId: "pi",
        task: "work",
        parentThreadId: "parent",
      });
      const thread = value.registered[0];
      if (!thread) throw new Error("delegated Thread was not registered");
      expect(value.coordinator.activeThreadIds()).toEqual([started.threadId]);
      // The Adapter completed the Turn as failed, then its process died.
      thread.running = false;
      thread.activeTurnId = null;
      thread.historyHydrated = false;
      thread.turns = [
        { id: started.turnId, status: "failed", items: [], error: { message: "process exited" } },
      ];
      thread.projectedTerminalTurnId = hostTurnIdSchema.parse(started.turnId);
      const readSnapshot = vi.spyOn(thread.session, "readSnapshot").mockResolvedValue({
        ok: false,
        error: { code: "nativeFailure", message: "Harness is gone", retryable: false },
      });

      await expect(
        value.coordinator.read({ threadId: started.threadId, view: "result" }),
      ).resolves.toMatchObject({
        status: "failed",
        turn: { turnId: started.turnId, status: "failed" },
        result: { availability: "unavailable", message: "process exited" },
      });

      // Only the marked terminal Turn may answer: not a different latest Turn…
      thread.turns = [...thread.turns, { id: "later-native-turn", status: "completed", items: [] }];
      await expect(
        value.coordinator.read({ threadId: started.threadId, view: "result" }),
      ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });

      // …nor the older Turn once a later start cleared the mark.
      thread.turns = thread.turns.slice(0, 1);
      thread.projectedTerminalTurnId = null;
      await expect(
        value.coordinator.read({ threadId: started.threadId, view: "result" }),
      ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });

      // A failed release during refresh is not an ordinary snapshot error.
      thread.projectedTerminalTurnId = hostTurnIdSchema.parse(started.turnId);
      readSnapshot.mockResolvedValueOnce({
        ok: false,
        error: { code: "invalidState", message: "Harness is gone", retryable: false },
      });
      vi.spyOn(thread.session, "close").mockRejectedValueOnce(new Error("native cleanup failed"));
      await expect(
        value.coordinator.read({ threadId: started.threadId, view: "result" }),
      ).rejects.toMatchObject({
        code: "INTERNAL_ERROR",
        message: expect.stringContaining("External Session shutdown could not be confirmed"),
        details: { externalThreadCode: -32075 },
      });
    } finally {
      await value.close();
    }
  });

  it("reads a pending steer replacement as running and keeps the delegation running", async () => {
    const value = await fixture(
      new FakeHarnessAdapter(harnessIdSchema.parse("pi")),
      async () => undefined,
      {},
      () => true,
    );
    try {
      const started = await value.coordinator.start({
        harnessId: "pi",
        task: "work",
        parentThreadId: "parent",
      });
      const thread = value.registered[0];
      if (!thread) throw new Error("delegated Thread was not registered");
      // Old Turn has ended; the replacement Turn has not started.
      thread.running = false;
      thread.activeTurnId = null;
      thread.turns = [{ id: started.turnId, status: "interrupted", items: [] }];
      // Parent inference must still see the Thread as the active caller.
      expect(value.coordinator.activeThreadIds()).toEqual([started.threadId]);

      await expect(
        value.coordinator.read({ threadId: started.threadId, view: "result" }),
      ).resolves.toMatchObject({ status: "running" });
      await expect(
        value.repository.getDelegationByChild(hostThreadIdSchema.parse(started.threadId)),
      ).resolves.toMatchObject({ status: "running" });
    } finally {
      await value.close();
    }
  });
  it("starts work for an external client as its own origin and lists it by that origin", async () => {
    const metadata = vi.fn(async () => undefined);
    const value = await fixture(undefined, metadata);
    try {
      await expect(
        value.coordinator.start({
          harnessId: "pi",
          task: "triage",
          parentThreadId: "client:grok-bot",
        }),
      ).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
        message: expect.stringContaining("--cwd"),
      });

      const input = {
        harnessId: "pi" as const,
        task: "triage issue 12",
        cwd: "/synthetic",
        parentThreadId: "client:grok-bot",
      };
      const result = await value.coordinator.start(input);
      expect(result).toMatchObject({ parentThreadId: "client:grok-bot", status: "running" });
      await expect(value.repository.find(result.threadId)).resolves.toMatchObject({
        title: "triage issue 12",
      });
      expect(metadata).not.toHaveBeenCalled();
      // A retry from the same client within the window returns the same child.
      await expect(value.coordinator.start(input)).resolves.toMatchObject({
        threadId: result.threadId,
      });
      await expect(
        value.coordinator.list({
          parentThreadId: "client:grok-bot",
          limit: 25,
          sort: "created-desc",
        }),
      ).resolves.toMatchObject({ threads: [{ threadId: result.threadId }] });
    } finally {
      await value.close();
    }
  });

  it("reports pending Questions in read and returns from wait without waiting", async () => {
    const value = await fixture();
    try {
      const started = await value.coordinator.start({
        harnessId: "pi",
        task: "work",
        parentThreadId: "parent",
      });
      value.pending.push({
        kind: "requestUserInput",
        interactionId: "interaction-1",
        turnId: started.turnId,
        request: {
          questions: [{ id: "decision", question: "Continue?", options: [{ label: "Continue" }] }],
        },
      });

      await expect(
        value.coordinator.read({ threadId: started.threadId, view: "result" }),
      ).resolves.toMatchObject({
        status: "running",
        pendingQuestions: [{ interactionId: "interaction-1" }],
      });
      // A pending Question is a ready condition, not a timeout.
      await expect(
        value.coordinator.wait({ threadId: started.threadId, view: "result", timeoutMs: 30_000 }),
      ).resolves.toMatchObject({
        timedOut: false,
        pendingQuestions: [{ interactionId: "interaction-1" }],
      });

      value.pending.length = 0;
      await expect(
        value.coordinator.wait({ threadId: started.threadId, view: "result", timeoutMs: 10 }),
      ).resolves.toMatchObject({ timedOut: true, pendingQuestions: [] });
    } finally {
      await value.close();
    }
  });

  it("reads and exports an unloaded external Thread cold without opening a Harness Session", async () => {
    const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const value = await fixture(adapter);
    try {
      const started = await value.coordinator.start({
        harnessId: "pi",
        task: "cold read task",
        parentThreadId: "parent",
      });
      const thread = value.registered[0];
      const session = adapter.sessions[0];
      if (!thread || !session) throw new Error("delegated Thread was not created");
      session.appendText("cold reply");
      session.succeedTurn();
      thread.running = false;
      thread.activeTurnId = null;
      const snapshot = await session.readSnapshot();
      if (!snapshot.ok) throw new Error(snapshot.error.message);
      await session.close();
      value.runtime.remove(thread.id);
      expect(value.runtime.get(thread.id)).toBeUndefined();

      const open = vi.spyOn(adapter, "open");
      const readSnapshot = vi.fn(async () => snapshot);
      adapter.readSnapshot = readSnapshot;

      const readResult = await value.coordinator.read({
        threadId: started.threadId,
        view: "messages",
      });
      expect(readResult).toMatchObject({
        threadId: started.threadId,
        harnessId: "pi",
        status: "completed",
        totalTurns: 1,
      });
      expect(JSON.stringify(readResult)).toContain("cold reply");

      const exported = await value.coordinator.exportThread({
        threadId: started.threadId,
        out: path.join(value.directory, "cold-export.json"),
      });
      expect(exported).toMatchObject({ harnessId: "pi", turns: 1, complete: true });
      expect(await readFile(exported.path, "utf8")).toContain("cold reply");

      expect(open).not.toHaveBeenCalled();
      expect(readSnapshot).toHaveBeenCalledTimes(2);
      expect(value.runtime.get(thread.id)).toBeUndefined();
    } finally {
      await value.close();
    }
  });

  it("reads an unloaded external Thread via ephemeral restore without pinning it or bumping updatedAt", async () => {
    const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-delegation-ephemeral-"));
    let now = new Date("2026-01-15T12:00:00.000Z");
    const store = new MappingStore({ directory, now: () => now });
    await store.initialize();
    const repository = new ExternalThreadRepository(store);
    const adapters = new Map<ExternalHarnessId, HarnessAdapter>([["pi", adapter]]);
    const runtime = new ExternalThreadRuntime({
      adapters,
      environment: {},
      repository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
    });
    const coordinator = new HarnessDelegationCoordinator({
      adapters,
      environment: {},
      externalRuntime: runtime,
      repository,
      registerExternalThread: (input) => runtime.register(input),
      startExternalTurn: async (thread, text, turnId) => {
        thread.running = true;
        thread.activeTurnId = hostTurnIdSchema.parse(turnId);
        const result = await thread.session.execute({
          type: "turn.start",
          turnId: hostTurnIdSchema.parse(turnId),
          input: [{ type: "text", text }],
        });
        if (!result.ok) throw new Error(result.error.message);
      },
      steerExternalTurn: async () => {
        throw new Error("unused");
      },
      notifyThreadStarted: async () => undefined,
      notifyTreeChanged: () => undefined,
      inspectOfficial: vi.fn(),
      readOfficial: vi.fn(),
      sendOfficial: vi.fn(),
      cancelOfficial: vi.fn(),
      startOfficial: vi.fn(),
      listOfficial: vi.fn(async () => ({ threads: [], nextCursor: null })),
      officialThreadMetadata: async () => ({}),
      activeOfficialParents: () => [],
      externalThreadBusy: (thread) => thread.running,
      externalQueueWaiting: () => false,
      pendingQuestions: () => [],
    });

    try {
      const started = await coordinator.start({
        harnessId: "pi",
        task: "historical task",
        cwd: "/synthetic",
        parentThreadId: "parent",
      });
      const thread = runtime.get(started.threadId);
      const session = adapter.sessions[0];
      if (!thread || !session) throw new Error("delegated Thread was not created");
      session.appendText("historical reply");
      session.succeedTurn();
      thread.running = false;
      thread.activeTurnId = null;
      const snapshot = await session.readSnapshot();
      if (!snapshot.ok) throw new Error(snapshot.error.message);
      await session.close();
      runtime.remove(thread.id);
      const before = await store.getThread(hostThreadIdSchema.parse(started.threadId));
      if (!before) throw new Error("stored Thread missing");
      // The completed historical Turn was not yet reconciled into MappingStore.
      expect(before.turnMappings).toHaveLength(0);

      // Advance the clock and ensure adapter has no stateless readSnapshot(), while resume reports
      // a distinct effective model so #restoredTransport triggers MappingStore.setTransportModelId
      // and alignSnapshot reconciles the missing historical Turn mapping.
      now = new Date("2026-08-01T00:00:00.000Z");
      expect(adapter.readSnapshot).toBeUndefined();
      const closeSpies: Array<ReturnType<typeof vi.spyOn>> = [];
      const secondaryModel = adapter.catalog.models[1]?.ref;
      if (!secondaryModel) throw new Error("missing secondary fake model");
      const realOpen = adapter.open.bind(adapter);
      vi.spyOn(adapter, "open").mockImplementation(async (input) => {
        if (input.kind === "resume") {
          const resumed = new FakeHarnessSession(
            adapter.harnessId,
            adapter.catalog,
            undefined,
            input.nativeRef,
            snapshot.value,
          );
          resumed.setStateForSnapshot({
            ...resumed.state,
            effectiveModel: secondaryModel,
          });
          closeSpies.push(vi.spyOn(resumed, "close"));
          return { ok: true, value: resumed };
        }
        return realOpen(input);
      });

      const readResult = await coordinator.read({
        threadId: started.threadId,
        view: "messages",
      });
      expect(readResult).toMatchObject({
        threadId: started.threadId,
        harnessId: "pi",
        status: "completed",
        totalTurns: 1,
      });
      expect(JSON.stringify(readResult)).toContain("historical reply");
      expect(closeSpies).toHaveLength(1);
      expect(closeSpies[0]).toHaveBeenCalledTimes(1);
      expect(runtime.get(started.threadId)).toBeUndefined();
      expect(runtime.values()).toEqual([]);
      expect(runtime.idleRelease.list()).toEqual([]);

      const after = await store.getThread(hostThreadIdSchema.parse(started.threadId));
      expect(after?.turnMappings).toHaveLength(1);
      expect(after?.updatedAt).toBe(before.updatedAt);
      expect(after?.transportModelId).not.toBe(before.transportModelId);

      // Stateless adapter.readSnapshot cold reads must also preserve updatedAt when repairing missing turns.
      now = new Date("2026-09-01T00:00:00.000Z");
      const firstTurn = snapshot.value.turns[0]!;
      adapter.readSnapshot = vi.fn(async () => ({
        ok: true as const,
        value: {
          ...snapshot.value,
          turns: [
            firstTurn,
            {
              ...firstTurn,
              nativeTurnRef: { ...firstTurn.nativeTurnRef, nativeTurnKey: "missing-historical-2" },
            },
          ],
        },
      }));
      const statelessRead = await coordinator.read({
        threadId: started.threadId,
        view: "messages",
      });
      expect(statelessRead.totalTurns).toBe(2);
      const afterStateless = await store.getThread(hostThreadIdSchema.parse(started.threadId));
      expect(afterStateless?.turnMappings).toHaveLength(2);
      expect(afterStateless?.updatedAt).toBe(before.updatedAt);
    } finally {
      runtime.clear();
      await repository.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("uses a 30s default nativeRef wait budget and cleans up provisional state when nativeRef times out", async () => {
    expect(DEFAULT_NATIVE_REF_TIMEOUT_MS).toBe(30_000);

    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-delegation-native-ref-"));
    const store = new MappingStore({ directory });
    await store.initialize();
    const repository = new ExternalThreadRepository(store);
    const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const adapters = new Map<ExternalHarnessId, HarnessAdapter>([
      [adapter.harnessId as ExternalHarnessId, adapter],
    ]);
    const runtime = new ExternalThreadRuntime({
      adapters,
      environment: {},
      repository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
    });

    let emitDelayMs: number | null = 25;
    const realOpen = adapter.open.bind(adapter);
    vi.spyOn(adapter, "open").mockImplementation(async (input) => {
      const opened = await realOpen(input);
      if (!opened.ok || input.kind !== "create") return opened;
      const deferredRef = opened.value.initialState.nativeRef;
      if (!deferredRef) throw new Error("missing fake nativeRef");
      Object.defineProperty(opened.value, "initialState", {
        value: {
          ...opened.value.initialState,
          nativeRef: undefined,
        },
        configurable: true,
      });
      return {
        ok: true,
        value: Object.assign(opened.value, {
          __deferredRef: deferredRef,
        }),
      };
    });

    const coordinator = new HarnessDelegationCoordinator({
      adapters,
      environment: {},
      externalRuntime: runtime,
      repository,
      registerExternalThread: (input) => runtime.register(input),
      startExternalTurn: async (thread, text, turnId) => {
        thread.running = true;
        thread.activeTurnId = hostTurnIdSchema.parse(turnId);
        const result = await thread.session.execute({
          type: "turn.start",
          turnId: hostTurnIdSchema.parse(turnId),
          input: [{ type: "text", text }],
        });
        if (!result.ok) throw new Error(result.error.message);
        if (emitDelayMs !== null) {
          const delay = emitDelayMs;
          const nativeRef = (
            thread.session as unknown as {
              __deferredRef: NonNullable<HarnessSessionState["nativeRef"]>;
            }
          ).__deferredRef;
          setTimeout(() => {
            void repository.commitNative(thread.id, nativeRef).then((committed) => {
              thread.record = committed;
              thread.stateObserver.update({
                ...thread.stateObserver.state,
                nativeRef,
              });
            });
          }, delay);
        }
      },
      steerExternalTurn: async () => {
        throw new Error("unused");
      },
      notifyThreadStarted: async () => undefined,
      notifyTreeChanged: () => undefined,
      inspectOfficial: vi.fn(),
      readOfficial: vi.fn(),
      sendOfficial: vi.fn(),
      cancelOfficial: vi.fn(),
      startOfficial: vi.fn(),
      listOfficial: vi.fn(async () => ({ threads: [], nextCursor: null })),
      officialThreadMetadata: async () => ({ cwd: directory }),
      activeOfficialParents: () => [],
      externalThreadBusy: (thread) => thread.running,
      externalQueueWaiting: () => false,
      pendingQuestions: () => [],
      nativeRefTimeoutMs: 120,
    });

    try {
      // Succeeds when a deferred nativeRef arrives within the configured budget.
      const started = await coordinator.start({
        parentThreadId: "client:local-cli",
        harnessId: "pi",
        cwd: directory,
        task: "hello after cold startup",
        requestId: "req-slow-startup-ok",
      });
      expect(started.status).toBe("running");

      // Fails cleanly and removes the provisional thread/delegation when nativeRef never arrives.
      emitDelayMs = null;
      await expect(
        coordinator.start({
          parentThreadId: "client:local-cli",
          harnessId: "pi",
          cwd: directory,
          task: "never commits nativeRef",
          requestId: "req-slow-startup-timeout",
        }),
      ).rejects.toThrow(/Timed out waiting for Harness Session state/u);

      expect(await repository.findDelegationByRequest("req-slow-startup-timeout")).toBeNull();
    } finally {
      runtime.clear();
      await repository.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("serializes concurrent resolve and readCold behind an in-flight delegated create without opening a second Session", async () => {
    const base = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const openCalls: string[] = [];
    let releaseOpen!: () => void;
    let openStarted!: () => void;
    let failOpen = false;
    const gateOpenStarted = () =>
      new Promise<void>((resolve) => {
        openStarted = resolve;
      });
    let waitForOpenStarted = gateOpenStarted();
    let pendingOpen = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    const adapter: HarnessAdapter = {
      harnessId: base.harnessId,
      get capabilities() {
        return base.capabilities;
      },
      checkAvailability: () => base.checkAvailability(),
      listModels: (cwd) => base.listModels(cwd),
      open: async (input) => {
        openCalls.push(input.kind);
        openStarted();
        await pendingOpen;
        if (failOpen) {
          return {
            ok: false,
            error: { code: "processFailed", message: "simulated open failure" },
          };
        }
        return base.open(input);
      },
    };
    const f = await fixture(adapter);
    try {
      let notifiedChildId: string | undefined;
      f.treeChanged.mockImplementation((threadId) => {
        notifiedChildId = threadId;
      });

      const startPromise = f.coordinator.start({
        parentThreadId: "client:local-cli",
        harnessId: "pi",
        cwd: f.directory,
        task: "concurrent resolve while open is pending",
        requestId: "req-concurrent-create-ok",
      });
      await waitForOpenStarted;
      expect(notifiedChildId).toBeTruthy();
      const childId = notifiedChildId!;
      expect(await f.store.getThread(childId)).toMatchObject({
        state: "creating",
        turnMappings: [],
      });
      expect((await f.store.getThread(childId))?.nativeSessionRef).toBeUndefined();

      let resolveSettled = false;
      let readColdSettled = false;
      const resolvePromise = f.runtime.resolve(childId).finally(() => {
        resolveSettled = true;
      });
      const readColdPromise = f.runtime.readCold(childId).finally(() => {
        readColdSettled = true;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(resolveSettled).toBe(false);
      expect(readColdSettled).toBe(false);
      expect(openCalls).toEqual(["create"]);

      releaseOpen();
      const [started, resolved, cold] = await Promise.all([
        startPromise,
        resolvePromise,
        readColdPromise,
      ]);
      expect(openCalls).toEqual(["create"]);
      expect(started.threadId).toBe(childId);
      expect(resolved.kind).toBe("external");
      expect(cold.kind).toBe("loaded");
      if (resolved.kind === "external" && cold.kind === "loaded") {
        expect(resolved.thread.session).toBe(base.sessions[0]);
        expect(cold.thread.session).toBe(resolved.thread.session);
      }

      // If the in-flight create fails, waiting resolve() must see the cleaned-up record, not recreate.
      failOpen = true;
      notifiedChildId = undefined;
      waitForOpenStarted = gateOpenStarted();
      pendingOpen = new Promise<void>((resolve) => {
        releaseOpen = resolve;
      });
      const failedStart = f.coordinator.start({
        parentThreadId: "client:local-cli",
        harnessId: "pi",
        cwd: f.directory,
        task: "concurrent resolve while failing open is pending",
        requestId: "req-concurrent-create-fail",
      });
      await waitForOpenStarted;
      const failedChildId = notifiedChildId!;
      const failedResolve = f.runtime.resolve(failedChildId);
      releaseOpen();
      await expect(failedStart).rejects.toMatchObject({ code: "DELEGATION_FAILED" });
      expect(await failedResolve).toEqual({ kind: "official" });
      expect(openCalls).toEqual(["create", "create"]);
    } finally {
      await f.close();
    }
  });
});
