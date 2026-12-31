import { win32 } from "node:path";

const gitEnv = { GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat", LC_MESSAGES: "C" };

function wslWorkspace(root: string, platform: NodeJS.Platform) {
  if (platform !== "win32") return;
  const match = /^\\\\(wsl\.localhost|wsl\$)\\([^\\]+)(\\.*)?$/iu.exec(root.replaceAll("/", "\\"));
  if (!match) return;
  const [, server, distro, path] = match;
  if (!distro || distro.startsWith("-") || distro === "." || distro === "..") return;
  return {
    distro,
    share: `\\\\${server}\\${distro}`,
    path: path?.replaceAll("\\", "/") ?? "/",
  };
}

// Only translate Git metadata paths. File names, patch text and refs stay byte-for-byte intact.
export function gitHostPath(root: string, path: string, platform = process.platform): string {
  const wsl = wslWorkspace(root, platform);
  return wsl && path.startsWith("/") ? win32.join(wsl.share, path) : path;
}

export function disabledReadHooksPath(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "NUL" : "/dev/null";
}

export function isGitExitCode(file: string, code: unknown): code is number {
  // In WSL, /usr/bin/env reports a missing git as 127 instead of a spawn ENOENT.
  return typeof code === "number" && !(file === "wsl.exe" && code === 127);
}

export function gitCommand(
  root: string,
  args: readonly string[],
  mode: "read" | "write",
  platform: NodeJS.Platform = process.platform,
) {
  const wsl = wslWorkspace(root, platform);
  const repoRoot = wsl?.path ?? root;
  const hooksPath = disabledReadHooksPath(wsl ? "linux" : platform);
  const prefix =
    mode === "read"
      ? [
          "--no-optional-locks",
          "-c",
          `core.hooksPath=${hooksPath}`,
          "-c",
          "core.fsmonitor=false",
          "-c",
          "core.quotepath=false",
          // Otherwise `log` and `show` print the signature check in front of each record.
          "-c",
          "log.showSignature=false",
          "-C",
          repoRoot,
        ]
      : ["-c", "core.fsmonitor=false", "-c", "core.quotepath=false", "-C", repoRoot];
  // Git reads paths as patterns: `app/[slug]/page.tsx` would also select `app/u/page.tsx`.
  // Only with paths: under this option `stash push -u` without paths leaves untracked files behind.
  const literalPaths = args.includes("--") ? ["--literal-pathspecs"] : [];
  const fullArgs = [...literalPaths, ...prefix, ...args];

  if (!wsl) return { file: "git", args: fullArgs, env: gitEnv };

  // wsl.exe does not inherit arbitrary Windows variables. Pass the same overrides without a shell.
  return {
    file: "wsl.exe",
    args: [
      "--distribution",
      wsl.distro,
      "--cd",
      "/",
      "--exec",
      "/usr/bin/env",
      ...Object.entries(gitEnv).map(([key, value]) => `${key}=${value}`),
      "git",
      ...fullArgs,
    ],
    env: gitEnv,
  };
}
