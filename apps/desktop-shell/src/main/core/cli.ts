import fs from "node:fs";
import path from "node:path";

import { ENV_DATA_DIR } from "../../shared/contracts.js";
import { validHostRoute } from "./security.js";

const NEW_SESSION_PARAM = "newSessionPath";

const IGNORED_CHROMIUM_FLAG_PREFIXES = [
  "-psn_",
  "--inspect",
  "--remote-debugging-",
  "--user-data-dir",
  "--disable-",
  "--enable-",
  "--ozone-",
  "--no-sandbox",
  "--force-",
  "--allow-file-access-from-files",
  "--js-flags",
  "--gpu-",
  "--use-gl",
  "--in-process-gpu",
  "--lang=",
  "--proxy-",
  "--log-level",
  "--v=",
  "--vmodule=",
  "--headless",
  "--crash-dumps-dir",
  "--field-trial-handle",
  "--shared-files",
  "--type=",
  "--utility-sub-type=",
  "--renderer-client-id=",
  "--service-sandbox-type=",
  "--enable-crashpad",
  "--no-zygote",
  "--start-maximized",
];

const IGNORED_CHROMIUM_FLAGS_WITH_VALUE = new Set([
  "--user-data-dir",
  "--remote-debugging-port",
  "--remote-debugging-pipe",
  "--proxy-server",
  "--lang",
  "--crash-dumps-dir",
  "--log-file",
]);

export interface ShellCliOptions {
  onboarding: boolean;
  tray: boolean;
  route: string | null;
  dataDir: string;
  explicitDataDir: boolean;
}

export interface ParseCodexHostUrlOptions {
  isDirectory?: (candidate: string) => boolean;
  platform?: NodeJS.Platform;
}

function isAbsoluteForPlatform(candidate: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" ? path.win32.isAbsolute(candidate) : path.posix.isAbsolute(candidate);
}

function hasControlChars(value: string, allowWhitespace = false): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (allowWhitespace && (code === 0x09 || code === 0x0a || code === 0x0d)) {
      continue;
    }
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

const CODEXHOST_FLAG_PREFIXES = ["--onboarding=", "--tray=", "--route=", "--data-dir="];

function isIgnoredChromiumFlag(arg: string): boolean {
  if (arg === "--") {
    return true;
  }
  if (IGNORED_CHROMIUM_FLAG_PREFIXES.some((prefix) => arg.startsWith(prefix))) {
    return true;
  }
  // Skip any unknown Chromium / Electron internal `--*` switch so second-instance or tray
  // launches never trip the CLI parser into popping up the main window.
  if (arg.startsWith("--") && !CODEXHOST_FLAG_PREFIXES.some((prefix) => arg.startsWith(prefix))) {
    return true;
  }
  return false;
}

function defaultIsDirectory(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Parses `codexhost://new?path=...&harness=...&model=...&prompt=...` deep links
 * into a validated root-relative host route (`/?newSessionPath=...`).
 */
export function parseCodexHostUrl(
  rawUrl: string,
  options: ParseCodexHostUrlOptions = {},
): { ok: true; route: string } | { ok: false; reason: string } {
  const platform = options.platform ?? process.platform;
  const isDirectory = options.isDirectory ?? defaultIsDirectory;

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "invalid URL" };
  }

  if (url.protocol !== "codexhost:") {
    return { ok: false, reason: "unsupported URL scheme" };
  }
  if (url.username !== "" || url.password !== "" || url.port !== "") {
    return { ok: false, reason: "URLs must not carry credentials or a port" };
  }

  const host = url.hostname;
  const pathname = url.pathname;
  const isOpenAction =
    (host === "open" && (pathname === "" || pathname === "/")) ||
    (host === "" && (pathname === "/open" || pathname === "/open/"));
  if (isOpenAction) {
    const pairs = Array.from(url.searchParams.entries());
    let roomId: string | null = null;
    let sessionId: string | null = null;
    for (const [key, value] of pairs) {
      if (key !== "roomId" && key !== "sessionId" && key !== "hostId" && key !== "hostName") {
        continue;
      }
      if (value.length > 256 || hasControlChars(value)) {
        return { ok: false, reason: "invalid open target parameter" };
      }
      const trimmed = value.trim();
      if (key === "roomId" && trimmed.length > 0) roomId = trimmed;
      if (key === "sessionId" && trimmed.length > 0) sessionId = trimmed;
    }
    const openQuery = new URLSearchParams();
    if (roomId !== null) {
      openQuery.append("room", roomId);
    } else if (sessionId !== null) {
      openQuery.append("session", sessionId);
    }
    const route = openQuery.size > 0 ? `/?${openQuery.toString()}` : "/";
    if (!validHostRoute(route)) {
      return { ok: false, reason: "open route exceeds the supported length" };
    }
    return { ok: true, route };
  }

  const validAction =
    (host === "new" && (pathname === "" || pathname === "/")) ||
    (host === "" && (pathname === "/new" || pathname === "/new/"));
  if (!validAction) {
    return { ok: false, reason: "unsupported link action" };
  }

  const pairs = Array.from(url.searchParams.entries());
  const takeSingle = (
    names: readonly string[],
  ): { ok: true; value: string | null } | { ok: false; reason: string } => {
    let found: string | null = null;
    for (const [key, value] of pairs) {
      if (names.includes(key)) {
        if (found !== null) {
          return { ok: false, reason: "duplicate session parameter" };
        }
        found = value;
      }
    }
    return { ok: true, value: found };
  };

  const pathParam = takeSingle(["path"]);
  if (!pathParam.ok) {
    return pathParam;
  }
  if (pathParam.value === null) {
    return { ok: false, reason: "missing path parameter" };
  }
  const targetPath = pathParam.value;
  if (
    !isAbsoluteForPlatform(targetPath, platform) ||
    hasControlChars(targetPath) ||
    !isDirectory(targetPath)
  ) {
    return {
      ok: false,
      reason: "path must name an existing absolute directory and contain no control characters",
    };
  }

  const query = new URLSearchParams();
  query.append(NEW_SESSION_PARAM, targetPath);

  const optionalMappings: ReadonlyArray<{ names: readonly string[]; parameter: string }> = [
    { names: ["harness", "agent"], parameter: "newSessionHarness" },
    { names: ["model"], parameter: "newSessionModel" },
    { names: ["prompt"], parameter: "newSessionPrompt" },
  ];

  for (const mapping of optionalMappings) {
    const res = takeSingle(mapping.names);
    if (!res.ok) {
      return res;
    }
    if (res.value !== null) {
      const invalid =
        mapping.parameter === "newSessionPrompt"
          ? hasControlChars(res.value, true)
          : res.value.trim().length === 0 || hasControlChars(res.value);
      if (invalid) {
        return { ok: false, reason: "invalid session parameter" };
      }
      query.append(mapping.parameter, res.value);
    }
  }

  const route = `/?${query.toString()}`;
  if (!validHostRoute(route)) {
    return { ok: false, reason: "folder route exceeds the supported length" };
  }
  return { ok: true, route };
}

/**
 * Strips the executable path (and Electron's default-app script path when launched via `electron <dir>`)
 * from raw `process.argv`.
 */
export function extractCliArgsFromProcessArgv(
  argv: readonly string[],
  isDefaultApp: boolean,
): string[] {
  const startIndex = isDefaultApp ? 2 : 1;
  return argv.slice(startIndex);
}

/**
 * Parses desktop shell CLI arguments passed by `crates/launcher` or direct invocation.
 * Electron/Chromium flags and macOS `-psn_*` launch tokens are ignored transparently.
 */
export function parseCliOptions(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  urlOptions?: ParseCodexHostUrlOptions,
): ShellCliOptions {
  let onboarding = false;
  let tray = false;
  let route: string | null = null;
  let dataDirArg: string | null = null;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--onboarding") {
      if (onboarding) {
        throw new Error(
          "Usage: codexhost-shell [--onboarding | --tray] [--data-dir <absolute path>] [--route <relative route>]",
        );
      }
      onboarding = true;
      continue;
    }
    if (arg === "--tray") {
      if (tray) {
        throw new Error(
          "Usage: codexhost-shell [--onboarding | --tray] [--data-dir <absolute path>] [--route <relative route>]",
        );
      }
      tray = true;
      continue;
    }
    if (arg === "--route") {
      if (route !== null) {
        throw new Error(
          "Usage: codexhost-shell [--onboarding | --tray] [--data-dir <absolute path>] [--route <relative route>]",
        );
      }
      const nextValue = args[++i];
      if (typeof nextValue !== "string" || !validHostRoute(nextValue)) {
        throw new Error("--route requires a root-relative route");
      }
      route = nextValue;
      continue;
    }
    if (arg === "--data-dir") {
      if (dataDirArg !== null) {
        throw new Error(
          "Usage: codexhost-shell [--onboarding | --tray] [--data-dir <absolute path>] [--route <relative route>]",
        );
      }
      const nextValue = args[++i];
      if (typeof nextValue !== "string" || !isAbsoluteForPlatform(nextValue, platform)) {
        throw new Error("--data-dir requires an absolute path");
      }
      dataDirArg = nextValue;
      continue;
    }
    if (arg.startsWith("codexhost://")) {
      const parsed = parseCodexHostUrl(arg, { platform, ...urlOptions });
      if (parsed.ok) {
        route = parsed.route;
      }
      continue;
    }
    if (IGNORED_CHROMIUM_FLAGS_WITH_VALUE.has(arg)) {
      const next = args[i + 1];
      if (typeof next === "string" && !next.startsWith("--") && !next.startsWith("codexhost://")) {
        i += 1;
      }
      continue;
    }
    if (isIgnoredChromiumFlag(arg)) {
      continue;
    }
    throw new Error(
      "Usage: codexhost-shell [--onboarding | --tray] [--data-dir <absolute path>] [--route <relative route>]",
    );
  }

  if (onboarding && tray) {
    throw new Error("--tray cannot be combined with --onboarding");
  }
  if (onboarding && route !== null) {
    throw new Error("--route cannot be combined with --onboarding");
  }
  if (tray && route !== null) {
    throw new Error("--route cannot be combined with --tray");
  }

  const envDataDir = env[ENV_DATA_DIR];
  const validEnvDataDir =
    typeof envDataDir === "string" && isAbsoluteForPlatform(envDataDir, platform)
      ? envDataDir
      : null;

  const explicitDataDir = dataDirArg !== null || validEnvDataDir !== null;
  const homeEnv = platform === "win32" ? env.USERPROFILE : env.HOME;
  const validHome =
    typeof homeEnv === "string" && isAbsoluteForPlatform(homeEnv, platform) ? homeEnv : null;

  const dataDir =
    dataDirArg ??
    validEnvDataDir ??
    (validHome
      ? platform === "win32"
        ? path.win32.join(validHome, ".codexhost")
        : path.posix.join(validHome, ".codexhost")
      : null);

  if (!dataDir) {
    throw new Error("Cannot locate the CodexHost data directory");
  }

  return {
    onboarding,
    tray,
    route,
    dataDir,
    explicitDataDir,
  };
}

export type TraditionalActivationAction = "onboarding" | "show" | "tray" | { route: string };

export function optionsToActivation(options: ShellCliOptions): TraditionalActivationAction {
  if (options.tray) {
    return "tray";
  }
  if (options.onboarding) {
    return "onboarding";
  }
  if (options.route !== null) {
    return { route: options.route };
  }
  return "show";
}

export function canonicalizeDataDir(dataDir: string): string {
  fs.mkdirSync(dataDir, { recursive: true });
  return fs.realpathSync(dataDir);
}
