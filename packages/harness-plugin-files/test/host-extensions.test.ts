import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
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
  clearCatalogIconMemoryCache,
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
  releaseHostExtensionCatalog,
  reportHostExtensionInstall,
  resolveHostExtensionStatsUrl,
  rollbackHostExtension,
  uninstallHostExtension,
  updateHostExtensionConfiguration,
  writeHostExtensionSettings,
} from "../src/index.js";
import { rewriteLegacyGitHubZipballUrl } from "../src/host-extension-sources.js";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, rename: vi.fn(fs.rename) };
});

const label = { en: "Fixture", "zh-CN": "测试" };
const desktop = { apiVersion: 1, script: "desktop.js" };
const page = { apiVersion: 1, entry: "page.mjs", style: "page.css" };
const widget = { apiVersion: 1, entry: "widget/index.mjs", style: "widget/style.css" };
const backend = { apiVersion: 1, entry: "assets/backend.mjs" };
const slots = ["appearance.theme"];
const png = Buffer.from("89504e470d0a1a0a", "hex");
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
import {
  downloadProxyUrlFor,
  resolveDownloadProxySlots,
  resolveUndiciNamespace,
  type ProxyEnvLookup,
} from "../src/download-proxy.js";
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
  dataDir = await mkdtemp(path.join(tmpdir(), "host-extension-files-"));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await releaseHostExtensionCatalog(dataDir);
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
  await mkdir(path.join(localDir, "assets"), { recursive: true });
  await writeFile(
    path.join(localDir, "manifest.json"),
    JSON.stringify(manifest("loose", { desktop, backend })),
  );
  await writeFile(path.join(localDir, desktop.script), script);
  await writeFile(path.join(localDir, backend.entry), script);
  await symlink(upload, path.join(localDir, "link"), "junction");
  await expect(
    prepareHostExtension({ dataDir, source: { type: "localDir", localDir } }),
  ).rejects.toThrow("Symlink");
  await rm(path.join(localDir, "link"));
  // Symlinked metadata names must still be rejected rather than silently skipped.
  await symlink(upload, path.join(localDir, ".git"), "junction");
  await expect(
    prepareHostExtension({ dataDir, source: { type: "localDir", localDir } }),
  ).rejects.toThrow("Symlink");
  await rm(path.join(localDir, ".git"));
  // Real Git metadata and OS junk files are skipped during localDir import and never copied into the store.
  await mkdir(path.join(localDir, ".git"), { recursive: true });
  await writeFile(path.join(localDir, ".git", "COMMIT_EDITMSG"), "feat: test\n");
  await mkdir(path.join(localDir, "__MACOSX"), { recursive: true });
  await writeFile(path.join(localDir, "__MACOSX", "._manifest.json"), "junk");
  await writeFile(path.join(localDir, ".DS_Store"), "finder");
  await writeFile(path.join(localDir, "assets", ".DS_Store"), "finder");
  await writeFile(path.join(localDir, "assets", "Thumbs.db"), "thumbs");
  const installedLocal = await installHostExtension({
    dataDir,
    source: { type: "localDir", localDir },
  });
  expect(installedLocal).toMatchObject({ id: "loose" });
  expect(existsSync(path.join(installedLocal.directory, ".git"))).toBe(false);
  expect(existsSync(path.join(installedLocal.directory, "__MACOSX"))).toBe(false);
  expect(existsSync(path.join(installedLocal.directory, ".DS_Store"))).toBe(false);
  expect(existsSync(path.join(installedLocal.directory, "assets", ".DS_Store"))).toBe(false);
  expect(existsSync(path.join(installedLocal.directory, "assets", "Thumbs.db"))).toBe(false);
  // Unsupported non-metadata files must still fail localDir import.
  await writeFile(path.join(localDir, "unsafe.exe"), "bin");
  await expect(
    prepareHostExtension({ dataDir, source: { type: "localDir", localDir } }),
  ).rejects.toThrow("Unsupported extension package file: unsafe.exe");
  await rm(path.join(localDir, "unsafe.exe"));
  // Also allow git-worktree `.git` pointer files at the local directory root.
  await rm(path.join(localDir, ".git"), { recursive: true, force: true });
  await writeFile(path.join(localDir, ".git"), "gitdir: /tmp/example-worktree\n");
  const worktreeLocal = await installHostExtension({
    dataDir,
    source: { type: "localDir", localDir },
    expectedDigest: installedLocal.digest,
  });
  expect(worktreeLocal).toMatchObject({ id: "loose", digest: installedLocal.digest });
  expect(existsSync(path.join(worktreeLocal.directory, ".git"))).toBe(false);
  // Installed package verification must remain strict and still reject unexpected metadata files.
  const currentLocal = await readHostExtension({ dataDir, id: "loose" });
  expect(currentLocal).toBeDefined();
  await writeFile(path.join(currentLocal!.directory, ".DS_Store"), "tamper");
  await expect(readHostExtensionBackend({ dataDir, id: "loose" })).rejects.toThrow(
    "Unsupported extension package file: .DS_Store",
  );
  await rm(path.join(currentLocal!.directory, ".DS_Store"));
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
  const legacySha = "127af5944ae2e8370af0f68c15d3cf129c470ef8";
  const latestAssetUrl = "https://github.com/owner/repo/releases/latest/download/sample.zip";
  const archiveUrl = "https://github.com/owner/repo/archive/main.zip";
  const codeloadLegacyUrl = `https://codeload.github.com/owner/repo/legacy.zip/${legacySha}`;
  const fetch = vi.fn(async (request: string) => {
    expect(request).not.toContain("api.github.com");
    if (request === HOST_EXTENSION_CATALOG_URL)
      return rawIsValid ? Response.json(catalog) : Response.json({ schemaVersion: 1 });
    if (request === HOST_EXTENSION_CATALOG_MIRROR_URL) return Response.json(catalog);
    if (
      request === url ||
      request === latestAssetUrl ||
      request === archiveUrl ||
      request === codeloadLegacyUrl
    )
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
  const latestAsset = await prepareHostExtension({
    dataDir,
    source: { type: "github", repository: "owner/repo", asset: "sample.zip" },
  });
  const zipball = await prepareHostExtension({
    dataDir,
    source: { type: "github", repository: "owner/repo", ref: "main" },
  });
  const legacyPinned = await prepareHostExtension({
    dataDir,
    source: {
      type: "pinnedUrl",
      url: `https://api.github.com/repos/owner/repo/zipball/${legacySha}`,
      provenance: { type: "catalog", id: "sample" },
    },
    expected: { id: "sample", sha256: catalog.extensions[0]!.sha256 },
  });
  expect(release.digest).toBe(installed.digest);
  expect(latestAsset.digest).toBe(installed.digest);
  expect(zipball.digest).toBe(installed.digest);
  expect(legacyPinned.digest).toBe(installed.digest);
  await release.dispose();
  await latestAsset.dispose();
  await zipball.dispose();
  await legacyPinned.dispose();
  await expect(
    prepareHostExtension({
      dataDir,
      source: { type: "zip", zipBuffer: zip },
      expected: { id: "sample", sha256: "0".repeat(64) },
    }),
  ).rejects.toThrow("SHA-256 mismatch");

  for (const unsafeUrl of [
    "https://api.github.com/repos/owner/./zipball/main",
    "https://api.github.com/repos/owner/../zipball/main",
    "https://api.github.com/repos/owner/repo/zipball/.",
    "https://api.github.com/repos/owner/repo/zipball/..",
  ]) {
    expect(rewriteLegacyGitHubZipballUrl(unsafeUrl)).toBe(unsafeUrl);
  }
  expect(
    rewriteLegacyGitHubZipballUrl("https://api.github.com/repos/owner/foo..bar/zipball/main"),
  ).toBe("https://codeload.github.com/owner/foo..bar/legacy.zip/main");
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
  let includeDownloads7d = true;
  let includeLikes = true;
  vi.stubEnv("CODEXHOST_DESKTOP_EXTENSIONS_STATS_URL", "https://stats.example/counter/");
  vi.stubGlobal("fetch", async (request: string) => {
    if (request === HOST_EXTENSION_CATALOG_URL || request === HOST_EXTENSION_CATALOG_MIRROR_URL)
      return Response.json(catalog);
    if (request === "https://stats.example/counter/stats.json") {
      if (!statsAvailable) return new Response(null, { status: 503 });
      return Response.json({
        generatedAt: "2026-11-24T02:53:49.535Z",
        downloads: { "focus-pomodoro": 466, "sidebar-thread-tree": 578 },
        ...(includeDownloads7d ? { downloads7d: { "focus-pomodoro": 88 } } : {}),
        ...(includeLikes
          ? {
              likes: {
                "focus-pomodoro": 19,
                "negative-like": -1,
                "float-like": 1.5,
                Invalid_ID: 7,
              },
            }
          : {}),
      });
    }
    throw new Error(`Unexpected URL ${request}`);
  });

  const live = await fetchHostExtensionCatalog({ forceRefresh: true });
  expect(
    live.extensions.map(({ id, downloads, downloads7d, likes }) => ({
      id,
      downloads,
      downloads7d,
      likes,
    })),
  ).toEqual([
    { id: "focus-pomodoro", downloads: 466, downloads7d: 88, likes: 19 },
    { id: "sidebar-thread-tree", downloads: 578, downloads7d: 0, likes: undefined },
  ]);
  expect(live.likes).toEqual({ "focus-pomodoro": 19 });

  includeDownloads7d = false;
  includeLikes = false;
  const legacyStats = await fetchHostExtensionCatalog({ forceRefresh: true });
  expect(
    legacyStats.extensions.map(({ id, downloads, downloads7d, likes }) => ({
      id,
      downloads,
      downloads7d,
      likes,
    })),
  ).toEqual([
    { id: "focus-pomodoro", downloads: 466, downloads7d: undefined, likes: undefined },
    { id: "sidebar-thread-tree", downloads: 578, downloads7d: undefined, likes: undefined },
  ]);
  expect(legacyStats.likes).toBeUndefined();

  statsAvailable = false;
  const fallback = await fetchHostExtensionCatalog({ forceRefresh: true });
  expect(
    fallback.extensions.map(({ id, downloads, downloads7d, likes }) => ({
      id,
      downloads,
      downloads7d,
      likes,
    })),
  ).toEqual([
    { id: "focus-pomodoro", downloads: undefined, downloads7d: undefined, likes: undefined },
    { id: "sidebar-thread-tree", downloads: 45, downloads7d: undefined, likes: undefined },
  ]);
  expect(fallback.likes).toBeUndefined();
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

  // Prime in-memory catalog cache for this dataDir.
  await fetchHostExtensionCatalog({ dataDir, forceRefresh: true });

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
  await expect(fetchHostExtensionCatalog({ dataDir, forceRefresh: true })).rejects.toThrow(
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

  const first = await fetchCachedCatalogIcon({ dataDir, iconUrl });
  expect(first.mimeType).toBe("image/png");
  expect(first.bytes.equals(png)).toBe(true);
  const second = await fetchCachedCatalogIcon({ dataDir, iconUrl });
  expect(second.bytes.equals(png)).toBe(true);
  expect(fetches).toBe(1);

  await expect(fetchCachedCatalogIcon({ dataDir, iconUrl: badIconUrl })).rejects.toThrow(
    "Unsupported catalog icon image signature",
  );
});

it("serves catalog icons from disk after memory clear, deduplicates in-flight fetches, and validates keys", async () => {
  const iconUrl = `https://cdn.example.com/icons/${Date.now()}-dedupe.png`;
  let fetches = 0;
  let releaseFetch!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseFetch = resolve;
  });

  vi.stubGlobal("fetch", async () => {
    fetches += 1;
    await gate;
    return new Response(Uint8Array.from(png));
  });

  // Concurrent requests for the same (id, version, url) coalesce into a single download.
  const inflight = [
    fetchCachedCatalogIcon({ dataDir, iconUrl, id: "sample-ext", version: "1.0.0" }),
    fetchCachedCatalogIcon({ dataDir, iconUrl, id: "sample-ext", version: "1.0.0" }),
    fetchCachedCatalogIcon({ dataDir, iconUrl, id: "sample-ext", version: "1.0.0" }),
  ];
  releaseFetch();
  const settled = await Promise.all(inflight);
  expect(fetches).toBe(1);
  for (const item of settled) {
    expect(item.mimeType).toBe("image/png");
    expect(item.bytes.equals(png)).toBe(true);
  }

  // Clearing memory simulates a Host restart; next call reads from disk with 0 network fetches.
  clearCatalogIconMemoryCache(dataDir);
  const fromDisk = await fetchCachedCatalogIcon({
    dataDir,
    iconUrl,
    id: "sample-ext",
    version: "1.0.0",
  });
  expect(fromDisk.mimeType).toBe("image/png");
  expect(fromDisk.bytes.equals(png)).toBe(true);
  expect(fetches).toBe(1);

  // Version bump invalidates the cache key even when the icon URL is unchanged.
  const bumped = await fetchCachedCatalogIcon({
    dataDir,
    iconUrl,
    id: "sample-ext",
    version: "1.0.1",
  });
  expect(bumped.bytes.equals(png)).toBe(true);
  expect(fetches).toBe(2);

  // Unsafe extension IDs are rejected before touching disk or network.
  await expect(
    fetchCachedCatalogIcon({ dataDir, iconUrl, id: "../evil", version: "1.0.0" }),
  ).rejects.toThrow("Invalid catalog icon extension id");
  expect(fetches).toBe(2);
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

  const first = await fetchCachedCatalogScreenshot({ dataDir, screenshotUrl: validUrl });
  expect(first.mimeType).toBe("image/png");
  expect(first.bytes.equals(png)).toBe(true);
  const second = await fetchCachedCatalogScreenshot({ dataDir, screenshotUrl: validUrl });
  expect(second.bytes.equals(png)).toBe(true);
  expect(fetches).toBe(1);

  const octet = await fetchCachedCatalogScreenshot({ dataDir, screenshotUrl: octetStreamUrl });
  expect(octet.mimeType).toBe("image/png");

  await expect(
    fetchCachedCatalogScreenshot({
      dataDir,
      screenshotUrl: `http://example.com/${stamp}-insecure.png`,
    }),
  ).rejects.toThrow("Catalog screenshot must use HTTPS");
  await expect(
    fetchCachedCatalogScreenshot({ dataDir, screenshotUrl: htmlContentTypeUrl }),
  ).rejects.toThrow("Unsupported download content type");
  await expect(
    fetchCachedCatalogScreenshot({ dataDir, screenshotUrl: badMagicUrl }),
  ).rejects.toThrow("Unsupported catalog screenshot image signature");
  await expect(
    fetchCachedCatalogScreenshot({ dataDir, screenshotUrl: oversizedUrl }),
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

  const fromDisk = await fetchCachedCatalogScreenshot({ dataDir, screenshotUrl: diskHitUrl });
  expect(fromDisk.mimeType).toBe("image/png");
  expect(fromDisk.bytes.equals(png)).toBe(true);
  expect(networkCalls).toBe(0);

  // Oversized cached file is skipped via stat() before reading and falls through to upstream.
  await expect(
    fetchCachedCatalogScreenshot({ dataDir, screenshotUrl: oversizedDiskUrl }),
  ).rejects.toThrow("HTTP 404");
  expect(networkCalls).toBe(1);

  // Public HTTPS redirect (e.g. GitHub Release -> release-assets CDN) remains allowed.
  const redirected = await fetchCachedCatalogScreenshot({
    dataDir,
    screenshotUrl: publicRedirectUrl,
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
    fetchCachedCatalogScreenshot({ dataDir, screenshotUrl: privateRedirectUrl }),
  ).rejects.toThrow("Unsafe download URL");
});

it("waits for an in-flight catalog rename before releasing the data directory", async () => {
  const catalog = { schemaVersion: 2, generatedAt: "2026-12-07T00:00:00.000Z", extensions: [] };
  vi.stubGlobal("fetch", async () => Response.json(catalog));
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(rename).mockImplementationOnce(async (src, dest) => {
    started.resolve();
    await resume.promise;
    await fs.rename(src, dest);
  });

  await fetchHostExtensionCatalog({ dataDir, forceRefresh: true });
  await started.promise;
  let released = false;
  const release = releaseHostExtensionCatalog(dataDir).then(() => {
    released = true;
  });
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(released).toBe(false);
  } finally {
    resume.resolve();
    await release;
  }
  const file = path.join(dataDir, "cache", "host-extension-catalog.v2.json");
  expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject(catalog);
});

it("waits for primary when mirror returns stale version, never downgrades fresher cache, and falls back to disk cache with dataDir", async () => {
  const zipOld = archive(manifest("mirror-race", { page, version: "0.3.0" }), {
    [page.entry]: script,
    [page.style]: "body { color: red; }",
  });
  const zipNew = archive(manifest("mirror-race", { page, version: "0.5.1" }), {
    [page.entry]: script,
    [page.style]: "body { color: green; }",
  });
  const oldUrl = "https://github.com/owner/mirror-race/releases/download/v0.3.0/mirror-race.zip";
  const newUrl = "https://github.com/owner/mirror-race/releases/download/v0.5.1/mirror-race.zip";
  const entryBase = {
    id: "mirror-race",
    format: "codexhost" as const,
    targets: ["desktop", "web"] as const,
    apis: { page: 1 },
    name: label,
    description: label,
    author: "Fixture",
    repository: "https://github.com/owner/mirror-race",
  };
  const staleCatalog = {
    schemaVersion: 2 as const,
    generatedAt: "2026-12-01T10:00:00.000Z",
    extensions: [
      {
        ...entryBase,
        version: "0.3.0",
        downloadUrl: oldUrl,
        sha256: createHash("sha256").update(zipOld).digest("hex"),
      },
    ],
  };
  const freshCatalog = {
    schemaVersion: 2 as const,
    generatedAt: "2026-12-04T12:00:00.000Z",
    extensions: [
      {
        ...entryBase,
        version: "0.5.1",
        downloadUrl: newUrl,
        sha256: createHash("sha256").update(zipNew).digest("hex"),
      },
    ],
  };

  let primaryAvailable = true;
  let primaryDelayMs = 40;
  let downloadedUrls: string[] = [];
  vi.stubEnv("CODEXHOST_DESKTOP_EXTENSIONS_STATS_URL", "off");
  vi.stubGlobal("fetch", async (request: string) => {
    if (request === HOST_EXTENSION_CATALOG_MIRROR_URL) {
      // Mirror responds immediately with stale v0.3.0 catalog.
      return Response.json(staleCatalog);
    }
    if (request === HOST_EXTENSION_CATALOG_URL) {
      if (primaryDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, primaryDelayMs));
      if (!primaryAvailable) return new Response(null, { status: 503 });
      return Response.json(freshCatalog);
    }
    if (request === newUrl) {
      downloadedUrls.push(request);
      return new Response(Uint8Array.from(zipNew));
    }
    if (request === oldUrl) {
      downloadedUrls.push(request);
      return new Response(Uint8Array.from(zipOld));
    }
    throw new Error(`Unexpected URL ${request}`);
  });

  // 1) Stale mirror wins latency race, but prepareHostExtension waits for primary to get v0.5.1.
  const prepared = await prepareHostExtension({
    dataDir,
    source: { type: "catalog", id: "mirror-race" },
    expected: { id: "mirror-race", minVersion: "0.5.1" },
    currentVersion: "0.3.0",
    forceRefreshCatalog: true,
    fallbackToCacheOnCatalogError: true,
  });
  expect(prepared.manifest.version).toBe("0.5.1");
  expect(prepared.catalogUrl).toBe(HOST_EXTENSION_CATALOG_URL);
  expect(downloadedUrls).toEqual([newUrl]);
  await prepared.dispose();

  // 2) Subsequent forceRefresh when mirror is still stale must reject instead of returning stale mirror
  // or downgrading the cached v0.5.1 (while fallbackToCache returns the fresher cache).
  primaryAvailable = false;
  primaryDelayMs = 0;
  await expect(fetchHostExtensionCatalog({ dataDir, forceRefresh: true })).rejects.toThrow(
    "Host extension catalog unavailable",
  );
  const fallback = await fetchHostExtensionCatalog({
    dataDir,
    forceRefresh: true,
    fallbackToCache: true,
  });
  expect(fallback.extensions[0]?.version).toBe("0.5.1");
  const cached = await fetchHostExtensionCatalog({ dataDir, forceRefresh: false });
  expect(cached.extensions[0]?.version).toBe("0.5.1");

  // 3) If primary fails and neither live nor cache has the requested higher version, reject clearly
  // instead of silently installing the stale mirror version.
  await expect(
    prepareHostExtension({
      dataDir,
      source: { type: "catalog", id: "mirror-race" },
      expected: { id: "mirror-race", minVersion: "0.9.0" },
      currentVersion: "0.5.1",
      forceRefreshCatalog: true,
      fallbackToCacheOnCatalogError: true,
    }),
  ).rejects.toThrow("Requested extension version is not yet available from the registry");

  // 4) Even when expectedVersion/minVersion is omitted, never silently reinstall <= currentVersion.
  await expect(
    prepareHostExtension({
      dataDir,
      source: { type: "catalog", id: "mirror-race" },
      expected: { id: "mirror-race" },
      currentVersion: "0.5.1",
      forceRefreshCatalog: true,
      fallbackToCacheOnCatalogError: true,
    }),
  ).rejects.toThrow("Requested extension version is not yet available from the registry");

  // 5) Non-semver target versions must not be falsely treated as satisfied when versions differ.
  await expect(
    prepareHostExtension({
      dataDir,
      source: { type: "catalog", id: "mirror-race" },
      expected: { id: "mirror-race", minVersion: "nightly-2" },
      currentVersion: "0.5.1",
      forceRefreshCatalog: true,
      fallbackToCacheOnCatalogError: true,
    }),
  ).rejects.toThrow("Requested extension version is not yet available from the registry");
});

it("accepts newer mirror when primary responds first with stale version and protects cold-start disk cache", async () => {
  const zipOld = archive(manifest("primary-stale", { page, version: "0.3.0" }), {
    [page.entry]: script,
    [page.style]: "body { color: red; }",
  });
  const zipNew = archive(manifest("primary-stale", { page, version: "0.5.1" }), {
    [page.entry]: script,
    [page.style]: "body { color: green; }",
  });
  const oldUrl =
    "https://github.com/owner/primary-stale/releases/download/v0.3.0/primary-stale.zip";
  const newUrl =
    "https://github.com/owner/primary-stale/releases/download/v0.5.1/primary-stale.zip";
  const entryBase = {
    id: "primary-stale",
    format: "codexhost" as const,
    targets: ["desktop", "web"] as const,
    apis: { page: 1 },
    name: label,
    description: label,
    author: "Fixture",
    repository: "https://github.com/owner/primary-stale",
  };
  const staleCatalog = {
    schemaVersion: 2 as const,
    generatedAt: "2026-12-01T10:00:00.000Z",
    extensions: [
      {
        ...entryBase,
        version: "0.3.0",
        downloadUrl: oldUrl,
        sha256: createHash("sha256").update(zipOld).digest("hex"),
      },
    ],
  };
  const freshCatalog = {
    schemaVersion: 2 as const,
    generatedAt: "2026-12-04T12:00:00.000Z",
    extensions: [
      {
        ...entryBase,
        version: "0.5.1",
        downloadUrl: newUrl,
        sha256: createHash("sha256").update(zipNew).digest("hex"),
      },
    ],
  };

  let mode: "primary-stale-mirror-fresh" | "cold-start-stale-mirror" = "primary-stale-mirror-fresh";
  vi.stubEnv("CODEXHOST_DESKTOP_EXTENSIONS_STATS_URL", "off");
  vi.stubGlobal("fetch", async (request: string) => {
    if (mode === "primary-stale-mirror-fresh") {
      if (request === HOST_EXTENSION_CATALOG_URL) {
        return Response.json(staleCatalog);
      }
      if (request === HOST_EXTENSION_CATALOG_MIRROR_URL) {
        await new Promise((resolve) => setTimeout(resolve, 35));
        return Response.json(freshCatalog);
      }
    } else {
      if (request === HOST_EXTENSION_CATALOG_URL) {
        return new Response(null, { status: 503 });
      }
      if (request === HOST_EXTENSION_CATALOG_MIRROR_URL) {
        return Response.json(staleCatalog);
      }
    }
    if (request === newUrl) return new Response(Uint8Array.from(zipNew));
    if (request === oldUrl) return new Response(Uint8Array.from(zipOld));
    throw new Error(`Unexpected URL ${request}`);
  });

  // 1) Primary responds first with stale 0.3.0 while mirror has 0.5.1: must not abort mirror.
  const prepared = await prepareHostExtension({
    dataDir,
    source: { type: "catalog", id: "primary-stale" },
    expected: { id: "primary-stale", minVersion: "0.5.1" },
    currentVersion: "0.3.0",
    forceRefreshCatalog: true,
    fallbackToCacheOnCatalogError: true,
  });
  expect(prepared.manifest.version).toBe("0.5.1");
  expect(prepared.catalogUrl).toBe(HOST_EXTENSION_CATALOG_MIRROR_URL);
  await prepared.dispose();

  // Wait briefly for fire-and-forget disk cache write to complete, then simulate cold start.
  const diskCacheFile = path.join(dataDir, "cache", "host-extension-catalog.v2.json");
  await vi.waitFor(async () => {
    const raw = JSON.parse(await readFile(diskCacheFile, "utf8")) as {
      extensions: Array<{ version: string }>;
    };
    expect(raw.extensions[0]?.version).toBe("0.5.1");
  });

  // 2) Cold start with empty in-memory cache: stale mirror must be rejected against disk baseline
  // and must not downgrade the disk cache.
  mode = "cold-start-stale-mirror";
  vi.resetModules();
  const coldMod = await import("../src/index.js");
  await expect(coldMod.fetchHostExtensionCatalog({ dataDir, forceRefresh: true })).rejects.toThrow(
    "Host extension catalog unavailable",
  );
  const diskFallback = await coldMod.fetchHostExtensionCatalog({
    dataDir,
    forceRefresh: true,
    fallbackToCache: true,
  });
  expect(diskFallback.extensions[0]?.version).toBe("0.5.1");
  const persistedAfter = JSON.parse(await readFile(diskCacheFile, "utf8")) as {
    extensions: Array<{ version: string }>;
  };
  expect(persistedAfter.extensions[0]?.version).toBe("0.5.1");
});

it("waits briefly for primary during forceRefresh when mirror still serves the same cached timestamp", async () => {
  const entryBase = {
    id: "grace-refresh",
    format: "codexhost" as const,
    targets: ["desktop", "web"] as const,
    apis: { page: 1 },
    name: label,
    description: label,
    author: "Fixture",
    repository: "https://github.com/owner/grace-refresh",
    downloadUrl: "https://github.com/owner/grace-refresh/releases/download/v1/grace-refresh.zip",
    sha256: "c".repeat(64),
  };
  const oldCatalog = {
    schemaVersion: 2 as const,
    generatedAt: "2026-12-05T10:00:00.000Z",
    extensions: [{ ...entryBase, version: "1.0.0" }],
  };
  const newCatalog = {
    schemaVersion: 2 as const,
    generatedAt: "2026-12-06T10:00:00.000Z",
    extensions: [{ ...entryBase, version: "1.1.0" }],
  };

  let published = false;
  vi.stubEnv("CODEXHOST_DESKTOP_EXTENSIONS_STATS_URL", "off");
  vi.stubGlobal("fetch", async (request: string) => {
    if (request === HOST_EXTENSION_CATALOG_MIRROR_URL) {
      // Mirror keeps serving T_old immediately even after T_new is published.
      return Response.json(oldCatalog);
    }
    if (request === HOST_EXTENSION_CATALOG_URL) {
      if (!published) return Response.json(oldCatalog);
      await new Promise((resolve) => setTimeout(resolve, 35));
      return Response.json(newCatalog);
    }
    throw new Error(`Unexpected URL ${request}`);
  });

  vi.resetModules();
  const mod = await import("../src/index.js");

  // Seed cache with T_old (v1.0.0).
  const initial = await mod.fetchHostExtensionCatalog({ dataDir, forceRefresh: true });
  expect(initial.extensions[0]?.version).toBe("1.0.0");

  // Publish T_new on primary while mirror still returns T_old instantly:
  // forceRefresh must wait within the primary grace window and return v1.1.0.
  published = true;
  const refreshed = await mod.fetchHostExtensionCatalog({ dataDir, forceRefresh: true });
  expect(refreshed.catalogUrl).toBe(HOST_EXTENSION_CATALOG_URL);
  expect(refreshed.extensions[0]?.version).toBe("1.1.0");

  // Wait for the background disk cache write to finish and verify it persisted v1.1.0.
  const diskCacheFile = path.join(dataDir, "cache", "host-extension-catalog.v2.json");
  await vi.waitFor(async () => {
    const raw = JSON.parse(await readFile(diskCacheFile, "utf8")) as {
      extensions: Array<{ version: string }>;
    };
    expect(raw.extensions[0]?.version).toBe("1.1.0");
  });

  // Unparseable generatedAt from a mirror must not bypass baseline protection or overwrite disk cache.
  vi.stubGlobal("fetch", async (request: string) => {
    if (request === HOST_EXTENSION_CATALOG_MIRROR_URL) {
      return Response.json({
        ...oldCatalog,
        generatedAt: "invalid-timestamp",
        extensions: [{ ...entryBase, version: "0.9.0" }],
      });
    }
    if (request === HOST_EXTENSION_CATALOG_URL) {
      return new Response(null, { status: 503 });
    }
    throw new Error(`Unexpected URL ${request}`);
  });

  await expect(mod.fetchHostExtensionCatalog({ dataDir, forceRefresh: true })).rejects.toThrow(
    "Host extension catalog unavailable",
  );
  const kept = await mod.fetchHostExtensionCatalog({
    dataDir,
    forceRefresh: true,
    fallbackToCache: true,
  });
  expect(kept.extensions[0]?.version).toBe("1.1.0");
  const diskAfterInvalid = JSON.parse(await readFile(diskCacheFile, "utf8")) as {
    extensions: Array<{ version: string }>;
  };
  expect(diskAfterInvalid.extensions[0]?.version).toBe("1.1.0");
});

it("isolates catalog memory cache and monotonic baseline across distinct dataDirs and catalog URLs", async () => {
  const dirA = path.join(dataDir, "scope-a");
  const dirB = path.join(dataDir, "scope-b");
  const makeEntry = (id: string, version: string) => ({
    id,
    version,
    format: "codexhost" as const,
    targets: ["desktop", "web"] as const,
    apis: { page: 1 },
    name: label,
    description: label,
    author: "Fixture",
    repository: `https://github.com/owner/${id}`,
    downloadUrl: `https://github.com/owner/${id}/releases/download/v${version}/${id}.zip`,
    sha256: "d".repeat(64),
  });

  let currentCatalog = {
    schemaVersion: 2 as const,
    generatedAt: "2026-12-13T12:00:00.000Z",
    extensions: [makeEntry("newer-ext", "1.0.0")],
  };
  const customCatalogUrl = "https://custom-registry.example/extensions/catalog.json";
  const customCatalog = {
    schemaVersion: 2 as const,
    generatedAt: "2026-12-01T00:00:00.000Z",
    extensions: [makeEntry("custom-ext", "1.0.0")],
  };

  vi.stubEnv("CODEXHOST_DESKTOP_EXTENSIONS_STATS_URL", "off");
  vi.stubGlobal("fetch", async (request: string) => {
    if (request === HOST_EXTENSION_CATALOG_URL || request === HOST_EXTENSION_CATALOG_MIRROR_URL) {
      return Response.json(currentCatalog);
    }
    if (request === customCatalogUrl) {
      return Response.json(customCatalog);
    }
    throw new Error(`Unexpected URL ${request}`);
  });

  // Prime dirA with a newer timestamp and wait for its disk cache to flush.
  const seededA = await fetchHostExtensionCatalog({ dataDir: dirA, forceRefresh: true });
  expect(seededA.extensions.map((item) => item.id)).toEqual(["newer-ext"]);
  const dirACacheFile = path.join(dirA, "cache", "host-extension-catalog.v2.json");
  await vi.waitFor(async () => {
    const raw = JSON.parse(await readFile(dirACacheFile, "utf8")) as {
      extensions: Array<{ id: string }>;
    };
    expect(raw.extensions[0]?.id).toBe("newer-ext");
  });

  // A separate dataDir must not inherit dirA's cached catalog or newer generatedAt baseline.
  currentCatalog = {
    schemaVersion: 2 as const,
    generatedAt: "2026-12-04T20:00:00.000Z",
    extensions: [makeEntry("older-fixture-ext", "2.0.0")],
  };
  const fetchedB = await fetchHostExtensionCatalog({ dataDir: dirB });
  expect(fetchedB.cached).toBe(false);
  expect(fetchedB.extensions.map((item) => item.id)).toEqual(["older-fixture-ext"]);
  const dirBCacheFile = path.join(dirB, "cache", "host-extension-catalog.v2.json");
  await vi.waitFor(async () => {
    const raw = JSON.parse(await readFile(dirBCacheFile, "utf8")) as {
      extensions: Array<{ id: string }>;
    };
    expect(raw.extensions[0]?.id).toBe("older-fixture-ext");
  });

  // Switching CODEXHOST_DESKTOP_EXTENSIONS_CATALOG_URL for the same dataDir also isolates cache & disk baseline.
  vi.stubEnv("CODEXHOST_DESKTOP_EXTENSIONS_CATALOG_URL", customCatalogUrl);
  const fetchedCustom = await fetchHostExtensionCatalog({ dataDir: dirA, forceRefresh: true });
  expect(fetchedCustom.cached).toBe(false);
  expect(fetchedCustom.catalogUrl).toBe(customCatalogUrl);
  expect(fetchedCustom.extensions.map((item) => item.id)).toEqual(["custom-ext"]);
  await vi.waitFor(async () => {
    const raw = JSON.parse(await readFile(dirACacheFile, "utf8")) as {
      extensions: Array<{ id: string }>;
    };
    expect(raw.extensions[0]?.id).toBe("custom-ext");
  });
});

it("routes extension downloads through the injected proxy environment", async () => {
  const originPayload = Buffer.from("origin-bytes");
  const proxyPayload = Buffer.from("proxied-bytes");
  let originHits = 0;
  const origin = http.createServer((_request, response) => {
    originHits += 1;
    response.setHeader("content-type", "application/octet-stream");
    response.end(originPayload);
  });
  const seenProxyUrls: string[] = [];
  const proxy = http.createServer((request, response) => {
    seenProxyUrls.push(request.url ?? "");
    response.setHeader("content-type", "application/octet-stream");
    response.end(proxyPayload);
  });
  const listening = (server: http.Server) =>
    new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const close = (server: http.Server) =>
    new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  await Promise.all([listening(origin), listening(proxy)]);
  const originPort = (origin.address() as { port: number }).port;
  const proxyPort = (proxy.address() as { port: number }).port;

  let proxyEnvVars: Record<string, string> = {};
  const proxyEnv: ProxyEnvLookup = {
    get: (name) => (name in proxyEnvVars ? { value: proxyEnvVars[name]! } : undefined),
  };
  const download = (url: string) =>
    downloadExtensionBytes(url, 1024, undefined, { allowUrl: () => true, proxyEnv });

  try {
    // Uppercase-only proxy variables route the download through the proxy stub, which receives
    // the absolute-form URL of the real target instead of any direct connection. The launcher
    // also injects NODE_USE_ENV_PROXY=1 whenever a proxy is active.
    proxyEnvVars = { HTTP_PROXY: `http://127.0.0.1:${proxyPort}`, NODE_USE_ENV_PROXY: "1" };
    const proxied = await download("http://catalog.example.test/asset.zip");
    expect(proxied.equals(proxyPayload)).toBe(true);
    expect(seenProxyUrls).toEqual(["http://catalog.example.test/asset.zip"]);
    expect(originHits).toBe(0);

    // Loopback targets stay direct even with a proxy configured and the built-in env proxy on:
    // they fetch through the explicit direct dispatcher, never the proxy stub.
    const loopback = await download(`http://127.0.0.1:${originPort}/asset.zip`);
    expect(loopback.equals(originPayload)).toBe(true);
    expect(originHits).toBe(1);
    expect(seenProxyUrls).toHaveLength(1);

    // NO_PROXY hits stay direct under NODE_USE_ENV_PROXY=1 for the same reason.
    proxyEnvVars = {
      HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
      NO_PROXY: "*",
      NODE_USE_ENV_PROXY: "1",
    };
    const bypassed = await download(`http://127.0.0.1:${originPort}/asset.zip`);
    expect(bypassed.equals(originPayload)).toBe(true);
    expect(originHits).toBe(2);
    expect(seenProxyUrls).toHaveLength(1);

    // Without proxy variables the download keeps the previous direct behavior.
    proxyEnvVars = {};
    const direct = await download(`http://127.0.0.1:${originPort}/asset.zip`);
    expect(direct.equals(originPayload)).toBe(true);
    expect(originHits).toBe(3);
    expect(seenProxyUrls).toHaveLength(1);
  } finally {
    origin.closeAllConnections();
    proxy.closeAllConnections();
    await Promise.all([close(origin), close(proxy)]);
  }
});

it("resolves proxy slots with undici precedence and bypasses NO_PROXY and loopback hosts", () => {
  const env = (vars: Record<string, string>): ProxyEnvLookup => ({
    get: (name) => (name in vars ? { value: vars[name]! } : undefined),
  });
  const proxyFor = (url: string, vars: Record<string, string>) =>
    downloadProxyUrlFor(new URL(url), resolveDownloadProxySlots(env(vars)));

  // Lowercase wins over uppercase; a blank value counts as unset.
  expect(
    proxyFor("http://a.example.test/x", {
      http_proxy: "http://lower:1",
      HTTP_PROXY: "http://upper:2",
    }),
  ).toBe("http://lower:1");
  expect(
    proxyFor("http://a.example.test/x", { http_proxy: "   ", HTTP_PROXY: "http://upper:2" }),
  ).toBe("http://upper:2");

  // HTTPS falls back to ALL_PROXY and then to the HTTP proxy.
  expect(proxyFor("https://a.example.test/x", { HTTP_PROXY: "http://http:1" })).toBe(
    "http://http:1",
  );
  expect(
    proxyFor("https://a.example.test/x", {
      ALL_PROXY: "http://all:1",
      HTTP_PROXY: "http://http:1",
    }),
  ).toBe("http://all:1");
  expect(
    proxyFor("http://a.example.test/x", {
      ALL_PROXY: "http://all:1",
      HTTPS_PROXY: "http://https:1",
    }),
  ).toBe("http://all:1");

  // A rejected slot keeps its scheme direct and reports a diagnostic naming the variable.
  const socks = resolveDownloadProxySlots(env({ ALL_PROXY: "socks5://ring:1080" }));
  expect(socks.httpProxy).toBeUndefined();
  expect(socks.diagnostics).toEqual([expect.stringContaining("ALL_PROXY")]);

  // A rejected own slot does not fall back to ALL_PROXY.
  const ownRejected = resolveDownloadProxySlots(
    env({ HTTPS_PROXY: "socks5://ring:1080", ALL_PROXY: "http://all:1" }),
  );
  expect(ownRejected.httpsProxy).toBeUndefined();
  expect(ownRejected.diagnostics[0]).toContain("HTTPS_PROXY");
  expect(
    proxyFor("https://a.example.test/x", {
      HTTPS_PROXY: "socks5://ring:1080",
      ALL_PROXY: "http://all:1",
    }),
  ).toBeUndefined();

  // NO_PROXY matches hosts, subdomains, optional ports, and the * wildcard.
  const routed = "http://catalog.example.test/x";
  expect(proxyFor(routed, { HTTP_PROXY: "http://p:1", NO_PROXY: "example.test" })).toBeUndefined();
  expect(proxyFor(routed, { HTTP_PROXY: "http://p:1", NO_PROXY: ".example.test" })).toBeUndefined();
  expect(
    proxyFor(routed, { HTTP_PROXY: "http://p:1", NO_PROXY: "*.example.test" }),
  ).toBeUndefined();
  expect(
    proxyFor(routed, { HTTP_PROXY: "http://p:1", NO_PROXY: "other.test, catalog.example.test" }),
  ).toBeUndefined();
  expect(
    proxyFor("http://catalog.example.test:8443/x", {
      HTTP_PROXY: "http://p:1",
      NO_PROXY: "catalog.example.test:8443",
    }),
  ).toBeUndefined();
  expect(
    proxyFor("http://catalog.example.test:8443/x", {
      HTTP_PROXY: "http://p:1",
      NO_PROXY: "catalog.example.test:80",
    }),
  ).toBe("http://p:1");
  expect(proxyFor(routed, { HTTP_PROXY: "http://p:1", NO_PROXY: "catalog.example" })).toBe(
    "http://p:1",
  );
  expect(proxyFor(routed, { HTTP_PROXY: "http://p:1", NO_PROXY: "*" })).toBeUndefined();

  // Loopback hosts are always direct.
  expect(proxyFor("http://127.0.0.1:4400/x", { HTTP_PROXY: "http://p:1" })).toBeUndefined();
  expect(proxyFor("http://localhost:4400/x", { HTTP_PROXY: "http://p:1" })).toBeUndefined();
  expect(proxyFor("http://[::1]:4400/x", { HTTP_PROXY: "http://p:1" })).toBeUndefined();

  // NODE_USE_ENV_PROXY=0 forces direct and ignores the proxy variables without diagnostics.
  expect(
    proxyFor("http://a.example.test/x", {
      HTTP_PROXY: "http://p:1",
      NODE_USE_ENV_PROXY: "0",
    }),
  ).toBeUndefined();
  const forcedDirect = resolveDownloadProxySlots(
    env({ HTTP_PROXY: "http://p:1", ALL_PROXY: "socks5://ring:1080", NODE_USE_ENV_PROXY: " 0 " }),
  );
  expect(forcedDirect.httpProxy).toBeUndefined();
  expect(forcedDirect.httpsProxy).toBeUndefined();
  expect(forcedDirect.diagnostics).toEqual([]);
  expect(forcedDirect.envProxyActive).toBe(false);

  // NODE_USE_ENV_PROXY=1 marks the built-in env proxy active; other values leave it off.
  expect(
    resolveDownloadProxySlots(env({ HTTP_PROXY: "http://p:1", NODE_USE_ENV_PROXY: "1" }))
      .envProxyActive,
  ).toBe(true);
  expect(resolveDownloadProxySlots(env({ HTTP_PROXY: "http://p:1" })).envProxyActive).toBe(false);
  expect(resolveDownloadProxySlots(env({ NODE_USE_ENV_PROXY: "true" })).envProxyActive).toBe(false);
});

it("unwraps default-only undici namespaces emitted by code-split ESM bundles", () => {
  const fakeRuntime = {
    Agent: class FakeAgent {},
    ProxyAgent: class FakeProxyAgent {},
    fetch: () => undefined,
  };

  expect(resolveUndiciNamespace(fakeRuntime)).toEqual(fakeRuntime);
  expect(resolveUndiciNamespace({ default: fakeRuntime })).toEqual(fakeRuntime);
  expect(() => resolveUndiciNamespace({ default: {} })).toThrow(
    "Loaded undici module is missing required exports",
  );
  expect(() => resolveUndiciNamespace(undefined)).toThrow(
    "Loaded undici module is missing required exports",
  );
});
