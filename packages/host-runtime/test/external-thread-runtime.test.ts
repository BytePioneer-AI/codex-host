import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type {
  HarnessAdapter,
  HarnessInspection,
  HostThreadSnapshot,
  OpenSessionInput,
} from "@codexhost/harness-adapter";
import { FakeHarnessAdapter, FakeHarnessSession } from "@codexhost/harness-adapter/testing";
import { BrokeredHarnessAdapter, startHarnessBrokerServer } from "@codexhost/harness-broker";
import { MappingStore, type StoredThreadRecordV1 } from "@codexhost/mapping-store";
import {
  harnessIdSchema,
  harnessModelRefSchema,
  encodeHarnessPluginRoute,
  harnessPermissionModeCatalogSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  hostTurnIdSchema,
  hostThreadIdSchema,
  nativeSessionRefSchema,
  nativeTurnRefSchema,
} from "@codexhost/shared-contracts";
import {
  decodeExternalTransportSelection,
  encodeExternalTransportSelection,
  type ExternalHarnessId,
} from "@codexhost/protocol-core";
import { describe, expect, it, vi } from "vitest";

import { boundDelegationToken } from "../src/bearer-token.js";
import { estimateColdHistoryEntryBytes } from "../src/cold-history-cache.js";
import { ExternalThreadRepository } from "../src/external-thread-repository.js";
import {
  ConcurrencyGate,
  ExternalThreadRuntime,
  type ExternalThread,
} from "../src/external-thread-runtime.js";
import { HarnessSessionImporter } from "../src/harness-session-import.js";

const harnessId = harnessIdSchema.parse("pi");
const hostThreadId = hostThreadIdSchema.parse("thread-1");

function record(): StoredThreadRecordV1 {
  return {
    formatVersion: 1,
    revision: 1,
    hostThreadId,
    createRequestId: "create-1",
    harnessId,
    state: "ready",
    nativeSessionRef: nativeSessionRefSchema.parse({
      harnessId,
      nativeSessionId: "native-1",
      formatVersion: 1,
    }),
    cwd: "/synthetic",
    title: "Pi Thread",
    archived: false,
    transportModelId: "codexhost/pi-native",
    ephemeral: false,
    historyMode: "legacy",
    turnMappings: [],
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T01:00:00.000Z",
  } as StoredThreadRecordV1;
}

describe("ExternalThreadRuntime delete", () => {
  it("waits for output consumption to finish before removing the mapping and Session owner", async () => {
    const adapter = new FakeHarnessAdapter(harnessId);
    const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!opened.ok) throw new Error(opened.error.message);
    const close = vi.spyOn(opened.value, "close");
    const outputDrained = Promise.withResolvers<undefined>();
    const removeThread = vi.fn(async () => undefined);
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["pi", adapter]]),
      repository: { removeThread } as unknown as ExternalThreadRepository,
      consumeOutputs: () => outputDrained.promise,
      diagnose: () => undefined,
    });
    const thread = runtime.register({
      record: record(),
      session: opened.value,
      sessionId: hostThreadId,
      thread: { id: hostThreadId },
      turns: [],
    });
    const deleting = runtime.deleteThread(hostThreadId);
    try {
      await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
      expect(removeThread).not.toHaveBeenCalled();
      expect(runtime.get(hostThreadId)).toBe(thread);
    } finally {
      outputDrained.resolve(undefined);
      await deleting;
    }
    expect(removeThread).toHaveBeenCalledWith(hostThreadId);
    expect(runtime.get(hostThreadId)).toBeUndefined();
  });
});

describe("ExternalThreadRuntime terminal identity", () => {
  it("reports the persistence cause and recovers after a transient failure", async () => {
    const adapter = new FakeHarnessAdapter(harnessId);
    const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!opened.ok) throw new Error(opened.error.message);
    const persistTurn = vi
      .fn()
      .mockRejectedValueOnce(new Error("Turn identity mapping conflicts"))
      .mockResolvedValueOnce(record());
    const diagnostics: unknown[] = [];
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["pi", adapter]]),
      repository: { persistTurn } as unknown as ExternalThreadRepository,
      consumeOutputs: async () => undefined,
      diagnose: (error) => diagnostics.push(error),
    });
    const thread = runtime.register({
      record: record(),
      session: opened.value,
      sessionId: hostThreadId,
      thread: { id: hostThreadId },
      turns: [],
    });
    const nativeTurnRef = nativeTurnRefSchema.parse({
      harnessId,
      nativeSessionId: "native-1",
      nativeTurnKey: "turn:1",
      formatVersion: 1,
    });

    const first = await runtime.persistTerminalIdentity(thread, {
      type: "turn.completed",
      turnId: hostTurnIdSchema.parse("turn-1"),
      nativeTurnRef,
      outcome: { status: "succeeded" },
    });

    expect(first).toBeInstanceOf(Error);
    expect(first?.message).toContain(
      "External Turn identity could not be persisted: Turn identity mapping conflicts",
    );
    expect(thread.persistenceError).toBe(first);
    expect(diagnostics).toEqual([first]);

    const retry = await runtime.persistTerminalIdentity(thread, {
      type: "turn.completed",
      turnId: hostTurnIdSchema.parse("turn-2"),
      nativeTurnRef: nativeTurnRefSchema.parse({
        ...nativeTurnRef,
        nativeTurnKey: "turn:2",
      }),
      outcome: { status: "succeeded" },
    });

    expect(retry).toBeNull();
    expect(persistTurn).toHaveBeenCalledTimes(2);
    expect(thread.persistenceError).toBeNull();
  });
});

describe("ExternalThreadRuntime register", () => {
  it("exposes the requested create Model before the Session publishes state", async () => {
    const adapter = new FakeHarnessAdapter(harnessId);
    const model = adapter.catalog.models[1]?.ref;
    const thinkingOptionId = harnessThinkingOptionIdSchema.parse("low");
    if (!model) throw new Error("Fake catalog has no secondary Model");
    const opened = await adapter.open({
      kind: "create",
      cwd: "/synthetic",
      model,
      thinkingOptionId,
    });
    if (!opened.ok) throw new Error(opened.error.message);
    Object.defineProperty(opened.value, "initialState", { configurable: true, value: {} });

    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["pi", adapter]]),
      repository: { find: async () => null } as unknown as ExternalThreadRepository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
    });
    const thread = runtime.register({
      record: record(),
      session: opened.value,
      sessionId: hostThreadId,
      thread: { id: hostThreadId },
      turns: [],
      requestedModel: model,
      requestedThinkingOptionId: thinkingOptionId,
    });

    expect(thread.stateObserver.state).toMatchObject({
      effectiveModel: model,
      effectiveThinkingOptionId: thinkingOptionId,
    });
  });

  it("prefers confirmed initialState over requested values when both are present", async () => {
    const adapter = new FakeHarnessAdapter(harnessId);
    const requestedModel = adapter.catalog.models[0]?.ref;
    const confirmedModel = adapter.catalog.models[1]?.ref;
    const requestedThinking = harnessThinkingOptionIdSchema.parse("low");
    const confirmedThinking = harnessThinkingOptionIdSchema.parse("high");
    const requestedMode = harnessPermissionModeIdSchema.parse("ask");
    const confirmedMode = harnessPermissionModeIdSchema.parse("bypass");
    if (!requestedModel || !confirmedModel) throw new Error("Fake catalog needs two Models");
    const opened = await adapter.open({
      kind: "create",
      cwd: "/synthetic",
      model: confirmedModel,
      thinkingOptionId: confirmedThinking,
    });
    if (!opened.ok) throw new Error(opened.error.message);
    Object.defineProperty(opened.value, "initialState", {
      configurable: true,
      value: {
        ...opened.value.initialState,
        effectiveModel: confirmedModel,
        effectiveThinkingOptionId: confirmedThinking,
        effectivePermissionModeId: confirmedMode,
      },
    });

    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["pi", adapter]]),
      repository: { find: async () => null } as unknown as ExternalThreadRepository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
    });
    const thread = runtime.register({
      record: record(),
      session: opened.value,
      sessionId: hostThreadId,
      thread: { id: hostThreadId },
      turns: [],
      requestedModel,
      requestedThinkingOptionId: requestedThinking,
      requestedPermissionModeId: requestedMode,
    });

    expect(thread.stateObserver.state).toMatchObject({
      effectiveModel: confirmedModel,
      effectiveThinkingOptionId: confirmedThinking,
      effectivePermissionModeId: confirmedMode,
    });
    expect(thread.requestedModel).toEqual(confirmedModel);
    expect(thread.requestedThinkingOptionId).toBe(confirmedThinking);
    expect(thread.requestedPermissionModeId).toBe(confirmedMode);
  });

  it("does not restore requested Thinking when confirmed initialState reports no Thinking options", async () => {
    const adapter = new FakeHarnessAdapter(harnessId);
    const confirmedModel = adapter.catalog.models[0]?.ref;
    const requestedThinking = harnessThinkingOptionIdSchema.parse("high");
    const confirmedMode = harnessPermissionModeIdSchema.parse("bypass");
    if (!confirmedModel) throw new Error("Fake catalog has no default Model");
    const opened = await adapter.open({
      kind: "create",
      cwd: "/synthetic",
      model: confirmedModel,
    });
    if (!opened.ok) throw new Error(opened.error.message);
    Object.defineProperty(opened.value, "initialState", {
      configurable: true,
      value: {
        nativeRef: opened.value.initialState.nativeRef,
        effectiveModel: confirmedModel,
        availableThinkingOptions: [],
        effectivePermissionModeId: confirmedMode,
      },
    });

    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["pi", adapter]]),
      repository: { find: async () => null } as unknown as ExternalThreadRepository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
    });
    const thread = runtime.register({
      record: record(),
      session: opened.value,
      sessionId: hostThreadId,
      thread: { id: hostThreadId },
      turns: [],
      requestedModel: confirmedModel,
      requestedThinkingOptionId: requestedThinking,
    });

    expect(thread.stateObserver.state.effectiveThinkingOptionId).toBeUndefined();
    expect(thread.stateObserver.state.availableThinkingOptions).toEqual([]);
    expect(thread.requestedThinkingOptionId).toBeUndefined();
  });

  it.each(["current", "legacy", "unavailable", "catalog offline"])(
    "restores an OMP Thread with a saved Model (%s)",
    async (storedModel) => {
      const ompHarnessId = harnessIdSchema.parse("omp");
      const permissionModes = harnessPermissionModeCatalogSchema.parse({
        modes: [
          { id: "always-ask", label: "Always ask" },
          { id: "write", label: "Write" },
          { id: "yolo", label: "Full access" },
        ],
        defaultModeId: "yolo",
      });
      const catalog = new FakeHarnessAdapter(ompHarnessId).catalog;
      const adapter = new FakeHarnessAdapter(
        ompHarnessId,
        catalog,
        true,
        true,
        null,
        permissionModes,
      );
      const writeMode = harnessPermissionModeIdSchema.parse("write");
      const created = await adapter.open({
        kind: "create",
        cwd: "/synthetic",
        permissionModeId: writeMode,
      });
      if (!created.ok) throw new Error(created.error.message);

      const nativeRef = created.value.initialState.nativeRef;
      const actualModel = created.value.initialState.effectiveModel;
      const actualThinking = created.value.initialState.effectiveThinkingOptionId;
      const staleModel = adapter.catalog.models[1]?.ref;
      if (!nativeRef || !actualModel || !actualThinking || !staleModel) {
        throw new Error("Fake OMP Session did not expose the expected configuration state");
      }

      Object.assign(adapter, {
        normalizeStoredModelRef: (ref: { id: string }) =>
          ref.id === "legacy-model" ? staleModel : undefined,
      });
      const open = vi.spyOn(adapter, "open");
      if (storedModel === "catalog offline") {
        vi.spyOn(adapter, "inspect").mockRejectedValueOnce(new Error("Catalog unavailable"));
      }
      const savedModelIsCurrent = storedModel === "current" || storedModel === "catalog offline";
      const savedCarrier = savedModelIsCurrent
        ? encodeExternalTransportSelection("omp", {
            model: staleModel,
            thinkingOptionId: harnessThinkingOptionIdSchema.parse("low"),
          })
        : storedModel === "legacy"
          ? "codexhost/omp-native@legacy-model@low"
          : "codexhost/omp-native@retired-model@low";
      let stored: StoredThreadRecordV1 = {
        ...record(),
        harnessId: ompHarnessId,
        nativeSessionRef: nativeRef,
        transportModelId: savedCarrier,
        historyMode: "legacy",
      };
      const setTransportModelId = vi.fn(
        async (_threadId: string, transportModelId: string): Promise<StoredThreadRecordV1> => {
          stored = { ...stored, transportModelId };
          return stored;
        },
      );
      const repository = {
        find: async () => stored,
        alignSnapshot: async (current: StoredThreadRecordV1) => ({ record: current, turns: [] }),
        sessionTreeId: async () => hostThreadId,
        setTransportModelId,
      } as unknown as ExternalThreadRepository;
      const runtime = new ExternalThreadRuntime({
        adapters: new Map<ExternalHarnessId, FakeHarnessAdapter>([["omp", adapter]]),
        repository,
        consumeOutputs: async () => undefined,
        diagnose: () => undefined,
      });

      const resolved = await runtime.resolve(hostThreadId);

      expect(resolved.kind).toBe("external");
      if (resolved.kind !== "external") return;
      expect(resolved.thread.stateObserver.state).toMatchObject({
        effectiveModel: actualModel,
        effectiveThinkingOptionId: actualThinking,
      });
      const effectiveTransportModelId = encodeHarnessPluginRoute({
        harnessId: ompHarnessId,
        model: actualModel,
        thinkingOptionId: actualThinking,
        permissionModeId: writeMode,
      });
      expect(resolved.thread.transportModelId).toBe(effectiveTransportModelId);
      const resumed = open.mock.calls[0]?.[0];
      expect(resumed?.kind).toBe("resume");
      if (resumed?.kind !== "resume") throw new Error("Expected to resume the Thread");
      expect(resumed.model).toEqual(storedModel === "unavailable" ? undefined : staleModel);
      expect(resumed.thinkingOptionId).toBe(storedModel === "unavailable" ? undefined : "low");
      expect(resolved.thread.preserveStoredModelOnFallback).toBe(
        storedModel === "unavailable" || storedModel === "catalog offline",
      );
      if (storedModel === "current") {
        expect(resolved.thread.record.transportModelId).toBe(effectiveTransportModelId);
        expect(setTransportModelId).toHaveBeenCalledWith(hostThreadId, effectiveTransportModelId);
      } else {
        expect(resolved.thread.record.transportModelId).toBe(savedCarrier);
        expect(setTransportModelId).not.toHaveBeenCalled();
      }

      await adapter.close();
    },
  );

  it("does not restore persisted Thinking when live OMP state omits it", async () => {
    const ompHarnessId = harnessIdSchema.parse("omp");
    const adapter = new FakeHarnessAdapter(ompHarnessId);
    const created = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!created.ok) throw new Error(created.error.message);

    const session = created.value;
    const nativeRef = session.initialState.nativeRef;
    const actualModel = session.initialState.effectiveModel;
    const staleThinking = harnessThinkingOptionIdSchema.parse("low");
    if (!nativeRef || !actualModel || !(session instanceof FakeHarnessSession)) {
      throw new Error("Fake OMP Session did not expose the expected configuration state");
    }
    session.setStateForSnapshot({ nativeRef, effectiveModel: actualModel });

    const staleTransportModelId = encodeExternalTransportSelection("omp", {
      model: actualModel,
      thinkingOptionId: staleThinking,
    });
    const stored: StoredThreadRecordV1 = {
      ...record(),
      harnessId: ompHarnessId,
      nativeSessionRef: nativeRef,
      transportModelId: staleTransportModelId,
      historyMode: "legacy",
    } as StoredThreadRecordV1;
    const repository = {
      find: async () => stored,
      alignSnapshot: async (current: StoredThreadRecordV1) => ({ record: current, turns: [] }),
      sessionTreeId: async () => hostThreadId,
      setTransportModelId: async (_threadId: string, transportModelId: string) => ({
        ...stored,
        transportModelId,
      }),
    } as unknown as ExternalThreadRepository;
    const runtime = new ExternalThreadRuntime({
      adapters: new Map<ExternalHarnessId, FakeHarnessAdapter>([["omp", adapter]]),
      repository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
    });

    const resolved = await runtime.resolve(hostThreadId);

    expect(resolved.kind).toBe("external");
    if (resolved.kind !== "external") return;
    expect(resolved.thread.stateObserver.state).toMatchObject({
      effectiveModel: actualModel,
    });
    expect(resolved.thread.stateObserver.state.effectiveThinkingOptionId).toBeUndefined();
    expect(resolved.thread.requestedThinkingOptionId).toBeUndefined();
    expect(resolved.thread.transportModelId).toBe(
      encodeHarnessPluginRoute({ harnessId: ompHarnessId, model: actualModel }),
    );

    await adapter.close();
  });

  it("keeps OMP restore successful when live selection persistence fails", async () => {
    const ompHarnessId = harnessIdSchema.parse("omp");
    const adapter = new FakeHarnessAdapter(ompHarnessId);
    const created = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!created.ok) throw new Error(created.error.message);

    const nativeRef = created.value.initialState.nativeRef;
    const actualModel = created.value.initialState.effectiveModel;
    const actualThinking = created.value.initialState.effectiveThinkingOptionId;
    const staleModel = adapter.catalog.models[1]?.ref;
    if (!nativeRef || !actualModel || !actualThinking || !staleModel) {
      throw new Error("Fake OMP Session did not expose the expected configuration state");
    }

    const staleTransportModelId = encodeExternalTransportSelection("omp", {
      model: staleModel,
      thinkingOptionId: harnessThinkingOptionIdSchema.parse("low"),
    });
    const setTransportModelId = vi.fn(async () => {
      throw new Error("synthetic mapping persistence failure");
    });
    const diagnose = vi.fn();
    const stored: StoredThreadRecordV1 = {
      ...record(),
      harnessId: ompHarnessId,
      nativeSessionRef: nativeRef,
      transportModelId: staleTransportModelId,
      historyMode: "legacy",
    } as StoredThreadRecordV1;
    const repository = {
      find: async () => stored,
      alignSnapshot: async (current: StoredThreadRecordV1) => ({ record: current, turns: [] }),
      sessionTreeId: async () => hostThreadId,
      setTransportModelId,
    } as unknown as ExternalThreadRepository;
    const runtime = new ExternalThreadRuntime({
      adapters: new Map<ExternalHarnessId, FakeHarnessAdapter>([["omp", adapter]]),
      repository,
      consumeOutputs: async () => undefined,
      diagnose,
    });

    const resolved = await runtime.resolve(hostThreadId);

    expect(resolved.kind).toBe("external");
    if (resolved.kind !== "external") return;
    expect(resolved.thread.stateObserver.state).toMatchObject({
      effectiveModel: actualModel,
      effectiveThinkingOptionId: actualThinking,
    });
    expect(resolved.thread.record.transportModelId).toBe(staleTransportModelId);
    expect(resolved.thread.transportModelId).toBe(
      encodeHarnessPluginRoute({
        harnessId: ompHarnessId,
        model: actualModel,
        thinkingOptionId: actualThinking,
      }),
    );
    expect(setTransportModelId).toHaveBeenCalledOnce();
    expect(diagnose).toHaveBeenCalledWith(expect.any(Error));

    await adapter.close();
  });

  it("uses live OpenCode Permission Mode when the persisted selection is stale", async () => {
    const openCodeHarnessId = harnessIdSchema.parse("opencode");
    const permissionModes = harnessPermissionModeCatalogSchema.parse({
      modes: [
        { id: "default", label: "Default" },
        { id: "ask", label: "Ask" },
      ],
      defaultModeId: "default",
    });
    const defaultMode = harnessPermissionModeIdSchema.parse("default");
    const askMode = harnessPermissionModeIdSchema.parse("ask");
    const adapter = new FakeHarnessAdapter(
      openCodeHarnessId,
      undefined,
      true,
      true,
      null,
      permissionModes,
    );
    const model = adapter.catalog.defaultModel;
    if (!model) throw new Error("Fake OpenCode catalog has no default Model");
    const created = await adapter.open({
      kind: "create",
      cwd: "/synthetic",
      model,
      permissionModeId: askMode,
    });
    if (
      !created.ok ||
      !created.value.initialState.nativeRef ||
      !(created.value instanceof FakeHarnessSession)
    ) {
      throw new Error("Fake OpenCode Session did not open");
    }
    created.value.rejectNextPermissionModeSelection({
      code: "nativeFailure",
      message: "OpenCode did not confirm the requested Permission Mode",
      retryable: false,
    });
    const execute = vi.spyOn(created.value, "execute");
    const stored: StoredThreadRecordV1 = {
      ...record(),
      harnessId: openCodeHarnessId,
      nativeSessionRef: created.value.initialState.nativeRef,
      title: "OpenCode Thread",
      transportModelId: encodeExternalTransportSelection("opencode", {
        model,
        permissionModeId: defaultMode,
      }),
    } as StoredThreadRecordV1;
    const setTransportModelId = vi.fn(
      async (_threadId: string, transportModelId: string): Promise<StoredThreadRecordV1> => ({
        ...stored,
        transportModelId,
      }),
    );
    const repository = {
      find: async () => stored,
      alignSnapshot: async () => ({ record: stored, turns: [] }),
      sessionTreeId: async () => hostThreadId,
      setTransportModelId,
    } as unknown as ExternalThreadRepository;
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["opencode", adapter]]),
      repository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
    });

    const resolved = await runtime.resolve(hostThreadId);

    expect(resolved.kind).toBe("external");
    if (resolved.kind !== "external") throw new Error("OpenCode Thread did not restore");
    const liveThinking = created.value.initialState.effectiveThinkingOptionId;
    expect(execute).not.toHaveBeenCalled();
    expect(resolved.thread.stateObserver.state.effectivePermissionModeId).toBe(askMode);
    const route = encodeHarnessPluginRoute({
      harnessId: adapter.harnessId,
      model,
      permissionModeId: askMode,
      ...(liveThinking ? { thinkingOptionId: liveThinking } : {}),
    });
    expect(resolved.thread.transportModelId).toBe(route);
    expect(setTransportModelId).toHaveBeenCalledWith(hostThreadId, route);

    await adapter.close();
  });

  it.each(["auto", "always-approve"] as const)(
    "restores a Grok Thread whose mapping stores %s Permission Mode",
    async (storedModeId) => {
      const grokHarnessId = harnessIdSchema.parse("grok");
      const permissionModes = harnessPermissionModeCatalogSchema.parse({
        modes: [
          { id: "ask", label: "Ask" },
          { id: "auto", label: "Auto" },
          { id: "always-approve", label: "Always approve", dangerous: true },
        ],
        defaultModeId: "ask",
      });
      const defaultMode = harnessPermissionModeIdSchema.parse("ask");
      const storedMode = harnessPermissionModeIdSchema.parse(storedModeId);
      const adapter = new FakeHarnessAdapter(
        grokHarnessId,
        undefined,
        true,
        true,
        null,
        permissionModes,
        false,
        "live",
      );
      const model = adapter.catalog.defaultModel;
      if (!model) throw new Error("Fake Grok catalog has no default Model");
      const created = await adapter.open({
        kind: "create",
        cwd: "/synthetic",
        model,
        permissionModeId: defaultMode,
      });
      if (!created.ok || !created.value.initialState.nativeRef) {
        throw new Error("Fake Grok Session did not open");
      }
      const session = created.value;
      if (!(session instanceof FakeHarnessSession)) {
        throw new Error("Fake Grok Session did not expose snapshot state");
      }
      const stored: StoredThreadRecordV1 = {
        ...record(),
        harnessId: grokHarnessId,
        nativeSessionRef: created.value.initialState.nativeRef,
        title: "Grok Thread",
        transportModelId: encodeExternalTransportSelection("grok", {
          model,
          permissionModeId: storedMode,
        }),
      } as StoredThreadRecordV1;
      const execute = vi.spyOn(session, "execute");
      const repository = {
        find: async () => stored,
        alignSnapshot: async () => ({ record: stored, turns: [] }),
        sessionTreeId: async () => hostThreadId,
      } as unknown as ExternalThreadRepository;
      const open = vi.fn(async (input: OpenSessionInput) => {
        if (input.kind === "resume" && input.permissionModeId) {
          session.setStateForSnapshot({
            ...session.state,
            effectivePermissionModeId: input.permissionModeId,
          });
        }
        return adapter.open(input);
      });
      const restoringAdapter: HarnessAdapter = {
        harnessId: adapter.harnessId,
        inspect: (input): Promise<HarnessInspection> => adapter.inspect(input),
        open,
        close: () => adapter.close(),
      };
      const runtime = new ExternalThreadRuntime({
        adapters: new Map([["grok", restoringAdapter]]),
        environment: {
          CODEXHOST_CLI_PATH: "/opt/codexhost",
          CODEXHOST_RUNTIME_ENDPOINT: "http://127.0.0.1:43123",
          CODEXHOST_RUNTIME_TOKEN: "token",
        },
        repository,
        consumeOutputs: async () => undefined,
        diagnose: () => undefined,
      });

      const resolved = await runtime.resolve(hostThreadId);

      expect(resolved.kind).toBe("external");
      if (resolved.kind !== "external") throw new Error("Grok Thread did not restore");
      expect(execute).not.toHaveBeenCalled();
      expect(session.capabilities.configuration.permissionModeScope).toBe("live");
      expect(resolved.thread.stateObserver.state.effectivePermissionModeId).toBe(storedMode);
      expect(resolved.thread.record.transportModelId).toBe(
        encodeExternalTransportSelection("grok", { model, permissionModeId: storedMode }),
      );
      expect(open).toHaveBeenCalledWith(
        expect.objectContaining({
          permissionModeId: storedMode,
          environment: expect.objectContaining({
            CODEXHOST_CLI_PATH: "/opt/codexhost",
            CODEXHOST_RUNTIME_ENDPOINT: "http://127.0.0.1:43123",
            CODEXHOST_RUNTIME_TOKEN: boundDelegationToken("token", hostThreadId),
            CODEXHOST_THREAD_ID: hostThreadId,
          }),
        }),
      );

      await adapter.close();
    },
  );
});

describe("ExternalThreadRuntime unavailable Session recovery", () => {
  it("restores after a faulted idle Session instead of reusing it", async () => {
    const adapter = new FakeHarnessAdapter(harnessId);
    const created = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!created.ok) throw new Error(created.error.message);
    const session = created.value;
    if (!(session instanceof FakeHarnessSession)) throw new Error("expected FakeHarnessSession");
    const nativeRef = session.initialState.nativeRef;
    if (!nativeRef) throw new Error("missing nativeRef");

    const stored: StoredThreadRecordV1 = {
      ...record(),
      nativeSessionRef: nativeRef,
    };
    const repository = {
      find: async () => stored,
      alignSnapshot: async (current: StoredThreadRecordV1) => ({ record: current, turns: [] }),
      sessionTreeId: async () => hostThreadId,
      setTransportModelId: async (_threadId: string, transportModelId: string) => ({
        ...stored,
        transportModelId,
      }),
    } as unknown as ExternalThreadRepository;
    // Fake Adapter resumes the same object; real adapters reopen a process.
    const realOpen = adapter.open.bind(adapter);
    const open = vi.spyOn(adapter, "open").mockImplementation(async (input) => {
      if (input.kind === "resume") {
        return realOpen({
          kind: "create",
          cwd: input.cwd,
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.thinkingOptionId !== undefined
            ? { thinkingOptionId: input.thinkingOptionId }
            : {}),
          ...(input.permissionModeId !== undefined
            ? { permissionModeId: input.permissionModeId }
            : {}),
        });
      }
      return realOpen(input);
    });
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["pi", adapter]]),
      repository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
    });

    const first = await runtime.resolve(hostThreadId);
    expect(first.kind).toBe("external");
    if (first.kind !== "external") return;
    expect(first.historyFresh).toBe(true);
    const opensAfterFirst = open.mock.calls.length;
    const live = first.thread.session;
    if (!(live instanceof FakeHarnessSession)) throw new Error("expected FakeHarnessSession");

    live.fault({
      code: "processExited",
      message: "Claude Code Session became unavailable",
      retryable: false,
    });
    runtime.markSessionUnavailable(first.thread);
    await runtime.discardUnavailableIdle(first.thread);
    expect(runtime.get(hostThreadId)).toBeUndefined();

    const second = await runtime.resolve(hostThreadId);
    expect(second.kind).toBe("external");
    if (second.kind !== "external") return;
    expect(second.historyFresh).toBe(true);
    expect(second.thread).not.toBe(first.thread);
    expect(second.thread.sessionUnavailable).toBe(false);
    expect(open.mock.calls.length).toBeGreaterThan(opensAfterFirst);
    await expect(runtime.refresh(second.thread)).resolves.toBeNull();

    await adapter.close();
  });

  it("retains and logs sanitized resume failure diagnostics instead of only the generic error", async () => {
    const adapter = new FakeHarnessAdapter(harnessId);
    const stored: StoredThreadRecordV1 = { ...record(), cwd: process.cwd() };
    const open = vi.spyOn(adapter, "open").mockResolvedValue({
      ok: false,
      error: {
        code: "nativeFailure",
        message: "Doubao session/load failed: api_key=fixture-value-123",
        stderrTail: "upstream reset /Users/alice/.doubao/doubao.log Bearer fake-bearer-token-1",
        retryable: false,
      },
    });
    const diagnostics: unknown[] = [];
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["pi", adapter]]),
      repository: {
        find: async () => stored,
        alignSnapshot: async (current: StoredThreadRecordV1) => ({ record: current, turns: [] }),
        sessionTreeId: async () => hostThreadId,
        setTransportModelId: async (_threadId: string, transportModelId: string) => ({
          ...stored,
          transportModelId,
        }),
      } as unknown as ExternalThreadRepository,
      consumeOutputs: async () => undefined,
      diagnose: (error) => diagnostics.push(error),
    });

    const resolved = await runtime.resolve(hostThreadId);
    expect(resolved).toMatchObject({
      kind: "error",
      error: { code: -32076, message: "External Thread resume failed" },
    });
    if (resolved.kind !== "error") return;
    expect(resolved.error.diagnostic).toContain("message: Doubao session/load failed");
    expect(resolved.error.diagnostic).toContain("stderr: upstream reset");
    expect(resolved.error.diagnostic).toContain("[home]/.doubao/doubao.log");
    expect(resolved.error.diagnostic).not.toContain("fixture-value-123");
    expect(resolved.error.diagnostic).not.toContain("fake-bearer-token-1");

    expect(open).toHaveBeenCalledTimes(1);
    expect(diagnostics).toHaveLength(1);
    const logged = String(diagnostics[0]);
    expect(logged).toContain(
      "External Thread resume failed (threadId=thread-1, externalThreadCode=-32076)",
    );
    expect(logged).toContain("Doubao session/load failed");
    expect(logged).toContain("upstream reset");
    expect(logged).not.toContain("fixture-value-123");
    expect(logged).not.toContain("fake-bearer-token-1");
    await adapter.close();
  });

  it("revives in place from refresh when readSnapshot returns invalidState", async () => {
    const adapter = new FakeHarnessAdapter(harnessId);
    const created = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!created.ok) throw new Error(created.error.message);
    const session = created.value;
    if (!(session instanceof FakeHarnessSession)) throw new Error("expected FakeHarnessSession");
    const nativeRef = session.initialState.nativeRef;
    if (!nativeRef) throw new Error("missing nativeRef");

    const stored: StoredThreadRecordV1 = {
      ...record(),
      nativeSessionRef: nativeRef,
    };
    const repository = {
      find: async () => stored,
      alignSnapshot: async (current: StoredThreadRecordV1) => ({ record: current, turns: [] }),
      sessionTreeId: async () => hostThreadId,
      setTransportModelId: async (_threadId: string, transportModelId: string) => ({
        ...stored,
        transportModelId,
      }),
    } as unknown as ExternalThreadRepository;
    const realOpen = adapter.open.bind(adapter);
    vi.spyOn(adapter, "open").mockImplementation(async (input) => {
      if (input.kind === "resume") {
        return realOpen({
          kind: "create",
          cwd: input.cwd,
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.thinkingOptionId !== undefined
            ? { thinkingOptionId: input.thinkingOptionId }
            : {}),
          ...(input.permissionModeId !== undefined
            ? { permissionModeId: input.permissionModeId }
            : {}),
        });
      }
      return realOpen(input);
    });
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["pi", adapter]]),
      repository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
    });

    const resolved = await runtime.resolve(hostThreadId);
    expect(resolved.kind).toBe("external");
    if (resolved.kind !== "external") return;
    const thread = resolved.thread;
    const live = thread.session;
    if (!(live instanceof FakeHarnessSession)) throw new Error("expected FakeHarnessSession");
    live.fault({ code: "processExited", message: "gone", retryable: false });

    await expect(runtime.refresh(thread)).resolves.toBeNull();
    expect(thread.sessionUnavailable).toBe(false);
    expect(thread.session).not.toBe(live);
    expect(runtime.get(hostThreadId)).toBe(thread);

    await adapter.close();
  });

  it("serializes concurrent refresh revivals to a single resume", async () => {
    const adapter = new FakeHarnessAdapter(harnessId);
    const created = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!created.ok) throw new Error(created.error.message);
    const session = created.value;
    if (!(session instanceof FakeHarnessSession)) throw new Error("expected FakeHarnessSession");
    const nativeRef = session.initialState.nativeRef;
    if (!nativeRef) throw new Error("missing nativeRef");

    const stored: StoredThreadRecordV1 = {
      ...record(),
      nativeSessionRef: nativeRef,
    };
    const repository = {
      find: async () => stored,
      alignSnapshot: async (current: StoredThreadRecordV1) => ({ record: current, turns: [] }),
      sessionTreeId: async () => hostThreadId,
      setTransportModelId: async (_threadId: string, transportModelId: string) => ({
        ...stored,
        transportModelId,
      }),
    } as unknown as ExternalThreadRepository;
    const realOpen = adapter.open.bind(adapter);
    let gateResumes = false;
    let resumeStarts = 0;
    let releaseResume: (() => void) | undefined;
    const resumeGate = new Promise<void>((resolve) => {
      releaseResume = resolve;
    });
    let sawResume: (() => void) | undefined;
    const sawResumePromise = new Promise<void>((resolve) => {
      sawResume = resolve;
    });
    const open = vi.spyOn(adapter, "open").mockImplementation(async (input) => {
      if (input.kind === "resume") {
        if (gateResumes) {
          resumeStarts += 1;
          sawResume?.();
          await resumeGate;
        }
        return realOpen({
          kind: "create",
          cwd: input.cwd,
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.thinkingOptionId !== undefined
            ? { thinkingOptionId: input.thinkingOptionId }
            : {}),
          ...(input.permissionModeId !== undefined
            ? { permissionModeId: input.permissionModeId }
            : {}),
        });
      }
      return realOpen(input);
    });
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["pi", adapter]]),
      repository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
    });

    const resolved = await runtime.resolve(hostThreadId);
    expect(resolved.kind).toBe("external");
    if (resolved.kind !== "external") return;
    const thread = resolved.thread;
    const live = thread.session;
    if (!(live instanceof FakeHarnessSession)) throw new Error("expected FakeHarnessSession");
    live.fault({ code: "processExited", message: "gone", retryable: false });
    gateResumes = true;

    const first = runtime.refresh(thread);
    const second = runtime.refresh(thread);
    await sawResumePromise;
    expect(resumeStarts).toBe(1);
    releaseResume?.();
    await expect(Promise.all([first, second])).resolves.toEqual([null, null]);
    expect(resumeStarts).toBe(1);
    expect(open.mock.calls.filter((call) => call[0]?.kind === "resume").length).toBe(2);

    await adapter.close();
  });

  it("does not discard an idle parent while descendants are running", async () => {
    const adapter = new FakeHarnessAdapter(harnessId);
    const created = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!created.ok) throw new Error(created.error.message);
    const session = created.value;
    if (!(session instanceof FakeHarnessSession)) throw new Error("expected FakeHarnessSession");
    const nativeRef = session.initialState.nativeRef;
    if (!nativeRef) throw new Error("missing nativeRef");

    const stored: StoredThreadRecordV1 = {
      ...record(),
      nativeSessionRef: nativeRef,
    };
    const repository = {
      find: async () => stored,
      alignSnapshot: async (current: StoredThreadRecordV1) => ({ record: current, turns: [] }),
      sessionTreeId: async () => hostThreadId,
    } as unknown as ExternalThreadRepository;
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["pi", adapter]]),
      repository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
      hasRunningDescendants: () => true,
    });

    const resolved = await runtime.resolve(hostThreadId);
    expect(resolved.kind).toBe("external");
    if (resolved.kind !== "external") return;
    runtime.markSessionUnavailable(resolved.thread);
    await runtime.discardUnavailableIdle(resolved.thread);
    expect(runtime.get(hostThreadId)).toBe(resolved.thread);

    await adapter.close();
  });

  it("clears outputFailed after a successful refresh revival", async () => {
    const adapter = new FakeHarnessAdapter(harnessId);
    const created = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!created.ok) throw new Error(created.error.message);
    const session = created.value;
    if (!(session instanceof FakeHarnessSession)) throw new Error("expected FakeHarnessSession");
    const nativeRef = session.initialState.nativeRef;
    if (!nativeRef) throw new Error("missing nativeRef");

    const stored: StoredThreadRecordV1 = {
      ...record(),
      nativeSessionRef: nativeRef,
    };
    const repository = {
      find: async () => stored,
      alignSnapshot: async (current: StoredThreadRecordV1) => ({ record: current, turns: [] }),
      sessionTreeId: async () => hostThreadId,
      setTransportModelId: async (_threadId: string, transportModelId: string) => ({
        ...stored,
        transportModelId,
      }),
    } as unknown as ExternalThreadRepository;
    const realOpen = adapter.open.bind(adapter);
    vi.spyOn(adapter, "open").mockImplementation(async (input) => {
      if (input.kind === "resume") {
        return realOpen({
          kind: "create",
          cwd: input.cwd,
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.thinkingOptionId !== undefined
            ? { thinkingOptionId: input.thinkingOptionId }
            : {}),
          ...(input.permissionModeId !== undefined
            ? { permissionModeId: input.permissionModeId }
            : {}),
        });
      }
      return realOpen(input);
    });
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["pi", adapter]]),
      repository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
    });

    const resolved = await runtime.resolve(hostThreadId);
    expect(resolved.kind).toBe("external");
    if (resolved.kind !== "external") return;
    const thread = resolved.thread;
    runtime.idleRelease.outputFailed(thread);
    expect(runtime.idleRelease.list().find((row) => row.threadId === hostThreadId)?.reason).toBe(
      "persistence",
    );
    const live = thread.session;
    if (!(live instanceof FakeHarnessSession)) throw new Error("expected FakeHarnessSession");
    live.fault({ code: "processExited", message: "gone", retryable: false });

    await expect(runtime.refresh(thread)).resolves.toBeNull();
    const listed = runtime.idleRelease.list().find((row) => row.threadId === hostThreadId);
    expect(listed?.reason).not.toBe("persistence");
    expect(listed?.state).not.toBe("blocked");

    await adapter.close();
  });

  it("preserves preserveStoredModelOnFallback across runtime.replace unless explicitly overridden", async () => {
    const ompHarnessId = harnessIdSchema.parse("omp");
    const adapter = new FakeHarnessAdapter(ompHarnessId);
    const created = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!created.ok) throw new Error(created.error.message);

    const nativeRef = created.value.initialState.nativeRef;
    const actualModel = created.value.initialState.effectiveModel;
    const actualThinking = created.value.initialState.effectiveThinkingOptionId;
    if (!nativeRef || !actualModel || !actualThinking) {
      throw new Error("Fake OMP Session did not expose expected state");
    }

    const savedCarrier = encodeHarnessPluginRoute({
      harnessId: ompHarnessId,
      model: harnessModelRefSchema.parse({ id: "unavailable-model-a" }),
      thinkingOptionId: harnessThinkingOptionIdSchema.parse("low"),
    });
    const stored: StoredThreadRecordV1 = {
      ...record(),
      harnessId: ompHarnessId,
      nativeSessionRef: nativeRef,
      transportModelId: savedCarrier,
      historyMode: "legacy",
    };
    const repository = {
      find: async () => stored,
      alignSnapshot: async (current: StoredThreadRecordV1) => ({ record: current, turns: [] }),
      sessionTreeId: async () => hostThreadId,
      setTransportModelId: async (_threadId: string, transportModelId: string) => ({
        ...stored,
        transportModelId,
      }),
    } as unknown as ExternalThreadRepository;
    const runtime = new ExternalThreadRuntime({
      adapters: new Map<ExternalHarnessId, FakeHarnessAdapter>([["omp", adapter]]),
      repository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
    });

    const resolved = await runtime.resolve(hostThreadId);
    expect(resolved.kind).toBe("external");
    if (resolved.kind !== "external") return;
    expect(resolved.thread.preserveStoredModelOnFallback).toBe(true);

    const replacementSession = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!replacementSession.ok) throw new Error(replacementSession.error.message);

    const replaced = await runtime.replace(resolved.thread, {
      record: resolved.thread.record,
      session: replacementSession.value,
      sessionId: replacementSession.value.id,
      thread: resolved.thread.thread,
      turns: [],
      historicalPlans: new Map(),
    });
    expect(replaced.preserveStoredModelOnFallback).toBe(true);
    expect(replaced.record.transportModelId).toBe(savedCarrier);
    expect(decodeExternalTransportSelection("omp", replaced.transportModelId)).toMatchObject({
      model: actualModel,
    });

    const clearedSession = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!clearedSession.ok) throw new Error(clearedSession.error.message);
    const cleared = await runtime.replace(replaced, {
      record: replaced.record,
      session: clearedSession.value,
      sessionId: clearedSession.value.id,
      thread: replaced.thread,
      turns: [],
      historicalPlans: new Map(),
      preserveStoredModelOnFallback: false,
    });
    expect(cleared.preserveStoredModelOnFallback).toBe(false);

    await adapter.close();
  });
});

describe("ExternalThreadRuntime cold ephemeral read", () => {
  it("opens, reads, and closes an unloaded Session without pinning it when readSnapshot is unavailable", async () => {
    const adapter = new FakeHarnessAdapter(harnessId);
    const created = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!created.ok || !(created.value instanceof FakeHarnessSession)) {
      throw new Error("Fake Session did not open");
    }
    const nativeRef = created.value.initialState.nativeRef;
    const actualModel = created.value.initialState.effectiveModel;
    const staleModel = adapter.catalog.models[1]?.ref;
    if (!nativeRef || !actualModel || !staleModel) {
      throw new Error("Fake Session missing expected state");
    }
    const turnId = hostTurnIdSchema.parse("turn-cold-1");
    await created.value.execute({
      type: "turn.start",
      turnId,
      input: [{ type: "text", text: "cold question" }],
    });
    created.value.appendText("ephemeral answer");
    created.value.succeedTurn();
    const snapshot = await created.value.readSnapshot();
    if (!snapshot.ok) throw new Error(snapshot.error.message);

    const closedSessions: FakeHarnessSession[] = [];
    const resumedSession = new FakeHarnessSession(
      adapter.harnessId,
      adapter.catalog,
      undefined,
      nativeRef,
      snapshot.value,
    );
    const closeSpy = vi.spyOn(resumedSession, "close").mockImplementation(async () => {
      closedSessions.push(resumedSession);
    });
    const openSpy = vi.spyOn(adapter, "open").mockImplementation(async (input) => {
      if (input.kind === "resume") return { ok: true, value: resumedSession };
      throw new Error("unexpected open kind");
    });

    const staleCarrier = encodeExternalTransportSelection("pi", { model: staleModel });
    let stored: StoredThreadRecordV1 = {
      ...record(),
      nativeSessionRef: nativeRef,
      transportModelId: staleCarrier,
    };
    const setTransportModelId = vi.fn(async (_id: string, transportModelId: string) => {
      stored = { ...stored, transportModelId };
      return stored;
    });
    const repository = {
      find: async () => stored,
      alignSnapshot: async (current: StoredThreadRecordV1, value: typeof snapshot.value) => ({
        record: current,
        turns: value.turns.map((turn, index) => ({
          id: `host-turn-${index}`,
          status: "completed",
          items: turn.items.map((entry) => ({
            type: "agentMessage",
            text: entry.item.type === "agentMessage" ? entry.item.text : "",
          })),
        })),
        historicalPlans: new Map(),
      }),
      sessionTreeId: async () => hostThreadId,
      setTransportModelId,
    } as unknown as ExternalThreadRepository;
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["pi", adapter]]),
      repository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
    });

    expect(await runtime.readCold(hostThreadId)).toEqual({ kind: "unsupported" });
    expect(openSpy).not.toHaveBeenCalled();

    const cold = await runtime.readCold(hostThreadId, { allowEphemeralRestore: true });
    expect(cold.kind).toBe("cold");
    if (cold.kind !== "cold") return;
    expect(JSON.stringify(cold.turns)).toContain("ephemeral answer");
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(closedSessions).toEqual([resumedSession]);
    expect(runtime.get(hostThreadId)).toBeUndefined();
    expect(runtime.values()).toEqual([]);
    expect(runtime.idleRelease.list()).toEqual([]);
    expect(setTransportModelId).toHaveBeenCalledOnce();
    expect(cold.record.updatedAt).toBe("2026-08-01T01:00:00.000Z");

    await adapter.close();
  });

  it("blocks recovery and surfaces release error when temporary Session close rejects", async () => {
    const adapter = new FakeHarnessAdapter(harnessId);
    const created = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!created.ok) throw new Error(created.error.message);
    const nativeRef = created.value.initialState.nativeRef;
    if (!nativeRef) throw new Error("missing nativeRef");

    let failClose = true;
    const closeSpy = vi.fn(async () => {
      if (failClose) throw new Error("close failure");
    });
    const temporarySession = {
      ...created.value,
      capabilities: created.value.capabilities,
      initialState: created.value.initialState,
      initialUsage: null,
      outputs: created.value.outputs,
      readSnapshot: vi.fn(async () => ({
        ok: true as const,
        value: { turns: [] },
      })),
      close: closeSpy,
    };
    const residentSession = new FakeHarnessSession(
      adapter.harnessId,
      adapter.catalog,
      undefined,
      nativeRef,
    );
    const openSpy = vi
      .spyOn(adapter, "open")
      .mockResolvedValueOnce({ ok: true, value: temporarySession })
      .mockResolvedValueOnce({ ok: true, value: residentSession });

    const stored: StoredThreadRecordV1 = { ...record(), nativeSessionRef: nativeRef };
    const repository = {
      find: async () => stored,
      alignSnapshot: async (current: StoredThreadRecordV1) => ({
        record: current,
        turns: [],
        historicalPlans: new Map(),
      }),
      sessionTreeId: async () => hostThreadId,
      setTransportModelId: async (_id: string, transportModelId: string) => ({
        ...stored,
        transportModelId,
      }),
    } as unknown as ExternalThreadRepository;
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["pi", adapter]]),
      repository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
    });

    const coldResult = await runtime.readCold(hostThreadId, { allowEphemeralRestore: true });
    expect(coldResult.kind).toBe("error");
    if (coldResult.kind === "error") expect(coldResult.error.code).toBe(-32075);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(runtime.get(hostThreadId)).toBeUndefined();

    // While close remains unconfirmed, resolve() must retry release and refuse to open a second Session.
    const blockedResolve = await runtime.resolve(hostThreadId);
    expect(blockedResolve.kind).toBe("error");
    if (blockedResolve.kind === "error") expect(blockedResolve.error.code).toBe(-32075);
    expect(closeSpy).toHaveBeenCalledTimes(2);
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(runtime.get(hostThreadId)).toBeUndefined();

    // Once close retry succeeds, resolve() clears the blocker and opens the resident Session.
    failClose = false;
    const recoveredResolve = await runtime.resolve(hostThreadId);
    expect(recoveredResolve.kind).toBe("external");
    expect(closeSpy).toHaveBeenCalledTimes(3);
    expect(openSpy).toHaveBeenCalledTimes(2);
    expect(runtime.get(hostThreadId)).toBeDefined();

    await adapter.close();
  });

  it("holds concurrency gate slots for unconfirmed closes until release is confirmed", async () => {
    const adapter = new FakeHarnessAdapter(harnessId);
    const ids = [1, 2, 3].map((n) => hostThreadIdSchema.parse(`thread-unconfirmed-${n}`));
    const records = new Map<string, StoredThreadRecordV1>(
      ids.map((id, index) => [
        id,
        {
          ...record(),
          hostThreadId: id,
          createRequestId: `create-unconfirmed-${index + 1}`,
          nativeSessionRef: nativeSessionRefSchema.parse({
            harnessId,
            nativeSessionId: `native-unconfirmed-${index + 1}`,
            formatVersion: 1,
          }),
        },
      ]),
    );

    const failCloseByThread = new Map<string, boolean>([
      [ids[0]!, true],
      [ids[1]!, true],
      [ids[2]!, false],
    ]);
    const openedNativeIds: string[] = [];
    vi.spyOn(adapter, "open").mockImplementation(async (input) => {
      if (input.kind !== "resume") throw new Error("expected resume");
      openedNativeIds.push(input.nativeRef.nativeSessionId);
      const threadId = [...records.values()].find(
        (entry) => entry.nativeSessionRef?.nativeSessionId === input.nativeRef.nativeSessionId,
      )!.hostThreadId;
      const session = new FakeHarnessSession(
        adapter.harnessId,
        adapter.catalog,
        undefined,
        input.nativeRef,
      );
      const realClose = session.close.bind(session);
      vi.spyOn(session, "close").mockImplementation(async () => {
        if (failCloseByThread.get(threadId)) throw new Error("unconfirmed close");
        await realClose();
      });
      return { ok: true, value: session };
    });

    const repository = {
      find: async (id: string) => records.get(id) ?? null,
      alignSnapshot: async (current: StoredThreadRecordV1) => ({
        record: current,
        turns: [],
        historicalPlans: new Map(),
      }),
      sessionTreeId: async (current: StoredThreadRecordV1) => current.hostThreadId,
      setTransportModelId: async (id: string, transportModelId: string) => {
        const next = { ...records.get(id)!, transportModelId };
        records.set(id, next);
        return next;
      },
    } as unknown as ExternalThreadRepository;
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["pi", adapter]]),
      repository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
    });

    const first = await runtime.readCold(ids[0]!, { allowEphemeralRestore: true });
    const second = await runtime.readCold(ids[1]!, { allowEphemeralRestore: true });
    expect(first.kind).toBe("error");
    expect(second.kind).toBe("error");
    expect(openedNativeIds).toEqual(["native-unconfirmed-1", "native-unconfirmed-2"]);

    // Both gate slots are still held by unconfirmed closes, so a third Thread cannot open yet.
    const thirdPending = runtime.readCold(ids[2]!, { allowEphemeralRestore: true });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(openedNativeIds).toEqual(["native-unconfirmed-1", "native-unconfirmed-2"]);

    // Confirming release of thread 1 via resolve() frees its slot and unblocks thread 3.
    failCloseByThread.set(ids[0]!, false);
    const resolvedFirst = await runtime.resolve(ids[0]!);
    expect(resolvedFirst.kind).toBe("external");
    const third = await thirdPending;
    expect(third.kind).toBe("cold");
    expect(openedNativeIds).toContain("native-unconfirmed-3");

    // Clean up thread 2's blocker as well.
    failCloseByThread.set(ids[1]!, false);
    expect((await runtime.readCold(ids[1]!, { allowEphemeralRestore: true })).kind).toBe("cold");

    await adapter.close();
  });

  it("fails queued ephemeral restore waiters fast when runtime closes", async () => {
    const adapter = new FakeHarnessAdapter(harnessId);
    const ids = [1, 2, 3, 4].map((n) => hostThreadIdSchema.parse(`thread-shutdown-${n}`));
    const records = new Map<string, StoredThreadRecordV1>(
      ids.map((id, index) => [
        id,
        {
          ...record(),
          hostThreadId: id,
          createRequestId: `create-shutdown-${index + 1}`,
          nativeSessionRef: nativeSessionRefSchema.parse({
            harnessId,
            nativeSessionId: `native-shutdown-${index + 1}`,
            formatVersion: 1,
          }),
        },
      ]),
    );

    const gates: Array<ReturnType<typeof Promise.withResolvers<undefined>>> = [];
    const snapshotEntered = [
      Promise.withResolvers<undefined>(),
      Promise.withResolvers<undefined>(),
    ];
    let openCount = 0;
    vi.spyOn(adapter, "open").mockImplementation(async (input) => {
      if (input.kind !== "resume") throw new Error("expected resume");
      const idx = openCount++;
      const gate = Promise.withResolvers<undefined>();
      gates.push(gate);
      const session = new FakeHarnessSession(
        adapter.harnessId,
        adapter.catalog,
        undefined,
        input.nativeRef,
      );
      const realRead = session.readSnapshot.bind(session);
      vi.spyOn(session, "readSnapshot").mockImplementation(async () => {
        snapshotEntered[idx]?.resolve(undefined);
        await gate.promise;
        return realRead();
      });
      return { ok: true, value: session };
    });

    const repository = {
      find: async (id: string) => records.get(id) ?? null,
      alignSnapshot: async (current: StoredThreadRecordV1) => ({
        record: current,
        turns: [],
        historicalPlans: new Map(),
      }),
      sessionTreeId: async (current: StoredThreadRecordV1) => current.hostThreadId,
      setTransportModelId: async (id: string, transportModelId: string) => {
        const next = { ...records.get(id)!, transportModelId };
        records.set(id, next);
        return next;
      },
    } as unknown as ExternalThreadRepository;
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["pi", adapter]]),
      repository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
    });

    const activeOne = runtime.readCold(ids[0]!, { allowEphemeralRestore: true });
    const activeTwo = runtime.readCold(ids[1]!, { allowEphemeralRestore: true });
    await Promise.all(snapshotEntered.map((signal) => signal.promise));
    const queued = runtime.readCold(ids[2]!, { allowEphemeralRestore: true });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(openCount).toBe(2);

    runtime.close();
    const expectedShutdown = {
      kind: "error",
      error: { code: -32076, message: "External Thread runtime is shutting down" },
    };
    await expect(queued).resolves.toEqual(expectedShutdown);
    await expect(activeOne).resolves.toEqual(expectedShutdown);
    await expect(activeTwo).resolves.toEqual(expectedShutdown);
    await expect(runtime.readCold(ids[3]!, { allowEphemeralRestore: true })).resolves.toEqual(
      expectedShutdown,
    );
    expect(openCount).toBe(2);

    gates.forEach((gate) => gate.resolve(undefined));
    await runtime.drain();

    await adapter.close();
  });

  it("closes an ephemeral read before a racing resolve opens a resident Session", async () => {
    const adapter = new FakeHarnessAdapter(harnessId);
    const created = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!created.ok) throw new Error(created.error.message);
    const nativeRef = created.value.initialState.nativeRef;
    if (!nativeRef) throw new Error("missing nativeRef");

    const events: string[] = [];
    const ephemeralEntered = Promise.withResolvers<undefined>();
    const releaseEphemeral = Promise.withResolvers<undefined>();
    let resumeCount = 0;

    vi.spyOn(adapter, "open").mockImplementation(async () => {
      resumeCount += 1;
      const callIndex = resumeCount;
      const session = new FakeHarnessSession(
        adapter.harnessId,
        adapter.catalog,
        undefined,
        nativeRef,
      );
      if (callIndex === 1) {
        events.push("ephemeral:open");
        const realRead = session.readSnapshot.bind(session);
        vi.spyOn(session, "readSnapshot").mockImplementation(async () => {
          ephemeralEntered.resolve(undefined);
          await releaseEphemeral.promise;
          return realRead();
        });
        const realClose = session.close.bind(session);
        vi.spyOn(session, "close").mockImplementation(async () => {
          events.push("ephemeral:close");
          await realClose();
        });
      } else {
        events.push("resident:open");
      }
      return { ok: true, value: session };
    });

    const stored: StoredThreadRecordV1 = { ...record(), nativeSessionRef: nativeRef };
    const repository = {
      find: async () => stored,
      alignSnapshot: async (current: StoredThreadRecordV1) => ({
        record: current,
        turns: [],
        historicalPlans: new Map(),
      }),
      sessionTreeId: async () => hostThreadId,
      setTransportModelId: async (_id: string, transportModelId: string) => ({
        ...stored,
        transportModelId,
      }),
    } as unknown as ExternalThreadRepository;
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["pi", adapter]]),
      repository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
    });

    const reading = runtime.readCold(hostThreadId, { allowEphemeralRestore: true });
    await ephemeralEntered.promise;
    const resolving = runtime.resolve(hostThreadId);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(events).toEqual(["ephemeral:open"]);

    releaseEphemeral.resolve(undefined);
    const [cold, resolved] = await Promise.all([reading, resolving]);
    expect(cold.kind).toBe("cold");
    expect(resolved.kind).toBe("external");
    expect(events).toEqual(["ephemeral:open", "ephemeral:close", "resident:open"]);
    expect(runtime.get(hostThreadId)).toBeDefined();

    await adapter.close();
  });

  it("caps simultaneous ephemeral restores across Threads and releases all slots", async () => {
    const adapter = new FakeHarnessAdapter(harnessId);
    const records = new Map<string, StoredThreadRecordV1>();
    const ids = Array.from({ length: 5 }, (_, index) =>
      hostThreadIdSchema.parse(`thread-batch-${index + 1}`),
    );
    for (const [index, id] of ids.entries()) {
      records.set(id, {
        ...record(),
        hostThreadId: id,
        createRequestId: `create-batch-${index + 1}`,
        nativeSessionRef: nativeSessionRefSchema.parse({
          harnessId,
          nativeSessionId: `native-batch-${index + 1}`,
          formatVersion: 1,
        }),
      });
    }

    let inFlight = 0;
    let maxInFlight = 0;
    let closedCount = 0;
    const firstCloseEntered = Promise.withResolvers<undefined>();
    const allowFirstClose = Promise.withResolvers<undefined>();
    const gates: Array<ReturnType<typeof Promise.withResolvers<undefined>>> = [];
    const openedSignals: Array<ReturnType<typeof Promise.withResolvers<undefined>>> = ids.map(() =>
      Promise.withResolvers<undefined>(),
    );
    let openIndex = 0;

    vi.spyOn(adapter, "open").mockImplementation(async (input) => {
      if (input.kind !== "resume") throw new Error("expected resume");
      const currentIndex = openIndex++;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      openedSignals[currentIndex]?.resolve(undefined);
      const gate = Promise.withResolvers<undefined>();
      gates.push(gate);
      const session = new FakeHarnessSession(
        adapter.harnessId,
        adapter.catalog,
        undefined,
        input.nativeRef,
      );
      const realRead = session.readSnapshot.bind(session);
      vi.spyOn(session, "readSnapshot").mockImplementation(async () => {
        await gate.promise;
        return realRead();
      });
      const realClose = session.close.bind(session);
      vi.spyOn(session, "close").mockImplementation(async () => {
        if (currentIndex === 0) {
          firstCloseEntered.resolve(undefined);
          await allowFirstClose.promise;
        }
        await realClose();
        closedCount += 1;
        inFlight -= 1;
      });
      return { ok: true, value: session };
    });

    const repository = {
      find: async (id: string) => records.get(id) ?? null,
      alignSnapshot: async (current: StoredThreadRecordV1) => ({
        record: current,
        turns: [],
        historicalPlans: new Map(),
      }),
      sessionTreeId: async (current: StoredThreadRecordV1) => current.hostThreadId,
      setTransportModelId: async (id: string, transportModelId: string) => {
        const current = records.get(id)!;
        const next = { ...current, transportModelId };
        records.set(id, next);
        return next;
      },
    } as unknown as ExternalThreadRepository;
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["pi", adapter]]),
      repository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
    });

    const reads = ids.map((id) => runtime.readCold(id, { allowEphemeralRestore: true }));
    await Promise.all([openedSignals[0]?.promise, openedSignals[1]?.promise]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(inFlight).toBe(2);
    expect(openIndex).toBe(2);

    // Unblock the first snapshot but hold its close(): the 3rd open must wait until close confirms.
    gates[0]?.resolve(undefined);
    await firstCloseEntered.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(openIndex).toBe(2);

    allowFirstClose.resolve(undefined);
    await openedSignals[2]?.promise;
    expect(openIndex).toBe(3);

    while (gates.length < ids.length) {
      gates.forEach((gate) => gate.resolve(undefined));
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    gates.forEach((gate) => gate.resolve(undefined));

    const results = await Promise.all(reads);
    expect(results.every((result) => result.kind === "cold")).toBe(true);
    expect(maxInFlight).toBe(2);
    expect(inFlight).toBe(0);
    expect(closedCount).toBe(ids.length);
    expect(runtime.values()).toEqual([]);
    expect(runtime.idleRelease.list()).toEqual([]);

    await adapter.close();
  });

  it("returns an already-loaded Thread without closing it or resetting idle release", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const adapter = new FakeHarnessAdapter(harnessId);
    try {
      const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
      if (!opened.ok) throw new Error(opened.error.message);
      const closeSpy = vi.spyOn(opened.value, "close");
      const openSpy = vi.spyOn(adapter, "open");
      const runtime = new ExternalThreadRuntime({
        adapters: new Map([["pi", adapter]]),
        repository: { find: async () => record() } as unknown as ExternalThreadRepository,
        consumeOutputs: async () => undefined,
        diagnose: () => undefined,
      });
      const thread = runtime.register({
        record: record(),
        session: opened.value,
        sessionId: hostThreadId,
        thread: { id: hostThreadId },
        turns: [],
      });
      await vi.advanceTimersByTimeAsync(5 * 60_000);

      const result = await runtime.readCold(hostThreadId, { allowEphemeralRestore: true });
      expect(result).toEqual({ kind: "loaded", thread });
      expect(closeSpy).not.toHaveBeenCalled();
      expect(openSpy).not.toHaveBeenCalled();
      expect(runtime.get(hostThreadId)).toBe(thread);
      expect(runtime.idleRelease.list()).toMatchObject([
        { threadId: hostThreadId, inactiveMs: 5 * 60_000 },
      ]);
    } finally {
      vi.useRealTimers();
      await adapter.close();
    }
  });

  it("does not deadlock unrelated Thread resolve when ephemeral gate is saturated and times out queued cold reads", async () => {
    const adapter = new FakeHarnessAdapter(harnessId);
    const ids = [1, 2, 3, 4].map((n) => hostThreadIdSchema.parse(`thread-deadlock-${n}`));
    const records = new Map<string, StoredThreadRecordV1>(
      ids.map((id, index) => [
        id,
        {
          ...record(),
          hostThreadId: id,
          createRequestId: `create-deadlock-${index + 1}`,
          nativeSessionRef: nativeSessionRefSchema.parse({
            harnessId,
            nativeSessionId: `native-deadlock-${index + 1}`,
            formatVersion: 1,
          }),
        },
      ]),
    );

    const failCloseByThread = new Map<string, boolean>([
      [ids[0]!, true],
      [ids[1]!, true],
      [ids[2]!, false],
      [ids[3]!, false],
    ]);
    const openedNativeIds: string[] = [];
    vi.spyOn(adapter, "open").mockImplementation(async (input) => {
      if (input.kind !== "resume") throw new Error("expected resume");
      openedNativeIds.push(input.nativeRef.nativeSessionId);
      const threadId = [...records.values()].find(
        (entry) => entry.nativeSessionRef?.nativeSessionId === input.nativeRef.nativeSessionId,
      )!.hostThreadId;
      const session = new FakeHarnessSession(
        adapter.harnessId,
        adapter.catalog,
        undefined,
        input.nativeRef,
      );
      const realClose = session.close.bind(session);
      vi.spyOn(session, "close").mockImplementation(async () => {
        if (failCloseByThread.get(threadId)) throw new Error("unconfirmed close");
        await realClose();
      });
      return { ok: true, value: session };
    });

    const repository = {
      find: async (id: string) => records.get(id) ?? null,
      alignSnapshot: async (current: StoredThreadRecordV1) => ({
        record: current,
        turns: [],
        historicalPlans: new Map(),
      }),
      sessionTreeId: async (current: StoredThreadRecordV1) => current.hostThreadId,
      setTransportModelId: async (id: string, transportModelId: string) => {
        const next = { ...records.get(id)!, transportModelId };
        records.set(id, next);
        return next;
      },
    } as unknown as ExternalThreadRepository;
    const gate = new ConcurrencyGate(2, 60);
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["pi", adapter]]),
      repository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
      ephemeralRestoreGate: gate,
    });

    // Saturate both ephemeral slots with unconfirmed closes on threads 1 and 2.
    expect((await runtime.readCold(ids[0]!, { allowEphemeralRestore: true })).kind).toBe("error");
    expect((await runtime.readCold(ids[1]!, { allowEphemeralRestore: true })).kind).toBe("error");

    // Start a cold read on unrelated thread 3; it waits on the saturated gate.
    const coldThree = runtime.readCold(ids[2]!, { allowEphemeralRestore: true });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(gate.waiterCount).toBe(1);

    // Unrelated thread 3's resolve() must NOT be deadlocked behind its queued cold read.
    const resolvedThree = await Promise.race([
      runtime.resolve(ids[2]!),
      new Promise<"timed-out">((resolve) => setTimeout(() => resolve("timed-out"), 150)),
    ]);
    expect(resolvedThree).not.toBe("timed-out");
    if (resolvedThree !== "timed-out") {
      expect(resolvedThree.kind).toBe("external");
    }

    // Queued cold read times out cleanly, removes itself from waiters, and leaves A/B leases held.
    await expect(coldThree).resolves.toEqual({
      kind: "error",
      error: {
        code: -32076,
        message:
          "External Thread cold read timed out waiting for a restore slot; retry the request",
      },
    });
    expect(gate.waiterCount).toBe(0);

    // Because A and B's unconfirmed closes still hold both leases, thread 4 also times out without opening.
    const coldFourTimedOut = await runtime.readCold(ids[3]!, { allowEphemeralRestore: true });
    expect(coldFourTimedOut.kind).toBe("error");
    if (coldFourTimedOut.kind === "error") expect(coldFourTimedOut.error.code).toBe(-32076);
    expect(openedNativeIds).not.toContain("native-deadlock-4");

    // Confirming thread 1's close frees its lease so thread 4 can now complete an ephemeral read.
    failCloseByThread.set(ids[0]!, false);
    expect((await runtime.resolve(ids[0]!)).kind).toBe("external");
    expect((await runtime.readCold(ids[3]!, { allowEphemeralRestore: true })).kind).toBe("cold");
    expect(openedNativeIds).toContain("native-deadlock-4");

    failCloseByThread.set(ids[1]!, false);
    expect((await runtime.readCold(ids[1]!, { allowEphemeralRestore: true })).kind).toBe("cold");
    expect(gate.closeListenerCount).toBe(0);
    await adapter.close();
  });

  it("unregisters shutdown listeners after ephemeral cold reads and aborts selection lookup on close", async () => {
    const adapter = new FakeHarnessAdapter(harnessId);
    const created = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!created.ok) throw new Error(created.error.message);
    const nativeRef = created.value.initialState.nativeRef;
    if (!nativeRef) throw new Error("missing nativeRef");
    await created.value.close();

    const stored: StoredThreadRecordV1 = {
      ...record(),
      nativeSessionRef: nativeRef,
      transportModelId: encodeExternalTransportSelection("pi", {
        model: adapter.catalog.models[0]!.ref,
      }),
    };
    const repository = {
      find: async () => stored,
      alignSnapshot: async (current: StoredThreadRecordV1) => ({
        record: current,
        turns: [],
        historicalPlans: new Map(),
      }),
      sessionTreeId: async () => hostThreadId,
      setTransportModelId: async (_id: string, transportModelId: string) => ({
        ...stored,
        transportModelId,
      }),
    } as unknown as ExternalThreadRepository;
    const gate = new ConcurrencyGate(2);
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["pi", adapter]]),
      repository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
      ephemeralRestoreGate: gate,
    });

    const openSpy = vi.spyOn(adapter, "open").mockImplementation(async (input) => {
      if (input.kind !== "resume") throw new Error("expected resume");
      return {
        ok: true,
        value: new FakeHarnessSession(adapter.harnessId, adapter.catalog, undefined, nativeRef),
      };
    });

    for (let i = 0; i < 10; i += 1) {
      const result = await runtime.readCold(hostThreadId, { allowEphemeralRestore: true });
      expect(result.kind).toBe("cold");
      expect(gate.closeListenerCount).toBe(0);
    }

    // Closing while stored model catalog lookup is pending must fail fast without calling adapter.open().
    const inspectEntered = Promise.withResolvers<undefined>();
    const allowInspect = Promise.withResolvers<undefined>();
    const realInspect = adapter.inspect.bind(adapter);
    vi.spyOn(adapter, "inspect").mockImplementation(async (input) => {
      inspectEntered.resolve(undefined);
      await allowInspect.promise;
      return realInspect(input);
    });
    openSpy.mockClear();

    const readingDuringCatalog = runtime.readCold(hostThreadId, { allowEphemeralRestore: true });
    await inspectEntered.promise;
    runtime.close();
    await expect(readingDuringCatalog).resolves.toEqual({
      kind: "error",
      error: { code: -32076, message: "External Thread runtime is shutting down" },
    });
    expect(gate.closeListenerCount).toBe(0);

    allowInspect.resolve(undefined);
    await runtime.drain();
    expect(openSpy).not.toHaveBeenCalled();

    await adapter.close();
  });

  it("tracks late ephemeral open cleanup in runtime.drain() and serializes queued resolve()", async () => {
    const adapter = new FakeHarnessAdapter(harnessId);
    const created = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!created.ok) throw new Error(created.error.message);
    const nativeRef = created.value.initialState.nativeRef;
    if (!nativeRef) throw new Error("missing nativeRef");

    const events: string[] = [];
    const ephemeralOpenStarted = Promise.withResolvers<undefined>();
    const allowEphemeralOpen = Promise.withResolvers<undefined>();
    const lateCloseStarted = Promise.withResolvers<undefined>();
    const allowLateClose = Promise.withResolvers<undefined>();
    let resumeCount = 0;

    vi.spyOn(adapter, "open").mockImplementation(async () => {
      resumeCount += 1;
      const callIndex = resumeCount;
      const session = new FakeHarnessSession(
        adapter.harnessId,
        adapter.catalog,
        undefined,
        nativeRef,
      );
      if (callIndex === 1) {
        events.push("ephemeral:open-start");
        ephemeralOpenStarted.resolve(undefined);
        await allowEphemeralOpen.promise;
        events.push("ephemeral:open-resolved");
        const realClose = session.close.bind(session);
        vi.spyOn(session, "close").mockImplementation(async () => {
          events.push("ephemeral:close-start");
          lateCloseStarted.resolve(undefined);
          await allowLateClose.promise;
          await realClose();
          events.push("ephemeral:close-done");
        });
      } else {
        events.push("resident:open");
      }
      return { ok: true, value: session };
    });

    const stored: StoredThreadRecordV1 = { ...record(), nativeSessionRef: nativeRef };
    const repository = {
      find: async () => stored,
      alignSnapshot: async (current: StoredThreadRecordV1) => ({
        record: current,
        turns: [],
        historicalPlans: new Map(),
      }),
      sessionTreeId: async () => hostThreadId,
      setTransportModelId: async (_id: string, transportModelId: string) => ({
        ...stored,
        transportModelId,
      }),
    } as unknown as ExternalThreadRepository;
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["pi", adapter]]),
      repository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
    });

    const coldPending = runtime.readCold(hostThreadId, { allowEphemeralRestore: true });
    await ephemeralOpenStarted.promise;
    const resolvePending = runtime.resolve(hostThreadId);
    await new Promise<void>((resolve) => setImmediate(resolve));

    runtime.close();
    await expect(coldPending).resolves.toEqual({
      kind: "error",
      error: { code: -32076, message: "External Thread runtime is shutting down" },
    });

    let drainCompleted = false;
    const draining = runtime.drain().then(() => {
      drainCompleted = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    // Neither drain() nor the queued resolve() may proceed while the late open is still pending.
    expect(drainCompleted).toBe(false);
    expect(resumeCount).toBe(1);

    allowEphemeralOpen.resolve(undefined);
    await lateCloseStarted.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(drainCompleted).toBe(false);
    expect(resumeCount).toBe(1);

    allowLateClose.resolve(undefined);
    await draining;
    const resolved = await resolvePending;
    expect(resolved.kind).toBe("external");
    expect(events).toEqual([
      "ephemeral:open-start",
      "ephemeral:open-resolved",
      "ephemeral:close-start",
      "ephemeral:close-done",
      "resident:open",
    ]);

    await adapter.close();
  });

  it("preserves an unavailable stored model ref during ephemeral cold read fallback", async () => {
    const adapter = new FakeHarnessAdapter(harnessId);
    const created = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!created.ok || !(created.value instanceof FakeHarnessSession)) {
      throw new Error("Fake Session did not open");
    }
    const nativeRef = created.value.initialState.nativeRef;
    const actualModel = created.value.initialState.effectiveModel;
    if (!nativeRef || !actualModel) {
      throw new Error("Fake Session missing expected state");
    }
    const snapshot = await created.value.readSnapshot();
    if (!snapshot.ok) throw new Error(snapshot.error.message);

    const resumedSession = new FakeHarnessSession(
      adapter.harnessId,
      adapter.catalog,
      undefined,
      nativeRef,
      snapshot.value,
    );
    const openSpy = vi.spyOn(adapter, "open").mockImplementation(async (input) => {
      if (input.kind === "resume") return { ok: true, value: resumedSession };
      throw new Error("unexpected open kind");
    });

    const unavailableCarrier = encodeExternalTransportSelection("pi", {
      model: { id: "temporarily-removed-model" },
      thinkingOptionId: "high",
    });
    let stored: StoredThreadRecordV1 = {
      ...record(),
      nativeSessionRef: nativeRef,
      transportModelId: unavailableCarrier,
    };
    const setTransportModelId = vi.fn(async (_id: string, transportModelId: string) => {
      stored = { ...stored, transportModelId };
      return stored;
    });
    const repository = {
      find: async () => stored,
      alignSnapshot: async (current: StoredThreadRecordV1) => ({
        record: current,
        turns: [],
        historicalPlans: new Map(),
      }),
      sessionTreeId: async () => hostThreadId,
      setTransportModelId,
    } as unknown as ExternalThreadRepository;
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["pi", adapter]]),
      repository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
    });

    const cold = await runtime.readCold(hostThreadId, { allowEphemeralRestore: true });
    expect(cold.kind).toBe("cold");
    if (cold.kind !== "cold") return;
    expect(openSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "resume",
        nativeRef,
      }),
    );
    expect(openSpy.mock.calls[0]?.[0]).not.toHaveProperty("model");
    expect(setTransportModelId).not.toHaveBeenCalled();
    expect(cold.record.transportModelId).toBe(unavailableCarrier);
    expect(cold.configuration.effectiveModel).toEqual(actualModel);

    await adapter.close();
  });

  it("derives live transportModelId from session.initialState when fallback snapshot omits state", async () => {
    const ompHarnessId = harnessIdSchema.parse("omp");
    const adapter = new FakeHarnessAdapter(ompHarnessId);
    const created = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!created.ok || !(created.value instanceof FakeHarnessSession)) {
      throw new Error("Fake Session did not open");
    }
    const nativeRef = created.value.initialState.nativeRef;
    const fallbackModel = created.value.initialState.effectiveModel;
    const fallbackThinking = created.value.initialState.effectiveThinkingOptionId;
    if (!nativeRef || !fallbackModel) {
      throw new Error("Fake Session missing expected state");
    }
    vi.spyOn(created.value, "readSnapshot").mockResolvedValue({
      ok: true,
      value: { turns: [] },
    });
    vi.spyOn(adapter, "open").mockResolvedValue({ ok: true, value: created.value });

    const savedCarrier = encodeExternalTransportSelection("omp", {
      model: { id: "retired-model" },
      thinkingOptionId: harnessThinkingOptionIdSchema.parse("low"),
    });
    const stored: StoredThreadRecordV1 = {
      ...record(),
      harnessId: ompHarnessId,
      nativeSessionRef: nativeRef,
      transportModelId: savedCarrier,
      historyMode: "legacy",
    };
    const setTransportModelId = vi.fn();
    const repository = {
      find: async () => stored,
      alignSnapshot: async (current: StoredThreadRecordV1) => ({ record: current, turns: [] }),
      sessionTreeId: async () => hostThreadId,
      setTransportModelId,
    } as unknown as ExternalThreadRepository;
    const runtime = new ExternalThreadRuntime({
      adapters: new Map<ExternalHarnessId, FakeHarnessAdapter>([["omp", adapter]]),
      repository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
    });

    const resolved = await runtime.resolve(hostThreadId);
    expect(resolved.kind).toBe("external");
    if (resolved.kind !== "external") return;
    expect(setTransportModelId).not.toHaveBeenCalled();
    expect(resolved.thread.record.transportModelId).toBe(savedCarrier);
    expect(resolved.thread.preserveStoredModelOnFallback).toBe(true);
    expect(decodeExternalTransportSelection("omp", resolved.thread.transportModelId)).toEqual({
      model: fallbackModel,
      ...(fallbackThinking ? { thinkingOptionId: fallbackThinking } : {}),
    });

    await adapter.close();
  });

  it("does not probe an Adapter for a read-only historical selection", async () => {
    const adapter = Object.assign(new FakeHarnessAdapter(harnessId), {
      normalizeStoredThinkingOptionId: () => harnessThinkingOptionIdSchema.parse("high"),
      readSnapshot: async () => ({ ok: true as const, value: { turns: [] } }),
    });
    const inspect = vi.spyOn(adapter, "inspect");
    const stored = {
      ...record(),
      transportModelId: encodeExternalTransportSelection("pi", {
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("old-high"),
      }),
    };
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["pi", adapter]]),
      repository: {
        find: async () => stored,
        projectStoredSnapshot: async () => ({ record: stored, turns: [] }),
        sessionTreeId: async () => hostThreadId,
      } as unknown as ExternalThreadRepository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
    });
    expect(await runtime.readCold(hostThreadId, { readOnlyProjection: true })).toMatchObject({
      kind: "cold",
      configuration: { effectiveThinkingOptionId: "old-high" },
    });
    expect(inspect).not.toHaveBeenCalled();
  });

  it.each([
    "legacy model",
    "legacy thinking",
    "thinking only",
    "no default",
    "other default",
    "both",
    "unconfirmed",
  ])(
    "preserves Permission Mode and commits only native-confirmed selection migration (%s)",
    async (variant) => {
      const ompHarnessId = harnessIdSchema.parse("omp");
      const adapter = new FakeHarnessAdapter(ompHarnessId);
      const created = await adapter.open({ kind: "create", cwd: "/synthetic" });
      if (!created.ok || !(created.value instanceof FakeHarnessSession)) {
        throw new Error("Fake Session did not open");
      }
      const nativeRef = created.value.initialState.nativeRef;
      const canonicalModel = adapter.catalog.models[0]?.ref;
      if (!nativeRef || !canonicalModel) {
        throw new Error("Fake Session missing expected state");
      }
      created.value.setStateForSnapshot({
        nativeRef,
        effectiveModel: canonicalModel,
        ...(variant === "unconfirmed"
          ? {}
          : { effectiveThinkingOptionId: harnessThinkingOptionIdSchema.parse("high") }),
      });
      Object.assign(adapter, {
        recoverStoredThinkingOption: () => harnessThinkingOptionIdSchema.parse("off"),
        normalizeStoredThinkingOptionId: (id: string) =>
          id === "legacy-high" ? harnessThinkingOptionIdSchema.parse("high") : undefined,
        normalizeStoredModelRef: (ref: { id: string }) =>
          ref.id === "legacy-slug" ? canonicalModel : undefined,
      });
      const open = vi.spyOn(adapter, "open").mockResolvedValue({ ok: true, value: created.value });

      if (variant === "no default" || variant === "other default") {
        const inspection = await adapter.inspect();
        if (inspection.status !== "ready") throw new Error("Expected ready catalog");
        const { defaultModel: _, ...catalog } = inspection.catalog;
        const other = {
          ref: harnessModelRefSchema.parse({ id: "other" }),
          label: "Other",
          supportedThinkingOptionIds: [],
        };
        vi.spyOn(adapter, "inspect").mockResolvedValue({
          ...inspection,
          catalog: {
            ...catalog,
            models: [...catalog.models, other],
            ...(variant === "other default" ? { defaultModel: other.ref } : {}),
          },
        });
      }
      const autoMode = harnessPermissionModeIdSchema.parse("auto");
      const savedCarrier = encodeExternalTransportSelection("omp", {
        ...(["thinking only", "no default", "other default"].includes(variant)
          ? {}
          : {
              model:
                variant === "legacy model" || variant === "both"
                  ? { id: "legacy-slug" }
                  : canonicalModel,
            }),
        thinkingOptionId: harnessThinkingOptionIdSchema.parse(
          variant === "legacy model" ? "high" : "legacy-high",
        ),
        permissionModeId: autoMode,
      });
      let stored: StoredThreadRecordV1 = {
        ...record(),
        harnessId: ompHarnessId,
        nativeSessionRef: nativeRef,
        transportModelId: savedCarrier,
        historyMode: "legacy",
      };
      const setTransportModelId = vi.fn(async (_id: string, transportModelId: string) => {
        stored = { ...stored, transportModelId };
        return stored;
      });
      const repository = {
        find: async () => stored,
        alignSnapshot: async (current: StoredThreadRecordV1) => ({ record: current, turns: [] }),
        sessionTreeId: async () => hostThreadId,
        setTransportModelId,
      } as unknown as ExternalThreadRepository;
      const runtime = new ExternalThreadRuntime({
        adapters: new Map<ExternalHarnessId, FakeHarnessAdapter>([["omp", adapter]]),
        repository,
        consumeOutputs: async () => undefined,
        diagnose: () => undefined,
      });

      const resolved = await runtime.resolve(hostThreadId);
      expect(resolved.kind).toBe("external");
      if (resolved.kind !== "external") return;
      const expectedMigrated = encodeExternalTransportSelection("omp", {
        model: canonicalModel,
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
        permissionModeId: autoMode,
      });
      expect(open.mock.calls[0]?.[0]).toMatchObject({ kind: "resume", thinkingOptionId: "high" });
      if (variant === "unconfirmed") {
        expect(stored.transportModelId).toBe(savedCarrier);
        await adapter.close();
        return;
      }
      expect(setTransportModelId).toHaveBeenCalledWith(hostThreadId, expectedMigrated);
      expect(resolved.thread.record.transportModelId).toBe(expectedMigrated);

      await adapter.close();
    },
  );

  it("keeps fallback protection and stored model intact when catalog is unavailable during idle revival", async () => {
    const ompHarnessId = harnessIdSchema.parse("omp");
    const adapter = new FakeHarnessAdapter(ompHarnessId);
    const created = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!created.ok || !(created.value instanceof FakeHarnessSession)) {
      throw new Error("Fake Session did not open");
    }
    const nativeRef = created.value.initialState.nativeRef;
    const fallbackModel = created.value.initialState.effectiveModel;
    if (!nativeRef || !fallbackModel) {
      throw new Error("Fake Session missing expected state");
    }
    const savedCarrier = encodeExternalTransportSelection("omp", {
      model: { id: "retired-model" },
      thinkingOptionId: harnessThinkingOptionIdSchema.parse("low"),
    });
    const stored: StoredThreadRecordV1 = {
      ...record(),
      harnessId: ompHarnessId,
      nativeSessionRef: nativeRef,
      transportModelId: savedCarrier,
      historyMode: "legacy",
    };
    const setTransportModelId = vi.fn();
    const repository = {
      find: async () => stored,
      alignSnapshot: async (current: StoredThreadRecordV1) => ({
        record: current,
        turns: [],
        historicalPlans: new Map(),
      }),
      sessionTreeId: async () => hostThreadId,
      setTransportModelId,
    } as unknown as ExternalThreadRepository;
    const realOpen = adapter.open.bind(adapter);
    vi.spyOn(adapter, "open").mockImplementation(async (input) => {
      if (input.kind === "resume") {
        const knownModel = input.model
          ? adapter.catalog.models.some((candidate) => candidate.ref.id === input.model?.id)
          : false;
        return realOpen({
          kind: "create",
          cwd: input.cwd,
          model: knownModel && input.model ? input.model : fallbackModel,
          ...(input.thinkingOptionId !== undefined
            ? { thinkingOptionId: input.thinkingOptionId }
            : {}),
          ...(input.permissionModeId !== undefined
            ? { permissionModeId: input.permissionModeId }
            : {}),
        });
      }
      return realOpen(input);
    });
    const runtime = new ExternalThreadRuntime({
      adapters: new Map<ExternalHarnessId, FakeHarnessAdapter>([["omp", adapter]]),
      repository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
    });

    const resolved = await runtime.resolve(hostThreadId);
    expect(resolved.kind).toBe("external");
    if (resolved.kind !== "external") return;
    expect(resolved.thread.preserveStoredModelOnFallback).toBe(true);

    // Simulate catalog becoming unavailable when the idle Session revives in place.
    vi.spyOn(adapter, "inspect").mockResolvedValueOnce({
      status: "unavailable",
      error: { code: "unavailable", message: "Gateway offline", retryable: true },
    });
    if (!(resolved.thread.session instanceof FakeHarnessSession)) {
      throw new Error("expected FakeHarnessSession");
    }
    resolved.thread.session.fault({ code: "processExited", message: "gone", retryable: false });
    const err = await runtime.refresh(resolved.thread);
    expect(err).toBeNull();
    expect(setTransportModelId).not.toHaveBeenCalled();
    expect(resolved.thread.record.transportModelId).toBe(savedCarrier);
    expect(resolved.thread.preserveStoredModelOnFallback).toBe(true);
    expect(
      decodeExternalTransportSelection("omp", resolved.thread.transportModelId)?.model,
    ).toEqual(fallbackModel);

    await adapter.close();
  });

  it("does not backfill initialState thinking when restore snapshot exists without effectiveModel or thinking", async () => {
    const ompHarnessId = harnessIdSchema.parse("omp");
    const adapter = new FakeHarnessAdapter(ompHarnessId);
    const created = await adapter.open({
      kind: "create",
      cwd: "/synthetic",
      thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
    });
    if (!created.ok || !(created.value instanceof FakeHarnessSession)) {
      throw new Error("Fake Session did not open");
    }
    const nativeRef = created.value.initialState.nativeRef;
    const fallbackModel = created.value.initialState.effectiveModel;
    if (!nativeRef || !fallbackModel) {
      throw new Error("Fake Session missing expected state");
    }
    expect(created.value.initialState.effectiveThinkingOptionId).toBe("high");
    // Snapshot exists (`state` is defined) with empty thinking options and no effectiveModel/thinking.
    created.value.setStateForSnapshot({
      nativeRef,
      availableThinkingOptions: [],
    });
    vi.spyOn(adapter, "open").mockResolvedValue({ ok: true, value: created.value });

    const savedCarrier = encodeExternalTransportSelection("omp", {
      model: { id: "retired-model" },
      thinkingOptionId: harnessThinkingOptionIdSchema.parse("low"),
    });
    const stored: StoredThreadRecordV1 = {
      ...record(),
      harnessId: ompHarnessId,
      nativeSessionRef: nativeRef,
      transportModelId: savedCarrier,
      historyMode: "legacy",
    };
    const setTransportModelId = vi.fn();
    const repository = {
      find: async () => stored,
      alignSnapshot: async (current: StoredThreadRecordV1) => ({ record: current, turns: [] }),
      sessionTreeId: async () => hostThreadId,
      setTransportModelId,
    } as unknown as ExternalThreadRepository;
    const runtime = new ExternalThreadRuntime({
      adapters: new Map<ExternalHarnessId, FakeHarnessAdapter>([["omp", adapter]]),
      repository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
    });

    const resolved = await runtime.resolve(hostThreadId);
    expect(resolved.kind).toBe("external");
    if (resolved.kind !== "external") return;
    expect(setTransportModelId).not.toHaveBeenCalled();
    expect(resolved.thread.record.transportModelId).toBe(savedCarrier);
    expect(resolved.thread.stateObserver.state.effectiveModel).toEqual(fallbackModel);
    expect(resolved.thread.stateObserver.state.effectiveThinkingOptionId).toBeUndefined();
    expect(decodeExternalTransportSelection("omp", resolved.thread.transportModelId)).toEqual({
      model: fallbackModel,
    });

    await adapter.close();
  });

  it.each(["mapped", "imported", "imported with independent reads", "brokered"] as const)(
    "loads %s history before a cold turn",
    async (source) => {
      const directory = await mkdtemp(path.join(os.tmpdir(), "cx-history-"));
      const store = new MappingStore({ directory });
      const repository = new ExternalThreadRepository(store);
      const adapter = new FakeHarnessAdapter(harnessId);
      const nativeRef = nativeSessionRefSchema.parse({
        harnessId,
        nativeSessionId: "native-prior",
        formatVersion: 1,
      });
      const nativeTurnRef = nativeTurnRefSchema.parse({ ...nativeRef, nativeTurnKey: "prior" });
      const prior: HostThreadSnapshot["turns"][number] = {
        nativeTurnRef,
        input: [{ type: "text", text: "old question" }],
        items: [],
        outcome: { status: "succeeded" },
      };
      const snapshot = { turns: [prior] };
      const importedSource = source.startsWith("imported");
      if (source === "imported with independent reads") {
        // The independent read has not finished when the first Turn would be admitted.
        const background = Promise.withResolvers<{ ok: true; value: HostThreadSnapshot }>();
        adapter.readSnapshot = () => background.promise;
      }
      const catalog = adapter.catalog;
      const session = new FakeHarnessSession(harnessId, catalog, undefined, nativeRef, snapshot);
      vi.spyOn(adapter, "open").mockResolvedValue({ ok: true, value: session });
      const descriptorPath = path.join(directory, "broker.json");
      const socketPath =
        process.platform === "win32"
          ? `\\\\.\\pipe\\cx-history-${randomUUID()}`
          : path.join(directory, "b.sock");
      const broker =
        source === "brokered"
          ? new BrokeredHarnessAdapter({ harnessId, descriptorPath })
          : undefined;
      const server = broker
        ? await startHarnessBrokerServer({ descriptorPath, socketPath, adapter })
        : undefined;
      const runtime = new ExternalThreadRuntime({
        adapters: new Map<ExternalHarnessId, HarnessAdapter>([["pi", broker ?? adapter]]),
        repository,
        consumeOutputs: async () => undefined,
        diagnose: () => undefined,
      });
      try {
        await repository.initialize();
        let threadId = hostThreadId;
        if (importedSource) {
          const candidate = {
            nativeSessionId: nativeRef.nativeSessionId,
            cwd: "/synthetic",
            title: null,
            running: false,
            updatedAt: 1,
          };
          const importAdapter = Object.assign(adapter, {
            sessionImport: {
              listCandidates: async () => ({ ok: true as const, value: [candidate] }),
              resolveCandidate: async () => ({
                ok: true as const,
                value: { candidate, nativeRef },
              }),
            },
          });
          const importer = new HarnessSessionImporter({
            harnessId,
            adapter: importAdapter,
            repository,
          });
          const imported = await importer.import(nativeRef.nativeSessionId);
          if (!imported.ok) throw new Error(imported.error.message);
          threadId = imported.threadId;
        } else {
          await store.createProvisional({
            hostThreadId,
            createRequestId: "create-prior",
            harnessId,
            cwd: "/synthetic",
            transportModelId: "codexhost/pi-native",
            ephemeral: false,
            historyMode: "paginated",
          });
          const turnMappings = [
            { hostTurnId: hostTurnIdSchema.parse("turn-prior"), nativeTurnRef },
          ];
          await store.commitReady({ hostThreadId, nativeSessionRef: nativeRef, turnMappings });
        }
        const resolved = await runtime.resolve(threadId, { skipInitialSnapshot: true });
        if (resolved.kind !== "external") throw new Error(JSON.stringify(resolved));
        const expected = [
          {
            ...(!importedSource ? { id: "turn-prior" } : {}),
            items: [{ type: "userMessage", content: [{ type: "text", text: "old question" }] }],
          },
        ];
        expect(resolved.thread.turns).toMatchObject(expected);
        expect(resolved.thread.hasLoadedHistory).toBe(true);
        expect(resolved.historyFresh).toBe(true);
        expect(await repository.find(threadId)).toMatchObject({
          turnMappings: [{ nativeTurnRef }],
        });
      } finally {
        await broker?.close();
        await server?.close();
        await session.close();
        await adapter.close();
        await repository.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it("skips synchronous session.readSnapshot during cold resolve with skipInitialSnapshot and hydrates in background", async () => {
    const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const created = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!created.ok || !(created.value instanceof FakeHarnessSession)) {
      throw new Error("Fake Session did not open");
    }
    const nativeRef = created.value.initialState.nativeRef!;
    const readSessionSnapshot = vi.spyOn(created.value, "readSnapshot");
    vi.spyOn(adapter, "open").mockResolvedValue({ ok: true, value: created.value });
    const bgSnapshotDeferred = Promise.withResolvers<{
      ok: true;
      value: { turns: [] };
    }>();
    adapter.readSnapshot = vi.fn(() => bgSnapshotDeferred.promise);

    const stored: StoredThreadRecordV1 = {
      ...record(),
      nativeSessionRef: nativeRef,
      turnMappings: [
        {
          hostTurnId: hostTurnIdSchema.parse("turn-prior"),
          nativeTurnRef: {
            harnessId: harnessIdSchema.parse("pi"),
            nativeSessionId: nativeRef.nativeSessionId,
            nativeTurnKey: "native-prior",
            formatVersion: 1,
          },
        },
      ],
    };
    const repository = {
      find: async () => stored,
      alignSnapshot: async (current: StoredThreadRecordV1) => ({
        record: current,
        turns: [{ id: "turn-prior", status: "completed", items: [] }],
        historicalPlans: new Map(),
      }),
      sessionTreeId: async () => hostThreadId,
      setTransportModelId: vi.fn(async (_id: string, transportModelId: string) => ({
        ...stored,
        transportModelId,
      })),
    } as unknown as ExternalThreadRepository;
    const onHistoryHydrated = vi.fn();
    const runtime = new ExternalThreadRuntime({
      adapters: new Map<ExternalHarnessId, FakeHarnessAdapter>([["pi", adapter]]),
      repository,
      consumeOutputs: async () => undefined,
      onHistoryHydrated,
      diagnose: () => undefined,
    });

    const resolved = await runtime.resolve(hostThreadId, { skipInitialSnapshot: true });
    expect(resolved.kind).toBe("external");
    if (resolved.kind !== "external") return;
    // Synchronous session.readSnapshot was skipped completely so turn/start is unblocked.
    expect(readSessionSnapshot).not.toHaveBeenCalled();
    expect(resolved.historyFresh).toBe(false);
    expect(resolved.thread.historyHydrated).toBe(false);

    // Background stateless hydration finishes asynchronously and notifies listeners.
    bgSnapshotDeferred.resolve({ ok: true, value: { turns: [] } });
    await vi.waitFor(() => expect(resolved.thread.historyHydrated).toBe(true));
    expect(resolved.thread.turns).toMatchObject([{ id: "turn-prior" }]);
    expect(onHistoryHydrated).toHaveBeenCalledWith(hostThreadId);

    await adapter.close();
  });
});

describe("ExternalThreadRuntime pending Turn identity", () => {
  const priorTurnId = hostTurnIdSchema.parse("turn-prior");
  const liveTurnId = hostTurnIdSchema.parse("turn-live");
  const nativeSessionId = "native-pending";
  const sessionFailure = {
    ok: false,
    error: { code: "processExited", message: "gone", retryable: false },
  } as const;

  function nativeTurn(nativeSessionId: string, index: number): HostThreadSnapshot["turns"][number] {
    return {
      nativeTurnRef: nativeTurnRefSchema.parse({
        harnessId,
        nativeSessionId,
        nativeTurnKey: `fake-turn-${index}`,
        formatVersion: 1,
      }),
      input: [{ type: "text", text: `prompt ${index}` }],
      items: [],
      outcome: { status: "succeeded" },
    };
  }

  /** Mirror the projection after a live Turn succeeds before its native identity exists. */
  function completeAsIdentityPending(thread: ExternalThread, afterHostTurnId = priorTurnId) {
    const turn = { id: liveTurnId, status: "completed", items: [] };
    thread.pendingIdentityTurns.push({
      hostTurnId: liveTurnId,
      afterHostTurnId,
      turn,
    });
    thread.turns.push(turn);
    thread.historyHydrated = false;
    return turn;
  }

  function loaded(
    resolution: Awaited<ReturnType<ExternalThreadRuntime["resolve"]>>,
  ): ExternalThread {
    if (resolution.kind !== "external") {
      throw new Error(`Fixture Thread did not resolve: ${JSON.stringify(resolution)}`);
    }
    return resolution.thread;
  }

  async function pendingFixture() {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-pending-identity-"));
    const store = new MappingStore({ directory });
    const repository = new ExternalThreadRepository(store);
    const adapter = new FakeHarnessAdapter(harnessId);
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["pi", adapter]]),
      repository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
    });
    const nativeRef = nativeSessionRefSchema.parse({
      harnessId,
      nativeSessionId,
      formatVersion: 1,
    });
    const prior = nativeTurn(nativeSessionId, 1);
    const lagging: HostThreadSnapshot = { turns: [prior] };
    const caughtUp: HostThreadSnapshot = { turns: [prior, nativeTurn(nativeSessionId, 2)] };
    const live = new FakeHarnessSession(harnessId, adapter.catalog, undefined, nativeRef, lagging);
    const resumed = (snapshot = caughtUp) =>
      new FakeHarnessSession(harnessId, adapter.catalog, undefined, nativeRef, snapshot);
    const storedTurnIds = async () =>
      (await repository.find(hostThreadId))?.turnMappings.map(({ hostTurnId }) => hostTurnId);
    const close = async () => {
      await Promise.all(runtime.values().map((thread) => thread.session.close()));
      runtime.clear();
      await adapter.close();
      await repository.close();
      await rm(directory, { recursive: true, force: true });
    };
    await repository.initialize();
    await store.createProvisional({
      hostThreadId,
      createRequestId: "create-pending",
      harnessId,
      cwd: "/synthetic",
      transportModelId: "codexhost/pi-native",
      ephemeral: false,
      historyMode: "paginated",
    });
    await store.commitReady({
      hostThreadId,
      nativeSessionRef: nativeRef,
      turnMappings: [{ hostTurnId: priorTurnId, nativeTurnRef: prior.nativeTurnRef }],
    });
    return { repository, adapter, runtime, live, lagging, caughtUp, resumed, storedTurnIds, close };
  }

  it.each(["resident", "restored", "live tail anchor"] as const)(
    "preserves Turn order and live objects during background hydration (%s)",
    async (mode) => {
      const f = await pendingFixture();
      const background = Promise.withResolvers<{ ok: true; value: HostThreadSnapshot }>();
      f.adapter.readSnapshot = vi.fn(() => background.promise);
      vi.spyOn(f.adapter, "open")
        .mockResolvedValueOnce({ ok: true, value: f.live })
        .mockImplementation(async () => ({ ok: true, value: f.resumed() }));
      try {
        const first = loaded(
          await f.runtime.resolve(hostThreadId, { skipInitialSnapshot: mode !== "restored" }),
        );
        const anchor =
          mode === "live tail anchor"
            ? { id: hostTurnIdSchema.parse("turn-live-anchor"), status: "completed", items: [] }
            : undefined;
        if (anchor) {
          await expect(
            f.runtime.persistTerminalIdentity(first, {
              type: "turn.completed",
              turnId: anchor.id,
              nativeTurnRef: nativeTurn(nativeSessionId, 2).nativeTurnRef,
              outcome: { status: "succeeded" },
            }),
          ).resolves.toBeNull();
          first.turns.push(anchor);
          expect(await f.storedTurnIds()).toEqual([priorTurnId, anchor.id]);
        }
        const liveTurn = completeAsIdentityPending(first, anchor?.id);
        let thread = first;
        if (mode === "restored") {
          f.live.fault(sessionFailure.error);
          f.runtime.markSessionUnavailable(first);
          thread = loaded(await f.runtime.resolve(hostThreadId, { skipInitialSnapshot: true }));
          expect(thread).not.toBe(first);
        }
        expect(thread.historyHydrated).toBe(false);
        expect(thread.hasLoadedHistory).toBe(false);
        expect(thread.turns.at(-1)).toBe(liveTurn);

        const autonomous = { ...nativeTurn(nativeSessionId, 3), input: [] };
        background.resolve({
          ok: true,
          value: anchor ? f.lagging : { turns: [...f.caughtUp.turns, autonomous] },
        });
        await vi.waitFor(() => expect(thread.hasLoadedHistory).toBe(true));
        if (anchor) {
          expect(thread.turns.map(({ id }) => id)).toEqual([priorTurnId, anchor.id, liveTurnId]);
          expect(thread.turns[1]).toBe(anchor);
          expect(thread.turns[2]).toBe(liveTurn);
          expect(thread.pendingIdentityTurns).toEqual([
            { hostTurnId: liveTurnId, afterHostTurnId: anchor.id, turn: liveTurn },
          ]);
          expect(thread.historyHydrated).toBe(false);
          return;
        }
        const mappings = (await f.repository.find(hostThreadId))?.turnMappings;
        const autonomousId = mappings?.find(
          ({ nativeTurnRef }) =>
            nativeTurnRef.nativeTurnKey === autonomous.nativeTurnRef.nativeTurnKey,
        )?.hostTurnId;
        expect(autonomousId).toBeDefined();
        expect(thread.turns.map(({ id }) => id)).toEqual([priorTurnId, liveTurnId, autonomousId]);
        expect(thread.turns[1]).toBe(liveTurn);
        expect(thread.pendingIdentityTurns).toEqual([]);
        expect(thread.historyHydrated).toBe(true);
        expect(mappings?.map(({ hostTurnId }) => hostTurnId)).toEqual([
          priorTurnId,
          liveTurnId,
          autonomousId,
        ]);
      } finally {
        await f.close();
      }
    },
  );

  it.each([
    ["stateless", "lagging"],
    ["stateless", "unsupported"],
    ["stateless", "read error"],
    ["ephemeral", "lagging"],
    ["ephemeral", "open error"],
    ["ephemeral", "read error"],
  ] as const)(
    "retains the live Turn id across a %s cold read with a %s first result",
    async (mode, firstRead) => {
      const f = await pendingFixture();
      const unsupported = {
        ok: false,
        error: { code: "unsupported", message: "stateless read unsupported", retryable: false },
      } as const;
      const stateless = vi
        .fn<NonNullable<HarnessAdapter["readSnapshot"]>>()
        .mockResolvedValue(mode === "stateless" ? { ok: true, value: f.caughtUp } : unsupported);
      f.adapter.readSnapshot = stateless;
      const open = vi
        .spyOn(f.adapter, "open")
        .mockResolvedValueOnce({ ok: true, value: f.live })
        .mockImplementation(async () => ({ ok: true, value: f.resumed() }));
      if (mode === "stateless") {
        stateless.mockResolvedValueOnce(
          firstRead === "lagging"
            ? { ok: true, value: f.lagging }
            : firstRead === "unsupported"
              ? unsupported
              : sessionFailure,
        );
      } else if (firstRead === "open error") {
        open.mockResolvedValueOnce(sessionFailure);
      } else {
        const ephemeral = f.resumed(f.lagging);
        if (firstRead === "read error") {
          vi.spyOn(ephemeral, "readSnapshot").mockResolvedValueOnce(sessionFailure);
        }
        open.mockResolvedValueOnce({ ok: true, value: ephemeral });
      }
      try {
        const thread = loaded(await f.runtime.resolve(hostThreadId));
        completeAsIdentityPending(thread);
        f.live.fault(sessionFailure.error);
        f.runtime.markSessionUnavailable(thread);
        await f.runtime.discardUnavailableIdle(thread);
        expect(f.runtime.get(hostThreadId)).toBe(thread);

        const readOnly = { readOnlyProjection: true, allowEphemeralRestore: true };
        if (mode === "stateless") {
          expect(await f.runtime.readCold(hostThreadId, readOnly)).toEqual({ kind: "unsupported" });
          expect(f.runtime.get(hostThreadId)).toBe(thread);
        }
        const options = { allowEphemeralRestore: mode === "ephemeral" };
        const initial = await f.runtime.readCold(hostThreadId, options);
        if (firstRead === "lagging") {
          expect(initial).toMatchObject({
            kind: "cold",
            turns: [{ id: priorTurnId }, { id: liveTurnId }],
          });
        } else {
          expect(initial.kind).toBe(firstRead === "unsupported" ? "unsupported" : "error");
        }
        expect(await f.storedTurnIds()).toEqual([priorTurnId]);
        expect(f.runtime.get(hostThreadId)).toBeUndefined();

        if (mode === "stateless") {
          const revision = (await f.repository.find(hostThreadId))?.revision;
          expect(await f.runtime.readCold(hostThreadId, readOnly)).toEqual({ kind: "unsupported" });
          stateless.mockResolvedValueOnce({ ok: true, value: f.lagging });
          expect(await f.runtime.readCold(hostThreadId, readOnly)).toMatchObject({
            kind: "cold",
            turns: [{ id: priorTurnId }],
          });
          expect((await f.repository.find(hostThreadId))?.revision).toBe(revision);
          expect(open).toHaveBeenCalledTimes(1);
        }

        const cold = await f.runtime.readCold(hostThreadId, options);
        expect(cold).toMatchObject({
          kind: "cold",
          turns: [{ id: priorTurnId }, { id: liveTurnId }],
        });
        expect(await f.storedTurnIds()).toEqual([priorTurnId, liveTurnId]);
        expect(f.runtime.get(hostThreadId)).toBeUndefined();

        const restored = loaded(await f.runtime.resolve(hostThreadId));
        expect(restored.pendingIdentityTurns).toEqual([]);
        expect(restored.historyHydrated).toBe(true);
      } finally {
        await f.close();
      }
    },
  );

  it.each(["marked unavailable", "readSnapshot invalidState"] as const)(
    "keeps a faulted Thread's pending Turn identity and revives it in place via %s",
    async (mode) => {
      const f = await pendingFixture();
      vi.spyOn(f.adapter, "open")
        .mockResolvedValueOnce({ ok: true, value: f.live })
        .mockResolvedValue({ ok: true, value: f.resumed() });
      try {
        const thread = loaded(await f.runtime.resolve(hostThreadId));
        completeAsIdentityPending(thread);
        f.live.fault({ code: "processExited", message: "gone", retryable: false });
        if (mode === "marked unavailable") f.runtime.markSessionUnavailable(thread);

        await f.runtime.discardUnavailableIdle(thread);
        expect(f.runtime.get(hostThreadId)).toBe(thread);
        expect(thread.pendingIdentityTurns.map(({ hostTurnId }) => hostTurnId)).toEqual([
          liveTurnId,
        ]);

        await expect(f.runtime.refresh(thread)).resolves.toBeNull();
        expect(thread.sessionUnavailable).toBe(false);
        expect(thread.session).not.toBe(f.live);
        expect(thread.turns.map(({ id }) => id)).toEqual([priorTurnId, liveTurnId]);
        expect(thread.pendingIdentityTurns).toEqual([]);
        expect(thread.historyHydrated).toBe(true);
        expect(await f.storedTurnIds()).toEqual([priorTurnId, liveTurnId]);
      } finally {
        await f.close();
      }
    },
  );

  it.each(["lagging restore", "open error", "read error", "delete error"] as const)(
    "carries a pending Turn identity through %s and subsequent refresh",
    async (firstAttempt) => {
      const f = await pendingFixture();
      const resumed = f.resumed(f.lagging);
      const open = vi
        .spyOn(f.adapter, "open")
        .mockResolvedValueOnce({ ok: true, value: f.live })
        .mockResolvedValue({ ok: true, value: resumed });
      if (firstAttempt === "open error") {
        open.mockResolvedValueOnce(sessionFailure);
      } else if (firstAttempt === "read error") {
        const failed = f.resumed();
        vi.spyOn(failed, "readSnapshot").mockResolvedValueOnce(sessionFailure);
        open.mockResolvedValueOnce({ ok: true, value: failed });
      }
      try {
        const first = loaded(await f.runtime.resolve(hostThreadId));
        completeAsIdentityPending(first);
        if (firstAttempt === "delete error") {
          vi.spyOn(f.repository, "removeThread").mockRejectedValueOnce(new Error("delete failed"));
          await expect(f.runtime.deleteThread(hostThreadId)).rejects.toThrow("delete failed");
        } else {
          f.live.fault(sessionFailure.error);
          f.runtime.markSessionUnavailable(first);
          if (firstAttempt !== "lagging restore") {
            expect(await f.runtime.resolve(hostThreadId)).toMatchObject({ kind: "error" });
          }
        }

        if (firstAttempt !== "lagging restore") {
          expect(f.runtime.get(hostThreadId)).toBeUndefined();
          expect(await f.storedTurnIds()).toEqual([priorTurnId]);
        }

        const second = loaded(await f.runtime.resolve(hostThreadId));
        expect(second).not.toBe(first);
        expect(second.sessionUnavailable).toBe(false);
        expect(second.turns.map(({ id }) => id)).toEqual([priorTurnId, liveTurnId]);
        expect(second.pendingIdentityTurns.map(({ hostTurnId }) => hostTurnId)).toEqual([
          liveTurnId,
        ]);
        expect(second.historyHydrated).toBe(false);
        expect(await f.storedTurnIds()).toEqual([priorTurnId]);

        vi.spyOn(resumed, "readSnapshot").mockResolvedValue({ ok: true, value: f.caughtUp });
        await expect(f.runtime.refresh(second)).resolves.toBeNull();
        expect(second.turns.map(({ id }) => id)).toEqual([priorTurnId, liveTurnId]);
        expect(second.pendingIdentityTurns).toEqual([]);
        expect(second.historyHydrated).toBe(true);
        expect(await f.storedTurnIds()).toEqual([priorTurnId, liveTurnId]);
      } finally {
        await f.close();
      }
    },
  );
});

describe("ExternalThreadRuntime cold history cache byte budget", () => {
  function makeRecord(id: string, revision = 1): StoredThreadRecordV1 {
    const parsedId = hostThreadIdSchema.parse(id);
    const nativeSessionId = `native-${id}`;
    return {
      ...record(),
      hostThreadId: parsedId,
      createRequestId: `create-${id}`,
      revision,
      nativeSessionRef: nativeSessionRefSchema.parse({
        harnessId,
        nativeSessionId,
        formatVersion: 1,
      }),
      turnMappings: [
        {
          hostTurnId: hostTurnIdSchema.parse(`turn-${id}-1`),
          nativeTurnRef: nativeTurnRefSchema.parse({
            harnessId,
            nativeSessionId,
            nativeTurnKey: `native-turn-${id}-1`,
            formatVersion: 1,
          }),
        },
      ],
    };
  }

  async function coldCacheFixture(options: {
    maxEntries?: number;
    maxBytes?: number;
    maxEntryBytes?: number;
  }) {
    const adapter = new FakeHarnessAdapter(harnessId);
    const storedById = new Map<string, StoredThreadRecordV1>();
    const payloads = new Map<
      string,
      {
        turns: Record<string, unknown>[];
        historicalPlans: Map<
          string,
          {
            explanation: string | null;
            plan: { step: string; status: "pending" | "inProgress" | "completed" }[];
          }
        >;
      }
    >();
    let deferredBackgroundRead: PromiseWithResolvers<{
      ok: true;
      value: { turns: [] };
    }> | null = null;
    const readSnapshotSpy = vi.fn<NonNullable<HarnessAdapter["readSnapshot"]>>(async () => {
      if (deferredBackgroundRead) return deferredBackgroundRead.promise;
      return { ok: true, value: { turns: [] } };
    });
    adapter.readSnapshot = readSnapshotSpy;
    vi.spyOn(adapter, "open").mockImplementation(async (input) => {
      const nativeRef =
        input.kind === "resume"
          ? input.nativeRef
          : nativeSessionRefSchema.parse({
              harnessId,
              nativeSessionId: "native-new",
              formatVersion: 1,
            });
      return {
        ok: true,
        value: new FakeHarnessSession(harnessId, adapter.catalog, undefined, nativeRef),
      };
    });
    const repository = {
      find: async (id: string) => storedById.get(id) ?? null,
      alignSnapshot: async (current: StoredThreadRecordV1) => {
        const payload = payloads.get(current.hostThreadId) ?? {
          turns: [],
          historicalPlans: new Map(),
        };
        return {
          record: current,
          turns: payload.turns,
          historicalPlans: new Map(payload.historicalPlans),
        };
      },
      sessionTreeId: async (current: StoredThreadRecordV1) => current.hostThreadId,
      setTransportModelId: vi.fn(async (id: string, transportModelId: string) => {
        const existing = storedById.get(id)!;
        const next = { ...existing, transportModelId };
        storedById.set(id, next);
        return next;
      }),
    } as unknown as ExternalThreadRepository;
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["pi", adapter]]),
      repository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
      coldHistoryCache: options,
    });
    return {
      adapter,
      runtime,
      storedById,
      payloads,
      readSnapshotSpy,
      deferNextReadSnapshot() {
        deferredBackgroundRead = Promise.withResolvers<{ ok: true; value: { turns: [] } }>();
        return deferredBackgroundRead;
      },
      clearDeferredReadSnapshot() {
        deferredBackgroundRead = null;
      },
    };
  }

  it("evicts oldest cached histories by total byte budget including historicalPlans and preserves consume-on-read", async () => {
    const t1 = "thread-cold-1";
    const t2 = "thread-cold-2";
    const t3 = "thread-cold-3";
    const turns1 = [
      {
        id: "turn-1",
        status: "completed",
        items: [{ type: "agentMessage", text: "a".repeat(600) }],
      },
    ];
    const plans1 = new Map();
    const turns2 = [{ id: "turn-2", status: "completed", items: [] }];
    const plans2 = new Map([
      [
        "turn-2",
        {
          explanation: "plan-" + "p".repeat(500),
          plan: [{ step: "step-" + "s".repeat(200), status: "inProgress" as const }],
        },
      ],
    ]);
    const turns3 = [
      {
        id: "turn-3",
        status: "completed",
        items: [{ type: "agentMessage", text: "c".repeat(600) }],
      },
    ];
    const plans3 = new Map();

    const bytes1 = estimateColdHistoryEntryBytes(t1, {
      revision: 1,
      turns: turns1,
      historicalPlans: plans1,
    });
    const bytes2 = estimateColdHistoryEntryBytes(t2, {
      revision: 1,
      turns: turns2,
      historicalPlans: plans2,
    });
    const bytes3 = estimateColdHistoryEntryBytes(t3, {
      revision: 1,
      turns: turns3,
      historicalPlans: plans3,
    });
    expect(bytes2).toBeGreaterThan(
      estimateColdHistoryEntryBytes(t2, { revision: 1, turns: turns2, historicalPlans: new Map() }),
    );

    const f = await coldCacheFixture({
      maxBytes: bytes1 + bytes2 + 32,
      maxEntryBytes: Math.max(bytes1, bytes2, bytes3) + 64,
    });
    try {
      f.storedById.set(t1, makeRecord(t1, 1));
      f.storedById.set(t2, makeRecord(t2, 1));
      f.storedById.set(t3, makeRecord(t3, 1));
      f.payloads.set(t1, { turns: turns1, historicalPlans: plans1 });
      f.payloads.set(t2, { turns: turns2, historicalPlans: plans2 });
      f.payloads.set(t3, { turns: turns3, historicalPlans: plans3 });

      expect((await f.runtime.readCold(t1)).kind).toBe("cold");
      expect(f.runtime.coldHistoryCacheStats).toEqual({ size: 1, totalBytes: bytes1 });
      expect((await f.runtime.readCold(t2)).kind).toBe("cold");
      expect(f.runtime.coldHistoryCacheStats).toEqual({ size: 2, totalBytes: bytes1 + bytes2 });

      // Adding t3 exceeds maxBytes and evicts oldest entry t1 while retaining t2 and t3.
      expect((await f.runtime.readCold(t3)).kind).toBe("cold");
      expect(f.runtime.coldHistoryCacheStats).toEqual({ size: 2, totalBytes: bytes2 + bytes3 });

      // t2 hits cache, restores historicalPlans without background readSnapshot, and is consumed on read.
      const callsBeforeT2 = f.readSnapshotSpy.mock.calls.length;
      const resolved2 = await f.runtime.resolve(t2, { skipInitialSnapshot: true });
      expect(resolved2.kind).toBe("external");
      if (resolved2.kind !== "external") return;
      expect(resolved2.thread.historyHydrated).toBe(true);
      expect(resolved2.thread.historicalPlans.get("turn-2")).toEqual(plans2.get("turn-2"));
      expect(f.readSnapshotSpy.mock.calls.length).toBe(callsBeforeT2);
      expect(f.runtime.coldHistoryCacheStats).toEqual({ size: 1, totalBytes: bytes3 });

      // Evicted t1 misses cache and falls back to background hydration.
      const bgRead = f.deferNextReadSnapshot();
      const callsBeforeT1 = f.readSnapshotSpy.mock.calls.length;
      const resolved1 = await f.runtime.resolve(t1, { skipInitialSnapshot: true });
      expect(resolved1.kind).toBe("external");
      if (resolved1.kind !== "external") return;
      expect(resolved1.thread.historyHydrated).toBe(false);
      await vi.waitFor(() => expect(f.readSnapshotSpy.mock.calls.length).toBe(callsBeforeT1 + 1));
      bgRead.resolve({ ok: true, value: { turns: [] } });
      f.clearDeferredReadSnapshot();
      await vi.waitFor(() => expect(resolved1.thread.historyHydrated).toBe(true));
      expect(f.runtime.coldHistoryCacheStats).toEqual({ size: 1, totalBytes: bytes3 });
    } finally {
      f.runtime.close();
      await f.adapter.close();
    }
  });

  it("skips oversized entries, drops stale prior entries, and keeps bytes exact across replace, revision mismatch, remove, clear, and close", async () => {
    const t1 = "thread-cold-a";
    const t2 = "thread-cold-b";
    const smallTurns = [
      {
        id: "turn-s",
        status: "completed",
        items: [{ type: "agentMessage", text: "x".repeat(120) }],
      },
    ];
    const mediumTurns = [
      {
        id: "turn-m",
        status: "completed",
        items: [{ type: "agentMessage", text: "y".repeat(300) }],
      },
    ];
    const hugeTurns = [
      {
        id: "turn-h",
        status: "completed",
        items: [{ type: "agentMessage", text: "z".repeat(2_000) }],
      },
    ];

    const smallBytes1 = estimateColdHistoryEntryBytes(t1, {
      revision: 1,
      turns: smallTurns,
      historicalPlans: new Map(),
    });
    const mediumBytes1 = estimateColdHistoryEntryBytes(t1, {
      revision: 1,
      turns: mediumTurns,
      historicalPlans: new Map(),
    });
    const smallBytes2 = estimateColdHistoryEntryBytes(t2, {
      revision: 1,
      turns: smallTurns,
      historicalPlans: new Map(),
    });

    const f = await coldCacheFixture({
      maxBytes: mediumBytes1 + smallBytes2 + 512,
      maxEntryBytes: mediumBytes1 + 64,
    });
    try {
      f.storedById.set(t1, makeRecord(t1, 1));
      f.storedById.set(t2, makeRecord(t2, 1));
      f.payloads.set(t1, { turns: smallTurns, historicalPlans: new Map() });
      f.payloads.set(t2, { turns: smallTurns, historicalPlans: new Map() });

      // Initial cache + replacement on same hostThreadId keeps totalBytes exact.
      expect((await f.runtime.readCold(t1)).kind).toBe("cold");
      expect(f.runtime.coldHistoryCacheStats).toEqual({ size: 1, totalBytes: smallBytes1 });
      f.payloads.set(t1, { turns: mediumTurns, historicalPlans: new Map() });
      expect((await f.runtime.readCold(t1)).kind).toBe("cold");
      expect(f.runtime.coldHistoryCacheStats).toEqual({ size: 1, totalBytes: mediumBytes1 });
      expect((await f.runtime.readCold(t2)).kind).toBe("cold");
      expect(f.runtime.coldHistoryCacheStats).toEqual({
        size: 2,
        totalBytes: mediumBytes1 + smallBytes2,
      });

      // Oversized write for t1 skips caching AND removes t1's stale entry without touching t2.
      f.payloads.set(t1, { turns: hugeTurns, historicalPlans: new Map() });
      expect((await f.runtime.readCold(t1)).kind).toBe("cold");
      expect(f.runtime.coldHistoryCacheStats).toEqual({ size: 1, totalBytes: smallBytes2 });

      // Revision mismatch on t2 rejects stale cache, triggers background hydration, and consumes the entry.
      f.storedById.set(t2, makeRecord(t2, 2));
      const bgRead = f.deferNextReadSnapshot();
      const callsBeforeT2 = f.readSnapshotSpy.mock.calls.length;
      const resolved2 = await f.runtime.resolve(t2, { skipInitialSnapshot: true });
      expect(resolved2.kind).toBe("external");
      if (resolved2.kind !== "external") return;
      expect(resolved2.thread.historyHydrated).toBe(false);
      expect(f.runtime.coldHistoryCacheStats).toEqual({ size: 0, totalBytes: 0 });
      await vi.waitFor(() => expect(f.readSnapshotSpy.mock.calls.length).toBe(callsBeforeT2 + 1));
      bgRead.resolve({ ok: true, value: { turns: [] } });
      f.clearDeferredReadSnapshot();
      await vi.waitFor(() => expect(resolved2.thread.historyHydrated).toBe(true));

      // remove(), clear(), and close() keep totalBytes synchronized and never negative.
      f.runtime.remove(t2);
      f.payloads.set(t1, { turns: smallTurns, historicalPlans: new Map() });
      expect((await f.runtime.readCold(t1)).kind).toBe("cold");
      expect((await f.runtime.readCold(t2)).kind).toBe("cold");
      expect(f.runtime.coldHistoryCacheStats).toEqual({
        size: 2,
        totalBytes: smallBytes1 + smallBytes2,
      });
      f.runtime.remove(t1);
      expect(f.runtime.coldHistoryCacheStats).toEqual({ size: 1, totalBytes: smallBytes2 });
      f.runtime.remove(t1);
      expect(f.runtime.coldHistoryCacheStats).toEqual({ size: 1, totalBytes: smallBytes2 });

      f.runtime.clear();
      expect(f.runtime.coldHistoryCacheStats).toEqual({ size: 0, totalBytes: 0 });

      expect((await f.runtime.readCold(t1)).kind).toBe("cold");
      expect(f.runtime.coldHistoryCacheStats).toEqual({ size: 1, totalBytes: smallBytes1 });
      f.runtime.close();
      expect(f.runtime.coldHistoryCacheStats).toEqual({ size: 0, totalBytes: 0 });
    } finally {
      f.runtime.close();
      await f.adapter.close();
    }
  });
});
