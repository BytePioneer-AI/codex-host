import { promisify } from "node:util";
import { execFile, spawn } from "node:child_process";
import { join } from "node:path";
import { existsSync } from "node:fs";
import iconv from "iconv-lite";
import { computerFiles } from "./peer-computer-native.ts";
import type * as c from "@codexhost/shared-contracts";
import { PeerComputerError } from "./peer-computer-driver.ts";
const EXEC_OUTPUT_BYTES = 1024 * 1024;
interface Shell {
  name: c.PeerComputerShell;
  file: string;
  args: string[];
  prefix?: string;
}

const probeExecutable = promisify(execFile);
async function probeShell(shell: Shell): Promise<boolean> {
  try {
    await probeExecutable(shell.file, [...shell.args, "exit 0"], {
      windowsHide: true,
      timeout: 4000,
    });
    return true;
  } catch {
    return false;
  }
}

export function createWindowsShellResolver(probe = probeShell) {
  const probes = new Map<string, Promise<boolean>>();
  return async (requested?: c.PeerComputerShell): Promise<Shell> => {
    if (requested === "zsh" || requested === "bash" || requested === "sh")
      throw new PeerComputerError(
        "invalidRequest",
        "The requested shell is not supported on Windows",
      );
    const candidates: c.PeerComputerShell[] = requested
      ? [requested]
      : ["pwsh", "powershell", "cmd"];
    for (const name of candidates) {
      const shell: Shell =
        name === "cmd"
          ? { name, file: "cmd.exe", args: ["/d", "/s", "/c"] }
          : {
              name,
              file: name + ".exe",
              args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"],
              prefix: "$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new(); ",
            };
      // A WindowsApps alias can exist but fail to launch. Never retry a user's command.
      const ready = probes.get(name) ?? probe(shell).finally(() => probes.delete(name));
      probes.set(name, ready);
      if (await ready) return shell;
    }
    throw new PeerComputerError(
      "shellFailed",
      requested ? "Requested shell cannot start: " + requested : "No usable Windows shell",
    );
  };
}
const windowsShell = createWindowsShellResolver();
async function shellForPlatform(requested?: c.PeerComputerShell): Promise<Shell> {
  if (process.platform === "win32") return windowsShell(requested);
  if (requested === "pwsh" || requested === "powershell" || requested === "cmd")
    throw new PeerComputerError(
      "invalidRequest",
      "The requested shell is not supported on this platform",
    );
  const candidates: c.PeerComputerShell[] = requested ? [requested] : ["zsh", "bash", "sh"];
  for (const name of candidates) {
    const file = name === "zsh" ? "/bin/zsh" : name === "bash" ? "/bin/bash" : "/bin/sh";
    if (existsSync(file)) return { name, file, args: name === "zsh" ? ["-f", "-c"] : ["-c"] };
    if (requested) throw new PeerComputerError("shellFailed", "Requested shell is unavailable");
  }
  throw new PeerComputerError("shellFailed", "No supported shell installed");
}

export async function availableShells() {
  const names: c.PeerComputerShell[] =
    process.platform === "win32" ? ["pwsh", "powershell", "cmd"] : ["zsh", "bash", "sh"];
  const results = await Promise.all(
    names.map(async (name) => {
      try {
        const shell = await shellForPlatform(name);
        const query =
          name === "cmd"
            ? "ver"
            : name === "powershell" || name === "pwsh"
              ? "$PSVersionTable.PSVersion.ToString()"
              : name === "sh"
                ? "exit 0"
                : name === "zsh"
                  ? 'echo "$ZSH_VERSION"'
                  : 'echo "$BASH_VERSION"';
        const { stdout } = await probeExecutable(shell.file, [...shell.args, query], {
          windowsHide: true,
          timeout: 2000,
          maxBuffer: 4096,
        });
        return { name, version: stdout.trim().slice(0, 128) || null };
      } catch {
        return undefined;
      }
    }),
  );
  return results.filter((item) => item !== undefined);
}
async function outputEncoding(shell: Shell, signal: AbortSignal, launcher?: string) {
  if (shell.name !== "cmd") return "utf8";
  // Probe independently; redirected services may have no attached console.
  const result = await probeExecutable(shell.file, [...shell.args, "chcp"], {
    signal,
    encoding: "buffer",
    windowsHide: true,
    timeout: 2000,
    maxBuffer: 4096,
  }).catch(() => undefined);
  const page =
    result?.stdout.toString("latin1").match(/([0-9]{3,5})\s*$/u)?.[1] ??
    (await computerFiles(launcher, "oem-cp", [], signal));
  const encoding = page === "65001" ? "utf8" : "cp" + page;
  if (!iconv.encodingExists(encoding))
    throw new PeerComputerError("shellFailed", "Unsupported Windows code page: " + page);
  return encoding;
}
export function commandOutput(limit = EXEC_OUTPUT_BYTES, encoding = "utf8") {
  const buffers = { stdout: "", stderr: "" };
  const decoders = {
    stdout: iconv.getDecoder(encoding, { stripBOM: false }),
    stderr: iconv.getDecoder(encoding, { stripBOM: false }),
  };
  const clipped = { stdout: false, stderr: false };
  let remaining = limit;
  function collect(stream: "stdout" | "stderr") {
    return (chunk: Buffer) => {
      const bytes = chunk.subarray(0, remaining);
      remaining -= bytes.length;
      clipped[stream] ||= bytes.length < chunk.length;
      buffers[stream] += decoders[stream].write(bytes);
    };
  }
  return {
    collect,
    finish() {
      for (const stream of ["stdout", "stderr"] as const)
        if (!clipped[stream]) buffers[stream] += decoders[stream].end() ?? "";
      return { ...buffers, truncated: clipped.stdout || clipped.stderr };
    },
  };
}
export async function runCommand(
  command: string,
  cwd: string | undefined,
  requestedShell: c.PeerComputerShell | undefined,
  signal: AbortSignal,
  deadline: number,
  check: () => Promise<void>,
  launcher?: string,
): Promise<c.JsonObject> {
  const shell = await shellForPlatform(requestedShell);
  const encoding = await outputEncoding(shell, signal, launcher);
  const { collect, finish } = commandOutput(EXEC_OUTPUT_BYTES, encoding);
  await check();
  signal.throwIfAborted();
  if (Date.now() >= deadline) throw new PeerComputerError("timeout", "Command budget exhausted");
  // cmd /s /c strips the outer quotes and expects literal quotes inside the command.
  const script = shell.name === "cmd" ? '"' + command + '"' : (shell.prefix ?? "") + command;
  const child = spawn(shell.file, [...shell.args, script], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    windowsVerbatimArguments: shell.name === "cmd",
    detached: process.platform !== "win32",
  });

  let timedOut = false;
  child.stdout?.on("data", collect("stdout"));
  child.stderr?.on("data", collect("stderr"));
  const completion = Promise.withResolvers<{
    exitCode: number | null;
    signal: NodeJS.Signals | null;
  }>();
  child
    .once("error", completion.reject)
    .once("close", (exitCode, signal) => completion.resolve({ exitCode, signal }));
  let grace: NodeJS.Timeout | undefined;
  let cleanup: Promise<void> | undefined;
  const kill = () => {
    const pid = child.pid;
    if (!pid || cleanup) return;
    // A descendant may still hold the output pipes after the shell exits.
    grace = setTimeout(() => {
      timedOut = true;
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      completion.resolve({ exitCode: null, signal: null });
    }, 2000);
    if (process.platform === "win32") {
      cleanup = probeExecutable(
        join(process.env.SystemRoot!, "System32/taskkill.exe"),
        ["/PID", String(pid), "/T", "/F"],
        { windowsHide: true, timeout: 1500 },
      ).then(
        () => {},
        () => {
          child.kill("SIGKILL");
        },
      );
    } else {
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
      cleanup = new Promise((done) =>
        setTimeout(() => {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            /* group exited */
          }
          done();
        }, 250),
      );
    }
  };
  const timer = setTimeout(
    () => {
      timedOut = true;
      kill();
    },
    Math.max(1, deadline - Date.now()),
  );
  signal.addEventListener("abort", kill, { once: true });
  const result = await completion.promise.finally(() => {
    clearTimeout(grace);
    clearTimeout(timer);
    signal.removeEventListener("abort", kill);
  });
  if (result.exitCode !== null || result.signal !== null) await cleanup;
  return {
    ...finish(),
    succeeded: result.exitCode === 0 && !timedOut && !signal.aborted,
    exitCode: result.exitCode,
    signal: result.signal,
    shell: shell.name,
    outputEncoding: encoding,
    timedOut,
  };
}
