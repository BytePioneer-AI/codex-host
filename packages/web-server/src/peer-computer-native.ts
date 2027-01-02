import childProcess from "node:child_process";
import { promisify } from "node:util";
import { basename, isAbsolute } from "node:path";
import { lstat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { PeerComputerError } from "./peer-computer-driver.ts";

type Operation = "private-file" | "verify-file" | "replace" | "oem-cp" | "move-exclusive";
export class NativeFailure extends Error {
  constructor(
    readonly state: string,
    readonly systemCode: number | undefined,
    cause: unknown,
  ) {
    super(
      "Native storage " +
        state +
        (systemCode === undefined ? "" : " (OS error " + systemCode + ")"),
      { cause },
    );
  }
}
export async function computerFiles(
  launcher: string | undefined,
  operation: Operation,
  paths: string[] = [],
  signal?: AbortSignal,
  timeout = 5000,
) {
  const executable = launcher ?? process.env.CODEXHOST_LAUNCHER_EXECUTABLE;
  if (!executable || !isAbsolute(executable))
    throw new Error("An absolute CodexHost launcher path is required for native computer storage");
  try {
    const result = await promisify(childProcess.execFile)(
      executable,
      ["internal", "computer-files", operation, ...paths],
      {
        windowsHide: true,
        timeout,
        signal,
        encoding: "utf8",
        maxBuffer: 16384,
      },
    );
    return result.stdout.trim();
  } catch (error) {
    const failure = error as { stderr?: string; killed?: boolean };
    const match = failure.stderr?.match(/^computer-files:(\w+):(\d+)\r?$/mu);
    const state = failure.killed ? "interrupted" : (match?.[1] ?? "unknown");
    throw new NativeFailure(state, match ? Number(match[2]) : undefined, error);
  }
}
export class RecoveryRequired extends PeerComputerError {}
export async function replaceWindowsFile(
  launcher: string | undefined,
  target: string,
  temp: string,
  timeout = 5000,
) {
  const backup = temp + "." + randomUUID() + ".bak";
  try {
    // Commit is never retried or cancelled by a disconnected caller.
    await computerFiles(launcher, "replace", [target, temp, backup], undefined, timeout);
  } catch (error) {
    const detail =
      error instanceof NativeFailure ? error.message : "Native replacement unavailable";
    const paths = [target, temp, backup];
    const state = await Promise.all(
      paths.map(async (path) => {
        try {
          return (await lstat(path)).isFile() ? "file" : "other";
        } catch (err) {
          return (err as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unknown";
        }
      }),
    );
    if (
      error instanceof NativeFailure &&
      error.state === "intact" &&
      state.join() === "file,file,missing"
    )
      throw new PeerComputerError("fileFailed", detail + ". Original retained");
    throw new RecoveryRequired(
      "fileFailed",
      detail +
        ". Check recovery paths in the requested directory: " +
        paths.map((path, i) => basename(path) + " (" + state[i] + ")").join(", "),
    );
  }
}
