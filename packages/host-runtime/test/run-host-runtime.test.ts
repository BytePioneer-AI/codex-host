import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

import { describe, expect, it, vi } from "vitest";
import WebSocket from "ws";

import {
  createRemoteOfficialAppServerPlan,
  delegationCliEnvironment,
  hasLauncherManagedUpdateRuntime,
  MANAGED_REMOTE_APP_SERVER_PROCESS_TITLE,
  resolveHostRuntimePaths,
} from "../src/run-host-runtime.js";

describe("Host Runtime composition", () => {
  it.skipIf(process.platform === "win32")(
    "accepts SSH initialization before the shared native Host is ready",
    async () => {
      const root = mkdtempSync("/tmp/ch-relay-");
      const runtime = path.resolve("packages/host-runtime/dist/main.js");
      const launcher = path.join(root, "launcher");
      const sockets = path.join(root, ".codex", "app-server-control");
      // Hold host ensure at an external boundary until the actual transport has replied.
      writeFileSync(
        launcher,
        `#!/bin/sh
set -eu
[ "$1 $2" = "host ensure" ]
touch "$HOME/starting"
while [ ! -f "$HOME/release" ] && [ -d "$HOME" ]; do sleep 0.05; done
exit 1
`,
        { mode: 0o700 },
      );
      const child = spawn(process.execPath, [runtime, "app-server", "--listen", "unix://"], {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          CODEX_HOME: path.join(root, ".codex"),
          CODEXHOST_DATA_DIR: path.join(root, "ssh"),
          CODEXHOST_SHARED_DATA_DIR: path.join(root, "shared"),
          CODEXHOST_SSH_NATIVE_HOST: "shared",
          CODEXHOST_HOST_RUNTIME_PATH: runtime,
          CODEXHOST_LAUNCHER_EXECUTABLE: launcher,
          CODEXHOST_STOCK_CODEX_PATH: process.execPath,
          CODEXHOST_EXTERNAL_CLIENT_PORT: "off",
          CODEXHOST_DISABLE_DEFAULT_EXTENSIONS: "1",
        },
        stdio: "ignore",
      });
      const exited = once(child, "exit");
      let socket: WebSocket | undefined;
      try {
        await vi.waitFor(
          () => {
            expect(existsSync(path.join(root, "starting"))).toBe(true);
            expect(statSync(path.join(sockets, "codexhost-threads.sock")).isSocket()).toBe(true);
          },
          { timeout: 5000 },
        );
        const signal = AbortSignal.timeout(3000);
        socket = new WebSocket(`ws+unix://${path.join(sockets, "app-server-control.sock")}:/`);
        await once(socket, "open", { signal });
        const reply = once(socket, "message", { signal });
        socket.send(
          JSON.stringify({
            id: 1,
            method: "initialize",
            params: { clientInfo: { name: "ssh-test", version: "1" } },
          }),
        );
        expect(JSON.parse(String((await reply)[0]))).toMatchObject({
          id: 1,
          result: { userAgent: "codexhost", codexHome: path.join(root, ".codex") },
        });
      } finally {
        socket?.terminate();
        writeFileSync(path.join(root, "release"), "");
        child.kill();
        await exited;
        rmSync(root, { recursive: true, force: true });
      }
    },
    10000,
  );

  it("pins a directly launched remote Runtime to its own packaged CLI and Node", () => {
    const root = mkdtempSync(path.join(tmpdir(), "cx-runtime-cli-"));
    const runtime = path.join(root, "app", "host-runtime.mjs");
    const launcher = path.join(
      root,
      "bin",
      process.platform === "win32" ? "codexhost.exe" : "codexhost",
    );
    try {
      expect(delegationCliEnvironment({}, runtime)).toEqual({});
      mkdirSync(path.dirname(launcher), { recursive: true });
      writeFileSync(launcher, "synthetic executable");
      expect(delegationCliEnvironment({}, runtime)).toEqual({
        CODEXHOST_CLI_PATH: launcher,
        CODEXHOST_CLI_NODE_PATH: process.execPath,
      });
      expect(
        delegationCliEnvironment(
          { CODEXHOST_CLI_PATH: "/explicit/cli", CODEXHOST_CLI_NODE_PATH: process.execPath },
          runtime,
        ),
      ).toEqual({
        CODEXHOST_CLI_PATH: "/explicit/cli",
        CODEXHOST_CLI_NODE_PATH: process.execPath,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("keeps the native Launcher as the CLI and supplies npm's Node only when present", () => {
    const launcher = path.resolve("/opt/codexhost/bin/codexhost");
    const node = path.resolve("/usr/local/bin/node");

    expect(delegationCliEnvironment({ CODEXHOST_LAUNCHER_EXECUTABLE: launcher })).toEqual({
      CODEXHOST_CLI_PATH: launcher,
    });
    expect(
      delegationCliEnvironment({
        CODEXHOST_LAUNCHER_EXECUTABLE: launcher,
        CODEXHOST_NPM_NODE_PATH: node,
      }),
    ).toEqual({ CODEXHOST_CLI_PATH: launcher, CODEXHOST_CLI_NODE_PATH: node });
    expect(
      delegationCliEnvironment({
        CODEXHOST_LAUNCHER_EXECUTABLE: launcher,
        CODEXHOST_NPM_NODE_PATH: "node",
      }),
    ).toEqual({ CODEXHOST_CLI_PATH: launcher });
    expect(delegationCliEnvironment({})).toEqual({});
  });

  it("keeps the managed listener outside the official Desktop bootstrap kill selector", () => {
    const officialDesktopBootstrapKillSelector = /codex.*desktop-ssh-websocket-v0\.sock/;

    expect(MANAGED_REMOTE_APP_SERVER_PROCESS_TITLE).not.toMatch(
      officialDesktopBootstrapKillSelector,
    );
  });

  it("shares one official listener across every remote Host session", () => {
    expect(
      createRemoteOfficialAppServerPlan(
        ["app-server", "--listen", "unix://", "--analytics-default-enabled"],
        "/Users/developer/.codex/app-server-control/app-server-control.sock",
        "fixture1234",
      ),
    ).toEqual({
      socketPath: "/Users/developer/.codex/app-server-control/.c-fixture1234.sock",
      listenerArguments: [
        "app-server",
        "--listen",
        "unix:///Users/developer/.codex/app-server-control/.c-fixture1234.sock",
        "--analytics-default-enabled",
      ],
    });
  });

  it("disables launcher-owned updates for a direct SSH Host invocation", () => {
    expect(hasLauncherManagedUpdateRuntime({})).toBe(false);
    expect(
      hasLauncherManagedUpdateRuntime({
        CODEXHOST_LAUNCHER_PID: "4321",
      }),
    ).toBe(true);
  });

  it("keeps application updates off for a source launch while runtime maintenance stays on", () => {
    const sourceRuntime = path.resolve("repo", "packages", "host-runtime", "dist", "main.js");
    const environment = {
      CODEXHOST_LAUNCHER_PID: "4321",
      CODEXHOST_HOST_RUNTIME_PATH: sourceRuntime,
    };

    expect(resolveHostRuntimePaths({ environment })).toEqual({
      packaged: undefined,
      maintenance: sourceRuntime,
    });

    const packagedRuntime = path.resolve("opt", "codexhost", "app", "host-runtime.mjs");
    expect(
      resolveHostRuntimePaths({
        environment,
        hostRuntimeUrl: pathToFileURL(packagedRuntime).href,
      }),
    ).toEqual({ packaged: packagedRuntime, maintenance: packagedRuntime });
    expect(resolveHostRuntimePaths({ environment: {} })).toEqual({
      packaged: undefined,
      maintenance: undefined,
    });
  });

  it("disables npm updates when a copied remote Host Runtime is outside the npm package root", () => {
    const packageRoot = path.resolve("global", "platform-package");
    const remoteRuntime = path.resolve("remote", "runtime", "app", "host-runtime.mjs");
    const environment = {
      CODEXHOST_LAUNCHER_PID: "4321",
      CODEXHOST_NPM_PACKAGE_ROOT: packageRoot,
    };

    expect(hasLauncherManagedUpdateRuntime(environment, remoteRuntime)).toBe(false);
    expect(
      hasLauncherManagedUpdateRuntime(
        environment,
        path.join(packageRoot, "app", "host-runtime.mjs"),
      ),
    ).toBe(true);
  });

  it.runIf(process.platform === "win32").each([
    ["ordinary drive path", "C:\\npm\\platform", "C:\\npm\\platform\\app\\host-runtime.mjs", true],
    [
      "drive and directory case",
      "c:\\npm\\PLATFORM",
      "C:\\npm\\platform\\app\\host-runtime.mjs",
      true,
    ],
    ["sibling directory", "C:\\npm\\platform", "C:\\npm\\other\\app\\host-runtime.mjs", false],
  ])("checks launcher ownership for a Windows %s", (_name, root, runtime, expected) => {
    expect(
      hasLauncherManagedUpdateRuntime(
        {
          CODEXHOST_LAUNCHER_PID: "4321",
          CODEXHOST_NPM_PACKAGE_ROOT: root,
        },
        runtime,
      ),
    ).toBe(expected);
  });

  it.each([
    [
      "extended npm root",
      "\\\\?\\C:\\npm\\platform",
      "c:\\npm\\platform\\app\\host-runtime.mjs",
      true,
    ],
    [
      "extended Host runtime",
      "C:\\npm\\platform",
      "\\\\?\\c:\\npm\\platform\\app\\host-runtime.mjs",
      true,
    ],
    [
      "extended UNC root",
      "\\\\?\\UNC\\Server\\share\\platform",
      "\\\\server\\share\\platform\\app\\host-runtime.mjs",
      true,
    ],
    [
      "different UNC share",
      "\\\\?\\UNC\\server\\share\\platform",
      "\\\\server\\other\\platform\\app\\host-runtime.mjs",
      false,
    ],
    [
      "relative npm root",
      "npm\\platform",
      "\\\\?\\C:\\npm\\platform\\app\\host-runtime.mjs",
      false,
    ],
  ])("checks launcher ownership for an %s", (_name, root, runtime, expected) => {
    expect(
      hasLauncherManagedUpdateRuntime(
        {
          CODEXHOST_LAUNCHER_PID: "4321",
          CODEXHOST_NPM_PACKAGE_ROOT: root,
        },
        runtime,
      ),
    ).toBe(expected);
  });
});
