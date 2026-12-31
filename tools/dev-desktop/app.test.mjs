import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  appLauncherEnvironment,
  appLauncherInvocation,
  appUsage,
  developmentAppArtifacts,
  parseAppArguments,
  runDevelopmentApp,
  stopRunningShellAndWeb,
  webUiWatcherInvocation,
} from "./app.mjs";
import { npmBuildInvocation, validateDevelopmentArtifacts } from "./run.mjs";
import { identifyStopTarget } from "./stop-processes.mjs";

const temporaryDirectories = [];

function temporaryDirectory() {
  const directory = mkdtempSync(path.join(os.tmpdir(), "codexhost-dev-app-"));
  temporaryDirectories.push(directory);
  return directory;
}

function writeExecutable(filePath) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, "fixture\n");
  chmodSync(filePath, 0o755);
}

function materializeAppArtifacts(root, platform, nodePath, { packedWeb = true } = {}) {
  const executableSuffix = platform === "win32" ? ".exe" : "";
  const shellPath =
    platform === "darwin"
      ? path.join(
          root,
          "apps",
          "desktop-shell",
          "node_modules",
          "electron",
          "dist",
          "Electron.app",
          "Contents",
          "MacOS",
          "Electron",
        )
      : path.join(
          root,
          "apps",
          "desktop-shell",
          "node_modules",
          "electron",
          "dist",
          `electron${executableSuffix}`,
        );
  const files = [
    path.join(root, "target", "debug", `codexhost${executableSuffix}`),
    path.join(root, "target", "debug", `codexhost-shim${executableSuffix}`),
    shellPath,
    nodePath,
    path.join(root, "packages", "host-runtime", "dist", "main.js"),
    path.join(root, "packages", "desktop-control", "dist", "release-main.js"),
    path.join(root, "packages", "renderer-extension", "dist", "production.js"),
    packedWeb
      ? path.join(root, "packages", "web-server", "dist", "codexhost-web", "app", "server.mjs")
      : path.join(root, "packages", "web-server", "dist", "main.js"),
  ];
  for (const filePath of files) writeExecutable(filePath);
  writeFileSync(path.join(root, "package-lock.json"), "{}");
  return developmentAppArtifacts(root, platform, nodePath);
}

function exitingChild(code = 0, signal = null) {
  const child = new EventEmitter();
  queueMicrotask(() => {
    child.emit("exit", code, signal);
    child.emit("close", code, signal);
  });
  return child;
}

function runChildStub(invocation, root, spawnImplementation, environment) {
  return new Promise((resolve, reject) => {
    const child = spawnImplementation(invocation.command, invocation.arguments, {
      cwd: root,
      stdio: "inherit",
      env: environment,
      windowsHide: false,
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("development desktop shell start (app)", () => {
  it("parses valid app options and rejects conflicting or unknown flags", () => {
    expect(parseAppArguments([])).toEqual({
      buildWeb: true,
      buildShell: true,
      onboarding: true,
      watch: true,
      help: false,
    });
    expect(
      parseAppArguments(["--no-build", "--no-onboarding", "--no-watch", "--keep-host"]),
    ).toEqual({
      buildWeb: false,
      buildShell: false,
      onboarding: false,
      watch: false,
      help: false,
      "keep-host": true,
    });
    expect(
      parseAppArguments(["--shell-only", "--onboarding", "--watch", "--restart-host"]),
    ).toEqual({
      buildWeb: false,
      buildShell: true,
      onboarding: true,
      watch: true,
      help: false,
      "restart-host": true,
    });
    expect(parseAppArguments(["--help"]).help).toBe(true);
    expect(appUsage()).toContain("npm start app");
    expect(appUsage()).toContain("--shell-only");
    expect(appUsage()).toContain("--no-watch");

    for (const [args, message] of [
      [["--no-build", "--no-build"], "may only be provided once"],
      [["--shell-only", "--shell-only"], "may only be provided once"],
      [["--no-build", "--shell-only"], "mutually exclusive"],
      [["--shell-only", "--no-build"], "mutually exclusive"],
      [["--onboarding", "--no-onboarding"], "may only be provided once"],
      [["--watch", "--watch"], "may only be provided once"],
      [["--no-watch", "--no-watch"], "may only be provided once"],
      [["--watch", "--no-watch"], "mutually exclusive"],
      [["--no-watch", "--watch"], "mutually exclusive"],
      [["--restart-host", "--keep-host"], "mutually exclusive"],
      [["--unknown"], "unknown option"],
    ]) {
      expect(() => parseAppArguments(args)).toThrow(message);
    }
  });

  it("rejects Linux before running any build or process", async () => {
    const spawnImplementation = vi.fn();
    await expect(
      runDevelopmentApp({
        arguments_: [],
        root: temporaryDirectory(),
        platform: "linux",
        spawnImplementation,
        npmBuildInvocation,
        validateArtifacts: validateDevelopmentArtifacts,
        nodeVersionSupported: () => true,
        runChild: runChildStub,
      }),
    ).rejects.toThrow("supported only on macOS and Windows");
    expect(spawnImplementation).not.toHaveBeenCalled();
  });

  it("builds web and shell, pins worktree runtime env, clears npm routing, and launches onboarding", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const root = temporaryDirectory();
    const nodePath = path.join(root, "runtime", "node");
    const artifacts = materializeAppArtifacts(root, "darwin", nodePath);
    const calls = [];
    const spawnImplementation = vi.fn((command, args, options) => {
      calls.push({ command, args, options });
      return exitingChild(0);
    });
    const stopExisting = vi.fn(async () => {});
    const restartHost = vi.fn(async () => {});
    const environment = {
      npm_execpath: "/fixture/npm-cli.js",
      CODEXHOST_DATA_DIR: path.join(root, "data"),
      CODEXHOST_NPM_NODE_PATH: "/installed/node",
      CODEXHOST_NPM_CLI_PATH: "/installed/cli.js",
      CODEXHOST_NPM_LAUNCHER_PATH: "/installed/codexhost",
      CODEXHOST_NPM_PACKAGE_ROOT: "/installed/pkg",
      CODEXHOST_WEB_SERVICE: "0",
      CODEXHOST_DEV_VERSION: "0.99.0",
      HTTPS_PROXY: "http://127.0.0.1:8080",
    };

    const code = await runDevelopmentApp({
      arguments_: [],
      root,
      platform: "darwin",
      nodePath,
      environment,
      spawnImplementation,
      npmBuildInvocation,
      validateArtifacts: validateDevelopmentArtifacts,
      nodeVersionSupported: () => true,
      runChild: runChildStub,
      stopExisting,
      restartHost,
    });

    expect(code).toBe(0);
    expect(calls).toHaveLength(4);
    expect(calls[0]).toMatchObject({
      command: nodePath,
      args: ["/fixture/npm-cli.js", "run", "build:web"],
    });
    expect(calls[1]).toMatchObject({
      command: nodePath,
      args: ["/fixture/npm-cli.js", "run", "build:shell"],
    });
    expect(calls[2]).toMatchObject({
      command: artifacts.launcher,
      args: ["app", "--onboarding"],
    });
    expect(calls[3]).toMatchObject({
      command: nodePath,
      args: ["--import", "tsx", path.join(root, "apps/web-ui/scripts/build.ts"), "--watch"],
      options: expect.objectContaining({ cwd: root, stdio: "inherit" }),
    });
    const launchEnv = calls[2].options.env;
    expect(launchEnv.CODEXHOST_HOST_NODE_PATH).toBe(nodePath);
    expect(launchEnv.CODEXHOST_HOST_RUNTIME_PATH).toBe(artifacts.hostRuntime);
    expect(launchEnv.CODEXHOST_DESKTOP_SHELL_PATH).toBe(artifacts.shell);
    expect(launchEnv.CODEXHOST_DEV_WEB_UI).toBe(path.join(root, "apps", "web-ui"));
    expect(launchEnv.CODEXHOST_DATA_DIR).toBe(environment.CODEXHOST_DATA_DIR);
    expect(launchEnv.HTTPS_PROXY).toBe(environment.HTTPS_PROXY);
    for (const removed of [
      "CODEXHOST_NPM_NODE_PATH",
      "CODEXHOST_NPM_CLI_PATH",
      "CODEXHOST_NPM_LAUNCHER_PATH",
      "CODEXHOST_NPM_PACKAGE_ROOT",
      "CODEXHOST_WEB_SERVICE",
      "CODEXHOST_DEV_VERSION",
    ]) {
      expect(launchEnv).not.toHaveProperty(removed);
    }
    expect(restartHost).toHaveBeenCalledWith(
      expect.objectContaining({
        otherInterface: "Codex Desktop",
      }),
    );
    expect(stopExisting).toHaveBeenCalledOnce();
  });

  it("supports --no-watch by clearing CODEXHOST_DEV_WEB_UI and skipping the watcher", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const root = temporaryDirectory();
    const nodePath = path.join(root, "node");
    const artifacts = materializeAppArtifacts(root, "darwin", nodePath);
    const calls = [];
    const spawnImplementation = vi.fn((command, args, options) => {
      calls.push({ command, args, options });
      return exitingChild(0);
    });

    const code = await runDevelopmentApp({
      arguments_: ["--no-build", "--no-watch"],
      root,
      platform: "darwin",
      nodePath,
      environment: { CODEXHOST_DEV_WEB_UI: "/stale/apps/web-ui" },
      spawnImplementation,
      npmBuildInvocation,
      validateArtifacts: validateDevelopmentArtifacts,
      nodeVersionSupported: () => true,
      runChild: runChildStub,
      stopExisting: async () => {},
      restartHost: async () => {},
    });

    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      command: artifacts.launcher,
      args: ["app", "--onboarding"],
    });
    expect(calls[0].options.env).not.toHaveProperty("CODEXHOST_DEV_WEB_UI");
  });

  it("starts the Web UI watcher with --no-build and forwards termination cleanly", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const root = temporaryDirectory();
    const nodePath = path.join(root, "node");
    const artifacts = materializeAppArtifacts(root, "darwin", nodePath);
    const watcher = new EventEmitter();
    watcher.kill = vi.fn((signal) => queueMicrotask(() => watcher.emit("exit", null, signal)));
    const spawnImplementation = vi
      .fn()
      .mockImplementationOnce(() => exitingChild(0))
      .mockImplementationOnce(() => watcher);

    const pending = runDevelopmentApp({
      arguments_: ["--no-build", "--no-onboarding"],
      root,
      platform: "darwin",
      nodePath,
      environment: {},
      spawnImplementation,
      npmBuildInvocation,
      validateArtifacts: validateDevelopmentArtifacts,
      nodeVersionSupported: () => true,
      runChild: runChildStub,
      stopExisting: async () => {},
      restartHost: async () => {},
    });

    await vi.waitFor(() => expect(spawnImplementation).toHaveBeenCalledTimes(2));
    expect(spawnImplementation).toHaveBeenNthCalledWith(
      1,
      artifacts.launcher,
      ["app"],
      expect.objectContaining({
        env: expect.objectContaining({ CODEXHOST_DEV_WEB_UI: path.join(root, "apps", "web-ui") }),
      }),
    );
    expect(spawnImplementation).toHaveBeenNthCalledWith(
      2,
      nodePath,
      webUiWatcherInvocation(root, nodePath).arguments,
      expect.objectContaining({ cwd: root, stdio: "inherit" }),
    );
    process.emit("SIGINT");
    await expect(pending).resolves.toBe(0);
    expect(watcher.kill).toHaveBeenCalledWith("SIGINT");
  });

  it("does not start the watcher when the app launcher exits non-zero", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const root = temporaryDirectory();
    const nodePath = path.join(root, "node");
    materializeAppArtifacts(root, "darwin", nodePath);
    const spawnImplementation = vi.fn(() => exitingChild(2));

    const code = await runDevelopmentApp({
      arguments_: ["--no-build"],
      root,
      platform: "darwin",
      nodePath,
      environment: {},
      spawnImplementation,
      npmBuildInvocation,
      validateArtifacts: validateDevelopmentArtifacts,
      nodeVersionSupported: () => true,
      runChild: runChildStub,
      stopExisting: async () => {},
      restartHost: async () => {},
    });

    expect(code).toBe(2);
    expect(spawnImplementation).toHaveBeenCalledOnce();
  });

  it("supports --shell-only and --no-onboarding without rebuilding Web", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const root = temporaryDirectory();
    const nodePath = path.join(root, "node.exe");
    const artifacts = materializeAppArtifacts(root, "win32", nodePath, { packedWeb: false });
    expect(artifacts.webRuntime).toBe(path.join(root, "packages", "web-server", "dist", "main.js"));
    const calls = [];
    const spawnImplementation = vi.fn((command, args) => {
      calls.push({ command, args });
      return exitingChild(0);
    });

    const code = await runDevelopmentApp({
      arguments_: ["--shell-only", "--no-onboarding"],
      root,
      platform: "win32",
      nodePath,
      environment: { npm_execpath: "/npm-cli.js" },
      spawnImplementation,
      npmBuildInvocation,
      validateArtifacts: validateDevelopmentArtifacts,
      nodeVersionSupported: () => true,
      runChild: runChildStub,
      stopExisting: async () => {},
      restartHost: async () => {},
    });

    expect(code).toBe(0);
    expect(calls).toEqual([
      { command: nodePath, args: ["/npm-cli.js", "run", "build:shell"] },
      { command: artifacts.launcher, args: ["app"] },
      { command: nodePath, args: webUiWatcherInvocation(root, nodePath).arguments },
    ]);
  });

  it.each(["web", "shell"])("stops immediately when the %s build fails", async (failingStage) => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const root = temporaryDirectory();
    const nodePath = path.join(root, "node");
    const spawnImplementation = vi.fn((_command, args) =>
      exitingChild(
        (failingStage === "web" && args.includes("build:web")) ||
          (failingStage === "shell" && args.includes("build:shell"))
          ? 9
          : 0,
      ),
    );
    const stopExisting = vi.fn();

    const code = await runDevelopmentApp({
      arguments_: [],
      root,
      platform: "darwin",
      nodePath,
      environment: { npm_execpath: "/npm-cli.js" },
      spawnImplementation,
      npmBuildInvocation,
      validateArtifacts: validateDevelopmentArtifacts,
      nodeVersionSupported: () => true,
      runChild: runChildStub,
      stopExisting,
      restartHost: async () => {},
    });

    expect(code).toBe(9);
    expect(stopExisting).not.toHaveBeenCalled();
    expect(spawnImplementation).toHaveBeenCalledTimes(failingStage === "web" ? 1 : 2);
  });

  it("stops only shell, watcher, and Web processes while leaving Host and Desktop untouched", async () => {
    const processes = [
      {
        pid: 10,
        parentPid: 1,
        created: "t",
        command:
          "/repo/apps/desktop-shell/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron /repo/apps/desktop-shell --onboarding",
      },
      {
        pid: 11,
        parentPid: 1,
        created: "t",
        command: "/node --import tsx /repo/apps/web-ui/scripts/build.ts --watch",
      },
      {
        pid: 12,
        parentPid: 1,
        created: "t",
        command: "/release/bin/codexhost web-service serve --data /data",
      },
      {
        pid: 13,
        parentPid: 12,
        created: "t",
        command: "/node /release/app/web-server.mjs --background",
      },
      {
        pid: 14,
        parentPid: 1,
        created: "t",
        command: "/node /repo/packages/desktop-control/dist/release-main.js",
      },
      {
        pid: 15,
        parentPid: 1,
        created: "t",
        command: "/node /repo/packages/host-runtime/dist/main.js --codexhost-shared-host",
      },
      {
        pid: 16,
        parentPid: 1,
        created: "t",
        command: "/node /release/app/console-server.mjs serve",
      },
    ];
    const stopped = [];
    await stopRunningShellAndWeb({
      platform: "darwin",
      list: async () => processes,
      identify: (candidate) =>
        identifyStopTarget(candidate, {
          json: async (file) =>
            file === "/repo/package.json"
              ? { name: "codexhost" }
              : file === "/release/app/codexhost-distribution.json"
                ? { schemaVersion: 1, distribution: "installer" }
                : null,
        }),
      stop: async (target) => {
        stopped.push(target.kind);
      },
      log: () => {},
    });

    expect(stopped).toEqual(["shell", "watch", "web-supervisor", "web"]);
  });

  it("builds app launcher invocations and clean environment helpers", () => {
    const artifacts = {
      launcher: "/repo/target/debug/codexhost",
      node: "/usr/local/bin/node",
      hostRuntime: "/repo/packages/host-runtime/dist/main.js",
      shell:
        "/repo/apps/desktop-shell/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
    };
    expect(appLauncherInvocation(artifacts, true)).toEqual({
      command: artifacts.launcher,
      arguments: ["app", "--onboarding"],
    });
    expect(appLauncherInvocation(artifacts, false)).toEqual({
      command: artifacts.launcher,
      arguments: ["app"],
    });
    const env = appLauncherEnvironment(
      { NODE_OPTIONS: "--max-old-space-size=4096", CODEXHOST_DEV_WEB_UI: "/stale/web-ui" },
      artifacts,
    );
    expect(env.NODE_OPTIONS).toBe("--max-old-space-size=4096 --disable-warning=UNDICI-EHPA");
    expect(env).not.toHaveProperty("CODEXHOST_DEV_WEB_UI");
    const watchedEnv = appLauncherEnvironment({}, artifacts, { devWebUi: "/repo/apps/web-ui" });
    expect(watchedEnv.CODEXHOST_DEV_WEB_UI).toBe("/repo/apps/web-ui");
  });
});
