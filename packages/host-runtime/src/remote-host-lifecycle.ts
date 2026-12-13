import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { Duplex } from "node:stream";

import { restartExistingHostService } from "@codexhost/desktop-control";
import WebSocket from "ws";

import { sharedHostDataDirectory, sharedHostLauncherPath } from "./local-shared-host.js";
import {
  inspectRemoteHostInstallation,
  type RemoteHostInstallationStatus,
  type RemoteHostInstallOptions,
  type RemoteHostManifestV1,
} from "./remote-host-install.js";

const CODEXHOST_STATUS_METHOD = "codexhost/update/status";
const DIRECT_PROBE_TIMEOUT_MS = 5_000;
const PROBE_TIMEOUT_MS = 5_000;
// A small server needs about ten seconds to bring the Host up when idle, and longer right
// after an install; a tight deadline reports a failed start for a service that then comes up.
const START_TIMEOUT_MS = 45_000;

export interface RemoteHostRuntimeStatus {
  state: "stopped" | "running" | "conflict" | "unknown";
  socketPath: string;
  protocol?: "codexhost" | "stock-codex" | "unknown";
  message?: string;
}

export type RemoteHostStatus = RemoteHostInstallationStatus & {
  runtime: RemoteHostRuntimeStatus;
};

export interface RemoteHostLifecycleResult {
  state: "running" | "stopped";
  changed: boolean;
  socketPath: string;
  replacedStockCodex?: boolean;
}

interface RemoteHostProbeResponse {
  id?: unknown;
  result?: unknown;
  error?: { code?: unknown; message?: unknown };
}

export function classifyRemoteHostProbeResponse(
  response: RemoteHostProbeResponse,
  socketPath: string,
): RemoteHostRuntimeStatus | null {
  if (response.id !== 1) return null;
  const message = typeof response.error?.message === "string" ? response.error.message : "";
  if (message.includes(`unknown variant \`${CODEXHOST_STATUS_METHOD}\``)) {
    return { state: "conflict", socketPath, protocol: "stock-codex" };
  }
  if (response.result !== undefined || response.error?.code === -32090) {
    return { state: "running", socketPath, protocol: "codexhost" };
  }
  return null;
}

interface RemoteHostLifecycleDependencies {
  inspectInstallation(options: RemoteHostInstallOptions): Promise<RemoteHostInstallationStatus>;
  probeProtocol(
    manifest: RemoteHostManifestV1,
    socketPath: string,
    environment: NodeJS.ProcessEnv,
  ): Promise<RemoteHostRuntimeStatus>;
  runTerminator(
    manifest: RemoteHostManifestV1,
    socketPath: string,
    role: "stock" | "managed",
    environment: NodeJS.ProcessEnv,
  ): Promise<void>;
  launch(manifest: RemoteHostManifestV1, environment: NodeJS.ProcessEnv): void | Promise<void>;
  restartSharedHost(manifest: RemoteHostManifestV1, environment: NodeJS.ProcessEnv): Promise<void>;
  waitForRuntime(
    manifest: RemoteHostManifestV1,
    socketPath: string,
    environment: NodeJS.ProcessEnv,
  ): Promise<RemoteHostRuntimeStatus>;
  socketExists(socketPath: string): Promise<boolean>;
}

let lifecycleDependencyOverrides: Partial<RemoteHostLifecycleDependencies> = {};

function socketPathFor(environment: NodeJS.ProcessEnv): string {
  const codexHome =
    environment.CODEX_HOME ??
    (environment.HOME ? path.join(environment.HOME, ".codex") : undefined);
  if (!codexHome) throw new Error("CODEX_HOME or HOME is required for remote Host lifecycle");
  return path.join(codexHome, "app-server-control", "app-server-control.sock");
}

async function defaultSocketExists(socketPath: string): Promise<boolean> {
  const metadata = await stat(socketPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  return metadata?.isSocket() === true;
}

async function stopChild(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise<void>((resolve) => child.once("close", () => resolve())),
    new Promise<void>((resolve) => setTimeout(resolve, 500)),
  ]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

/** Exported for tests. Resolves on the reply to the status request, or on timeout. */
export async function probeWebSocket(input: {
  socketPath: string;
  createConnection: () => Duplex;
  timeoutMs: number;
  timeoutMessage: string;
}): Promise<RemoteHostRuntimeStatus> {
  const socket = new WebSocket("ws://localhost/", {
    perMessageDeflate: false,
    createConnection: input.createConnection,
  });
  try {
    return await new Promise<RemoteHostRuntimeStatus>((resolve) => {
      let settled = false;
      const finish = (status: RemoteHostRuntimeStatus): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve(status);
      };
      const timeout = setTimeout(
        () =>
          finish({
            state: "unknown",
            socketPath: input.socketPath,
            protocol: "unknown",
            message: input.timeoutMessage,
          }),
        input.timeoutMs,
      );
      socket.once("open", () => {
        socket.send(
          JSON.stringify({
            id: 1,
            method: CODEXHOST_STATUS_METHOD,
            params: {},
          }),
        );
      });
      // A Host announces its Threads to every new connection before it answers, so keep
      // reading until the reply to the status request arrives.
      socket.on("message", (data, isBinary) => {
        if (isBinary) {
          finish({
            state: "unknown",
            socketPath: input.socketPath,
            protocol: "unknown",
            message: "Binary response",
          });
          return;
        }
        try {
          const response = JSON.parse(data.toString("utf8")) as RemoteHostProbeResponse;
          const classification = classifyRemoteHostProbeResponse(response, input.socketPath);
          if (classification) finish(classification);
        } catch (error) {
          finish({
            state: "unknown",
            socketPath: input.socketPath,
            protocol: "unknown",
            message: error instanceof Error ? error.message : String(error),
          });
        }
      });
      socket.once("error", (error) =>
        finish({
          state: "unknown",
          socketPath: input.socketPath,
          protocol: "unknown",
          message: error.message,
        }),
      );
    });
  } finally {
    if (socket.readyState === socket.OPEN) socket.close();
    else socket.terminate();
  }
}

async function probeProtocol(
  manifest: RemoteHostManifestV1,
  socketPath: string,
  environment: NodeJS.ProcessEnv,
): Promise<RemoteHostRuntimeStatus> {
  if (!(await defaultSocketExists(socketPath))) return { state: "stopped", socketPath };
  const direct = await probeWebSocket({
    socketPath,
    createConnection: () => net.createConnection(socketPath),
    timeoutMs: DIRECT_PROBE_TIMEOUT_MS,
    timeoutMessage: "Remote Host direct WebSocket probe timed out",
  });
  if (direct.state !== "unknown") return direct;

  const proxy = spawn(manifest.stockCodexPath, ["app-server", "proxy", "--sock", socketPath], {
    env: environment,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let diagnostics = "";
  proxy.stderr.setEncoding("utf8");
  proxy.stderr.on("data", (chunk: string) => {
    diagnostics = `${diagnostics}${chunk}`.slice(-2_000);
  });
  const tunnel = Duplex.from({ readable: proxy.stdout, writable: proxy.stdin });
  try {
    return await probeWebSocket({
      socketPath,
      createConnection: () => tunnel,
      timeoutMs: PROBE_TIMEOUT_MS,
      timeoutMessage: diagnostics || "Remote Host protocol probe timed out",
    });
  } finally {
    await stopChild(proxy);
  }
}

function installedManifest(status: RemoteHostInstallationStatus): RemoteHostManifestV1 {
  if (status.state === "not-installed") {
    throw new Error("Remote Host is not installed. Run: codexhost remote install");
  }
  return status;
}

function managedEnvironment(
  manifest: RemoteHostManifestV1,
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return {
    ...environment,
    CODEX_INSTALL_DIR: path.dirname(manifest.wrapperPath),
    CODEXHOST_STOCK_CODEX_PATH: manifest.stockCodexPath,
    CODEXHOST_HOST_NODE_PATH: manifest.nodePath,
    CODEXHOST_HOST_RUNTIME_PATH: manifest.hostRuntimePath,
    CODEXHOST_DATA_DIR: manifest.dataDirectory,
    ...(manifest.sharedDataDirectory
      ? { CODEXHOST_SHARED_DATA_DIR: manifest.sharedDataDirectory }
      : {}),
    CODEXHOST_SSH_NATIVE_HOST: manifest.nativeHost ?? "ssh",
    CODEXHOST_REMOTE_SSH_MANAGED: "1",
    CODEXHOST_REMOTE_EXECUTION_SESSION: manifest.executionSession ?? "ssh",
    PATH: `${path.dirname(manifest.wrapperPath)}${path.delimiter}${path.dirname(manifest.stockCodexPath)}${path.delimiter}${environment.PATH ?? "/usr/bin:/bin"}`,
  };
}

function defaultRestartSharedHost(
  manifest: RemoteHostManifestV1,
  environment: NodeJS.ProcessEnv,
): Promise<void> {
  const managed = managedEnvironment(manifest, environment);
  return restartExistingHostService({
    launcher: sharedHostLauncherPath(manifest.hostRuntimePath, managed),
    runtime: manifest.hostRuntimePath,
    node: manifest.nodePath,
    dataDirectory: sharedHostDataDirectory(managed),
    stockCodex: manifest.stockCodexPath,
    ...(environment.CODEX_HOME ? { codexHome: path.resolve(environment.CODEX_HOME) } : {}),
    environment,
  });
}

async function defaultRunTerminator(
  manifest: RemoteHostManifestV1,
  socketPath: string,
  role: "stock" | "managed",
  environment: NodeJS.ProcessEnv,
): Promise<void> {
  const child = spawn(
    manifest.shimPath,
    [
      "--codexhost-remote-terminate",
      role,
      "--socket",
      socketPath,
      "--stock-codex",
      manifest.stockCodexPath,
      "--node",
      manifest.nodePath,
      "--host-runtime",
      manifest.hostRuntimePath,
    ],
    { env: environment, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => (stdout += chunk));
  child.stderr.on("data", (chunk: string) => (stderr += chunk));
  const code = await new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (exitCode) => resolve(exitCode ?? 1));
  });
  if (code !== 0) {
    throw new Error(
      (stderr || stdout || `Remote ${role} listener termination failed with code ${code}`).trim(),
    );
  }
}

async function defaultWaitForRuntime(
  manifest: RemoteHostManifestV1,
  socketPath: string,
  environment: NodeJS.ProcessEnv,
): Promise<RemoteHostRuntimeStatus> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  let last: RemoteHostRuntimeStatus = { state: "stopped", socketPath };
  while (Date.now() < deadline) {
    last = await dependencies().probeProtocol(manifest, socketPath, environment);
    if (last.state === "running") return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(last.message ?? `Remote Host did not become ready at ${socketPath}`);
}

async function defaultLaunch(
  manifest: RemoteHostManifestV1,
  environment: NodeJS.ProcessEnv,
): Promise<void> {
  const child = spawn(
    manifest.wrapperPath,
    ["-c", "features.code_mode_host=true", "app-server", "--listen", "unix://"],
    {
      env: managedEnvironment(manifest, environment),
      stdio: ["ignore", "ignore", "pipe"],
      detached: true,
    },
  );
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr = `${stderr}${chunk}`.slice(-2_000);
  });
  // The startup shim exits after handing off the listener, not with the daemon.
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else {
        reject(
          new Error(
            stderr.trim() || `Remote Host startup failed (${signal ?? `exit code ${code}`})`,
          ),
        );
      }
    });
  });
}

function dependencies(): RemoteHostLifecycleDependencies {
  return {
    inspectInstallation: inspectRemoteHostInstallation,
    probeProtocol,
    runTerminator: defaultRunTerminator,
    launch: defaultLaunch,
    restartSharedHost: defaultRestartSharedHost,
    waitForRuntime: defaultWaitForRuntime,
    socketExists: defaultSocketExists,
    ...lifecycleDependencyOverrides,
  };
}

export function setRemoteHostLifecycleDependenciesForTest(
  overrides: Partial<RemoteHostLifecycleDependencies>,
): () => void {
  const previous = lifecycleDependencyOverrides;
  lifecycleDependencyOverrides = overrides;
  return () => {
    lifecycleDependencyOverrides = previous;
  };
}

export async function inspectRemoteHost(
  options: RemoteHostInstallOptions,
): Promise<RemoteHostStatus> {
  const environment = options.environment ?? process.env;
  const lifecycle = dependencies();
  const installation = await lifecycle.inspectInstallation(options);
  const socketPath = socketPathFor(environment);
  if (installation.state === "not-installed") {
    return { ...installation, runtime: { state: "stopped", socketPath } };
  }
  return {
    ...installation,
    runtime: await lifecycle.probeProtocol(installation, socketPath, environment),
  };
}

export async function startRemoteHost(
  options: RemoteHostInstallOptions,
): Promise<RemoteHostLifecycleResult> {
  const environment = options.environment ?? process.env;
  if ((options.platform ?? process.platform) === "win32") {
    throw new Error("Remote Host lifecycle must run on the macOS or Linux SSH host");
  }
  const lifecycle = dependencies();
  const manifest = startableManifest(await lifecycle.inspectInstallation(options), options);
  const socketPath = socketPathFor(environment);
  const current = await lifecycle.probeProtocol(manifest, socketPath, environment);
  if (current.state === "running") {
    return { state: "running", changed: false, socketPath };
  }
  let replacedStockCodex = false;
  if (current.state !== "stopped") {
    await lifecycle.runTerminator(manifest, socketPath, "stock", environment);
    replacedStockCodex = true;
  }
  await lifecycle.launch(manifest, environment);
  await lifecycle.waitForRuntime(manifest, socketPath, environment);
  return { state: "running", changed: true, socketPath, replacedStockCodex };
}

function startableManifest(
  installation: RemoteHostInstallationStatus,
  options: RemoteHostInstallOptions,
): RemoteHostManifestV1 {
  if (installation.state === "degraded") {
    throw new Error(`Remote Host installation is degraded: ${installation.issues.join("; ")}`);
  }
  const manifest = installedManifest(installation);
  if (
    manifest.executionSession === "desktop" &&
    (options.platform ?? process.platform) !== "darwin"
  ) {
    throw new Error("Desktop execution session requires macOS");
  }
  return manifest;
}

export async function stopRemoteHost(
  options: RemoteHostInstallOptions,
): Promise<RemoteHostLifecycleResult> {
  const environment = options.environment ?? process.env;
  if ((options.platform ?? process.platform) === "win32") {
    throw new Error("Remote Host lifecycle must run on the macOS or Linux SSH host");
  }
  const lifecycle = dependencies();
  // An update can make the previous shell profile/entrypoint obsolete before reinstalling it.
  // Stopping the existing listener does not launch either: protocol probing and the native
  // terminator's socket-owner/process-identity checks still gate termination.
  const manifest = installedManifest(await lifecycle.inspectInstallation(options));
  const socketPath = socketPathFor(environment);
  const current = await lifecycle.probeProtocol(manifest, socketPath, environment);
  if (current.state === "stopped") return { state: "stopped", changed: false, socketPath };
  if (current.state !== "running") {
    throw new Error(
      current.message ?? `Remote Host socket is not owned by codexhost: ${socketPath}`,
    );
  }
  await stopManagedListener(lifecycle, manifest, socketPath, environment);
  return { state: "stopped", changed: true, socketPath };
}

async function stopManagedListener(
  lifecycle: RemoteHostLifecycleDependencies,
  manifest: RemoteHostManifestV1,
  socketPath: string,
  environment: NodeJS.ProcessEnv,
) {
  await lifecycle.runTerminator(manifest, socketPath, "managed", environment);
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (await lifecycle.socketExists(socketPath)) {
    if (Date.now() >= deadline) throw new Error(`Remote Host socket did not close: ${socketPath}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export async function restartRemoteHost(
  options: RemoteHostInstallOptions,
): Promise<RemoteHostLifecycleResult> {
  if ((options.platform ?? process.platform) === "win32") {
    throw new Error("Remote Host lifecycle must run on the macOS or Linux SSH host");
  }
  const environment = options.environment ?? process.env;
  const lifecycle = dependencies();
  const manifest = startableManifest(await lifecycle.inspectInstallation(options), options);
  const socketPath = socketPathFor(environment);
  const current = await lifecycle.probeProtocol(manifest, socketPath, environment);
  if (current.state === "conflict") {
    throw new Error(`Remote Host socket is not owned by codexhost: ${socketPath}`);
  }
  if (current.state !== "stopped") {
    // A hung listener may not answer the probe. The native terminator still checks its owner.
    await stopManagedListener(lifecycle, manifest, socketPath, environment);
  }
  const startListener = async () => {
    // Unlike remote start, an explicit restart must never replace a stock listener.
    await lifecycle.launch(manifest, environment);
    await lifecycle.waitForRuntime(manifest, socketPath, environment);
  };
  try {
    await lifecycle.restartSharedHost(manifest, environment);
  } catch (error) {
    // Recover SSH access even when the independent owner could not be refreshed.
    try {
      await startListener();
    } catch (recoveryError) {
      throw new AggregateError(
        [error, recoveryError],
        `${error}; SSH listener failed to start: ${recoveryError}`,
      );
    }
    throw new Error(`SSH listener started, but the Shared Host could not be restarted: ${error}`);
  }
  await startListener();
  return { state: "running", changed: true, socketPath };
}
