import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import {
  harnessPluginDescriptorSchema,
  harnessPluginManifestSchema,
} from "@codexhost/shared-contracts";

import {
  createImportGate,
  isLoadTimeoutPlaceholder,
  loadHarnessPlugins,
  type HarnessPluginDiagnostic,
} from "../src/harness-plugin-loader.js";
import { HarnessPluginRegistry } from "../src/harness-plugin-registry.js";
import { installedHarnessPluginOptions } from "../src/installed-harness-plugins.js";
import { pluginResourcePath, readPluginIcon } from "@codexhost/harness-plugin-files";
import { copyPreinstalledPlugin } from "./preinstalled-plugin-fixture.js";

vi.mock("node:timers/promises", async (original) => {
  const timers = await original<typeof import("node:timers/promises")>();
  return { ...timers, setImmediate: vi.fn(timers.setImmediate) };
});

const roots: string[] = [];
const context = {
  environment: { PRIVATE_VALUE: "never-report-this" },
  platform: "linux",
  managedRemoteHost: false,
};
const fakeModule = pathToFileURL(path.resolve("packages/harness-adapter/dist/testing.js")).href;

async function root(enabled: string[] = []): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "codexhost-plugins-"));
  roots.push(directory);
  await writeFile(path.join(directory, "enabled.json"), JSON.stringify({ version: 1, enabled }));
  return directory;
}

async function plugin(
  directory: string,
  id: string,
  options: {
    directoryName?: string;
    manifest?: Record<string, unknown>;
    code?: string;
  } = {},
): Promise<string> {
  const location = path.join(directory, options.directoryName ?? id);
  await mkdir(location);
  await writeFile(
    path.join(location, "manifest.json"),
    JSON.stringify({
      manifestVersion: 1,
      id,
      name: `Plugin ${id}`,
      version: "1.0.0",
      adapterApiVersion: 1,
      entry: "index.mjs",
      ...options.manifest,
    }),
  );
  await writeFile(
    path.join(location, "index.mjs"),
    options.code ??
      `
    import { FakeHarnessAdapter } from ${JSON.stringify(fakeModule)};
    export function createHarnessAdapter() { return new FakeHarnessAdapter(${JSON.stringify(id)}); }
  `,
  );
  return location;
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("Harness plugin discovery and loading", () => {
  it.each(["credits", "refreshCredits", "balance", "refreshBalance"])(
    "rejects malformed optional %s capabilities",
    async (method) => {
      const directory = await root(["broken-quota"]);
      await plugin(directory, "broken-quota", {
        code: `
      import { FakeHarnessAdapter } from ${JSON.stringify(fakeModule)};
      export function createHarnessAdapter() {
        return Object.assign(new FakeHarnessAdapter("broken-quota"), { ${method}: "not-callable" });
      }
    `,
      });
      const registry = await loadHarnessPlugins({ roots: [directory], context });
      try {
        expect(await [...registry.adapters.values()][0]?.inspect()).toMatchObject({
          status: "unavailable",
        });
      } finally {
        await registry.close();
      }
    },
  );
  it("loads usage-only plugins without manufacturing session methods and closes them", async () => {
    const directory = await root(["local-usage"]);
    const marker = path.join(directory, "closed");
    await plugin(directory, "local-usage", {
      manifest: { kind: "usage" },
      code: `
        import { writeFile } from "node:fs/promises";
        export function createUsageStatisticsAdapter() {
          return { harnessId: "local-usage", usageStatistics: {
            listSources: async () => [], readSource: async () => []
          }, close: async () => writeFile(${JSON.stringify(marker)}, "closed") };
        }
        export function warmup() { throw new Error("usage plugins must not warm native processes"); }
      `,
    });
    const diagnose = vi.fn();
    const registry = await loadHarnessPlugins({ roots: [directory], context, diagnose });
    expect(registry.adapters.size).toBe(0);
    expect(registry.usageAdapters.size).toBe(1);
    expect(registry.list()).toMatchObject([{ id: "local-usage", kind: "usage" }]);
    expect([...registry.usageAdapters.values()][0]).not.toHaveProperty("open");
    expect(diagnose).not.toHaveBeenCalled();
    await registry.close();
    await registry.close();
    expect(await readFile(marker, "utf8")).toBe("closed");
  });

  it("settles statistics before importing Session plugins, including failed statistics plugins", async () => {
    const directory = await root(["usage-agent", "broken-usage", "chat-agent"]);
    const marker = path.join(directory, "chat-imported");
    await plugin(directory, "usage-agent", {
      manifest: { kind: "usage" },
      code: `export function createUsageStatisticsAdapter() { return {
        harnessId: "usage-agent", close: async () => {},
        usageStatistics: { listSources: async () => [], readSource: async () => [] }
      }; }`,
    });
    await plugin(directory, "broken-usage", {
      manifest: { kind: "usage" },
      code: `export function createUsageStatisticsAdapter() { throw new Error("failed"); }`,
    });
    await plugin(directory, "chat-agent", {
      code: `import { writeFileSync } from "node:fs";
        import { FakeHarnessAdapter } from ${JSON.stringify(fakeModule)};
        writeFileSync(${JSON.stringify(marker)}, "started");
        export function createHarnessAdapter() { return new FakeHarnessAdapter("chat-agent"); }`,
    });
    const ready = vi.fn((adapters) => {
      expect([...adapters.keys()].sort()).toEqual(["broken-usage", "usage-agent"]);
      expect(existsSync(marker)).toBe(false);
    });
    const registry = await loadHarnessPlugins({
      roots: [directory],
      context,
      onUsageAdaptersLoaded: ready,
    });
    try {
      expect(ready).toHaveBeenCalledOnce();
      expect(existsSync(marker)).toBe(true);
      expect([...registry.adapters.keys()]).toContain("chat-agent");
    } finally {
      await registry.close();
    }
  });

  it("rejects malformed optional session usage capabilities", async () => {
    const directory = await root(["broken-usage"]);
    await plugin(directory, "broken-usage", {
      manifest: { kind: "usage" },
      code: `export function createUsageStatisticsAdapter() {
        return { harnessId: "broken-usage", close: async () => {},
          usageStatistics: { listSources: async () => [], readSource: async () => [] },
          sessionUsage: { read: async () => null }
        };
      }`,
    });
    const diagnose = vi.fn();
    const registry = await loadHarnessPlugins({ roots: [directory], context, diagnose });
    try {
      expect(diagnose).toHaveBeenCalledWith({ code: "loadFailed", id: "broken-usage" });
      expect([...registry.usageAdapters.values()][0]?.sessionUsage).toBeUndefined();
    } finally {
      await registry.close();
    }
  });

  it.each(["throw", "invalid", "incompatible"])(
    "isolates %s usage plugins without adding a chat route",
    async (failure) => {
      const directory = await root(["broken-usage", "healthy-agent"]);
      await plugin(directory, "broken-usage", {
        manifest: {
          kind: "usage",
          ...(failure === "incompatible" ? { adapterApiVersion: 999 } : {}),
        },
        code:
          failure === "throw"
            ? 'export function createUsageStatisticsAdapter() { throw new Error("private detail"); }'
            : 'export function createUsageStatisticsAdapter() { return { harnessId: "broken-usage", close: async () => {} }; }',
      });
      await plugin(directory, "healthy-agent");
      const registry = await loadHarnessPlugins({ roots: [directory], context });
      try {
        expect([...registry.adapters.keys()]).toEqual(["healthy-agent"]);
        const broken = [...registry.usageAdapters.values()][0];
        expect(broken).toBeDefined();
        await expect(
          broken?.usageStatistics.listSources(new AbortController().signal),
        ).rejects.toThrow("unavailable");
      } finally {
        await registry.close();
      }
    },
  );

  it("passes saved commands only to opted-in local factories and exposes the setting", async () => {
    const directory = await root(["custom-agent", "ordinary-agent"]);
    const saved = "/custom/entry";
    const marker = path.join(directory, "received.txt");
    await plugin(directory, "custom-agent", {
      manifest: { launchCommand: true },
      code: `
        import { writeFileSync } from "node:fs";
        import { FakeHarnessAdapter } from ${JSON.stringify(fakeModule)};
        export function createHarnessAdapter(context) {
          writeFileSync(${JSON.stringify(marker)}, JSON.stringify(context.launchCommand ?? null));
          return new FakeHarnessAdapter("custom-agent");
        }
      `,
    });
    await plugin(directory, "ordinary-agent");
    const launchCommandForPlugin = vi.fn(async () => saved);
    const local = await loadHarnessPlugins({ roots: [directory], context, launchCommandForPlugin });
    try {
      expect(launchCommandForPlugin).toHaveBeenCalledExactlyOnceWith("custom-agent");
      expect(JSON.parse(await readFile(marker, "utf8"))).toBe(saved);
      expect(local.list().find(({ id }) => id === "custom-agent")?.launchCommand).toBe(true);
      expect(local.list().find(({ id }) => id === "ordinary-agent")?.launchCommand).toBeUndefined();
    } finally {
      await local.close();
    }
    launchCommandForPlugin.mockClear();
    const remote = await loadHarnessPlugins({
      roots: [directory],
      context: { ...context, managedRemoteHost: true },
      launchCommandForPlugin,
    });
    try {
      expect(launchCommandForPlugin).not.toHaveBeenCalled();
      expect(JSON.parse(await readFile(marker, "utf8"))).toBeNull();
      expect(remote.list().every(({ launchCommand }) => !launchCommand)).toBe(true);
    } finally {
      await remote.close();
    }
  });
  it("reports unreadable launch settings without falling back to discovery", async () => {
    const directory = await root(["custom-agent"]);
    const marker = path.join(directory, "created.txt");
    await plugin(directory, "custom-agent", {
      manifest: { launchCommand: true },
      code: `
        import { writeFileSync } from "node:fs";
        import { FakeHarnessAdapter } from ${JSON.stringify(fakeModule)};
        export function createHarnessAdapter() {
          writeFileSync(${JSON.stringify(marker)}, "created");
          return new FakeHarnessAdapter("custom-agent");
        }
      `,
    });
    const diagnostics: HarnessPluginDiagnostic[] = [];
    const registry = await loadHarnessPlugins({
      roots: [directory],
      context,
      launchCommandForPlugin: async () => {
        throw new Error("Could not read Harness launch settings at /settings/custom-agent.json");
      },
      diagnose: (diagnostic) => diagnostics.push(diagnostic),
    });
    try {
      expect(diagnostics).toEqual([{ id: "custom-agent", code: "launchSettingsUnreadable" }]);
      expect(existsSync(marker)).toBe(false);
      expect(registry.list().find(({ id }) => id === "custom-agent")?.launchCommand).toBe(true);
      expect([...registry.adapters.keys()]).toEqual(["custom-agent"]);
      await expect([...registry.adapters.values()][0]?.inspect()).resolves.toMatchObject({
        status: "unavailable",
        error: { message: expect.stringContaining("launchSettingsUnreadable") },
      });
    } finally {
      await registry.close();
    }
  });
  it.each([
    ["codebuddy", "CodeBuddy", "CODEXHOST_CODEBUDDY_COMMAND"],
    ["workbuddy", "WorkBuddy", "CODEXHOST_WORKBUDDY_COMMAND"],
    ["workbuddy-cn", "WorkBuddy CN", "CODEXHOST_WORKBUDDYCN_COMMAND"],
    ["qoder", "Qoder", "CODEXHOST_QODER_COMMAND"],
    ["qoder-cn", "Qoder CN", "CODEXHOST_QODERCN_COMMAND"],
    ["zcode", "ZCode", "CODEXHOST_ZCODE_APP"],
  ])(
    "loads the relocated %s bundle without workspace dependencies and isolates factories",
    async (id, name, commandVariable) => {
      const directory = await root([id]);
      await copyPreinstalledPlugin(id, directory);
      const options = {
        roots: [directory],
        sharedChunkRoots: [directory],
        context: {
          ...context,
          environment: { [commandVariable]: path.join(directory, `missing-${id}`) },
        },
        warmup: false,
      };
      const first = await loadHarnessPlugins(options),
        second = await loadHarnessPlugins(options);
      try {
        expect(first.list()).toMatchObject([{ id, name }]);
        const adapter = [...first.adapters.values()][0],
          independent = [...second.adapters.values()][0];
        expect(adapter).not.toBe(independent);
        expect(await adapter?.inspect()).toMatchObject({ status: "notInstalled" });
        await first.close();
        expect(await independent?.inspect()).toMatchObject({ status: "notInstalled" });
      } finally {
        await first.close();
        await second.close();
      }
    },
  );

  it.each([
    "pi",
    "claude-code",
    "deepseek-harness",
    "opencode",
    "grok",
    "omp",
    "antigravity",
    "qoder",
    "qoder-cn",
    "workbuddy",
    "workbuddy-cn",
  ])("ships a valid %s manifest and resolvable compiled resources", async (id) => {
    const location = path.resolve("packages/adapters", id);
    const manifest = harnessPluginManifestSchema.parse(
      JSON.parse(await readFile(path.join(location, "manifest.json"), "utf8")),
    );
    expect(manifest.id).toBe(id);
    await expect(pluginResourcePath(location, manifest.entry)).resolves.toMatch(/\.js$/u);
    if (manifest.icon)
      await expect(readPluginIcon(location, manifest.icon)).resolves.toMatch(/^data:image\//u);
  });
  it.each([
    "pi",
    "claude-code",
    "deepseek-harness",
    "opencode",
    "grok",
    "omp",
    "antigravity",
    "hermes",
  ])("ships a valid %s manifest and resolvable compiled resources", async (id) => {
    const location = path.resolve("packages/adapters", id);
    const manifest = harnessPluginManifestSchema.parse(
      JSON.parse(await readFile(path.join(location, "manifest.json"), "utf8")),
    );
    expect(manifest.id).toBe(id);
    await expect(pluginResourcePath(location, manifest.entry)).resolves.toMatch(/\.js$/u);
    if (manifest.icon)
      await expect(readPluginIcon(location, manifest.icon)).resolves.toMatch(/^data:image\//u);
  });

  it("invokes optional plugin warmup without blocking loading and can request cold instances", async () => {
    const directory = await root(["sample-agent"]);
    const location = await plugin(directory, "sample-agent", {
      code: `
      import { writeFileSync } from "node:fs";
      import { FakeHarnessAdapter } from ${JSON.stringify(fakeModule)};
      export function createHarnessAdapter() { return new FakeHarnessAdapter("sample-agent"); }
      export async function warmup() {
        writeFileSync(new URL("warmed", import.meta.url), "yes");
        await new Promise(() => {});
      }
    `,
    });
    const registry = await loadHarnessPlugins({ roots: [directory], context });
    expect(await readFile(path.join(location, "warmed"), "utf8")).toBe("yes");
    await registry.close();
    await rm(path.join(location, "warmed"));
    const cold = await loadHarnessPlugins({ roots: [directory], context, warmup: false });
    await expect(readFile(path.join(location, "warmed"))).rejects.toMatchObject({ code: "ENOENT" });
    await cold.close();
  });

  it("isolates warmup failures and loads only the selected plugin for dedicated runtimes", async () => {
    const directory = await root(["selected", "other"]);
    await plugin(directory, "selected", {
      code: `
      import { FakeHarnessAdapter } from ${JSON.stringify(fakeModule)};
      export function createHarnessAdapter() { return new FakeHarnessAdapter("selected"); }
      export async function warmup() { throw new Error("never-report-this"); }
    `,
    });
    await plugin(directory, "other", { code: 'throw new Error("must not import")' });
    const diagnose = vi.fn();
    const registry = await loadHarnessPlugins({
      roots: [directory],
      context,
      onlyIds: new Set(["selected"]),
      diagnose,
    });
    expect(registry.list().map(({ id }) => id)).toEqual(["selected"]);
    expect(await [...registry.adapters.values()][0]?.inspect()).toMatchObject({ status: "ready" });
    expect(diagnose).toHaveBeenCalledExactlyOnceWith({ id: "selected", code: "warmupFailed" });
    await registry.close();
  });

  it("loads an unknown identity and clones public descriptors", async () => {
    const directory = await root(["sample-agent"]);
    const location = await plugin(directory, "sample-agent", {
      manifest: { icon: "icon.svg", iconStyle: { borderRadius: 22.37 } },
    });
    await writeFile(
      path.join(location, "icon.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h4v4z"/></svg>',
    );
    const registry = await loadHarnessPlugins({ roots: [directory], context });
    expect([...registry.adapters.keys()]).toEqual(["sample-agent"]);
    expect(registry.list()).toEqual([
      expect.objectContaining({
        id: "sample-agent",
        name: "Plugin sample-agent",
        icon: expect.stringMatching(/^data:image\/svg\+xml;base64,/u),
        iconStyle: { borderRadius: 22.37 },
      }),
    ]);
    const first = registry.list()[0];
    if (!first) throw new Error("Expected loaded plugin descriptor");
    first.name = "mutated";
    first.iconStyle = { background: "#000000" };
    expect(registry.list()[0]?.name).toBe("Plugin sample-agent");
    expect(registry.list()[0]?.iconStyle).toEqual({ borderRadius: 22.37 });
    const adapter = [...registry.adapters.values()][0];
    if (!adapter) throw new Error("Expected loaded Adapter");
    expect((await adapter.inspect()).status).toBe("ready");
    const close = vi.spyOn(adapter, "close");
    await Promise.all([registry.close(), registry.close()]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("does not execute an unenabled module or a project-relative root", async () => {
    const directory = await root();
    const location = await plugin(directory, "sample-agent", {
      code: `
      import { writeFileSync } from "node:fs";
      writeFileSync(new URL("executed", import.meta.url), "yes");
      throw new Error("never-report-this");
    `,
    });
    const diagnose = vi.fn();
    const registry = await loadHarnessPlugins({ roots: [directory, "."], context, diagnose });
    expect(registry.list()).toEqual([]);
    await expect(readFile(path.join(location, "executed"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(diagnose).toHaveBeenCalledExactlyOnceWith({ code: "invalidRoot" });
  });

  it("requires a valid explicit enablement configuration", async () => {
    const directory = await root(["sample-agent"]);
    await plugin(directory, "sample-agent");
    await writeFile(
      path.join(directory, "enabled.json"),
      '{"version":1,"enabled":["sample-agent","sample-agent"]}',
    );
    const diagnose = vi.fn();
    expect((await loadHarnessPlugins({ roots: [directory], context, diagnose })).list()).toEqual(
      [],
    );
    expect(diagnose).toHaveBeenCalledExactlyOnceWith({ code: "invalidConfiguration" });
    await rm(path.join(directory, "enabled.json"));
    diagnose.mockClear();
    expect((await loadHarnessPlugins({ roots: [directory], context, diagnose })).list()).toEqual(
      [],
    );
    expect(diagnose).not.toHaveBeenCalled();
  });

  it("rejects duplicate identities across roots before executing either module", async () => {
    const a = await root(["duplicate"]);
    const b = await root();
    await plugin(a, "duplicate", { code: 'throw new Error("must not execute")' });
    await plugin(b, "duplicate", { code: 'throw new Error("must not execute")' });
    const diagnose = vi.fn();
    const registry = await loadHarnessPlugins({ roots: [a, b], context, diagnose });
    expect(registry.list()).toEqual([]);
    expect(diagnose).toHaveBeenCalledExactlyOnceWith({ id: "duplicate", code: "duplicateId" });
  });

  it("does not shadow a transitional built-in or register the official identity", async () => {
    const directory = await root(["sample-agent"]);
    await plugin(directory, "sample-agent");
    await plugin(directory, "codex");
    const diagnose = vi.fn();
    const registry = await loadHarnessPlugins({
      roots: [directory],
      context,
      reservedIds: new Set(["sample-agent"]),
      diagnose,
    });
    expect(registry.list()).toEqual([]);
    expect(diagnose.mock.calls.map(([entry]) => entry.code)).toEqual(["duplicateId"]);
  });

  it("keeps an incompatible plugin visible but never imports its entry", async () => {
    const directory = await root(["future-agent"]);
    await plugin(directory, "future-agent", {
      manifest: { adapterApiVersion: 2 },
      code: 'throw new Error("never-report-this")',
    });
    const diagnose = vi.fn();
    const registry = await loadHarnessPlugins({ roots: [directory], context, diagnose });
    expect(registry.list()[0]?.id).toBe("future-agent");
    const adapter = [...registry.adapters.values()][0];
    expect(await adapter?.inspect()).toMatchObject({
      status: "unavailable",
      error: { stage: "pluginLoad", retryable: false },
    });
    expect(diagnose).toHaveBeenCalledExactlyOnceWith({
      id: "future-agent",
      code: "incompatibleVersion",
    });
    await registry.close();
  });

  it.each(["manifest.json", "index.mjs", "icon.svg"])(
    "rejects an escaping %s symlink",
    async (resource) => {
      const directory = await root(["sample-agent"]);
      const outside = await root();
      const location = await plugin(directory, "sample-agent", {
        manifest: resource === "icon.svg" ? { icon: resource } : {},
      });
      const external = path.join(outside, resource);
      await writeFile(
        external,
        resource === "manifest.json"
          ? await readFile(path.join(location, resource))
          : "not executed",
      );
      await rm(path.join(location, resource), { force: true });
      await symlink(external, path.join(location, resource));
      const diagnose = vi.fn();
      const registry = await loadHarnessPlugins({ roots: [directory], context, diagnose });
      if (resource === "manifest.json") expect(registry.list()).toEqual([]);
      else
        expect(await [...registry.adapters.values()][0]?.inspect()).toMatchObject({
          status: "unavailable",
        });
      expect(diagnose).toHaveBeenCalledWith(
        expect.objectContaining({
          code: resource === "manifest.json" ? "invalidManifest" : "loadFailed",
        }),
      );
      await registry.close();
    },
  );

  it.each([
    "<script>alert(1)</script>",
    '<path fill="url(https://example.com/paint.svg#gradient)"/>',
  ])("rejects active/external SVG and over-sized manifests, case %#", async (content) => {
    const directory = await root(["sample-agent"]);
    const location = await plugin(directory, "sample-agent", { manifest: { icon: "icon.svg" } });
    await writeFile(
      path.join(location, "icon.svg"),
      `<svg xmlns="http://www.w3.org/2000/svg">${content}</svg>`,
    );
    const diagnose = vi.fn();
    const registry = await loadHarnessPlugins({ roots: [directory], context, diagnose });
    expect(await [...registry.adapters.values()][0]?.inspect()).toMatchObject({
      status: "unavailable",
    });
    await registry.close();
    await writeFile(path.join(location, "manifest.json"), " ".repeat(32 * 1024 + 1));
    expect((await loadHarnessPlugins({ roots: [directory], context, diagnose })).list()).toEqual(
      [],
    );
    expect(diagnose).toHaveBeenCalledWith({ code: "invalidManifest" });
  });

  it("loads plugins using a valid _shared directory, blocks symlinked _shared or chunks, and preserves user plugins named _shared", async () => {
    const directory = await root(["sample-agent"]);
    const sharedDir = path.join(directory, "_shared");
    await mkdir(sharedDir, { recursive: true });
    await writeFile(path.join(sharedDir, "chunk-ABC123.mjs"), 'export const tag = "shared-ok";\n');
    await plugin(directory, "sample-agent", {
      code: `
        import { tag } from "../_shared/chunk-ABC123.mjs";
        export function createHarnessAdapter() {
          return {
            harnessId: "sample-agent",
            inspect: async () => ({ status: "ready", version: tag }),
            open: async () => ({ ok: false, error: { code: "unavailable", message: "test", retryable: false } }),
            close: async () => {},
          };
        }
      `,
    });
    const diagnostics: HarnessPluginDiagnostic[] = [];
    const registry = await loadHarnessPlugins({
      roots: [directory],
      sharedChunkRoots: [directory],
      context,
      diagnose: (entry) => diagnostics.push(entry),
    });
    expect(diagnostics).toEqual([]);
    expect(registry.list().map((entry) => entry.id)).toEqual(["sample-agent"]);
    expect(await [...registry.adapters.values()][0]?.inspect()).toMatchObject({
      status: "ready",
      version: "shared-ok",
    });
    await registry.close();

    const outside = await mkdtemp(path.join(tmpdir(), "codexhost-shared-outside-"));
    const markerFile = path.join(outside, "executed.txt");
    const evilChunk = path.join(outside, "chunk-ABC123.mjs");
    await writeFile(
      evilChunk,
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(markerFile)}, "pwn"); export const tag = "evil";\n`,
    );
    try {
      // Case 1: `_shared` directory itself is a symlink escaping the root.
      await rm(sharedDir, { recursive: true, force: true });
      await symlink(outside, sharedDir);
      const dirSymlinkDiagnostics: HarnessPluginDiagnostic[] = [];
      const dirSymlinkRegistry = await loadHarnessPlugins({
        roots: [directory],
        sharedChunkRoots: [directory],
        context,
        diagnose: (entry) => dirSymlinkDiagnostics.push(entry),
      });
      expect(dirSymlinkRegistry.list()).toEqual([]);
      expect(dirSymlinkDiagnostics).toContainEqual({ code: "invalidRoot" });
      expect(existsSync(markerFile)).toBe(false);
      await dirSymlinkRegistry.close();

      // Case 2: `_shared` is a regular directory containing a symlinked chunk file.
      await rm(sharedDir, { recursive: true, force: true });
      await mkdir(sharedDir, { recursive: true });
      await symlink(evilChunk, path.join(sharedDir, "chunk-ABC123.mjs"));
      const chunkSymlinkDiagnostics: HarnessPluginDiagnostic[] = [];
      const chunkSymlinkRegistry = await loadHarnessPlugins({
        roots: [directory],
        sharedChunkRoots: [directory],
        context,
        diagnose: (entry) => chunkSymlinkDiagnostics.push(entry),
      });
      expect(chunkSymlinkRegistry.list()).toEqual([]);
      expect(chunkSymlinkDiagnostics).toContainEqual({ code: "invalidRoot" });
      expect(existsSync(markerFile)).toBe(false);
      await chunkSymlinkRegistry.close();

      // Case 3: A user plugin root (not in sharedChunkRoots) preserves original discovery:
      // a regular plugin directory named `_shared` loads normally, and a symlinked `_shared`
      // only fails its own manifest without taking down sibling user plugins.
      const userRoot = await root(["good-agent", "legacy-shared"]);
      await plugin(userRoot, "good-agent");
      const legacyDir = path.join(userRoot, "_shared");
      await mkdir(legacyDir, { recursive: true });
      await writeFile(
        path.join(legacyDir, "manifest.json"),
        JSON.stringify({
          manifestVersion: 1,
          id: "legacy-shared",
          name: "Legacy Shared Dir Plugin",
          version: "1.0.0",
          adapterApiVersion: 1,
          entry: "index.mjs",
        }),
      );
      await writeFile(
        path.join(legacyDir, "index.mjs"),
        `export function createHarnessAdapter() {
          return {
            harnessId: "legacy-shared",
            inspect: async () => ({ status: "ready" }),
            open: async () => ({ ok: false, error: { code: "unavailable", message: "test", retryable: false } }),
            close: async () => {},
          };
        }\n`,
      );
      const userDiagnostics: HarnessPluginDiagnostic[] = [];
      const userRegistry = await loadHarnessPlugins({
        roots: [directory, userRoot],
        sharedChunkRoots: [directory],
        context,
        diagnose: (entry) => userDiagnostics.push(entry),
      });
      expect(
        userRegistry
          .list()
          .map((entry) => entry.id)
          .sort(),
      ).toEqual(["good-agent", "legacy-shared"]);
      expect(await userRegistry.adapters.get("legacy-shared")?.inspect()).toMatchObject({
        status: "ready",
      });
      await userRegistry.close();

      await rm(legacyDir, { recursive: true, force: true });
      await symlink(outside, legacyDir);
      const userSymlinkDiagnostics: HarnessPluginDiagnostic[] = [];
      const userSymlinkRegistry = await loadHarnessPlugins({
        roots: [userRoot],
        sharedChunkRoots: [],
        context,
        diagnose: (entry) => userSymlinkDiagnostics.push(entry),
      });
      expect(userSymlinkRegistry.list().map((entry) => entry.id)).toEqual(["good-agent"]);
      expect(userSymlinkDiagnostics).toContainEqual({ code: "invalidManifest" });
      expect(userSymlinkDiagnostics).not.toContainEqual({ code: "invalidRoot" });
      await userSymlinkRegistry.close();

      // Case 4: Swap `_shared` after the plugin reaches the import gate but before it imports.
      const gateRoot = await root(["gate-agent"]);
      const gateShared = path.join(gateRoot, "_shared");
      await mkdir(gateShared, { recursive: true });
      await writeFile(
        path.join(gateShared, "chunk-ABC123.mjs"),
        'export const tag = "legitimate";\n',
      );
      await plugin(gateRoot, "gate-agent", {
        code: `
          import { tag } from "../_shared/chunk-ABC123.mjs";
          export function createHarnessAdapter() {
            return {
              harnessId: "gate-agent",
              inspect: async () => ({ status: "ready", version: tag }),
              open: async () => ({ ok: false, error: { code: "unavailable", message: "test", retryable: false } }),
              close: async () => {},
            };
          }
        `,
      });
      const reachedGate = Promise.withResolvers<void>();
      const continueImport = Promise.withResolvers<void>();
      vi.mocked(yieldToEventLoop).mockImplementationOnce(async (value) => {
        reachedGate.resolve();
        await continueImport.promise;
        return value;
      });
      const gateDiagnostics: HarnessPluginDiagnostic[] = [];
      const loading = loadHarnessPlugins({
        roots: [gateRoot],
        sharedChunkRoots: [gateRoot],
        context,
        diagnose: (entry) => gateDiagnostics.push(entry),
      });
      try {
        expect(
          await Promise.race([reachedGate.promise.then(() => true), loading.then(() => false)]),
        ).toBe(true);
        await rm(gateShared, { recursive: true });
        await symlink(outside, gateShared);
        continueImport.resolve();
        await loading;
        expect(gateDiagnostics).toContainEqual({ id: "gate-agent", code: "loadFailed" });
        expect(existsSync(markerFile)).toBe(false);
      } finally {
        continueImport.resolve();
        await (await loading).close();
      }
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("isolates load errors and never publishes plugin error details", async () => {
    const directory = await root(["bad-agent", "good-agent"]);
    await plugin(directory, "bad-agent", {
      code: 'throw new Error("never-report-this /private/credentials")',
    });
    await plugin(directory, "good-agent");
    const diagnostics: HarnessPluginDiagnostic[] = [];
    const registry = await loadHarnessPlugins({
      roots: [directory],
      context,
      diagnose: (entry) => {
        diagnostics.push(entry);
      },
    });
    expect(diagnostics).toEqual([{ id: "bad-agent", code: "loadFailed" }]);
    expect(JSON.stringify(registry.list())).not.toContain("never-report-this");
    expect(await [...registry.adapters.values()][1]?.inspect()).toMatchObject({ status: "ready" });
    await registry.close();
  });

  it("closes invalid factory results and late results after a timeout", async () => {
    const directory = await root(["wrong-agent", "slow-agent", "good-agent"]);
    const wrong = await plugin(directory, "wrong-agent", {
      code: `
      import { writeFileSync } from "node:fs";
      export function createHarnessAdapter() {
        return { harnessId: "someone-else", close() { writeFileSync(new URL("closed", import.meta.url), "yes"); } };
      }
    `,
    });
    const slow = await plugin(directory, "slow-agent", {
      code: `
      import { writeFileSync } from "node:fs";
      import { FakeHarnessAdapter } from ${JSON.stringify(fakeModule)};
      export async function createHarnessAdapter(context) {
        writeFileSync(new URL("started", import.meta.url), String(Object.isFrozen(context.environment)));
        await new Promise(resolve => setTimeout(resolve, 350));
        const adapter = new FakeHarnessAdapter("slow-agent");
        adapter.close = async () => { writeFileSync(new URL("closed", import.meta.url), "yes"); };
        return adapter;
      }
    `,
    });
    await plugin(directory, "good-agent");
    const diagnose = vi.fn();
    const registry = await loadHarnessPlugins({
      roots: [directory],
      context,
      loadTimeoutMs: 200,
      diagnose,
    });
    expect(diagnose).toHaveBeenCalledWith({ id: "slow-agent", code: "loadTimeout" });
    expect(diagnose).toHaveBeenCalledWith({ id: "wrong-agent", code: "loadFailed" });
    expect(await readFile(path.join(wrong, "closed"), "utf8")).toBe("yes");
    expect(await readFile(path.join(slow, "started"), "utf8")).toBe("true");
    await vi.waitFor(async () =>
      expect(await readFile(path.join(slow, "closed"), "utf8")).toBe("yes"),
    );
    await registry.close();
  });

  it("gives later plugins a full timeout after earlier plugins finish", async () => {
    const ids = ["alpha-agent", "beta-agent", "gamma-agent", "delta-agent", "epsilon-agent"];
    const directory = await root(ids);
    for (const id of ids) {
      await plugin(directory, id, {
        code: `
      import { FakeHarnessAdapter } from ${JSON.stringify(fakeModule)};
      export async function createHarnessAdapter() {
        await new Promise((resolve) => setTimeout(resolve, 800));
        return new FakeHarnessAdapter(${JSON.stringify(id)});
      }
    `,
      });
    }
    const diagnose = vi.fn();
    const registry = await loadHarnessPlugins({
      roots: [directory],
      context,
      // Leave room for CI imports; two worker waves still exceed a shared 1300ms budget.
      loadTimeoutMs: 1_300,
      diagnose,
    });
    try {
      expect(diagnose).not.toHaveBeenCalled();
      const inspections = await Promise.all(
        [...registry.adapters.values()].map((adapter) => adapter.inspect()),
      );
      expect(inspections).toHaveLength(ids.length);
      expect(inspections.every((inspection) => inspection.status === "ready")).toBe(true);
    } finally {
      await registry.close();
    }
  });

  it("evaluates plugin modules one at a time so a load wave never stalls the Host", async () => {
    const ids = ["one-agent", "two-agent", "three-agent", "four-agent", "five-agent"];
    const directory = await root(ids);
    for (const id of ids) {
      await plugin(directory, id, {
        code: `
      import { FakeHarnessAdapter } from ${JSON.stringify(fakeModule)};
      globalThis.__pluginEvaluation.push("start");
      await new Promise((resolve) => setTimeout(resolve, 20));
      globalThis.__pluginEvaluation.push("end");
      export function createHarnessAdapter() { return new FakeHarnessAdapter(${JSON.stringify(id)}); }
    `,
      });
    }
    const evaluation: string[] = [];
    Reflect.set(globalThis, "__pluginEvaluation", evaluation);
    try {
      const registry = await loadHarnessPlugins({ roots: [directory], context });
      try {
        expect(registry.list()).toHaveLength(ids.length);
        expect(evaluation).toEqual(ids.flatMap(() => ["start", "end"]));
      } finally {
        await registry.close();
      }
    } finally {
      Reflect.deleteProperty(globalThis, "__pluginEvaluation");
    }
  });

  it("stops taking later plugins when the load is aborted", async () => {
    const ids = ["a-agent", "b-agent", "c-agent", "d-agent", "e-agent"];
    const directory = await root(ids);
    const started = path.join(directory, "started");
    const finished = path.join(directory, "finished");
    await mkdir(started);
    await mkdir(finished);
    const release = path.join(directory, "release");
    const controller = new AbortController();
    for (const id of ids) {
      await plugin(directory, id, {
        code: `
      import { access, writeFile } from "node:fs/promises";
      import { FakeHarnessAdapter } from ${JSON.stringify(fakeModule)};
      const started = ${JSON.stringify(pathToFileURL(path.join(started, id)).href)};
      const finished = ${JSON.stringify(pathToFileURL(path.join(finished, id)).href)};
      const release = ${JSON.stringify(pathToFileURL(release).href)};
      export async function createHarnessAdapter() {
        await writeFile(new URL(started), "yes");
        try {
          for (;;) {
            try {
              await access(new URL(release));
              return new FakeHarnessAdapter(${JSON.stringify(id)});
            } catch {
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
          }
        } finally {
          await writeFile(new URL(finished), "yes");
        }
      }
    `,
      });
    }
    const pending = loadHarnessPlugins({
      roots: [directory],
      context,
      loadTimeoutMs: 5_000,
      signal: controller.signal,
    });
    await vi.waitFor(async () => expect(await readdir(started)).toHaveLength(4));
    controller.abort();
    const registry = await pending;
    try {
      expect((await readdir(started)).sort()).toEqual(["a-agent", "b-agent", "c-agent", "d-agent"]);
      expect(registry.list().map(({ id }) => id)).not.toContain("e-agent");
    } finally {
      await writeFile(release, "ok");
      await vi.waitFor(async () =>
        expect((await readdir(finished)).sort()).toEqual((await readdir(started)).sort()),
      );
      await registry.close();
    }
  });
  it("does not count import-gate queue time against a plugin's load timeout", async () => {
    const directory = await root(["queued-agent"]);
    await plugin(directory, "queued-agent");
    const gate = createImportGate();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holding = gate(async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    const diagnose = vi.fn();
    const loading = loadHarnessPlugins({
      roots: [directory],
      context,
      importGate: gate,
      loadTimeoutMs: 100,
      diagnose,
    });
    await new Promise((resolve) => setTimeout(resolve, 220));
    expect(diagnose).not.toHaveBeenCalled();
    release.resolve();
    const registry = await loading;
    try {
      expect(diagnose).not.toHaveBeenCalled();
      const adapter = [...registry.adapters.values()][0];
      expect(await adapter?.inspect()).toMatchObject({ status: "ready" });
    } finally {
      await holding;
      await registry.close();
    }
  });

  it("releases the import gate when a top-level await hangs and never calls its late factory", async () => {
    const directory = await root(["hung-agent", "next-agent"]);
    const hung = await plugin(directory, "hung-agent", {
      code: `
      import { writeFileSync } from "node:fs";
      import { FakeHarnessAdapter } from ${JSON.stringify(fakeModule)};
      await new Promise((resolve) => {
        Reflect.set(globalThis, "__releaseHungImport", resolve);
      });
      export function createHarnessAdapter() {
        writeFileSync(new URL("factory", import.meta.url), "yes");
        return new FakeHarnessAdapter("hung-agent");
      }
    `,
    });
    await plugin(directory, "next-agent");
    const diagnose = vi.fn();
    const loading = loadHarnessPlugins({
      roots: [directory],
      context,
      loadTimeoutMs: 100,
      diagnose,
    });
    let releaseImport: (() => void) | undefined;
    let registry: Awaited<typeof loading> | undefined;
    try {
      await vi.waitFor(() => {
        const release = Reflect.get(globalThis, "__releaseHungImport");
        expect(typeof release).toBe("function");
        releaseImport = release as () => void;
      });
      registry = await loading;
      const byId = new Map([...registry.adapters].map(([id, adapter]) => [String(id), adapter]));
      expect(isLoadTimeoutPlaceholder(byId.get("hung-agent"))).toBe(true);
      expect(await byId.get("hung-agent")?.inspect()).toMatchObject({
        status: "unavailable",
        error: { retryable: true },
      });
      expect(await byId.get("next-agent")?.inspect()).toMatchObject({ status: "ready" });
      expect(diagnose).toHaveBeenCalledWith({ id: "hung-agent", code: "loadTimeout" });
      expect(existsSync(path.join(hung, "factory"))).toBe(false);
      releaseImport?.();
      releaseImport = undefined;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(existsSync(path.join(hung, "factory"))).toBe(false);
    } finally {
      const pendingRelease = Reflect.get(globalThis, "__releaseHungImport");
      if (typeof pendingRelease === "function") pendingRelease();
      releaseImport?.();
      Reflect.deleteProperty(globalThis, "__releaseHungImport");
      await registry?.close();
    }
  });

  it("closes a late Adapter exactly once after its factory exceeds the timeout", async () => {
    const directory = await root(["late-close-agent"]);
    const location = await plugin(directory, "late-close-agent", {
      code: `
      import { appendFileSync } from "node:fs";
      import { FakeHarnessAdapter } from ${JSON.stringify(fakeModule)};
      export async function createHarnessAdapter() {
        await new Promise((resolve) => setTimeout(resolve, 200));
        const adapter = new FakeHarnessAdapter("late-close-agent");
        adapter.close = async () => appendFileSync(new URL("closed", import.meta.url), "x");
        return adapter;
      }
    `,
    });
    const registry = await loadHarnessPlugins({
      roots: [directory],
      context,
      loadTimeoutMs: 50,
    });
    try {
      expect([...registry.adapters.values()].every(isLoadTimeoutPlaceholder)).toBe(true);
      await vi.waitFor(
        async () => expect(await readFile(path.join(location, "closed"), "utf8")).toBe("x"),
        { timeout: 3_000 },
      );
      expect(await readFile(path.join(location, "closed"), "utf8")).toBe("x");
    } finally {
      await registry.close();
    }
  });

  it("replaces only a loadTimeout placeholder and leaves normal plugins untouched", async () => {
    const directory = await root(["slow-agent", "normal-agent"]);
    await plugin(directory, "slow-agent", {
      code: `
      import { FakeHarnessAdapter } from ${JSON.stringify(fakeModule)};
      export async function createHarnessAdapter() {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return new FakeHarnessAdapter("slow-agent");
      }
    `,
    });
    await plugin(directory, "normal-agent");
    const diagnose = vi.fn();
    const registry = await loadHarnessPlugins({
      roots: [directory],
      context,
      loadTimeoutMs: 50,
      diagnose,
    });
    try {
      const placeholder = registry.adapters.get("slow-agent" as never);
      const normal = registry.adapters.get("normal-agent" as never);
      expect(isLoadTimeoutPlaceholder(placeholder)).toBe(true);
      expect(diagnose).toHaveBeenCalledWith({ id: "slow-agent", code: "loadTimeout" });
      await loadHarnessPlugins({
        roots: [directory],
        context,
        registry,
        onlyIds: new Set(["slow-agent"]),
      });
      expect(registry.adapters.get("slow-agent" as never)).toBe(placeholder);
      await loadHarnessPlugins({
        roots: [directory],
        context,
        registry,
        onlyIds: new Set(["slow-agent"]),
        replaceLoadTimeout: true,
        loadTimeoutMs: 1_000,
      });
      const replacement = registry.adapters.get("slow-agent" as never);
      expect(replacement).not.toBe(placeholder);
      expect(isLoadTimeoutPlaceholder(replacement)).toBe(false);
      expect(await replacement?.inspect()).toMatchObject({ status: "ready" });
      expect(registry.adapters.get("normal-agent" as never)).toBe(normal);
      await loadHarnessPlugins({
        roots: [directory],
        context,
        registry,
        onlyIds: new Set(["normal-agent"]),
        replaceLoadTimeout: true,
      });
      expect(registry.adapters.get("normal-agent" as never)).toBe(normal);
    } finally {
      await registry.close();
    }
  });
  it("closes loaded candidates and skips warmup when a batch is aborted before registration", async () => {
    const directory = await root(["done-agent", "blocked-agent"]);
    const done = await plugin(directory, "done-agent", {
      code: `
      import { appendFileSync, writeFileSync } from "node:fs";
      import { FakeHarnessAdapter } from ${JSON.stringify(fakeModule)};
      export function createHarnessAdapter() {
        writeFileSync(new URL("factory", import.meta.url), "yes");
        const adapter = new FakeHarnessAdapter("done-agent");
        adapter.close = async () => appendFileSync(new URL("closed", import.meta.url), "x");
        return adapter;
      }
      export function warmup() { writeFileSync(new URL("warmup", import.meta.url), "yes"); }
    `,
    });
    const blocked = await plugin(directory, "blocked-agent", {
      code: `
      import { appendFileSync } from "node:fs";
      import { FakeHarnessAdapter } from ${JSON.stringify(fakeModule)};
      export async function createHarnessAdapter() {
        await new Promise((resolve) => {
          Reflect.set(globalThis, "__releaseBlockedFactory", resolve);
        });
        const adapter = new FakeHarnessAdapter("blocked-agent");
        adapter.close = async () => appendFileSync(new URL("closed", import.meta.url), "x");
        return adapter;
      }
    `,
    });
    const controller = new AbortController();
    let releaseBlocked: (() => void) | undefined;
    try {
      const loading = loadHarnessPlugins({
        roots: [directory],
        context,
        signal: controller.signal,
        loadTimeoutMs: 5_000,
      });
      await vi.waitFor(() => {
        expect(existsSync(path.join(done, "factory"))).toBe(true);
        const release = Reflect.get(globalThis, "__releaseBlockedFactory");
        expect(typeof release).toBe("function");
        releaseBlocked = release as () => void;
      });
      controller.abort();
      const registry = await loading;
      expect(registry.list()).toEqual([]);
      expect(existsSync(path.join(done, "warmup"))).toBe(false);
      expect(await readFile(path.join(done, "closed"), "utf8")).toBe("x");
      releaseBlocked?.();
      releaseBlocked = undefined;
      await vi.waitFor(
        async () => expect(await readFile(path.join(blocked, "closed"), "utf8")).toBe("x"),
        { timeout: 3_000 },
      );
      await registry.close();
    } finally {
      releaseBlocked?.();
      const release = Reflect.get(globalThis, "__releaseBlockedFactory");
      if (typeof release === "function") release();
      Reflect.deleteProperty(globalThis, "__releaseBlockedFactory");
    }
  });
  it("closes all unhanded candidates once when beforeReplaceLoadTimeout throws", async () => {
    const directory = await root(["throw-a", "throw-b"]);
    const ids = ["throw-a", "throw-b"];
    for (const id of ids) {
      await plugin(directory, id, {
        code: `
        import { appendFileSync } from "node:fs";
        import { FakeHarnessAdapter } from ${JSON.stringify(fakeModule)};
        let calls = 0;
        export async function createHarnessAdapter() {
          calls += 1;
          const n = calls;
          await new Promise((resolve) => setTimeout(resolve, 150));
          const adapter = new FakeHarnessAdapter(${JSON.stringify(id)});
          adapter.close = async () => appendFileSync(new URL("closed-" + n, import.meta.url), "x");
          return adapter;
        }
      `,
      });
    }
    const registry = await loadHarnessPlugins({
      roots: [directory],
      context,
      loadTimeoutMs: 50,
    });
    try {
      const oldA = registry.adapters.get("throw-a" as never);
      const oldB = registry.adapters.get("throw-b" as never);
      expect(oldA && isLoadTimeoutPlaceholder(oldA)).toBe(true);
      expect(oldB && isLoadTimeoutPlaceholder(oldB)).toBe(true);
      await expect(
        loadHarnessPlugins({
          roots: [directory],
          context,
          registry,
          onlyIds: new Set(ids),
          replaceLoadTimeout: true,
          loadTimeoutMs: 1_000,
          beforeReplaceLoadTimeout: async () => {
            throw new Error("precheck failed");
          },
        }),
      ).rejects.toThrow("precheck failed");
      expect(registry.adapters.get("throw-a" as never)).toBe(oldA);
      expect(registry.adapters.get("throw-b" as never)).toBe(oldB);
      for (const id of ids) {
        expect(await readFile(path.join(directory, id, "closed-2"), "utf8")).toBe("x");
      }
    } finally {
      await registry.close();
    }
  });
});

describe("Harness plugin registry lifetime", () => {
  it("closes every Adapter even when one close throws synchronously", async () => {
    const registry = new HarnessPluginRegistry();
    const first = harnessPluginDescriptorSchema.parse({ id: "first", name: "First", version: "1" });
    const second = harnessPluginDescriptorSchema.parse({
      id: "second",
      name: "Second",
      version: "1",
    });
    const a = new FakeHarnessAdapter(first.id);
    const b = new FakeHarnessAdapter(second.id);
    const aClose = vi.spyOn(a, "close").mockImplementation(() => {
      throw new Error("failure");
    });
    const bClose = vi.spyOn(b, "close");
    await registry.register(first, a);
    await registry.register(second, b);
    first.name = "changed";
    expect(registry.list()[0]?.name).toBe("First");
    await expect(registry.close()).rejects.toBeInstanceOf(AggregateError);
    await expect(registry.close()).rejects.toBeInstanceOf(AggregateError);
    expect(aClose).toHaveBeenCalledTimes(1);
    expect(bClose).toHaveBeenCalledTimes(1);
    expect(() => registry.register(first, a)).toThrow("closed");
  });

  it("closes a queued register candidate once when the registry closes", async () => {
    const registry = new HarnessPluginRegistry();
    const descriptor = harnessPluginDescriptorSchema.parse({
      id: "queued",
      name: "Queued",
      version: "1",
    });
    const adapter = new FakeHarnessAdapter(descriptor.id);
    const closeStarted = Promise.withResolvers<void>();
    const finishClose = Promise.withResolvers<void>();
    let closed = false;
    const close = vi.spyOn(adapter, "close").mockImplementation(async () => {
      closeStarted.resolve();
      await finishClose.promise;
      closed = true;
    });
    const pending = registry.register(descriptor, adapter);
    const pendingResult = pending.catch((error: unknown) => error);
    const closing = registry.close();
    await closeStarted.promise;
    let closeResolved = false;
    void closing.then(() => {
      closeResolved = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(closeResolved).toBe(false);
    expect(closed).toBe(false);
    finishClose.resolve();
    await closing;
    expect(closed).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
    const error = await pendingResult;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("closed");
  });

  it("does not close an owned adapter when a queued duplicate register is rejected", async () => {
    const registry = new HarnessPluginRegistry();
    const descriptor = harnessPluginDescriptorSchema.parse({
      id: "owned",
      name: "Owned",
      version: "1",
    });
    const adapter = new FakeHarnessAdapter(descriptor.id);
    const close = vi.spyOn(adapter, "close");
    const first = registry.register(descriptor, adapter);
    const duplicate = registry.register(descriptor, adapter);
    await first;
    await expect(duplicate).rejects.toThrow("Duplicate Harness plugin identity");
    expect(close).not.toHaveBeenCalled();
    await registry.close();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("closes the same adapter once when duplicate queued registers are rejected by close", async () => {
    const registry = new HarnessPluginRegistry();
    const descriptor = harnessPluginDescriptorSchema.parse({
      id: "queued-dup",
      name: "Queued dup",
      version: "1",
    });
    const adapter = new FakeHarnessAdapter(descriptor.id);
    const close = vi.spyOn(adapter, "close");
    const first = registry.register(descriptor, adapter);
    const second = registry.register(descriptor, adapter);
    const firstResult = first.catch((error: unknown) => error);
    const secondResult = second.catch((error: unknown) => error);
    const closing = registry.close();
    const firstError = await firstResult;
    expect(firstError).toBeInstanceOf(Error);
    expect((firstError as Error).message).toContain("closed");
    const secondError = await secondResult;
    expect(secondError).toBeInstanceOf(Error);
    expect((secondError as Error).message).toContain("closed");
    await closing;
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("uses the configured Host data directory and omits a remote URL opener", () => {
    const data = path.resolve("host-data");
    expect(installedHarnessPluginOptions({ CODEXHOST_DATA_DIR: data }, true).pluginRoots[1]).toBe(
      path.join(data, "plugins"),
    );
    expect(installedHarnessPluginOptions({}, true).pluginContext.openLocalUrl).toBeUndefined();
    expect(
      installedHarnessPluginOptions(
        {
          CODEXHOST_CONTROL_PORT: "43210",
          CODEXHOST_CONTROL_NONCE: "1".repeat(32),
        },
        true,
      ).pluginContext.openLocalPage,
    ).toBeUndefined();
    const custom = path.resolve("custom-plugins");
    expect(
      installedHarnessPluginOptions({ CODEXHOST_PLUGIN_DIRECTORY: custom }).pluginRoots[1],
    ).toBe(custom);
  });
});
