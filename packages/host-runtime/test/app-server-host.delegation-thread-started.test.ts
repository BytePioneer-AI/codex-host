import type { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import { MappingStore } from "@codexhost/mapping-store";
import type { JsonObject } from "@codexhost/protocol-core";
import { harnessIdSchema } from "@codexhost/shared-contracts";
import { AppServerHost } from "../src/app-server-host.js";
import type { DelegationControlRegistration } from "../src/delegation-types.js";
import { SharedThreadBridge } from "../src/shared-thread-bridge.js";
import { SharedThreadOwner } from "../src/shared-thread-owner.js";
import {
  createFixture,
  FakeOfficialProcess,
  startExternalThread,
  stopFixture,
} from "./app-server-host-fixture.js";

function attachOfficialDelegationResponder(
  official: FakeOfficialProcess,
  options: {
    prefix?: string;
    emitNativeStarted?: boolean;
    failRename?: boolean;
    onDelete?: (threadId: string) => void;
    onRead?: (threadId: string) => void;
  } = {},
) {
  let buffer = "";
  let counter = 0;
  const prefix = options.prefix ?? "official-delegated";
  official.stdin.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const message = JSON.parse(buffer.slice(0, newline)) as JsonObject;
      buffer = buffer.slice(newline + 1);
      if (message.id === undefined) continue;
      const params = (message.params ?? {}) as JsonObject;
      if (message.method === "initialize") {
        official.stdout.write(
          `${JSON.stringify({ id: message.id, result: { userAgent: "fake" } })}\n`,
        );
      } else if (message.method === "thread/start") {
        counter += 1;
        const id = `${prefix}-${counter}`;
        const thread: JsonObject = {
          id,
          modelProvider: "openai",
          cwd: typeof params.cwd === "string" ? params.cwd : process.cwd(),
          preview: "",
          createdAt: 1700000000 + counter,
          updatedAt: 1700000000 + counter,
          status: { type: "idle" },
          turns: [],
        };
        if (options.emitNativeStarted) {
          official.stdout.write(
            `${JSON.stringify({ method: "thread/started", params: { thread } })}\n`,
          );
        }
        official.stdout.write(
          `${JSON.stringify({
            id: message.id,
            result: { thread, model: "gpt-5.4", serviceTier: null },
          })}\n`,
        );
      } else if (message.method === "thread/name/set") {
        if (options.failRename) {
          official.stdout.write(
            `${JSON.stringify({
              id: message.id,
              error: { code: -32000, message: "rename failed" },
            })}\n`,
          );
        } else {
          official.stdout.write(`${JSON.stringify({ id: message.id, result: {} })}\n`);
        }
      } else if (message.method === "turn/start") {
        official.stdout.write(
          `${JSON.stringify({ id: message.id, result: { turn: { id: `turn-${counter}` } } })}\n`,
        );
      } else if (message.method === "thread/delete") {
        if (typeof params.threadId === "string") options.onDelete?.(params.threadId);
        official.stdout.write(`${JSON.stringify({ id: message.id, result: {} })}\n`);
      } else if (message.method === "thread/read") {
        if (typeof params.threadId === "string") options.onRead?.(params.threadId);
        official.stdout.write(
          `${JSON.stringify({
            id: message.id,
            result: { thread: { id: params.threadId ?? "official", turns: [] } },
          })}\n`,
        );
      } else {
        official.stdout.write(`${JSON.stringify({ id: message.id, result: {} })}\n`);
      }
    }
  });
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

describe("official Codex delegation thread/started announcement (#1474)", () => {
  it("announces delegated official Codex thread/started across SharedThreadBridge without misclassifying ownership", async () => {
    const sharedDir = mkdtempSync(path.join(tmpdir(), "shared-delegation-started-"));
    const owner = new SharedThreadOwner();
    const sharedAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const sharedOfficial = new FakeOfficialProcess();
    attachOfficialDelegationResponder(sharedOfficial, { emitNativeStarted: true });
    const registration = Promise.withResolvers<DelegationControlRegistration>();

    const sharedHost = new AppServerHost({
      stockCodexPath: "/unused",
      arguments: [],
      externalOnly: true,
      environment: {
        HOME: sharedDir,
        CODEX_HOME: path.join(sharedDir, "codex"),
        CODEXHOST_DATA_DIR: sharedDir,
      },
      desktopInput: owner.input,
      desktopOutput: owner.output,
      diagnosticOutput: new PassThrough(),
      mappingStore: new MappingStore({ directory: sharedDir }),
      externalAdapters: new Map([["pi", sharedAdapter]]),
      spawnOfficial: (() => sharedOfficial) as unknown as typeof spawn,
      officialCloseTimeoutMs: 50,
      onDelegationApi: (api) => {
        registration.resolve(api);
        return () => undefined;
      },
    });
    const sharedRun = sharedHost.run();
    cleanups.push(async () => {
      sharedHost.close();
      await sharedRun;
      owner.close();
      owner.output.end();
      rmSync(sharedDir, { recursive: true, force: true });
    });

    const bridge = new SharedThreadBridge({
      connect: async () => owner.connect(),
      delegateCreates: true,
      diagnose: () => undefined,
    });
    const gui = createFixture({ sharedThreads: bridge });
    cleanups.push(() => stopFixture(gui));

    const guiOfficialReads: string[] = [];
    attachOfficialDelegationResponder(gui.official, {
      onRead: (threadId) => guiOfficialReads.push(threadId),
    });

    const parentThreadId = await startExternalThread(gui, "codexhost/pi-native", 1, {
      historyMode: "paginated",
    });

    const api = await registration.promise;
    const delegated = await api.start({
      harnessId: "codex",
      parentThreadId,
      cwd: sharedDir,
      task: "Analyze remote repository",
      taskName: "Inspect remote project",
    });

    const startedEvent = await gui.collector.waitFor(
      (message) =>
        message.method === "thread/started" &&
        ((message.params as JsonObject | undefined)?.thread as JsonObject | undefined)?.id ===
          delegated.threadId,
    );
    const announced = (startedEvent.params as JsonObject).thread as JsonObject;
    expect(announced).toMatchObject({
      id: delegated.threadId,
      name: "Inspect remote project",
      modelProvider: "openai",
      turns: [],
    });

    expect(bridge.knowsTreeOwner(delegated.threadId)).toBe(false);
    gui.desktopInput.write(
      `${JSON.stringify({
        id: 2,
        method: "thread/read",
        params: {
          threadId: delegated.threadId,
          includeTurns: false,
        },
      })}\n`,
    );
    await gui.collector.waitFor((message) => message.id === 2);
    expect(guiOfficialReads).toContain(delegated.threadId);
  });

  it("propagates official Codex delegation thread/started across the 2-hop SSH remote SharedThreadBridge chain", async () => {
    const localDir = mkdtempSync(path.join(tmpdir(), "ssh-local-shared-"));
    const remoteDir = mkdtempSync(path.join(tmpdir(), "ssh-remote-external-"));

    const localOwner = new SharedThreadOwner();
    const localAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const localOfficial = new FakeOfficialProcess();
    attachOfficialDelegationResponder(localOfficial, {
      prefix: "ssh-codex-child",
      emitNativeStarted: true,
    });
    const localRegistration = Promise.withResolvers<DelegationControlRegistration>();

    const localSharedHost = new AppServerHost({
      stockCodexPath: "/unused",
      arguments: [],
      externalOnly: true,
      environment: {
        HOME: localDir,
        CODEX_HOME: path.join(localDir, "codex"),
        CODEXHOST_DATA_DIR: localDir,
      },
      desktopInput: localOwner.input,
      desktopOutput: localOwner.output,
      diagnosticOutput: new PassThrough(),
      mappingStore: new MappingStore({ directory: localDir }),
      externalAdapters: new Map([["pi", localAdapter]]),
      spawnOfficial: (() => localOfficial) as unknown as typeof spawn,
      officialCloseTimeoutMs: 50,
      onDelegationApi: (api) => {
        localRegistration.resolve(api);
        return () => undefined;
      },
    });
    const localRun = localSharedHost.run();

    const remoteOwner = new SharedThreadOwner();
    const remoteBridge = new SharedThreadBridge({
      connect: async () => localOwner.connect(),
      delegateCreates: true,
      diagnose: () => undefined,
    });
    const remoteOfficial = new FakeOfficialProcess();
    attachOfficialDelegationResponder(remoteOfficial, { prefix: "remote-unused" });
    const remoteExternalHost = new AppServerHost({
      stockCodexPath: "/unused",
      arguments: [],
      externalOnly: true,
      environment: {
        HOME: remoteDir,
        CODEX_HOME: path.join(remoteDir, "codex"),
        CODEXHOST_DATA_DIR: remoteDir,
      },
      desktopInput: remoteOwner.input,
      desktopOutput: remoteOwner.output,
      diagnosticOutput: new PassThrough(),
      mappingStore: new MappingStore({ directory: remoteDir }),
      sharedThreads: remoteBridge,
      spawnOfficial: (() => remoteOfficial) as unknown as typeof spawn,
      officialCloseTimeoutMs: 50,
    });
    const remoteRun = remoteExternalHost.run();

    const desktopBridge = new SharedThreadBridge({
      connect: async () => remoteOwner.connect(),
      delegateCreates: true,
      diagnose: () => undefined,
    });
    const desktopSession = createFixture({ sharedThreads: desktopBridge });
    attachOfficialDelegationResponder(desktopSession.official, { prefix: "desktop-unused" });

    cleanups.push(async () => {
      await stopFixture(desktopSession);
      remoteExternalHost.close();
      await remoteRun;
      remoteOwner.close();
      remoteOwner.output.end();
      localSharedHost.close();
      await localRun;
      localOwner.close();
      localOwner.output.end();
      rmSync(remoteDir, { recursive: true, force: true });
      rmSync(localDir, { recursive: true, force: true });
    });

    const parentThreadId = await startExternalThread(desktopSession, "codexhost/pi-native", 1, {
      historyMode: "paginated",
    });

    const api = await localRegistration.promise;
    const delegated = await api.start({
      harnessId: "codex",
      parentThreadId,
      cwd: localDir,
      task: "Run SSH child analysis",
      taskName: "SSH child task",
    });

    const startedEvent = await desktopSession.collector.waitFor(
      (message) =>
        message.method === "thread/started" &&
        ((message.params as JsonObject | undefined)?.thread as JsonObject | undefined)?.id ===
          delegated.threadId,
    );
    expect((startedEvent.params as JsonObject).thread).toMatchObject({
      id: delegated.threadId,
      name: "SSH child task",
      modelProvider: "openai",
      turns: [],
    });
    expect(remoteBridge.knowsTreeOwner(delegated.threadId)).toBe(false);
    expect(desktopBridge.knowsTreeOwner(delegated.threadId)).toBe(false);
  });

  it("does not emit duplicate thread/started in direct Desktop mode (externalOnly: false)", async () => {
    const registration = Promise.withResolvers<DelegationControlRegistration>();
    const gui = createFixture({
      onDelegationApi: (api) => {
        registration.resolve(api);
        return () => undefined;
      },
    });
    cleanups.push(() => stopFixture(gui));
    attachOfficialDelegationResponder(gui.official, {
      prefix: "direct-child",
      emitNativeStarted: true,
    });

    const parentThreadId = await startExternalThread(gui, "codexhost/pi-native", 1, {
      historyMode: "paginated",
    });

    const api = await registration.promise;
    const delegated = await api.start({
      harnessId: "codex",
      parentThreadId,
      cwd: gui.mappingStoreDirectory,
      task: "Direct Desktop delegation",
      taskName: "Direct task",
    });

    await gui.collector.waitFor(
      (message) =>
        message.method === "thread/started" &&
        ((message.params as JsonObject | undefined)?.thread as JsonObject | undefined)?.id ===
          delegated.threadId,
    );
    await new Promise((resolve) => setTimeout(resolve, 40));

    const startedMatches = gui.collector.messages.filter(
      (message) =>
        message.method === "thread/started" &&
        ((message.params as JsonObject | undefined)?.thread as JsonObject | undefined)?.id ===
          delegated.threadId,
    );
    expect(startedMatches).toHaveLength(1);
  });

  it("does not roll back or delete the delegated Codex thread if thread/started write fails", async () => {
    const sharedDir = mkdtempSync(path.join(tmpdir(), "shared-delegation-write-fail-"));
    const desktopInput = new PassThrough();
    const failingDesktopOutput = new Writable({
      write(_chunk, _encoding, callback) {
        callback(new Error("Synthetic broken notification pipe"));
      },
    });
    failingDesktopOutput.on("error", () => undefined);
    const diagnostics: string[] = [];
    const diagnosticOutput = new Writable({
      write(chunk, _encoding, callback) {
        diagnostics.push(String(chunk));
        callback();
      },
    });
    const deleted: string[] = [];
    const official = new FakeOfficialProcess();
    attachOfficialDelegationResponder(official, {
      prefix: "surviving-child",
      onDelete: (threadId) => deleted.push(threadId),
    });
    const mappingStore = new MappingStore({ directory: sharedDir });
    await mappingStore.initialize();
    const registration = Promise.withResolvers<DelegationControlRegistration>();

    const host = new AppServerHost({
      stockCodexPath: "/unused",
      arguments: [],
      externalOnly: true,
      environment: {
        HOME: sharedDir,
        CODEX_HOME: path.join(sharedDir, "codex"),
        CODEXHOST_DATA_DIR: sharedDir,
      },
      desktopInput,
      desktopOutput: failingDesktopOutput,
      diagnosticOutput,
      mappingStore,
      spawnOfficial: (() => official) as unknown as typeof spawn,
      officialCloseTimeoutMs: 50,
      onDelegationApi: (api) => {
        registration.resolve(api);
        return () => undefined;
      },
    });
    const run = host.run();
    cleanups.push(async () => {
      host.close();
      desktopInput.end();
      await run;
      rmSync(sharedDir, { recursive: true, force: true });
    });

    const api = await registration.promise;
    const delegated = await api.start({
      harnessId: "codex",
      parentThreadId: "client:external",
      cwd: sharedDir,
      task: "Must survive notification write error",
      taskName: "Surviving task",
    });

    expect(delegated.threadId).toBe("surviving-child-1");
    expect(delegated.status).toBe("running");
    expect(deleted).toEqual([]);
    expect(diagnostics.some((line) => line.includes("Synthetic broken notification pipe"))).toBe(
      true,
    );
  });
});
