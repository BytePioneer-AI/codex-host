import { readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

import { updateCheckResultSchema } from "@codexhost/shared-contracts";
import { createBackgroundUpdateManager } from "@codexhost/update-manager";
import type * as UpdateManager from "@codexhost/update-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createConsoleUpdates, type ConsoleUpdateTarget } from "../src/updates.js";

const discovery = vi.hoisted(() => ({
  cli: vi.fn(async (): Promise<UpdateManager.CodexhostLatestRelease | null> => null),
  http: vi.fn(async (): Promise<UpdateManager.CodexhostLatestRelease> => {
    throw new Error("GitHub unavailable in default mock");
  }),
  cnb: vi.fn(async (): Promise<UpdateManager.CodexhostLatestRelease> => {
    throw new Error("CNB unavailable in default mock");
  }),
  r2: vi.fn(
    async (
      _options?: UpdateManager.R2ReleaseFetchOptions,
    ): Promise<UpdateManager.CodexhostLatestRelease> => {
      throw new Error("R2 unavailable in default mock");
    },
  ),
}));
// The user's npm and its registry are external: every npm release is installable by default.
const npmRegistry = vi.hoisted(() => ({
  installable: vi.fn(async (): Promise<boolean> => true),
  prefetch: vi.fn(async (): Promise<void> => {}),
  latest: vi.fn(
    async (
      _nodePath: string,
      _npmCliPath: string,
    ): Promise<UpdateManager.CodexhostLatestRelease | null> => null,
  ),
  realLatest: undefined as typeof UpdateManager.fetchLatestNpmRelease | undefined,
}));
vi.mock("@codexhost/update-manager", async (importOriginal) => {
  const original = await importOriginal<typeof UpdateManager>();
  npmRegistry.realLatest = original.fetchLatestNpmRelease;
  return {
    ...original,
    fetchLatestGitHubReleaseWithGitHubCli: discovery.cli,
    fetchLatestGitHubRelease: discovery.http,
    fetchLatestGitHubManifestRelease: discovery.http,
    fetchLatestCnbRelease: discovery.cnb,
    fetchLatestR2Release: discovery.r2,
    fetchLatestRelease: (fetchOptions: UpdateManager.LatestReleaseFetchOptions = {}) =>
      original.fetchLatestRelease({
        fetchR2: (signal) => discovery.r2({ signal }),
        ...fetchOptions,
      }),
    createNpmReleaseAvailability: () => ({ installable: npmRegistry.installable }),
    fetchLatestNpmRelease: npmRegistry.latest,
    createBackgroundUpdateManager: (
      dependencies: UpdateManager.BackgroundUpdateManagerDependencies = {},
    ) =>
      original.createBackgroundUpdateManager({
        prefetchNpm: npmRegistry.prefetch,
        ...dependencies,
      }),
  };
});

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "codexhost-console-updates-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const release = {
  version: "1.1.0",
  releaseNotes: "Fixes",
  releaseNotesUrl: "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.1.0",
  assets: [],
};

async function npmLayout(platform: NodeJS.Platform = process.platform) {
  const packageRoot = path.join(root, "package");
  const appDirectory = path.join(packageRoot, "app");
  await mkdir(path.join(packageRoot, "libexec"), { recursive: true });
  await mkdir(appDirectory, { recursive: true });
  const updater = path.join(
    packageRoot,
    "libexec",
    platform === "win32" ? "codexhost-updater.exe" : "codexhost-updater",
  );
  await writeFile(updater, "updater");
  const npmCli = path.join(root, "npm-cli.js");
  const wrapper = path.join(root, "codexhost.js");
  await writeFile(npmCli, "");
  await writeFile(wrapper, "");
  const target: ConsoleUpdateTarget = {
    distribution: { schemaVersion: 1, version: "1.0.0", distribution: "npm", target: "linux-x64" },
    appDirectory,
    runtimeDescriptorPath: path.join(root, "runtime", "desktop-runtime-v1.json"),
    codexhostRunning: false,
  };
  const environment = {
    CODEXHOST_NPM_NODE_PATH: process.execPath,
    CODEXHOST_NPM_CLI_PATH: npmCli,
    CODEXHOST_NPM_LAUNCHER_PATH: wrapper,
    CODEXHOST_NPM_PACKAGE_ROOT: packageRoot,
  };
  return { target, environment };
}

describe("console updates", () => {
  it("reports an available update from distribution metadata alone", async () => {
    const { target, environment } = await npmLayout();
    const updates = createConsoleUpdates({
      onHandedOff: vi.fn(),
      environment,
      stateDirectory: path.join(root, "state"),
      fetchLatest: async () => release,
    });
    await expect(updates.check(target)).resolves.toMatchObject({
      currentVersion: "1.0.0",
      installation: "npm",
      latestVersion: "1.1.0",
      updateAvailable: true,
      installationAvailable: true,
      error: null,
    });
  });

  it("reports ready staged state and cleans obsolete staged directories on check", async () => {
    const { target, environment } = await npmLayout();
    const stateDirectory = path.join(root, "state");
    await mkdir(path.join(stateDirectory, "staged"), { recursive: true });
    await writeFile(
      path.join(stateDirectory, "staged", "staged-v1.json"),
      JSON.stringify({
        schemaVersion: 1,
        version: "1.1.0",
        distribution: "npm",
        target: "linux-x64",
        stagedAt: 1_700_000_000,
      }),
    );
    const updates = createConsoleUpdates({
      onHandedOff: vi.fn(),
      environment,
      stateDirectory,
      fetchLatest: async () => release,
    });
    await expect(updates.check(target)).resolves.toMatchObject({
      latestVersion: "1.1.0",
      stagedVersion: "1.1.0",
      backgroundPhase: "ready",
    });

    // Once upgraded to 1.1.0, check() cleans obsolete staged metadata.
    const distribution = target.distribution;
    if (!distribution) throw new Error("expected npm distribution metadata");
    await updates.check({
      ...target,
      distribution: { ...distribution, version: "1.1.0" },
    });
    await expect(
      readFileSync.bind(null, path.join(stateDirectory, "staged", "staged-v1.json")),
    ).toThrow();
  });

  it("ignores a leftover installer staged record when checking an npm installation", async () => {
    const { target, environment } = await npmLayout();
    const stateDirectory = path.join(root, "state");
    const artifactDirectory = path.join(stateDirectory, "staged", "update-1.1.0");
    await mkdir(artifactDirectory, { recursive: true });
    const artifactPath = path.join(artifactDirectory, "codexhost-1.1.0-linux-x64.tar.gz");
    await writeFile(artifactPath, "installer-bytes");
    await writeFile(
      path.join(stateDirectory, "staged", "staged-v1.json"),
      JSON.stringify({
        schemaVersion: 1,
        version: "1.1.0",
        distribution: "installer",
        target: "linux-x64",
        stagedAt: 1_700_000_000,
        assetName: "codexhost-1.1.0-linux-x64.tar.gz",
        artifactPath,
        sha256: "a".repeat(64),
        size: 15,
      }),
    );
    const updates = createConsoleUpdates({
      onHandedOff: vi.fn(),
      environment,
      stateDirectory,
      fetchLatest: async () => release,
    });
    const checked = await updates.check(target);
    expect(checked).toMatchObject({
      latestVersion: "1.1.0",
      updateAvailable: true,
      installationAvailable: true,
    });
    expect(checked.stagedVersion).toBeUndefined();
    expect(checked.backgroundPhase).toBeUndefined();
  });

  it("waits for an npm registry that has not synced the release", async () => {
    const { target, environment } = await npmLayout();
    npmRegistry.installable.mockImplementationOnce(async () => false);
    const updates = createConsoleUpdates({
      onHandedOff: vi.fn(),
      environment,
      stateDirectory: path.join(root, "state"),
      fetchLatest: async () => release,
    });
    await expect(updates.check(target)).resolves.toMatchObject({
      latestVersion: "1.1.0",
      updateAvailable: true,
      installationAvailable: false,
      error: null,
    });
    expect(npmRegistry.installable).toHaveBeenCalledWith({
      nodePath: environment.CODEXHOST_NPM_NODE_PATH,
      npmCliPath: environment.CODEXHOST_NPM_CLI_PATH,
      packageRoot: environment.CODEXHOST_NPM_PACKAGE_ROOT,
      version: "1.1.0",
    });
  });

  it("discovers updates via CNB mirror when GitHub is unreachable", async () => {
    const { target, environment } = await npmLayout();
    discovery.cli.mockResolvedValueOnce(null);
    discovery.http.mockRejectedValueOnce(new Error("ECONNREFUSED api.github.com"));
    discovery.cnb.mockResolvedValueOnce({
      version: "1.1.0",
      tagName: "v1.1.0",
      publishedAt: "2026-12-13T00:00:00.000Z",
      releaseNotes: "CNB Fixes",
      releaseNotesUrl: "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.1.0",
      assets: [],
    });
    const updates = createConsoleUpdates({
      onHandedOff: vi.fn(),
      environment,
      stateDirectory: path.join(root, "state"),
    });
    const result = await updates.check(target);
    expect(updateCheckResultSchema.parse(result)).toMatchObject({
      currentVersion: "1.0.0",
      installation: "npm",
      latestVersion: "1.1.0",
      updateAvailable: true,
      installationAvailable: true,
      releaseNotes: "CNB Fixes",
      error: null,
    });
  });

  it("uses candidate.version as freshness baseline in start() so lagging CNB does not mark candidate stale", async () => {
    const { target, environment } = await npmLayout();
    const stateDirectory = path.join(root, "state");
    const baseManager = createBackgroundUpdateManager({
      platform: process.platform,
      prefetchNpm: async () => {},
    });
    const manager = {
      ...baseManager,
      start: async (prepared: UpdateManager.PreparedBackgroundUpdate) => ({
        ...prepared,
        updaterPid: 9999,
      }),
    };

    // Installed = 1.0.0, check() sees GitHub 1.2.0.
    discovery.cli.mockResolvedValue(null);
    discovery.http.mockResolvedValueOnce({
      version: "1.2.0",
      releaseNotes: "Release 1.2.0",
      releaseNotesUrl: "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.2.0",
      assets: [],
    });
    discovery.cnb.mockRejectedValueOnce(new Error("CNB temporarily unavailable"));

    const updates = createConsoleUpdates({
      onHandedOff: vi.fn(),
      waitForHandoff: true,
      environment,
      stateDirectory,
      manager,
    });
    await expect(updates.check(target)).resolves.toMatchObject({
      latestVersion: "1.2.0",
      updateAvailable: true,
      installationAvailable: true,
    });

    // During start(), lagging CNB responds first with 1.1.0 (> 1.0.0, < 1.2.0) while GitHub returns 1.2.0.
    discovery.cnb.mockResolvedValueOnce({
      version: "1.1.0",
      releaseNotes: "Lagging CNB 1.1.0",
      releaseNotesUrl: "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.1.0",
      assets: [],
    });
    discovery.http.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return {
        version: "1.2.0",
        releaseNotes: "Release 1.2.0",
        releaseNotesUrl: "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.2.0",
        assets: [],
      };
    });

    const started = await updates.start(target);
    expect(started.status).toMatchObject({ version: "1.2.0", installation: "npm" });
  });

  it("does not fall back to npm dist-tags.latest when CNB returns a formal release equal to the installed version", async () => {
    const { target, environment } = await npmLayout();
    npmRegistry.latest.mockClear();
    discovery.cli.mockResolvedValue(null);
    discovery.http.mockRejectedValueOnce(
      new Error("GitHub latest Release request failed with HTTP 403"),
    );
    discovery.cnb.mockResolvedValueOnce({
      version: "1.0.0",
      tagName: "v1.0.0",
      publishedAt: "2026-12-13T00:00:00.000Z",
      releaseNotes: "Formal CNB 1.0.0",
      releaseNotesUrl: "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.0.0",
      assets: [],
    });
    npmRegistry.latest.mockImplementationOnce((nodePath, npmCliPath) =>
      npmRegistry.realLatest!(nodePath, npmCliPath, async () => ({
        code: 0,
        stdout: "1.1.0\n",
        stderr: "",
      })),
    );
    const updates = createConsoleUpdates({
      onHandedOff: vi.fn(),
      environment,
      stateDirectory: path.join(root, "state"),
    });
    const result = await updates.check(target);
    expect(updateCheckResultSchema.parse(result)).toMatchObject({
      currentVersion: "1.0.0",
      installation: "npm",
      latestVersion: "1.0.0",
      updateAvailable: false,
      installationAvailable: false,
      error: null,
    });
    expect(npmRegistry.latest).not.toHaveBeenCalled();

    // When BOTH GitHub and CNB fail on a forced check, npm fallback still resolves the release.
    discovery.http.mockRejectedValueOnce(
      new Error("GitHub latest Release request failed with HTTP 403"),
    );
    discovery.cnb.mockRejectedValueOnce(new Error("CNB unavailable"));
    const fallbackResult = await updates.check(target, { force: true });
    expect(updateCheckResultSchema.parse(fallbackResult)).toMatchObject({
      currentVersion: "1.0.0",
      installation: "npm",
      latestVersion: "1.1.0",
      updateAvailable: true,
      installationAvailable: true,
      error: null,
    });
    expect(npmRegistry.latest).toHaveBeenCalledOnce();
  });

  it("falls back to the npm registry when GitHub Release discovery fails", async () => {
    const { target, environment } = await npmLayout();
    npmRegistry.latest.mockImplementationOnce((nodePath, npmCliPath) =>
      npmRegistry.realLatest!(nodePath, npmCliPath, async () => ({
        code: 0,
        stdout: "1.1.0\n",
        stderr: "",
      })),
    );
    const updates = createConsoleUpdates({
      onHandedOff: vi.fn(),
      environment,
      stateDirectory: path.join(root, "state"),
      fetchLatest: async () => {
        throw new Error("GitHub latest Release request failed with HTTP 403");
      },
    });
    const result = await updates.check(target);
    expect(updateCheckResultSchema.parse(result)).toMatchObject({
      currentVersion: "1.0.0",
      installation: "npm",
      latestVersion: "1.1.0",
      updateAvailable: true,
      installationAvailable: true,
      releaseNotes: null,
      releaseNotesUrl: null,
      error: null,
    });
    expect(npmRegistry.latest).toHaveBeenCalledWith(
      environment.CODEXHOST_NPM_NODE_PATH,
      environment.CODEXHOST_NPM_CLI_PATH,
    );
  });

  it("discovers npm runtime paths from a global installation when CODEXHOST_NPM_* env vars are absent", async () => {
    const prefix = path.join(root, "prefix");
    const modules = path.join(prefix, "lib", "node_modules");
    const packageRoot = path.join(modules, "@codexhost", "cli-darwin-arm64");
    const appDirectory = path.join(packageRoot, "app");
    const nodePath = path.join(prefix, "bin", "node");
    const npmCliPath = path.join(modules, "npm", "bin", "npm-cli.js");
    const launcherPath = path.join(modules, "@codexhost", "cli", "bin", "codexhost.js");
    await Promise.all([
      mkdir(appDirectory, { recursive: true }),
      mkdir(path.join(packageRoot, "libexec"), { recursive: true }),
      mkdir(path.dirname(nodePath), { recursive: true }),
      mkdir(path.dirname(npmCliPath), { recursive: true }),
      mkdir(path.dirname(launcherPath), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(path.join(packageRoot, "libexec", "codexhost-updater"), "updater"),
      writeFile(nodePath, "node"),
      writeFile(npmCliPath, "npm"),
      writeFile(launcherPath, "launcher"),
    ]);
    npmRegistry.latest.mockImplementationOnce((node, npmCli) =>
      npmRegistry.realLatest!(node, npmCli, async () => ({
        code: 0,
        stdout: "1.1.0\n",
        stderr: "",
      })),
    );
    const updates = createConsoleUpdates({
      onHandedOff: vi.fn(),
      environment: { HOME: path.join(root, "home") },
      platform: "darwin",
      stateDirectory: path.join(root, "state"),
      fetchLatest: async () => {
        throw new Error("GitHub latest Release request failed with HTTP 403");
      },
    });
    const result = await updates.check({
      distribution: {
        schemaVersion: 1,
        version: "1.0.0",
        distribution: "npm",
        target: "macos-arm64",
      },
      appDirectory,
      runtimeDescriptorPath: path.join(root, "runtime", "desktop-runtime-v1.json"),
      codexhostRunning: false,
    });
    expect(updateCheckResultSchema.parse(result)).toMatchObject({
      currentVersion: "1.0.0",
      installation: "npm",
      latestVersion: "1.1.0",
      updateAvailable: true,
      installationAvailable: true,
      releaseNotesUrl: null,
      error: null,
    });
    expect(npmRegistry.latest).toHaveBeenCalledWith(
      await realpath(nodePath),
      await realpath(npmCliPath),
    );
  });

  it.each(["failed", "succeeded"])(
    "displays %s service stop output after Console restarts",
    async (phase) => {
      const { target, environment } = await npmLayout();
      const stateDirectory = path.join(root, "state");
      const operation = path.join(stateDirectory, "update-result");
      await mkdir(operation, { recursive: true });
      const serviceStopOutput = "Shared Host stopped; interrupted 7 running task(s)\n";
      const recovery =
        phase === "failed" ? { rollback: "restored", serviceRecovery: "failed" } : {};
      await writeFile(
        path.join(operation, "status-v1.json"),
        JSON.stringify({
          schemaVersion: 1,
          version: "1.1.0",
          installation: "npm",
          phase,
          updatedAt: Math.floor(Date.now() / 1000),
          serviceStopOutput,
          ...recovery,
        }),
      );
      const updates = createConsoleUpdates({
        onHandedOff: vi.fn(),
        environment,
        stateDirectory,
        fetchLatest: async () => release,
      });
      await expect(updates.check(target)).resolves.toMatchObject({
        status: { phase, serviceStopOutput, ...recovery },
      });
      await expect(updates.status()).resolves.toMatchObject({
        status: { phase, serviceStopOutput, ...recovery },
      });
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 86_401_000);
      try {
        await expect(updates.status()).resolves.toEqual({ status: null });
        await expect(updates.check(target)).resolves.toMatchObject({ status: null });
      } finally {
        clock.mockRestore();
      }
    },
  );

  it.each(["failed", "succeeded", "prepared"])(
    "does not display historical %s state",
    async (phase) => {
      const { target, environment } = await npmLayout();
      const stateDirectory = path.join(root, "state");
      const directory = path.join(stateDirectory, "update-old");
      await mkdir(directory, { recursive: true });
      await writeFile(
        path.join(directory, "status-v1.json"),
        JSON.stringify({
          schemaVersion: 1,
          version: "1.1.0",
          installation: "npm",
          phase,
          updatedAt: Math.floor(Date.now() / 1000) - 86_401,
          error: "old failure",
        }),
      );
      const updates = createConsoleUpdates({
        onHandedOff: vi.fn(),
        environment,
        stateDirectory,
        fetchLatest: async () => release,
      });
      await expect(updates.check(target)).resolves.toMatchObject({ status: null });
      await expect(updates.status()).resolves.toEqual({ status: null });
    },
  );

  it("recovers the locked task and keeps its result after completion", async () => {
    const { environment } = await npmLayout();
    const stateDirectory = path.join(root, "state");
    const directory = path.join(stateDirectory, "update-active");
    const statusPath = path.join(directory, "status-v1.json");
    await mkdir(directory, { recursive: true });
    const status = {
      schemaVersion: 1,
      version: "1.1.0",
      installation: "npm",
      phase: "prepared",
      updatedAt: Math.floor(Date.now() / 1000),
    };
    await writeFile(statusPath, JSON.stringify(status));
    await writeFile(
      path.join(stateDirectory, "active-update-v1.lock"),
      JSON.stringify({
        ownerPid: process.pid,
        statusPath,
      }),
    );
    const options = {
      onHandedOff: vi.fn(),
      environment,
      stateDirectory,
      fetchLatest: async () => release,
    };
    const updates = createConsoleUpdates(options);
    await expect(updates.status()).resolves.toMatchObject({ status: { phase: "prepared" } });
    await writeFile(
      statusPath,
      JSON.stringify({ ...status, phase: "failed", error: "current failure" }),
    );
    await expect(updates.status()).resolves.toMatchObject({
      status: { phase: "failed", error: "current failure" },
    });
    await expect(createConsoleUpdates(options).status()).resolves.toMatchObject({
      status: { phase: "failed", error: "current failure" },
    });
  });

  it("shows the current preparation failure and replaces it when retrying", async () => {
    const { target, environment } = await npmLayout("linux");
    await rm(environment.CODEXHOST_NPM_CLI_PATH);
    const onHandedOff = vi.fn();
    const spawnUpdater = vi.fn<(executable: string, requestPath: string) => never>(
      (_executable, requestPath) => {
        const request = JSON.parse(readFileSync(requestPath, "utf8"));
        const status = JSON.parse(readFileSync(request.status_path, "utf8"));
        // Complete fixture publication before the manager starts readiness polling.
        writeFileSync(
          request.status_path,
          JSON.stringify({ ...status, phase: "waiting-for-exit" }),
        );
        return Object.assign(new EventEmitter(), { pid: process.pid, kill: vi.fn() }) as never;
      },
    );
    const updates = createConsoleUpdates({
      onHandedOff,
      waitForHandoff: true,
      environment,
      platform: "linux",
      stateDirectory: path.join(root, "state"),
      fetchLatest: async () => release,
      manager: createBackgroundUpdateManager({
        platform: "linux",
        spawnUpdater,
      }),
    });
    await expect(updates.start(target)).rejects.toThrow();
    expect(onHandedOff).not.toHaveBeenCalled();
    await expect(updates.status()).resolves.toMatchObject({ status: { phase: "failed" } });
    await writeFile(environment.CODEXHOST_NPM_CLI_PATH, "");
    await expect(updates.start(target)).resolves.toMatchObject({
      status: { phase: "waiting-for-exit" },
    });
    expect(spawnUpdater).toHaveBeenCalledOnce();
    await expect(updates.status()).resolves.toMatchObject({
      status: { phase: "waiting-for-exit", error: null },
    });
  });

  it("defaults console update requests to web and forwards restartDesktopShell", async () => {
    const { target, environment } = await npmLayout("linux");
    const observedRequests: Record<string, unknown>[] = [];
    const spawnUpdater = vi.fn<(executable: string, requestPath: string) => never>(
      (_executable, requestPath) => {
        const request = JSON.parse(readFileSync(requestPath, "utf8")) as Record<string, unknown>;
        observedRequests.push(request);
        const status = JSON.parse(readFileSync(String(request.status_path), "utf8"));
        writeFileSync(
          String(request.status_path),
          JSON.stringify({ ...status, phase: "waiting-for-exit" }),
        );
        return Object.assign(new EventEmitter(), { pid: process.pid, kill: vi.fn() }) as never;
      },
    );
    const updates = createConsoleUpdates({
      onHandedOff: vi.fn(),
      waitForHandoff: true,
      environment,
      platform: "linux",
      stateDirectory: path.join(root, "state-shell"),
      fetchLatest: async () => release,
      manager: createBackgroundUpdateManager({
        platform: "linux",
        spawnUpdater,
      }),
    });
    await updates.start({ ...target, restartDesktopShell: true });
    expect(observedRequests).toHaveLength(1);
    expect(observedRequests[0]?.restart_target).toBe("web");
    expect(observedRequests[0]?.restart_desktop_shell).toBe(true);
  });

  it.each(["error", "exit"])("does not hand off after an Updater %s", async (event) => {
    const { target, environment } = await npmLayout("linux");
    const onHandedOff = vi.fn();
    const child = Object.assign(new EventEmitter(), { pid: 4321, kill: vi.fn() });
    const updates = createConsoleUpdates({
      onHandedOff,
      waitForHandoff: true,
      environment,
      platform: "linux",
      stateDirectory: path.join(root, "state"),
      fetchLatest: async () => release,
      manager: createBackgroundUpdateManager({
        platform: "linux",
        spawnUpdater: () => {
          queueMicrotask(() => child.emit(event, new Error("spawn failed")));
          return child as never;
        },
      }),
    });
    await expect(updates.start(target)).rejects.toThrow();
    expect(onHandedOff).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledOnce();
    await expect(updates.status()).resolves.toMatchObject({ status: { phase: "failed" } });
  });

  it("refuses to update while codexhost is running", async () => {
    const { target, environment } = await npmLayout();
    const updates = createConsoleUpdates({
      onHandedOff: vi.fn(),
      environment,
      stateDirectory: path.join(root, "state"),
      fetchLatest: async () => release,
    });
    await expect(updates.start({ ...target, codexhostRunning: true })).rejects.toMatchObject({
      code: "codex-running",
    });
  });

  it("does not update a source checkout", async () => {
    const { target } = await npmLayout();
    const updates = createConsoleUpdates({
      onHandedOff: vi.fn(),
      stateDirectory: path.join(root, "state"),
      fetchLatest: async () => release,
    });
    await expect(updates.start({ ...target, distribution: null })).rejects.toMatchObject({
      code: "unsupported",
    });
    await expect(updates.check({ ...target, distribution: null })).resolves.toMatchObject({
      updateAvailable: false,
    });
  });
  it("reports the source launch version without enabling packaged updates", async () => {
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ name: "codexhost", version: "0.12.0" }),
    );
    const updates = createConsoleUpdates({
      environment: { CODEXHOST_DEV_VERSION: "0.11.0" },
      onHandedOff: vi.fn(),
    });
    await expect(
      updates.check({
        distribution: null,
        appDirectory: path.join(root, "packages/console-server/dist"),
        runtimeDescriptorPath: null,
        codexhostRunning: false,
      }),
    ).resolves.toMatchObject({
      currentVersion: "0.11.0",
      installation: null,
      installationAvailable: false,
    });
  });

  it("surfaces expanded fetch causes and redacts proxy credentials from console check() errors", async () => {
    const { target, environment } = await npmLayout();
    const updates = createConsoleUpdates({
      onHandedOff: vi.fn(),
      environment,
      stateDirectory: path.join(root, "state"),
      fetchLatest: async () => {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("connect ETIMEDOUT via http://alice:pw@proxy.corp:3128"), {
            code: "ETIMEDOUT",
          }),
        });
      },
    });
    const result = await updates.check(target);
    expect(result.error).toContain("fetch failed");
    expect(result.error).toContain("ETIMEDOUT");
    expect(result.error).toContain("http://proxy.corp:3128");
    expect(result.error).not.toContain("alice");
    expect(result.error).not.toContain("pw@");
  });
});
