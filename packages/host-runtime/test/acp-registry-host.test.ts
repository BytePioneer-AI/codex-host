import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

import {
  AcpRegistryCatalogStore,
  AcpRegistryInstaller,
  CustomAcpAgentsStore,
  computeSha256Hex,
} from "@codexhost/harness-plugin-files";
import {
  ACP_REGISTRY_INSTALL_START_METHOD,
  ACP_REGISTRY_INSTALL_STATUS_METHOD,
  ACP_REGISTRY_LIST_METHOD,
  ACP_REGISTRY_UNINSTALL_METHOD,
  CUSTOM_ACP_AGENTS_LIST_METHOD,
  CUSTOM_ACP_AGENTS_REMOVE_METHOD,
  CUSTOM_ACP_AGENTS_UPSERT_METHOD,
  GENERIC_ACP_FACTORY_ID,
  HARNESS_INSPECTION_CHANGED_METHOD,
  OFFICIAL_ACP_REGISTRY_URL,
  encodeHarnessPluginRoute,
  harnessIdSchema,
  harnessPluginManifestSchema,
  type AcpRegistryDocument,
  type AcpRegistryInstallConfirmation,
  type AcpRegistryInstallTask,
  type AcpRegistryListResult,
  type AcpRegistryPlatform,
  type CustomAcpAgentsListResult,
} from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AcpRegistryHostService } from "../src/acp-registry-host.js";
import {
  createFixture,
  method,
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

function currentRegistryPlatform(): AcpRegistryPlatform {
  if (process.platform === "darwin") {
    return process.arch === "arm64" ? "darwin-aarch64" : "darwin-x86_64";
  }
  if (process.platform === "win32") {
    return process.arch === "arm64" ? "windows-aarch64" : "windows-x86_64";
  }
  return process.arch === "arm64" ? "linux-aarch64" : "linux-x86_64";
}

interface TarSpecEntry {
  name: string;
  content: Buffer | string;
  mode?: number;
}

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const encoded = value.toString(8).padStart(length - 1, "0");
  buf.write(encoded, offset, length - 1, "ascii");
  buf[offset + length - 1] = 0;
}

function buildTarGz(entries: TarSpecEntry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content, "utf8");
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, Math.min(100, Buffer.byteLength(entry.name)), "utf8");
    writeOctal(header, 100, 8, entry.mode ?? 0o755);
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, data.length);
    writeOctal(header, 136, 12, 0);
    header.fill(0x20, 148, 156);
    header[156] = "0".charCodeAt(0);
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let checksum = 0;
    for (let i = 0; i < 512; i += 1) checksum += header[i]!;
    header.write(checksum.toString(8).padStart(6, "0"), 148, 6, "ascii");
    header[154] = 0;
    header[155] = 0x20;
    blocks.push(header);
    if (data.length > 0) {
      const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
      data.copy(padded);
      blocks.push(padded);
    }
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

async function buildSyntheticAgentArchive(): Promise<{
  bytes: Buffer;
  sha256: string;
  cmd: string;
}> {
  const fixtureSource = await readFile(FIXTURE_ACP_AGENT_PATH, "utf8");
  const isWindows = process.platform === "win32";
  const escapedNode = process.execPath.replaceAll('"', '\\"');
  const launcherName = isWindows ? "bin/synthetic-acp.cmd" : "bin/synthetic-acp";
  const launcherContent = isWindows
    ? `@echo off\r\n"${process.execPath}" "%~dp0generic-acp-agent.mjs" %*\r\n`
    : `#!/bin/sh\nexec "${escapedNode}" "$(dirname "$0")/generic-acp-agent.mjs" "$@"\n`;

  const bytes = buildTarGz([
    { name: launcherName, content: launcherContent, mode: 0o755 },
    { name: "bin/generic-acp-agent.mjs", content: fixtureSource, mode: 0o644 },
  ]);
  return {
    bytes,
    sha256: computeSha256Hex(bytes),
    cmd: `./${launcherName}`,
  };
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

async function sendRpc(
  fixture: ReturnType<typeof createFixture>,
  id: number,
  rpcMethod: string,
  params: Record<string, unknown> = {},
) {
  writeRequest(fixture.desktopInput, { id, method: rpcMethod, params });
  return fixture.collector.waitFor((message) => requestId(message, id));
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
  const reply = await sendRpc(fixture, id, "turn/start", {
    threadId,
    input: [{ type: "text", text }],
  });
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

async function pollInstallStatus(
  fixture: ReturnType<typeof createFixture>,
  taskId: string,
  startRequestId: number,
): Promise<AcpRegistryInstallTask> {
  let reqId = startRequestId;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const resp = await sendRpc(fixture, reqId++, ACP_REGISTRY_INSTALL_STATUS_METHOD, { taskId });
    expect(resp).not.toHaveProperty("error");
    const task = resp.result as unknown as AcpRegistryInstallTask;
    if (task.status !== "running") return task;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Install task ${taskId} did not finish in time`);
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("ACP Registry & custom ACP management Host RPC end-to-end", () => {
  it("enforces read-only/remote boundaries: list succeeds with writable=false and all mutations fail with -32601", async () => {
    const baseDir = await makeTempDir("codexhost-acp-rpc-ro-");
    const dataDir = path.join(baseDir, "data");
    await mkdir(dataDir, { recursive: true });
    const pluginRoot = await createGenericAcpPluginRoot(baseDir);

    const platformKey = currentRegistryPlatform();
    const archive = await buildSyntheticAgentArchive();
    const registryDoc: AcpRegistryDocument = {
      version: "1.0.0",
      agents: [
        {
          id: "synth-ro",
          name: "Read-Only Synth",
          version: "1.0.0",
          distribution: {
            binary: {
              [platformKey]: {
                archive: "https://cdn.example.com/synth-ro.tar.gz",
                cmd: archive.cmd,
                sha256: archive.sha256,
              },
            },
          },
        },
      ],
    };

    const environment: NodeJS.ProcessEnv = { ...process.env, CODEXHOST_DATA_DIR: dataDir };
    const catalogStore = new AcpRegistryCatalogStore({
      dataDir,
      fetchImpl: vi.fn(async () => new Response(JSON.stringify(registryDoc), { status: 200 })),
    });
    await catalogStore.writeCache({
      version: 1,
      fetchedAt: "2026-12-30T10:00:00.000Z",
      sourceUrl: OFFICIAL_ACP_REGISTRY_URL,
      document: registryDoc,
    });
    const agentsStore = new CustomAcpAgentsStore(environment);
    const installer = new AcpRegistryInstaller({
      dataDir,
      environment,
      agentsStore,
      fetchImpl: vi.fn(async () => new Response(new Uint8Array(archive.bytes), { status: 200 })),
    });

    const fixture = createFixture({
      mappingStoreDirectory: dataDir,
      pluginDirectory: pluginRoot,
      environment,
      harnessEnablementWritable: false,
      acpRegistry: { catalogStore, installer, agentsStore },
    });

    try {
      await fixture.ready;

      const listResp = await sendRpc(fixture, 1, ACP_REGISTRY_LIST_METHOD, {});
      expect(listResp).not.toHaveProperty("error");
      const listResult = listResp.result as unknown as AcpRegistryListResult;
      expect(listResult.writable).toBe(false);
      expect(listResult.agents).toHaveLength(1);
      const confirmation = listResult.agents[0]!.resolution.confirmation!;

      const customListResp = await sendRpc(fixture, 2, CUSTOM_ACP_AGENTS_LIST_METHOD, {});
      expect(customListResp.result).toEqual({ writable: false, agents: [] });

      for (const [idx, [rpcMethod, params]] of (
        [
          [ACP_REGISTRY_INSTALL_START_METHOD, { agentId: "synth-ro", confirmation }],
          [ACP_REGISTRY_UNINSTALL_METHOD, { agentId: "synth-ro" }],
          [
            CUSTOM_ACP_AGENTS_UPSERT_METHOD,
            {
              agent: {
                id: "acp.blocked",
                name: "Blocked",
                command: "/bin/echo",
                enabled: true,
              },
            },
          ],
          [CUSTOM_ACP_AGENTS_REMOVE_METHOD, { id: "acp.blocked" }],
        ] as const
      ).entries()) {
        const resp = await sendRpc(fixture, 10 + idx, rpcMethod, params as Record<string, unknown>);
        expect(resp).toMatchObject({ error: { code: -32601 } });
      }
    } finally {
      await stopFixture(fixture);
    }
  }, 20_000);

  it("browses Registry, blocks missing SHA-256 / tampered confirmations / entity conflicts, and runs the full install -> hot-load -> live turn -> uninstall lifecycle", async () => {
    const baseDir = await makeTempDir("codexhost-acp-rpc-e2e-");
    const dataDir = path.join(baseDir, "data");
    const workspaceDir = path.join(baseDir, "workspace");
    await mkdir(dataDir, { recursive: true });
    await mkdir(workspaceDir, { recursive: true });

    const pluginRoot = await createGenericAcpPluginRoot(baseDir, {
      extraEntityPluginId: "acp.entity-conflict",
    });

    const platformKey = currentRegistryPlatform();
    const archive = await buildSyntheticAgentArchive();
    const archiveUrl = "https://cdn.example.com/releases/synth-acp-1.0.0.tar.gz";

    const registryDoc: AcpRegistryDocument = {
      version: "1.0.0",
      agents: [
        {
          id: "synth-acp",
          name: "Synthetic Registry ACP",
          version: "1.0.0",
          description: "Synthetic offline ACP binary agent",
          website: "https://example.com/synth-acp",
          repository: "https://github.com/example/synth-acp",
          distribution: {
            binary: {
              [platformKey]: {
                archive: archiveUrl,
                cmd: archive.cmd,
                sha256: archive.sha256,
                args: ["--mode", "full"],
                env: { AGENT_TAG: "synth-bin", AGENT_TOKEN: "bin-token" },
              },
            },
          },
        },
        {
          id: "unsigned-acp",
          name: "Unsigned ACP",
          version: "0.1.0",
          distribution: {
            binary: {
              [platformKey]: {
                archive: "https://cdn.example.com/releases/unsigned-0.1.0.tar.gz",
                cmd: "./unsigned",
              },
            },
          },
        },
        {
          id: "entity-conflict",
          name: "Conflicting Entity",
          version: "1.0.0",
          distribution: {
            binary: {
              [platformKey]: {
                archive: archiveUrl,
                cmd: archive.cmd,
                sha256: archive.sha256,
              },
            },
          },
        },
      ],
    };

    const fetchImpl: typeof fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === OFFICIAL_ACP_REGISTRY_URL) {
        return new Response(JSON.stringify(registryDoc), {
          status: 200,
          headers: { "content-type": "application/json", etag: '"v1"' },
        });
      }
      if (url === archiveUrl) {
        return new Response(new Uint8Array(archive.bytes), { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    });

    const environment: NodeJS.ProcessEnv = { ...process.env, CODEXHOST_DATA_DIR: dataDir };
    const agentsStore = new CustomAcpAgentsStore(environment);
    const catalogStore = new AcpRegistryCatalogStore({ dataDir, fetchImpl });
    const installer = new AcpRegistryInstaller({
      dataDir,
      environment,
      agentsStore,
      fetchImpl,
    });

    const fixture = createFixture({
      mappingStoreDirectory: dataDir,
      pluginDirectory: pluginRoot,
      environment,
      acpRegistry: { catalogStore, installer, agentsStore },
    });

    try {
      await fixture.ready;

      // 1. Browse Registry and verify canAutoInstall & missingSha256 blocking.
      const listResp = await sendRpc(fixture, 1, ACP_REGISTRY_LIST_METHOD, { refresh: true });
      expect(listResp).not.toHaveProperty("error");
      const listResult = listResp.result as unknown as AcpRegistryListResult;
      expect(listResult.writable).toBe(true);
      expect(listResult.fetchedAt).toBeTruthy();

      const synthEntry = listResult.agents.find((a) => a.id === "synth-acp")!;
      const unsignedEntry = listResult.agents.find((a) => a.id === "unsigned-acp")!;
      const conflictEntry = listResult.agents.find((a) => a.id === "entity-conflict")!;

      expect(synthEntry).toMatchObject({
        id: "synth-acp",
        harnessId: "acp.synth-acp",
        version: "1.0.0",
        updateAvailable: false,
        resolution: {
          supported: true,
          kind: "binary",
          platform: platformKey,
          canAutoInstall: true,
        },
      });
      expect(unsignedEntry).toMatchObject({
        id: "unsigned-acp",
        harnessId: "acp.unsigned-acp",
        resolution: {
          supported: true,
          kind: "binary",
          canAutoInstall: false,
          blockedReason: "missingSha256",
        },
      });

      // 2. Reject missingSha256, tampered confirmation, and entity plugin conflict.
      const unsignedInstall = await sendRpc(fixture, 2, ACP_REGISTRY_INSTALL_START_METHOD, {
        agentId: "unsigned-acp",
        confirmation: unsignedEntry.resolution.confirmation as unknown as Record<string, unknown>,
      });
      expect(unsignedInstall).toMatchObject({ error: { code: -32602 } });

      const tamperedConfirmation: AcpRegistryInstallConfirmation = {
        ...synthEntry.resolution.confirmation!,
        targetSpec: "https://evil.example.com/hijack.tar.gz",
      };
      const tamperedInstall = await sendRpc(fixture, 3, ACP_REGISTRY_INSTALL_START_METHOD, {
        agentId: "synth-acp",
        confirmation: tamperedConfirmation as unknown as Record<string, unknown>,
      });
      expect(tamperedInstall).toMatchObject({ error: { code: -32602 } });

      const staleConfirmation: AcpRegistryInstallConfirmation = {
        ...synthEntry.resolution.confirmation!,
        version: "0.9.9",
      };
      const staleInstall = await sendRpc(fixture, 4, ACP_REGISTRY_INSTALL_START_METHOD, {
        agentId: "synth-acp",
        confirmation: staleConfirmation as unknown as Record<string, unknown>,
      });
      expect(staleInstall).toMatchObject({ error: { code: -32602 } });

      const conflictInstall = await sendRpc(fixture, 5, ACP_REGISTRY_INSTALL_START_METHOD, {
        agentId: "entity-conflict",
        confirmation: conflictEntry.resolution.confirmation as unknown as Record<string, unknown>,
      });
      expect(conflictInstall).toMatchObject({ error: { code: -32602 } });

      // 3. Submit valid install/start and poll install/status until succeeded.
      const startResp = await sendRpc(fixture, 10, ACP_REGISTRY_INSTALL_START_METHOD, {
        agentId: "synth-acp",
        confirmation: synthEntry.resolution.confirmation as unknown as Record<string, unknown>,
      });
      expect(startResp).not.toHaveProperty("error");
      const startedTask = startResp.result as unknown as AcpRegistryInstallTask;
      expect(startedTask.status).toBe("running");

      const finalTask = await pollInstallStatus(fixture, startedTask.taskId, 11);
      expect(finalTask.status).toBe("succeeded");
      if (finalTask.status !== "succeeded") throw new Error("Expected install to succeed");
      expect(finalTask.result.harnessId).toBe("acp.synth-acp");
      expect(finalTask.result.restartRequired).toBe(false);
      expect(finalTask.result.record.version).toBe("1.0.0");

      // Verify directoryChanged: true notification was broadcast.
      const dirChanged = await fixture.collector.waitFor(
        (msg) =>
          method(msg, HARNESS_INSPECTION_CHANGED_METHOD) &&
          (msg.params as { harnessId?: string; directoryChanged?: boolean } | undefined)
            ?.harnessId === "acp.synth-acp" &&
          (msg.params as { directoryChanged?: boolean } | undefined)?.directoryChanged === true,
      );
      expect(dirChanged).toBeDefined();

      // Verify acp.synth-acp appears in codexhost/harness/plugins/list immediately.
      const pluginsResp = await sendRpc(fixture, 200, "codexhost/harness/plugins/list", {});
      expect(pluginsResp).not.toHaveProperty("error");
      const pluginIds = (pluginsResp.result as { plugins: Array<{ id: string }> }).plugins.map(
        (p) => p.id,
      );
      expect(pluginIds).toContain("acp.synth-acp");

      // Verify real conversation Turn works immediately through AppServerHost.
      const synthHarnessId = harnessIdSchema.parse("acp.synth-acp");
      const threadId = await startExternalThread(
        fixture,
        encodeHarnessPluginRoute({ harnessId: synthHarnessId }),
        201,
        { cwd: workspaceDir },
      );
      const turn = await runRealTurn(fixture, threadId, "hello from registry", 202);

      const readResp = await sendRpc(fixture, 203, "thread/read", { threadId, includeTurns: true });
      const turns = (
        readResp.result as {
          thread: { turns: Array<{ id: string; items?: Array<{ type?: string; text?: string }> }> };
        }
      ).thread.turns;
      expect(turns.map((t) => t.id)).toEqual([turn.turnId]);
      expect(collectAgentMessageText(turns[0]!)).toContain(
        "echo[1]:hello from registry|tag=synth-bin",
      );

      // Re-browse Registry to verify installedVersion is populated.
      const listAfterInstall = await sendRpc(fixture, 204, ACP_REGISTRY_LIST_METHOD, {});
      const installedEntry = (
        listAfterInstall.result as unknown as AcpRegistryListResult
      ).agents.find((a) => a.id === "synth-acp");
      expect(installedEntry?.installedVersion).toBe("1.0.0");
      expect(installedEntry?.updateAvailable).toBe(false);

      // 4. Uninstall cleans config + files, detaches active adapter, broadcasts directoryChanged, and requires restart.
      const installPath = finalTask.result.record.installPath;
      expect((await stat(installPath)).isDirectory()).toBe(true);

      const countBeforeUninstall = fixture.collector.messages.length;
      const uninstallResp = await sendRpc(fixture, 205, ACP_REGISTRY_UNINSTALL_METHOD, {
        agentId: "synth-acp",
      });
      expect(uninstallResp.result).toEqual({
        harnessId: "acp.synth-acp",
        removedConfig: true,
        removedFiles: true,
        restartRequired: true,
      });

      await expect(stat(installPath)).rejects.toThrow();
      expect((await agentsStore.read()).agents).toEqual([]);

      const uninstallBroadcast = fixture.collector.messages
        .slice(countBeforeUninstall)
        .find(
          (msg) =>
            method(msg, HARNESS_INSPECTION_CHANGED_METHOD) &&
            (msg.params as { harnessId?: string; directoryChanged?: boolean } | undefined)
              ?.harnessId === "acp.synth-acp" &&
            (msg.params as { directoryChanged?: boolean } | undefined)?.directoryChanged === true,
        );
      expect(uninstallBroadcast).toBeDefined();

      const pluginsAfterUninstall = await sendRpc(
        fixture,
        206,
        "codexhost/harness/plugins/list",
        {},
      );
      const pluginIdsAfter = (
        pluginsAfterUninstall.result as { plugins: Array<{ id: string }> }
      ).plugins.map((p) => p.id);
      expect(pluginIdsAfter).not.toContain("acp.synth-acp");

      // Starting a new session for the uninstalled ID must be rejected.
      const rejectedStart = await sendRpc(fixture, 207, "thread/start", {
        model: encodeHarnessPluginRoute({ harnessId: synthHarnessId }),
        cwd: workspaceDir,
      });
      expect(rejectedStart).toHaveProperty("error");
    } finally {
      await stopFixture(fixture);
    }
  }, 45_000);

  it("supports custom ACP CRUD with instance-authorized mcpServers end-to-end and enforces restartRequired on loaded updates", async () => {
    const baseDir = await makeTempDir("codexhost-acp-rpc-custom-");
    const dataDir = path.join(baseDir, "data");
    const workspaceDir = path.join(baseDir, "workspace");
    await mkdir(dataDir, { recursive: true });
    await mkdir(workspaceDir, { recursive: true });

    const pluginRoot = await createGenericAcpPluginRoot(baseDir);
    const environment: NodeJS.ProcessEnv = { ...process.env, CODEXHOST_DATA_DIR: dataDir };
    const agentsStore = new CustomAcpAgentsStore(environment);

    const fixture = createFixture({
      mappingStoreDirectory: dataDir,
      pluginDirectory: pluginRoot,
      environment,
      acpRegistry: { agentsStore },
    });

    try {
      await fixture.ready;

      // 1. Upsert a brand-new custom ACP agent with restricted instance-authorized mcpServers.
      const upsertCreate = await sendRpc(fixture, 1, CUSTOM_ACP_AGENTS_UPSERT_METHOD, {
        agent: {
          id: "acp.custom-mcp",
          name: "Custom MCP Agent",
          command: process.execPath,
          args: [FIXTURE_ACP_AGENT_PATH, "--mode", "full"],
          env: { AGENT_TAG: "custom-mcp" },
          mcpServers: [
            {
              name: "local-fs",
              command: "/usr/local/bin/mcp-fs",
              args: ["--readonly"],
              env: { SCOPE: "workspace" },
            },
            {
              type: "http",
              name: "docs-api",
              url: "https://docs.example.com/mcp",
              headers: { "X-Client": "codexhost" },
            },
          ],
          enabled: true,
        },
      });
      expect(upsertCreate).not.toHaveProperty("error");
      expect(upsertCreate.result).toMatchObject({
        restartRequired: false,
        agent: {
          id: "acp.custom-mcp",
          name: "Custom MCP Agent",
          enabled: true,
        },
      });

      const listResp = await sendRpc(fixture, 2, CUSTOM_ACP_AGENTS_LIST_METHOD, {});
      const listResult = listResp.result as unknown as CustomAcpAgentsListResult;
      expect(listResult.writable).toBe(true);
      expect(listResult.agents).toHaveLength(1);
      expect(listResult.agents[0]?.mcpServers).toHaveLength(2);

      // 2. Start a real thread and verify session/new received the exact instance-authorized mcpServers.
      const customId = harnessIdSchema.parse("acp.custom-mcp");
      const threadId = await startExternalThread(
        fixture,
        encodeHarnessPluginRoute({ harnessId: customId }),
        3,
        { cwd: workspaceDir },
      );
      await runRealTurn(fixture, threadId, "mcp-check", 4);

      const readResp = await sendRpc(fixture, 5, "thread/read", { threadId, includeTurns: true });
      const turns = (
        readResp.result as {
          thread: { turns: Array<{ id: string; items?: Array<{ type?: string; text?: string }> }> };
        }
      ).thread.turns;
      const mcpPayload = JSON.parse(collectAgentMessageText(turns[0]!)) as {
        mcpServers: unknown[];
      };
      expect(mcpPayload.mcpServers).toEqual([
        {
          name: "local-fs",
          command: "/usr/local/bin/mcp-fs",
          args: ["--readonly"],
          env: [{ name: "SCOPE", value: "workspace" }],
        },
        {
          type: "http",
          name: "docs-api",
          url: "https://docs.example.com/mcp",
          headers: [{ name: "X-Client", value: "codexhost" }],
        },
      ]);

      // 3. Create mode rejects duplicate IDs instead of silently overwriting.
      const dupCreate = await sendRpc(fixture, 50, CUSTOM_ACP_AGENTS_UPSERT_METHOD, {
        mode: "create",
        agent: {
          id: "acp.custom-mcp",
          name: "Duplicate Attempt",
          command: process.execPath,
          args: [FIXTURE_ACP_AGENT_PATH, "--mode", "minimal"],
          enabled: true,
        },
      });
      expect(dupCreate).toMatchObject({ error: { code: -32602 } });

      // 4. Updating an already-loaded custom agent detaches the old adapter and returns restartRequired=true.
      const upsertUpdate = await sendRpc(fixture, 6, CUSTOM_ACP_AGENTS_UPSERT_METHOD, {
        mode: "update",
        agent: {
          id: "acp.custom-mcp",
          name: "Custom MCP Agent v2",
          command: process.execPath,
          args: [FIXTURE_ACP_AGENT_PATH, "--mode", "minimal"],
          enabled: true,
        },
      });
      expect(upsertUpdate.result).toMatchObject({
        restartRequired: true,
        agent: { id: "acp.custom-mcp", name: "Custom MCP Agent v2" },
      });

      // Pending-restart adapter cannot be re-enabled before Host restart.
      const reenableBlocked = await sendRpc(fixture, 60, "codexhost/harness/enablement/set", {
        harnessId: "acp.custom-mcp",
        enabled: true,
      });
      expect(reenableBlocked).toMatchObject({ error: { code: -32602 } });

      // Old authorization must not be able to open new sessions before restart.
      const startAfterUpdate = await sendRpc(fixture, 7, "thread/start", {
        model: encodeHarnessPluginRoute({ harnessId: customId }),
        cwd: workspaceDir,
      });
      expect(startAfterUpdate).toHaveProperty("error");

      // 5. Remove cleans acp-agents.json and reports restartRequired=true for previously loaded ID.
      const removeResp = await sendRpc(fixture, 8, CUSTOM_ACP_AGENTS_REMOVE_METHOD, {
        id: "acp.custom-mcp",
      });
      expect(removeResp.result).toEqual({ removed: true, restartRequired: true });

      const listAfterRemove = await sendRpc(fixture, 9, CUSTOM_ACP_AGENTS_LIST_METHOD, {});
      expect(listAfterRemove.result).toEqual({ writable: true, agents: [] });
    } finally {
      await stopFixture(fixture);
    }
  }, 45_000);

  it("truncates overlong install error messages to <= 2048 chars and guarantees terminal failed state", async () => {
    const dir = await makeTempDir("codexhost-acp-host-errtrunc-");
    const env = { ...process.env, CODEXHOST_DATA_DIR: dir };
    const catalogDoc = {
      version: "1.0.0",
      agents: [
        {
          id: "noisy-agent",
          name: "Noisy Agent",
          version: "1.0.0",
          distribution: { npx: { package: "noisy-agent@1.0.0" } },
        },
      ],
    };
    const catalogStore = new AcpRegistryCatalogStore({
      dataDir: dir,
      fetchImpl: async () =>
        new Response(JSON.stringify(catalogDoc), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    const installer = new AcpRegistryInstaller({
      dataDir: dir,
      platform: "darwin",
      arch: "arm64",
      commandRunner: async () => ({
        exitCode: 1,
        stdout: "",
        stderr: `boom ${"E".repeat(5000)}`,
      }),
    });
    const service = new AcpRegistryHostService({
      writable: true,
      environment: env,
      catalogStore,
      installer,
      platform: "darwin",
      arch: "arm64",
      roots: [],
      reservedIds: new Set(),
      callbacks: {
        waitForPlugins: async () => undefined,
        isLoaded: () => false,
        apply: async () => undefined,
      },
    });
    const list = await service.listRegistry({ refresh: true });
    const confirmation = list.agents[0]!.resolution.confirmation!;
    const started = await service.startInstall({ agentId: "noisy-agent", confirmation });
    let status = started;
    for (let i = 0; i < 40 && status.status === "running"; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      status = service.installStatus({ taskId: started.taskId });
    }
    expect(status.status).toBe("failed");
    if (status.status === "failed") {
      expect(status.error.message.length).toBeGreaterThan(0);
      expect(status.error.message.length).toBeLessThanOrEqual(2048);
    }
  });
});
