import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { CustomAcpAgentsStore, HarnessEnablementStore } from "@codexhost/harness-plugin-files";
import {
  GENERIC_ACP_FACTORY_ID,
  harnessPluginManifestSchema,
  type CustomAcpAgentConfig,
} from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it } from "vitest";

import { detectLocalFeaturedAcpAgents } from "../src/featured-acp-auto-detect.js";
import { HarnessEnablement } from "../src/harness-enablement.js";
import {
  discoverLoadableHarnessPlugins,
  loadHarnessPlugins,
} from "../src/harness-plugin-loader.js";

const GENERIC_ACP_MANIFEST_PATH = path.resolve("packages/adapters/generic-acp/manifest.json");
const GENERIC_ACP_ASSETS_DIR = path.resolve("packages/adapters/generic-acp/assets");
const GENERIC_ACP_PLUGIN_DIST_URL = pathToFileURL(
  path.resolve("packages/adapters/generic-acp/dist/plugin.js"),
).href;

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createFakeCli(binDir: string, name: string): Promise<string> {
  const fileName = process.platform === "win32" ? `${name}.cmd` : name;
  const fullPath = path.join(binDir, fileName);
  const content =
    process.platform === "win32" ? "@echo off\r\nexit /b 0\r\n" : "#!/bin/sh\nexit 0\n";
  await writeFile(fullPath, content, "utf8");
  if (process.platform !== "win32") await chmod(fullPath, 0o755);
  return fullPath;
}

async function createGenericAcpPluginRoot(baseDir: string): Promise<string> {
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
  await writeFile(
    path.join(pluginRoot, "enabled.json"),
    JSON.stringify({ version: 1, enabled: [GENERIC_ACP_FACTORY_ID] }, null, 2),
  );
  return pluginRoot;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("featured ACP local PATH auto-detection", () => {
  it("skips detection when PATH is missing or empty", () => {
    expect(detectLocalFeaturedAcpAgents({}, [])).toEqual([]);
    expect(detectLocalFeaturedAcpAgents({ PATH: "   " }, [])).toEqual([]);
  });

  it("detects featured CLIs on PATH with their audited ACP arguments and env", async () => {
    const binDir = await makeTempDir("codexhost-featured-bin-");
    const geminiPath = await createFakeCli(binDir, "gemini");
    const droidPath = await createFakeCli(binDir, "droid");

    const detected = detectLocalFeaturedAcpAgents({ PATH: binDir }, [], {
      includeInstallRoots: false,
    });

    expect(detected).toEqual([
      {
        id: "acp.gemini",
        name: "Gemini CLI",
        command: geminiPath,
        args: ["--acp"],
        enabled: true,
      },
      {
        id: "acp.factory-droid",
        name: "Factory Droid",
        command: droidPath,
        args: ["exec", "--output-format", "acp-daemon"],
        env: {
          DROID_DISABLE_AUTO_UPDATE: "true",
          FACTORY_DROID_AUTO_UPDATE_ENABLED: "false",
        },
        enabled: true,
      },
    ]);
  });

  it("lets explicit acp-agents.json entries (enabled or disabled) override auto-detection", async () => {
    const binDir = await makeTempDir("codexhost-featured-override-");
    await createFakeCli(binDir, "gemini");
    await createFakeCli(binDir, "goose");

    const configured: CustomAcpAgentConfig[] = [
      {
        id: "acp.gemini",
        name: "My Gemini",
        command: "/custom/gemini",
        args: ["--acp", "--custom"],
        enabled: false,
      },
    ];

    const detected = detectLocalFeaturedAcpAgents({ PATH: binDir }, configured, {
      includeInstallRoots: false,
    });

    expect(detected.map((item) => item.id)).toEqual(["acp.goose"]);
  });

  it("expands auto-detected featured CLIs through generic-acp with official vector logos and enablement controls", async () => {
    const baseDir = await makeTempDir("codexhost-featured-loader-");
    const binDir = path.join(baseDir, "bin");
    const dataDir = path.join(baseDir, "data");
    await mkdir(binDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    const geminiPath = await createFakeCli(binDir, "gemini");
    const pluginRoot = await createGenericAcpPluginRoot(baseDir);

    const env = { PATH: binDir, CODEXHOST_DATA_DIR: dataDir };
    const discovered = await discoverLoadableHarnessPlugins({
      roots: [pluginRoot],
      environment: env,
    });

    const gemini = discovered.find((plugin) => plugin.manifest.id === "acp.gemini");
    expect(gemini).toBeDefined();
    expect(gemini?.manifest.name).toBe("Gemini CLI");
    expect(gemini?.manifest.iconStyle?.vector?.paths.length).toBeGreaterThan(0);
    expect(gemini?.instanceConfig).toMatchObject({
      id: "acp.gemini",
      command: geminiPath,
      args: ["--acp"],
    });

    // HarnessEnablement can inspect and toggle the auto-detected featured agent.
    const enablementStore = new HarnessEnablementStore(env);
    const applied: Array<{ id: string; enabled: boolean }> = [];
    const enablement = new HarnessEnablement(enablementStore, {
      writable: true,
      roots: [pluginRoot],
      environment: env,
      reservedIds: new Set(),
      loaded: () => false,
      apply: async (id, enabled) => {
        applied.push({ id, enabled });
      },
    });
    const listBefore = await enablement.get();
    expect(listBefore.harnesses.find((h) => h.plugin.id === "acp.gemini")?.enabled).toBe(true);

    await enablement.set("acp.gemini", false);
    expect(applied).toEqual([{ id: "acp.gemini", enabled: false }]);
    const listAfter = await enablement.get();
    expect(listAfter.harnesses.find((h) => h.plugin.id === "acp.gemini")?.enabled).toBe(false);

    // Explicit disabled entry in acp-agents.json suppresses auto-detection completely.
    await new CustomAcpAgentsStore(env).write({
      version: 1,
      agents: [
        {
          id: "acp.gemini",
          name: "Gemini CLI",
          command: geminiPath,
          args: ["--acp"],
          enabled: false,
        },
      ],
    });
    const discoveredAfterOverride = await discoverLoadableHarnessPlugins({
      roots: [pluginRoot],
      environment: env,
    });
    expect(
      discoveredAfterOverride.find((plugin) => plugin.manifest.id === "acp.gemini"),
    ).toBeUndefined();
  });

  it("loads auto-detected featured ACP agents in packaged mode without extra assets/icons files on disk", async () => {
    const baseDir = await makeTempDir("codexhost-featured-packaged-");
    const binDir = path.join(baseDir, "bin");
    const dataDir = path.join(baseDir, "data");
    await mkdir(binDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await createFakeCli(binDir, "gemini");

    // Mirror release/pack layout: only manifest.icon (./assets/icon.svg) is bundled, never assets/icons/*.svg.
    const pluginRoot = await createGenericAcpPluginRoot(baseDir);
    await rm(path.join(pluginRoot, GENERIC_ACP_FACTORY_ID, "assets", "icons"), {
      recursive: true,
      force: true,
    });

    const diagnostics: unknown[] = [];
    const registry = await loadHarnessPlugins({
      roots: [pluginRoot],
      context: {
        environment: { PATH: binDir, CODEXHOST_DATA_DIR: dataDir },
        platform: process.platform,
        managedRemoteHost: false,
      },
      warmup: false,
      diagnose: (diagnostic) => diagnostics.push(diagnostic),
    });

    try {
      expect(diagnostics).toEqual([]);
      const geminiDescriptor = registry.list().find((entry) => entry.id === "acp.gemini");
      expect(geminiDescriptor?.name).toBe("Gemini CLI");
      expect(geminiDescriptor?.icon).toMatch(/^data:image\/svg\+xml;base64,/u);
      expect(geminiDescriptor?.iconStyle?.vector?.paths.length).toBeGreaterThan(0);
    } finally {
      await registry.close();
    }
  });
});
