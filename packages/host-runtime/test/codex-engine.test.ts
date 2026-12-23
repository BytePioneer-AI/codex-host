import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OFFICIAL_CODEX_MINIMUM_VERSION } from "@codexhost/shared-contracts";
import type { JsonObject } from "@codexhost/protocol-core";
import {
  discoverOfficialCodexExecutable,
  isCodexDesktopPath,
  isHomebrewCodexPath,
} from "../src/codex-runtime/command.js";
import { OfficialRuntimeScope } from "../src/codex-runtime/official-runtime-scope.js";
import type { OfficialAppServerExit } from "../src/official-app-server-connection.js";
import { CodexEngineController, CodexInstallationTasks } from "../src/codex-engine.js";
import type { OfficialCodexRuntimeControl } from "../src/native-account-host.js";

const tempDirs = new Set<string>();
const scopes = new Set<OfficialRuntimeScope>();

afterEach(async () => {
  for (const scope of scopes) await scope.close();
  scopes.clear();
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
  tempDirs.clear();
  vi.clearAllMocks();
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.add(dir);
  return dir;
}

const isWin32 = process.platform === "win32";
const codexBinaryName = isWin32 ? "codex.exe" : "codex";
// Discovery appends each PATHEXT entry verbatim, so a Windows hit keeps the `.EXE` casing.
const discoveredBinaryName = isWin32 ? "codex.EXE" : codexBinaryName;

function isolatedDiscoveryEnv(root: string, pathDir: string): NodeJS.ProcessEnv {
  return {
    PATH: pathDir,
    HOME: root,
    ...(isWin32
      ? {
          USERPROFILE: root,
          APPDATA: path.join(root, "empty-appdata"),
          PATHEXT: ".CMD;.EXE",
        }
      : {}),
  };
}

async function createFakeExecutable(filePath: string, versionOutput: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(
    filePath,
    isWin32 ? `@echo ${versionOutput}\r\n` : `#!/bin/sh\necho "${versionOutput}"\n`,
    "utf8",
  );
  await chmod(filePath, 0o755);
}

function createScopeFixture(options?: {
  account?: JsonObject | null;
  requiresOpenaiAuth?: boolean;
}) {
  let account: JsonObject | null =
    options?.account !== undefined
      ? options.account
      : { type: "chatgpt", email: "user@example.com", planType: "pro" };
  let requiresOpenaiAuth = options?.requiresOpenaiAuth ?? true;
  const startBackend = vi.fn(async () => {});
  const stopBackend = vi.fn(async () => {});
  const connections: Array<{ stdout: PassThrough; close(): void }> = [];

  const scope = new OfficialRuntimeScope({
    permanentHome: os.tmpdir(),
    diagnosticOutput: new PassThrough(),
    createBackend: () => {
      const exit = Promise.withResolvers<OfficialAppServerExit>();
      return {
        closed: exit.promise,
        start: startBackend,
        connect: async () => {
          const stdin = new PassThrough();
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const closed = Promise.withResolvers<OfficialAppServerExit>();
          let buffer = "";
          stdin.on("data", (chunk: Buffer) => {
            buffer += chunk.toString();
            let newline: number;
            while ((newline = buffer.indexOf("\n")) >= 0) {
              const request = JSON.parse(buffer.slice(0, newline)) as JsonObject;
              buffer = buffer.slice(newline + 1);
              if (request.method === "initialized") continue;
              let result: JsonObject = {};
              if (request.method === "initialize") {
                result = { userAgent: "synthetic" };
              } else if (request.method === "account/read") {
                result = { account, requiresOpenaiAuth };
              }
              stdout.write(`${JSON.stringify({ id: request.id, result })}\n`);
            }
          });
          const close = () => {
            stdin.end();
            stdout.end();
            stderr.end();
            closed.resolve({ code: 0, signal: null });
          };
          connections.push({ stdout, close });
          return { stdin, stdout, stderr, closed: closed.promise, close };
        },
        stop: async () => {
          await stopBackend();
          for (const connection of connections) connection.close();
          exit.resolve({ code: 0, signal: null });
        },
      };
    },
  });
  const management = scope.owner.attachManagement(async () => {});
  management.configure({
    clientInfo: { name: "test-reader", version: "1" },
    capabilities: { experimentalApi: true },
  });
  scopes.add(scope);

  return {
    scope,
    startBackend,
    stopBackend,
    setAuth(nextAccount: JsonObject | null, nextRequires = true) {
      account = nextAccount;
      requiresOpenaiAuth = nextRequires;
    },
    emitToClients(notification: JsonObject) {
      for (const connection of connections) {
        connection.stdout.write(`${JSON.stringify(notification)}\n`);
      }
    },
  };
}

describe("official Codex discovery and channel classification", () => {
  it("recognizes Codex Desktop bundled paths and Homebrew paths", () => {
    expect(isCodexDesktopPath("/Applications/Codex.app/Contents/Resources/codex")).toBe(true);
    expect(
      isCodexDesktopPath(
        "C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.2.3.4_x64\\resources\\codex.exe",
      ),
    ).toBe(true);
    expect(isCodexDesktopPath("/usr/local/bin/codex")).toBe(false);

    expect(isHomebrewCodexPath("/opt/homebrew/Caskroom/codex/0.165.0/codex")).toBe(true);
    expect(isHomebrewCodexPath("/opt/homebrew/bin/codex")).toBe(true);
    expect(isHomebrewCodexPath("/usr/local/bin/codex")).toBe(false);
  });

  it("classifies a Codex Desktop bundled executable as desktop and non-auto-updatable", async () => {
    const root = await makeTempDir("codex-desktop-");
    const desktopBin = path.join(root, "Codex.app", "Contents", "Resources", codexBinaryName);
    await createFakeExecutable(desktopBin, "codex-cli 0.165.0");

    const discovered = await discoverOfficialCodexExecutable(
      desktopBin,
      { PATH: "" },
      {
        verifyExplicitExecutable: true,
        ...(isWin32 ? { readVersion: async () => "0.165.0" } : {}),
      },
    );

    expect(discovered).toMatchObject({
      executablePath: desktopBin,
      version: "0.165.0",
      source: "desktop",
      installChannel: "desktop",
      canUpdateNpm: false,
      rejectedCandidate: null,
    });
  });

  it("classifies a global npm @openai/codex CLI installation as cli/npm", async () => {
    const root = await makeTempDir("codex-npm-");
    let expectedExecutable: string;
    let env: NodeJS.ProcessEnv;

    if (isWin32) {
      const npmBin = path.join(root, "npm.cmd");
      const codexShim = path.join(root, "codex.cmd");
      const pkgDir = path.join(root, "node_modules", "@openai", "codex");
      const entryBin = path.join(pkgDir, "bin", "codex.js");
      const nativeBin = path.join(
        pkgDir,
        "node_modules",
        "@openai",
        "codex-win32-x64",
        "vendor",
        "x86_64-pc-windows-msvc",
        "bin",
        "codex.exe",
      );
      await createFakeExecutable(npmBin, "11.0.0");
      await writeFile(
        codexShim,
        '@echo off\r\n"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
        "utf8",
      );
      await createFakeExecutable(entryBin, "codex-cli 0.166.0");
      await createFakeExecutable(nativeBin, "codex-cli 0.166.0");
      await writeFile(
        path.join(pkgDir, "package.json"),
        JSON.stringify({
          name: "@openai/codex",
          version: "0.166.0",
          bin: { codex: "bin/codex.js" },
        }),
        "utf8",
      );
      expectedExecutable = path.resolve(nativeBin);
      env = isolatedDiscoveryEnv(root, root);
    } else {
      const npmBin = path.join(root, "bin", "npm");
      const pkgDir = path.join(root, "lib", "node_modules", "@openai", "codex");
      const entryBin = path.join(pkgDir, "bin", "codex.js");
      const linkedBin = path.join(root, "bin", "codex");
      await createFakeExecutable(npmBin, "11.0.0");
      await createFakeExecutable(entryBin, "codex-cli 0.166.0");
      await writeFile(
        path.join(pkgDir, "package.json"),
        JSON.stringify({
          name: "@openai/codex",
          version: "0.166.0",
          bin: { codex: "bin/codex.js" },
        }),
        "utf8",
      );
      await symlink(entryBin, linkedBin);
      expectedExecutable = linkedBin;
      env = isolatedDiscoveryEnv(root, path.join(root, "bin"));
    }

    const discovered = await discoverOfficialCodexExecutable(
      "",
      env,
      isWin32 ? { readVersion: async () => "0.166.0" } : undefined,
    );

    expect(discovered).toMatchObject({
      executablePath: expectedExecutable,
      version: "0.166.0",
      source: "cli",
      installChannel: "npm",
      canUpdateNpm: true,
      rejectedCandidate: null,
    });
  });

  it("classifies a Homebrew cask CLI as cli/homebrew without npm update capability", async () => {
    const root = await makeTempDir("codex-brew-");
    const caskBin = path.join(root, "homebrew", "Caskroom", "codex", "0.165.0", codexBinaryName);
    const linkedBin = path.join(root, "bin", codexBinaryName);
    await createFakeExecutable(caskBin, "codex-cli 0.165.0");
    await mkdir(path.dirname(linkedBin), { recursive: true });
    await symlink(caskBin, linkedBin);

    const discovered = await discoverOfficialCodexExecutable(
      "",
      isolatedDiscoveryEnv(root, path.join(root, "bin")),
      isWin32 ? { readVersion: async () => "0.165.0" } : undefined,
    );

    expect(discovered).toMatchObject({
      executablePath: path.join(root, "bin", discoveredBinaryName),
      version: "0.165.0",
      source: "cli",
      installChannel: "homebrew",
      canUpdateNpm: false,
      rejectedCandidate: null,
    });
  });

  it("records outdated (< 0.161.0) CLI candidates and leaves executablePath null", async () => {
    const root = await makeTempDir("codex-old-");
    const oldBin = path.join(root, "bin", codexBinaryName);
    await createFakeExecutable(oldBin, "codex-cli 0.150.0");

    const discovered = await discoverOfficialCodexExecutable(
      "",
      isolatedDiscoveryEnv(root, path.join(root, "bin")),
      isWin32 ? { readVersion: async () => "0.150.0" } : undefined,
    );

    expect(discovered).toMatchObject({
      executablePath: null,
      version: "0.150.0",
      source: "cli",
      rejectedCandidate: {
        executablePath: path.join(root, "bin", discoveredBinaryName),
        version: "0.150.0",
        reason: "outdated",
      },
    });
  });
});

describe("CodexEngineController", () => {
  it("reports notInstalled without starting OfficialRuntimeScope, then installs and hot-discovers CLI", async () => {
    const fixture = createScopeFixture();
    let installed = false;
    let appliedPath = "";
    let revision = 0;
    const runtimeControl: OfficialCodexRuntimeControl = {
      currentStartup: () => ({
        revision,
        stockCodexPath: appliedPath,
        fromDesktop: false,
        environment: {},
      }),
      applyDiscoveredExecutable: vi.fn(async (nextPath: string) => {
        appliedPath = nextPath;
        return { applied: true as const, revision: ++revision };
      }),
      stopIfIdle: vi.fn(async () => ({ stopped: true })),
    };

    const installNpmCodex = vi.fn(async () => {
      installed = true;
    });
    const controller = new CodexEngineController({
      officialRuntimeScope: fixture.scope,
      environment: () => ({}),
      runtimeControl,
      hasNpm: () => true,
      fetchLatestVersion: async () => "0.170.0",
      installNpmCodex,
      discover: async () =>
        installed
          ? {
              executablePath: "/usr/local/bin/codex",
              rawCandidatePath: "/usr/local/bin/codex",
              version: "0.170.0",
              source: "cli",
              installChannel: "npm",
              rejectedCandidate: null,
              canUpdateNpm: true,
            }
          : {
              executablePath: null,
              rawCandidatePath: null,
              version: null,
              source: "none",
              installChannel: "none",
              rejectedCandidate: null,
              canUpdateNpm: false,
            },
    });

    const initial = await controller.status();
    expect(initial).toMatchObject({
      status: "notInstalled",
      source: "none",
      installChannel: "none",
      executablePath: null,
      minimumVersion: OFFICIAL_CODEX_MINIMUM_VERSION,
      running: false,
    });
    expect(fixture.startBackend).not.toHaveBeenCalled();

    const check = await controller.installation({ action: "check" });
    expect(check).toMatchObject({
      canInstall: true,
      canUpdate: false,
      latestVersion: "0.170.0",
    });

    const afterInstall = await controller.installation({ action: "install" });
    expect(installNpmCodex).toHaveBeenCalledOnce();
    expect(appliedPath).toBe("/usr/local/bin/codex");
    expect(afterInstall).toMatchObject({
      reasonCode: "ok",
      currentVersion: "0.170.0",
      latestVersion: "0.170.0",
      updateAvailable: false,
      canUpdate: true,
      status: {
        status: "ready",
        source: "cli",
        installChannel: "npm",
        executablePath: "/usr/local/bin/codex",
        version: "0.170.0",
      },
    });
  });

  it("reports authenticationRequired when official account/read requires OpenAI auth", async () => {
    const fixture = createScopeFixture({ account: null, requiresOpenaiAuth: true });
    const controller = new CodexEngineController({
      officialRuntimeScope: fixture.scope,
      environment: () => ({}),
      discover: async () => ({
        executablePath: "/usr/local/bin/codex",
        rawCandidatePath: "/usr/local/bin/codex",
        version: "0.166.0",
        source: "cli",
        installChannel: "npm",
        rejectedCandidate: null,
        canUpdateNpm: true,
      }),
    });

    const status = await controller.status({ refresh: true });
    expect(status.status).toBe("authenticationRequired");
    expect(status.running).toBe(true);
  });

  it("refuses automatic npm update for Desktop bundled and Homebrew CLI installations", async () => {
    const fixture = createScopeFixture();
    const updateSpy = vi.fn(async () => {});

    const desktopController = new CodexEngineController({
      officialRuntimeScope: fixture.scope,
      environment: () => ({}),
      fetchLatestVersion: async () => "0.180.0",
      discover: async () => ({
        executablePath: "/Applications/Codex.app/Contents/Resources/codex",
        rawCandidatePath: null,
        version: "0.165.0",
        source: "desktop",
        installChannel: "desktop",
        rejectedCandidate: null,
        canUpdateNpm: false,
      }),
    });

    const desktopResult = await desktopController.installation({ action: "update" });
    expect(desktopResult.reasonCode).toBe("desktopBundled");
    expect(desktopResult.canUpdate).toBe(false);

    const brewController = new CodexEngineController({
      officialRuntimeScope: fixture.scope,
      environment: () => ({}),
      fetchLatestVersion: async () => "0.180.0",
      inspectNpm: async () => null,
      discover: async () => ({
        executablePath: "/opt/homebrew/bin/codex",
        rawCandidatePath: "/opt/homebrew/bin/codex",
        version: "0.165.0",
        source: "cli",
        installChannel: "homebrew",
        rejectedCandidate: null,
        canUpdateNpm: false,
      }),
    });

    const brewResult = await brewController.installation({ action: "update" });
    expect(brewResult.reasonCode).toBe("manualChannel");
    expect(brewResult.canUpdate).toBe(false);
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it("blocks npm update while OfficialRuntimeScope has active work, then succeeds once idle", async () => {
    const fixture = createScopeFixture();
    await fixture.scope.start();
    const taskClient = fixture.scope.attach(async () => {});
    taskClient.configure({
      clientInfo: { name: "task-client", version: "1" },
      capabilities: { experimentalApi: true },
    });
    await taskClient.initialize({
      clientInfo: { name: "task-client", version: "1" },
      capabilities: { experimentalApi: true },
    });

    // Mark an active Turn on the official runtime scope.
    fixture.emitToClients({
      method: "turn/started",
      params: { threadId: "thr_active", turn: { id: "turn_1" } },
    });
    await vi.waitFor(() => expect(fixture.scope.owner.hasActiveWork).toBe(true));

    let currentVersion = "0.165.0";
    const npmUpdate = vi.fn(async (nextVersion: string) => {
      currentVersion = nextVersion;
    });
    const stopIfIdle = vi.fn(async () => {
      if (fixture.scope.owner.hasActiveWork)
        return { stopped: false, reason: "activeWork" as const };
      await fixture.scope.stop();
      return { stopped: true };
    });
    const applyDiscoveredExecutable = vi.fn(async () => ({ applied: true as const, revision: 0 }));

    const controller = new CodexEngineController({
      officialRuntimeScope: fixture.scope,
      environment: () => ({}),
      runtimeControl: {
        currentStartup: () => ({
          revision: 0,
          stockCodexPath: "/usr/local/bin/codex",
          fromDesktop: false,
          environment: {},
        }),
        applyDiscoveredExecutable,
        stopIfIdle,
      },
      fetchLatestVersion: async () => "0.172.0",
      inspectNpm: async () => ({
        prefix: "/usr/local",
        currentVersion,
        canUpdate: true,
        latest: async () => "0.172.0",
        update: npmUpdate,
      }),
      discover: async () => ({
        executablePath: "/usr/local/bin/codex",
        rawCandidatePath: "/usr/local/bin/codex",
        version: currentVersion,
        source: "cli",
        installChannel: "npm",
        rejectedCandidate: null,
        canUpdateNpm: true,
      }),
    });

    const blocked = await controller.installation({ action: "update" });
    expect(blocked.reasonCode).toBe("activeWork");
    expect(npmUpdate).not.toHaveBeenCalled();
    expect(fixture.stopBackend).not.toHaveBeenCalled();

    // Complete the Turn so the official runtime becomes idle.
    fixture.emitToClients({
      method: "turn/completed",
      params: { threadId: "thr_active", turn: { id: "turn_1", status: "completed" } },
    });
    await vi.waitFor(() => expect(fixture.scope.owner.hasActiveWork).toBe(false));

    const tasks = new CodexInstallationTasks();
    const started = tasks.start({ action: "update" }, controller);
    expect(started.status).toBe("running");

    await vi.waitFor(() => {
      expect(tasks.status({ taskId: started.taskId }).status).toBe("succeeded");
    });
    const finished = tasks.status({ taskId: started.taskId });
    expect(finished.status).toBe("succeeded");
    if (finished.status === "succeeded") {
      expect(finished.result.reasonCode).toBe("ok");
      expect(finished.result.currentVersion).toBe("0.172.0");
      expect(finished.result.updateAvailable).toBe(false);
    }
    expect(npmUpdate).toHaveBeenCalledWith("0.172.0");
    expect(stopIfIdle).toHaveBeenCalled();
    expect(applyDiscoveredExecutable).toHaveBeenCalledWith("/usr/local/bin/codex", {
      expectedRevision: 0,
      fromDesktop: false,
      forceRestartIdle: true,
    });

    taskClient.close();
  });

  it("invalidates cached latest version when status is explicitly refreshed", async () => {
    const fixture = createScopeFixture();
    let latestVersion = "0.172.0";
    const fetchLatestVersion = vi.fn(async () => latestVersion);
    const controller = new CodexEngineController({
      officialRuntimeScope: fixture.scope,
      environment: () => ({}),
      stockCodexPath: () => "/usr/local/bin/codex",
      fetchLatestVersion,
      discover: async () => ({
        executablePath: "/usr/local/bin/codex",
        rawCandidatePath: "/usr/local/bin/codex",
        version: "0.165.0",
        source: "cli",
        installChannel: "npm",
        rejectedCandidate: null,
        canUpdateNpm: true,
      }),
    });

    const first = await controller.installation({ action: "check" });
    expect(first.latestVersion).toBe("0.172.0");
    expect(fetchLatestVersion).toHaveBeenCalledTimes(1);

    // Cached within TTL.
    latestVersion = "0.173.0";
    const cached = await controller.installation({ action: "check" });
    expect(cached.latestVersion).toBe("0.172.0");
    expect(fetchLatestVersion).toHaveBeenCalledTimes(1);

    // Explicit refresh invalidates cached latest version too.
    await controller.status({ refresh: true });
    const refreshed = await controller.installation({ action: "check" });
    expect(refreshed.latestVersion).toBe("0.173.0");
    expect(fetchLatestVersion).toHaveBeenCalledTimes(2);
  });

  it("reapplies a rediscovered Desktop executable and clears removed Desktop paths", async () => {
    const fixture = createScopeFixture();
    const current = {
      revision: 0,
      stockCodexPath: "C:\\WindowsApps\\OpenAI.Codex_old\\app\\resources\\codex.exe",
      fromDesktop: true,
      environment: {},
    };
    const upgradedPath = "C:\\WindowsApps\\OpenAI.Codex_new\\app\\resources\\codex.exe";
    const available = {
      executablePath: upgradedPath,
      rawCandidatePath: null,
      version: "0.180.0-alpha.5",
      source: "desktop",
      installChannel: "desktop",
      rejectedCandidate: null,
      canUpdateNpm: false,
    } as const;
    const absent = {
      ...available,
      executablePath: null,
      version: null,
      source: "none",
      installChannel: "none",
    } as const;
    const discover = vi.fn<typeof discoverOfficialCodexExecutable>().mockResolvedValue(available);
    const applyDiscoveredExecutable = vi.fn<
      OfficialCodexRuntimeControl["applyDiscoveredExecutable"]
    >(async (nextPath, options) => {
      if (options?.expectedRevision !== current.revision) return { applied: false };
      current.stockCodexPath = nextPath;
      current.fromDesktop = options.fromDesktop ?? false;
      return { applied: true, revision: ++current.revision };
    });
    const controller = new CodexEngineController({
      officialRuntimeScope: fixture.scope,
      environment: () => ({}),
      runtimeControl: {
        currentStartup: () => ({ ...current }),
        applyDiscoveredExecutable,
        stopIfIdle: async () => ({ stopped: true }),
      },
      discover,
    });
    const upgraded = await controller.status();
    expect(upgraded).toMatchObject({
      status: "ready",
      executablePath: upgradedPath,
      source: "desktop",
      version: available.version,
    });
    expect(current).toMatchObject({ stockCodexPath: upgradedPath, fromDesktop: true });
    expect(await controller.status()).toEqual(upgraded);
    expect(discover).toHaveBeenCalledOnce();

    // A Desktop reconnected at the same absolute path while the missing probe was in flight.
    discover.mockResolvedValueOnce(absent);
    const stale = controller.status({ refresh: true });
    current.revision++;
    expect(await stale).toMatchObject({ status: "ready", executablePath: upgradedPath });
    expect(await controller.status()).toMatchObject({
      status: "ready",
      executablePath: upgradedPath,
    });
    expect(current.stockCodexPath).toBe(upgradedPath);

    discover.mockResolvedValueOnce(absent);
    const removed = await controller.status({ refresh: true });
    expect(removed).toMatchObject({
      status: "notInstalled",
      source: "none",
      executablePath: null,
    });
    expect(current).toMatchObject({ stockCodexPath: "", fromDesktop: false });
  });
});
