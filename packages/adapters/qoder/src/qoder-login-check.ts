import { execFile } from "node:child_process";
import { MODEL_INSPECTION_TIMEOUT_MS } from "./qoder-model-inspection.js";

/** A failed SDK transport is ambiguous; only the CLI's explicit login diagnostic is evidence. */
export function qoderLoginRequired(text: string): boolean {
  return /\bnot logged in\b|\bauthentication (?:required|expired)\b/i.test(text);
}

export function checkQoderLogin(
  executable: string,
  environment: NodeJS.ProcessEnv | undefined,
  cwd: string | undefined,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  // Windows npm shims resolve to the CLI's JavaScript entry point.
  const script = /\.[cm]?js$/i.test(executable);
  return new Promise((resolve) => {
    execFile(
      script ? process.execPath : executable,
      script ? [executable, "--list-models"] : ["--list-models"],
      {
        env: environment,
        cwd,
        signal,
        timeout: MODEL_INSPECTION_TIMEOUT_MS,
        maxBuffer: 64 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        resolve(
          Boolean(
            error &&
            !signal?.aborted &&
            !error.killed &&
            qoderLoginRequired(`${stdout}\n${stderr}`),
          ),
        );
      },
    );
  });
}
