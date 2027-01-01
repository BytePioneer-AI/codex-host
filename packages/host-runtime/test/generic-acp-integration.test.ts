import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { CustomAcpAgentsStore, HarnessEnablementStore } from "@codexhost/harness-plugin-files";
import { MappingStore } from "@codexhost/mapping-store";
import {
  GENERIC_ACP_FACTORY_ID,
  HARNESS_ENABLEMENT_GET_METHOD,
  HARNESS_ENABLEMENT_SET_METHOD,
  encodeHarnessPluginRoute,
  harnessIdSchema,
  harnessPluginManifestSchema,
  hostThreadIdSchema,
  type HarnessId,
} from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LIVE_ONLY_SESSION_UNRECOVERABLE_ERROR } from "../src/external-thread-live-only.js";
import { HarnessEnablement, HarnessEnablementError } from "../src/harness-enablement.js";
import { loadHarnessPlugins, type HarnessPluginDiagnostic } from "../src/harness-plugin-loader.js";
import {
  closeFixture,
  createFixture,
  requestId,
  startExternalThread,
  stopFixture,
  turnEvent,
  writeRequest,
} from "./app-server-host-fixture.js";

const GENERIC_ACP_MANIFEST_PATH = path.resolve("packages/adapters/generic-acp/manifest.json");
const GENERIC_ACP_ASSETS_DIR = path.resolve("packages/adapters/generic-acp/assets");
const GENERIC_ACP_PLUGIN_DIST_URL = pathToFileURL(
  path.resolve("packages/adapters/generic-acp/dist/plugin.js"),
).href;
const FAKE_ADAPTER_MODULE_URL = pathToFileURL(
  path.resolve("packages/harness-adapter/dist/testing.js"),
).href;
const FIXTURE_ACP_AGENT_PATH = path.resolve(
  "packages/adapters/acp/test/fixtures/generic-acp-agent.mjs",
);

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createGenericAcpPluginRoot(
  baseDir: string,
  options: { extraEntityPluginId?: string } = {},
): Promise<string> {
  const pluginRoot = path.join(baseDir, "plugins");
  await mkdir(pluginRoot, { recursive: true });

  const sourceManifest = harnessPluginManifestSchema.parse(
    JSON.parse(await readFile(GENERIC_ACP_MANIFEST_PATH, "utf8")),
  );
  expect(sourceManifest.id).toBe(GENERIC_ACP_FACTORY_ID);
  expect(sourceManifest.factory).toBe(GENERIC_ACP_FACTORY_ID);
  expect(sourceManifest.entry).toBe("./dist/plugin.js");

  const factoryDir = path.join(pluginRoot, GENERIC_ACP_FACTORY_ID);
  await mkdir(factoryDir, { recursive: true });
  await cp(GENERIC_ACP_ASSETS_DIR, path.join(factoryDir, "assets"), { recursive: true });
  await writeFile(
    path.join(factoryDir, "manifest.json"),
    JSON.stringify({ ...sourceManifest, entry: "./plugin.mjs" }, null, 2),
  );
  await writeFile(
    path.join(factoryDir, "plugin.mjs"),
    `export { createHarnessAdapter } from ${JSON.stringify(GENERIC_ACP_PLUGIN_DIST_URL)};\n`,
  );

  const enabled: string[] = [GENERIC_ACP_FACTORY_ID];
  if (options.extraEntityPluginId) {
    const id = options.extraEntityPluginId;
    const entityDir = path.join(pluginRoot, id);
    await mkdir(entityDir, { recursive: true });
    await writeFile(
      path.join(entityDir, "manifest.json"),
      JSON.stringify({
        manifestVersion: 1,
        id,
        name: `Entity ${id}`,
        version: "1.0.0",
        adapterApiVersion: 1,
        entry: "./index.mjs",
      }),
    );
    await writeFile(
      path.join(entityDir, "index.mjs"),
      `import { FakeHarnessAdapter } from ${JSON.stringify(FAKE_ADAPTER_MODULE_URL)};\nexport function createHarnessAdapter() { return new FakeHarnessAdapter(${JSON.stringify(id)}); }\n`,
    );
    enabled.push(id);
  }

  await writeFile(
    path.join(pluginRoot, "enabled.json"),
    JSON.stringify({ version: 1, enabled }, null, 2),
  );
  return pluginRoot;
}

function collectAgentMessageText(turn: {
  items?: Array<{ type?: string; text?: string }>;
}): string {
  return (turn.items ?? [])
    .filter((item) => item.type === "agentMessage" && typeof item.text === "string")
    .map((item) => item.text ?? "")
    .join("");
}

async function runRealTurn(
  fixture: ReturnType<typeof createFixture>,
  threadId: string,
  text: string,
  id: number,
): Promise<{ turnId: string }> {
  writeRequest(fixture.desktopInput, {
    id,
    method: "turn/start",
    params: { threadId, input: [{ type: "text", text }] },
  });
  const reply = await fixture.collector.waitFor((message) => requestId(message, id));
  expect(reply).not.toHaveProperty("error");
  const turnId = (reply.result as { turn?: { id?: string } } | undefined)?.turn?.id;
  if (!turnId) throw new Error(`Missing turn.id in reply: ${JSON.stringify(reply)}`);
  const completed = await fixture.collector.waitFor(
    (message) => turnEvent(message, "turn/completed", turnId),
    15_000,
  );
  expect(completed.params).toMatchObject({
    turn: { id: turnId, status: "completed" },
  });
  return { turnId };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("Generic ACP Phase 1 end-to-end integration", () => {
  it("expands multi-instance acp-agents.json with isolation, independent enablement, and resilient corrupted-config handling", async () => {
    const baseDir = await makeTempDir("codexhost-generic-acp-discovery-");
    const dataDir = path.join(baseDir, "data");
    const workspaceDir = path.join(baseDir, "workspace");
    await mkdir(dataDir, { recursive: true });
    await mkdir(workspaceDir, { recursive: true });

    const pluginRoot = await createGenericAcpPluginRoot(baseDir, {
      extraEntityPluginId: "entity-agent",
    });

    const environment: NodeJS.ProcessEnv = {
      ...process.env,
      CODEXHOST_DATA_DIR: dataDir,
      CODEXHOST_RUNTIME_TOKEN: "host-secret-must-not-leak",
    };
    const agentsStore = new CustomAcpAgentsStore(environment);
    await agentsStore.write({
      version: 1,
      agents: [
        {
          id: "acp.alpha",
          name: "Alpha ACP",
          command: process.execPath,
          args: [FIXTURE_ACP_AGENT_PATH, "--mode", "full"],
          env: { AGENT_TAG: "alpha", AGENT_TOKEN: "token-alpha" },
          enabled: true,
        },
        {
          id: "acp.beta",
          name: "Beta ACP",
          command: process.execPath,
          args: [FIXTURE_ACP_AGENT_PATH, "--mode", "minimal"],
          env: { AGENT_TAG: "beta", AGENT_TOKEN: "token-beta" },
          enabled: true,
        },
        {
          id: "acp.disabled",
          name: "Disabled ACP",
          command: process.execPath,
          args: [FIXTURE_ACP_AGENT_PATH, "--mode", "minimal"],
          enabled: false,
        },
      ],
    });

    const diagnostics: HarnessPluginDiagnostic[] = [];
    const registry = await loadHarnessPlugins({
      roots: [pluginRoot],
      context: {
        environment,
        platform: process.platform,
        managedRemoteHost: false,
      },
      warmup: false,
      diagnose: (diagnostic) => diagnostics.push(diagnostic),
    });

    const alphaId = harnessIdSchema.parse("acp.alpha");
    const betaId = harnessIdSchema.parse("acp.beta");
    const disabledId = harnessIdSchema.parse("acp.disabled");
    const factoryId = harnessIdSchema.parse(GENERIC_ACP_FACTORY_ID);

    try {
      expect(diagnostics).toEqual([]);
      expect(registry.list().map((entry) => entry.id)).toEqual([
        "entity-agent",
        "acp.alpha",
        "acp.beta",
      ]);
      expect(registry.adapters.has(factoryId)).toBe(false);
      expect(registry.adapters.has(disabledId)).toBe(false);
      expect(registry.adapters.has(alphaId)).toBe(true);
      expect(registry.adapters.has(betaId)).toBe(true);

      const alphaAdapter = registry.adapters.get(alphaId)!;
      const betaAdapter = registry.adapters.get(betaId)!;

      // Verify both instances are operational with distinct capabilities and isolated env.
      const [alphaInspect, betaInspect] = await Promise.all([
        alphaAdapter.inspect({ cwd: workspaceDir }),
        betaAdapter.inspect({ cwd: workspaceDir }),
      ]);
      expect(alphaInspect.status).toBe("ready");
      expect(betaInspect.status).toBe("ready");
      if (alphaInspect.status === "ready") {
        expect(alphaInspect.capabilities.history.liveOnly).toBe(true);
        expect(alphaInspect.catalog.models.map((m) => m.ref.id)).toEqual(["model-a", "model-b"]);
      }
      if (betaInspect.status === "ready") {
        expect(betaInspect.capabilities.history.liveOnly).toBe(true);
        expect(betaInspect.catalog.models).toEqual([]);
      }

      // HarnessEnablementStore independently disables acp.alpha without mutating acp-agents.json.
      const enablementStore = new HarnessEnablementStore(environment);
      const applied: Array<{ id: HarnessId; enabled: boolean }> = [];
      const enablement = new HarnessEnablement(enablementStore, {
        writable: true,
        roots: [pluginRoot],
        reservedIds: new Set(),
        loaded: (id) => registry.adapters.has(id),
        apply: async (id, enabled) => {
          applied.push({ id, enabled });
        },
      });

      const initialInventory = await enablement.get();
      expect(
        initialInventory.harnesses.map((entry) => ({
          id: entry.plugin.id,
          enabled: entry.enabled,
        })),
      ).toEqual([
        { id: "entity-agent", enabled: true },
        { id: "acp.alpha", enabled: true },
        { id: "acp.beta", enabled: true },
      ]);

      await enablement.set("acp.alpha", false);
      expect(applied).toEqual([{ id: alphaId, enabled: false }]);
      expect(
        (await agentsStore.read()).agents.find((agent) => agent.id === "acp.alpha")?.enabled,
      ).toBe(true);

      await expect(enablement.set("acp.disabled", true)).rejects.toMatchObject({
        code: -32602,
      } satisfies Partial<HarnessEnablementError>);

      const updatedInventory = await enablement.get();
      expect(
        updatedInventory.harnesses.find((entry) => entry.plugin.id === "acp.alpha"),
      ).toMatchObject({ enabled: false, restartToRelease: true });
      expect(
        updatedInventory.harnesses.find((entry) => entry.plugin.id === "acp.beta"),
      ).toMatchObject({ enabled: true });

      const reloaded = await loadHarnessPlugins({
        roots: [pluginRoot],
        context: {
          environment,
          platform: process.platform,
          managedRemoteHost: false,
        },
        warmup: false,
      });
      try {
        expect(reloaded.list().map((entry) => entry.id)).toEqual(["entity-agent", "acp.beta"]);
        expect(reloaded.adapters.has(alphaId)).toBe(false);
        expect(reloaded.adapters.has(betaId)).toBe(true);
      } finally {
        await reloaded.close();
      }

      // Corrupted acp-agents.json emits invalidConfiguration but leaves entity plugins intact.
      await writeFile(agentsStore.file, "{corrupted json");
      const corruptedDiagnostics: HarnessPluginDiagnostic[] = [];
      const afterCorruption = await loadHarnessPlugins({
        roots: [pluginRoot],
        context: {
          environment,
          platform: process.platform,
          managedRemoteHost: false,
        },
        warmup: false,
        diagnose: (diagnostic) => corruptedDiagnostics.push(diagnostic),
      });
      try {
        expect(corruptedDiagnostics).toContainEqual({ code: "invalidConfiguration" });
        expect(afterCorruption.list().map((entry) => entry.id)).toEqual(["entity-agent"]);
      } finally {
        await afterCorruption.close();
      }
    } finally {
      await registry.close();
    }
  }, 30_000);

  it("runs the full AppServerHost liveOnly lifecycle with a real synthetic ACP subprocess and rejects post-crash/post-restart recovery", async () => {
    const baseDir = await makeTempDir("codexhost-generic-acp-e2e-");
    const dataDir = path.join(baseDir, "data");
    const workspaceDir = path.join(baseDir, "workspace");
    await mkdir(dataDir, { recursive: true });
    await mkdir(workspaceDir, { recursive: true });

    const pluginRoot = await createGenericAcpPluginRoot(baseDir);
    const environment: NodeJS.ProcessEnv = {
      ...process.env,
      CODEXHOST_DATA_DIR: dataDir,
      CODEXHOST_RUNTIME_TOKEN: "host-token-never-exposed",
    };

    const agentsStore = new CustomAcpAgentsStore(environment);
    await agentsStore.write({
      version: 1,
      agents: [
        {
          id: "acp.alpha",
          name: "Alpha ACP",
          command: process.execPath,
          args: [FIXTURE_ACP_AGENT_PATH, "--mode", "full"],
          env: { AGENT_TAG: "alpha", AGENT_TOKEN: "secret-alpha" },
          enabled: true,
        },
      ],
    });

    const alphaId = harnessIdSchema.parse("acp.alpha");
    const registry = await loadHarnessPlugins({
      roots: [pluginRoot],
      context: {
        environment,
        platform: process.platform,
        managedRemoteHost: false,
      },
      warmup: false,
    });

    const alphaAdapter = registry.adapters.get(alphaId);
    expect(alphaAdapter).toBeDefined();
    if (!alphaAdapter) throw new Error("acp.alpha adapter was not loaded");

    // Verify availability inspect and full inspect both report ready + liveOnly.
    const availability = await alphaAdapter.inspect({
      cwd: workspaceDir,
      purpose: "availability",
    });
    expect(availability.status).toBe("ready");
    if (availability.status === "ready") {
      expect(availability.capabilities.history.liveOnly).toBe(true);
    }

    const fullInspect = await alphaAdapter.inspect({ cwd: workspaceDir });
    expect(fullInspect.status).toBe("ready");
    if (fullInspect.status === "ready") {
      expect(fullInspect.capabilities.history.liveOnly).toBe(true);
      expect(fullInspect.catalog.models.map((m) => m.ref.id)).toEqual(["model-a", "model-b"]);
    }

    const fixture = createFixture({
      mappingStoreDirectory: dataDir,
      environment,
      additionalAdapters: new Map([[alphaId, alphaAdapter]]),
    });

    const diagnosticChunks: string[] = [];
    fixture.diagnosticOutput.on("data", (chunk: Buffer | string) => {
      diagnosticChunks.push(String(chunk));
    });

    let threadId: string;
    try {
      // Create thread with real workspace directory.
      threadId = await startExternalThread(
        fixture,
        encodeHarnessPluginRoute({ harnessId: alphaId }),
        1,
        { cwd: workspaceDir },
      );

      // Turn 1: env-check returns real child PID and confirms sanitized env.
      const turn1 = await runRealTurn(fixture, threadId, "env-check", 2);
      // Turn 2: regular conversational turn on the same live ACP subprocess.
      const turn2 = await runRealTurn(fixture, threadId, "second live turn", 3);

      // Verify MappingStore persistence: historyLiveOnly=true, turnMappings=[].
      const storedRecord = await fixture.mappingStore.getThread(hostThreadIdSchema.parse(threadId));
      expect(storedRecord).toMatchObject({
        hostThreadId: threadId,
        harnessId: alphaId,
        state: "ready",
        historyLiveOnly: true,
        turnMappings: [],
      });

      // Hot read via thread/read returns both turns with full content.
      writeRequest(fixture.desktopInput, {
        id: 4,
        method: "thread/read",
        params: { threadId, includeTurns: true },
      });
      const hotRead = await fixture.collector.waitFor((message) => requestId(message, 4));
      const hotTurns = (
        hotRead.result as {
          thread: { turns: Array<{ id: string; items?: Array<{ type?: string; text?: string }> }> };
        }
      ).thread.turns;
      expect(hotTurns.map((turn) => turn.id)).toEqual([turn1.turnId, turn2.turnId]);

      const envPayload = JSON.parse(collectAgentMessageText(hotTurns[0]!)) as {
        tag: string;
        token: string;
        leakedHostKeys: string[];
        pid: number;
      };
      expect(envPayload.tag).toBe("alpha");
      expect(envPayload.token).toBe("secret-alpha");
      expect(envPayload.leakedHostKeys).toEqual([]);
      expect(Number.isInteger(envPayload.pid) && envPayload.pid > 0).toBe(true);
      expect(collectAgentMessageText(hotTurns[1]!)).toContain("echo[2]:second live turn|tag=alpha");

      // Hot client reconnect via thread/resume + clientSnapshot returns both full turns.
      writeRequest(fixture.desktopInput, {
        id: 5,
        method: "thread/resume",
        params: { threadId },
      });
      const hotResume = await fixture.collector.waitFor((message) => requestId(message, 5));
      const resumedTurns = (
        hotResume.result as {
          thread: { turns: Array<{ id: string; items?: Array<{ type?: string; text?: string }> }> };
        }
      ).thread.turns;
      expect(resumedTurns.map((turn) => turn.id)).toEqual([turn1.turnId, turn2.turnId]);

      const liveSnapshot = await fixture.host.clientSnapshot(threadId);
      expect(liveSnapshot.turnsPage.data.map((turn) => turn.id)).toEqual([
        turn2.turnId,
        turn1.turnId,
      ]);

      // Kill the real synthetic ACP subprocess unexpectedly (SIGKILL).
      process.kill(envPayload.pid, "SIGKILL");
      await vi.waitFor(
        () => {
          expect(diagnosticChunks.join("")).toContain("acp.alpha Harness Session faulted");
        },
        { timeout: 10_000 },
      );

      // After subprocess crash, read-only history remains accessible in the current Host process.
      writeRequest(fixture.desktopInput, {
        id: 6,
        method: "thread/read",
        params: { threadId, includeTurns: true },
      });
      const postCrashRead = await fixture.collector.waitFor((message) => requestId(message, 6));
      const postCrashTurns = (
        postCrashRead.result as {
          thread: { turns: Array<{ id: string; items?: Array<{ type?: string; text?: string }> }> };
        }
      ).thread.turns;
      expect(postCrashTurns.map((turn) => turn.id)).toEqual([turn1.turnId, turn2.turnId]);
      expect(collectAgentMessageText(postCrashTurns[1]!)).toContain(
        "echo[2]:second live turn|tag=alpha",
      );

      // Sending a new Turn on the faulted liveOnly thread fails explicitly with -32079.
      writeRequest(fixture.desktopInput, {
        id: 7,
        method: "turn/start",
        params: { threadId, input: [{ type: "text", text: "after crash" }] },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 7)),
      ).resolves.toMatchObject({
        error: {
          code: LIVE_ONLY_SESSION_UNRECOVERABLE_ERROR.code,
          message: LIVE_ONLY_SESSION_UNRECOVERABLE_ERROR.message,
        },
      });

      await closeFixture(fixture);
    } finally {
      await registry.close();
    }

    // Verify MappingStore on disk still preserves historyLiveOnly=true and empty turnMappings.
    const persistedStore = new MappingStore({ directory: dataDir });
    try {
      await persistedStore.initialize();
      expect(await persistedStore.getThread(hostThreadIdSchema.parse(threadId))).toMatchObject({
        hostThreadId: threadId,
        harnessId: alphaId,
        state: "ready",
        historyLiveOnly: true,
        turnMappings: [],
      });
    } finally {
      await persistedStore.close();
    }

    // Simulate Host restart: reload acp.alpha from the real plugin factory and spy on adapter.open.
    const restartedRegistry = await loadHarnessPlugins({
      roots: [pluginRoot],
      context: {
        environment,
        platform: process.platform,
        managedRemoteHost: false,
      },
      warmup: false,
    });
    const restartedAlpha = restartedRegistry.adapters.get(alphaId);
    expect(restartedAlpha).toBeDefined();
    if (!restartedAlpha) throw new Error("restarted acp.alpha adapter was not loaded");

    const openSpy = vi.spyOn(restartedAlpha, "open");
    const restartedFixture = createFixture({
      mappingStoreDirectory: dataDir,
      environment,
      additionalAdapters: new Map([[alphaId, restartedAlpha]]),
    });
    try {
      await restartedFixture.ready;

      writeRequest(restartedFixture.desktopInput, {
        id: 1,
        method: "thread/read",
        params: { threadId, includeTurns: true },
      });
      await expect(
        restartedFixture.collector.waitFor((message) => requestId(message, 1)),
      ).resolves.toMatchObject({
        error: {
          code: LIVE_ONLY_SESSION_UNRECOVERABLE_ERROR.code,
          message: LIVE_ONLY_SESSION_UNRECOVERABLE_ERROR.message,
        },
      });

      writeRequest(restartedFixture.desktopInput, {
        id: 2,
        method: "thread/resume",
        params: { threadId },
      });
      await expect(
        restartedFixture.collector.waitFor((message) => requestId(message, 2)),
      ).resolves.toMatchObject({
        error: {
          code: LIVE_ONLY_SESSION_UNRECOVERABLE_ERROR.code,
          message: LIVE_ONLY_SESSION_UNRECOVERABLE_ERROR.message,
        },
      });

      writeRequest(restartedFixture.desktopInput, {
        id: 3,
        method: "turn/start",
        params: { threadId, input: [{ type: "text", text: "after restart" }] },
      });
      await expect(
        restartedFixture.collector.waitFor((message) => requestId(message, 3)),
      ).resolves.toMatchObject({
        error: {
          code: LIVE_ONLY_SESSION_UNRECOVERABLE_ERROR.code,
          message: LIVE_ONLY_SESSION_UNRECOVERABLE_ERROR.message,
        },
      });

      await expect(restartedFixture.host.clientSnapshot(threadId)).rejects.toMatchObject({
        code: LIVE_ONLY_SESSION_UNRECOVERABLE_ERROR.code,
      });

      // Must never call adapter.open (neither resume nor empty draft recreation).
      expect(openSpy).not.toHaveBeenCalled();

      // Also test AppServerHost enablement RPC directly for plugin-loaded custom ACP instances.
      await closeFixture(restartedFixture);
    } finally {
      await restartedRegistry.close();
    }

    // Verify AppServerHost loads acp.alpha directly through pluginRoots and toggles enablement via RPC.
    const hostManagedFixture = createFixture({
      mappingStoreDirectory: dataDir,
      pluginDirectory: pluginRoot,
      environment,
    });
    try {
      await hostManagedFixture.ready;
      writeRequest(hostManagedFixture.desktopInput, {
        id: 1,
        method: HARNESS_ENABLEMENT_GET_METHOD,
        params: {},
      });
      const getResp = await hostManagedFixture.collector.waitFor((message) =>
        requestId(message, 1),
      );
      expect(getResp.result).toMatchObject({
        writable: true,
        harnesses: [{ plugin: { id: "acp.alpha", name: "Alpha ACP" }, enabled: true }],
      });

      writeRequest(hostManagedFixture.desktopInput, {
        id: 2,
        method: HARNESS_ENABLEMENT_SET_METHOD,
        params: { harnessId: "acp.alpha", enabled: false },
      });
      const setResp = await hostManagedFixture.collector.waitFor((message) =>
        requestId(message, 2),
      );
      expect(setResp.result).toEqual({ enabled: false });
      expect((await agentsStore.read()).agents[0]?.enabled).toBe(true);
    } finally {
      await stopFixture(hostManagedFixture);
    }
  }, 45_000);
});
