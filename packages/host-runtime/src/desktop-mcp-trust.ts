import { readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { tryCompareExtensionVersions } from "@codexhost/shared-contracts";
import {
  DESKTOP_APP_TOOLS_PIPE_ENV,
  DESKTOP_BROWSER_ACCESS_ENV,
} from "./desktop-context-environment.js";
import type { desktopStdioConfig } from "./desktop-mcp-config.js";

export type DesktopMcpServerDefinition = ReturnType<typeof desktopStdioConfig.parse>;

export interface TrustedAppToolsInvocation {
  command: string;
  args: string[];
  cwd: string;
}

export interface TrustedBrowserInvocation {
  command: string;
  args: string[];
}

export interface DesktopMcpTrust {
  readonly hasBrowserRuntime: boolean;
  isTrustedBrowserServer(definition: DesktopMcpServerDefinition): boolean;
  resolveTrustedBrowserServer(
    definition: DesktopMcpServerDefinition,
  ): TrustedBrowserInvocation | undefined;
  resolveTrustedAppToolsServer(
    definition: DesktopMcpServerDefinition,
  ): TrustedAppToolsInvocation | undefined;
  refreshTrustedAppToolsServer(
    current: TrustedAppToolsInvocation,
    envVars: readonly string[],
  ): TrustedAppToolsInvocation | undefined;
}

export interface DesktopMcpTrustOptions {
  platform: NodeJS.Platform;
  nodeReplPath: string;
  runtimePath: string;
  environment: NodeJS.ProcessEnv;
}

function stripWindowsExtendedPrefix(value: string): string {
  if (value.startsWith("\\\\?\\UNC\\")) return `\\\\${value.slice(8)}`;
  if (value.startsWith("\\\\?\\")) return value.slice(4);
  return value;
}

/** Stable comparison form; Windows paths ignore case and extended-length prefixes. */
export function comparableDesktopPath(value: string, platform: NodeJS.Platform): string {
  if (platform !== "win32") return value;
  return stripWindowsExtendedPrefix(value).replace(/\//gu, "\\").toLowerCase();
}

function canonicalExistingPath(
  value: string,
  platform: NodeJS.Platform,
  kind?: "file" | "directory",
): string | undefined {
  const candidates =
    platform === "win32" && value.startsWith("\\\\?\\")
      ? [stripWindowsExtendedPrefix(value), value]
      : [value];
  for (const candidate of candidates) {
    try {
      if (kind !== undefined) {
        const stat = statSync(candidate);
        if (kind === "directory" ? !stat.isDirectory() : !stat.isFile()) return undefined;
      }
      const resolved = realpathSync.native(candidate);
      return platform === "win32" ? stripWindowsExtendedPrefix(resolved) : resolved;
    } catch {
      // Retry with the verbatim extended-length path when MAX_PATH rejects the stripped form.
    }
  }
  return undefined;
}

function sameDesktopPath(left: string, right: string, platform: NodeJS.Platform): boolean {
  return comparableDesktopPath(left, platform) === comparableDesktopPath(right, platform);
}

function isDirectory(value: string): boolean {
  try {
    return statSync(value).isDirectory();
  } catch {
    return false;
  }
}

function isSafePluginVersion(value: string | undefined): value is string {
  return value !== undefined && /^[a-zA-Z0-9._-]+$/u.test(value) && value !== "." && value !== "..";
}

function appToolsCacheRoot(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | undefined {
  const codexHome = environment.CODEX_HOME ?? path.join(environment.HOME ?? homedir(), ".codex");
  return canonicalExistingPath(
    path.join(codexHome, "plugins", "cache", "openai-bundled", "codex-app-tools"),
    platform,
    "directory",
  );
}

function appToolsPathsExist(
  invocation: TrustedAppToolsInvocation,
  platform: NodeJS.Platform,
  isWindowsShell: boolean,
): boolean {
  const [scriptPath, entrypoint] = isWindowsShell
    ? [invocation.args[4], invocation.args[5]]
    : [invocation.command, invocation.args[0]];
  return (
    canonicalExistingPath(invocation.cwd, platform, "directory") !== undefined &&
    scriptPath !== undefined &&
    entrypoint !== undefined &&
    canonicalExistingPath(scriptPath, platform, "file") !== undefined &&
    canonicalExistingPath(entrypoint, platform, "file") !== undefined
  );
}

function selectLatestSafeAppToolsVersion(candidates: readonly string[]): string | undefined {
  if (candidates.length === 0) return undefined;
  let best = candidates[0]!;
  let tied = false;
  for (let index = 1; index < candidates.length; index += 1) {
    const candidate = candidates[index]!;
    const comparison = tryCompareExtensionVersions(candidate, best);
    if (comparison === null) return undefined;
    if (comparison > 0) {
      best = candidate;
      tied = false;
    } else if (comparison === 0) {
      tied = true;
    }
  }
  return tied ? undefined : best;
}

function managedNodeReplCandidates(environment: NodeJS.ProcessEnv, runtimePath: string): string[] {
  const candidates: string[] = [];
  const launcher = environment.CODEXHOST_LAUNCHER_EXECUTABLE;
  if (launcher && path.isAbsolute(launcher)) {
    const launcherDirectory = path.dirname(launcher);
    candidates.push(path.join(launcherDirectory, "codexhost-node-repl.exe"));
    candidates.push(path.resolve(launcherDirectory, "..", "libexec", "codexhost-node-repl.exe"));
  }
  if (path.isAbsolute(runtimePath)) {
    candidates.push(
      path.resolve(path.dirname(runtimePath), "..", "libexec", "codexhost-node-repl.exe"),
    );
  }
  return candidates;
}

function windowsCuaNodeRoot(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | undefined {
  const localAppData = environment.LOCALAPPDATA;
  if (!localAppData || !path.isAbsolute(localAppData)) return undefined;
  const root = path.resolve(localAppData, "OpenAI", "Codex", "runtimes", "cua_node");
  return canonicalExistingPath(root, platform) ?? root;
}

function relativeComparablePath(
  candidate: string,
  root: string,
  platform: NodeJS.Platform,
): string | undefined {
  const pathImpl = platform === "win32" ? path.win32 : path;
  const relative = pathImpl.relative(
    comparableDesktopPath(root, platform),
    comparableDesktopPath(candidate, platform),
  );
  if (
    relative === "" ||
    pathImpl.isAbsolute(relative) ||
    relative === ".." ||
    relative.startsWith(`..${pathImpl.sep}`)
  ) {
    return undefined;
  }
  return relative;
}

function resolveTrustedAppToolsServer(
  definition: DesktopMcpServerDefinition,
  platform: NodeJS.Platform,
  cacheRoot: string,
  environment: NodeJS.ProcessEnv,
): TrustedAppToolsInvocation | undefined {
  if (platform === "win32") {
    const commandShell = resolveWindowsSystemCommandShell(definition.command, environment);
    if (commandShell !== undefined) {
      return resolveWindowsCommandShellAppTools(definition, platform, cacheRoot, commandShell);
    }
  }
  if (definition.args.length < 1 || !definition.args[0]) return undefined;
  if (definition.cwd === undefined && !path.isAbsolute(definition.command)) return undefined;
  const commandTarget =
    definition.cwd === undefined
      ? definition.command
      : path.resolve(definition.cwd, definition.command);
  const commandPath = canonicalExistingPath(commandTarget, platform);
  if (!commandPath) return undefined;
  const relative = path.relative(cacheRoot, commandPath);
  const segments = relative.split(path.sep);
  const [version, scriptsDir, scriptName] = segments;
  if (
    path.isAbsolute(relative) ||
    segments.length !== 3 ||
    !isSafePluginVersion(version) ||
    scriptsDir !== "scripts" ||
    scriptName !== "launch_codex_app_tools_mcp"
  ) {
    return undefined;
  }
  const pluginVersionDir = path.join(cacheRoot, version);
  if (definition.cwd !== undefined) {
    const resolvedCwd = canonicalExistingPath(definition.cwd, platform);
    if (!resolvedCwd || !sameDesktopPath(resolvedCwd, pluginVersionDir, platform)) {
      return undefined;
    }
  }
  const canonicalVersionDir = canonicalExistingPath(pluginVersionDir, platform);
  const entrypoint = canonicalExistingPath(
    path.resolve(pluginVersionDir, definition.args[0]),
    platform,
  );
  const serverPath = canonicalExistingPath(path.join(pluginVersionDir, "server.mjs"), platform);
  const entrypointRelative =
    entrypoint && canonicalVersionDir ? path.relative(canonicalVersionDir, entrypoint) : undefined;
  if (
    !entrypoint ||
    !serverPath ||
    entrypointRelative === undefined ||
    entrypointRelative === "" ||
    path.isAbsolute(entrypointRelative) ||
    entrypointRelative === ".." ||
    entrypointRelative.startsWith(`..${path.sep}`) ||
    !sameDesktopPath(entrypoint, serverPath, platform)
  ) {
    return undefined;
  }
  return {
    command: commandPath,
    args: [entrypoint, ...definition.args.slice(1)],
    cwd: pluginVersionDir,
  };
}

function resolveWindowsSystemCommandShell(
  command: string,
  environment: NodeJS.ProcessEnv,
): string | undefined {
  const systemRoot = stripWindowsExtendedPrefix(
    environment.SystemRoot ?? process.env.SystemRoot ?? "C:\\Windows",
  );
  const expectedSystemCmd = path.win32.join(systemRoot, "System32", "cmd.exe");
  const normalizedCommand = stripWindowsExtendedPrefix(command);
  const hasSeparators = /[\\/]/u.test(normalizedCommand);
  if (!hasSeparators) {
    const lower = normalizedCommand.toLowerCase();
    if (lower !== "cmd.exe" && lower !== "cmd") return undefined;
  } else if (
    comparableDesktopPath(normalizedCommand, "win32") !==
    comparableDesktopPath(expectedSystemCmd, "win32")
  ) {
    return undefined;
  }
  return canonicalExistingPath(expectedSystemCmd, "win32") ?? expectedSystemCmd;
}

const SAFE_WINDOWS_APP_TOOLS_ARG_RE = /^[a-zA-Z0-9._:=/-]+$/u;
const MAX_WINDOWS_APP_TOOLS_EXTRA_ARGS = 16;

function isSafeWindowsAppToolsExtraArgs(args: readonly string[]): boolean {
  if (args.length > MAX_WINDOWS_APP_TOOLS_EXTRA_ARGS) return false;
  return args.every(
    (arg) => arg.length > 0 && arg.length <= 256 && SAFE_WINDOWS_APP_TOOLS_ARG_RE.test(arg),
  );
}

function resolveWindowsCommandShellAppTools(
  definition: DesktopMcpServerDefinition,
  platform: NodeJS.Platform,
  cacheRoot: string,
  resolvedCommandShell: string,
): TrustedAppToolsInvocation | undefined {
  const [drive, delayedExpansion, command, call, scriptArgument, entryArgument, ...rest] =
    definition.args;
  if (
    definition.args.length < 6 ||
    drive?.toLowerCase() !== "/d" ||
    delayedExpansion?.toLowerCase() !== "/s" ||
    command?.toLowerCase() !== "/c" ||
    call?.toLowerCase() !== "call" ||
    !scriptArgument ||
    !entryArgument ||
    !isSafeWindowsAppToolsExtraArgs(rest)
  ) {
    return undefined;
  }
  let pluginVersionDir: string;
  if (definition.cwd === undefined) {
    if (!path.isAbsolute(scriptArgument)) return undefined;
    const scriptPath = canonicalExistingPath(scriptArgument, platform);
    if (!scriptPath) return undefined;
    const relative = path.relative(cacheRoot, scriptPath);
    const segments = relative.split(path.sep);
    const [version, scriptsDir, scriptName] = segments;
    if (
      path.isAbsolute(relative) ||
      segments.length !== 3 ||
      !isSafePluginVersion(version) ||
      scriptsDir?.toLowerCase() !== "scripts" ||
      scriptName?.toLowerCase() !== "launch_codex_app_tools_mcp.cmd"
    ) {
      return undefined;
    }
    pluginVersionDir = path.join(cacheRoot, version);
  } else {
    const resolvedCwd = canonicalExistingPath(definition.cwd, platform);
    if (!resolvedCwd) return undefined;
    const relative = path.relative(cacheRoot, resolvedCwd);
    const segments = relative.split(path.sep);
    const [version] = segments;
    if (path.isAbsolute(relative) || segments.length !== 1 || !isSafePluginVersion(version)) {
      return undefined;
    }
    pluginVersionDir = path.join(cacheRoot, version);
    if (!sameDesktopPath(resolvedCwd, pluginVersionDir, platform)) return undefined;
  }
  const scriptTarget = path.isAbsolute(scriptArgument)
    ? scriptArgument
    : path.resolve(pluginVersionDir, scriptArgument);
  const scriptPath = canonicalExistingPath(scriptTarget, platform);
  if (!scriptPath) return undefined;
  const scriptRelative = path.relative(pluginVersionDir, scriptPath);
  const scriptSegments = scriptRelative.split(path.sep);
  if (
    path.isAbsolute(scriptRelative) ||
    scriptSegments.length !== 2 ||
    scriptSegments[0]?.toLowerCase() !== "scripts" ||
    scriptSegments[1]?.toLowerCase() !== "launch_codex_app_tools_mcp.cmd"
  ) {
    return undefined;
  }
  const canonicalVersionDir = canonicalExistingPath(pluginVersionDir, platform);
  const entrypoint = canonicalExistingPath(path.resolve(pluginVersionDir, entryArgument), platform);
  const serverPath = canonicalExistingPath(path.join(pluginVersionDir, "server.mjs"), platform);
  const entrypointRelative =
    entrypoint && canonicalVersionDir ? path.relative(canonicalVersionDir, entrypoint) : undefined;
  if (
    !entrypoint ||
    !serverPath ||
    entrypointRelative === undefined ||
    entrypointRelative === "" ||
    path.isAbsolute(entrypointRelative) ||
    entrypointRelative === ".." ||
    entrypointRelative.startsWith(`..${path.sep}`) ||
    entrypointRelative.startsWith(`..${path.win32.sep}`) ||
    !sameDesktopPath(entrypoint, serverPath, platform)
  ) {
    return undefined;
  }
  return {
    command: resolvedCommandShell,
    args: ["/d", "/s", "/c", "call", scriptPath, entrypoint, ...rest],
    cwd: pluginVersionDir,
  };
}

/** Trusts only first-party Desktop browser and app-tools MCP processes. */
export function createDesktopMcpTrust(options: DesktopMcpTrustOptions): DesktopMcpTrust {
  const { platform, environment, runtimePath } = options;
  const trustedNodeReplPaths = new Set<string>();
  const addTrusted = (candidate: string | undefined) => {
    if (!candidate) return;
    const canonical = canonicalExistingPath(candidate, platform);
    if (canonical) trustedNodeReplPaths.add(comparableDesktopPath(canonical, platform));
  };
  addTrusted(options.nodeReplPath);
  if (platform === "win32") {
    addTrusted(path.join(path.dirname(process.execPath), "node_repl.exe"));
    for (const candidate of managedNodeReplCandidates(environment, runtimePath)) {
      addTrusted(candidate);
    }
  }
  const cuaNodeRoot = platform === "win32" ? windowsCuaNodeRoot(environment, platform) : undefined;
  const cuaNodeAvailable = cuaNodeRoot !== undefined && isDirectory(cuaNodeRoot);

  function isCuaNodeNodeRepl(canonicalPath: string): boolean {
    if (!cuaNodeRoot) return false;
    const relative = relativeComparablePath(canonicalPath, cuaNodeRoot, platform);
    if (relative === undefined) return false;
    const segments = relative.split(/[\\/]+/u);
    const [version, bin, executable] = segments;
    return (
      segments.length === 3 &&
      isSafePluginVersion(version) &&
      bin?.toLowerCase() === "bin" &&
      executable?.toLowerCase() === "node_repl.exe"
    );
  }

  function isTrustedNodeReplExecutable(filePath: string): boolean {
    const canonical = canonicalExistingPath(filePath, platform);
    if (!canonical) return false;
    return trustedNodeReplPaths.has(comparableDesktopPath(canonical, platform));
  }

  function nodeReplNodePath(definition: DesktopMcpServerDefinition): string | undefined {
    const configured = definition.env.NODE_REPL_NODE_PATH;
    if (configured !== undefined) return configured;
    return definition.env_vars.includes("NODE_REPL_NODE_PATH")
      ? environment.NODE_REPL_NODE_PATH
      : undefined;
  }

  function nodeReplBesideNodeRuntime(nodePath: string): string | undefined {
    if (!path.isAbsolute(nodePath)) return undefined;
    const canonicalNode = canonicalExistingPath(nodePath, platform);
    if (!canonicalNode) return undefined;
    if (path.win32.basename(canonicalNode).toLowerCase() !== "node.exe") return undefined;
    const canonicalNodeDir = path.dirname(canonicalNode);
    const canonicalNodeRepl = canonicalExistingPath(
      path.join(canonicalNodeDir, "node_repl.exe"),
      platform,
    );
    if (!canonicalNodeRepl) return undefined;
    if (!sameDesktopPath(canonicalNodeDir, path.dirname(canonicalNodeRepl), platform)) {
      return undefined;
    }
    return canonicalNodeRepl;
  }

  const POSIX_BROWSER_SHELL_SCRIPT =
    'export BROWSER_USE_ACCESS_EXECUTOR_ID="$' + '{BROWSER_USE_ACCESS_EXECUTOR_ID-}"; exec "$@"';

  const resolveTrustedBrowserServer = (
    definition: DesktopMcpServerDefinition,
  ): TrustedBrowserInvocation | undefined => {
    const wrapper =
      definition.command === "/bin/sh" &&
      definition.args.length === 4 &&
      definition.args[0] === "-c" &&
      definition.args[1] === POSIX_BROWSER_SHELL_SCRIPT &&
      definition.args[2] === "cua-repl";
    const target = wrapper ? definition.args[3] : definition.command;
    if (target === undefined) return undefined;
    const isAbs = platform === "win32" ? path.win32.isAbsolute(target) : path.isAbsolute(target);
    if (!isAbs) return undefined;
    const targetPath = canonicalExistingPath(target, platform);
    if (!targetPath) return undefined;
    if (platform === "win32") {
      const nodePath = nodeReplNodePath(definition);
      const nodeRepl = nodePath === undefined ? undefined : nodeReplBesideNodeRuntime(nodePath);
      if (nodePath !== undefined && !nodeRepl) return undefined;
      const trustedTarget =
        isTrustedNodeReplExecutable(target) ||
        (nodeRepl !== undefined && sameDesktopPath(targetPath, nodeRepl, platform));
      if (!trustedTarget) return undefined;
      if (nodeRepl !== undefined) {
        if (
          !trustedNodeReplPaths.has(comparableDesktopPath(nodeRepl, platform)) &&
          !isCuaNodeNodeRepl(nodeRepl)
        ) {
          return undefined;
        }
      }
    } else if (!isTrustedNodeReplExecutable(target)) {
      return undefined;
    }
    let services: unknown;
    try {
      services = JSON.parse(String(definition.env.NODE_REPL_TRUSTED_SERVICES ?? "{}"));
    } catch {
      return undefined;
    }
    const isBrowserService =
      (typeof services === "object" && services !== null && "browser" in services) ||
      (platform === "win32" &&
        DESKTOP_BROWSER_ACCESS_ENV.every((key) => definition.env_vars.includes(key)));
    if (!isBrowserService) return undefined;
    return wrapper
      ? {
          command: definition.command,
          args: [definition.args[0]!, definition.args[1]!, definition.args[2]!, targetPath],
        }
      : {
          command: targetPath,
          args: [...definition.args],
        };
  };

  return {
    hasBrowserRuntime: trustedNodeReplPaths.size > 0 || cuaNodeAvailable,
    isTrustedBrowserServer(definition) {
      return resolveTrustedBrowserServer(definition) !== undefined;
    },
    resolveTrustedBrowserServer,
    resolveTrustedAppToolsServer(definition) {
      if (!environment[DESKTOP_APP_TOOLS_PIPE_ENV]) return undefined;
      if (!definition.env_vars.includes(DESKTOP_APP_TOOLS_PIPE_ENV)) return undefined;
      try {
        const cacheRoot = appToolsCacheRoot(environment, platform);
        if (!cacheRoot) return undefined;
        return resolveTrustedAppToolsServer(definition, platform, cacheRoot, environment);
      } catch {
        return undefined;
      }
    },
    refreshTrustedAppToolsServer(current, envVars) {
      const isWindowsShell =
        platform === "win32" &&
        resolveWindowsSystemCommandShell(current.command, environment) !== undefined;
      if (appToolsPathsExist(current, platform, isWindowsShell)) return current;
      if (!environment[DESKTOP_APP_TOOLS_PIPE_ENV]) return undefined;
      if (!envVars.includes(DESKTOP_APP_TOOLS_PIPE_ENV)) return undefined;
      if (isWindowsShell && current.args.length < 6) return undefined;
      try {
        const cacheRoot = appToolsCacheRoot(environment, platform);
        if (!cacheRoot) return undefined;
        const scriptFile = isWindowsShell
          ? "launch_codex_app_tools_mcp.cmd"
          : "launch_codex_app_tools_mcp";
        const versions: string[] = [];
        for (const entry of readdirSync(cacheRoot, { withFileTypes: true })) {
          if (!entry.isDirectory() || !isSafePluginVersion(entry.name)) continue;
          const candidateDir = path.join(cacheRoot, entry.name);
          if (
            canonicalExistingPath(
              path.join(candidateDir, "scripts", scriptFile),
              platform,
              "file",
            ) &&
            canonicalExistingPath(path.join(candidateDir, "server.mjs"), platform, "file")
          ) {
            versions.push(entry.name);
          }
        }
        const selected = selectLatestSafeAppToolsVersion(versions);
        if (!selected) return undefined;
        const candidateDir = path.join(cacheRoot, selected);
        const candidate: DesktopMcpServerDefinition = {
          command: isWindowsShell
            ? current.command
            : path.join(candidateDir, "scripts", scriptFile),
          args: isWindowsShell
            ? [
                ...current.args.slice(0, 4),
                `./scripts/${scriptFile}`,
                "./server.mjs",
                ...current.args.slice(6),
              ]
            : ["./server.mjs", ...current.args.slice(1)],
          cwd: candidateDir,
          env: {},
          env_vars: [...envVars],
        };
        return resolveTrustedAppToolsServer(candidate, platform, cacheRoot, environment);
      } catch {
        return undefined;
      }
    },
  };
}
