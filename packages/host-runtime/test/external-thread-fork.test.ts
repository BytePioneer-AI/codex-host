import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OpenSessionInput, HostThreadSnapshot } from "@codexhost/harness-adapter";
import { FakeHarnessAdapter, FakeHarnessSession } from "@codexhost/harness-adapter/testing";
import { MappingStore } from "@codexhost/mapping-store";
import {
  decodeExternalTransportSelection,
  encodeExternalTransportSelection,
  type JsonObject,
} from "@codexhost/protocol-core";
import {
  harnessIdSchema,
  harnessModelCatalogSchema,
  harnessModelRefSchema,
  harnessThinkingOptionIdSchema,
  hostThreadIdSchema,
  jsonObjectSchema,
} from "@codexhost/shared-contracts";
import { describe, expect, it } from "vitest";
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
  it.each([
    { model: normal, tokens: 300000, empty: false },
    { model: fast, tokens: 300000, empty: false },
    { model: normal, tokens: undefined, empty: false },
    { model: normal, tokens: 600000, empty: true },
  ])(
    "saves the confirmed configuration of a Fork ($model.id, $tokens, empty=$empty)",
    async ({ model, tokens, empty }) => {
      class Adapter extends FakeHarnessAdapter {
        override async open(input: OpenSessionInput) {
          const result = await super.open(input);
          if (result.ok && result.value instanceof FakeHarnessSession) {
            const derived = input.kind === "fork" || this.sessions.length > 1;
            const state = {
              ...result.value.state,
              effectiveModel: derived ? model : fast,
            };
            const value = derived ? tokens : 600000;
            if (value !== undefined) {
              state.contextWindow = {
                currentValue: value,
                options: [{ value: value, label: String(value) }],
              };
            } else {
              delete state.contextWindow;
            }
            if (derived && (tokens === undefined || empty)) {
              delete state.effectiveThinkingOptionId;
              delete result.value.initialState.effectiveThinkingOptionId;
              state.availableThinkingOptions = [];
            }
            Object.assign(result.value.initialState, state);
            result.value.setStateForSnapshot(state);
          }
          return result;
        }
      }
      const adapter = new Adapter(harnessIdSchema.parse("pi"), catalog);
      const fixture = createFixture({ externalAdapters: new Map([["pi", adapter]]) });
      try {
        const sourceId = await startExternalThread(
          fixture,
          encodeExternalTransportSelection("pi", {
            model: fast,
            thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
            contextWindowTokens: 600000,
          }),
        );
        if (!empty) {
          await completePiTurn(fixture, sourceId, 2);
        }
        writeRequest(fixture.desktopInput, {
          id: 3,
          method: "thread/fork",
          params: { threadId: sourceId, ...(empty ? { ephemeral: true } : {}) },
        });
        const response = await fixture.collector.waitFor((message) => requestId(message, 3));
        expect(response).toHaveProperty("result");
        const childId = ((response.result as JsonObject).thread as JsonObject).id as string;
        const record = await fixture.mappingStore.getThread(hostThreadIdSchema.parse(childId));
        expect(record).toBeDefined();
        const saved = decodeExternalTransportSelection("pi", record!.transportModelId);
        expect(saved?.model).toEqual(model);
        expect(saved?.contextWindowTokens).toBe(tokens);
        expect(saved?.thinkingOptionId).toBe(tokens === undefined || empty ? undefined : "high");
      } finally {
        await stopFixture(fixture);
      }
    },
  );
  it.each([false, true])(
    "inherits an empty Fork budget only from the selected Model (same=%s)",
    async (sameModel) => {
      const inputs: OpenSessionInput[] = [];
      class Adapter extends FakeHarnessAdapter {
        override async open(input: OpenSessionInput) {
          inputs.push(input);
          const result = await super.open(input);
          if (result.ok && input.kind === "create" && input.contextWindowTokens !== undefined) {
            Object.assign(result.value.initialState, {
              contextWindow: {
                currentValue: input.contextWindowTokens,
                options: [{ value: input.contextWindowTokens, label: "600K" }],
              },
            });
          }
          return result;
        }
      }
      const adapter = new Adapter(harnessIdSchema.parse("pi"), catalog);
      const directory = mkdtempSync(path.join(os.tmpdir(), "codexhost-empty-fork-"));
      let sourceId: string | undefined;
      let holdFork = false;
      const persisting = Promise.withResolvers<void>();
      const finishPersist = Promise.withResolvers<void>();
      const store = new MappingStore({
        directory,
        async beforeReplace(record) {
          if (holdFork && record.hostThreadId !== sourceId) {
            holdFork = false;
            persisting.resolve();
            await finishPersist.promise;
          }
          if (
            record.hostThreadId === sourceId &&
            decodeExternalTransportSelection("pi", record.transportModelId)?.contextWindowTokens ===
              undefined
          ) {
            throw new Error("Native selection persistence failed");
          }
        },
      });
      const fixture = createFixture({
        mappingStore: store,
        mappingStoreDirectory: directory,
        externalAdapters: new Map([["pi", adapter]]),
      });
      try {
        sourceId = await startExternalThread(
          fixture,
          encodeExternalTransportSelection("pi", {
            model: normal,
            contextWindowTokens: 600000,
          }),
        );
        const session = adapter.sessions[0]!;
        const state = { ...session.state, effectiveModel: sameModel ? normal : fast };
        delete state.contextWindow;
        session.setStateForSnapshot(state);
        await session.execute({
          type: "thinking.select",
          thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
        });
        await expect
          .poll(
            async () =>
              (
                await fixture.host.handleClientRequest("codexhost/thread/inspect", {
                  threadId: sourceId,
                })
              ).result,
          )
          .toMatchObject({ effectiveModel: sameModel ? normal : fast });
        holdFork = !sameModel;
        writeRequest(fixture.desktopInput, {
          id: 3,
          method: "thread/fork",
          params: { threadId: sourceId, ephemeral: true },
        });
        if (!sameModel) {
          await persisting.promise;
          const changed = {
            ...session.state,
            effectiveModel: normal,
            contextWindow: { currentValue: 300000, options: [{ value: 300000, label: "300K" }] },
          };
          session.setStateForSnapshot(changed);
          session.emitEvent({ type: "session.state.changed", state: changed });
          expect(
            (
              await fixture.host.handleClientRequest("codexhost/thread/inspect", {
                threadId: sourceId,
              })
            ).result,
          ).toMatchObject({ effectiveModel: normal });
          finishPersist.resolve();
        }
        const response = await fixture.collector.waitFor((message) => requestId(message, 3));
        expect(response.error).toBeUndefined();
        expect(inputs.at(-1)).toMatchObject({ kind: "create", model: sameModel ? normal : fast });
        const input = inputs.at(-1);
        expect(input?.kind === "create" ? input.contextWindowTokens : undefined).toBe(
          sameModel ? 600000 : undefined,
        );
        const childId = ((response.result as JsonObject).thread as JsonObject).id as string;
        const saved = await fixture.mappingStore.getThread(hostThreadIdSchema.parse(childId));
        expect(saved).toBeDefined();
        expect(decodeExternalTransportSelection("pi", saved!.transportModelId)).toMatchObject({
          model: sameModel ? normal : fast,
        });
        expect(
          decodeExternalTransportSelection("pi", saved!.transportModelId)?.contextWindowTokens,
        ).toBe(sameModel ? 600000 : undefined);
      } finally {
        finishPersist.resolve();
        await stopFixture(fixture);
      }
    },
  );

  it.each([undefined, 300000, 600000])(
    "requires an empty Fork to confirm its creation budget (%s)",
    async (confirmed) => {
      class Adapter extends FakeHarnessAdapter {
        override async open(input: OpenSessionInput) {
          const result = await super.open(input);
          const tokens = this.sessions.length === 1 ? 600000 : confirmed;
          if (result.ok && tokens !== undefined) {
            Object.assign(result.value.initialState, {
              contextWindow: {
                currentValue: tokens,
                options: [{ value: tokens, label: String(tokens) }],
              },
            });
          }
          return result;
        }
      }
      const adapter = new Adapter(harnessIdSchema.parse("pi"), catalog);
      const fixture = createFixture({ externalAdapters: new Map([["pi", adapter]]) });
      try {
        const sourceId = await startExternalThread(
          fixture,
          encodeExternalTransportSelection("pi", { model: normal, contextWindowTokens: 600000 }),
        );
        const response = await fixture.host.handleClientRequest("thread/fork", {
          threadId: sourceId,
          ephemeral: true,
        });
        if (confirmed === 600000) {
          expect(response).toHaveProperty("result");
          expect(await fixture.mappingStore.listThreads()).toHaveLength(2);
        } else {
          expect(response).toMatchObject({ error: { code: -32098 } });
          expect(await adapter.sessions[1]!.readSnapshot()).toMatchObject({
            ok: false,
            error: { code: "invalidState" },
          });
          expect(await fixture.mappingStore.listThreads()).toHaveLength(1);
        }
      } finally {
        await stopFixture(fixture);
      }
    },
  );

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
