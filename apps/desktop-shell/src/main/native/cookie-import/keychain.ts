import { spawn, type ChildProcess } from "node:child_process";

export type KeychainErrorCode = "keychain_denied" | "keychain_not_found" | "cancelled" | "failed";

export class KeychainError extends Error {
  readonly code: KeychainErrorCode;

  constructor(code: KeychainErrorCode, message: string) {
    super(message);
    this.name = "KeychainError";
    this.code = code;
  }
}

export type SecuritySpawnFn = (
  command: string,
  args: readonly string[],
  options: { stdio: ["ignore", "pipe", "pipe"]; shell: false },
) => ChildProcess;

export interface ReadMacosSafeStorageOptions {
  readonly signal?: AbortSignal;
  readonly spawnImpl?: SecuritySpawnFn;
  readonly onChildPid?: (pid: number | null) => void;
}

const MAX_OUTPUT_BYTES = 64 * 1024;
export const FORCE_KILL_DELAY_MS = 500;

function classifySecurityFailure(exitCode: number | null, stderr: string): KeychainError {
  if (
    exitCode === 128 ||
    /cancel|denied|user interaction is not allowed|authfailed|-128/i.test(stderr)
  ) {
    return new KeychainError("keychain_denied", "macOS Keychain access was denied or cancelled");
  }
  if (exitCode === 44 || /could not be found|SecKeychainSearchCopyNext|-25300/i.test(stderr)) {
    return new KeychainError(
      "keychain_not_found",
      "Browser Safe Storage entry was not found in macOS Keychain",
    );
  }
  return new KeychainError("failed", "Failed to read browser Safe Storage from macOS Keychain");
}

/**
 * Reads a Chromium Safe Storage password from macOS Keychain via `/usr/bin/security`
 * without a shell. Aborting `signal` immediately sends `SIGTERM` to prevent orphaned
 * system Keychain authorization prompts.
 */
export function readMacosSafeStoragePassword(
  serviceName: string,
  options: ReadMacosSafeStorageOptions = {},
): Promise<string> {
  const { signal, spawnImpl, onChildPid } = options;
  if (signal?.aborted) {
    return Promise.reject(new KeychainError("cancelled", "Keychain lookup cancelled"));
  }

  return new Promise<string>((resolve, reject) => {
    const runSpawn: SecuritySpawnFn =
      spawnImpl ?? ((cmd, args, opts) => spawn(cmd, [...args], opts));
    const child = runSpawn(
      "/usr/bin/security",
      ["find-generic-password", "-w", "-s", serviceName],
      { stdio: ["ignore", "pipe", "pipe"], shell: false },
    );

    if (typeof child.pid === "number" && child.pid > 0) {
      onChildPid?.(child.pid);
    }

    let settled = false;
    let exited = false;
    let forceKillTimer: ReturnType<typeof setTimeout> | null = null;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;

    const clearForceKillTimer = () => {
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }
    };

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };

    const finish = (outcome: { ok: true; value: string } | { ok: false; error: KeychainError }) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (outcome.ok) {
        resolve(outcome.value);
      } else {
        reject(outcome.error);
      }
    };

    const onChildExited = () => {
      if (exited) {
        return;
      }
      exited = true;
      clearForceKillTimer();
      onChildPid?.(null);
      if (signal?.aborted) {
        finish({ ok: false, error: new KeychainError("cancelled", "Keychain lookup cancelled") });
      }
    };

    const onAbort = () => {
      if (settled) {
        return;
      }
      if (exited) {
        finish({ ok: false, error: new KeychainError("cancelled", "Keychain lookup cancelled") });
        return;
      }
      try {
        child.kill("SIGTERM");
      } catch {
        onChildExited();
        finish({ ok: false, error: new KeychainError("cancelled", "Keychain lookup cancelled") });
        return;
      }
      if (!forceKillTimer) {
        forceKillTimer = setTimeout(() => {
          forceKillTimer = null;
          if (!exited) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Ignore kill failures on already-exited processes.
            }
          }
          finish({ ok: false, error: new KeychainError("cancelled", "Keychain lookup cancelled") });
        }, FORCE_KILL_DELAY_MS);
        forceKillTimer.unref?.();
      }
    };

    signal?.addEventListener("abort", onAbort, { once: true });
    child.once("exit", onChildExited);
    child.once("close", onChildExited);

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      if (stdoutBytes + buf.length <= MAX_OUTPUT_BYTES) {
        stdoutChunks.push(buf);
        stdoutBytes += buf.length;
      }
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      if (stderrBytes + buf.length <= MAX_OUTPUT_BYTES) {
        stderrChunks.push(buf);
        stderrBytes += buf.length;
      }
    });

    child.on("error", (err) => {
      onChildExited();
      finish({
        ok: false,
        error: new KeychainError("failed", err.message || "Failed to execute /usr/bin/security"),
      });
    });

    child.on("close", (code) => {
      onChildExited();
      if (signal?.aborted) {
        finish({ ok: false, error: new KeychainError("cancelled", "Keychain lookup cancelled") });
        return;
      }
      if (code === 0) {
        const password = Buffer.concat(stdoutChunks)
          .toString("utf8")
          .replace(/[\r\n]+$/, "");
        if (password.length === 0) {
          finish({
            ok: false,
            error: new KeychainError(
              "keychain_not_found",
              "Browser Safe Storage entry in macOS Keychain was empty",
            ),
          });
          return;
        }
        finish({ ok: true, value: password });
        return;
      }
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      finish({ ok: false, error: classifySecurityFailure(code, stderr) });
    });
  });
}
