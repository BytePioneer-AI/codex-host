import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { MappingStore } from "@codexhost/mapping-store";
import {
  decodeExternalTransportSelection,
  encodeExternalTransportSelection,
} from "@codexhost/protocol-core";
import { harnessIdSchema, hostThreadIdSchema } from "@codexhost/shared-contracts";
import { CodeBuddyAdapter } from "../../packages/adapters/codebuddy/src/codebuddy-adapter.js";
import { CODEBUDDY_RUNTIME_PROFILE } from "../../packages/adapters/codebuddy/src/common.js";
import {
  fixture as nativeFixture,
  configOptions,
} from "../../packages/adapters/codebuddy/test/fixtures.js";
import {
  createFixture,
  startExternalThread,
  closeFixture,
} from "../../packages/host-runtime/test/app-server-host-fixture.js";

const profile = {
  ...CODEBUDDY_RUNTIME_PROFILE,
  harnessId: harnessIdSchema.parse("workbuddy"),
  contextWindowSelection: true,
};

it("preserves the last complete configuration on disk when a combined selection is cancelled", async () => {
  const native = nativeFixture();
  const entered = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<Record<string, unknown>>();
  const adapter = new CodeBuddyAdapter({
    ...native,
    profile,
    readHistory: async () => native.history.map((row) => JSON.stringify(row)).join("\n"),
    clientFactory: (input) => {
      const client = native.clientFactory(input);
      let model = "native/model";
      let context = "300000";
      const options = () => [
        ...configOptions(model),
        {
          id: "context_window",
          type: "select",
          currentValue: context,
          options: [
            { value: "300000", name: "300K" },
            { value: "600000", name: "600K" },
          ],
        },
      ];
      client.open = async () => ({ sessionId: "native-session", configOptions: options() });
      client.configure = async (_sessionId, id, value) => {
        if (id === "model") {
          model = value;
          context = "300000";
        }
        if (id === "context_window" && model === "other" && native.clients.length === 1) {
          entered.resolve();
          return pending.promise;
        }
        if (id === "context_window") {
          context = value;
        }
        return { configOptions: options() };
      };
      const close = client.close.bind(client);
      client.close = async () => {
        pending.reject(new Error("Native client retired"));
        await close();
      };
      return client;
    },
  });
  const host = createFixture({ additionalAdapters: new Map([["workbuddy", adapter]]) });
  let reader: MappingStore | undefined;
  try {
    const threadId = await startExternalThread(
      host,
      encodeExternalTransportSelection("workbuddy", {
        model: { id: "native/model" },
        contextWindowTokens: 300000,
      }),
      1,
      { cwd: process.cwd() },
    );
    const started = await host.host.handleClientRequest("turn/start", {
      threadId,
      input: [{ type: "text", text: "hold" }],
    });
    expect(started).toHaveProperty("result");
    const turnId = (started.result as { turn: { id: string } }).turn.id;
    const selecting = host.host.handleClientRequest("codexhost/thread/model/select", {
      threadId,
      model: { id: "other" },
      contextWindowTokens: 600000,
    });
    await entered.promise;
    await host.host.handleClientRequest("turn/interrupt", { threadId, turnId });
    expect(await selecting).toHaveProperty("error");
    await closeFixture(host);
    reader = new MappingStore({ directory: host.mappingStoreDirectory });
    await reader.initialize();
    const record = await reader.getThread(hostThreadIdSchema.parse(threadId));
    expect(record).toBeDefined();
    expect(decodeExternalTransportSelection("workbuddy", record!.transportModelId)).toMatchObject({
      model: { id: "native/model" },
      contextWindowTokens: 300000,
    });
  } finally {
    pending.resolve({});
    await closeFixture(host);
    await reader?.close();
    rmSync(host.mappingStoreDirectory, { recursive: true, force: true });
  }
});

it.each([false, true])(
  "removes withdrawn Thinking from live and saved configuration (save failure=%s)",
  async (saveFailure) => {
    const native = nativeFixture();
    let withdrawn = false;
    const adapter = new CodeBuddyAdapter({
      ...native,
      profile,
      readHistory: async () => "",
      clientFactory: (input) => {
        const client = native.clientFactory(input);
        if (withdrawn) {
          client.options = configOptions().map((option) =>
            option.id === "thought_level" ? { ...option, currentValue: "", options: [] } : option,
          );
        }
        const open = client.open.bind(client);
        const sessionId =
          native.clients.length === 1 ? "native-session" : `fork-${native.clients.length}`;
        client.open = async (...args) => ({ ...(await open(...args)), sessionId });
        return client;
      },
    });
    const directory = mkdtempSync(join(tmpdir(), "codebuddy-thinking-configuration-"));
    let rejectSave = false;
    let sourceId: string | undefined;
    const store = new MappingStore({
      directory,
      beforeReplace(record) {
        if (
          rejectSave &&
          record.hostThreadId === sourceId &&
          decodeExternalTransportSelection("workbuddy", record.transportModelId)
            ?.thinkingOptionId === undefined
        ) {
          throw new Error("Native configuration could not be saved");
        }
      },
    });
    const host = createFixture({
      additionalAdapters: new Map([["workbuddy", adapter]]),
      mappingStore: store,
      mappingStoreDirectory: directory,
    });
    let reader: MappingStore | undefined;
    try {
      const threadId = await startExternalThread(
        host,
        encodeExternalTransportSelection("workbuddy", {
          model: { id: "native/model" },
          thinkingOptionId: "low",
        }),
        1,
        { cwd: process.cwd() },
      );
      sourceId = threadId;
      rejectSave = saveFailure;
      withdrawn = true;
      const update = {
        sessionUpdate: "config_option_update",
        configOptions: configOptions().map((option) =>
          option.id === "thought_level" ? { ...option, currentValue: "", options: [] } : option,
        ),
      };
      native.clients[0]!.update(update);
      await vi.waitFor(async () =>
        expect(
          (await host.host.handleClientRequest("codexhost/thread/inspect", { threadId })).result,
        ).toHaveProperty("availableThinkingOptions", []),
      );
      const inspection = await host.host.handleClientRequest("codexhost/thread/inspect", {
        threadId,
      });
      expect(inspection.result).not.toHaveProperty("effectiveThinkingOptionId");
      expect(
        (await host.host.clientSnapshot(threadId)).configuration.effectiveThinkingOptionId,
      ).toBeUndefined();
      const fork = await host.host.handleClientRequest("thread/fork", {
        threadId,
        ephemeral: true,
      });
      expect(fork).toHaveProperty("result");
      const childId = (fork.result as { thread: { id: string } }).thread.id;
      const child = await store.getThread(hostThreadIdSchema.parse(childId));
      expect(child).toBeDefined();
      expect(
        decodeExternalTransportSelection("workbuddy", child!.transportModelId)?.thinkingOptionId,
      ).toBeUndefined();
      rejectSave = false;
      native.clients[0]!.update(update);
      await closeFixture(host);
      reader = new MappingStore({ directory: host.mappingStoreDirectory });
      await reader.initialize();
      const record = await reader.getThread(hostThreadIdSchema.parse(threadId));
      expect(record).toBeDefined();
      const saved = decodeExternalTransportSelection("workbuddy", record!.transportModelId);
      expect(saved?.model).toEqual({ id: "native/model" });
      expect(saved?.thinkingOptionId).toBeUndefined();
    } finally {
      await closeFixture(host);
      await reader?.close();
      rmSync(host.mappingStoreDirectory, { recursive: true, force: true });
    }
  },
);
