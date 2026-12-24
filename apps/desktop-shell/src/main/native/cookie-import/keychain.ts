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
}

const MAX_OUTPUT_BYTES = 64 * 1024;
const FORCE_KILL_DELAY_MS = 500;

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
  const { signal, spawnImpl } = options;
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

    let settled = false;
    let forceKillTimer: ReturnType<typeof setTimeout> | null = null;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;

    const cleanup = () => {
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }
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

    const onAbort = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore kill failures on already-exited processes.
      }
      forceKillTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore kill failures.
        }
      }, FORCE_KILL_DELAY_MS);
      forceKillTimer.unref?.();
      finish({ ok: false, error: new KeychainError("cancelled", "Keychain lookup cancelled") });
    };

    signal?.addEventListener("abort", onAbort, { once: true });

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
      finish({
        ok: false,
        error: new KeychainError("failed", err.message || "Failed to execute /usr/bin/security"),
      });
    });

    child.on("close", (code) => {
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
