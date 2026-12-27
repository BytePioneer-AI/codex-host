import type { ExtensionBackendServices } from "@codexhost/shared-contracts";

export function createExtensionWindows(
  executable: string | undefined,
  dataDir: string,
  hostDataDir?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): ExtensionBackendServices["windows"] {
  const { spawn } = process.getBuiltinModule("node:child_process");
  const { createHash } = process.getBuiltinModule("node:crypto");
  const { existsSync, readdirSync, readFileSync, realpathSync, statSync } =
    process.getBuiltinModule("node:fs");
  const net = process.getBuiltinModule("node:net");
  const path = process.getBuiltinModule("node:path");

  type InstanceRecord = {
    pid: number;
    started_at_micros: string;
    port: number;
    nonce: string;
  };
  type SendResult =
    | { kind: "ok" }
    | { kind: "rejected"; error: Error }
    | { kind: "timeout"; error: Error }
    | { kind: "unreachable"; error: Error };

  const INSTANCE_FILE = "desktop-shell-instance.json";
  const RUNTIME_MANIFEST_FILE = "desktop-shell-runtime.json";
  const RUNTIME_READY_FILE = ".runtime-ready.json";
  const MAX_RECORD_BYTES = 16 * 1024;
  const MAX_RUNTIME_RECORD_BYTES = 64 * 1024;
  const REQUEST_TIMEOUT_MS = 500;
  const OPEN_REQUEST_TIMEOUT_MS = 2_500;
  const STARTUP_TIMEOUT_MS = 8_000;
  const POLL_INTERVAL_MS = 50;

  const hasExistingFile = (candidate: string | undefined): candidate is string =>
    typeof candidate === "string" && path.isAbsolute(candidate) && existsSync(candidate);

  const isPathToken = (value: unknown): value is string =>
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 64 &&
    !value.startsWith(".") &&
    /^[A-Za-z0-9._-]+$/u.test(value);

  const isSafeRelativePosixPath = (value: unknown): value is string => {
    if (typeof value !== "string" || !value || value.includes("\\")) return false;
    if (path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) return false;
    return value
      .split("/")
      .every((segment) => segment !== "" && segment !== "." && segment !== "..");
  };

  const readBoundedJsonObject = (
    filePath: string,
    maxBytes: number,
  ): Record<string, unknown> | null => {
    let info;
    try {
      info = statSync(filePath);
    } catch {
      return null;
    }
    if (!info.isFile() || info.size > maxBytes) return null;
    try {
      const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      return parsed as Record<string, unknown>;
    } catch {
      return null;
    }
  };

  const isFileInsideDirectory = (rootDir: string, relativePosixPath: string): boolean => {
    try {
      const resolvedRoot = realpathSync(rootDir);
      const candidate = realpathSync(path.join(resolvedRoot, ...relativePosixPath.split("/")));
      const relative = path.relative(resolvedRoot, candidate);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return false;
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  };

  const isReadyRuntimeDirectory = (
    versionDir: string,
    expected?: { runtimeVersion: string; sha256: string },
  ): boolean => {
    const ready = readBoundedJsonObject(
      path.join(versionDir, RUNTIME_READY_FILE),
      MAX_RUNTIME_RECORD_BYTES,
    );
    if (!ready) return false;
    if (ready.schemaVersion !== 1) return false;
    if (typeof ready.runtimeVersion !== "string" || !ready.runtimeVersion) return false;
    if (
      expected &&
      (ready.runtimeVersion !== expected.runtimeVersion ||
        typeof ready.sha256 !== "string" ||
        ready.sha256.toLowerCase() !== expected.sha256.toLowerCase())
    ) {
      return false;
    }
    if (!isSafeRelativePosixPath(ready.executableRelativePath)) return false;
    return isFileInsideDirectory(versionDir, ready.executableRelativePath);
  };

  const isProcessAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return Boolean(
        error && typeof error === "object" && "code" in error && error.code === "EPERM",
      );
    }
  };

  const readLiveInstanceRecord = (dir: string): InstanceRecord | null => {
    const recordPath = path.join(dir, INSTANCE_FILE);
    let info;
    try {
      info = statSync(recordPath);
    } catch {
      return null;
    }
    if (!info.isFile() || info.size > MAX_RECORD_BYTES) return null;
    const rawText = (() => {
      try {
        return readFileSync(recordPath, "utf8");
      } catch {
        return null;
      }
    })();
    if (rawText === null) return null;
    const byObject = new WeakMap<object, string>();
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText, function (
        this: unknown,
        key: string,
        value: unknown,
        context?: { source?: string },
      ): unknown {
        if (
          key === "started_at_micros" &&
          typeof value === "number" &&
          context &&
          typeof context.source === "string" &&
          this !== null &&
          typeof this === "object"
        ) {
          byObject.set(this, context.source);
        }
        return value;
      } as (this: unknown, key: string, value: unknown) => unknown);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const raw = parsed as Record<string, unknown>;
    const pid = raw.pid;
    const startedAtMicros = byObject.get(parsed);
    const port = raw.port;
    const nonce = raw.nonce;
    let validStartedAt = false;
    if (typeof startedAtMicros === "string" && /^[1-9]\d*$/u.test(startedAtMicros)) {
      try {
        validStartedAt = BigInt(startedAtMicros) <= 18_446_744_073_709_551_615n;
      } catch {
        validStartedAt = false;
      }
    }
    if (
      typeof pid !== "number" ||
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      !validStartedAt ||
      typeof port !== "number" ||
      !Number.isInteger(port) ||
      port <= 0 ||
      port > 65535 ||
      typeof nonce !== "string" ||
      !/^[0-9a-fA-F]{64}$/u.test(nonce)
    )
      return null;
    if (!isProcessAlive(pid)) return null;
    return { pid, started_at_micros: startedAtMicros!, port, nonce };
  };

  const parseResponseLine = (rawLine: string): SendResult => {
    const line = rawLine.trim();
    if (line === "ok") return { kind: "ok" };
    if (line === "denied") {
      return {
        kind: "rejected",
        error: new Error("CodexHost Desktop Shell rejected the request"),
      };
    }
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === "object") {
        const record = parsed as Record<string, unknown>;
        if (record.ok === true) return { kind: "ok" };
        if (record.ok === false) {
          const message =
            typeof record.error === "string" && record.error.trim()
              ? record.error
              : "CodexHost Desktop Shell rejected the request";
          return { kind: "rejected", error: new Error(message) };
        }
      }
    } catch {
      // Fall through to invalid response error.
    }
    return {
      kind: "rejected",
      error: new Error("CodexHost Desktop Shell returned an invalid response"),
    };
  };

  const sendInstanceAction = (
    record: InstanceRecord,
    action: unknown,
    timeoutMs: number,
  ): Promise<SendResult> =>
    new Promise((resolve) => {
      let settled = false;
      let connected = false;
      let buffer = "";
      const socket = net.createConnection({ host: "127.0.0.1", port: record.port });
      const finish = (result: SendResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        resolve(result);
      };
      const timer = setTimeout(() => {
        finish(
          connected
            ? { kind: "timeout", error: new Error("CodexHost Desktop Shell request timed out") }
            : {
                kind: "unreachable",
                error: new Error("Cannot contact CodexHost Desktop Shell"),
              },
        );
      }, timeoutMs);
      socket.once("connect", () => {
        connected = true;
        socket.write(`${JSON.stringify({ nonce: record.nonce, action })}\n`);
      });
      socket.on("data", (chunk: Buffer) => {
        buffer = (buffer + chunk.toString("utf8")).slice(0, 4096);
        const newlineIndex = buffer.indexOf("\n");
        if (newlineIndex >= 0) {
          finish(parseResponseLine(buffer.slice(0, newlineIndex)));
        }
      });
      socket.once("error", (error) => {
        finish({
          kind: "unreachable",
          error: error instanceof Error ? error : new Error(String(error)),
        });
      });
      socket.once("close", () => {
        if (settled) return;
        if (buffer.trim()) {
          finish(parseResponseLine(buffer));
          return;
        }
        finish({
          kind: "unreachable",
          error: new Error("CodexHost Desktop Shell closed the connection"),
        });
      });
    });

  const shellExecutable = hasExistingFile(executable) ? executable : undefined;
  const launcherExecutable = hasExistingFile(env.CODEXHOST_LAUNCHER_EXECUTABLE)
    ? env.CODEXHOST_LAUNCHER_EXECUTABLE
    : undefined;
  const validHostDataDir =
    typeof hostDataDir === "string" && path.isAbsolute(hostDataDir) ? hostDataDir : undefined;
  const effectiveHostDataDir =
    validHostDataDir ??
    (typeof dataDir === "string" && path.isAbsolute(dataDir) ? dataDir : undefined);
  const hasLiveInstance = (): boolean =>
    Boolean(validHostDataDir && readLiveInstanceRecord(validHostDataDir));

  const hasColocatedShell = (): boolean => {
    if (!launcherExecutable) return false;
    const exeDir = path.dirname(launcherExecutable);
    const parentDir = path.dirname(exeDir);
    const exeSuffix = platform === "win32" ? ".exe" : "";
    const shellName = `codexhost-shell${exeSuffix}`;
    const candidates: string[] = [];

    // Source checkout layout: <repo>/target/{debug,release}/codexhost[.exe]
    const profileName = path.basename(exeDir);
    if (
      (profileName === "debug" || profileName === "release") &&
      path.basename(parentDir) === "target"
    ) {
      const repoRoot = path.dirname(parentDir);
      const devElectron =
        platform === "darwin"
          ? path.join(
              repoRoot,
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
          : platform === "win32"
            ? path.join(
                repoRoot,
                "apps",
                "desktop-shell",
                "node_modules",
                "electron",
                "dist",
                "electron.exe",
              )
            : path.join(
                repoRoot,
                "apps",
                "desktop-shell",
                "node_modules",
                "electron",
                "dist",
                "electron",
              );
      candidates.push(devElectron, path.join(exeDir, shellName));
    } else if (path.basename(exeDir) === "MacOS" && path.basename(parentDir) === "Contents") {
      // macOS installer bundle: codexhost.app/Contents/MacOS/codexhost
      candidates.push(
        path.join(parentDir, "Helpers", "CodexHost.app", "Contents", "MacOS", "CodexHost"),
        path.join(
          parentDir,
          "Resources",
          "libexec",
          "CodexHost.app",
          "Contents",
          "MacOS",
          "CodexHost",
        ),
        path.join(parentDir, "Resources", "libexec", shellName),
      );
    } else {
      // Standard installed layout: <root>/bin/codexhost[.exe]
      candidates.push(
        path.join(parentDir, "libexec", "CodexHost.app", "Contents", "MacOS", "CodexHost"),
        path.join(parentDir, "libexec", "codexhost-shell", shellName),
        path.join(parentDir, "libexec", shellName),
        path.join(exeDir, shellName),
      );
    }
    return candidates.some((candidate) => {
      try {
        return statSync(candidate).isFile();
      } catch {
        return false;
      }
    });
  };

  const findRuntimeManifestPath = (): string | undefined => {
    const candidates: string[] = [];
    if (
      typeof env.CODEXHOST_SHELL_APP_DIR === "string" &&
      path.isAbsolute(env.CODEXHOST_SHELL_APP_DIR)
    ) {
      candidates.push(path.resolve(env.CODEXHOST_SHELL_APP_DIR, "..", RUNTIME_MANIFEST_FILE));
    }
    if (launcherExecutable) {
      const parentDir = path.dirname(path.dirname(launcherExecutable));
      candidates.push(
        path.join(parentDir, "app", RUNTIME_MANIFEST_FILE),
        path.join(parentDir, "Resources", "app", RUNTIME_MANIFEST_FILE),
      );
    }
    return candidates.find((candidate) => {
      try {
        return statSync(candidate).isFile();
      } catch {
        return false;
      }
    });
  };

  const hasReadyCachedRuntime = (hostDir: string): boolean => {
    const runtimeCacheDir =
      typeof env.CODEXHOST_RUNTIME_CACHE_DIR === "string" &&
      path.isAbsolute(env.CODEXHOST_RUNTIME_CACHE_DIR)
        ? env.CODEXHOST_RUNTIME_CACHE_DIR
        : path.join(hostDir, "runtime");

    const manifestPath = findRuntimeManifestPath();
    if (manifestPath) {
      const manifest = readBoundedJsonObject(manifestPath, MAX_RUNTIME_RECORD_BYTES);
      if (
        !manifest ||
        manifest.schemaVersion !== 1 ||
        !isPathToken(manifest.runtimeVersion) ||
        !isPathToken(manifest.target) ||
        typeof manifest.sha256 !== "string" ||
        !/^[0-9a-fA-F]{64}$/u.test(manifest.sha256)
      ) {
        return false;
      }
      const versionDir = path.join(
        runtimeCacheDir,
        `electron-${manifest.runtimeVersion}-${manifest.target}`,
      );
      return isReadyRuntimeDirectory(versionDir, {
        runtimeVersion: manifest.runtimeVersion,
        sha256: manifest.sha256,
      });
    }

    let entries;
    try {
      entries = readdirSync(runtimeCacheDir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith("electron-")) continue;
      if (isReadyRuntimeDirectory(path.join(runtimeCacheDir, entry.name))) {
        return true;
      }
    }
    return false;
  };

  const isAvailable = (): boolean =>
    Boolean(
      shellExecutable ||
      hasLiveInstance() ||
      (validHostDataDir &&
        launcherExecutable &&
        (hasColocatedShell() || hasReadyCachedRuntime(validHostDataDir))),
    );
  const isWayland =
    platform === "linux" &&
    (Boolean(env.WAYLAND_DISPLAY?.trim()) ||
      env.XDG_SESSION_TYPE?.trim().toLowerCase() === "wayland");
  const windowId = `ext-${createHash("sha256").update(path.resolve(dataDir)).digest("hex").slice(0, 16)}`;

  const baseEnvironment: NodeJS.ProcessEnv = {};
  for (const name of [
    "SystemRoot",
    "PATH",
    "USERPROFILE",
    "HOME",
    "APPDATA",
    "LOCALAPPDATA",
    "TEMP",
    "TMP",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XDG_SESSION_TYPE",
    "XDG_RUNTIME_DIR",
    "XDG_CONFIG_HOME",
    "DBUS_SESSION_BUS_ADDRESS",
    "LANG",
    "LC_ALL",
    "CODEXHOST_DESKTOP_SHELL_PATH",
    "CODEXHOST_SHELL_APP_DIR",
    "CODEXHOST_RUNTIME_CACHE_DIR",
  ]) {
    if (env[name] !== undefined) baseEnvironment[name] = env[name];
  }
  delete baseEnvironment.ELECTRON_RUN_AS_NODE;

  let opening: Promise<void> | undefined;
  let cancelOpening: (() => void) | undefined;

  const dispatchAction = async (
    targetHostDataDir: string,
    action: unknown,
    unavailableMessage: string,
    registerCancel?: (cancel: () => void) => void,
  ): Promise<void> => {
    const requestTimeoutMs =
      typeof action === "object" && action !== null && "extensionWindowOpen" in action
        ? OPEN_REQUEST_TIMEOUT_MS
        : REQUEST_TIMEOUT_MS;
    const initialRecord = readLiveInstanceRecord(targetHostDataDir);
    let staleRecordKey: string | null = null;
    if (initialRecord) {
      const result = await sendInstanceAction(initialRecord, action, requestTimeoutMs);
      if (result.kind === "ok") return;
      if (result.kind === "rejected" || result.kind === "timeout") throw result.error;
      staleRecordKey = `${initialRecord.pid}:${initialRecord.port}:${initialRecord.nonce}`;
    }

    if (!launcherExecutable && !shellExecutable) {
      throw new Error(unavailableMessage);
    }

    let cancelled = false;
    let spawnError: Error | null = null;
    let exitError: Error | null = null;
    let wakeWaiter: (() => void) | undefined;
    const wake = () => {
      const resolve = wakeWaiter;
      wakeWaiter = undefined;
      resolve?.();
    };
    registerCancel?.(() => {
      cancelled = true;
      wake();
    });

    const child = launcherExecutable
      ? spawn(launcherExecutable, ["app", "--tray"], {
          stdio: ["ignore", "ignore", "pipe"],
          windowsHide: true,
          detached: platform !== "win32",
          env: {
            ...baseEnvironment,
            CODEXHOST_DATA_DIR: targetHostDataDir,
          },
        })
      : spawn(shellExecutable!, ["--tray", "--data-dir", targetHostDataDir], {
          stdio: "ignore",
          windowsHide: true,
          detached: platform !== "win32",
          env: { ...baseEnvironment },
        });

    let stderrDetail = "";
    if (child.stderr) {
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderrDetail = (stderrDetail + chunk).slice(-512);
      });
    }

    child.once("error", (error) => {
      spawnError = error instanceof Error ? error : new Error(String(error));
      wake();
    });
    child.once("exit", (code, signal) => {
      if ((code !== null && code !== 0) || signal !== null) {
        const detail = stderrDetail.trim();
        exitError = new Error(
          detail
            ? `CodexHost Desktop Shell is unavailable: ${detail}`
            : `CodexHost Desktop Shell exited (${signal ?? code})`,
        );
        wake();
      }
    });

    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    try {
      while (true) {
        if (cancelled) throw new Error("Native window startup cancelled");
        const record = readLiveInstanceRecord(targetHostDataDir);
        const recordKey = record ? `${record.pid}:${record.port}:${record.nonce}` : null;
        if (record && recordKey !== staleRecordKey) {
          const result = await sendInstanceAction(record, action, requestTimeoutMs);
          if (result.kind === "ok") return;
          if (result.kind === "rejected" || result.kind === "timeout") throw result.error;
        }
        if (spawnError) throw spawnError;
        if (exitError) throw exitError;
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error("Native window startup timed out");
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(
            () => {
              if (wakeWaiter === onWake) wakeWaiter = undefined;
              resolve();
            },
            Math.min(POLL_INTERVAL_MS, remaining),
          );
          const onWake = () => {
            clearTimeout(timer);
            resolve();
          };
          wakeWaiter = onWake;
        });
      }
    } finally {
      wakeWaiter = undefined;
      child.stderr?.destroy();
      try {
        child.unref();
      } catch {
        // Ignore if the process handle already exited or cannot be unref'd.
      }
    }
  };

  const close = async (): Promise<void> => {
    const cancel = cancelOpening;
    cancelOpening = undefined;
    cancel?.();
    if (!effectiveHostDataDir) return;
    const record = readLiveInstanceRecord(effectiveHostDataDir);
    if (!record) return;
    await sendInstanceAction(
      record,
      { extensionWindowClose: { windowId } },
      REQUEST_TIMEOUT_MS,
    ).catch(() => undefined);
  };

  return {
    get available() {
      return isAvailable();
    },
    get clickThroughSupported() {
      return isAvailable() && !isWayland;
    },
    async open(options) {
      if (!isAvailable() || !effectiveHostDataDir) {
        if (validHostDataDir && launcherExecutable && platform !== "linux") {
          throw new Error(
            "CodexHost Desktop Shell managed windows are unavailable: desktop runtime is not installed yet. Run `codexhost app` once to complete desktop runtime installation.",
          );
        }
        throw new Error("CodexHost Desktop Shell managed windows are unavailable");
      }
      let url: URL;
      try {
        url = new URL(options.url);
      } catch {
        throw new Error("Extension windows require a loopback HTTP URL");
      }
      if (
        url.protocol !== "http:" ||
        url.hostname !== "127.0.0.1" ||
        !url.port ||
        url.username ||
        url.password
      ) {
        throw new Error("Extension windows require a loopback HTTP URL");
      }
      for (const size of [options.width, options.height]) {
        if (!Number.isInteger(size) || size < 96 || size > 640) {
          throw new Error("Invalid window size");
        }
      }
      if (opening) return opening;
      const positionPath = path.join(dataDir, "window-position.json");
      opening = dispatchAction(
        effectiveHostDataDir,
        {
          extensionWindowOpen: {
            windowId,
            url: options.url,
            width: options.width,
            height: options.height,
            positionPath,
          },
        },
        "CodexHost Desktop Shell managed windows are unavailable",
        (cancel) => {
          cancelOpening = cancel;
        },
      ).finally(() => {
        opening = undefined;
        cancelOpening = undefined;
      });
      return opening;
    },
    close,
    async showHost(route = "/") {
      if (!isAvailable() || !validHostDataDir) {
        if (validHostDataDir && launcherExecutable && platform !== "linux") {
          throw new Error(
            "CodexHost Desktop Shell navigation is unavailable: desktop runtime is not installed yet. Run `codexhost app` once to complete desktop runtime installation.",
          );
        }
        throw new Error("CodexHost Desktop Shell navigation is unavailable");
      }
      if (typeof route !== "string") {
        throw new Error("Desktop Shell navigation requires a root-relative route");
      }
      const base = new URL("http://127.0.0.1/");
      let target: URL;
      try {
        target = new URL(route, base);
      } catch {
        throw new Error("Desktop Shell navigation requires a root-relative route");
      }
      const hasTokenParam = [...target.searchParams.keys()].some(
        (name) => name.toLowerCase() === "token",
      );
      if (
        route.length > 2048 ||
        !/^\/(?:[?#]|$)/u.test(route) ||
        /[\\\p{Cc}\s]/u.test(route) ||
        target.origin !== base.origin ||
        target.pathname !== "/" ||
        hasTokenParam
      ) {
        throw new Error("Desktop Shell navigation requires a root-relative route");
      }
      await dispatchAction(
        validHostDataDir,
        { route },
        "CodexHost Desktop Shell navigation is unavailable",
      );
    },
  };
}

/** Deterministic managed floating window identifier for an extension data directory. */
export function extensionWindowIdForDataDir(dataDir: string): string {
  const { createHash } = process.getBuiltinModule("node:crypto");
  const path = process.getBuiltinModule("node:path");
  return `ext-${createHash("sha256").update(path.resolve(dataDir)).digest("hex").slice(0, 16)}`;
}

/**
 * Best-effort close of a managed floating window by `windowId` against an already-running
 * CodexHost Desktop Shell instance. Never launches the shell and never throws.
 */
export async function closeExtensionWindowById(
  hostDataDir: string,
  windowId: string,
): Promise<void> {
  const { readFileSync, statSync } = process.getBuiltinModule("node:fs");
  const net = process.getBuiltinModule("node:net");
  const path = process.getBuiltinModule("node:path");

  if (!path.isAbsolute(hostDataDir) || !windowId) return;
  const recordPath = path.join(hostDataDir, "desktop-shell-instance.json");
  let info;
  try {
    info = statSync(recordPath);
  } catch {
    return;
  }
  if (!info.isFile() || info.size > 16 * 1024) return;

  let rawText: string;
  try {
    rawText = readFileSync(recordPath, "utf8");
  } catch {
    return;
  }

  const byObject = new WeakMap<object, string>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText, function (
      this: unknown,
      key: string,
      value: unknown,
      context?: { source?: string },
    ): unknown {
      if (
        key === "started_at_micros" &&
        typeof value === "number" &&
        context &&
        typeof context.source === "string" &&
        this !== null &&
        typeof this === "object"
      ) {
        byObject.set(this, context.source);
      }
      return value;
    } as (this: unknown, key: string, value: unknown) => unknown);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
  const raw = parsed as Record<string, unknown>;
  const pid = raw.pid;
  const startedAtMicros = byObject.get(parsed);
  const port = raw.port;
  const nonce = raw.nonce;
  if (
    typeof pid !== "number" ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    typeof startedAtMicros !== "string" ||
    !/^[1-9]\d*$/u.test(startedAtMicros) ||
    typeof port !== "number" ||
    !Number.isInteger(port) ||
    port <= 0 ||
    port > 65535 ||
    typeof nonce !== "string" ||
    !/^[0-9a-fA-F]{64}$/u.test(nonce)
  ) {
    return;
  }
  try {
    if (BigInt(startedAtMicros) > 18_446_744_073_709_551_615n) return;
  } catch {
    return;
  }
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && error.code === "EPERM")) {
      return;
    }
  }

  await new Promise<void>((resolve) => {
    let settled = false;
    const socket = net.createConnection({ host: "127.0.0.1", port });
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve();
    };
    const timer = setTimeout(finish, 500);
    socket.once("connect", () => {
      socket.write(
        `${JSON.stringify({ nonce, action: { extensionWindowClose: { windowId } } })}\n`,
      );
    });
    socket.on("data", (chunk: Buffer) => {
      if (chunk.includes(0x0a)) finish();
    });
    socket.once("error", finish);
    socket.once("close", finish);
  });
}
