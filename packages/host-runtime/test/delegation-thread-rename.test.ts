import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import type { HarnessAdapter } from "@codexhost/harness-adapter";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import { MappingStore } from "@codexhost/mapping-store";
import type { ExternalHarnessId, JsonObject } from "@codexhost/protocol-core";
import { harnessIdSchema, hostThreadIdSchema } from "@codexhost/shared-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runDelegationCli } from "../src/delegation-cli.js";
import { delegationCliHelp } from "../src/delegation-cli-help.js";
import { DelegationControlRegistry } from "../src/delegation-control-registry.js";
import { startDelegationControlServer } from "../src/delegation-control-server.js";
import {
  DelegationControlError,
  type DelegationControlApi,
  type DelegationControlRegistration,
} from "../src/delegation-types.js";
import { externalClientMcp } from "../src/external-client-mcp.js";
import { externalClientRouter } from "../src/external-client-routes.js";
import { startExternalClientServer } from "../src/external-client-server.js";
import { ExternalClientRegistry } from "../src/external-clients.js";
import {
  createExternalThreadRecordInput,
  ExternalThreadRepository,
} from "../src/external-thread-repository.js";
import { ExternalThreadRuntime } from "../src/external-thread-runtime.js";
import { HarnessDelegationCoordinator } from "../src/harness-delegation-coordinator.js";
import { dispatchSharedDelegation } from "../src/shared-delegation.js";
import {
  createFixture,
  JsonLineCollector,
  stopFixture,
  writeRequest,
} from "./app-server-host-fixture.js";

function mockRegistration(
  overrides: Partial<DelegationControlRegistration> = {},
): DelegationControlRegistration {
  return {
    listHarnesses: vi.fn(),
    inspect: vi.fn(),
    answer: vi.fn(),
    start: vi.fn(),
    send: vi.fn(),
    cancel: vi.fn(),
    rename: vi.fn(async ({ threadId, title }) => ({
      threadId,
      harnessId: "antigravity" as const,
      title,
    })),
    read: vi.fn(),
    wait: vi.fn(),
    list: vi.fn(),
    canHandleStart: () => true,
    ownsThread: (id) => id === "thread-ext-1" || id === "thread-codex-1",
    ...overrides,
  };
}

async function runCli(
  arguments_: string[],
  environment: NodeJS.ProcessEnv,
): Promise<{ code: number; output: string; errors: string }> {
  const output = new PassThrough();
  const diagnosticOutput = new PassThrough();
  const code = await runDelegationCli({
    arguments: arguments_,
    environment,
    output,
    diagnosticOutput,
  });
  return {
    code,
    output: (output.read() as Buffer | null)?.toString() ?? "",
    errors: (diagnosticOutput.read() as Buffer | null)?.toString() ?? "",
  };
}

describe("codexhost thread rename", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-thread-rename-"));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("documents thread rename in help output", () => {
    expect(delegationCliHelp(["thread", "rename", "--help"])).toContain(
      "codexhost thread rename [<thread>] --title <text>",
    );
    expect(delegationCliHelp(["delegate", "--help"])).toContain(
      "codexhost thread rename [<thread>] --title <text>",
    );
  });

  it("renames an explicit thread, defaults to caller thread in managed sessions, and formats json/compact/text", async () => {
    const registration = mockRegistration();
    const registry = new DelegationControlRegistry();
    registry.register(registration);
    const server = await startDelegationControlServer({ api: registry, token: "rename-token" });
    try {
      const baseEnv = {
        CODEXHOST_RUNTIME_ENDPOINT: server.endpoint,
        CODEXHOST_RUNTIME_TOKEN: "rename-token",
      };

      const explicit = await runCli(
        ["thread", "rename", "codex://threads/thread-ext-1", "--title", "  New Title  "],
        baseEnv,
      );
      expect(explicit.code).toBe(0);
      expect(JSON.parse(explicit.output)).toEqual({
        threadId: "thread-ext-1",
        harnessId: "antigravity",
        title: "New Title",
      });

      const implicitExternal = await runCli(
        ["thread", "rename", "--title", "--leading-dash", "--format", "compact"],
        { ...baseEnv, CODEXHOST_THREAD_ID: "thread-ext-1" },
      );
      expect(implicitExternal.code).toBe(0);
      expect(JSON.parse(implicitExternal.output)).toEqual({
        thread: "codex://threads/thread-ext-1",
        harnessId: "antigravity",
        title: "--leading-dash",
      });

      const implicitNative = await runCli(
        ["thread", "rename", "--title", "Native Thread", "--format", "text"],
        { ...baseEnv, CODEX_THREAD_ID: "thread-codex-1" },
      );
      expect(implicitNative.code).toBe(0);
      expect(implicitNative.output).toContain("thread: codex://threads/thread-codex-1");
      expect(implicitNative.output).toContain("title: Native Thread");

      const missingTarget = await runCli(["thread", "rename", "--title", "Orphan"], baseEnv);
      expect(missingTarget.code).toBe(1);
      expect(JSON.parse(missingTarget.errors).error.code).toBe("INVALID_ARGUMENT");

      const emptyTitle = await runCli(
        ["thread", "rename", "thread-ext-1", "--title", "   "],
        baseEnv,
      );
      expect(emptyTitle.code).toBe(1);
      expect(JSON.parse(emptyTitle.errors).error.code).toBe("INVALID_ARGUMENT");

      const remoteRejected = await runCli(
        [
          "thread",
          "rename",
          "thread://thread-ext-1?hostId=remote-peer%3Apeer-1",
          "--title",
          "Remote",
        ],
        baseEnv,
      );
      expect(remoteRejected.code).toBe(1);
      expect(JSON.parse(remoteRejected.errors).error.code).toBe("UNSUPPORTED");
    } finally {
      await server.close();
    }
  });

  it("enforces dispatch scope for HTTP and serves thread_rename over MCP", async () => {
    const rename = vi.fn<NonNullable<DelegationControlApi["rename"]>>(
      async ({ threadId, title }) => ({
        threadId,
        harnessId: "deepseek-harness",
        title,
      }),
    );
    const clients = new ExternalClientRegistry(path.join(directory, "clients.json"));
    const readClient = await clients.add("reader", "read");
    const dispatchClient = await clients.add("writer", "dispatch");
    const route = externalClientRouter({
      api: {
        listHarnesses: vi.fn(),
        inspect: vi.fn(),
        start: vi.fn(),
        send: vi.fn(),
        cancel: vi.fn(),
        rename,
        read: vi.fn(),
        wait: vi.fn(),
        answer: vi.fn(),
        list: vi.fn(),
      },
      watchApi: { watch: vi.fn(), watches: vi.fn(), mail: vi.fn() },
    });
    const server = await startExternalClientServer({
      port: 0,
      clients,
      route,
      streams: { "/mcp": externalClientMcp(route) },
      descriptorPath: path.join(directory, "endpoint.json"),
    });
    try {
      const forbidden = await fetch(new URL("/v1/thread/rename", server.endpoint), {
        method: "POST",
        headers: {
          authorization: `Bearer ${readClient.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ threadId: "thread-ext-1", title: "Blocked" }),
      });
      expect(forbidden.status).toBe(400);
      expect((await forbidden.json()).error.code).toBe("FORBIDDEN");

      const mcpResponse = await fetch(new URL("/mcp", server.endpoint), {
        method: "POST",
        headers: {
          authorization: `Bearer ${dispatchClient.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "thread_rename",
            arguments: { thread: "codex://threads/thread-ext-1", title: "Renamed via MCP" },
          },
        }),
      });
      expect(mcpResponse.status).toBe(200);
      const body = await mcpResponse.json();
      expect(body.result.isError).toBeFalsy();
      expect(body.result.structuredContent).toEqual({
        threadId: "thread-ext-1",
        harnessId: "deepseek-harness",
        title: "Renamed via MCP",
      });
      expect(rename).toHaveBeenCalledWith({
        threadId: "thread-ext-1",
        title: "Renamed via MCP",
      });
    } finally {
      await server.close();
    }
  });

  it("persists external thread titles without waking cold sessions, guards subagents, and delegates official threads", async () => {
    const store = new MappingStore({ directory });
    await store.initialize();
    const repository = new ExternalThreadRepository(store);
    const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("antigravity"));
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
    const resolveSpy = vi.spyOn(runtime, "resolve");
    const notifyThreadRenamed = vi.fn<(threadId: string, title: string) => Promise<void>>(
      async () => undefined,
    );
    const renameOfficial = vi.fn(
      async ({ threadId, title }: { threadId: string; title: string }) => ({
        threadId,
        harnessId: "codex" as const,
        title,
      }),
    );
    const coordinator = new HarnessDelegationCoordinator({
      adapters,
      environment: {},
      externalRuntime: runtime,
      repository,
      registerExternalThread: (input) => runtime.register(input),
      startExternalTurn: async () => undefined,
      steerExternalTurn: async () => "turn-1",
      notifyThreadStarted: async () => undefined,
      notifyThreadRenamed,
      notifyTreeChanged: () => undefined,
      inspectOfficial: vi.fn(),
      readOfficial: vi.fn(),
      sendOfficial: vi.fn(),
      cancelOfficial: vi.fn(),
      renameOfficial,
      startOfficial: vi.fn(),
      listOfficial: vi.fn(),
      officialThreadMetadata: async () => null,
      activeOfficialParents: () => [],
      externalThreadBusy: () => false,
      externalQueueWaiting: () => false,
      pendingQuestions: () => [],
    });

    const coldId = hostThreadIdSchema.parse("11111111-1111-4111-8111-111111111111");
    await repository.createProvisional(
      createExternalThreadRecordInput({
        hostThreadId: coldId,
        harnessId: harnessIdSchema.parse("antigravity"),
        cwd: directory,
        title: "Old Title",
        transportModelId: "antigravity/default",
        ephemeral: false,
        historyMode: "paginated",
      }),
    );
    await repository.commitNative(coldId, {
      formatVersion: 1,
      harnessId: harnessIdSchema.parse("antigravity"),
      nativeSessionId: "native-cold-1",
    });

    const renamedCold = await coordinator.rename({ threadId: coldId, title: "  Updated Cold  " });
    expect(renamedCold).toEqual({
      threadId: coldId,
      harnessId: "antigravity",
      title: "Updated Cold",
    });
    expect(resolveSpy).not.toHaveBeenCalled();
    expect((await repository.find(coldId))?.title).toBe("Updated Cold");
    expect(notifyThreadRenamed).toHaveBeenCalledWith(coldId, "Updated Cold");

    const subagentId = hostThreadIdSchema.parse("22222222-2222-4222-8222-222222222222");
    await repository.createProvisional({
      ...createExternalThreadRecordInput({
        hostThreadId: subagentId,
        harnessId: harnessIdSchema.parse("antigravity"),
        cwd: directory,
        title: "Subagent",
        transportModelId: "antigravity/default",
        ephemeral: false,
        historyMode: "paginated",
      }),
      subagent: {
        parentHostThreadId: coldId,
        nativeSubagentId: "agent-1",
      },
    });
    await repository.commitNative(subagentId, {
      formatVersion: 1,
      harnessId: harnessIdSchema.parse("antigravity"),
      nativeSessionId: "native-sub-1",
    });
    await expect(
      coordinator.rename({ threadId: subagentId, title: "Blocked" }),
    ).rejects.toMatchObject({
      code: "DELEGATION_FAILED",
    });

    const officialId = "33333333-3333-4333-8333-333333333333";
    const renamedOfficial = await coordinator.rename({
      threadId: officialId,
      title: "Official Renamed",
    });
    expect(renamedOfficial).toEqual({
      threadId: officialId,
      harnessId: "codex",
      title: "Official Renamed",
    });
    expect(renameOfficial).toHaveBeenCalledWith({
      threadId: officialId,
      title: "Official Renamed",
    });

    const sharedDispatched = await dispatchSharedDelegation(mockRegistration(), {
      operation: "rename",
      input: { threadId: "thread-ext-1", title: "Shared Title" },
    } as JsonObject);
    expect(sharedDispatched).toEqual({
      value: { threadId: "thread-ext-1", harnessId: "antigravity", title: "Shared Title" },
    });

    await expect(coordinator.rename({ threadId: coldId, title: "   " })).rejects.toBeInstanceOf(
      DelegationControlError,
    );
    await expect(
      coordinator.rename({ threadId: coldId, title: "a".repeat(4_097) }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  });

  it("wires real AppServerHost rename for external and official threads, broadcasts updates, and maps missing native rollouts", async () => {
    let delegationApi: DelegationControlRegistration | null = null;
    const fixture = createFixture({
      externalOnly: true,
      onDelegationApi: (api) => {
        delegationApi = api;
      },
    });
    const clientEvents: Array<{ threadId?: string; method?: string }> = [];
    const unsubscribe = fixture.host.clientEvents.subscribe((event) => {
      if ("threadId" in event && "method" in event) {
        clientEvents.push({ threadId: event.threadId, method: event.method });
      }
    });
    const officialRequests: Array<JsonObject> = [];
    const officialCollector = new JsonLineCollector(fixture.official.stdin);
    fixture.official.stdin.on("data", () => {
      for (const request of officialCollector.messages.splice(0)) {
        officialRequests.push(request);
        if (request.method === "thread/name/set") {
          const params = request.params as { threadId?: string; name?: string } | undefined;
          if (params?.threadId === "official-missing-1") {
            fixture.official.stdout.write(
              JSON.stringify({
                id: request.id,
                error: {
                  code: -32600,
                  message: "no rollout found for thread id official-missing-1",
                },
              }) + "\n",
            );
          } else {
            fixture.official.stdout.write(JSON.stringify({ id: request.id, result: {} }) + "\n");
          }
        } else {
          fixture.official.stdout.write(JSON.stringify({ id: request.id, result: {} }) + "\n");
        }
      }
    });
    try {
      await vi.waitFor(() => expect(delegationApi).not.toBeNull());
      const api = delegationApi!;

      writeRequest(fixture.desktopInput, {
        id: 1,
        method: "thread/start",
        params: { model: "codexhost/pi-native", cwd: directory },
      });
      const started = await fixture.collector.waitFor((msg) => msg.id === 1);
      expect(started.error).toBeUndefined();
      const extId = hostThreadIdSchema.parse(
        (started.result as { thread: { id: string } }).thread.id,
      );
      const repository = new ExternalThreadRepository(fixture.mappingStore);

      const extResult = await api.rename!({ threadId: extId, title: "After Host Rename" });
      expect(extResult).toEqual({
        threadId: extId,
        harnessId: "pi",
        title: "After Host Rename",
      });
      expect((await repository.find(extId))?.title).toBe("After Host Rename");
      expect(
        clientEvents.some((e) => e.threadId === extId && e.method === "thread/name/updated"),
      ).toBe(true);
      const extNotification = await fixture.collector.waitFor(
        (msg) =>
          msg.method === "thread/name/updated" &&
          (msg.params as { threadId?: string } | undefined)?.threadId === extId,
      );
      expect(extNotification.params).toEqual({
        threadId: extId,
        threadName: "After Host Rename",
      });

      const officialId = "official-thread-1";
      const officialResult = await api.rename!({
        threadId: officialId,
        title: "Official Host Title",
      });
      expect(officialResult).toEqual({
        threadId: officialId,
        harnessId: "codex",
        title: "Official Host Title",
      });
      expect(
        officialRequests.some(
          (req) =>
            req.method === "thread/name/set" &&
            (req.params as { threadId?: string; name?: string } | undefined)?.threadId ===
              officialId &&
            (req.params as { threadId?: string; name?: string } | undefined)?.name ===
              "Official Host Title",
        ),
      ).toBe(true);
      expect(
        clientEvents.some((e) => e.threadId === officialId && e.method === "thread/name/updated"),
      ).toBe(true);
      const officialNotification = await fixture.collector.waitFor(
        (msg) =>
          msg.method === "thread/name/updated" &&
          (msg.params as { threadId?: string } | undefined)?.threadId === officialId,
      );
      expect(officialNotification.params).toEqual({
        threadId: officialId,
        threadName: "Official Host Title",
      });

      await expect(
        api.rename!({ threadId: "official-missing-1", title: "Missing Thread" }),
      ).rejects.toMatchObject({
        code: "THREAD_NOT_FOUND",
      });
    } finally {
      unsubscribe();
      await stopFixture(fixture);
    }
  });
});
