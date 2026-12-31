import type { ChildProcessWithoutNullStreams } from "node:child_process";

import { terminateWindowsProcessTree } from "@codexhost/harness-discovery";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Terminates a native Pi child; POSIX signals its process group, Windows uses serialized async taskkill /T. */
export async function signalProcessTree(
  child: ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals,
): Promise<void> {
  if (!child.pid) return;
  if (process.platform === "win32") {
    await terminateWindowsProcessTree(child.pid, {
      hasExited: () => child.exitCode !== null || child.signalCode !== null,
    });
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (!isRecord(error) || error.code !== "ESRCH") throw error;
  }
}

/** True once the child has exited; resolves false when the wait times out. */
export function waitForExit(
  child: ChildProcessWithoutNullStreams,
  timeoutMs: number,
): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return Promise.race([
    new Promise<boolean>((resolve) => child.once("exit", () => resolve(true))),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs)),
  ]);
}
