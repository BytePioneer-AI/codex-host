import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { ClientChannelDescriptor } from "@codexhost/shared-contracts";
import type { HostServiceLaunch } from "./host-service-launch.js";

/** Resolve symlinks/junctions even when the final directories have not been created yet. */
export async function canonicalCodexHomePath(home: string): Promise<string> {
  const absolute = path.resolve(home);
  try {
    return await realpath(absolute);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    const parent = path.dirname(absolute);
    if (parent === absolute) throw error;
    return path.join(await canonicalCodexHomePath(parent), path.basename(absolute));
  }
}

function stripWindowsVerbatim(value: string): string {
  if (value.startsWith("\\\\?\\UNC\\")) return `\\\\${value.slice(8)}`;
  if (value.startsWith("\\\\?\\")) return value.slice(4);
  return value;
}

export function normalizeCodexHomeKey(
  canonicalHome: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const raw = platform === "win32" ? stripWindowsVerbatim(canonicalHome) : canonicalHome;
  let normalized = paths.normalize(raw);
  const root = paths.parse(normalized).root;
  while (normalized.length > root.length && normalized.endsWith(paths.sep)) {
    normalized = normalized.slice(0, -1);
  }
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

export async function sameCanonicalCodexHomePath(
  left: string,
  right: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const [canonicalLeft, canonicalRight] = await Promise.all([
    canonicalCodexHomePath(left),
    canonicalCodexHomePath(right),
  ]);
  return (
    normalizeCodexHomeKey(canonicalLeft, platform) ===
    normalizeCodexHomeKey(canonicalRight, platform)
  );
}

/** Derive a confirmed Codex home scope (`"shared"` or 32-hex) from a real directory path. */
export async function codexHomeScopeFromPath(
  codexHome: string,
  defaultHome = path.join(homedir(), ".codex"),
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  const [canonicalActive, canonicalDefault] = await Promise.all([
    canonicalCodexHomePath(codexHome),
    canonicalCodexHomePath(defaultHome),
  ]);
  return codexHomeScopeKey(canonicalActive, canonicalDefault, platform);
}

export function codexHomeScopeKey(
  canonicalActive: string,
  canonicalDefault: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const activeKey = normalizeCodexHomeKey(canonicalActive, platform);
  const defaultKey = normalizeCodexHomeKey(canonicalDefault, platform);
  if (activeKey === defaultKey) return "shared";
  return createHash("sha256").update(activeKey).digest("hex").slice(0, 32);
}

export interface RequestedCodexHome {
  readonly path: string;
  /** True when explicitly passed via CLI/launch option (`--ch-codex-home`), false when inherited from `CODEX_HOME` env. */
  readonly explicitFlag: boolean;
}

/** Object spread loses Windows process.env's case-insensitive lookup. Normalize each
 * input before overlaying launch overrides so a differently cased key still wins. */
export function normalizeCodexEnvironment(
  source: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (platform !== "win32") return source;
  return Object.fromEntries(
    Object.entries(source).map(([key, value]) => {
      const upper = key.toUpperCase();
      return [
        upper === "CODEX_HOME" ||
        upper === "CODEX_ELECTRON_USER_DATA_PATH" ||
        upper === "CODEXHOST_DATA_DIR" ||
        upper === "CODEXHOST_MANAGED_CODEX_HOME_SOURCE"
          ? upper
          : key,
        value,
      ];
    }),
  );
}

/** A Web supervisor can outlive the Host which provided its managed home. */
export async function hostServiceEnvironment(
  launch?: HostServiceLaunch,
): Promise<NodeJS.ProcessEnv> {
  const overrides = normalizeCodexEnvironment(launch?.environment ?? {});
  const env = { ...normalizeCodexEnvironment(process.env), ...overrides };
  const source = env.CODEXHOST_MANAGED_CODEX_HOME_SOURCE;
  if (!launch?.codexHome && (source === "shared" || source === "isolated")) {
    // An explicit replacement of one path does not change the provenance of the other.
    const explicit = (key: string) =>
      Object.hasOwn(overrides, key) &&
      !Object.hasOwn(overrides, "CODEXHOST_MANAGED_CODEX_HOME_SOURCE");
    const data =
      launch?.dataDirectory ?? env.CODEXHOST_DATA_DIR ?? path.join(homedir(), ".codexhost");
    const managed =
      source === "shared" ? path.join(homedir(), ".codex") : path.join(data, "codex-isolated");
    if (
      !explicit("CODEX_HOME") &&
      env.CODEX_HOME &&
      (await sameCanonicalCodexHomePath(env.CODEX_HOME, managed))
    ) {
      delete env.CODEX_HOME;
    }
    if (
      source === "isolated" &&
      !explicit("CODEX_ELECTRON_USER_DATA_PATH") &&
      env.CODEX_ELECTRON_USER_DATA_PATH &&
      (await sameCanonicalCodexHomePath(
        env.CODEX_ELECTRON_USER_DATA_PATH,
        path.join(data, "codex-isolated-desktop"),
      ))
    ) {
      delete env.CODEX_ELECTRON_USER_DATA_PATH;
    }
    delete env.CODEXHOST_MANAGED_CODEX_HOME_SOURCE;
  }
  return env;
}

/** Extract an explicit caller-requested `CODEX_HOME` from launch options / inherited env. */
export async function requestedCodexHomeFromLaunch(
  launch?: HostServiceLaunch,
): Promise<RequestedCodexHome | undefined> {
  const direct = launch?.codexHome?.trim();
  // Desktop forwards its inherited CODEX_HOME as a launch argument with its original source.
  if (direct) return { path: direct, explicitFlag: launch?.codexHomeSource !== "environment" };
  const inherited = (await hostServiceEnvironment(launch)).CODEX_HOME?.trim();
  return inherited ? { path: inherited, explicitFlag: false } : undefined;
}

export class CodexHomeMismatchError extends Error {
  readonly code = "CODEX_HOME_MISMATCH";

  constructor(
    message: string,
    readonly reason: "different" | "missing" = "different",
  ) {
    super(message);
    this.name = "CodexHomeMismatchError";
  }
}

/**
 * Reject attaching to an already-online Host when the caller explicitly requested a different
 * `CODEX_HOME` (or requested isolated mode / explicit CLI `--ch-codex-home` against a legacy Host
 * that omits `nativeCodexHome`).
 */
export async function assertHostMatchesRequestedCodexHome(
  descriptor: Pick<ClientChannelDescriptor, "nativeCodexHome" | "nativeCodexHomeScope">,
  requestedCodexHome: string | RequestedCodexHome | undefined,
  requestedSource?: string,
  defaultHome = path.join(homedir(), ".codex"),
): Promise<void> {
  if (!requestedCodexHome) {
    if (requestedSource === "isolated") {
      if (!descriptor.nativeCodexHome && !descriptor.nativeCodexHomeScope) {
        throw new CodexHomeMismatchError(
          "Running Host does not report its active Codex home; update and restart CodexHost services before using isolated mode.",
          "missing",
        );
      }
      if (descriptor.nativeCodexHomeScope === "shared") {
        throw new CodexHomeMismatchError(
          "A Shared Host is already running in shared Codex mode; restart CodexHost services to switch to isolated mode.",
          "different",
        );
      }
    }
    return;
  }
  const requestedPath =
    typeof requestedCodexHome === "string" ? requestedCodexHome : requestedCodexHome.path;
  const explicitFlag =
    typeof requestedCodexHome === "string" ? true : requestedCodexHome.explicitFlag;
  const canonicalRequested = await canonicalCodexHomePath(requestedPath);
  if (descriptor.nativeCodexHome) {
    const canonicalRunning = await canonicalCodexHomePath(descriptor.nativeCodexHome);
    if (normalizeCodexHomeKey(canonicalRequested) !== normalizeCodexHomeKey(canonicalRunning)) {
      throw new CodexHomeMismatchError(
        `A Shared Host is already running with Codex home ${canonicalRunning}, which does not match requested ${canonicalRequested}. Restart CodexHost services to apply the new Codex home.`,
        "different",
      );
    }
    return;
  }
  const canonicalDefault = await canonicalCodexHomePath(defaultHome);
  const requestsNonDefault =
    requestedSource === "isolated" ||
    (explicitFlag &&
      normalizeCodexHomeKey(canonicalRequested) !== normalizeCodexHomeKey(canonicalDefault));
  if (requestsNonDefault) {
    throw new CodexHomeMismatchError(
      `Running Host does not report its active Codex home; update and restart CodexHost services before using ${canonicalRequested}.`,
      "missing",
    );
  }
}
