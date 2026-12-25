import { spawn } from "node:child_process";

import { commandInvocation } from "@codexhost/harness-discovery";

export function runAntigravityQuotaCli(
  executable: string,
  args: readonly string[],
  cwd: string,
  environment: NodeJS.ProcessEnv,
  timeout: number,
  signal: AbortSignal,
  onStderr?: (stderr: string) => void,
): Promise<string> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"));
  const invocation = commandInvocation(executable, [...args], environment);
  return new Promise((resolve, reject) => {
    const child = spawn(invocation.command, invocation.arguments, {
      cwd,
      env: environment,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const maxBytes = 4 * 1024 * 1024;
    const maxStderrChars = 64 * 1024;
    const finish = (done: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (stderr) onStderr?.(stderr);
      done();
    };
    const onAbort = () => {
      child.kill("SIGKILL");
      finish(() => reject(signal.reason ?? new Error("Aborted")));
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(() => reject(new Error("Antigravity quota command timed out")));
    }, timeout);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => {
      finish(() => reject(error));
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (settled || stderr.length >= maxStderrChars) return;
      stderr += chunk.slice(0, maxStderrChars - stderr.length);
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (settled) return;
      stdout += chunk;
      if (Buffer.byteLength(stdout, "utf8") > maxBytes) {
        child.kill("SIGKILL");
        finish(() => reject(new Error("Antigravity quota output exceeded 4 MiB")));
        return;
      }
      if (stdout.includes("\n") && stdout.includes('"command_result"')) {
        for (const line of stdout.split(/\r?\n/u).slice(0, -1)) {
          if (line.includes('"command_result"')) {
            const exitTimer = setTimeout(() => {
              child.kill("SIGKILL");
            }, 2_000);
            exitTimer.unref?.();
            child.once("close", () => clearTimeout(exitTimer));
            child.unref();
            finish(() => resolve(stdout));
            return;
          }
        }
      }
    });
    child.on("close", (code) => {
      if (code === 0) finish(() => resolve(stdout));
      else finish(() => reject(new Error(`Antigravity quota exited with code ${code ?? "null"}`)));
    });
  });
}
