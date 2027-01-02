import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  HARNESS_PLUGIN_LIMIT,
  customAcpAgentConfigSchema,
  featuredAcpRegistryAgentByHarnessId,
  type CustomAcpAgentConfig,
} from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CustomAcpAgentsStore, discoverHarnessPlugins } from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writePlugin(
  root: string,
  dirName: string,
  manifest: Record<string, unknown>,
): Promise<string> {
  const pluginDir = path.join(root, dirName);
  await mkdir(pluginDir, { recursive: true });
  await writeFile(path.join(pluginDir, "manifest.json"), JSON.stringify(manifest));
  await writeFile(path.join(pluginDir, "plugin.mjs"), "export {};\n");
  return realpath(pluginDir);
}

async function writeEnabled(root: string, enabled: string[]): Promise<void> {
  await writeFile(path.join(root, "enabled.json"), JSON.stringify({ version: 1, enabled }));
}

function makeAgent(
  id: string,
  overrides: Partial<Omit<CustomAcpAgentConfig, "id">> = {},
): CustomAcpAgentConfig {
  return customAcpAgentConfigSchema.parse({
    id,
    name: `Agent ${id}`,
    command: "acp-bin",
    args: ["--acp"],
    enabled: true,
    ...overrides,
  });
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("CustomAcpAgentsStore", () => {
  it("returns an empty v1 config when missing, writes atomically, and rejects corrupted JSON", async () => {
    const dataDir = await makeTempDir("codexhost-acp-store-");
    const store = new CustomAcpAgentsStore({ CODEXHOST_DATA_DIR: dataDir });

    expect(await store.read()).toEqual({ version: 1, agents: [] });

    const written = await store.write({
      version: 1,
      agents: [
        {
          id: "acp.gemini",
          name: "Gemini",
          command: "gemini",
          args: ["--experimental-acp"],
          env: { GEMINI_API_KEY: "secret" },
          authMethodId: "oauth",
          enabled: true,
        },
        {
          id: "acp.disabled",
          name: "Disabled",
          command: "/opt/agent",
          enabled: false,
        },
      ],
    });
    expect(written.agents).toHaveLength(2);
    expect(await store.read()).toEqual(written);
    expect(await readdir(dataDir)).toEqual(["acp-agents.json"]);
    expect(JSON.parse(await readFile(path.join(dataDir, "acp-agents.json"), "utf8"))).toEqual(
      written,
    );

    await writeFile(path.join(dataDir, "acp-agents.json"), "{broken json");
    await expect(store.read()).rejects.toThrow("invalid format or unsupported version");

    await writeFile(
      path.join(dataDir, "acp-agents.json"),
      JSON.stringify({ version: 2, agents: [] }),
    );
    await expect(store.read()).rejects.toThrow("invalid format or unsupported version");
  });
});

describe("discoverHarnessPlugins generic-acp factory expansion", () => {
  const factoryManifest = {
    manifestVersion: 1,
    id: "generic-acp",
    name: "Generic ACP Factory",
    version: "1.0.0",
    adapterApiVersion: 1,
    entry: "plugin.mjs",
    factory: "generic-acp",
  };

  it("never exposes the bare generic-acp factory and expands only when authorized", async () => {
    const root = await makeTempDir("codexhost-acp-discovery-");
    const factoryRoot = await writePlugin(root, "generic-acp", factoryManifest);
    await writeEnabled(root, []);

    const agents = [
      makeAgent("acp.gemini", {
        name: "Gemini CLI",
        command: "gemini",
        args: ["--experimental-acp"],
        env: { GEMINI_API_KEY: "k" },
        authMethodId: "oauth",
        mcpServers: [
          {
            name: "tools",
            command: "/usr/local/bin/mcp-tools",
            args: ["--ro"],
            env: { MODE: "ro" },
          },
          {
            type: "http",
            name: "docs",
            url: "https://docs.example.com/mcp",
            headers: { "X-Client": "codexhost" },
          },
        ],
        enabled: true,
      }),
      makeAgent("acp.standby", {
        name: "Standby Agent",
        command: "standby",
        args: [],
        enabled: false,
      }),
    ];

    const diagnoseUnauthorized = vi.fn();
    const unauthorized = await discoverHarnessPlugins([root], diagnoseUnauthorized, undefined, {
      customAcpAgents: agents,
    });
    expect(unauthorized.plugins).toEqual([]);
    expect(diagnoseUnauthorized).not.toHaveBeenCalled();

    await writeEnabled(root, ["generic-acp"]);
    const diagnoseEmpty = vi.fn();
    const noAgents = await discoverHarnessPlugins([root], diagnoseEmpty);
    expect(noAgents.plugins).toEqual([]);
    expect(noAgents.enabledIds.has("generic-acp")).toBe(false);
    expect(diagnoseEmpty).not.toHaveBeenCalled();

    const diagnoseAuthorized = vi.fn();
    const authorized = await discoverHarnessPlugins([root], diagnoseAuthorized, undefined, {
      customAcpAgents: agents,
    });
    expect(diagnoseAuthorized).not.toHaveBeenCalled();
    expect(authorized.plugins).toHaveLength(2);
    expect(authorized.plugins.some((plugin) => plugin.manifest.id === "generic-acp")).toBe(false);

    const [gemini, standby] = authorized.plugins;
    const expectedGeminiIconStyle = featuredAcpRegistryAgentByHarnessId("acp.gemini")?.iconStyle;
    expect(expectedGeminiIconStyle).toBeDefined();
    expect(gemini).toEqual({
      root: factoryRoot,
      sourceRoot: await realpath(root),
      manifest: {
        manifestVersion: 1,
        id: "acp.gemini",
        name: "Gemini CLI",
        version: "1.0.0",
        adapterApiVersion: 1,
        entry: "plugin.mjs",
        iconStyle: expectedGeminiIconStyle,
      },
      enabled: true,
      instanceConfig: {
        id: "acp.gemini",
        name: "Gemini CLI",
        command: "gemini",
        args: ["--experimental-acp"],
        env: { GEMINI_API_KEY: "k" },
        authMethodId: "oauth",
        mcpServers: [
          {
            name: "tools",
            command: "/usr/local/bin/mcp-tools",
            args: ["--ro"],
            env: { MODE: "ro" },
          },
          {
            type: "http",
            name: "docs",
            url: "https://docs.example.com/mcp",
            headers: { "X-Client": "codexhost" },
          },
        ],
      },
    });
    expect("factory" in gemini!.manifest).toBe(false);

    expect(standby).toEqual({
      root: factoryRoot,
      sourceRoot: await realpath(root),
      manifest: {
        manifestVersion: 1,
        id: "acp.standby",
        name: "Standby Agent",
        version: "1.0.0",
        adapterApiVersion: 1,
        entry: "plugin.mjs",
      },
      enabled: false,
      instanceConfig: {
        id: "acp.standby",
        name: "Standby Agent",
        command: "standby",
        args: [],
      },
    });
    expect(authorized.enabledIds.has("acp.gemini")).toBe(true);
    expect(authorized.enabledIds.has("acp.standby")).toBe(false);
    expect(authorized.enabledIds.has("generic-acp")).toBe(false);
  });

  it("rejects only conflicting custom ACP entries without affecting entity plugins or valid entries", async () => {
    const root = await makeTempDir("codexhost-acp-conflict-");
    await writePlugin(root, "generic-acp", factoryManifest);
    await writePlugin(root, "acp-entity", {
      manifestVersion: 1,
      id: "acp.native",
      name: "Native Entity",
      version: "1.0.0",
      adapterApiVersion: 1,
      entry: "plugin.mjs",
    });
    await writeEnabled(root, ["generic-acp", "acp.native"]);

    const diagnostics: string[] = [];
    const result = await discoverHarnessPlugins(
      [root],
      (code) => diagnostics.push(code),
      undefined,
      {
        reservedIds: new Set(["acp.reserved"]),
        customAcpAgents: [
          makeAgent("acp.native"),
          makeAgent("acp.reserved"),
          makeAgent("acp.good"),
          makeAgent("acp.good", { name: "Duplicate Good" }),
          makeAgent("acp.other"),
        ],
      },
    );

    expect(diagnostics).toEqual([
      "duplicateCustomAcpId",
      "duplicateCustomAcpId",
      "duplicateCustomAcpId",
    ]);
    expect(result.plugins.map((plugin) => plugin.manifest.id)).toEqual([
      "acp.native",
      "acp.good",
      "acp.other",
    ]);
    expect(result.plugins[0]?.instanceConfig).toBeUndefined();
    expect(result.plugins[1]?.manifest.name).toBe("Agent acp.good");
  });

  it("caps expanded custom ACP plugins at HARNESS_PLUGIN_LIMIT while preserving all entity plugins", async () => {
    const rootA = await makeTempDir("codexhost-acp-limit-a-");
    const rootB = await makeTempDir("codexhost-acp-limit-b-");
    await writePlugin(rootA, "generic-acp", factoryManifest);

    const entityIdsA: string[] = ["generic-acp"];
    for (let index = 0; index < 63; index += 1) {
      const id = `entity-a-${index}`;
      entityIdsA.push(id);
      await writePlugin(rootA, id, {
        manifestVersion: 1,
        id,
        name: id,
        version: "1.0.0",
        adapterApiVersion: 1,
        entry: "plugin.mjs",
      });
    }
    await writeEnabled(rootA, entityIdsA);

    const entityIdsB: string[] = [];
    for (let index = 0; index < 63; index += 1) {
      const id = `entity-b-${index}`;
      entityIdsB.push(id);
      await writePlugin(rootB, id, {
        manifestVersion: 1,
        id,
        name: id,
        version: "1.0.0",
        adapterApiVersion: 1,
        entry: "plugin.mjs",
      });
    }
    await writeEnabled(rootB, entityIdsB);

    const diagnostics: string[] = [];
    const result = await discoverHarnessPlugins(
      [rootA, rootB],
      (code) => diagnostics.push(code),
      undefined,
      {
        customAcpAgents: [
          makeAgent("acp.slot-1"),
          makeAgent("acp.slot-2"),
          makeAgent("acp.overflow-1"),
          makeAgent("acp.overflow-2"),
        ],
      },
    );

    expect(result.plugins).toHaveLength(HARNESS_PLUGIN_LIMIT);
    expect(diagnostics).toEqual(["customAcpLimitExceeded", "customAcpLimitExceeded"]);
    const discoveredIds = new Set(result.plugins.map((plugin) => plugin.manifest.id));
    expect(discoveredIds.has("entity-a-0")).toBe(true);
    expect(discoveredIds.has("entity-b-62")).toBe(true);
    expect(discoveredIds.has("acp.slot-1")).toBe(true);
    expect(discoveredIds.has("acp.slot-2")).toBe(true);
    expect(discoveredIds.has("acp.overflow-1")).toBe(false);
    expect(discoveredIds.has("acp.overflow-2")).toBe(false);
  });

  it("refuses expansion when duplicate generic-acp factories appear across roots", async () => {
    const rootA = await makeTempDir("codexhost-acp-dup-factory-a-");
    const rootB = await makeTempDir("codexhost-acp-dup-factory-b-");
    await writePlugin(rootA, "generic-acp", factoryManifest);
    await writePlugin(rootB, "generic-acp", factoryManifest);
    await writeEnabled(rootA, ["generic-acp"]);
    await writeEnabled(rootB, ["generic-acp"]);

    const diagnostics: string[] = [];
    const result = await discoverHarnessPlugins(
      [rootA, rootB],
      (code) => diagnostics.push(code),
      undefined,
      {
        customAcpAgents: [makeAgent("acp.gemini")],
      },
    );

    expect(result.plugins).toEqual([]);
    expect(diagnostics).toEqual(["duplicateCustomAcpId"]);
  });

  it("applies featured iconStyle for featured agents while preserving custom factory iconStyle for others", async () => {
    const root = await makeTempDir("codexhost-acp-icon-override-");
    const customIconStyle = {
      vector: {
        viewBox: "0 0 16 16",
        color: "#112233",
        paths: [{ d: "M0 0h16v16H0z" }],
      },
    };
    await writePlugin(root, "generic-acp", { ...factoryManifest, iconStyle: customIconStyle });
    await writeEnabled(root, ["generic-acp"]);

    const result = await discoverHarnessPlugins([root], () => undefined, undefined, {
      customAcpAgents: [makeAgent("acp.gemini"), makeAgent("acp.custom-cli")],
    });

    const gemini = result.plugins.find((plugin) => plugin.manifest.id === "acp.gemini");
    const custom = result.plugins.find((plugin) => plugin.manifest.id === "acp.custom-cli");
    expect(gemini?.manifest.iconStyle).toEqual(
      featuredAcpRegistryAgentByHarnessId("acp.gemini")?.iconStyle,
    );
    expect(custom?.manifest.iconStyle).toEqual(customIconStyle);
  });
});
