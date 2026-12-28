import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  codexHomeScopeSchema,
  codexIsolationStateSchema,
  type CodexHomeScope,
  type CodexHomeSource,
  type CodexIsolationState,
} from "@codexhost/shared-contracts";
import { z } from "zod";

export const CODEX_ISOLATION_SETTINGS_FILE = "codex-isolation-v1.json";
export const CODEX_ISOLATION_SETTINGS_VERSION = 1;
export const CODEX_ISOLATED_DIR_NAME = "codex-isolated";
export const CODEX_ISOLATED_DESKTOP_DIR_NAME = "codex-isolated-desktop";
export const CODEX_MANAGED_HOME_SOURCE_ENV = "CODEXHOST_MANAGED_CODEX_HOME_SOURCE";
export const CODEX_SHARED_SCOPE_KEY: CodexHomeScope = "shared";

export type CodexIsolationConfigErrorCode =
  "CONFIG_CORRUPT" | "INVALID_ISOLATED_HOME" | "OVERRIDDEN" | "IO_ERROR";

export class CodexIsolationConfigError extends Error {
  constructor(
    readonly code: CodexIsolationConfigErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "CodexIsolationConfigError";
  }
}

const persistedCodexIsolationSchema = z.object({
  version: z.literal(CODEX_ISOLATION_SETTINGS_VERSION),
  enabled: z.boolean(),
});

export interface CodexHomeResolution {
  readonly source: CodexHomeSource;
  readonly effectiveHome: string;
  readonly defaultHome: string;
  readonly isolatedHome: string;
  readonly scopeKey: CodexHomeScope;
  readonly effectiveIsolated: boolean;
  readonly overridden: boolean;
}

/** Keep the Host's resolved home and its provenance together when starting other clients. */
export function codexHomeEnvironment(
  environment: NodeJS.ProcessEnv,
  resolution: CodexHomeResolution,
): NodeJS.ProcessEnv & { CODEX_HOME: string } {
  const env: NodeJS.ProcessEnv & { CODEX_HOME: string } = {
    ...environment,
    CODEX_HOME: resolution.effectiveHome,
  };
  if (resolution.overridden) delete env[CODEX_MANAGED_HOME_SOURCE_ENV];
  else env[CODEX_MANAGED_HOME_SOURCE_ENV] = resolution.source;
  return env;
}

/** Resolve aliases even when the last directories have not been created yet. */
export async function canonicalCodexHome(home: string): Promise<string> {
  const absolute = path.resolve(home);
  try {
    return await realpath(absolute);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    const parent = path.dirname(absolute);
    if (parent === absolute) throw error;
    return path.join(await canonicalCodexHome(parent), path.basename(absolute));
  }
}

function stripExtendedWindowsPrefix(value: string): string {
  if (value.startsWith("\\\\?\\UNC\\")) return `\\\\${value.slice(8)}`;
  if (value.startsWith("\\\\?\\")) return value.slice(4);
  return value;
}

/** Platform-normalized comparison key for an already-canonicalized Codex home path. */
export function normalizeCodexHomeComparisonKey(
  canonicalHome: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const raw = platform === "win32" ? stripExtendedWindowsPrefix(canonicalHome) : canonicalHome;
  let normalized = paths.normalize(raw);
  const root = paths.parse(normalized).root;
  while (
    normalized.length > root.length &&
    (normalized.endsWith("/") || normalized.endsWith("\\"))
  ) {
    normalized = normalized.slice(0, -1);
  }
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function sameCanonicalCodexHome(
  left: string,
  right: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return (
    normalizeCodexHomeComparisonKey(left, platform) ===
    normalizeCodexHomeComparisonKey(right, platform)
  );
}

/** Single-point non-sensitive scope identifier derived from the canonical active Codex home. */
export function codexHomeScopeKey(
  canonicalEffectiveHome: string,
  canonicalDefaultHome: string,
  platform: NodeJS.Platform = process.platform,
): CodexHomeScope {
  if (sameCanonicalCodexHome(canonicalEffectiveHome, canonicalDefaultHome, platform)) {
    return CODEX_SHARED_SCOPE_KEY;
  }
  const key = normalizeCodexHomeComparisonKey(canonicalEffectiveHome, platform);
  return codexHomeScopeSchema.parse(createHash("sha256").update(key).digest("hex").slice(0, 32));
}

export function codexIsolationSettingsPath(dataDirectory: string): string {
  return path.join(path.resolve(dataDirectory), CODEX_ISOLATION_SETTINGS_FILE);
}

export function defaultIsolatedCodexHomePath(dataDirectory: string): string {
  return path.join(path.resolve(dataDirectory), CODEX_ISOLATED_DIR_NAME);
}

export function codexAuthSlotsDirectory(dataDirectory: string, scopeKey: CodexHomeScope): string {
  const root = path.resolve(dataDirectory);
  return scopeKey === CODEX_SHARED_SCOPE_KEY
    ? path.join(root, "auth-slots")
    : path.join(root, "codex-profiles", scopeKey, "auth-slots");
}

function systemErrorCode(error: unknown): string | null {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : null;
}

/**
 * Reads `<dataDir>/codex-isolation-v1.json`.
 * Missing file defaults to `{ enabled: false }`. Corrupt, unreadable, or unsupported-version
 * files throw explicitly and must never silently fall back to `~/.codex`.
 */
export async function readCodexIsolationPreference(dataDirectory: string): Promise<{
  readonly enabled: boolean;
  readonly exists: boolean;
  readonly raw?: Record<string, unknown>;
}> {
  const filePath = codexIsolationSettingsPath(dataDirectory);
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if (systemErrorCode(error) === "ENOENT") {
      return { enabled: false, exists: false };
    }
    throw new CodexIsolationConfigError(
      "IO_ERROR",
      `Could not read Codex isolation settings at ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(text);
  } catch (error) {
    throw new CodexIsolationConfigError(
      "CONFIG_CORRUPT",
      `Invalid Codex isolation settings file at ${filePath}. Repair or remove it before starting CodexHost.`,
      { cause: error },
    );
  }
  if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
    throw new CodexIsolationConfigError(
      "CONFIG_CORRUPT",
      `Invalid Codex isolation settings format at ${filePath}. Repair or remove it before starting CodexHost.`,
    );
  }
  const raw = parsedJson as Record<string, unknown>;
  if (raw.version !== CODEX_ISOLATION_SETTINGS_VERSION) {
    throw new CodexIsolationConfigError(
      "CONFIG_CORRUPT",
      `Unsupported Codex isolation settings version (${String(raw.version)}) in ${filePath}. Update CodexHost or repair the file before starting.`,
    );
  }
  const validated = persistedCodexIsolationSchema.safeParse(raw);
  if (!validated.success) {
    throw new CodexIsolationConfigError(
      "CONFIG_CORRUPT",
      `Invalid Codex isolation settings fields in ${filePath}. Repair or remove it before starting CodexHost.`,
    );
  }
  return { enabled: validated.data.enabled, exists: true, raw };
}

/**
 * Atomically writes `<dataDir>/codex-isolation-v1.json` with mode `0o600`, preserving unknown
 * top-level fields for forward compatibility.
 */
export async function writeCodexIsolationPreference(
  dataDirectory: string,
  enabled: boolean,
): Promise<void> {
  const filePath = codexIsolationSettingsPath(dataDirectory);
  const existing = await readCodexIsolationPreference(dataDirectory);
  const payload = {
    ...(existing.raw ?? {}),
    version: CODEX_ISOLATION_SETTINGS_VERSION,
    enabled,
  };
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(tempPath, "wx", 0o600);
    await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(tempPath, filePath);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw new CodexIsolationConfigError(
      "IO_ERROR",
      `Could not save Codex isolation settings at ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

function parseManagedSource(value: string | undefined): "isolated" | "shared" | undefined {
  if (value === "isolated" || value === "shared") return value;
  return undefined;
}

function parseCliSource(value: string | undefined): CodexHomeSource | undefined {
  if (value === "cli" || value === "environment" || value === "isolated" || value === "shared") {
    return value;
  }
  return undefined;
}

function assertValidIsolatedTarget(
  canonicalIsolatedHome: string,
  canonicalDefaultHome: string,
  platform: NodeJS.Platform,
): void {
  if (sameCanonicalCodexHome(canonicalIsolatedHome, canonicalDefaultHome, platform)) {
    throw new CodexIsolationConfigError(
      "INVALID_ISOLATED_HOME",
      `Isolated Codex directory (${canonicalIsolatedHome}) resolves to the shared official Codex directory (${canonicalDefaultHome}). Remove the symlink/junction or use a separate CodexHost data directory.`,
    );
  }
}

export interface ResolveCodexHomeOptions {
  readonly dataDirectory: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly cliCodexHome?: string | undefined;
  readonly cliCodexHomeSource?: string | undefined;
  readonly homeDirectory?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  /** Skip reading persisted local isolation toggle (used for SSH-managed remote Hosts). */
  readonly ignorePersistedToggle?: boolean | undefined;
}

/**
 * Resolves the authoritative effective `CODEX_HOME`, startup provenance, and non-sensitive scope
 * key using strict precedence: explicit CLI > external `CODEX_HOME` env > persisted toggle > `~/.codex`.
 */
export async function resolveCodexHome(
  options: ResolveCodexHomeOptions,
): Promise<CodexHomeResolution> {
  const platform = options.platform ?? process.platform;
  const userHome = options.homeDirectory ?? homedir();
  const defaultHome = await canonicalCodexHome(path.join(userHome, ".codex"));
  const isolatedHome = await canonicalCodexHome(
    defaultIsolatedCodexHomePath(options.dataDirectory),
  );

  const cliHome = options.cliCodexHome?.trim();
  const envHome = options.environment.CODEX_HOME?.trim();
  const managedEnvSource = parseManagedSource(options.environment[CODEX_MANAGED_HOME_SOURCE_ENV]);
  const explicitCliSource = parseCliSource(options.cliCodexHomeSource);

  let source: CodexHomeSource;
  let effectiveHome: string;

  const requested = cliHome || envHome;
  if (requested) {
    effectiveHome = await canonicalCodexHome(requested);
    source = cliHome ? (explicitCliSource ?? "cli") : (managedEnvSource ?? "environment");
    // Desktop also forwards its inherited home via --codex-home. A child shell can
    // replace the path while the parent's provenance marker is still present.
    if (
      (source === "isolated" && !sameCanonicalCodexHome(effectiveHome, isolatedHome, platform)) ||
      (source === "shared" && !sameCanonicalCodexHome(effectiveHome, defaultHome, platform))
    ) {
      source = "environment";
    }
    if (source === "isolated") {
      assertValidIsolatedTarget(effectiveHome, defaultHome, platform);
    }
  } else if (options.ignorePersistedToggle) {
    effectiveHome = defaultHome;
    source = "shared";
  } else {
    const preference = await readCodexIsolationPreference(options.dataDirectory);
    if (preference.enabled) {
      assertValidIsolatedTarget(isolatedHome, defaultHome, platform);
      effectiveHome = isolatedHome;
      source = "isolated";
    } else {
      effectiveHome = defaultHome;
      source = "shared";
    }
  }

  const effectiveIsolated = !sameCanonicalCodexHome(effectiveHome, defaultHome, platform);
  const scopeKey = codexHomeScopeKey(effectiveHome, defaultHome, platform);
  const overridden = source === "cli" || source === "environment";

  return {
    source,
    effectiveHome,
    defaultHome,
    isolatedHome,
    scopeKey,
    effectiveIsolated,
    overridden,
  };
}

/** Combine the running Host's immutable startup resolution with the current saved toggle on disk. */
export async function readCodexIsolationState(
  resolution: CodexHomeResolution,
  dataDirectory: string,
  platform: NodeJS.Platform = process.platform,
): Promise<CodexIsolationState> {
  const preference = await readCodexIsolationPreference(dataDirectory);
  const isolatedHome = await canonicalCodexHome(defaultIsolatedCodexHomePath(dataDirectory));
  if (preference.enabled && !resolution.overridden) {
    assertValidIsolatedTarget(isolatedHome, resolution.defaultHome, platform);
  }
  const targetHome = resolution.overridden
    ? resolution.effectiveHome
    : preference.enabled
      ? isolatedHome
      : resolution.defaultHome;
  const restartRequired = !sameCanonicalCodexHome(resolution.effectiveHome, targetHome, platform);
  return codexIsolationStateSchema.parse({
    enabled: preference.enabled,
    source: resolution.source,
    effectiveHome: resolution.effectiveHome,
    targetHome,
    isolatedHome,
    defaultHome: resolution.defaultHome,
    scopeKey: resolution.scopeKey,
    restartRequired,
    overridden: resolution.overridden,
    effectiveIsolated: resolution.effectiveIsolated,
  });
}

/** Validate and persist the Codex data isolation preference without touching existing data. */
export async function setCodexIsolationState(
  resolution: CodexHomeResolution,
  dataDirectory: string,
  enabled: boolean,
  platform: NodeJS.Platform = process.platform,
): Promise<CodexIsolationState> {
  if (resolution.overridden) {
    const via = resolution.source === "cli" ? "--codex-home" : "CODEX_HOME";
    throw new CodexIsolationConfigError(
      "OVERRIDDEN",
      `Codex data isolation cannot be changed while ${via} overrides the active Codex directory. Remove ${via} and restart CodexHost services first.`,
    );
  }
  if (enabled) {
    const isolatedHome = await canonicalCodexHome(defaultIsolatedCodexHomePath(dataDirectory));
    assertValidIsolatedTarget(isolatedHome, resolution.defaultHome, platform);
  }
  await writeCodexIsolationPreference(dataDirectory, enabled);
  return readCodexIsolationState(resolution, dataDirectory, platform);
}
