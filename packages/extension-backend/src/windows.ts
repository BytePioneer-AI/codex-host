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
  const { existsSync, readFileSync, statSync } = process.getBuiltinModule("node:fs");
  const net = process.getBuiltinModule("node:net");
  const path = process.getBuiltinModule("node:path");

  type InstanceRecord = {
    pid: number;
    started_at_micros: number;
    port: number;
    nonce: string;
  };
  type SendResult =
    | { kind: "ok" }
    | { kind: "rejected"; error: Error }
    | { kind: "timeout"; error: Error }
    | { kind: "unreachable"; error: Error };

  const INSTANCE_FILE = "desktop-shell-instance.json";
  const MAX_RECORD_BYTES = 16 * 1024;
  const REQUEST_TIMEOUT_MS = 500;
  const OPEN_REQUEST_TIMEOUT_MS = 2_500;
  const STARTUP_TIMEOUT_MS = 8_000;
  const POLL_INTERVAL_MS = 50;

  const hasExistingFile = (candidate: string | undefined): candidate is string =>
    typeof candidate === "string" && path.isAbsolute(candidate) && existsSync(candidate);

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
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(recordPath, "utf8"));
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object") return null;
    const raw = parsed as Record<string, unknown>;
    const pid = raw.pid;
    const startedAtMicros = raw.started_at_micros;
    const port = raw.port;
    const nonce = raw.nonce;
    if (
      typeof pid !== "number" ||
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      typeof startedAtMicros !== "number" ||
      !Number.isSafeInteger(startedAtMicros) ||
      startedAtMicros <= 0 ||
      typeof port !== "number" ||
      !Number.isInteger(port) ||
      port <= 0 ||
      port > 65535 ||
      typeof nonce !== "string" ||
      !/^[0-9a-fA-F]{64}$/u.test(nonce)
    )
      return null;
    if (!isProcessAlive(pid)) return null;
    return { pid, started_at_micros: startedAtMicros, port, nonce };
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
  const hasLiveInstance = Boolean(validHostDataDir && readLiveInstanceRecord(validHostDataDir));
  const available = Boolean(
    hasLiveInstance || shellExecutable || (validHostDataDir && launcherExecutable),
  );
  const isWayland =
    platform === "linux" &&
    (Boolean(env.WAYLAND_DISPLAY?.trim()) ||
      env.XDG_SESSION_TYPE?.trim().toLowerCase() === "wayland");
  const clickThroughSupported = available && !isWayland;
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
          stdio: "ignore",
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

    child.once("error", (error) => {
      spawnError = error instanceof Error ? error : new Error(String(error));
      wake();
    });
    child.once("exit", (code, signal) => {
      if ((code !== null && code !== 0) || signal !== null) {
        exitError = new Error(`CodexHost Desktop Shell exited (${signal ?? code})`);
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
    available,
    clickThroughSupported,
    async open(options) {
      if (!available || !effectiveHostDataDir) {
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
      if (!available || !validHostDataDir) {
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
