import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  HarnessAdapter,
  OpenSessionInput,
  HostThreadSnapshot,
} from "@codexhost/harness-adapter";
import { FakeHarnessAdapter, FakeHarnessSession } from "@codexhost/harness-adapter/testing";
import { MappingStore } from "@codexhost/mapping-store";
import {
  decodeExternalTransportSelection,
  encodeExternalTransportSelection,
  type ExternalHarnessId,
  type JsonObject,
} from "@codexhost/protocol-core";
import {
  harnessIdSchema,
  harnessModelCatalogSchema,
  harnessModelRefSchema,
  harnessThinkingOptionIdSchema,
  hostThreadIdSchema,
  hostTurnIdSchema,
  jsonObjectSchema,
  nativeCheckpointRefSchema,
  nativeSessionRefSchema,
  nativeTurnRefSchema,
} from "@codexhost/shared-contracts";
import { describe, expect, it, vi } from "vitest";
import { executeExternalThreadFork } from "../src/external-thread-fork.js";
import { ExternalThreadRepository } from "../src/external-thread-repository.js";
import { ExternalThreadRuntime } from "../src/external-thread-runtime.js";
import {
  closeFixture,
  completePiTurn,
  createFixture,
  requestId,
  startExternalThread,
  stopFixture,
  writeRequest,
} from "./app-server-host-fixture.js";

const normal = harnessModelRefSchema.parse({ id: "normal" });
const fast = harnessModelRefSchema.parse({ id: "priority" });
const catalog = harnessModelCatalogSchema.parse({
  models: [{ ref: normal, fastModel: fast, label: "Model", supportedThinkingOptionIds: ["high"] }],
  thinkingOptions: [{ id: "high", label: "High" }],
  defaultModel: normal,
  defaultThinkingOptionId: "high",
});
const fastTransport = encodeExternalTransportSelection("pi", {
  model: fast,
  thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
});

/** Like Pi, Fork starts with no process-local Fast flag; Resume applies the saved Model ref. */
class NativeForkDefaultsAdapter extends FakeHarnessAdapter {
  readonly resumedModels: (typeof normal | undefined)[] = [];
  constructor(readonly snapshots = new Map<string, HostThreadSnapshot>()) {
    super(harnessIdSchema.parse("pi"), catalog);
  }
  override async open(input: OpenSessionInput) {
    if (input.kind === "resume") {
      const snapshot = this.snapshots.get(input.nativeRef.nativeSessionId);
      if (snapshot) {
        this.resumedModels.push(input.model);
        const session = new FakeHarnessSession(
          this.harnessId,
          catalog,
          input.model ?? normal,
          input.nativeRef,
          snapshot,
          true,
          input.cwd,
          true,
          catalog.defaultThinkingOptionId,
        );
        this.sessions.push(session);
        return { ok: true as const, value: session };
      }
    }
    const opened = await super.open(input);
    if (input.kind === "fork" && opened.ok) {
      const selected = await opened.value.execute({ type: "model.select", model: normal });
      if (!selected.ok) throw new Error(selected.error.message);
      const snapshot = await opened.value.readSnapshot();
      const nativeRef = opened.value.initialState.nativeRef;
      if (!snapshot.ok || !nativeRef) throw new Error("Missing derived fixture snapshot");
      this.snapshots.set(nativeRef.nativeSessionId, snapshot.value);
    }
    return opened;
  }
}

describe("External Fork Model persistence", () => {
  it("persists the derived normal Model and does not re-enable Fast after reopening", async () => {
    const adapter = new NativeForkDefaultsAdapter();
    const fixture = createFixture({ externalAdapters: new Map([["pi", adapter]]) });
    let reopened: ReturnType<typeof createFixture> | undefined;
    try {
      const sourceId = await startExternalThread(fixture, fastTransport);
      await completePiTurn(fixture, sourceId, 2);
      writeRequest(fixture.desktopInput, {
        id: 3,
        method: "thread/fork",
        params: { threadId: sourceId },
      });
      const response = await fixture.collector.waitFor((message) => requestId(message, 3));
      expect(response.error).toBeUndefined();
      const derivedId = ((response.result as JsonObject).thread as JsonObject).id;
      if (typeof derivedId !== "string") throw new Error("Missing derived Thread ID");
      const saved = await fixture.mappingStore.getThread(hostThreadIdSchema.parse(derivedId));
      if (!saved) throw new Error("Missing derived record");
      expect(decodeExternalTransportSelection("pi", saved.transportModelId)).toMatchObject({
        model: normal,
        thinkingOptionId: "high",
      });
      expect(adapter.sessions.at(-1)?.state.effectiveModel).toEqual(normal);
      expect(adapter.sessions[0]?.state.effectiveModel).toEqual(fast);
      expect(
        (await fixture.mappingStore.getThread(hostThreadIdSchema.parse(sourceId)))
          ?.transportModelId,
      ).toBe(fastTransport);
      await closeFixture(fixture);
      const restoredAdapter = new NativeForkDefaultsAdapter(adapter.snapshots);
      reopened = createFixture({
        mappingStoreDirectory: fixture.mappingStoreDirectory,
        externalAdapters: new Map([["pi", restoredAdapter]]),
      });
      await reopened.ready;
      writeRequest(reopened.desktopInput, {
        id: 4,
        method: "thread/resume",
        params: { threadId: derivedId },
      });
      const restored = await reopened.collector.waitFor((message) => requestId(message, 4));
      expect(restored.error).toBeUndefined();
      expect(restoredAdapter.resumedModels).toEqual([normal]);
      expect(restoredAdapter.sessions.at(-1)?.state.effectiveModel).toEqual(normal);
    } finally {
      if (reopened) await closeFixture(reopened);
      await stopFixture(fixture);
    }
  });

  it("removes the provisional Fork and closes its Session if saving the actual Model fails", async () => {
    const adapter = new NativeForkDefaultsAdapter();
    const fixtureDirectory = mkdtempSync(path.join(os.tmpdir(), "codexhost-fork-model-"));
    const store = new MappingStore({
      directory: fixtureDirectory,
      beforeReplace(record) {
        if (
          record.state === "creating" &&
          record.forkSource &&
          decodeExternalTransportSelection("pi", record.transportModelId)?.model?.id === normal.id
        )
          throw new Error("Model persistence failed");
      },
    });
    const fixture = createFixture({
      mappingStore: store,
      mappingStoreDirectory: fixtureDirectory,
      externalAdapters: new Map([["pi", adapter]]),
    });
    try {
      const sourceId = await startExternalThread(fixture, fastTransport);
      await completePiTurn(fixture, sourceId, 2);
      writeRequest(fixture.desktopInput, {
        id: 3,
        method: "thread/fork",
        params: { threadId: sourceId },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 3)),
      ).resolves.toMatchObject({ error: { code: -32081 } });
      expect(await store.listThreads()).toHaveLength(1);
      await expect(adapter.sessions.at(-1)?.readSnapshot()).resolves.toMatchObject({
        ok: false,
        error: { code: "invalidState" },
      });
      expect(adapter.sessions[0]?.state.effectiveModel).toEqual(fast);
    } finally {
      await stopFixture(fixture);
    }
  });
});

const sonnet = harnessModelRefSchema.parse({ id: "sonnet" });
const opus = harnessModelRefSchema.parse({ id: "opus" });
const switchCatalog = harnessModelCatalogSchema.parse({
  models: [
    { ref: sonnet, label: "Sonnet", supportedThinkingOptionIds: ["high"] },
    { ref: opus, label: "Opus", supportedThinkingOptionIds: ["high"] },
  ],
  thinkingOptions: [{ id: "high", label: "High" }],
  defaultModel: sonnet,
  defaultThinkingOptionId: "high",
});
const sonnetTransport = encodeExternalTransportSelection("pi", {
  model: sonnet,
  thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
});

/** Like Claude Code: Resume applies the saved Model, and a Fork confirms no Model of its own. */
class NativeModelSwitchAdapter extends FakeHarnessAdapter {
  readonly resumedModels: (typeof sonnet | undefined)[] = [];
  constructor(readonly snapshots = new Map<string, HostThreadSnapshot>()) {
    super(harnessIdSchema.parse("pi"), switchCatalog);
  }
  override async open(input: OpenSessionInput) {
    if (input.kind === "resume" && this.snapshots.has(input.nativeRef.nativeSessionId)) {
      this.resumedModels.push(input.model);
      const session = new FakeHarnessSession(
        this.harnessId,
        switchCatalog,
        input.model,
        input.nativeRef,
        this.snapshots.get(input.nativeRef.nativeSessionId),
        true,
        input.cwd,
      );
      this.sessions.push(session);
      return { ok: true as const, value: session };
    }
    const opened = await super.open(input);
    if (input.kind !== "fork" || !opened.ok) return opened;
    const snapshot = await opened.value.readSnapshot();
    const nativeRef = opened.value.initialState.nativeRef;
    if (!snapshot.ok || !nativeRef) throw new Error("Missing derived fixture snapshot");
    const unconfirmed = new FakeHarnessSession(
      this.harnessId,
      switchCatalog,
      sonnet,
      nativeRef,
      snapshot.value,
      true,
      input.cwd,
    );
    // Claude Code opens a Fork without confirming the Model it would run.
    Object.defineProperty(unconfirmed, "initialState", { value: { nativeRef } });
    this.sessions.push(unconfirmed);
    return { ok: true as const, value: unconfirmed };
  }
}

describe("External selected Model persistence", () => {
  it("keeps a selected Model across Fork and reopening", async () => {
    const adapter = new NativeModelSwitchAdapter();
    const fixture = createFixture({ externalAdapters: new Map([["pi", adapter]]) });
    let reopened: ReturnType<typeof createFixture> | undefined;
    try {
      const sourceId = await startExternalThread(fixture, sonnetTransport);
      await completePiTurn(fixture, sourceId, 2);
      const source = adapter.sessions[0];
      if (!source) throw new Error("Missing source Session");
      writeRequest(fixture.desktopInput, {
        id: 5,
        method: "codexhost/thread/model/select",
        params: jsonObjectSchema.parse({ threadId: sourceId, model: opus }),
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 5)),
      ).resolves.toMatchObject({ result: { effectiveModel: opus } });
      const sourceThreadId = hostThreadIdSchema.parse(sourceId);
      const saved = await fixture.mappingStore.getThread(sourceThreadId);
      expect(decodeExternalTransportSelection("pi", saved?.transportModelId)).toMatchObject({
        model: opus,
        thinkingOptionId: "high",
      });

      writeRequest(fixture.desktopInput, {
        id: 3,
        method: "thread/fork",
        params: { threadId: sourceId },
      });
      const response = await fixture.collector.waitFor((message) => requestId(message, 3));
      expect(response.error).toBeUndefined();
      const derivedId = ((response.result as JsonObject).thread as JsonObject).id;
      if (typeof derivedId !== "string") throw new Error("Missing derived Thread ID");
      expect(adapter.sessions.at(-1)?.state.effectiveModel).toEqual(opus);
      const derived = await fixture.mappingStore.getThread(hostThreadIdSchema.parse(derivedId));
      expect(decodeExternalTransportSelection("pi", derived?.transportModelId)).toMatchObject({
        model: opus,
      });

      const sourceSnapshot = await source.readSnapshot();
      const sourceRef = source.initialState.nativeRef;
      if (!sourceSnapshot.ok || !sourceRef) throw new Error("Missing source snapshot");
      await closeFixture(fixture);
      const restoredAdapter = new NativeModelSwitchAdapter(
        new Map([[sourceRef.nativeSessionId, sourceSnapshot.value]]),
      );
      reopened = createFixture({
        mappingStoreDirectory: fixture.mappingStoreDirectory,
        externalAdapters: new Map([["pi", restoredAdapter]]),
      });
      await reopened.ready;
      writeRequest(reopened.desktopInput, {
        id: 4,
        method: "thread/resume",
        params: { threadId: sourceId },
      });
      const restored = await reopened.collector.waitFor((message) => requestId(message, 4));
      expect(restored.error).toBeUndefined();
      expect(restoredAdapter.resumedModels).toEqual([opus]);
    } finally {
      if (reopened) await closeFixture(reopened);
      await stopFixture(fixture);
    }
  });
});

describe("External Fork with pendingIdentityTurns", () => {
  async function createForkFixture(mappedCount: number) {
    const directory = mkdtempSync(path.join(os.tmpdir(), "codexhost-fork-pending-"));
    const store = new MappingStore({ directory });
    const repository = new ExternalThreadRepository(store);
    await repository.initialize();
    const harnessId = harnessIdSchema.parse("pi");
    const adapter = new FakeHarnessAdapter(harnessId);
    const adapters = new Map<ExternalHarnessId, HarnessAdapter>([["pi", adapter]]);
    const runtime = new ExternalThreadRuntime({
      adapters,
      repository,
      consumeOutputs: async () => undefined,
      diagnose: () => undefined,
    });
    const sourceId = hostThreadIdSchema.parse("source");
    const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!opened.ok || !opened.value.initialState.nativeRef) {
      throw new Error("Failed to open source FakeHarnessSession");
    }
    const session = opened.value;
    const nativeRef = session.initialState.nativeRef;
    const history: HostThreadSnapshot = {
      turns: Array.from({ length: mappedCount }, (_, index) => ({
        nativeTurnRef: nativeTurnRefSchema.parse({
          ...nativeRef,
          nativeTurnKey: `turn-${index}`,
        }),
        checkpoint: nativeCheckpointRefSchema.parse({
          ...nativeRef,
          checkpointId: `checkpoint-${index}`,
        }),
        input: [{ type: "text", text: `prompt ${index}` }],
        items: [],
        outcome: { status: "succeeded" },
      })),
    };
    vi.spyOn(session, "readSnapshot").mockResolvedValue({ ok: true, value: history });
    vi.spyOn(session, "persistedSnapshot").mockReturnValue(history);
    await store.createProvisional({
      hostThreadId: sourceId,
      createRequestId: "create-source",
      harnessId,
      cwd: "/synthetic",
      transportModelId: "codexhost/pi-native",
      ephemeral: false,
      historyMode: "paginated",
    });
    const record = await store.commitReady({
      hostThreadId: sourceId,
      nativeSessionRef: nativeRef,
      turnMappings: history.turns.map((turn, index) => ({
        hostTurnId: hostTurnIdSchema.parse(`t-${index}`),
        nativeTurnRef: turn.nativeTurnRef,
        nativeCheckpointRef: turn.checkpoint,
      })),
    });
    const source = runtime.register({
      record,
      session,
      sessionId: sourceId,
      thread: { id: sourceId },
      turns: [],
    });
    const openSpy = vi.spyOn(adapter, "open");
    return {
      source,
      openSpy,
      fork: (extra: Partial<Parameters<typeof executeExternalThreadFork>[0]["fork"]> = {}) =>
        executeExternalThreadFork({
          source,
          fork: { threadId: sourceId, excludeTurns: false, ...extra },
          adapters,
          repository,
          runtime,
        }),
      async close() {
        await Promise.all(runtime.values().map((thread) => thread.session.close()));
        runtime.clear();
        await repository.close();
        await rm(directory, { recursive: true, force: true });
      },
    };
  }

  it("refuses default and attached forks when unconfirmed pending turns exist, including before any mapped turn", async () => {
    const tailFixture = await createForkFixture(1);
    const emptyFixture = await createForkFixture(0);
    try {
      const pendingTail = hostTurnIdSchema.parse("p-tail");
      tailFixture.source.pendingIdentityTurns.push({
        hostTurnId: pendingTail,
        afterHostTurnId: hostTurnIdSchema.parse("t-0"),
        turn: { id: pendingTail, status: "completed", items: [] },
      });
      await expect(tailFixture.fork()).resolves.toMatchObject({
        ok: false,
        error: { code: -32080 },
      });
      expect(tailFixture.openSpy).not.toHaveBeenCalled();

      const pendingFirst = hostTurnIdSchema.parse("p-first");
      emptyFixture.source.pendingIdentityTurns.push({
        hostTurnId: pendingFirst,
        turn: { id: pendingFirst, status: "completed", items: [] },
      });
      await expect(emptyFixture.fork({ attachToSource: true })).resolves.toMatchObject({
        ok: false,
        error: { code: -32080 },
      });
      expect(emptyFixture.openSpy).not.toHaveBeenCalled();
    } finally {
      await tailFixture.close();
      await emptyFixture.close();
    }
  });

  it("rejects explicit boundaries at or after a pending turn, while allowing boundaries strictly earlier", async () => {
    const midFixture = await createForkFixture(2);
    const tailFixture = await createForkFixture(2);
    try {
      const pendingMid = hostTurnIdSchema.parse("p-mid");
      // Visible order: [t-0, p-mid, t-1]
      midFixture.source.pendingIdentityTurns.push({
        hostTurnId: pendingMid,
        afterHostTurnId: hostTurnIdSchema.parse("t-0"),
        turn: { id: pendingMid, status: "completed", items: [] },
      });
      await expect(midFixture.fork({ lastTurnId: pendingMid })).resolves.toMatchObject({
        ok: false,
        error: { code: -32080 },
      });
      await expect(midFixture.fork({ beforeTurnId: pendingMid })).resolves.toMatchObject({
        ok: false,
        error: { code: -32080 },
      });
      await expect(
        midFixture.fork({ lastTurnId: hostTurnIdSchema.parse("t-1") }),
      ).resolves.toMatchObject({ ok: false, error: { code: -32080 } });
      await expect(
        midFixture.fork({ beforeTurnId: hostTurnIdSchema.parse("t-1") }),
      ).resolves.toMatchObject({ ok: false, error: { code: -32080 } });
      expect(midFixture.openSpy).not.toHaveBeenCalled();
      // Forking through t-0 is strictly earlier than p-mid and must still succeed.
      await expect(
        midFixture.fork({ lastTurnId: hostTurnIdSchema.parse("t-0") }),
      ).resolves.toMatchObject({
        ok: true,
        derived: { record: { forkSource: { hostTurnId: "t-0" } } },
      });

      const pendingTail = hostTurnIdSchema.parse("p-tail");
      // Visible order: [t-0, t-1, p-tail]
      tailFixture.source.pendingIdentityTurns.push({
        hostTurnId: pendingTail,
        afterHostTurnId: hostTurnIdSchema.parse("t-1"),
        turn: { id: pendingTail, status: "completed", items: [] },
      });
      await expect(
        tailFixture.fork({ lastTurnId: hostTurnIdSchema.parse("t-1") }),
      ).resolves.toMatchObject({
        ok: true,
        derived: { record: { forkSource: { hostTurnId: "t-1" } } },
      });
      await expect(
        tailFixture.fork({ beforeTurnId: hostTurnIdSchema.parse("t-1") }),
      ).resolves.toMatchObject({
        ok: true,
        derived: { record: { forkSource: { hostTurnId: "t-0" } } },
      });
    } finally {
      await midFixture.close();
      await tailFixture.close();
    }
  });

  it("persists the source relation when an ephemeral or attached Side Chat forks before any completed Turn", async () => {
    const ephemeralFixture = await createForkFixture(0);
    const attachedFixture = await createForkFixture(0);
    try {
      const ephemeral = await ephemeralFixture.fork({ ephemeral: true });
      expect(ephemeral.ok).toBe(true);
      if (!ephemeral.ok) throw new Error("Ephemeral no-history fork failed");
      // Related-thread verification matches ephemeral Side Chats by attachedToThreadId
      // or forkSource.hostThreadId; with no completed Turn there is no boundary Turn
      // to record, so the persisted relation must be the attached source with a
      // known zero inherited boundary.
      expect(ephemeral.derived.record).toMatchObject({
        ephemeral: true,
        attachedToThreadId: "source",
        inheritedTurnCount: 0,
      });
      expect(ephemeral.derived.record.forkSource).toBeUndefined();
      // On the wire an ephemeral fork is a plain fork: forkedFromId names the
      // source, and no attachedToThreadId suppresses its started announcement.
      expect(ephemeral.thread).toMatchObject({ forkedFromId: "source" });
      expect(ephemeral.thread.attachedToThreadId).toBeUndefined();

      const attached = await attachedFixture.fork({ attachToSource: true });
      expect(attached.ok).toBe(true);
      if (!attached.ok) throw new Error("Attached no-history fork failed");
      expect(attached.derived.record).toMatchObject({
        ephemeral: false,
        attachedToThreadId: "source",
        inheritedTurnCount: 0,
      });
    } finally {
      await ephemeralFixture.close();
      await attachedFixture.close();
    }
  });
});
