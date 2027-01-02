import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { HostClientChannel } from "@codexhost/desktop-control";
import {
  DEFAULT_HOST_EXTENSION_STATS_URL,
  HostExtensionInstallConflict,
  installHostExtension,
  readHostExtension,
  readHostExtensionUpdateStatuses,
  readSeededDefaultHostExtensions,
  saveHostExtensionUpdateStatuses,
  updateHostExtensionConfiguration,
} from "@codexhost/harness-plugin-files";
import { MappingStore } from "@codexhost/mapping-store";
import type { JsonObject } from "@codexhost/protocol-core";
import {
  HOST_EXTENSION_CATALOG_MIRROR_URL,
  HOST_EXTENSION_CATALOG_URL,
  HOST_EXTENSIONS_RPC as RPC,
  HOST_EXTENSION_MANAGEMENT_METHODS,
  PEER_EXTENSION_NOTIFICATION_METHOD,
  hostExtensionsRpcSchemas as schemas,
  type HostExtensionManifestV2,
} from "@codexhost/shared-contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeZip } from "../../../tests/fixtures/desktop-extension-zip.js";
import { AppServerHost } from "../src/app-server-host.js";
import { startClientChannelServer } from "../src/client-channel-server.js";
import {
  DEFAULT_DESKTOP_CATALOG_EXTENSIONS,
  HostExtensionManager,
} from "../src/host-extension-manager.js";
import { handleHostExtensionRequest } from "../src/host-extension-requests.js";
import { JsonLineCollector, writeRequest } from "./app-server-host-fixture.js";

let root: string;
let dataDir: string;
const cleanup: (() => unknown)[] = [];
beforeEach(async () => {
  root = await mkdtemp(path.join(await realpath(tmpdir()), "host-extension-test-"));
  dataDir = path.join(root, "host");
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  await rm(root, { force: true, recursive: true });
});

const backend = (version: string, broken = false) => `
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
export async function activate(ctx) {
  const pid = process.pid;
  const life = join(ctx.dataDir, 'life.txt');
  appendFileSync(life, ${JSON.stringify(`start ${version} `)} + pid + '\\n');
  ${broken ? "throw new Error('Broken update')" : ""}
  await ctx.readSettings();
  ctx.handle('probe', async (values) => {
    if (values) await ctx.writeSettings(values);
    return { pid, version: ${JSON.stringify(version)}, dataDir: ctx.dataDir, values: await ctx.readSettings() };
  });
  return () => appendFileSync(life, ${JSON.stringify(`stop ${version} `)} + pid + '\\n');
}`;

async function source(
  id: string,
  overrides: Partial<HostExtensionManifestV2>,
  files: Record<string, string | Buffer>,
) {
  const localDir = await mkdtemp(path.join(root, "package-"));
  const manifest = {
    manifestVersion: 2,
    id,
    name: { en: id, "zh-CN": id },
    description: { en: id, "zh-CN": id },
    version: "1",
    ...overrides,
  };
  await writeFile(path.join(localDir, "manifest.json"), JSON.stringify(manifest));
  for (const [name, content] of Object.entries(files)) {
    const filename = path.join(localDir, name);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, content);
  }
  return { type: "localDir" as const, localDir };
}

async function backendSource(version: string, broken = false) {
  return source(
    "sample",
    {
      version,
      backend: { apiVersion: 1, entry: "worker.mjs" },
      desktop: { apiVersion: 1, script: "desktop.js" },
      page: { apiVersion: 1, entry: "page.mjs" },
      slots: ["sidebar.thread-badge"],
      icon: "icon.png",
    },
    {
      "worker.mjs": backend(version, broken),
      "desktop.js": "define({activate(){}})",
      "page.mjs": "export function mount() {}",
      "icon.png": Buffer.from("89504e470d0a1a0a", "hex"),
    },
  );
}

function startHost({
  manager,
  remote = false,
}: { manager?: HostExtensionManager; remote?: boolean } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const collector = new JsonLineCollector(output);
  const host = new AppServerHost({
    stockCodexPath: "/unused",
    arguments: [],
    externalOnly: true,
    ...(manager ? { hostExtensions: manager } : {}),
    environment: {
      HOME: root,
      CODEX_HOME: path.join(root, ".codex"),
      CODEXHOST_DATA_DIR: dataDir,
      ...(remote ? { CODEXHOST_REMOTE_SSH_MANAGED: "1" } : {}),
    },
    desktopInput: input,
    desktopOutput: output,
    diagnosticOutput: new PassThrough(),
    mappingStore: new MappingStore({
      directory: path.join(root, manager ? "desktop-store" : "host-store"),
    }),
    externalAdapters: new Map(),
  });
  const running = host.run();
  const close = async () => {
    host.close();
    await running;
  };
  cleanup.push(close);
  let next = 0;
  return {
    host,
    close,
    async desktop(method: string, params: JsonObject = {}) {
      const id = ++next;
      writeRequest(input, { id, method, params });
      return collector.waitFor((message) => message.id === id, 5_000);
    },
  };
}

async function connectWeb(host: AppServerHost) {
  const channel = await startClientChannelServer({
    target: host,
    directory: path.join(root, "client-hosts"),
    owner: "service",
    environment: {},
  });
  cleanup.push(() => channel.close());
  const web = new HostClientChannel(path.join(root, "client-hosts"), channel.descriptor);
  cleanup.push(() => web.close());
  await web.start();
  return web;
}

function location(id = "sample") {
  return path.join(dataDir, "host-extension-data", id);
}
const journal = () => readFile(path.join(location(), "life.txt"), "utf8");
function reaped(pid: number) {
  expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u);
}

it("migrates enabled v1 backends before starting them and diagnoses a broken install", async () => {
  const legacyRoot = path.join(dataDir, "desktop-extensions");
  const sample = path.join(legacyRoot, "sample");
  await mkdir(sample, { recursive: true, mode: 0o700 });
  await mkdir(path.join(legacyRoot, "broken"), { mode: 0o700 });
  await writeFile(
    path.join(sample, "manifest.json"),
    JSON.stringify({
      manifestVersion: 1,
      id: "sample",
      desktopApi: 1,
      name: "Legacy backend",
      version: "1",
      backend: { script: "worker.mjs" },
    }),
  );
  await writeFile(path.join(sample, "worker.mjs"), backend("1"));
  await writeFile(
    path.join(legacyRoot, "enabled.json"),
    JSON.stringify({ version: 1, revision: 1, enabled: ["broken", "sample"] }),
  );
  const diagnostics: string[] = [];
  const manager = new HostExtensionManager(
    dataDir,
    () => undefined,
    (message) => {
      diagnostics.push(message);
    },
  );
  cleanup.push(() => manager.close());

  await manager.start();
  expect(await manager.list()).toMatchObject({
    configuration: { enabled: ["sample"] },
    extensions: [{ id: "sample", state: "valid", enabled: true, backendState: "running" }],
  });
  expect(await journal()).toMatch(/^start 1 \d+\n$/u);
  expect(diagnostics).toEqual([expect.stringContaining('Legacy Desktop extension "broken"')]);
});

it("starts once before any clients connect and shares the process and settings across Desktop and client-channel", async () => {
  const { activationId } = await installHostExtension({
    dataDir,
    source: await backendSource("1"),
  });
  const other = await source(
    "desktop-first",
    { desktop: { apiVersion: 1, script: "desktop.js" }, slots: ["sidebar.thread-badge"] },
    { "desktop.js": "define({activate(){}})" },
  );
  await installHostExtension({ dataDir, source: other });
  await updateHostExtensionConfiguration(dataDir, { id: "desktop-first", action: "enable" });
  await updateHostExtensionConfiguration(dataDir, { id: "sample", action: "enable" });
  const { host, close } = startHost();
  await expect.poll(journal, { timeout: 5_000 }).toMatch(/^start 1 \d+\n$/u);
  const pid = Number((await journal()).trim().split(" ").at(-1));
  assert(host.hostExtensions, "Expected the local Host extension manager");
  const viewer = startHost({ manager: host.hostExtensions });
  const web = await connectWeb(host);
  const events: number[] = [];
  const unsubscribe = web.subscribe((event) => {
    if (event.type === "extensions-changed") events.push(event.revision);
  });
  cleanup.push(unsubscribe);
  const probe = { id: "sample", activationId, method: "probe" };
  expect(
    await viewer.desktop(RPC.backendInvoke, { ...probe, params: { from: "desktop" } }),
  ).toMatchObject({
    result: { result: { pid, dataDir: location(), values: { from: "desktop" } } },
  });
  expect(await web.request(RPC.backendInvoke, probe)).toMatchObject({
    result: { pid, values: { from: "desktop" } },
  });
  expect(
    await web.request(RPC.settingsSet, {
      id: "sample",
      activationId,
      expectedSettingsRevision: 1,
      values: { from: "web" },
    }),
  ).toEqual({ settingsRevision: 2, values: { from: "web" } });
  expect(await viewer.desktop(RPC.settingsGet, { id: "sample", activationId })).toMatchObject({
    result: { settingsRevision: 2, values: { from: "web" } },
  });
  expect(JSON.parse(await readFile(path.join(location(), "settings.json"), "utf8"))).toEqual({
    settingsRevision: 2,
    values: { from: "web" },
  });
  expect(await web.request(RPC.snapshot, {})).toMatchObject({
    revision: 2,
    extensions: expect.arrayContaining([
      expect.objectContaining({
        id: "sample",
        settingsRevision: 2,
        desktopConflictWith: "desktop-first",
      }),
    ]),
  });
  await expect.poll(() => events).toEqual([1, 2]);
  await viewer.close();
  expect(await web.request(RPC.backendInvoke, probe)).toMatchObject({
    result: { pid, values: { from: "web" } },
  });
  web.close();
  expect(await journal()).toBe(`start 1 ${pid}\n`);
  await close();
  expect(await journal()).toBe(`start 1 ${pid}\nstop 1 ${pid}\n`);
  reaped(pid);
});

it("installs and auto-enables web-, desktop-, and page-only plugins without spawning a child", async () => {
  const { host } = startHost();
  const web = await connectWeb(host);
  for (const target of ["web", "desktop", "page"] as const) {
    const entry = target === "desktop" ? "index.js" : "index.mjs";
    const plugin = await source(
      target,
      { [target]: { apiVersion: 1, [target === "desktop" ? "script" : "entry"]: entry } },
      { [entry]: "throw new Error('Do not run frontend in the Host')" },
    );
    await web.request(RPC.install, { source: plugin });
    await expect(readFile(path.join(location(target), "life.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  }
  expect(await web.request(RPC.list, {})).toMatchObject({
    extensions: ["desktop", "page", "web"].map((id) => ({
      id,
      enabled: true,
      backendState: "none",
    })),
  });
  expect(await web.request(RPC.snapshot, {})).toMatchObject({
    revision: 3,
    extensions: ["desktop", "page", "web"].map((id) => ({ id, settingsRevision: 0 })),
  });
});

it("reaps old generations on update, rollback, disable, recover and uninstall", async () => {
  const { host } = startHost();
  const web = await connectWeb(host);
  const install = async () =>
    schemas[RPC.install].result.parse(
      await web.request(RPC.install, { source: await backendSource("1") }),
    );
  const first = await install();
  const probe = async (activationId: string, version: string) => {
    const reply = await web.request<{ result: { pid: number; version: string } }>(
      RPC.backendInvoke,
      { id: "sample", activationId, method: "probe" },
    );
    expect(reply.result.version).toBe(version);
    return reply.result.pid;
  };
  const pid1 = await probe(first.activationId, "1");
  const update = async (
    current: { activationId: string; digest: string },
    version: string,
    broken = false,
  ) =>
    web.request(RPC.update, {
      id: "sample",
      expectedActivationId: current.activationId,
      expectedDigest: current.digest,
      source: await backendSource(version, broken),
    });
  const second = schemas[RPC.update].result.parse(await update(first, "2"));
  reaped(pid1);
  const pid2 = await probe(second.activationId, "2");
  await expect(probe(first.activationId, "1")).rejects.toMatchObject({ code: -32009 });
  await expect(update(second, "broken", true)).rejects.toMatchObject({ code: -32000 });
  reaped(pid2);
  const {
    extensions: [restored],
  } = schemas[RPC.snapshot].result.parse(await web.request(RPC.snapshot, {}));
  assert(restored, "Expected the restored extension in the snapshot");
  expect(restored).toMatchObject({
    digest: second.digest,
    activationId: expect.not.stringMatching(second.activationId),
  });
  const rolledBack = await probe(restored.activationId, "2");
  const log = await journal();
  const brokenPid = Number(log.match(/start broken (\d+)/u)?.[1]);
  reaped(brokenPid);
  expect(log).toBe(
    `start 1 ${pid1}\nstop 1 ${pid1}\nstart 2 ${pid2}\nstop 2 ${pid2}\nstart broken ${brokenPid}\nstart 2 ${rolledBack}\n`,
  );
  await web.request(RPC.disable, { id: "sample", expectedRevision: 1 });
  reaped(rolledBack);
  await expect(probe(restored.activationId, "2")).rejects.toMatchObject({ code: -32000 });
  await web.request(RPC.enable, { id: "sample", expectedRevision: 2 });
  const beforeRecover = await probe(restored.activationId, "2");
  expect(await web.request(RPC.recover, { expectedRevision: 2 })).toEqual({
    state: "revision-conflict",
    revision: 3,
  });
  await web.request(RPC.recover, {});
  reaped(beforeRecover);
  await web.request(RPC.enable, { id: "sample", expectedRevision: 4 });
  const beforeUninstall = await probe(restored.activationId, "2");
  expect(await web.request(RPC.uninstall, { id: "sample" })).toEqual({
    id: "sample",
    removed: true,
  });
  reaped(beforeUninstall);
  expect(await web.request(RPC.snapshot, {})).toMatchObject({ extensions: [] });
});

it("rejects all unified RPCs on SSH-managed Hosts and restricts asset reads to valid frontend resources", async () => {
  const remote = startHost({ remote: true });
  for (const method of HOST_EXTENSION_MANAGEMENT_METHODS) {
    expect(await remote.host.handleClientRequest(method, {})).toMatchObject({
      error: { code: -32601 },
    });
    expect(await remote.desktop(method)).toMatchObject({ error: { code: -32601 } });
  }
  await remote.close();
  const { host } = startHost();
  const web = await connectWeb(host);
  await expect(
    web.request(RPC.install, {
      source: { type: "zip", localZipPath: path.join(root, "package.zip") },
    }),
  ).rejects.toMatchObject({ code: -32602 });
  const { id, digest, activationId } = schemas[RPC.install].result.parse(
    await web.request(RPC.install, { source: await backendSource("1") }),
  );
  const asset = (path: string, expected = activationId) =>
    web.request(RPC.asset, { id, activationId: expected, digest, path });
  expect(await asset("icon.png")).toMatchObject({ mimeType: "image/png", digest });
  expect(await asset("page.mjs")).toMatchObject({ mimeType: "text/javascript", digest });
  await web.request(RPC.disable, { id, expectedRevision: 1 });
  expect(await asset("icon.png")).toMatchObject({ mimeType: "image/png", digest });
  await expect(asset("page.mjs")).rejects.toMatchObject({ code: -32000 });
  await web.request(RPC.enable, { id, expectedRevision: 2 });
  expect(await asset("page.mjs")).toMatchObject({ mimeType: "text/javascript", digest });
  await expect(asset("worker.mjs")).rejects.toMatchObject({ code: -32000 });
  await expect(asset("../worker.mjs")).rejects.toMatchObject({ code: -32602 });
  await expect(asset("page.mjs", "e3472f62-d37b-46e4-9a56-b421680b920c")).rejects.toMatchObject({
    code: -32009,
  });
});

it("reports download stats asynchronously for catalog install and update only", async () => {
  const buildArchive = (version: string) =>
    makeZip([
      {
        name: "pkg/manifest.json",
        data: JSON.stringify({
          manifestVersion: 2,
          id: "focus-sample",
          version,
          name: { en: "Focus Sample", "zh-CN": "专注示例" },
          description: { en: "Sample", "zh-CN": "示例" },
          page: { apiVersion: 1, entry: "page.mjs" },
        }),
      },
      { name: "pkg/page.mjs", data: "export function mount() {}" },
    ]);

  let currentVersion = "1.0.0";
  const archives: Record<string, Buffer> = {
    "1.0.0": buildArchive("1.0.0"),
    "1.1.0": buildArchive("1.1.0"),
  };
  const statsCalls: Array<{ url: string; method: string | undefined }> = [];

  vi.stubEnv("CODEXHOST_DESKTOP_EXTENSIONS_STATS_URL", undefined);
  vi.stubEnv("CODEXHOST_DESKTOP_EXTENSIONS_CATALOG_URL", undefined);
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const href = String(input);
    if (href.startsWith(`${DEFAULT_HOST_EXTENSION_STATS_URL}/install/`)) {
      statsCalls.push({ url: href, method: init?.method });
      // Verify a stats failure never fails or blocks the install/update.
      return new Response(null, { status: 503 });
    }
    const zip = archives[currentVersion];
    if (!zip) {
      throw new Error(`Missing test archive for ${currentVersion}`);
    }
    const downloadUrl = `https://github.com/BytePioneer-AI/focus-sample/releases/download/v${currentVersion}/focus-sample.zip`;
    if (href === HOST_EXTENSION_CATALOG_URL || href === HOST_EXTENSION_CATALOG_MIRROR_URL) {
      return Response.json({
        schemaVersion: 2,
        generatedAt: `2026-11-23T00:00:0${currentVersion === "1.0.0" ? "0" : "1"}Z`,
        extensions: [
          {
            id: "focus-sample",
            version: currentVersion,
            format: "codexhost",
            targets: ["desktop", "web"],
            apis: { page: 1 },
            name: { en: "Focus Sample", "zh-CN": "专注示例" },
            description: { en: "Sample", "zh-CN": "示例" },
            author: "BytePioneer-AI",
            repository: "https://github.com/BytePioneer-AI/focus-sample",
            downloadUrl,
            sha256: createHash("sha256").update(zip).digest("hex"),
          },
        ],
      });
    }
    if (href === downloadUrl) return new Response(Uint8Array.from(zip));
    throw new Error(`Unexpected fetch: ${href}`);
  });

  const manager = new HostExtensionManager(dataDir, () => undefined);
  cleanup.push(() => manager.close());

  const installed = await manager.install({ source: { type: "catalog", id: "focus-sample" } });
  await vi.waitFor(() =>
    expect(statsCalls).toEqual([
      { url: `${DEFAULT_HOST_EXTENSION_STATS_URL}/install/focus-sample`, method: "POST" },
    ]),
  );

  currentVersion = "1.1.0";
  await manager.update({
    id: "focus-sample",
    expectedDigest: installed.digest,
    expectedActivationId: installed.activationId,
  });
  await vi.waitFor(() => expect(statsCalls).toHaveLength(2));

  await manager.install({
    source: await source(
      "local-only",
      { page: { apiVersion: 1, entry: "page.mjs" } },
      { "page.mjs": "export function mount() {}" },
    ),
  });
  expect(statsCalls).toHaveLength(2);
});

it("downloads extensions concurrently without blocking other operations, logs causes, and surfaces safe errors", async () => {
  const buildArchive = (id: string, version: string) =>
    makeZip([
      {
        name: "pkg/manifest.json",
        data: JSON.stringify({
          manifestVersion: 2,
          id,
          version,
          name: { en: id, "zh-CN": id },
          description: { en: id, "zh-CN": id },
          page: { apiVersion: 1, entry: "page.mjs" },
        }),
      },
      { name: "pkg/page.mjs", data: "export function mount() {}" },
    ]);

  const slowZip = buildArchive("slow-ext", "1.0.0");
  const fastZip = buildArchive("fast-ext", "1.0.0");
  const brokenZip = buildArchive("broken-ext", "1.0.0");
  const slowUrl = "https://github.com/BytePioneer-AI/slow-ext/releases/download/v1.0.0/slow.zip";
  const fastUrl = "https://github.com/BytePioneer-AI/fast-ext/releases/download/v1.0.0/fast.zip";
  const brokenUrl =
    "https://github.com/BytePioneer-AI/broken-ext/releases/download/v1.0.0/broken.zip";

  const slowStarted = Promise.withResolvers<undefined>();
  const releaseSlow = Promise.withResolvers<undefined>();
  let slowAborted = false;

  vi.stubEnv("CODEXHOST_DESKTOP_EXTENSIONS_STATS_URL", "off");
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const href = String(input);
    if (href === HOST_EXTENSION_CATALOG_URL || href === HOST_EXTENSION_CATALOG_MIRROR_URL) {
      return Response.json({
        schemaVersion: 2,
        generatedAt: "2026-11-25T10:30:00.000Z",
        extensions: [
          {
            id: "slow-ext",
            version: "1.0.0",
            format: "codexhost",
            targets: ["desktop", "web"],
            apis: { page: 1 },
            name: { en: "Slow", "zh-CN": "慢速" },
            description: { en: "Slow", "zh-CN": "慢速" },
            author: "BytePioneer-AI",
            repository: "https://github.com/BytePioneer-AI/slow-ext",
            downloadUrl: slowUrl,
            sha256: createHash("sha256").update(slowZip).digest("hex"),
          },
          {
            id: "fast-ext",
            version: "1.0.0",
            format: "codexhost",
            targets: ["desktop", "web"],
            apis: { page: 1 },
            name: { en: "Fast", "zh-CN": "快速" },
            description: { en: "Fast", "zh-CN": "快速" },
            author: "BytePioneer-AI",
            repository: "https://github.com/BytePioneer-AI/fast-ext",
            downloadUrl: fastUrl,
            sha256: createHash("sha256").update(fastZip).digest("hex"),
          },
          {
            id: "broken-ext",
            version: "1.0.0",
            format: "codexhost",
            targets: ["desktop", "web"],
            apis: { page: 1 },
            name: { en: "Broken", "zh-CN": "损坏" },
            description: { en: "Broken", "zh-CN": "损坏" },
            author: "BytePioneer-AI",
            repository: "https://github.com/BytePioneer-AI/broken-ext",
            downloadUrl: brokenUrl,
            sha256: createHash("sha256").update(brokenZip).digest("hex"),
          },
        ],
      });
    }
    if (href === slowUrl) {
      slowStarted.resolve(undefined);
      await new Promise<void>((resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => {
            slowAborted = true;
            reject(init.signal?.reason ?? new Error("aborted"));
          },
          { once: true },
        );
        void releaseSlow.promise.then(() => resolve());
      });
      return new Response(Uint8Array.from(slowZip));
    }
    if (href === fastUrl) return new Response(Uint8Array.from(fastZip));
    if (href === brokenUrl) return new Response(null, { status: 404 });
    throw new Error(`Unexpected fetch: ${href}`);
  });

  const diagnostics: string[] = [];
  const manager = new HostExtensionManager(
    dataDir,
    () => undefined,
    (message) => {
      diagnostics.push(message);
    },
  );
  cleanup.push(() => manager.close());

  // Start slow-ext download and hold it in flight.
  const slowInstall = handleHostExtensionRequest(manager, RPC.install, {
    source: { type: "catalog", id: "slow-ext" },
  });
  await slowStarted.promise;

  // fast-ext installs and auto-enables immediately while slow-ext is still downloading.
  const fastReply = await handleHostExtensionRequest(manager, RPC.install, {
    source: { type: "catalog", id: "fast-ext" },
  });
  expect(fastReply).toMatchObject({ result: { id: "fast-ext", replaced: false } });
  expect((await manager.list()).configuration.enabled).toEqual(["fast-ext"]);
  const disabledReply = await handleHostExtensionRequest(manager, RPC.disable, {
    id: "fast-ext",
    expectedRevision: 1,
  });
  expect(disabledReply).toMatchObject({
    result: { state: "saved", configuration: { enabled: [] } },
  });
  const enabledReply = await handleHostExtensionRequest(manager, RPC.enable, {
    id: "fast-ext",
    expectedRevision: 2,
  });
  expect(enabledReply).toMatchObject({
    result: { state: "saved", configuration: { enabled: ["fast-ext"] } },
  });

  // Safe HTTP error surfaces directly to caller and writes a diagnostic log entry.
  const failedReply = await handleHostExtensionRequest(manager, RPC.install, {
    source: { type: "catalog", id: "broken-ext" },
  });
  expect(failedReply).toEqual({
    error: { code: -32000, message: "Download returned HTTP 404" },
  });
  expect(diagnostics).toContainEqual(
    expect.stringContaining(
      "Host extension codexhost/extensions/install failed: Download returned HTTP 404",
    ),
  );

  // Release slow-ext and verify both extensions are installed.
  releaseSlow.resolve(undefined);
  expect(await slowInstall).toMatchObject({ result: { id: "slow-ext", replaced: false } });

  // Raw internal/FS errors never leak host paths to RPC callers, while diagnostics log them.
  const missingLocal = await handleHostExtensionRequest(manager, RPC.install, {
    source: { type: "localDir", localDir: path.join(root, "does-not-exist-secret-dir") },
  });
  expect(missingLocal).toEqual({
    error: {
      code: -32000,
      message: "Host extension operation failed: codexhost/extensions/install",
    },
  });
  expect(diagnostics).toContainEqual(expect.stringContaining("does-not-exist-secret-dir"));

  // Closing the manager aborts any in-flight download cleanly and rejects concurrent calls without deadlocking.
  const secondSlowStarted = Promise.withResolvers<undefined>();
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const href = String(input);
    if (href === HOST_EXTENSION_CATALOG_URL || href === HOST_EXTENSION_CATALOG_MIRROR_URL) {
      return Response.json({
        schemaVersion: 2,
        generatedAt: "2026-11-25T10:31:00.000Z",
        extensions: [
          {
            id: "slow-ext",
            version: "1.0.1",
            format: "codexhost",
            targets: ["desktop", "web"],
            apis: { page: 1 },
            name: { en: "Slow", "zh-CN": "慢速" },
            description: { en: "Slow", "zh-CN": "慢速" },
            author: "BytePioneer-AI",
            repository: "https://github.com/BytePioneer-AI/slow-ext",
            downloadUrl: slowUrl,
            sha256: createHash("sha256").update(slowZip).digest("hex"),
          },
        ],
      });
    }
    if (href === slowUrl) {
      secondSlowStarted.resolve(undefined);
      await new Promise<void>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => {
            slowAborted = true;
            reject(init.signal?.reason ?? new Error("aborted"));
          },
          { once: true },
        );
      });
    }
    throw new Error(`Unexpected fetch: ${href}`);
  });
  const currentSlow = (await manager.list()).extensions.find((e) => e.id === "slow-ext");
  assert(currentSlow?.state === "valid");
  const abortedUpdate = handleHostExtensionRequest(manager, RPC.update, {
    id: "slow-ext",
    expectedDigest: currentSlow.digest,
    expectedActivationId: currentSlow.activationId,
    source: { type: "catalog", id: "slow-ext" },
  });
  await secondSlowStarted.promise;
  const closingPromise = manager.close();
  // Concurrent install arriving during close() must reject immediately instead of deadlocking close().
  const duringClose = handleHostExtensionRequest(manager, RPC.install, {
    source: { type: "catalog", id: "fast-ext" },
  });
  await closingPromise;
  expect(slowAborted).toBe(true);
  expect(await abortedUpdate).toMatchObject({
    error: { code: -32000, message: "Download aborted" },
  });
  expect(await duringClose).toEqual({
    error: { code: -32000, message: "Host extensions are closing" },
  });
  const entriesAfterClose = await readdir(path.join(dataDir, "host-extensions"));
  expect(entriesAfterClose.filter((name) => name.startsWith(".staging-"))).toEqual([]);
});

function buildSidebarThreadTreeArchive(version = "0.1.5") {
  return makeZip([
    {
      name: "pkg/manifest.json",
      data: JSON.stringify({
        manifestVersion: 2,
        id: "sidebar-thread-tree",
        version,
        name: { en: "Sidebar Thread Tree", "zh-CN": "侧栏委派树" },
        description: { en: "Delegation tree", "zh-CN": "委派树" },
        desktop: { apiVersion: 1, script: "desktop.js" },
        slots: ["sidebar.thread-layout"],
      }),
    },
    { name: "pkg/desktop.js", data: "define({ activate() {} });" },
  ]);
}

function pinnedSidebarSeeds(zip: Buffer, version = "0.1.5") {
  const downloadUrl = `https://github.com/sduhantao-maker/codexhost-sidebar-thread-tree/releases/download/v${version}/sidebar-thread-tree.zip`;
  return [
    {
      id: "sidebar-thread-tree",
      version,
      sha256: createHash("sha256").update(zip).digest("hex"),
      downloadUrl,
    },
  ] as const;
}

function stubPinnedSidebarDownload(
  zip: Buffer,
  options: {
    version?: string;
    onDownload?: (signal: AbortSignal | null | undefined) => Promise<Response>;
    failNetwork?: () => boolean;
    onFetch?: (href: string) => void;
  } = {},
) {
  const version = options.version ?? "0.1.5";
  const downloadUrl = `https://github.com/sduhantao-maker/codexhost-sidebar-thread-tree/releases/download/v${version}/sidebar-thread-tree.zip`;
  vi.stubEnv("CODEXHOST_DESKTOP_EXTENSIONS_STATS_URL", "off");
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const href = String(input);
    options.onFetch?.(href);
    if (options.failNetwork?.()) throw new TypeError("network offline");
    if (href === downloadUrl) {
      if (options.onDownload) return options.onDownload(init?.signal);
      return new Response(Uint8Array.from(zip));
    }
    throw new Error(`Unexpected fetch: ${href}`);
  });
}

it("seeds pinned default Desktop extension once and respects subsequent disable, recover, and uninstall", async () => {
  expect(DEFAULT_DESKTOP_CATALOG_EXTENSIONS).toEqual([
    {
      id: "sidebar-thread-tree-lite",
      version: "0.1.3",
      sha256: "341fb5e16dde83e44a2b98857177a50db9b0baa16eac6d9145ce547b63c3a424",
      downloadUrl:
        "https://github.com/BytePioneer-AI/codexhost-ext-sidebar-thread-tree-lite/releases/download/v0.1.3/sidebar-thread-tree-lite.zip",
    },
  ]);
  const zip = buildSidebarThreadTreeArchive();
  const seeds = pinnedSidebarSeeds(zip);
  const fetches: string[] = [];
  stubPinnedSidebarDownload(zip, { onFetch: (href) => fetches.push(href) });

  const changes: number[] = [];
  const firstManager = new HostExtensionManager(dataDir, (revision) => changes.push(revision));
  cleanup.push(() => firstManager.close());

  // Concurrent calls within the same process share one seeding run.
  await Promise.all([
    firstManager.seedDefaultDesktopExtensions(seeds),
    firstManager.seedDefaultDesktopExtensions(seeds),
  ]);

  expect(fetches).toEqual([seeds[0].downloadUrl]);
  expect(changes).toEqual([1]);
  expect(await firstManager.list()).toMatchObject({
    configuration: { enabled: ["sidebar-thread-tree"] },
    extensions: [
      {
        id: "sidebar-thread-tree",
        state: "valid",
        enabled: true,
        source: { type: "catalog", id: "sidebar-thread-tree" },
      },
    ],
  });
  expect(
    JSON.parse(await readFile(path.join(dataDir, "host-extensions", "enabled.json"), "utf8")),
  ).toMatchObject({ enabled: ["sidebar-thread-tree"] });
  expect(
    JSON.parse(
      await readFile(path.join(dataDir, "host-extensions", ".default-extensions.json"), "utf8"),
    ),
  ).toEqual({ version: 1, seeded: ["sidebar-thread-tree"] });

  // User disables the extension -> a fresh manager on restart must not re-enable or re-fetch.
  const disabled = await firstManager.select({
    action: "disable",
    id: "sidebar-thread-tree",
    expectedRevision: 1,
  });
  expect(disabled).toMatchObject({ state: "saved", configuration: { enabled: [] } });
  await firstManager.close();

  const fetchesBeforeDisableRestart = fetches.length;
  const afterDisable = new HostExtensionManager(dataDir, () => undefined);
  cleanup.push(() => afterDisable.close());
  await afterDisable.seedDefaultDesktopExtensions(seeds);
  expect(fetches).toHaveLength(fetchesBeforeDisableRestart);
  expect((await afterDisable.list()).configuration.enabled).toEqual([]);

  // Re-enable then recover (disableAll) -> a fresh manager on restart must not re-enable.
  await afterDisable.select({
    action: "enable",
    id: "sidebar-thread-tree",
    expectedRevision: 2,
  });
  await afterDisable.select({ action: "disableAll" });
  await afterDisable.close();

  const afterRecover = new HostExtensionManager(dataDir, () => undefined);
  cleanup.push(() => afterRecover.close());
  await afterRecover.seedDefaultDesktopExtensions(seeds);
  expect(fetches).toHaveLength(fetchesBeforeDisableRestart);
  expect((await afterRecover.list()).configuration.enabled).toEqual([]);

  // User uninstalls the extension -> a fresh manager on restart must not reinstall.
  expect(await afterRecover.uninstall({ id: "sidebar-thread-tree" })).toEqual({
    id: "sidebar-thread-tree",
    removed: true,
  });
  await afterRecover.close();

  const afterUninstall = new HostExtensionManager(dataDir, () => undefined);
  cleanup.push(() => afterUninstall.close());
  await afterUninstall.seedDefaultDesktopExtensions(seeds);
  expect(fetches).toHaveLength(fetchesBeforeDisableRestart);
  expect((await afterUninstall.list()).extensions).toEqual([]);
});

it("rejects a pinned default Desktop extension whose archive SHA-256 does not match", async () => {
  const zip = buildSidebarThreadTreeArchive("0.1.5");
  const badSeeds = [
    {
      ...pinnedSidebarSeeds(zip)[0],
      sha256: "0".repeat(64),
    },
  ] as const;
  stubPinnedSidebarDownload(zip);
  const diagnostics: string[] = [];
  const manager = new HostExtensionManager(
    dataDir,
    () => undefined,
    (message) => diagnostics.push(message),
  );
  cleanup.push(() => manager.close());
  await manager.seedDefaultDesktopExtensions(badSeeds);

  expect(diagnostics).toContainEqual(expect.stringContaining("SHA-256 mismatch"));
  expect(await readSeededDefaultHostExtensions(dataDir)).toEqual([]);
  expect((await manager.list()).extensions).toEqual([]);
});

it("marks pre-existing local installs as seeded without overwriting or force-enabling them", async () => {
  const existing = await installHostExtension({
    dataDir,
    source: await source(
      "sidebar-thread-tree-lite",
      {
        version: "0.0.1-local",
        desktop: { apiVersion: 1, script: "desktop.js" },
        slots: ["sidebar.thread-layout"],
      },
      { "desktop.js": "define({ activate() { /* user local */ } });" },
    ),
  });
  const fetchSpy = vi.fn(() => {
    throw new Error("must not fetch when already installed");
  });
  vi.stubGlobal("fetch", fetchSpy);

  const manager = new HostExtensionManager(dataDir, () => undefined);
  cleanup.push(() => manager.close());
  await manager.seedDefaultDesktopExtensions();

  expect(fetchSpy).not.toHaveBeenCalled();
  expect(await readSeededDefaultHostExtensions(dataDir)).toEqual(["sidebar-thread-tree-lite"]);
  expect(await manager.list()).toMatchObject({
    configuration: { enabled: [] },
    extensions: [
      {
        id: "sidebar-thread-tree-lite",
        state: "valid",
        enabled: false,
        digest: existing.digest,
        manifest: { version: "0.0.1-local" },
      },
    ],
  });
});

it("leaves default Desktop extension disabled and seeded when an enabled Desktop extension owns the same slot", async () => {
  await installHostExtension({
    dataDir,
    source: await source(
      "custom-sidebar-layout",
      {
        desktop: { apiVersion: 1, script: "desktop.js" },
        slots: ["sidebar.thread-layout"],
      },
      { "desktop.js": "define({ activate() {} });" },
    ),
  });
  await updateHostExtensionConfiguration(dataDir, {
    action: "enable",
    id: "custom-sidebar-layout",
  });

  const zip = buildSidebarThreadTreeArchive();
  const seeds = pinnedSidebarSeeds(zip);
  stubPinnedSidebarDownload(zip);
  const diagnostics: string[] = [];
  const manager = new HostExtensionManager(
    dataDir,
    () => undefined,
    (message) => diagnostics.push(message),
  );
  cleanup.push(() => manager.close());

  await manager.seedDefaultDesktopExtensions(seeds);

  expect(await readSeededDefaultHostExtensions(dataDir)).toEqual(["sidebar-thread-tree"]);
  expect(diagnostics).toContainEqual(
    expect.stringContaining("slot conflict with custom-sidebar-layout"),
  );
  const listed = await manager.list();
  expect(listed.configuration.enabled).toEqual(["custom-sidebar-layout"]);
  expect(listed.extensions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: "custom-sidebar-layout",
        enabled: true,
      }),
      expect.objectContaining({
        id: "sidebar-thread-tree",
        enabled: false,
      }),
    ]),
  );
  expect(
    listed.extensions.filter((entry) => entry.state === "valid" && entry.desktopConflictWith),
  ).toEqual([]);
});

it("retries on restart after a network failure without marking seeded, aborts cleanly on close, and honors opt-out env", async () => {
  const zip = buildSidebarThreadTreeArchive();
  const seeds = pinnedSidebarSeeds(zip);

  // Opt-out via CODEXHOST_DISABLE_DEFAULT_EXTENSIONS=1 skips completely.
  const optOutFetch = vi.fn(() => {
    throw new Error("must not fetch when disabled");
  });
  vi.stubEnv("CODEXHOST_DISABLE_DEFAULT_EXTENSIONS", "1");
  vi.stubGlobal("fetch", optOutFetch);
  const disabledManager = new HostExtensionManager(dataDir, () => undefined);
  cleanup.push(() => disabledManager.close());
  await disabledManager.seedDefaultDesktopExtensions(seeds);
  expect(optOutFetch).not.toHaveBeenCalled();
  expect(await readSeededDefaultHostExtensions(dataDir)).toEqual([]);
  await disabledManager.close();
  vi.stubEnv("CODEXHOST_DISABLE_DEFAULT_EXTENSIONS", undefined);

  // Network failure records a non-fatal diagnostic and does NOT mark seeded.
  let offline = true;
  stubPinnedSidebarDownload(zip, { failNetwork: () => offline });
  const offlineDiagnostics: string[] = [];
  const offlineManager = new HostExtensionManager(
    dataDir,
    () => undefined,
    (message) => offlineDiagnostics.push(message),
  );
  cleanup.push(() => offlineManager.close());
  await expect(offlineManager.seedDefaultDesktopExtensions(seeds)).resolves.toBeUndefined();
  expect(offlineDiagnostics).toContainEqual(
    expect.stringContaining("Default Desktop extension sidebar-thread-tree could not be installed"),
  );
  expect(await readSeededDefaultHostExtensions(dataDir)).toEqual([]);
  await offlineManager.close();

  // In-flight download aborts cleanly when close() is called, leaving no marker or staging dir.
  offline = false;
  const downloadStarted = Promise.withResolvers<undefined>();
  let aborted = false;
  stubPinnedSidebarDownload(zip, {
    onDownload: (signal) =>
      new Promise<Response>((_resolve, reject) => {
        downloadStarted.resolve(undefined);
        signal?.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(signal.reason ?? new Error("aborted"));
          },
          { once: true },
        );
      }),
  });
  const closingManager = new HostExtensionManager(dataDir, () => undefined);
  const seedPromise = closingManager.seedDefaultDesktopExtensions(seeds);
  await downloadStarted.promise;
  await closingManager.close();
  await expect(seedPromise).resolves.toBeUndefined();
  expect(aborted).toBe(true);
  expect(await readSeededDefaultHostExtensions(dataDir)).toEqual([]);

  // Next manager after network recovers installs and enables cleanly.
  stubPinnedSidebarDownload(zip);
  const recoveredChanges: number[] = [];
  const recoveredManager = new HostExtensionManager(dataDir, (revision) =>
    recoveredChanges.push(revision),
  );
  cleanup.push(() => recoveredManager.close());
  await recoveredManager.seedDefaultDesktopExtensions(seeds);
  expect(recoveredChanges).toEqual([1]);
  expect(await readSeededDefaultHostExtensions(dataDir)).toEqual(["sidebar-thread-tree"]);
  expect((await recoveredManager.list()).configuration.enabled).toEqual(["sidebar-thread-tree"]);
});

it("auto-enables on first install, falls back to disabled on Desktop slot conflict or broken backend, and preserves disabled state on overwrite reinstall and update", async () => {
  const diagnostics: string[] = [];
  const changes: number[] = [];
  const manager = new HostExtensionManager(
    dataDir,
    (revision) => changes.push(revision),
    (message) => diagnostics.push(message),
  );
  cleanup.push(() => manager.close());

  // 1) First install (no conflict): auto-enables and starts backend.
  const first = await manager.install({ source: await backendSource("1") });
  expect(first.replaced).toBe(false);
  expect(await manager.list()).toMatchObject({
    configuration: { enabled: ["sample"] },
    extensions: [
      expect.objectContaining({
        id: "sample",
        state: "valid",
        enabled: true,
        backendState: "running",
      }),
    ],
  });
  expect(await manager.snapshot()).toMatchObject({
    extensions: [expect.objectContaining({ id: "sample", activationId: first.activationId })],
  });
  const pid1 = (
    (await manager.invoke({
      id: "sample",
      activationId: first.activationId,
      method: "probe",
    })) as { pid: number }
  ).pid;

  // 2) First install hitting Desktop slot conflict: installed but disabled, without preempting existing extension.
  const conflictingSource = await source(
    "slot-rival",
    {
      desktop: { apiVersion: 1, script: "desktop.js" },
      slots: ["sidebar.thread-badge"],
    },
    { "desktop.js": "define({ activate() {} });" },
  );
  const rival = await manager.install({ source: conflictingSource });
  expect(rival.replaced).toBe(false);
  expect(diagnostics).toContainEqual(
    expect.stringContaining(
      "slot-rival was installed without enabling due to Desktop slot conflict with sample",
    ),
  );
  expect(await manager.list()).toMatchObject({
    configuration: { enabled: ["sample"] },
    extensions: expect.arrayContaining([
      expect.objectContaining({ id: "sample", enabled: true }),
      expect.objectContaining({ id: "slot-rival", enabled: false }),
    ]),
  });

  // 3) First install with broken backend: rolls back enabled.json and stops residual instance.
  const brokenSource = await source(
    "broken-worker",
    {
      version: "1",
      backend: { apiVersion: 1, entry: "worker.mjs" },
    },
    { "worker.mjs": backend("1", true) },
  );
  const brokenInstalled = await manager.install({ source: brokenSource });
  expect(brokenInstalled.replaced).toBe(false);
  expect(diagnostics).toContainEqual(
    expect.stringContaining(
      "broken-worker backend failed to start after install; reverting to disabled",
    ),
  );
  const listAfterBroken = await manager.list();
  expect(listAfterBroken.configuration.enabled).toEqual(["sample"]);
  expect(listAfterBroken.extensions).toContainEqual(
    expect.objectContaining({
      id: "broken-worker",
      state: "valid",
      enabled: false,
      backendState: "inactive",
    }),
  );
  expect(
    JSON.parse(await readFile(path.join(dataDir, "host-extensions", "enabled.json"), "utf8")),
  ).toMatchObject({ enabled: ["sample"] });

  // 4) Update while enabled: preserves enabled state and restarts backend on new generation.
  const updatedEnabled = await manager.update({
    id: "sample",
    expectedDigest: first.digest,
    expectedActivationId: first.activationId,
    source: await backendSource("2"),
  });
  expect(updatedEnabled.replaced).toBe(true);
  reaped(pid1);
  const pid2 = (
    (await manager.invoke({
      id: "sample",
      activationId: updatedEnabled.activationId,
      method: "probe",
    })) as { pid: number; version: string }
  ).pid;
  expect(pid2).not.toBe(pid1);

  // 5) Update while disabled: preserves the disabled state without starting the backend.
  const currentRevision = (await manager.list()).configuration.revision;
  expect(
    await manager.select({ action: "disable", id: "sample", expectedRevision: currentRevision }),
  ).toMatchObject({ state: "saved", configuration: { enabled: [] } });
  reaped(pid2);

  const updatedDisabled = await manager.update({
    id: "sample",
    expectedDigest: updatedEnabled.digest,
    expectedActivationId: updatedEnabled.activationId,
    source: await backendSource("3"),
  });
  expect(updatedDisabled.replaced).toBe(true);
  expect(await manager.list()).toMatchObject({
    configuration: { enabled: [] },
    extensions: expect.arrayContaining([
      expect.objectContaining({
        id: "sample",
        enabled: false,
        backendState: "inactive",
        manifest: expect.objectContaining({ version: "3" }),
      }),
    ]),
  });
  expect(changes.length).toBeGreaterThanOrEqual(5);
});

it("keeps a running extension alive after a recoverable backend diagnostic", async () => {
  const diagnostics: string[] = [];
  const release = Promise.withResolvers<undefined>();
  const manager = new HostExtensionManager(
    dataDir,
    () => undefined,
    (message) => diagnostics.push(message),
    {
      readActivity: async () => {
        await release.promise;
        return {
          epoch: "manager-recoverable",
          revision: 0,
          running: 0,
          waiting: 0,
          sessions: [],
          notifications: [],
        };
      },
      watchUnread: () => () => undefined,
    },
  );
  cleanup.push(() => manager.close());
  const installed = await manager.install({
    source: await source(
      "recoverable-sample",
      { backend: { apiVersion: 1, entry: "worker.mjs" } },
      {
        "worker.mjs": `export function activate(ctx) {
          ctx.handle('probe', () => ({ ok: true }));
          ctx.handle('recoverable', async () => {
            const reads = Array.from({ length: 4 }, () => ctx.activity.read());
            const stop = ctx.activity.watchUnread(['limited'], () => {});
            stop();
            await Promise.allSettled(reads);
          });
        }`,
      },
    ),
  });
  const invoke = (method: string) =>
    manager.invoke({
      id: "recoverable-sample",
      activationId: installed.activationId,
      method,
    });
  try {
    const pending = invoke("recoverable");
    await expect
      .poll(() => diagnostics)
      .toContainEqual(expect.stringContaining("Too many pending backend activity requests"));
    release.resolve(undefined);
    await pending;
    expect(await invoke("probe")).toEqual({ ok: true });
    expect(await manager.list()).toMatchObject({
      extensions: [{ id: "recoverable-sample", backendState: "running" }],
    });
  } finally {
    release.resolve(undefined);
  }
});

it("delivers live Peer notifications through the local channel only to opted-in backends", async () => {
  const { host } = startHost();
  const web = await connectWeb(host);
  const method = PEER_EXTENSION_NOTIFICATION_METHOD;
  const sourceHostId = "remote-peer:example";
  const encode = (id: string) =>
    Buffer.from(JSON.stringify([sourceHostId, id])).toString("base64url");
  const event = {
    sourceHostId,
    threadId: "web-remote:" + encode("thread"),
    roomId: "remote:" + encode("room"),
    kind: "question",
    key: "a".repeat(32),
    epoch: "babb2514-ba74-4938-a9d9-f50e98deab36",
    revision: 1,
    timestamp: 123,
  };
  await expect(host.handleClientRequest(method, event)).resolves.toMatchObject({
    error: { code: -32601 },
  });
  expect(await web.request(method, event)).toEqual({ accepted: false });

  const worker = `export function activate(ctx) {
    const local = [], all = [];
    let stop;
    ctx.notifications.subscribe(event => local.push(event));
    ctx.handle('start', () => {
      stop = ctx.notifications.subscribe(event => all.push(event), { includeRemote: true });
    });
    ctx.handle('stop', () => stop());
    ctx.handle('events', () => ({ local, all }));
    ctx.handle('activity', () => ctx.activity.read());
  }`;
  const manager = host.hostExtensions;
  assert(manager, "Expected the local Host extension manager");
  const id = "notify-peer";
  const { activationId } = await manager.install({
    source: await source(
      id,
      { backend: { apiVersion: 1, entry: "worker.mjs" }, permissions: ["notifications:subscribe"] },
      { "worker.mjs": worker },
    ),
  });
  const invoke = (method: string) => manager.invoke({ id, activationId, method });
  const before = await invoke("activity");
  expect(await web.request(method, event)).toEqual({ accepted: false });
  await invoke("start");
  expect(await web.request(method, event)).toEqual({ accepted: false });
  const next = { ...event, key: "b".repeat(32), revision: 2 };
  for (const invalid of [
    { title: "private" },
    { requestId: 1 },
    { turnId: "turn" },
    { threadId: "thread" },
    { sourceHostId: "remote-peer:other" },
    { roomId: "remote:invalidId" },
    { epoch: "invalid" },
    { key: "raw-request-id" },
    { kind: "running" },
  ]) {
    await expect(web.request(method, { ...next, ...invalid })).rejects.toMatchObject({
      code: -32602,
    });
  }
  expect(await web.request(method, next)).toEqual({ accepted: true });
  expect(await web.request(method, { ...next, revision: 3 })).toEqual({ accepted: false });
  expect(await invoke("events")).toEqual({ local: [], all: [next] });
  expect(await invoke("activity")).toEqual(before);
  await invoke("stop");
  expect(await web.request(method, { ...next, key: "c".repeat(32) })).toEqual({ accepted: false });
  expect(await invoke("events")).toEqual({ local: [], all: [next] });
  await invoke("start");
  await manager.select({
    action: "disable",
    id,
    expectedRevision: (await manager.list()).configuration.revision,
  });
  expect(await web.request(method, { ...next, key: "d".repeat(32) })).toEqual({ accepted: false });
});

it("requires the manifest notification permission before granting backend subscriptions", async () => {
  const watchers: Array<{ receive: (event: unknown) => void; released: boolean }> = [];
  const manager = new HostExtensionManager(
    dataDir,
    () => undefined,
    () => undefined,
    {
      readActivity: async () => ({
        epoch: "manager-notifications",
        revision: 0,
        running: 0,
        waiting: 0,
        sessions: [],
        notifications: [],
      }),
      watchNotifications: (receive) => {
        const watcher = { receive: receive as (event: unknown) => void, released: false };
        watchers.push(watcher);
        return () => {
          watcher.released = true;
        };
      },
    },
  );
  cleanup.push(() => manager.close());
  const worker = `export function activate(ctx) {
    const events = [];
    ctx.handle('supported', () => ctx.notifications !== undefined);
    ctx.handle('subscribe', () => {
      ctx.notifications.subscribe((event) => events.push(event));
      return true;
    });
    ctx.handle('raw', () => {
      process.send(JSON.stringify({ settings: { op: 'watchNotifications', watchId: 701 } }));
      return true;
    });
    ctx.handle('events', () => events);
  }`;
  const denied = await manager.install({
    source: await source(
      "notify-denied",
      { backend: { apiVersion: 1, entry: "worker.mjs" } },
      { "worker.mjs": worker },
    ),
  });
  const allowed = await manager.install({
    source: await source(
      "notify-allowed",
      {
        backend: { apiVersion: 1, entry: "worker.mjs" },
        permissions: ["notifications:subscribe"],
      },
      { "worker.mjs": worker },
    ),
  });
  const invoke = (id: string, activationId: string, method: string) =>
    manager.invoke({ id, activationId, method });
  try {
    expect(await invoke("notify-denied", denied.activationId, "supported")).toBe(true);
    await expect(invoke("notify-denied", denied.activationId, "subscribe")).rejects.toThrow(
      "Extension permission notifications:subscribe is required",
    );
    // A subscription request forged past the SDK never reaches the Host watcher.
    expect(await invoke("notify-denied", denied.activationId, "raw")).toBe(true);
    expect(await invoke("notify-denied", denied.activationId, "supported")).toBe(true);
    expect(watchers).toHaveLength(0);
    expect(await invoke("notify-allowed", allowed.activationId, "subscribe")).toBe(true);
    await expect.poll(() => watchers.length).toBe(1);
    const event = {
      epoch: "epoch",
      threadId: "thread",
      kind: "failed",
      key: JSON.stringify(["thread", "turn"]),
      revision: 1,
      timestamp: 10,
      turnId: "turn",
    };
    watchers[0]!.receive(event);
    await expect
      .poll(() => invoke("notify-allowed", allowed.activationId, "events"))
      .toEqual([event]);
    await manager.select({
      action: "disable",
      id: "notify-allowed",
      expectedRevision: (await manager.list()).configuration.revision,
    });
    await expect.poll(() => watchers[0]!.released).toBe(true);
  } finally {
    await manager.close();
  }
});

it("serves catalog screenshots by registered id and index, caches hits, and rejects unknown or out-of-range requests", async () => {
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
  const shotUrl = `https://github.com/owner/preview-ext/releases/download/v1.0.0/shot-${Date.now()}.png`;
  const catalogPayload = {
    schemaVersion: 2,
    generatedAt: new Date().toISOString(),
    extensions: [
      {
        id: "preview-ext",
        format: "codexhost",
        version: "1.0.0",
        name: { en: "Preview Ext", "zh-CN": "预览插件" },
        description: { en: "Preview test", "zh-CN": "预览测试" },
        author: "codexhost",
        repository: "https://github.com/owner/preview-ext",
        targets: ["desktop", "web"],
        apis: { page: 1 },
        downloadUrl:
          "https://github.com/owner/preview-ext/releases/download/v1.0.0/preview-ext.zip",
        sha256: "a".repeat(64),
        screenshots: [shotUrl],
      },
    ],
  };

  let shotFetches = 0;
  vi.stubEnv("CODEXHOST_DESKTOP_EXTENSIONS_STATS_URL", "off");
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const href = String(input);
    if (href === HOST_EXTENSION_CATALOG_URL || href === HOST_EXTENSION_CATALOG_MIRROR_URL) {
      return new Response(JSON.stringify(catalogPayload), {
        headers: { "content-type": "application/json" },
      });
    }
    if (href === shotUrl) {
      shotFetches += 1;
      return new Response(Uint8Array.from(png), { headers: { "content-type": "image/png" } });
    }
    throw new Error(`Unexpected fetch: ${href}`);
  });

  const manager = new HostExtensionManager(dataDir, () => undefined);
  cleanup.push(() => manager.close());

  await manager.catalog({ forceRefresh: true });
  const first = await handleHostExtensionRequest(manager, RPC.catalogScreenshot, {
    id: "preview-ext",
    index: 0,
  });
  expect(first).toEqual({
    result: { mimeType: "image/png", base64: png.toString("base64") },
  });
  const second = await handleHostExtensionRequest(manager, RPC.catalogScreenshot, {
    id: "preview-ext",
    index: 0,
  });
  expect(second).toEqual(first);
  expect(shotFetches).toBe(1);

  const outOfRange = await handleHostExtensionRequest(manager, RPC.catalogScreenshot, {
    id: "preview-ext",
    index: 1,
  });
  expect(outOfRange).toMatchObject({ error: { code: -32000 } });

  const unknownExt = await handleHostExtensionRequest(manager, RPC.catalogScreenshot, {
    id: "nonexistent-ext",
    index: 0,
  });
  expect(unknownExt).toMatchObject({ error: { code: -32000 } });

  const rejectedExtraUrl = await handleHostExtensionRequest(manager, RPC.catalogScreenshot, {
    id: "preview-ext",
    index: 0,
    url: "https://evil.example/ssrf.png",
  });
  expect(rejectedExtraUrl).toMatchObject({ error: { code: -32602 } });
});

it("tracks Host-owned updating/failed operation states, deduplicates concurrent updates, and persists shutdown interruptions across restart", async () => {
  const v1Manifest = {
    manifestVersion: 2,
    id: "op-state-ext",
    name: { en: "Op State Ext", "zh-CN": "状态测试插件" },
    description: { en: "Tracks update state", "zh-CN": "跟踪更新状态" },
    version: "1.0.0",
    page: { apiVersion: 1, entry: "page.mjs" },
  };
  const v2Manifest = { ...v1Manifest, version: "2.0.0" };
  const makeArchive = (manifestObj: object, body: string) =>
    makeZip([
      { name: "manifest.json", data: JSON.stringify(manifestObj) },
      { name: "page.mjs", data: body },
    ]);
  const v1Zip = makeArchive(v1Manifest, "export function mount() { return 'v1'; }");
  const v2Zip = makeArchive(v2Manifest, "export function mount() { return 'v2'; }");
  const v2Url = "https://github.com/owner/op-state-ext/releases/download/v2.0.0/op-state-ext.zip";
  const catalogPayload = {
    schemaVersion: 2,
    generatedAt: "2026-12-04T20:00:00.000Z",
    extensions: [
      {
        id: "op-state-ext",
        format: "codexhost",
        version: "2.0.0",
        name: v2Manifest.name,
        description: v2Manifest.description,
        author: "codexhost",
        repository: "https://github.com/owner/op-state-ext",
        targets: ["desktop", "web"],
        apis: { page: 1 },
        downloadUrl: v2Url,
        sha256: createHash("sha256").update(v2Zip).digest("hex"),
      },
    ],
  };

  let downloadMode: "fail" | "block-until-abort" | "succeed" = "fail";
  let zipGate = Promise.withResolvers<void>();
  let zipDownloads = 0;
  let zipStarted = Promise.withResolvers<void>();

  vi.stubEnv("CODEXHOST_DESKTOP_EXTENSIONS_STATS_URL", "off");
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const href = String(input);
    if (href === HOST_EXTENSION_CATALOG_URL || href === HOST_EXTENSION_CATALOG_MIRROR_URL) {
      return Response.json(catalogPayload);
    }
    if (href === v2Url) {
      zipDownloads += 1;
      zipStarted.resolve();
      if (downloadMode === "fail") {
        return new Response(null, { status: 404 });
      }
      if (downloadMode === "block-until-abort") {
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => reject(init?.signal?.reason ?? new Error("aborted"));
          if (init?.signal?.aborted) {
            onAbort();
            return;
          }
          init?.signal?.addEventListener("abort", onAbort, { once: true });
          void zipGate.promise.then(() => {
            init?.signal?.removeEventListener("abort", onAbort);
            resolve();
          });
        });
      } else {
        await zipGate.promise;
      }
      return new Response(Uint8Array.from(v2Zip));
    }
    throw new Error(`Unexpected fetch: ${href}`);
  });

  const installedV1 = await installHostExtension({
    dataDir,
    source: { type: "zip", zipBuffer: v1Zip },
  });
  const changes: number[] = [];
  const diagnostics: string[] = [];
  const manager = new HostExtensionManager(
    dataDir,
    (rev) => changes.push(rev),
    (msg) => diagnostics.push(msg),
  );
  cleanup.push(() => manager.close());

  // 1) Failed update records Host-owned failure state visible in list() and emits diagnostics.
  await expect(
    manager.update({
      id: "op-state-ext",
      expectedDigest: installedV1.digest,
      expectedActivationId: installedV1.activationId,
      expectedVersion: "2.0.0",
      source: { type: "catalog", id: "op-state-ext" },
    }),
  ).rejects.toThrow("HTTP 404");

  const afterFail = await manager.list();
  const failedItem = afterFail.extensions.find((item) => item.id === "op-state-ext");
  expect(failedItem).toMatchObject({
    state: "valid",
    operation: {
      state: "failed",
      targetVersion: "2.0.0",
      error: "Download returned HTTP 404",
    },
  });
  expect(
    diagnostics.some((line) => line.includes("Host extension update failed (op-state-ext")),
  ).toBe(true);
  expect(manager.activeOperationCount()).toBe(0);

  // 2) Shutdown mid-download aborts cleanly and persists interruptedByShutdown for the next Host.
  downloadMode = "block-until-abort";
  zipGate = Promise.withResolvers<void>();
  zipStarted = Promise.withResolvers<void>();
  const interruptedPromise = manager.update({
    id: "op-state-ext",
    expectedDigest: installedV1.digest,
    expectedActivationId: installedV1.activationId,
    expectedVersion: "2.0.0",
    source: { type: "catalog", id: "op-state-ext" },
  });
  await zipStarted.promise;
  expect(manager.activeOperationCount()).toBe(1);
  const duringUpdate = await manager.list();
  expect(duringUpdate.extensions.find((item) => item.id === "op-state-ext")).toMatchObject({
    state: "valid",
    operation: { state: "updating", targetVersion: "2.0.0" },
  });

  await manager.close();
  await expect(interruptedPromise).rejects.toThrow();

  // New Host instance hydrates the persisted shutdown-interruption status on startup.
  const restarted = new HostExtensionManager(
    dataDir,
    (rev) => changes.push(rev),
    (msg) => diagnostics.push(msg),
  );
  cleanup.push(() => restarted.close());
  const afterRestart = await restarted.list();
  expect(afterRestart.extensions.find((item) => item.id === "op-state-ext")).toMatchObject({
    state: "valid",
    manifest: expect.objectContaining({ version: "1.0.0" }),
    operation: {
      state: "failed",
      targetVersion: "2.0.0",
      interruptedByShutdown: true,
    },
  });

  // 3) Concurrent update clicks on the same extension deduplicate to 1 download and clear failure on success.
  downloadMode = "succeed";
  zipGate = Promise.withResolvers<void>();
  zipStarted = Promise.withResolvers<void>();
  const downloadsBeforeRetry = zipDownloads;
  const retryA = restarted.update({
    id: "op-state-ext",
    expectedDigest: installedV1.digest,
    expectedActivationId: installedV1.activationId,
    expectedVersion: "2.0.0",
    source: { type: "catalog", id: "op-state-ext" },
  });
  await zipStarted.promise;
  const retryB = restarted.update({
    id: "op-state-ext",
    expectedDigest: installedV1.digest,
    expectedActivationId: installedV1.activationId,
    expectedVersion: "2.0.0",
    source: { type: "catalog", id: "op-state-ext" },
  });
  zipGate.resolve();
  const [resA, resB] = await Promise.all([retryA, retryB]);
  expect(resA.manifest.version).toBe("2.0.0");
  expect(resB.activationId).toBe(resA.activationId);
  expect(zipDownloads - downloadsBeforeRetry).toBe(1);

  const afterSuccess = await restarted.list();
  const updatedItem = afterSuccess.extensions.find((item) => item.id === "op-state-ext");
  expect(updatedItem).toMatchObject({
    state: "valid",
    manifest: expect.objectContaining({ version: "2.0.0" }),
  });
  expect(updatedItem && updatedItem.state === "valid" ? updatedItem.operation : undefined).toBe(
    undefined,
  );
  expect(
    diagnostics.some((line) =>
      line.includes("Host extension update succeeded (op-state-ext): 1.0.0 -> 2.0.0"),
    ),
  ).toBe(true);
});

it("gates operation field for legacy list RPC, validates concurrent update params, truncates overlong errors, preserves non-semver status, and aborts commit on shutdown", async () => {
  const baseManifest = {
    manifestVersion: 2,
    id: "guard-ext",
    name: { en: "Guard Ext", "zh-CN": "保护测试插件" },
    description: { en: "Update guard checks", "zh-CN": "更新保护检查" },
    version: "1.0.0",
    page: { apiVersion: 1, entry: "page.mjs" },
  };
  const v1Zip = makeZip([
    { name: "manifest.json", data: JSON.stringify(baseManifest) },
    { name: "page.mjs", data: "export function mount() { return 'v1'; }" },
  ]);
  const v2Zip = makeZip([
    { name: "manifest.json", data: JSON.stringify({ ...baseManifest, version: "2.0.0" }) },
    { name: "page.mjs", data: "export function mount() { return 'v2'; }" },
  ]);
  const v2Url = "https://github.com/owner/guard-ext/releases/download/v2.0.0/guard-ext.zip";
  const catalogPayload = {
    schemaVersion: 2,
    generatedAt: "2026-12-04T21:00:00.000Z",
    extensions: [
      {
        id: "guard-ext",
        format: "codexhost",
        version: "2.0.0",
        name: baseManifest.name,
        description: baseManifest.description,
        author: "codexhost",
        repository: "https://github.com/owner/guard-ext",
        targets: ["desktop", "web"],
        apis: { page: 1 },
        downloadUrl: v2Url,
        sha256: createHash("sha256").update(v2Zip).digest("hex"),
      },
    ],
  };

  let zipStarted = Promise.withResolvers<void>();
  let zipGate = Promise.withResolvers<void>();
  vi.stubEnv("CODEXHOST_DESKTOP_EXTENSIONS_STATS_URL", "off");
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const href = String(input);
    if (href === HOST_EXTENSION_CATALOG_URL || href === HOST_EXTENSION_CATALOG_MIRROR_URL) {
      return Response.json(catalogPayload);
    }
    if (href === v2Url) {
      zipStarted.resolve();
      await zipGate.promise;
      return new Response(Uint8Array.from(v2Zip));
    }
    throw new Error(`Unexpected fetch: ${href}`);
  });

  const installedV1 = await installHostExtension({
    dataDir,
    source: { type: "zip", zipBuffer: v1Zip },
  });

  // 1) Non-semver persisted failed targetVersion ("nightly") must NOT be pruned when installed is "1.0.0".
  await saveHostExtensionUpdateStatuses(dataDir, (entries) => {
    entries["guard-ext"] = {
      state: "failed",
      targetVersion: "nightly",
      startedAt: "2026-12-04T20:00:00.000Z",
      updatedAt: "2026-12-04T20:00:05.000Z",
      error: "Download timed out",
    };
    return true;
  });

  const manager = new HostExtensionManager(dataDir, () => undefined);
  cleanup.push(() => manager.close());

  // 2) Legacy RPC list ({}) omits operation; new RPC list ({ includeOperations: true }) includes it.
  const legacyReply = await handleHostExtensionRequest(manager, RPC.list, {});
  expect("result" in legacyReply).toBe(true);
  if ("result" in legacyReply) {
    const ext = (
      legacyReply.result as { extensions: Array<Record<string, unknown>> }
    ).extensions.find((item) => item.id === "guard-ext");
    expect(ext).toBeDefined();
    expect("operation" in (ext ?? {})).toBe(false);
  }
  const modernReply = await handleHostExtensionRequest(manager, RPC.list, {
    includeOperations: true,
  });
  expect("result" in modernReply).toBe(true);
  if ("result" in modernReply) {
    const ext = (
      modernReply.result as { extensions: Array<Record<string, unknown>> }
    ).extensions.find((item) => item.id === "guard-ext");
    expect(ext?.operation).toMatchObject({ state: "failed", targetVersion: "nightly" });
  }

  // 3) Overlong (>512 char) InvalidHostExtensionManifest error is safely truncated, persisted, and keeps list RPC valid.
  const hugeUnknownKeys = Object.fromEntries(
    Array.from({ length: 40 }, (_, i) => [`unexpectedFieldName_${i}_${"x".repeat(20)}`, i]),
  );
  const brokenManifestZip = makeZip([
    {
      name: "manifest.json",
      data: JSON.stringify({
        manifestVersion: 2,
        id: "guard-ext",
        name: { en: "Guard", "zh-CN": "保护" },
        description: { en: "Desc", "zh-CN": "描述" },
        version: "1.5.0",
        ...hugeUnknownKeys,
      }),
    },
  ]);
  await expect(
    manager.update({
      id: "guard-ext",
      expectedDigest: installedV1.digest,
      expectedActivationId: installedV1.activationId,
      expectedVersion: "1.5.0",
      source: { type: "zip", base64: brokenManifestZip.toString("base64") },
    }),
  ).rejects.toThrow();
  const persistedAfterOverlong = await readHostExtensionUpdateStatuses(dataDir);
  expect(persistedAfterOverlong["guard-ext"]?.error.length).toBeGreaterThan(0);
  expect(persistedAfterOverlong["guard-ext"]?.error.length).toBeLessThanOrEqual(512);
  const listAfterOverlong = await handleHostExtensionRequest(manager, RPC.list, {
    includeOperations: true,
  });
  expect("result" in listAfterOverlong).toBe(true);

  // 4) Concurrent updates with mismatched expectedVersion/source/digest/activationId reject with conflict.
  const inflight = manager.update({
    id: "guard-ext",
    expectedDigest: installedV1.digest,
    expectedActivationId: installedV1.activationId,
    expectedVersion: "2.0.0",
    source: { type: "catalog", id: "guard-ext" },
  });
  await zipStarted.promise;
  await expect(
    manager.update({
      id: "guard-ext",
      expectedDigest: installedV1.digest,
      expectedActivationId: installedV1.activationId,
      expectedVersion: "3.0.0",
      source: { type: "catalog", id: "guard-ext" },
    }),
  ).rejects.toBeInstanceOf(HostExtensionInstallConflict);
  await expect(
    manager.update({
      id: "guard-ext",
      expectedDigest: "f".repeat(64),
      expectedActivationId: installedV1.activationId,
      expectedVersion: "2.0.0",
      source: { type: "catalog", id: "guard-ext" },
    }),
  ).rejects.toBeInstanceOf(HostExtensionInstallConflict);
  await expect(
    manager.update({
      id: "guard-ext",
      expectedDigest: installedV1.digest,
      expectedActivationId: "different-activation-id",
      expectedVersion: "2.0.0",
      source: { type: "catalog", id: "guard-ext" },
    }),
  ).rejects.toBeInstanceOf(HostExtensionInstallConflict);
  await expect(
    manager.update({
      id: "guard-ext",
      expectedDigest: installedV1.digest,
      expectedActivationId: installedV1.activationId,
      expectedVersion: "2.0.0",
      source: { type: "zip", base64: v2Zip.toString("base64") },
    }),
  ).rejects.toBeInstanceOf(HostExtensionInstallConflict);
  zipGate.resolve();
  await expect(inflight).resolves.toMatchObject({ manifest: { version: "2.0.0" } });
  await manager.close();

  // 5) Shutdown while stopping old backend must abort before switching active pointer and persist interruptedByShutdown.
  const disposingFlag = path.join(root, "backend-disposing.flag");
  const releaseFlag = path.join(root, "backend-release.flag");
  const slowStopWorker = `
    import { existsSync, writeFileSync } from "node:fs";
    export default {
      activate() {
        return async () => {
          writeFileSync(${JSON.stringify(disposingFlag)}, "1");
          const deadline = Date.now() + 3000;
          while (!existsSync(${JSON.stringify(releaseFlag)}) && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 15));
          }
        };
      },
    };
  `;
  const backendV1Zip = makeZip([
    {
      name: "manifest.json",
      data: JSON.stringify({
        manifestVersion: 2,
        id: "shutdown-race-ext",
        name: { en: "Shutdown Race", "zh-CN": "关机竞态" },
        description: { en: "Tests shutdown race", "zh-CN": "测试关机竞态" },
        version: "1.0.0",
        backend: { apiVersion: 1, entry: "worker.mjs" },
      }),
    },
    { name: "worker.mjs", data: slowStopWorker },
  ]);
  const backendV2Zip = makeZip([
    {
      name: "manifest.json",
      data: JSON.stringify({
        manifestVersion: 2,
        id: "shutdown-race-ext",
        name: { en: "Shutdown Race", "zh-CN": "关机竞态" },
        description: { en: "Tests shutdown race", "zh-CN": "测试关机竞态" },
        version: "2.0.0",
        backend: { apiVersion: 1, entry: "worker.mjs" },
      }),
    },
    { name: "worker.mjs", data: "export default { activate() {} };" },
  ]);

  const raceManager = new HostExtensionManager(dataDir, () => undefined);
  cleanup.push(() => raceManager.close());
  const backendInstalled = await raceManager.install({
    source: { type: "zip", base64: backendV1Zip.toString("base64") },
  });
  expect(backendInstalled.manifest.version).toBe("1.0.0");

  const updateDuringClose = raceManager.update({
    id: "shutdown-race-ext",
    expectedDigest: backendInstalled.digest,
    expectedActivationId: backendInstalled.activationId,
    expectedVersion: "2.0.0",
    source: { type: "zip", base64: backendV2Zip.toString("base64") },
  });
  await vi.waitFor(async () => {
    expect(await readFile(disposingFlag, "utf8")).toBe("1");
  });
  const closing = raceManager.close();
  await writeFile(releaseFlag, "go");
  await closing;
  await expect(updateDuringClose).rejects.toThrow();

  // Active pointer on disk must remain v1.0.0, and recovery record must survive restart.
  const onDisk = await readHostExtension({ dataDir, id: "shutdown-race-ext" });
  expect(onDisk?.manifest.version).toBe("1.0.0");
  const persistedRace = await readHostExtensionUpdateStatuses(dataDir);
  expect(persistedRace["shutdown-race-ext"]).toMatchObject({
    state: "failed",
    targetVersion: "2.0.0",
    interruptedByShutdown: true,
  });
});

it("caches discovery across repeated list and snapshot calls while detecting disk tampering", async () => {
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  const installed = await installHostExtension({
    dataDir,
    source: await source(
      "sample",
      {
        version: "1.0.0",
        backend: { apiVersion: 1, entry: "worker.mjs" },
        page: { apiVersion: 1, entry: "page.mjs" },
        icon: "icon.png",
        screenshots: ["shot.png"],
      },
      {
        "worker.mjs": backend("1.0.0"),
        "page.mjs": "export function mount() {}",
        "icon.png": png,
        "shot.png": png,
      },
    ),
  });
  await updateHostExtensionConfiguration(dataDir, { action: "enable", id: "sample" });

  const manager = new HostExtensionManager(dataDir, () => undefined);
  cleanup.push(() => manager.close());
  await manager.start();

  // Repeated snapshot() and list() calls return accurate metadata/icons.
  const snap1 = await manager.snapshot();
  const snap2 = await manager.snapshot();
  expect(snap1).toEqual(snap2);
  expect(snap1.extensions).toMatchObject([
    {
      id: "sample",
      activationId: installed.activationId,
      digest: installed.digest,
      settingsRevision: 0,
    },
  ]);

  const list1 = await manager.list();
  const list2 = await manager.list();
  expect(list1).toEqual(list2);
  expect(list1.extensions).toMatchObject([
    {
      id: "sample",
      state: "valid",
      enabled: true,
      backendState: "running",
      iconDataUrl: `data:image/png;base64,${png.toString("base64")}`,
    },
  ]);
  const listedEntry = list1.extensions[0];
  expect(
    listedEntry?.state === "valid" ? listedEntry.screenshotDataUrls : undefined,
  ).toBeUndefined();

  // Settings updates are still reflected immediately on cached snapshot().
  await manager.settingsSet({
    id: "sample",
    activationId: installed.activationId,
    expectedSettingsRevision: 0,
    values: { theme: "dark" },
  });
  expect((await manager.snapshot()).extensions[0]).toMatchObject({ settingsRevision: 1 });

  // Disk tampering inside the generation directory invalidates the stat cache immediately.
  await writeFile(path.join(installed.directory, "page.mjs"), "tampered content");
  const afterTamperList = await manager.list();
  expect(afterTamperList.extensions).toMatchObject([
    {
      id: "sample",
      state: "invalid",
      error: expect.stringContaining("digest mismatch"),
    },
  ]);
  expect((await manager.snapshot()).extensions).toEqual([]);
});

it("runs backend invoke concurrently without blocking on slow downloads and serializes behind lifecycle mutations", async () => {
  const slowWorker = `
export async function activate(ctx) {
  const pid = process.pid;
  ctx.handle('probe', async () => ({ pid }));
  return () => new Promise((resolve) => setTimeout(resolve, 60));
}`;
  const installed = await installHostExtension({
    dataDir,
    source: await source(
      "sample",
      {
        version: "1.0.0",
        backend: { apiVersion: 1, entry: "worker.mjs" },
      },
      { "worker.mjs": slowWorker },
    ),
  });
  await updateHostExtensionConfiguration(dataDir, { action: "enable", id: "sample" });

  const slowZip = makeZip([
    {
      name: "pkg/manifest.json",
      data: JSON.stringify({
        manifestVersion: 2,
        id: "slow-ext",
        version: "1.0.0",
        name: { en: "Slow", "zh-CN": "慢" },
        description: { en: "Slow", "zh-CN": "慢" },
        page: { apiVersion: 1, entry: "page.mjs" },
      }),
    },
    { name: "pkg/page.mjs", data: "export function mount() {}" },
  ]);
  const slowUrl = "https://github.com/BytePioneer-AI/slow-ext/releases/download/v1.0.0/slow.zip";
  const slowStarted = Promise.withResolvers<undefined>();
  const releaseSlow = Promise.withResolvers<undefined>();

  vi.stubEnv("CODEXHOST_DESKTOP_EXTENSIONS_STATS_URL", "off");
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const href = String(input);
    if (href === HOST_EXTENSION_CATALOG_URL || href === HOST_EXTENSION_CATALOG_MIRROR_URL) {
      return Response.json({
        schemaVersion: 2,
        generatedAt: "2026-12-01T00:00:00.000Z",
        extensions: [
          {
            id: "slow-ext",
            version: "1.0.0",
            format: "codexhost",
            targets: ["desktop", "web"],
            apis: { page: 1 },
            name: { en: "Slow", "zh-CN": "慢" },
            description: { en: "Slow", "zh-CN": "慢" },
            author: "BytePioneer-AI",
            repository: "https://github.com/BytePioneer-AI/slow-ext",
            downloadUrl: slowUrl,
            sha256: createHash("sha256").update(slowZip).digest("hex"),
          },
        ],
      });
    }
    if (href === slowUrl) {
      slowStarted.resolve(undefined);
      await new Promise<void>((resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(init.signal?.reason ?? new Error("aborted")),
          { once: true },
        );
        void releaseSlow.promise.then(() => resolve());
      });
      return new Response(Uint8Array.from(slowZip));
    }
    throw new Error(`Unexpected fetch: ${href}`);
  });

  const manager = new HostExtensionManager(dataDir, () => undefined);
  cleanup.push(() => manager.close());
  await manager.start();

  const slowInstall = manager.install({ source: { type: "catalog", id: "slow-ext" } });
  await slowStarted.promise;

  // Concurrent invoke(), snapshot(), and list() calls all complete while slow-ext download is held.
  const [snap, list, ...invokes] = await Promise.all([
    manager.snapshot(),
    manager.list(),
    ...Array.from({ length: 10 }, (_, idx) =>
      manager.invoke({
        id: "sample",
        ...(idx % 2 === 0 ? { activationId: installed.activationId } : {}),
        method: "probe",
      }),
    ),
  ]);
  expect(snap.extensions).toHaveLength(1);
  expect(list.extensions).toHaveLength(1);
  const pids = new Set(invokes.map((entry) => (entry as { pid: number }).pid));
  expect(pids.size).toBe(1);

  releaseSlow.resolve(undefined);
  await slowInstall;

  // Lifecycle mutation (disable) blocks fast-path invoke so concurrent invoke sees inactive state.
  const currentRevision = (await manager.list()).configuration.revision;
  const disabling = manager.select({
    action: "disable",
    id: "sample",
    expectedRevision: currentRevision,
  });
  const invokeDuringDisable = manager.invoke({
    id: "sample",
    activationId: installed.activationId,
    method: "probe",
  });
  const [disableResult, invokeResult] = await Promise.allSettled([disabling, invokeDuringDisable]);
  expect(disableResult).toMatchObject({
    status: "fulfilled",
    value: { state: "saved", configuration: { enabled: ["slow-ext"] } },
  });
  expect(invokeResult).toMatchObject({
    status: "rejected",
    reason: expect.objectContaining({ message: "Extension backend is not active" }),
  });
});
