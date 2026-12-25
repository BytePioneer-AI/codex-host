import { Worker } from "node:worker_threads";

import { FORCE_KILL_DELAY_MS } from "./keychain.js";
import { createCookieDbTempDir, removeCookieDbTempDir } from "./sqlite-copy.js";
import {
  executeCookieImportTask,
  type CookieImportWorkerResponse,
  type CookieImportWorkerTask,
  type CookieImportWorkerTaskData,
  type WorkerExecutionDeps,
} from "./worker.js";

/**
 * Inlined at build time by `apps/desktop-shell/scripts/build.mjs` via esbuild `define`.
 * Undefined when executing unbundled TypeScript sources directly under Vitest.
 */
declare const __CODEXHOST_COOKIE_IMPORT_WORKER_CODE__: string | undefined;

const SCAN_TIMEOUT_MS = 30_000;
const EXTRACT_TIMEOUT_MS = 120_000;
/** Exceeds `FORCE_KILL_DELAY_MS` so `/usr/bin/security` can receive `SIGKILL` before worker termination. */
export const GRACEFUL_CANCEL_TIMEOUT_MS = FORCE_KILL_DELAY_MS + 300;

export interface ActiveCookieWorkerEntry {
  readonly worker: Worker;
  readonly tempDir: string;
  keychainPid: number | null;
}

export interface CookieImportWorkerHooks {
  onWorkerStart?(entry: ActiveCookieWorkerEntry): void;
  onWorkerExit?(entry: ActiveCookieWorkerEntry): void;
}

export type CookieImportTaskRunner = <T extends CookieImportWorkerTask>(
  task: T,
  signal: AbortSignal,
) => Promise<CookieImportWorkerResponse<CookieImportWorkerTaskData<T>>>;

function getBundledWorkerCode(): string | null {
  try {
    if (
      typeof __CODEXHOST_COOKIE_IMPORT_WORKER_CODE__ === "string" &&
      __CODEXHOST_COOKIE_IMPORT_WORKER_CODE__.length > 0
    ) {
      return __CODEXHOST_COOKIE_IMPORT_WORKER_CODE__;
    }
  } catch {
    // ReferenceError when not replaced by esbuild define.
  }
  return null;
}

export function runInlinedCookieImportWorker<T extends CookieImportWorkerTask>(
  workerCode: string,
  task: T,
  signal: AbortSignal,
  timeoutMs: number = task.kind === "extractCookies" ? EXTRACT_TIMEOUT_MS : SCAN_TIMEOUT_MS,
  hooks?: CookieImportWorkerHooks,
): Promise<CookieImportWorkerResponse<CookieImportWorkerTaskData<T>>> {
  if (signal.aborted) {
    return Promise.resolve({ ok: false, code: "cancelled", message: "Operation cancelled" });
  }

  const tempDir = createCookieDbTempDir();
  let worker: Worker;
  try {
    worker = new Worker(workerCode, {
      eval: true,
      workerData: { ...task, tempDir },
    });
  } catch (error) {
    removeCookieDbTempDir(tempDir);
    return Promise.resolve({
      ok: false,
      code: "failed",
      message: error instanceof Error ? error.message : String(error),
    });
  }

  const entry: ActiveCookieWorkerEntry = {
    worker,
    tempDir,
    keychainPid: null,
  };
  hooks?.onWorkerStart?.(entry);

  return new Promise((resolve) => {
    let settled = false;
    let cancelling = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingOutcome: CookieImportWorkerResponse<CookieImportWorkerTaskData<T>> | null = null;

    const clearKillTimer = () => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };

    const killTrackedKeychain = () => {
      if (entry.keychainPid !== null) {
        const pid = entry.keychainPid;
        entry.keychainPid = null;
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          // Process already exited or cannot be signalled.
        }
      }
    };

    const scheduleGracefulTerminate = () => {
      if (cancelling) {
        return;
      }
      cancelling = true;
      try {
        worker.postMessage({ type: "cancel" });
      } catch {
        // Ignore if worker already closed.
      }
      killTimer = setTimeout(() => {
        killTimer = null;
        killTrackedKeychain();
        void worker.terminate();
      }, GRACEFUL_CANCEL_TIMEOUT_MS);
      killTimer.unref?.();
    };

    const recordOutcome = (response: CookieImportWorkerResponse<CookieImportWorkerTaskData<T>>) => {
      if (pendingOutcome === null) {
        pendingOutcome = response;
      }
    };

    const hardTimeout = setTimeout(() => {
      recordOutcome({ ok: false, code: "failed", message: "Cookie import worker timed out" });
      scheduleGracefulTerminate();
    }, timeoutMs);
    hardTimeout.unref?.();

    const onAbort = () => {
      recordOutcome({ ok: false, code: "cancelled", message: "Operation cancelled" });
      scheduleGracefulTerminate();
    };

    signal.addEventListener("abort", onAbort, { once: true });

    const finalizeOnExit = (code: number) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(hardTimeout);
      clearKillTimer();
      signal.removeEventListener("abort", onAbort);
      entry.keychainPid = null;
      removeCookieDbTempDir(entry.tempDir);
      hooks?.onWorkerExit?.(entry);
      resolve(
        pendingOutcome ?? {
          ok: false,
          code: signal.aborted ? "cancelled" : "failed",
          message: signal.aborted
            ? "Operation cancelled"
            : `Cookie import worker exited unexpectedly (${code})`,
        },
      );
    };

    worker.on("message", (msg: unknown) => {
      if (msg && typeof msg === "object" && (msg as { type?: unknown }).type === "keychain-pid") {
        const rawPid = (msg as { pid?: unknown }).pid;
        entry.keychainPid =
          typeof rawPid === "number" && Number.isInteger(rawPid) && rawPid > 0 ? rawPid : null;
        return;
      }
      if (msg && typeof msg === "object" && "ok" in msg) {
        recordOutcome(msg as CookieImportWorkerResponse<CookieImportWorkerTaskData<T>>);
      } else {
        recordOutcome({ ok: false, code: "failed", message: "Invalid worker response" });
      }
      void worker.terminate();
    });

    worker.on("error", (err) => {
      recordOutcome({
        ok: false,
        code: signal.aborted ? "cancelled" : "failed",
        message: err instanceof Error ? err.message : String(err),
      });
    });

    worker.once("exit", finalizeOnExit);
  });
}

export function createCookieImportTaskRunner(
  directDeps?: WorkerExecutionDeps,
  hooks?: CookieImportWorkerHooks,
): CookieImportTaskRunner {
  const bundledCode = getBundledWorkerCode();
  if (bundledCode) {
    return (task, signal) =>
      runInlinedCookieImportWorker(bundledCode, task, signal, undefined, hooks);
  }
  return async <T extends CookieImportWorkerTask>(
    task: T,
    signal: AbortSignal,
  ): Promise<CookieImportWorkerResponse<CookieImportWorkerTaskData<T>>> => {
    const res = await executeCookieImportTask(task, signal, directDeps);
    return res as CookieImportWorkerResponse<CookieImportWorkerTaskData<T>>;
  };
}
