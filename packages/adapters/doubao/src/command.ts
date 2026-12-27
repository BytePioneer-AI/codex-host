import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { AcpProcess, terminateProcessTree } from "@codexhost/adapter-acp";
import {
  commandInvocation,
  resolveHarnessExecutable,
  VERSION_MANAGER_ROOTS,
  withNodeRuntimeOnPath,
  type HarnessDiscoverySpec,
} from "@codexhost/harness-discovery";
import { DoubaoError, doubaoCliErrorCode } from "./errors.js";
import type { DoubaoProcessFactory } from "./connection.js";

export const DOUBAO_NPM_PACKAGE = "@bytedance/doubao-cli";

export const doubaoDiscoverySpec: HarnessDiscoverySpec = {
  id: "doubao",
  command: "doubao",
  commandEnvironmentVariable: "CODEXHOST_DOUBAO_COMMAND",
  installRoots: {
    windows: ["${APPDATA}/npm", VERSION_MANAGER_ROOTS],
    posix: ["~/.npm-global/bin", VERSION_MANAGER_ROOTS, "/opt/homebrew/bin", "/usr/local/bin"],
  },
};

const HOST_SESSION_ENV_KEYS = [
  "CODEXHOST_RUNTIME_ENDPOINT",
  "CODEXHOST_RUNTIME_TOKEN",
  "CODEXHOST_THREAD_ID",
  "CODEXHOST_CLI_PATH",
  "CODEXHOST_CLI_NODE_PATH",
] as const;

/** Environment for every Doubao child process. */
export function doubaoEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // The npm launcher's own switch: skip its registry lookup before starting the native runtime.
  return withNodeRuntimeOnPath({ DOUBAO_CLI_NO_UPDATE_CHECK: "1", ...environment });
}

/** Non-session commands (auth, inspect, listing) never need Host delegation credentials. */
export function doubaoHelperEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const helper = { ...environment };
  for (const key of HOST_SESSION_ENV_KEYS) delete helper[key];
  return doubaoEnvironment(helper);
}

export function resolveDoubaoExecutable(environment: NodeJS.ProcessEnv, command?: string): string {
  const resolved = resolveHarnessExecutable(doubaoDiscoverySpec, {
    environment,
    ...(command ? { command } : {}),
  });
  if (!resolved)
    throw new DoubaoError(
      "notInstalled",
      `Doubao CLI is not installed; install ${DOUBAO_NPM_PACKAGE} or set CODEXHOST_DOUBAO_COMMAND`,
    );
  return resolved.executable;
}

export function spawnDoubaoProcess(
  environment: NodeJS.ProcessEnv,
  command?: string,
): DoubaoProcessFactory {
  return ({ arguments: args, ...options }) =>
    AcpProcess.spawn({
      ...options,
      invocation: commandInvocation(
        resolveDoubaoExecutable(environment, command),
        [...args],
        options.environment ?? environment,
      ),
    });
}

export interface DoubaoCliResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

const OUTPUT_LIMIT = 4 * 1024 * 1024;
const CLEANUP_TIMEOUT_MS = 5_000;

/** Runs a fixed read-only Doubao command and returns its output regardless of exit status. */
export function runDoubaoCli(
  executable: string,
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
  options: { cwd?: string; timeoutMs?: number; cleanupTimeoutMs?: number } = {},
): Promise<DoubaoCliResult> {
  const env = doubaoEnvironment(environment);
  const invocation = commandInvocation(executable, args, env);
  const detached = process.platform !== "win32";
  const cleanupTimeoutMs = options.cleanupTimeoutMs ?? CLEANUP_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const child = spawn(invocation.command, invocation.arguments, {
      cwd: options.cwd,
      env,
      detached,
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = new Promise<void>((done) => child.once("exit", () => done()));
    const output = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
    const text = { stdout: "", stderr: "" };
    let failure: DoubaoError | undefined;
    let settled = false;
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(cleanupTimer);
      settle();
    };

    const fail = (error: DoubaoError) => {
      if (failure || settled) return;
      failure = error;
      clearTimeout(timer);
      const terminate = terminateProcessTree(child, exited, { detached }).catch(() => undefined);
      cleanupTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(() => reject(error));
      }, cleanupTimeoutMs);
      void terminate.finally(() => {
        if (settled) return;
        child.stdout.destroy();
        child.stderr.destroy();
        finish(() => reject(error));
      });
    };

    for (const stream of ["stdout", "stderr"] as const) {
      child[stream].on("data", (bytes: Buffer) => {
        if (failure) return;
        const next = output[stream].write(bytes);
        if (text[stream].length + next.length > OUTPUT_LIMIT) {
          fail(new DoubaoError("protocolError", "Doubao CLI output exceeded its limit"));
          return;
        }
        text[stream] += next;
      });
    }
    const timer = setTimeout(
      () => fail(new DoubaoError("unavailable", "Doubao CLI command timed out", true)),
      options.timeoutMs ?? 30_000,
    );
    child.once("error", () => {
      finish(() => reject(new DoubaoError("nativeFailure", "Doubao CLI could not be started")));
    });
    child.once("close", (exitCode) => {
      if (failure) {
        finish(() => reject(failure));
        return;
      }
      const stdout = text.stdout + output.stdout.end();
      const stderr = text.stderr + output.stderr.end();
      if (stdout.length > OUTPUT_LIMIT || stderr.length > OUTPUT_LIMIT) {
        finish(() =>
          reject(new DoubaoError("protocolError", "Doubao CLI output exceeded its limit")),
        );
        return;
      }
      finish(() => resolve({ exitCode, stdout, stderr }));
    });
  });
}

/** Parses the CLI's `code: message` stderr line or `{ok:false}` JSON envelope. */
export function doubaoCliFailure(result: DoubaoCliResult, version?: string): DoubaoError {
  let code: string | undefined;
  let detail: string | undefined;
  try {
    const envelope = JSON.parse(result.stdout) as {
      ok?: unknown;
      code?: unknown;
      errors?: unknown;
    };
    if (envelope.ok === false && typeof envelope.code === "string") {
      code = envelope.code;
      detail = Array.isArray(envelope.errors) ? envelope.errors.join("; ") : undefined;
    }
  } catch {
    // Text output.
  }
  if (!code) {
    const match = /^([a-z][a-z_]*):\s*(.*)$/mu.exec(result.stderr);
    code = match?.[1];
    detail = match?.[2];
    if (code === "node" && detail?.startsWith("internal/modules/")) {
      // Node loader diagnostics can contain local paths, source lines and credentials.
      code = undefined;
      const reason = /^Error(?: \[ERR_MODULE_NOT_FOUND\])?: Cannot find (?:module|package) /mu.test(
        result.stderr,
      )
        ? "Node.js could not find a module"
        : "Node.js module loader error";
      detail = `${reason}; run doubao --version in a terminal for details`;
    }
  }
  const cli = version ? `Doubao CLI ${version}` : "Doubao CLI";
  if (code === "login_required")
    return new DoubaoError(
      "authenticationRequired",
      `${cli} is not logged in; run doubao login in a terminal and reconnect`,
    );
  return new DoubaoError(
    doubaoCliErrorCode(code) ?? "nativeFailure",
    `${cli} failed (${code ?? `exit ${result.exitCode ?? "signal"}`})${detail ? `: ${detail}` : ""}`,
  );
}
