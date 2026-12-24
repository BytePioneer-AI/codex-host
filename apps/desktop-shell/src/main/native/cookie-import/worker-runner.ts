import { Worker } from "node:worker_threads";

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
const GRACEFUL_CANCEL_TIMEOUT_MS = 300;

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
): Promise<CookieImportWorkerResponse<CookieImportWorkerTaskData<T>>> {
  if (signal.aborted) {
    return Promise.resolve({ ok: false, code: "cancelled", message: "Operation cancelled" });
  }

  return new Promise((resolve) => {
    const worker = new Worker(workerCode, {
      eval: true,
      workerData: task,
    });

    let settled = false;
    let cancelKillTimer: ReturnType<typeof setTimeout> | null = null;
    const hardTimeout = setTimeout(() => {
      try {
        worker.postMessage({ type: "cancel" });
      } catch {
        // Ignore if worker already closed.
      }
      cancelKillTimer = setTimeout(() => {
        void worker.terminate();
      }, GRACEFUL_CANCEL_TIMEOUT_MS);
      cancelKillTimer.unref?.();
      finish({ ok: false, code: "failed", message: "Cookie import worker timed out" });
    }, timeoutMs);
    hardTimeout.unref?.();

    const cleanup = () => {
      clearTimeout(hardTimeout);
      if (cancelKillTimer) {
        clearTimeout(cancelKillTimer);
        cancelKillTimer = null;
      }
      signal.removeEventListener("abort", onAbort);
    };

    const finish = (
      response: CookieImportWorkerResponse<CookieImportWorkerTaskData<T>>,
      terminateNow = true,
    ) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (terminateNow) {
        void worker.terminate();
      }
      resolve(response);
    };

    const onAbort = () => {
      try {
        worker.postMessage({ type: "cancel" });
      } catch {
        // Ignore if worker already closed.
      }
      const killTimer = setTimeout(() => {
        void worker.terminate();
      }, GRACEFUL_CANCEL_TIMEOUT_MS);
      killTimer.unref?.();
      worker.once("exit", () => clearTimeout(killTimer));
      finish({ ok: false, code: "cancelled", message: "Operation cancelled" }, false);
    };

    signal.addEventListener("abort", onAbort, { once: true });

    worker.on("message", (msg: unknown) => {
      if (msg && typeof msg === "object" && "ok" in msg) {
        finish(msg as CookieImportWorkerResponse<CookieImportWorkerTaskData<T>>);
        return;
      }
      finish({ ok: false, code: "failed", message: "Invalid worker response" });
    });

    worker.on("error", (err) => {
      finish({
        ok: false,
        code: signal.aborted ? "cancelled" : "failed",
        message: err instanceof Error ? err.message : String(err),
      });
    });

    worker.on("exit", (code) => {
      if (!settled) {
        finish({
          ok: false,
          code: signal.aborted ? "cancelled" : "failed",
          message: signal.aborted
            ? "Operation cancelled"
            : `Cookie import worker exited unexpectedly (${code})`,
        });
      }
    });
  });
}

export function createCookieImportTaskRunner(
  directDeps?: WorkerExecutionDeps,
): CookieImportTaskRunner {
  const bundledCode = getBundledWorkerCode();
  if (bundledCode) {
    return (task, signal) => runInlinedCookieImportWorker(bundledCode, task, signal);
  }
  return async <T extends CookieImportWorkerTask>(
    task: T,
    signal: AbortSignal,
  ): Promise<CookieImportWorkerResponse<CookieImportWorkerTaskData<T>>> => {
    const res = await executeCookieImportTask(task, signal, directDeps);
    return res as CookieImportWorkerResponse<CookieImportWorkerTaskData<T>>;
  };
}
