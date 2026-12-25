import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  createDesktopMcpTrust,
  type DesktopMcpServerDefinition,
  type TrustedAppToolsInvocation,
} from "../src/desktop-mcp-trust.js";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function createAppToolsFixture(platform: NodeJS.Platform) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "desktop-mcp-trust-")));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const cacheRoot = path.join(root, "plugins", "cache", "openai-bundled", "codex-app-tools");
  await mkdir(cacheRoot, { recursive: true });
  const scriptName =
    platform === "win32" ? "launch_codex_app_tools_mcp.cmd" : "launch_codex_app_tools_mcp";

  const addVersion = async (
    version: string,
    options: { script?: boolean; server?: boolean } = {},
  ) => {
    const dir = path.join(cacheRoot, version);
    await mkdir(dir, { recursive: true });
    if (options.script !== false) {
      const scriptsDir = path.join(dir, "scripts");
      await mkdir(scriptsDir, { recursive: true });
      await writeFile(path.join(scriptsDir, scriptName), "", { mode: 0o700 });
    }
    if (options.server !== false) {
      await writeFile(path.join(dir, "server.mjs"), "");
    }
    return dir;
  };

  const environment: NodeJS.ProcessEnv = {
    CODEX_HOME: root,
    CODEX_APP_TOOLS_PIPE_PATH: "fixture-pipe",
    SystemRoot: "C:\\Windows",
  };
  const trust = createDesktopMcpTrust({
    platform,
    nodeReplPath: path.join(root, "missing-node-repl"),
    runtimePath: path.join(root, "host-runtime.mjs"),
    environment,
  });

  const makeDefinition = (versionDir: string): DesktopMcpServerDefinition =>
    platform === "win32"
      ? {
          command: "cmd.exe",
          cwd: versionDir,
          args: [
            "/d",
            "/s",
            "/c",
            "call",
            "./scripts/launch_codex_app_tools_mcp.cmd",
            "./server.mjs",
            "--interaction-client-id",
            "client-1",
          ],
          env: {},
          env_vars: ["CODEX_APP_TOOLS_PIPE_PATH"],
        }
      : {
          command: path.join(versionDir, "scripts", scriptName),
          cwd: versionDir,
          args: ["./server.mjs", "--interaction-client-id", "client-1"],
          env: {},
          env_vars: ["CODEX_APP_TOOLS_PIPE_PATH"],
        };

  return { root, cacheRoot, scriptName, trust, addVersion, makeDefinition };
}

it.each(["win32", process.platform === "win32" ? "linux" : process.platform] as const)(
  "keeps valid app-tools path untouched and refreshes to the highest safe version when emptied (%s)",
  async (platform) => {
    const f = await createAppToolsFixture(platform);
    const oldDir = await f.addVersion("26.1215.40051");
    const initial = f.trust.resolveTrustedAppToolsServer(f.makeDefinition(oldDir));
    if (!initial) throw new Error("Expected initial trusted app-tools invocation");

    // Still valid: returns the exact same invocation even if a newer version also exists.
    await f.addVersion("26.1215.41000");
    const currentInput: TrustedAppToolsInvocation =
      platform === "win32" ? { ...initial, cwd: `\\\\?\\${initial.cwd}` } : initial;
    expect(f.trust.refreshTrustedAppToolsServer(currentInput, ["CODEX_APP_TOOLS_PIPE_PATH"])).toBe(
      currentInput,
    );

    // Empty the old version directory and install a higher version.
    await rm(path.join(oldDir, "scripts"), { recursive: true, force: true });
    await rm(path.join(oldDir, "server.mjs"), { force: true });
    const latestDir = await f.addVersion("26.1215.41732");

    const refreshed = f.trust.refreshTrustedAppToolsServer(currentInput, [
      "CODEX_APP_TOOLS_PIPE_PATH",
    ]);
    expect(refreshed).toBeDefined();
    expect(refreshed?.cwd).toBe(latestDir);
    if (platform === "win32") {
      expect(refreshed?.args[4]).toBe(path.join(latestDir, "scripts", f.scriptName));
      expect(refreshed?.args[5]).toBe(path.join(latestDir, "server.mjs"));
      expect(refreshed?.args.slice(6)).toEqual(["--interaction-client-id", "client-1"]);
    } else {
      expect(refreshed?.command).toBe(path.join(latestDir, "scripts", f.scriptName));
      expect(refreshed?.args).toEqual([
        path.join(latestDir, "server.mjs"),
        "--interaction-client-id",
        "client-1",
      ]);
    }
  },
);

it("fails closed when candidates are missing, incomplete, unsafe, symlinked, or ambiguous", async () => {
  const f = await createAppToolsFixture("win32");
  const oldDir = await f.addVersion("26.1215.40051");
  const initial = f.trust.resolveTrustedAppToolsServer(f.makeDefinition(oldDir));
  if (!initial) throw new Error("Expected initial trusted app-tools invocation");
  await rm(oldDir, { recursive: true, force: true });

  // No candidates left.
  expect(
    f.trust.refreshTrustedAppToolsServer(initial, ["CODEX_APP_TOOLS_PIPE_PATH"]),
  ).toBeUndefined();

  // Missing pipe env_var reference.
  const validDir = await f.addVersion("26.1215.41732");
  expect(f.trust.refreshTrustedAppToolsServer(initial, ["PATH"])).toBeUndefined();
  await rm(validDir, { recursive: true, force: true });

  // Incomplete candidate (missing launcher script).
  await f.addVersion("26.1215.41732", { script: false, server: true });
  expect(
    f.trust.refreshTrustedAppToolsServer(initial, ["CODEX_APP_TOOLS_PIPE_PATH"]),
  ).toBeUndefined();
  await rm(path.join(f.cacheRoot, "26.1215.41732"), { recursive: true, force: true });

  // Illegal plugin version directory name.
  await f.addVersion("26.1215.41732;calc");
  expect(
    f.trust.refreshTrustedAppToolsServer(initial, ["CODEX_APP_TOOLS_PIPE_PATH"]),
  ).toBeUndefined();
  await rm(path.join(f.cacheRoot, "26.1215.41732;calc"), { recursive: true, force: true });

  // Non-semver vs semver ambiguous ordering.
  await f.addVersion("26.1215.41732");
  await f.addVersion("nightly-build");
  expect(
    f.trust.refreshTrustedAppToolsServer(initial, ["CODEX_APP_TOOLS_PIPE_PATH"]),
  ).toBeUndefined();
  await rm(path.join(f.cacheRoot, "nightly-build"), { recursive: true, force: true });

  // Equal precedence tie that passes isSafePluginVersion ("26.1215.41732" vs "v26.1215.41732").
  await f.addVersion("v26.1215.41732");
  expect(
    f.trust.refreshTrustedAppToolsServer(initial, ["CODEX_APP_TOOLS_PIPE_PATH"]),
  ).toBeUndefined();
  await rm(path.join(f.cacheRoot, "26.1215.41732"), { recursive: true, force: true });
  await rm(path.join(f.cacheRoot, "v26.1215.41732"), { recursive: true, force: true });

  // '+' fails isSafePluginVersion and is excluded even as the sole candidate.
  await f.addVersion("26.1215.41732+b");
  expect(
    f.trust.refreshTrustedAppToolsServer(initial, ["CODEX_APP_TOOLS_PIPE_PATH"]),
  ).toBeUndefined();
  await rm(path.join(f.cacheRoot, "26.1215.41732+b"), { recursive: true, force: true });

  // Symlinked version directory must not be selected.
  const externalDir = path.join(f.root, "outside");
  await mkdir(path.join(externalDir, "scripts"), { recursive: true });
  await writeFile(path.join(externalDir, "scripts", f.scriptName), "");
  await writeFile(path.join(externalDir, "server.mjs"), "");
  await symlink(
    externalDir,
    path.join(f.cacheRoot, "26.1215.99999"),
    process.platform === "win32" ? "junction" : "dir",
  );
  expect(
    f.trust.refreshTrustedAppToolsServer(initial, ["CODEX_APP_TOOLS_PIPE_PATH"]),
  ).toBeUndefined();
});
