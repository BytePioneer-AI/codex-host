import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { HarnessEnablementStore } from "@codexhost/harness-plugin-files";
import {
  HARNESS_ENABLEMENT_GET_METHOD,
  HARNESS_ENABLEMENT_SET_METHOD,
  HARNESS_INSPECTION_CHANGED_METHOD,
  IDLE_RELEASE_SETTINGS_METHOD,
  THREAD_STEERING_CONTEXT_PARAM,
  encodeHarnessPluginRoute,
} from "@codexhost/shared-contracts";
import { expect, it, vi } from "vitest";

import type { DelegationControlRegistration } from "../src/delegation-control-registry.js";
import { SharedThreadBridge } from "../src/shared-thread-bridge.js";
import { SharedThreadOwner } from "../src/shared-thread-owner.js";
import {
  createFixture,
  method,
  requestId,
  startExternalThread,
  startPiTurn,
  stopFixture,
  turnEvent,
  writeRequest,
} from "./app-server-host-fixture.js";

const catalog = "codexhost/harness/plugins/list";
const inspect = "codexhost/harness/inspect";

async function setup() {
  const data = await mkdtemp(path.join(tmpdir(), "host-enablement-"));
  const root = path.join(data, "plugins");
  const evidence = path.join(data, "adapter-events");
  const adapterModule = pathToFileURL(path.resolve("packages/harness-adapter/dist/testing.js"));
  await mkdir(root);
  await writeFile(
    path.join(root, "enabled.json"),
    JSON.stringify({ version: 1, enabled: ["sample-agent"] }),
  );
  for (const id of ["sample-agent", "ungranted-agent"]) {
    const location = path.join(root, id);
    await mkdir(location);
    await writeFile(
      path.join(location, "manifest.json"),
      JSON.stringify({
        manifestVersion: 1,
        id,
        name: id,
        version: "1.0.0",
        adapterApiVersion: 1,
        entry: "index.mjs",
      }),
    );
    await writeFile(
      path.join(location, "index.mjs"),
      `
      import { appendFileSync } from "node:fs";
      import { FakeHarnessAdapter } from ${JSON.stringify(adapterModule.href)};
      const record = (name) => appendFileSync(${JSON.stringify(evidence)}, name + " ");
      record("module");
      export function warmup() { record("warmup"); }
      export function createHarnessAdapter() {
        record("factory");
        const adapter = new FakeHarnessAdapter(${JSON.stringify(id)});
        adapter.supportsSteer = true;
        const { inspect, open, close } = adapter;
        adapter.inspect = (input) => { record("inspect"); return inspect.call(adapter, input); };
        adapter.close = () => { record("close"); return close.call(adapter); };
        adapter.open = async (input) => {
          const result = await open.call(adapter, input);
          if (result.ok) {
            const { execute } = result.value;
            result.value.execute = (command) => {
              if (command.type === "turn.cancel") result.value.completeCancellationOnRequest();
              return execute.call(result.value, command);
            };
            result.value.commands = {
              list: async () => ({
                ok: true,
                value: { commands: [{
                  id: "sample.compact", invocation: "/compact", label: "Compact", argumentMode: "text",
                }] },
              }),
              execute: async ({ turnId }) => {
                record("command");
                return { ok: true, value: { turnId } };
              },
            };
          }
          return result;
        };
        return adapter;
      }
    `,
    );
  }
  const store = new HarnessEnablementStore({ CODEXHOST_DATA_DIR: data });
  await store.set("sample-agent", false);
  return { data, root, store, evidence };
}

it.each(["turn/steer", "turn/start"] as const)(
  "uses the shared Harness owner from SSH and replays accepted %s after soft-disable",
  async (steerMethod) => {
    const { data, root, store, evidence } = await setup();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const owner = new SharedThreadOwner();
    let delegation: DelegationControlRegistration | undefined;
    const fixture = createFixture({
      mappingStoreDirectory: data,
      pluginDirectory: root,
      desktopOutput: owner.output,
      onDelegationApi: (api) => {
        delegation = api;
        return undefined;
      },
    });
    owner.input.pipe(fixture.desktopInput, { end: false });
    const viewer = createFixture({
      externalOnly: true,
      sharedThreads: new SharedThreadBridge({
        connect: async () => owner.connect(),
        delegateCreates: true,
        diagnose: () => {},
      }),
    });
    let viewerRequestId = 0;
    const request = async (method: string, params: Record<string, unknown>) => {
      const id = ++viewerRequestId;
      writeRequest(viewer.desktopInput, { id, method, params });
      const { result, error } = await viewer.collector.waitFor((message) => requestId(message, id));
      return error ? { error } : { result };
    };
    const set = (enabled: boolean) =>
      request(HARNESS_ENABLEMENT_SET_METHOD, { harnessId: "sample-agent", enabled });
    const directoryChanged = (since = 0) =>
      viewer.collector.waitFor(
        (message) =>
          method(message, HARNESS_INSPECTION_CHANGED_METHOD) &&
          viewer.collector.messages.indexOf(message) >= since,
      );
    try {
      expect(await request(catalog, {})).toEqual({ result: { plugins: [] } });
      expect(await request(HARNESS_ENABLEMENT_GET_METHOD, {})).toMatchObject({
        result: { writable: true, harnesses: [{ plugin: { id: "sample-agent" }, enabled: false }] },
      });
      expect(await request(inspect, { harnessId: "sample-agent" })).toMatchObject({
        error: { code: -32077 },
      });
      expect(
        await request(HARNESS_ENABLEMENT_SET_METHOD, {
          harnessId: "ungranted-agent",
          enabled: true,
        }),
      ).toMatchObject({ error: { code: -32602 } });
      await expect(readFile(evidence, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

      expect(await set(true)).toEqual({ result: { enabled: true } });
      await directoryChanged();
      expect(await request(inspect, { harnessId: "sample-agent" })).toMatchObject({
        result: { status: "ready" },
      });
      expect(await readFile(evidence, "utf8")).toBe("module factory warmup inspect ");
      const threadId = await startExternalThread(
        fixture,
        encodeHarnessPluginRoute({ harnessId: "sample-agent" }),
        1,
      );
      const initialTurnId = await startPiTurn(fixture, threadId, 2);
      const asStart = steerMethod === "turn/start";
      const clientUserMessageId = "accepted-steer";
      const steer = {
        threadId,
        clientUserMessageId,
        input: [{ type: "text", text: "Accepted input" }],
        ...(asStart
          ? {
              additionalContext: {
                [THREAD_STEERING_CONTEXT_PARAM]: {
                  kind: "application",
                  value: JSON.stringify({
                    expectedTurnId: initialTurnId,
                    clientUserMessageId,
                    delivery: "newTurn",
                  }),
                },
              },
            }
          : { expectedTurnId: initialTurnId }),
      };
      let desktopRequestId = 100;
      const send = async (method: string, params: Record<string, unknown>) => {
        const id = ++desktopRequestId;
        writeRequest(fixture.desktopInput, { id, method, params });
        const { result, error } = await fixture.collector.waitFor((message) =>
          requestId(message, id),
        );
        return error ? { error } : { result };
      };
      const receipt = await send(steerMethod, steer);
      let turnId = initialTurnId;
      if (asStart) {
        expect(receipt).toMatchObject({
          result: { turn: { id: expect.any(String), status: "inProgress" } },
        });
        turnId = (receipt.result as { turn: { id: string } }).turn.id;
        expect(turnId).not.toBe(initialTurnId);
      } else {
        expect(receipt).toEqual({ result: { turnId, delivery: "activeTurn" } });
      }
      const before = await readFile(evidence, "utf8");
      const notificationOffset = viewer.collector.messages.length;
      expect(await set(false)).toEqual({ result: { enabled: false } });
      expect((await store.read()).disabledIds).toEqual(["sample-agent"]);
      expect(await request(catalog, {})).toEqual({ result: { plugins: [] } });
      expect(await request(HARNESS_ENABLEMENT_GET_METHOD, {})).toMatchObject({
        result: {
          harnesses: [{ plugin: { id: "sample-agent" }, enabled: false, restartToRelease: true }],
        },
      });
      expect(
        await request(inspect, { harnessId: "sample-agent", purpose: "availability" }),
      ).toMatchObject({ error: { code: -32077 } });
      expect(await directoryChanged(notificationOffset)).toMatchObject({
        params: { harnessId: "sample-agent", directoryChanged: true },
      });

      writeRequest(fixture.desktopInput, {
        id: 7,
        method: "turn/steer",
        params: {
          threadId,
          expectedTurnId: turnId,
          input: [{ type: "text", text: "Try steering the active Turn" }],
        },
      });
      expect(await fixture.collector.waitFor((message) => requestId(message, 7))).toMatchObject({
        error: { code: -32070, message: "Harness is unavailable" },
      });
      writeRequest(fixture.desktopInput, {
        id: 3,
        method: "turn/interrupt",
        params: { threadId, turnId },
      });
      expect(
        await fixture.collector.waitFor((message) => requestId(message, 3)),
      ).not.toHaveProperty("error");
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
      if (!delegation) throw new Error("Host delegation is unavailable");
      await expect(
        delegation.send({ threadId, message: "Try delegated work" }),
      ).rejects.toMatchObject({
        code: "HARNESS_NOT_FOUND",
        message: "Harness is unavailable",
      });
      writeRequest(fixture.desktopInput, {
        id: 4,
        method: "turn/start",
        params: { threadId, input: [{ type: "text", text: "Try another Turn" }] },
      });
      expect(await fixture.collector.waitFor((message) => requestId(message, 4))).toMatchObject({
        error: { code: -32070 },
      });
      const commands = [
        { id: 5, method: "thread/compact/start", params: { threadId } },
        {
          id: 6,
          method: "codexhost/thread/command/execute",
          params: { threadId, commandId: "sample.compact" },
        },
      ];
      for (const command of commands) {
        writeRequest(fixture.desktopInput, command);
        expect(
          await fixture.collector.waitFor((message) => requestId(message, command.id)),
        ).toMatchObject({
          error: { code: -32070, message: "Harness is unavailable" },
        });
      }
      writeRequest(fixture.desktopInput, {
        id: 8,
        method: IDLE_RELEASE_SETTINGS_METHOD,
        params: { enabled: true, timeoutMinutes: 5 },
      });
      expect(
        await fixture.collector.waitFor((message) => requestId(message, 8)),
      ).not.toHaveProperty("error");
      await vi.advanceTimersByTimeAsync(6 * 60_000);
      let probeId = 8;
      await vi.waitFor(async () => {
        const id = ++probeId;
        writeRequest(fixture.desktopInput, {
          id,
          method: "thread/unsubscribe",
          params: { threadId },
        });
        expect(await fixture.collector.waitFor((message) => requestId(message, id))).toMatchObject({
          result: { status: "notLoaded" },
        });
      });
      await expect(send(steerMethod, steer)).resolves.toEqual(receipt);
      await expect(
        send(steerMethod, { ...steer, input: [{ type: "text", text: "Different input" }] }),
      ).resolves.toMatchObject({ error: { code: -32602 } });
      await expect(
        send("turn/steer", { ...steer, clientUserMessageId: "new-steer" }),
      ).resolves.toMatchObject({ error: { code: -32077 } });
      await expect(
        send("turn/start", { threadId, clientUserMessageId, input: steer.input }),
      ).resolves.toMatchObject({ error: { code: -32077 } });
      expect(await set(true)).toEqual({ result: { enabled: true } });
      expect(await request(catalog, {})).toMatchObject({
        result: { plugins: [{ id: "sample-agent" }] },
      });
      expect(await readFile(evidence, "utf8")).toBe(before);
    } finally {
      vi.useRealTimers();
      await stopFixture(viewer);
      owner.close();
      await stopFixture(fixture);
    }
  },
);

it("honors shared enablement when admitting work on a retained SSH-only Thread", async () => {
  const { data, root, store } = await setup();
  await store.set("sample-agent", true);
  const fixture = createFixture({
    externalOnly: true,
    pluginDirectory: root,
    sharedHarnessEnablement: new HarnessEnablementStore({ CODEXHOST_DATA_DIR: data }),
  });
  try {
    writeRequest(fixture.desktopInput, {
      id: 1,
      method: "thread/start",
      params: { model: encodeHarnessPluginRoute({ harnessId: "sample-agent" }), cwd: "/synthetic" },
    });
    const started = await fixture.collector.waitFor((message) => requestId(message, 1));
    expect(started).not.toHaveProperty("error");
    const { thread } = started.result as { thread: { id: string } };
    const threadId = thread.id;
    const turnId = await startPiTurn(fixture, threadId, 2);
    const request = (id: number, method: string, params: Record<string, unknown> = {}) => {
      writeRequest(fixture.desktopInput, { id, method, params: { threadId, ...params } });
      return fixture.collector.waitFor((message) => requestId(message, id));
    };
    const input = [{ type: "text", text: "New work" }];
    const steer = { threadId, expectedTurnId: turnId, clientUserMessageId: "steered", input };
    const receipt = await fixture.host.handleClientRequest("turn/steer", steer);
    expect(receipt).toEqual({ result: { turnId, delivery: "activeTurn" } });
    const added = await fixture.host.handleClientRequest("thread/queue/add", {
      threadId,
      clientUserMessageId: "queued",
      input: [{ type: "text", text: "/compact" }],
    });
    const { queuedSubmission } = added.result as { queuedSubmission: { id: string } };
    await store.set("sample-agent", false);
    await expect(
      fixture.host.handleClientRequest("codexhost/thread/queue/send-now", {
        threadId,
        itemId: queuedSubmission.id,
      }),
    ).resolves.toMatchObject({ error: { code: -32070 } });
    expect(
      fixture.collector.messages.some((message) => turnEvent(message, "turn/completed", turnId)),
    ).toBe(false);
    expect((await fixture.host.clientSnapshot(threadId)).queue?.items).toMatchObject([
      { id: queuedSubmission.id },
    ]);
    await expect(
      request(3, "turn/steer", { expectedTurnId: turnId, input }),
    ).resolves.toMatchObject({
      error: { code: -32070 },
    });
    await expect(request(4, "turn/interrupt", { turnId })).resolves.not.toHaveProperty("error");
    await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
    await expect(fixture.host.handleClientRequest("turn/steer", steer)).resolves.toEqual(receipt);
    await expect(request(5, "turn/start", { input })).resolves.toMatchObject({
      error: { code: -32070 },
    });
    await expect(request(6, "thread/compact/start")).resolves.toMatchObject({
      error: { code: -32070 },
    });

    await store.set("sample-agent", true);
    await fixture.host.handleClientRequest("thread/queue/delete", {
      threadId,
      queuedSubmissionId: queuedSubmission.id,
    });
    await expect(request(7, "turn/start", { input })).resolves.toMatchObject({
      result: { turn: { status: "inProgress" } },
    });
  } finally {
    await stopFixture(fixture);
  }
});
