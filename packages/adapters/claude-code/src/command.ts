import {
  spawn,
  type ChildProcessWithoutNullStreams,
  type SpawnOptionsWithoutStdio,
} from "node:child_process";
import path from "node:path";

import {
  resolveHarnessExecutable,
  targetPath,
  VERSION_MANAGER_ROOTS,
  type HarnessDiscoveryDependencies,
  type HarnessDiscoverySpec,
} from "@codexhost/harness-discovery";

export { withNodeRuntimeOnPath } from "@codexhost/harness-discovery";

export class ClaudeCodeExecutableError extends Error {
  readonly code = "CLAUDE_NOT_FOUND";
}

const CLAUDE_NPM_PACKAGE_BIN = "node_modules/@anthropic-ai/claude-code/bin";
const NODE_SCRIPT_EXTENSION_PATTERN = /\.[cm]?js$/iu;
const ALLOWED_SHIM_TARGET_EXTENSION_PATTERN = /\.(?:exe|[cm]?js)$/iu;
const FORBIDDEN_SHIM_PATH_CHARS_PATTERN = /[\0\r\n"'&|<>^`;!]/u;
const DP0_PREFIX_PATTERN = /^%(?:dp0%|~dp0)(?:[\\/]+)?(.*)$/iu;
const WINDOWS_DRIVE_ABSOLUTE_PATTERN = /^[A-Za-z]:[\\/]/u;
const IGNORED_SHIM_LINE_PATTERN = /^(?:@?REM(?:\s|$)|::|:|@?ECHO(?:\s|$)|@?SET\s)/iu;
const RUNTIME_OR_SHELL_EXECUTABLES = new Set([
  "bash.exe",
  "bun.exe",
  "cmd.exe",
  "cygpath.exe",
  "deno.exe",
  "env.exe",
  "node.exe",
  "powershell.exe",
  "pwsh.exe",
  "sh.exe",
  "where.exe",
]);

function extractLineTokens(line: string): string[] {
  const tokens: string[] = [];
  const pattern = /"([^"\r\n]*)"|([^\s"'\r\n&|<>^`;!]+)/gu;
  for (const match of line.matchAll(pattern)) {
    const token = (match[1] ?? match[2] ?? "").trim();
    if (token) tokens.push(token);
  }
  return tokens;
}

function resolveWindowsShimToken(token: string, shimDirectory: string): string | undefined {
  if (!ALLOWED_SHIM_TARGET_EXTENSION_PATTERN.test(token)) return undefined;
  if (FORBIDDEN_SHIM_PATH_CHARS_PATTERN.test(token)) return undefined;

  let resolved: string;
  const dp0Match = DP0_PREFIX_PATTERN.exec(token);
  if (dp0Match) {
    const rest = dp0Match[1] ?? "";
    if (!rest || rest.includes("%") || rest.includes(":")) return undefined;
    resolved = path.win32.resolve(shimDirectory, rest.replaceAll("/", "\\"));
  } else if (WINDOWS_DRIVE_ABSOLUTE_PATTERN.test(token)) {
    if (token.includes("%")) return undefined;
    resolved = path.win32.normalize(token.replaceAll("/", "\\"));
  } else if (
    !token.includes("%") &&
    !token.includes(":") &&
    !token.startsWith("\\") &&
    !token.startsWith("/") &&
    (token.includes("\\") || token.includes("/"))
  ) {
    resolved = path.win32.resolve(shimDirectory, token.replaceAll("/", "\\"));
  } else {
    return undefined;
  }

  const baseName = path.win32.basename(resolved).toLowerCase();
  if (baseName.endsWith(".exe") && RUNTIME_OR_SHELL_EXECUTABLES.has(baseName)) {
    return undefined;
  }
  return resolved;
}

const BATCH_FD_PREFIX_BOUNDARY_PATTERN = /[\s()&|<>;]/u;
const BATCH_REDIRECTION_HANDLE_PATTERN = /[0-9-]/u;
const BATCH_REDIRECTION_STOP_PATTERN = /[\s&|<>()]/u;

function consumeBatchRedirection(line: string, start: number): number | undefined {
  let cursor = start;
  const ch = line[cursor] ?? "";
  if (ch >= "0" && ch <= "9") {
    const prev = cursor === 0 ? undefined : line[cursor - 1];
    if (prev !== undefined && !BATCH_FD_PREFIX_BOUNDARY_PATTERN.test(prev)) {
      return undefined;
    }
    const next = line[cursor + 1];
    if (next !== ">" && next !== "<") return undefined;
    cursor += 1;
  }

  const op = line[cursor];
  if (op !== ">" && op !== "<") return undefined;
  cursor += 1;
  if (op === ">" && line[cursor] === ">") {
    cursor += 1;
  }

  if (line[cursor] === "&" && BATCH_REDIRECTION_HANDLE_PATTERN.test(line[cursor + 1] ?? "")) {
    return cursor + 2;
  }

  while (line[cursor] === " " || line[cursor] === "\t") {
    cursor += 1;
  }
  if (line[cursor] === '"') {
    cursor += 1;
    while (cursor < line.length && line[cursor] !== '"') {
      cursor += 1;
    }
    if (line[cursor] === '"') cursor += 1;
    return cursor;
  }
  while (cursor < line.length && !BATCH_REDIRECTION_STOP_PATTERN.test(line[cursor]!)) {
    cursor += 1;
  }
  return cursor;
}

function splitCommandSegments(line: string): string[] {
  const segments: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? "";
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (!inQuotes) {
      if (ch === "&" || ch === "|") {
        const trimmed = current.trim();
        if (trimmed) segments.push(trimmed);
        current = "";
        continue;
      }
      // Keep unquoted batch grouping parens out of adjacent args so wrappers
      // like `IF EXIST ... (node ... %*)` still match passthrough checks.
      if (ch === "(" || ch === ")") {
        current += " ";
        continue;
      }
      const redirectionEnd = consumeBatchRedirection(line, i);
      if (redirectionEnd !== undefined) {
        current += " ";
        i = redirectionEnd - 1;
        continue;
      }
    }
    current += ch;
  }
  const trimmed = current.trim();
  if (trimmed) segments.push(trimmed);
  return segments;
}

function commandTokenStartIndex(tokens: readonly string[]): number {
  const first = tokens[0]?.replace(/^@/u, "").toLowerCase();
  if (first !== "if") return 0;
  if (tokens[1]?.toLowerCase() === "exist" && tokens.length >= 3) return 3;
  if (
    tokens[1]?.toLowerCase() === "not" &&
    tokens[2]?.toLowerCase() === "exist" &&
    tokens.length >= 4
  ) {
    return 4;
  }
  return 0;
}

function hasOnlyPassthroughArgs(trailingTokens: readonly string[]): boolean {
  return trailingTokens.length === 0 || (trailingTokens.length === 1 && trailingTokens[0] === "%*");
}

function resolveWindowsCmdShimTarget(
  shimPath: string,
  shimContent: string,
  isExecutable: (candidate: string) => boolean,
): string | undefined {
  const shimDirectory = path.win32.dirname(shimPath);
  const normalizedContent = shimContent.replace(/^\uFEFF/u, "");
  const nativeTargets: string[] = [];
  const scriptTargets: string[] = [];
  const seen = new Set<string>();

  for (const rawLine of normalizedContent.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || IGNORED_SHIM_LINE_PATTERN.test(line)) continue;
    for (const segment of splitCommandSegments(line)) {
      if (IGNORED_SHIM_LINE_PATTERN.test(segment)) continue;
      const tokens = extractLineTokens(segment);
      const startIndex = commandTokenStartIndex(tokens);
      for (let i = startIndex; i < tokens.length; i += 1) {
        const resolved = resolveWindowsShimToken(tokens[i]!, shimDirectory);
        if (!resolved) continue;
        // Skip the entire shim when an invocation fixes extra args/subcommands
        // that cannot be preserved by launching the target executable directly.
        if (!hasOnlyPassthroughArgs(tokens.slice(i + 1))) return undefined;
        const key = resolved.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        if (key.endsWith(".exe")) {
          nativeTargets.push(resolved);
        } else {
          scriptTargets.push(resolved);
        }
      }
    }
  }

  for (const target of [...nativeTargets, ...scriptTargets]) {
    if (isExecutable(target)) return target;
  }
  return undefined;
}

/**
 * Wraps JavaScript entrypoints (`.js`, `.mjs`, `.cjs`) with the Node runtime so
 * direct child-process spawns work on Windows without invoking a bare `.cmd` shim.
 */
export function claudeCliInvocation(
  executable: string,
  args: readonly string[],
  runtimeExecutable = process.execPath,
): { command: string; args: string[] } {
  if (NODE_SCRIPT_EXTENSION_PATTERN.test(executable)) {
    return { command: runtimeExecutable, args: [executable, ...args] };
  }
  return { command: executable, args: [...args] };
}

/**
 * Spawns Claude CLI with piped stdio, wrapping JavaScript entrypoints through
 * the Node runtime on Windows so callers do not invoke a bare `.cmd` shim.
 */
export function spawnClaudeCli(
  executable: string,
  args: readonly string[],
  options: SpawnOptionsWithoutStdio,
): ChildProcessWithoutNullStreams {
  const invocation = claudeCliInvocation(executable, args);
  return spawn(invocation.command, invocation.args, {
    ...options,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

export const claudeCodeDiscoverySpec: HarnessDiscoverySpec = {
  id: "claude-code",
  command: "claude",
  commandEnvironmentVariable: "CODEXHOST_CLAUDE_COMMAND",
  installRoots: {
    posix: [
      "~/.npm-global/bin",
      "~/.local/bin",
      "~/.claude/local",
      VERSION_MANAGER_ROOTS,
      "/opt/homebrew/bin",
      "/usr/local/bin",
    ],
    windows: [
      `\${APPDATA}/npm/${CLAUDE_NPM_PACKAGE_BIN}`,
      "${APPDATA}/npm",
      "~/.local/bin",
      VERSION_MANAGER_ROOTS,
    ],
  },
  // Prefer Claude Code's native binary or direct JS entrypoint over a Windows `.cmd`
  // shim: a bare shim spawns an extra cmd.exe and breaks signal handling.
  runnableCandidate: (candidate, { platform, isExecutable, readFile }) => {
    const pathFlavor = targetPath(platform);
    if (platform !== "win32" || pathFlavor.basename(candidate).toLowerCase() !== "claude.cmd") {
      return candidate;
    }
    const native = pathFlavor.join(
      pathFlavor.dirname(candidate),
      ...CLAUDE_NPM_PACKAGE_BIN.split("/"),
      "claude.exe",
    );
    if (isExecutable(native)) return native;
    if (!isExecutable(candidate)) return undefined;
    const content = readFile?.(candidate);
    if (!content) return undefined;
    return resolveWindowsCmdShimTarget(candidate, content, isExecutable);
  },
};

export function resolveClaudeCodeExecutable(
  input: {
    command?: string;
    environment?: NodeJS.ProcessEnv;
    homeDirectory?: string;
    platform?: NodeJS.Platform;
  } = {},
  dependencies: HarnessDiscoveryDependencies = {},
): string {
  const platform = input.platform ?? process.platform;
  const resolution = resolveHarnessExecutable(
    claudeCodeDiscoverySpec,
    {
      ...(input.command ? { command: input.command } : {}),
      environment: input.environment ?? process.env,
      ...(input.homeDirectory ? { homeDirectory: input.homeDirectory } : {}),
      platform,
    },
    dependencies,
  );
  if (!resolution) throw new ClaudeCodeExecutableError("Claude Code is not installed");
  return targetPath(platform).isAbsolute(resolution.executable)
    ? resolution.executable
    : path.resolve(resolution.executable);
}
