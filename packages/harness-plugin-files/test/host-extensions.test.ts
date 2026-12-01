import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type * as Undici from "undici";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  DESKTOP_EXTENSION_SCREENSHOT_MAX_BYTES,
  HOST_EXTENSION_CATALOG_MIRROR_URL,
  HOST_EXTENSION_CATALOG_URL,
  hostExtensionsListResultSchema,
} from "@codexhost/shared-contracts";
import { makeZip } from "../../../tests/fixtures/desktop-extension-zip.js";
import {
  DEFAULT_HOST_EXTENSION_STATS_URL,
  discoverHostExtensions,
  ExtensionDownloadError,
  fetchCachedCatalogIcon,
  fetchCachedCatalogScreenshot,
  fetchHostExtensionCatalog,
  HostExtensionInstallConflict,
  HostExtensionRevisionConflict,
  HostExtensionSettingsRevisionConflict,
  hostExtensionDataRoot,
  hostExtensionsRoot,
  installHostExtension,
  markDefaultHostExtensionSeeded,
  prepareHostExtension,
  readHostExtension,
  readHostExtensionAsset,
  readHostExtensionBackend,
  readHostExtensionConfiguration,
  readHostExtensionSettings,
  readSeededDefaultHostExtensions,
  reportHostExtensionInstall,
  resolveHostExtensionStatsUrl,
  rollbackHostExtension,
  uninstallHostExtension,
  updateHostExtensionConfiguration,
  writeHostExtensionSettings,
} from "../src/index.js";

vi.mock("undici", async (importOriginal) => ({
  ...(await importOriginal<typeof Undici>()),
  fetch: (url: URL, init: RequestInit) => globalThis.fetch(url.href, init),
}));

const label = { en: "Fixture", "zh-CN": "测试" };
const desktop = { apiVersion: 1, script: "desktop.js" };
const page = { apiVersion: 1, entry: "page.mjs", style: "page.css" };
const widget = { apiVersion: 1, entry: "widget/index.mjs", style: "widget/style.css" };
const backend = { apiVersion: 1, entry: "assets/backend.mjs" };
const slots = ["appearance.theme"];
const png = Buffer.from("89504e470d0a1a0a", "hex");
const publicImageDns = async () => [{ address: "93.184.216.34" }];
const script = "throw new Error('the installer must not execute this');";
const settingsSchema = [
  { type: "boolean", key: "compact", label, default: false },
  { type: "range", key: "size", label, min: 0, max: 10 },
];
const manifest = (id: string, fields: object) => ({
  id,
  manifestVersion: 2,
  version: "1",
  name: label,
  description: label,
  ...fields,
});
const archive = (data: object, files: Record<string, string | Buffer>) =>
  makeZip([
    { name: "release/manifest.json", data: JSON.stringify(data) },
    ...Object.entries(files).map(([name, data]) => ({ name: `release/${name}`, data })),
  ]);
const zipSource = (data: object, files: Record<string, string | Buffer>) => ({
  type: "zip" as const,
  zipBuffer: archive(data, files),
});

import { downloadExtensionBytes, ExtensionHttpError } from "../src/desktop-extension-download.js";
import { readExtensionZip } from "../src/extension-zip.js";

it("rejects invalid ZIP entries even outside the selected subtree", async () => {
  for (const extras of [
    [{ name: "release/../escape" }],
    [{ name: "release/link", mode: 0xa000 }],
    [{ name: "release/Other/one" }, { name: "release/other/two" }],
    [{ name: "release/oversized", data: Buffer.alloc(17 * 1024 * 1024), deflate: true }],
  ]) {
    await expect(
      readExtensionZip(
        makeZip([{ name: "release/pkg/manifest.json" }, ...extras]),
        "pkg",
        16 * 1024 * 1024,
      ),
    ).rejects.toThrow();
  }
});

let dataDir: string;
beforeEach(async () => {
  vi.stubEnv("NODE_USE_ENV_PROXY", "0");
  dataDir = await mkdtemp(path.join(tmpdir(), "host-extension-files-"));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(dataDir, { force: true, recursive: true });
});

it("discovers all capabilities, isolates corruption, and applies slots only to enabled Desktop entries", async () => {
  const fixtures = [
    [
      manifest("frontend", { web: { apiVersion: 1, style: "web.css" }, slots }),
      { "web.css": "body {}" },
    ],
    [manifest("backend", { backend, slots }), { [backend.entry]: script }],
    [
      manifest("page", { page, slots, icon: "icon.png", screenshots: ["assets/shot.png"] }),
      { [page.entry]: script, [page.style]: "body {}", "icon.png": png, "assets/shot.png": png },
    ],
    [
      {
        manifestVersion: 1,
        desktopApi: 1,
        id: "legacy",
        name: "Legacy",
        version: "1",
        desktop: { script: desktop.script },
        slots,
      },
      { [desktop.script]: script },
    ],
    [
      manifest("both", { desktop, backend, slots }),
      { [desktop.script]: script, [backend.entry]: script },
    ],
    [manifest("damaged", { page }), { [page.entry]: script, [page.style]: "body{}" }],
  ] as const;
  const installed = new Map();
  for (const [input, files] of fixtures)
    installed.set(
      input.id,
      await installHostExtension({ dataDir, source: zipSource(input, files) }),
    );
  const configured = ["frontend", "backend", "page", "legacy", "both"];
  for (const [expectedRevision, id] of configured.entries())
    await updateHostExtensionConfiguration(dataDir, { id, action: "enable", expectedRevision });
  await writeFile(
    path.join(installed.get("damaged").directory, page.entry),
    "not the installed script",
  );
  const { installations, ...list } = await discoverHostExtensions(dataDir);
  expect(hostExtensionsListResultSchema.parse({ ...list, revision: 1 })).toBeTruthy();
  expect(installations.map(({ id }) => id)).toEqual([
    "backend",
    "both",
    "frontend",
    "legacy",
    "page",
  ]);
  expect(list.extensions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: "damaged",
        state: "invalid",
        error: expect.stringContaining("digest mismatch"),
      }),
      expect.objectContaining({ id: "both", desktopConflictWith: "legacy", enabled: true }),
      expect.objectContaining({
        id: "page",
        iconDataUrl: `data:image/png;base64,${png.toString("base64")}`,
        screenshotDataUrls: [`data:image/png;base64,${png.toString("base64")}`],
      }),
      expect.objectContaining({
        id: "legacy",
        manifest: expect.objectContaining({ manifestVersion: 2, desktop }),
      }),
    ]),
  );
  expect(
    list.extensions.filter((entry) => "desktopConflictWith" in entry).map(({ id }) => id),
  ).toEqual(["both"]);
  expect(await readHostExtensionBackend({ dataDir, id: "backend" })).toMatchObject({
    scriptPath: path.join(installed.get("backend").directory, backend.entry),
  });
});

it("publishes only on commit and rolls back to a verified generation with a new activation", async () => {
  const location = { dataDir, id: "sample" };
  const bundle = (version: string, entry = script) =>
    zipSource(manifest(location.id, { page, version }), {
      [page.entry]: entry,
      [page.style]: "body{}",
    });
  const first = await installHostExtension({ dataDir, source: bundle("1") });
  const second = await prepareHostExtension({ dataDir, source: bundle("2") });
  expect(await readHostExtension(location)).toMatchObject({
    digest: first.digest,
    activationId: first.activationId,
  });
  await expect(second.commit({ expectedDigest: null })).rejects.toBeInstanceOf(
    HostExtensionInstallConflict,
  );
  await expect(
    installHostExtension({
      dataDir,
      expectedDigest: first.digest,
      source: zipSource(manifest("sample", { page }), {}),
    }),
  ).rejects.toThrow("Missing required");
  expect(await readHostExtension(location)).toMatchObject({ digest: first.digest });
  const next = await installHostExtension({
    dataDir,
    expectedDigest: first.digest,
    expectedActivationId: first.activationId,
    source: bundle("2"),
  });
  expect(next).toMatchObject({ replaced: true, manifest: { version: "2" } });
  expect(next.generation).not.toBe(first.generation);
  await expect(
    readHostExtensionAsset({ ...location, path: page.entry, activationId: first.activationId }),
  ).rejects.toBeInstanceOf(HostExtensionInstallConflict);
  const restored = await rollbackHostExtension({
    ...location,
    previous: first,
    expectedActivationId: next.activationId,
  });
  expect(restored).toMatchObject({ digest: first.digest, generation: first.generation });
  expect(restored.activationId).not.toBe(first.activationId);
  await expect(
    rollbackHostExtension({ ...location, previous: next, expectedActivationId: next.activationId }),
  ).rejects.toBeInstanceOf(HostExtensionInstallConflict);
  await writeFile(path.join(next.directory, page.entry), "tampered");
  await expect(
    rollbackHostExtension({
      ...location,
      previous: next,
      expectedActivationId: restored.activationId,
    }),
  ).rejects.toThrow("digest mismatch");
  expect(await readHostExtension(location)).toMatchObject({ activationId: restored.activationId });
});

it("reads indexed frontend modules, styles and static assets; rejects traversal, private and tampered files", async () => {
  const location = { dataDir, id: "sample" };
  const source = zipSource(manifest(location.id, { backend, page, widget }), {
    [backend.entry]: script,
    [page.entry]: script,
    [page.style]: "body {}",
    [widget.entry]: 'import "../shared/timer.mjs";',
    [widget.style]: ".timer {}",
    "assets/panel.json": "{}",
    "shared/timer.mjs": script,
    "outside.json": "{}",
  });
  const current = await installHostExtension({ dataDir, source });
  const get = (resource: string) =>
    readHostExtensionAsset({
      ...location,
      path: resource,
      digest: current.digest,
      activationId: current.activationId,
    });
  expect(await get(page.entry)).toEqual({
    digest: current.digest,
    mimeType: "text/javascript",
    base64: Buffer.from(script).toString("base64"),
  });
  expect(await get("assets/panel.json")).toMatchObject({ mimeType: "application/json" });
  expect(await get(widget.entry)).toMatchObject({ mimeType: "text/javascript" });
  expect(await get(widget.style)).toMatchObject({ mimeType: "text/css" });
  expect(await get("shared/timer.mjs")).toMatchObject({ mimeType: "text/javascript" });
  await writeFile(path.join(current.directory, widget.style), ".tampered {}");
  await expect(get(widget.style)).rejects.toThrow("digest mismatch");
  for (const resource of [
    backend.entry,
    "assets/BACKEND.mjs",
    "shared/missing.mjs",
    "outside.json",
    "manifest.json",
    "assets/../page.mjs",
    "./page.mjs",
  ])
    await expect(get(resource)).rejects.toThrow();
  await rm(path.join(current.directory, "assets/panel.json"));
  await symlink(
    path.join(current.directory, "outside.json"),
    path.join(current.directory, "assets/panel.json"),
  );
  await expect(get("assets/panel.json")).rejects.toThrow("Unsafe file");
});

it.each([widget.entry, widget.style])(
  "requires declared widget resource %s in the ZIP",
  async (missing) => {
    const files =
      missing === widget.entry ? { [widget.style]: ".timer {}" } : { [widget.entry]: script };
    await expect(
      installHostExtension({
        dataDir,
        source: zipSource(manifest("widget", { widget }), files),
      }),
    ).rejects.toThrow(`Missing required extension file: ${missing}`);
  },
);

it("guards local ZIPs and directory copies, rejects unsafe archive content and never publishes invalid packages", async () => {
  const source = zipSource(manifest("sample", { page }), {
    [page.entry]: script,
    [page.style]: "body {}",
  });
  const upload = path.join(dataDir, "upload");
  await mkdir(upload);
  const localZipPath = path.join(upload, "sample.zip");
  await writeFile(localZipPath, source.zipBuffer);
  const input = { type: "zip" as const, localZipPath };
  await expect(prepareHostExtension({ dataDir, source: input })).rejects.toThrow("controlled");
  await expect(
    prepareHostExtension({ dataDir, source: input, localZipRoot: path.join(dataDir, "another") }),
  ).rejects.toThrow();
  expect(
    await installHostExtension({ dataDir, source: input, localZipRoot: upload }),
  ).toMatchObject({ source: { type: "zip" } });
  const localDir = path.join(dataDir, "loose");
  await mkdir(localDir);
  await writeFile(
    path.join(localDir, "manifest.json"),
    JSON.stringify(manifest("loose", { desktop })),
  );
  await writeFile(path.join(localDir, desktop.script), script);
  await symlink(upload, path.join(localDir, "link"), "junction");
  await expect(
    prepareHostExtension({ dataDir, source: { type: "localDir", localDir } }),
  ).rejects.toThrow("Symlink");
  await rm(path.join(localDir, "link"));
  expect(
    await installHostExtension({ dataDir, source: { type: "localDir", localDir } }),
  ).toMatchObject({ id: "loose" });
  for (const extra of [
    { name: "../escape" },
    { name: "release/link", mode: 0xa000 },
    { name: "release/unsafe.exe" },
    { name: "release/big.js", data: Buffer.alloc(2 * 1024 * 1024 + 1) },
  ]) {
    const zipBuffer = makeZip([
      { name: "release/manifest.json", data: JSON.stringify(manifest("rejected", { desktop })) },
      { name: "release/desktop.js", data: script },
      extra,
    ]);
    await expect(
      prepareHostExtension({ dataDir, source: { type: "zip", zipBuffer } }),
    ).rejects.toThrow();
  }
  expect(await readHostExtension({ dataDir, id: "rejected" })).toBeUndefined();
});

it("serializes revision checks and preserves validated shared settings until explicit data removal", async () => {
  const location = { dataDir, id: "sample" };
  const source = zipSource(manifest(location.id, { backend, settingsSchema }), {
    [backend.entry]: script,
  });
  const installed = await installHostExtension({ dataDir, source });
  const write = (expectedSettingsRevision: number, values: Record<string, number | boolean>) =>
    writeHostExtensionSettings({
      ...location,
      activationId: installed.activationId,
      expectedSettingsRevision,
      values,
    });
  expect(await readHostExtensionSettings(location)).toEqual({
    settingsRevision: 0,
    values: { compact: false },
  });
  const selection = await Promise.allSettled([
    updateHostExtensionConfiguration(dataDir, {
      action: "enable",
      id: location.id,
      expectedRevision: 0,
    }),
    updateHostExtensionConfiguration(dataDir, { action: "disableAll", expectedRevision: 0 }),
  ]);
  expect(selection.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(selection).toContainEqual({
    status: "rejected",
    reason: expect.any(HostExtensionRevisionConflict),
  });
  expect(await readHostExtensionConfiguration(dataDir)).toMatchObject({ revision: 1 });
  expect(
    JSON.parse(await readFile(path.join(hostExtensionsRoot(dataDir), "enabled.json"), "utf8")),
  ).toMatchObject({ revision: 1 });
  await expect(write(0, { size: 11 })).rejects.toThrow("Invalid value");
  const settings = await Promise.allSettled([write(0, { size: 5 }), write(0, { size: 5 })]);
  expect(settings.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(settings).toContainEqual({
    status: "rejected",
    reason: expect.any(HostExtensionSettingsRevisionConflict),
  });
  const saved = { settingsRevision: 1, values: { compact: false, size: 5 } };
  expect(await readHostExtensionSettings(location)).toEqual(saved);
  expect(
    JSON.parse(
      await readFile(
        path.join(hostExtensionDataRoot(dataDir), location.id, "settings.json"),
        "utf8",
      ),
    ),
  ).toMatchObject({ settingsRevision: 1 });
  expect(await uninstallHostExtension(location)).toBe(true);
  expect((await readHostExtensionSettings(location)).values).toEqual({ size: 5 });
  expect((await readHostExtensionConfiguration(dataDir)).enabled).toEqual([]);
  const reinstalled = await installHostExtension({ dataDir, source });
  expect(await readHostExtensionSettings(location)).toEqual(saved);
  const upgraded = await installHostExtension({
    dataDir,
    expectedDigest: reinstalled.digest,
    source: zipSource(
      manifest(location.id, { version: "2", backend, settingsSchema: [settingsSchema[0]] }),
      { [backend.entry]: script },
    ),
  });
  expect(await readHostExtensionSettings(location)).toEqual({
    settingsRevision: 1,
    values: { compact: false },
  });
  await rollbackHostExtension({
    ...location,
    previous: reinstalled,
    expectedActivationId: upgraded.activationId,
  });
  expect(await readHostExtensionSettings(location)).toEqual(saved);
  expect(await uninstallHostExtension({ ...location, removeData: true })).toBe(true);
  expect(await readHostExtensionSettings(location)).toEqual({ settingsRevision: 0, values: {} });
});

it("races validated catalog mirrors, caches only successful results, and installs checksum-pinned releases", async () => {
  const zip = archive(manifest("sample", { backend }), { [backend.entry]: script });
  const url = "https://github.com/owner/repo/releases/download/v1/sample.zip";
  const catalog = {
    schemaVersion: 2,
    generatedAt: "today",
    extensions: [
      {
        id: "sample",
        version: "1",
        format: "codexhost",
        targets: ["desktop", "web"],
        apis: { backend: 1 },
        name: label,
        description: label,
        author: "Fixture",
        repository: "https://github.com/owner/repo",
        downloadUrl: url,
        sha256: createHash("sha256").update(zip).digest("hex"),
      },
    ],
  };
  let rawIsValid = false;
  const fetch = vi.fn(async (request: string) => {
    if (request === HOST_EXTENSION_CATALOG_URL)
      return rawIsValid ? Response.json(catalog) : Response.json({ schemaVersion: 1 });
    if (request === HOST_EXTENSION_CATALOG_MIRROR_URL) return Response.json(catalog);
    if (request === "https://api.github.com/repos/owner/repo/releases/tags/v1")
      return Response.json({ assets: [{ name: "sample.zip", browser_download_url: url }] });
    if (request === url || request === "https://api.github.com/repos/owner/repo/zipball/main")
      return new Response(Uint8Array.from(zip));
    throw new Error(`Unexpected URL ${request}`);
  });
  vi.stubGlobal("fetch", fetch);
  expect(await fetchHostExtensionCatalog({ forceRefresh: true })).toMatchObject({
    cached: false,
    catalogUrl: HOST_EXTENSION_CATALOG_MIRROR_URL,
  });
  expect(await fetchHostExtensionCatalog()).toMatchObject({
    cached: true,
    catalogUrl: HOST_EXTENSION_CATALOG_MIRROR_URL,
  });
  rawIsValid = true;
  expect(await fetchHostExtensionCatalog({ forceRefresh: true })).toMatchObject({
    cached: false,
    catalogUrl: HOST_EXTENSION_CATALOG_URL,
  });
  const installed = await installHostExtension({
    dataDir,
    source: { type: "catalog", id: "sample" },
  });
  expect(installed).toMatchObject({ source: { type: "catalog", id: "sample" } });
  const release = await prepareHostExtension({
    dataDir,
    source: { type: "github", repository: "owner/repo", tag: "v1", asset: "sample.zip" },
  });
  const zipball = await prepareHostExtension({
    dataDir,
    source: { type: "github", repository: "owner/repo", ref: "main" },
  });
  expect(release.digest).toBe(installed.digest);
  expect(zipball.digest).toBe(installed.digest);
  await release.dispose();
  await zipball.dispose();
  await expect(
    prepareHostExtension({
      dataDir,
      source: { type: "zip", zipBuffer: zip },
      expected: { id: "sample", sha256: "0".repeat(64) },
    }),
  ).rejects.toThrow("SHA-256 mismatch");
});

it("overlays live download counts from the stats worker onto catalog entries", async () => {
  const catalog = {
    schemaVersion: 2,
    generatedAt: "2026-11-24T00:00:00.000Z",
    extensions: [
      {
        id: "focus-pomodoro",
        version: "1.3.0",
        format: "codexhost",
        targets: ["desktop", "web"],
        apis: { page: 1 },
        name: label,
        description: label,
        author: "codexhost",
        repository: "https://github.com/BytePioneer-AI/focus-pomodoro",
        downloadUrl:
          "https://github.com/BytePioneer-AI/focus-pomodoro/releases/download/v1.3.0/focus-pomodoro.zip",
        sha256: "a".repeat(64),
      },
      {
        id: "sidebar-thread-tree",
        version: "0.1.5",
        format: "codexhost",
        targets: ["desktop"],
        apis: { desktop: 1 },
        name: label,
        description: label,
        author: "sduhantao-maker",
        repository: "https://github.com/sduhantao-maker/codexhost-sidebar-thread-tree",
        downloads: 45,
        downloadUrl:
          "https://github.com/sduhantao-maker/codexhost-sidebar-thread-tree/releases/download/v0.1.5/sidebar-thread-tree.zip",
        sha256: "b".repeat(64),
      },
    ],
  };

  let statsAvailable = true;
  vi.stubEnv("CODEXHOST_DESKTOP_EXTENSIONS_STATS_URL", "https://stats.example/counter/");
  vi.stubGlobal("fetch", async (request: string) => {
    if (request === HOST_EXTENSION_CATALOG_URL || request === HOST_EXTENSION_CATALOG_MIRROR_URL)
      return Response.json(catalog);
    if (request === "https://stats.example/counter/stats.json") {
      if (!statsAvailable) return new Response(null, { status: 503 });
      return Response.json({
        generatedAt: "2026-11-24T02:53:49.535Z",
        downloads: { "focus-pomodoro": 466, "sidebar-thread-tree": 578 },
      });
    }
    throw new Error(`Unexpected URL ${request}`);
  });

  const live = await fetchHostExtensionCatalog({ forceRefresh: true });
  expect(live.extensions.map(({ id, downloads }) => ({ id, downloads }))).toEqual([
    { id: "focus-pomodoro", downloads: 466 },
    { id: "sidebar-thread-tree", downloads: 578 },
  ]);

  statsAvailable = false;
  const fallback = await fetchHostExtensionCatalog({ forceRefresh: true });
  expect(fallback.extensions.map(({ id, downloads }) => ({ id, downloads }))).toEqual([
    { id: "focus-pomodoro", downloads: undefined },
    { id: "sidebar-thread-tree", downloads: 45 },
  ]);
});

it("resolves extension stats URL overrides and reports catalog installs best-effort", async () => {
  expect(resolveHostExtensionStatsUrl({})).toBe(DEFAULT_HOST_EXTENSION_STATS_URL);
  expect(resolveHostExtensionStatsUrl({ CODEXHOST_DESKTOP_EXTENSIONS_STATS_URL: "off" })).toBe(
    undefined,
  );
  expect(resolveHostExtensionStatsUrl({ CODEXHOST_DESKTOP_EXTENSIONS_STATS_URL: "" })).toBe(
    undefined,
  );
  expect(
    resolveHostExtensionStatsUrl({
      CODEXHOST_DESKTOP_EXTENSIONS_CATALOG_URL: "https://custom.example/catalog.json",
    }),
  ).toBe(undefined);
  expect(
    resolveHostExtensionStatsUrl({
      CODEXHOST_DESKTOP_EXTENSIONS_STATS_URL: "https://stats.example/counter/",
    }),
  ).toBe("https://stats.example/counter/");

  const calls: Array<{ url: string; method: string | undefined }> = [];
  vi.stubGlobal("fetch", async (url: URL, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method });
    throw new Error("network unavailable");
  });

  await expect(
    reportHostExtensionInstall("focus-pomodoro", "https://stats.example/counter/"),
  ).resolves.toBeUndefined();
  await reportHostExtensionInstall("../invalid", "https://stats.example/counter/");
  await reportHostExtensionInstall("focus-pomodoro", undefined);

  expect(calls).toEqual([
    { url: "https://stats.example/counter/install/focus-pomodoro", method: "POST" },
  ]);
});

it("retries transient download errors and falls back to cached catalog during forceRefresh updates", async () => {
  const zip = archive(manifest("resilient", { page, version: "1.0.0" }), {
    [page.entry]: script,
    [page.style]: "body {}",
  });
  const downloadUrl = "https://github.com/owner/resilient/releases/download/v1.0.0/resilient.zip";
  const catalog = {
    schemaVersion: 2,
    generatedAt: "2026-11-25T10:00:00.000Z",
    extensions: [
      {
        id: "resilient",
        version: "1.0.0",
        format: "codexhost",
        targets: ["desktop", "web"],
        apis: { page: 1 },
        name: label,
        description: label,
        author: "Fixture",
        repository: "https://github.com/owner/resilient",
        downloadUrl,
        sha256: createHash("sha256").update(zip).digest("hex"),
      },
    ],
  };

  let downloadAttempts = 0;
  let missingAttempts = 0;
  let malformedRedirectAttempts = 0;
  let catalogAttempts = 0;
  let catalogOffline = false;
  vi.stubGlobal("fetch", async (request: string) => {
    if (request === HOST_EXTENSION_CATALOG_URL || request === HOST_EXTENSION_CATALOG_MIRROR_URL) {
      catalogAttempts += 1;
      if (catalogOffline) throw new TypeError("fetch failed");
      return Response.json(catalog);
    }
    if (request === downloadUrl) {
      downloadAttempts += 1;
      if (downloadAttempts === 1) return new Response(null, { status: 503 });
      if (downloadAttempts === 2) throw new TypeError("socket hang up");
      return new Response(Uint8Array.from(zip));
    }
    if (request === "https://github.com/owner/missing.zip") {
      missingAttempts += 1;
      return new Response(null, { status: 404 });
    }
    if (request === "https://github.com/owner/bad-redirect.zip") {
      malformedRedirectAttempts += 1;
      return new Response(null, {
        status: 302,
        headers: { location: "http://[invalid-host" },
      });
    }
    throw new Error(`Unexpected URL ${request}`);
  });

  // Prime in-memory catalog cache.
  await fetchHostExtensionCatalog({ forceRefresh: true });

  // Non-retryable 404 and malformed redirect fail immediately without retrying.
  await expect(
    downloadExtensionBytes("https://github.com/owner/missing.zip", 1024, undefined, {
      allowUrl: () => true,
      retries: 2,
      retryBaseDelayMs: 1,
    }),
  ).rejects.toBeInstanceOf(ExtensionHttpError);
  expect(missingAttempts).toBe(1);

  await expect(
    downloadExtensionBytes("https://github.com/owner/bad-redirect.zip", 1024, undefined, {
      allowUrl: () => true,
      retries: 2,
      retryBaseDelayMs: 1,
    }),
  ).rejects.toThrow("Invalid download redirect URL");
  expect(malformedRedirectAttempts).toBe(1);

  // Forced catalog refresh without fallback still rejects when offline.
  catalogOffline = true;
  await expect(fetchHostExtensionCatalog({ forceRefresh: true })).rejects.toThrow(
    "Host extension catalog unavailable",
  );

  // Missing extension on forced refresh with fallback does not perform a second forced fetch.
  const beforeMissingFetch = catalogAttempts;
  await expect(
    prepareHostExtension({
      dataDir,
      source: { type: "catalog", id: "unknown-ext" },
      expected: { id: "unknown-ext" },
      forceRefreshCatalog: true,
      fallbackToCacheOnCatalogError: true,
    }),
  ).rejects.toThrow("Extension is not in the catalog");
  // Primary + mirror with 1 retry each = at most 4 calls (one raceCatalog, never two).
  expect(catalogAttempts - beforeMissingFetch).toBeLessThanOrEqual(4);

  // Prepare with fallbackToCacheOnCatalogError uses cached catalog and retries transient ZIP failures.
  const prepared = await prepareHostExtension({
    dataDir,
    source: { type: "catalog", id: "resilient" },
    expected: { id: "resilient" },
    forceRefreshCatalog: true,
    fallbackToCacheOnCatalogError: true,
  });
  expect(downloadAttempts).toBe(3);
  expect(prepared.manifest.id).toBe("resilient");
  await prepared.dispose();

  // Idle timeout surfaces a distinct ExtensionDownloadError("Download timed out").
  vi.stubGlobal(
    "fetch",
    (_request: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(init.signal?.reason ?? new Error("aborted")),
          { once: true },
        );
      }),
  );
  await expect(
    downloadExtensionBytes(downloadUrl, 1024, undefined, {
      allowUrl: () => true,
      timeoutMs: 80,
      idleTimeoutMs: 25,
      retries: 0,
    }),
  ).rejects.toSatisfy(
    (error: unknown) =>
      error instanceof ExtensionDownloadError && error.message === "Download timed out",
  );
});

it("persists one-time default extension seed markers invisibly to extension discovery", async () => {
  expect(await readSeededDefaultHostExtensions(dataDir)).toEqual([]);
  await expect(markDefaultHostExtensionSeeded(dataDir, "../invalid")).rejects.toThrow();

  expect(await markDefaultHostExtensionSeeded(dataDir, "sidebar-thread-tree")).toEqual([
    "sidebar-thread-tree",
  ]);
  expect(await markDefaultHostExtensionSeeded(dataDir, "sidebar-thread-tree")).toEqual([
    "sidebar-thread-tree",
  ]);
  expect(await readSeededDefaultHostExtensions(dataDir)).toEqual(["sidebar-thread-tree"]);
  expect(
    JSON.parse(
      await readFile(path.join(hostExtensionsRoot(dataDir), ".default-extensions.json"), "utf8"),
    ),
  ).toEqual({ version: 1, seeded: ["sidebar-thread-tree"] });
  expect(await discoverHostExtensions(dataDir)).toMatchObject({
    extensions: [],
    diagnostics: [],
  });
});

it("caches catalog icons to disk with signature validation and supports stripping screenshots from list discovery", async () => {
  await installHostExtension({
    dataDir,
    source: zipSource(
      manifest("with-shots", { page, icon: "icon.png", screenshots: ["shot.png"] }),
      {
        [page.entry]: script,
        [page.style]: "body {}",
        "icon.png": png,
        "shot.png": png,
      },
    ),
  });
  const slim = await discoverHostExtensions(dataDir, { includeScreenshots: false });
  const entry = slim.extensions.find((item) => item.id === "with-shots");
  expect(entry).toMatchObject({
    state: "valid",
    iconDataUrl: `data:image/png;base64,${png.toString("base64")}`,
  });
  expect(entry && entry.state === "valid" ? entry.screenshotDataUrls : undefined).toBeUndefined();

  const iconUrl = `https://cdn.example.com/icons/${Date.now()}-valid.png`;
  const badIconUrl = `https://cdn.example.com/icons/${Date.now()}-bad.png`;
  let fetches = 0;
  vi.stubGlobal("fetch", async (request: string) => {
    fetches += 1;
    if (request === iconUrl) return new Response(Uint8Array.from(png));
    if (request === badIconUrl) return new Response("not-a-png");
    throw new Error(`Unexpected URL ${request}`);
  });

  const first = await fetchCachedCatalogIcon({ dataDir, iconUrl, dnsLookup: publicImageDns });
  expect(first.mimeType).toBe("image/png");
  expect(first.bytes.equals(png)).toBe(true);
  const second = await fetchCachedCatalogIcon({ dataDir, iconUrl, dnsLookup: publicImageDns });
  expect(second.bytes.equals(png)).toBe(true);
  expect(fetches).toBe(1);

  await expect(
    fetchCachedCatalogIcon({ dataDir, iconUrl: badIconUrl, dnsLookup: publicImageDns }),
  ).rejects.toThrow("Unsupported catalog icon image signature");
});

it("caches catalog screenshots to disk and rejects non-HTTPS, non-image, and oversized responses", async () => {
  const stamp = Date.now();
  const validUrl = `https://github.com/owner/ext/releases/download/v1.0.0/${stamp}-shot.png`;
  const octetStreamUrl = `https://release-assets.githubusercontent.com/${stamp}-shot.png`;
  const htmlContentTypeUrl = `https://github.com/owner/ext/releases/download/v1.0.0/${stamp}-html.png`;
  const badMagicUrl = `https://github.com/owner/ext/releases/download/v1.0.0/${stamp}-bad.png`;
  const oversizedUrl = `https://github.com/owner/ext/releases/download/v1.0.0/${stamp}-big.png`;
  const oversized = Buffer.concat([png, Buffer.alloc(DESKTOP_EXTENSION_SCREENSHOT_MAX_BYTES)]);

  let fetches = 0;
  vi.stubGlobal("fetch", async (request: string) => {
    fetches += 1;
    if (request === validUrl) {
      return new Response(Uint8Array.from(png), { headers: { "content-type": "image/png" } });
    }
    if (request === octetStreamUrl) {
      return new Response(Uint8Array.from(png), {
        headers: { "content-type": "application/octet-stream" },
      });
    }
    if (request === htmlContentTypeUrl) {
      return new Response(Uint8Array.from(png), {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (request === badMagicUrl) {
      return new Response("not-an-image", { headers: { "content-type": "image/png" } });
    }
    if (request === oversizedUrl) {
      return new Response(Uint8Array.from(oversized), { headers: { "content-type": "image/png" } });
    }
    throw new Error(`Unexpected URL ${request}`);
  });

  const first = await fetchCachedCatalogScreenshot({
    dataDir,
    screenshotUrl: validUrl,
    dnsLookup: publicImageDns,
  });
  expect(first.mimeType).toBe("image/png");
  expect(first.bytes.equals(png)).toBe(true);
  const second = await fetchCachedCatalogScreenshot({
    dataDir,
    screenshotUrl: validUrl,
    dnsLookup: publicImageDns,
  });
  expect(second.bytes.equals(png)).toBe(true);
  expect(fetches).toBe(1);

  const octet = await fetchCachedCatalogScreenshot({
    dataDir,
    screenshotUrl: octetStreamUrl,
    dnsLookup: publicImageDns,
  });
  expect(octet.mimeType).toBe("image/png");

  await expect(
    fetchCachedCatalogScreenshot({
      dataDir,
      screenshotUrl: `http://example.com/${stamp}-insecure.png`,
    }),
  ).rejects.toThrow("Catalog screenshot must use HTTPS");
  await expect(
    fetchCachedCatalogScreenshot({
      dataDir,
      screenshotUrl: htmlContentTypeUrl,
      dnsLookup: publicImageDns,
    }),
  ).rejects.toThrow("Unsupported download content type");
  await expect(
    fetchCachedCatalogScreenshot({
      dataDir,
      screenshotUrl: badMagicUrl,
      dnsLookup: publicImageDns,
    }),
  ).rejects.toThrow("Unsupported catalog screenshot image signature");
  await expect(
    fetchCachedCatalogScreenshot({
      dataDir,
      screenshotUrl: oversizedUrl,
      dnsLookup: publicImageDns,
    }),
  ).rejects.toThrow("exceeds the size limit");

  // Disk cache hit without memory cache or network request, plus oversized disk cache rejection.
  const diskHitUrl = `https://github.com/owner/ext/releases/download/v1.0.0/${stamp}-disk-hit.png`;
  const diskHitHash = createHash("sha256").update(diskHitUrl, "utf8").digest("hex");
  const screenshotCacheDir = path.join(dataDir, "cache", "extension-screenshots");
  await mkdir(screenshotCacheDir, { recursive: true });
  await writeFile(path.join(screenshotCacheDir, `${diskHitHash}.img`), png);

  const oversizedDiskUrl = `https://github.com/owner/ext/releases/download/v1.0.0/${stamp}-disk-big.png`;
  const oversizedDiskHash = createHash("sha256").update(oversizedDiskUrl, "utf8").digest("hex");
  await writeFile(path.join(screenshotCacheDir, `${oversizedDiskHash}.img`), oversized);

  const publicRedirectUrl = `https://github.com/owner/ext/releases/download/v1.0.0/${stamp}-pub-redir.png`;
  const publicFinalUrl = `https://release-assets.githubusercontent.com/${stamp}-final.png`;
  const privateRedirectUrl = `https://github.com/owner/ext/releases/download/v1.0.0/${stamp}-priv-redir.png`;

  let networkCalls = 0;
  vi.stubGlobal("fetch", async (request: string) => {
    networkCalls += 1;
    if (request === publicRedirectUrl) {
      return new Response(null, { status: 302, headers: { location: publicFinalUrl } });
    }
    if (request === publicFinalUrl) {
      return new Response(Uint8Array.from(png), { headers: { "content-type": "image/png" } });
    }
    if (request === privateRedirectUrl) {
      return new Response(null, {
        status: 302,
        headers: { location: "https://127.0.0.1/secret.png" },
      });
    }
    if (request === oversizedDiskUrl) {
      return new Response(null, { status: 404 });
    }
    throw new Error(`Unexpected network fetch ${request}`);
  });

  const fromDisk = await fetchCachedCatalogScreenshot({
    dataDir,
    screenshotUrl: diskHitUrl,
    dnsLookup: publicImageDns,
  });
  expect(fromDisk.mimeType).toBe("image/png");
  expect(fromDisk.bytes.equals(png)).toBe(true);
  expect(networkCalls).toBe(0);

  // Oversized cached file is skipped via stat() before reading and falls through to upstream.
  await expect(
    fetchCachedCatalogScreenshot({
      dataDir,
      screenshotUrl: oversizedDiskUrl,
      dnsLookup: publicImageDns,
    }),
  ).rejects.toThrow("HTTP 404");
  expect(networkCalls).toBe(1);

  // Public HTTPS redirect (e.g. GitHub Release -> release-assets CDN) remains allowed.
  const redirected = await fetchCachedCatalogScreenshot({
    dataDir,
    screenshotUrl: publicRedirectUrl,
    dnsLookup: publicImageDns,
  });
  expect(redirected.mimeType).toBe("image/png");
  expect(redirected.bytes.equals(png)).toBe(true);

  // Reject private/loopback HTTPS literals directly and across redirects.
  const callsBeforeBlocked = networkCalls;
  for (const blockedUrl of [
    `https://localhost/${stamp}.png`,
    `https://api.localhost/${stamp}.png`,
    `https://127.0.0.1/${stamp}.png`,
    `https://10.0.0.5/${stamp}.png`,
    `https://172.16.0.5/${stamp}.png`,
    `https://192.168.1.5/${stamp}.png`,
    `https://169.254.169.254/${stamp}.png`,
    `https://0.0.0.0/${stamp}.png`,
    `https://[::1]/${stamp}.png`,
    `https://[fc00::1]/${stamp}.png`,
    `https://[fe80::1]/${stamp}.png`,
    `https://[::ffff:127.0.0.1]/${stamp}.png`,
  ]) {
    await expect(
      fetchCachedCatalogScreenshot({ dataDir, screenshotUrl: blockedUrl }),
    ).rejects.toThrow("Unsafe download URL");
  }
  expect(networkCalls).toBe(callsBeforeBlocked);

  await expect(
    fetchCachedCatalogScreenshot({
      dataDir,
      screenshotUrl: privateRedirectUrl,
      dnsLookup: publicImageDns,
    }),
  ).rejects.toThrow("Unsafe download URL");
});

it("blocks CGNAT/NAT64 literals and hostnames resolving via DNS to private/loopback IPs including redirects", async () => {
  const stamp = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);

  const dnsPrivateUrl = `https://rebind-local.example/${stamp}.png`;
  const dnsMixedUrl = `https://mixed-record.example/${stamp}.png`;
  const dnsCgnatUrl = `https://cgnat-record.example/${stamp}.png`;
  const dnsNat64Url = `https://nat64-record.example/${stamp}.png`;
  const redirectToDnsPrivateUrl = `https://public-edge.example/${stamp}-redirect.png`;
  const dnsPublicUrl = `https://public-cdn.example/${stamp}-ok.png`;

  const dnsTable: Record<string, readonly { address: string }[]> = {
    "rebind-local.example": [{ address: "127.0.0.1" }],
    "mixed-record.example": [{ address: "93.184.216.34" }, { address: "169.254.169.254" }],
    "cgnat-record.example": [{ address: "100.64.0.10" }],
    "nat64-record.example": [{ address: "64:ff9b::127.0.0.1" }],
    "public-edge.example": [{ address: "93.184.216.34" }],
    "public-cdn.example": [{ address: "93.184.216.34" }],
  };
  const dnsLookup = async (hostname: string) => dnsTable[hostname] ?? [];

  const fetchedUrls: string[] = [];
  vi.stubGlobal("fetch", async (request: string) => {
    fetchedUrls.push(request);
    if (request === redirectToDnsPrivateUrl) {
      return new Response(null, {
        status: 302,
        headers: { location: dnsPrivateUrl },
      });
    }
    if (request === dnsPublicUrl) {
      return new Response(png, { status: 200, headers: { "content-type": "image/png" } });
    }
    throw new Error(`Unexpected fetch to blocked URL: ${request}`);
  });

  for (const literalBlocked of [
    `https://100.64.0.1/${stamp}.png`,
    `https://224.0.0.1/${stamp}.png`,
    `https://[64:ff9b::127.0.0.1]/${stamp}.png`,
    `https://[64:ff9b:1::1]/${stamp}.png`,
    `https://[ff02::1]/${stamp}.png`,
  ]) {
    await expect(
      fetchCachedCatalogScreenshot({ dataDir, screenshotUrl: literalBlocked, dnsLookup }),
    ).rejects.toThrow("Unsafe download URL");
  }

  for (const dnsBlocked of [dnsPrivateUrl, dnsMixedUrl, dnsCgnatUrl, dnsNat64Url]) {
    await expect(
      fetchCachedCatalogScreenshot({ dataDir, screenshotUrl: dnsBlocked, dnsLookup }),
    ).rejects.toThrow("Unsafe download URL");
  }
  expect(fetchedUrls).toEqual([]);

  await expect(
    fetchCachedCatalogScreenshot({
      dataDir,
      screenshotUrl: redirectToDnsPrivateUrl,
      dnsLookup,
    }),
  ).rejects.toThrow("Unsafe download URL");
  expect(fetchedUrls).toEqual([redirectToDnsPrivateUrl]);

  const ok = await fetchCachedCatalogScreenshot({
    dataDir,
    screenshotUrl: dnsPublicUrl,
    dnsLookup,
  });
  expect(ok.mimeType).toBe("image/png");
  expect(ok.bytes.equals(png)).toBe(true);
});

it.each(["ENOTFOUND", "EAI_AGAIN", "EAI_NODATA", "empty"])(
  "rejects catalog images without a verified address (%s), even with an outbound proxy",
  async (code) => {
    vi.stubEnv("NODE_USE_ENV_PROXY", "1");
    vi.stubEnv("HTTPS_PROXY", "http://proxy.example:8080");
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const dnsLookup = async () => {
      if (code === "empty") return [];
      throw Object.assign(new Error("DNS failed"), { code });
    };
    await expect(
      fetchCachedCatalogIcon({ dataDir, iconUrl: `https://cdn.example/${code}.png`, dnsLookup }),
    ).rejects.toThrow("Failed to resolve catalog image host");
    expect(fetch).not.toHaveBeenCalled();
  },
);

it("releases a catalog image download slot when DNS outlasts the deadline", async () => {
  const iconUrl = "https://cdn.example/slow-dns.png";
  const started = Promise.withResolvers<void>();
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  vi.stubGlobal("fetch", async () => new Response(png));
  const dnsLookup = () => {
    started.resolve();
    return new Promise<never>(() => {});
  };

  const download = fetchCachedCatalogIcon({ dataDir, iconUrl, dnsLookup });
  const timedOut = expect(download).rejects.toThrow("Download timed out");
  await started.promise;
  deadline.abort(new DOMException("Deadline expired", "TimeoutError"));
  await timedOut;
  await expect(
    fetchCachedCatalogIcon({ dataDir, iconUrl, dnsLookup: publicImageDns }),
  ).rejects.toThrow("Catalog icon temporarily unavailable");

  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_001);
  const retried = await fetchCachedCatalogIcon({ dataDir, iconUrl, dnsLookup: publicImageDns });
  expect(retried.bytes).toEqual(png);
});
