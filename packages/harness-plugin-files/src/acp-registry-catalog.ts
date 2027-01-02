import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  ACP_REGISTRY_MAX_BYTES,
  OFFICIAL_ACP_REGISTRY_URL,
  acpRegistryDocumentSchema,
  acpRegistryHttpsUrlSchema,
  acpRegistryInstallConfirmationSchema,
  findUnsafeAcpRegistryEnvKeys,
  type AcpRegistryAgent,
  type AcpRegistryDistributionKind,
  type AcpRegistryDocument,
  type AcpRegistryInstallConfirmation,
  type AcpRegistryPlatform,
} from "@codexhost/shared-contracts";
import lockfile from "proper-lockfile";
import { z } from "zod";

import { isSupportedArchiveUrl } from "./acp-registry-archive.js";
import { downloadAcpRegistryBytes } from "./acp-registry-http.js";
import { renameWithWindowsRetry } from "./rename-with-windows-retry.js";

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** Forward-compatible persisted cache record (`acp-registry-cache.json`). */
export const acpRegistryCacheRecordSchema = z.object({
  version: z.literal(1),
  fetchedAt: z.string().min(1).max(64),
  sourceUrl: acpRegistryHttpsUrlSchema,
  etag: z.string().min(1).max(512).optional(),
  document: acpRegistryDocumentSchema,
});
export type AcpRegistryCacheRecord = z.infer<typeof acpRegistryCacheRecordSchema>;

export type AcpRegistryLibc = "glibc" | "musl";

export type AcpRegistryBlockedReason =
  "missingSha256" | "forbiddenEnv" | "unsupportedPlatform" | "unsupportedArchive";

export interface AcpRegistryResolvedPlan {
  readonly supported: true;
  readonly kind: AcpRegistryDistributionKind;
  readonly platform?: AcpRegistryPlatform | undefined;
  readonly targetSpec: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly sha256?: string | undefined;
  readonly canAutoInstall: boolean;
  readonly blockedReason?: Exclude<AcpRegistryBlockedReason, "unsupportedPlatform"> | undefined;
  readonly forbiddenEnvKeys?: readonly string[] | undefined;
  readonly confirmation: AcpRegistryInstallConfirmation;
}

export interface AcpRegistryUnsupportedPlan {
  readonly supported: false;
  readonly kind: undefined;
  readonly canAutoInstall: false;
  readonly blockedReason: "unsupportedPlatform";
  readonly confirmation: undefined;
}

export type AcpRegistryTargetResolution = AcpRegistryResolvedPlan | AcpRegistryUnsupportedPlan;

export interface ResolvePlatformTargetOptions {
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: string | undefined;
  readonly libc?: AcpRegistryLibc | undefined;
  readonly sourceUrl?: string | undefined;
}

export interface AcpRegistryCatalogStoreOptions {
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly dataDir?: string | undefined;
  readonly sourceUrl?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxBytes?: number | undefined;
  readonly now?: (() => Date) | undefined;
}

export interface AcpRegistryCatalogFetchOptions {
  readonly sourceUrl?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxBytes?: number | undefined;
  readonly ignoreEtag?: boolean | undefined;
}

export interface AcpRegistryCatalogGetOptions extends AcpRegistryCatalogFetchOptions {
  readonly forceRefresh?: boolean | undefined;
  readonly maxAgeMs?: number | undefined;
}

export function resolveAcpRegistryDataDir(
  environment: NodeJS.ProcessEnv = process.env,
  dataDir?: string,
): string {
  if (dataDir) return path.resolve(dataDir);
  return environment.CODEXHOST_DATA_DIR
    ? path.resolve(environment.CODEXHOST_DATA_DIR)
    : path.join(os.homedir(), ".codexhost");
}

function detectHostLibc(
  platform: NodeJS.Platform,
  explicitLibc?: AcpRegistryLibc,
): AcpRegistryLibc | undefined {
  if (explicitLibc) return explicitLibc;
  if (platform !== "linux") return undefined;
  if (platform !== process.platform) return "glibc";
  try {
    const report = process.report?.getReport() as
      { header?: { glibcVersionRuntime?: unknown } } | undefined;
    return typeof report?.header?.glibcVersionRuntime === "string" &&
      report.header.glibcVersionRuntime.length > 0
      ? "glibc"
      : "musl";
  } catch {
    return "glibc";
  }
}

function candidatePlatformsFor(
  platform: NodeJS.Platform,
  arch: string,
  libc?: AcpRegistryLibc,
): readonly AcpRegistryPlatform[] {
  if (platform === "darwin") {
    if (arch === "arm64") return ["darwin-aarch64"];
    if (arch === "x64") return ["darwin-x86_64"];
    return [];
  }
  if (platform === "win32") {
    if (arch === "arm64") return ["windows-aarch64"];
    if (arch === "x64") return ["windows-x86_64"];
    return [];
  }
  if (platform === "linux") {
    const resolvedLibc = detectHostLibc(platform, libc);
    if (arch === "arm64") {
      return resolvedLibc === "musl"
        ? ["linux-aarch64-musl"]
        : ["linux-aarch64", "linux-aarch64-musl"];
    }
    if (arch === "x64") {
      return resolvedLibc === "musl"
        ? ["linux-x86_64-musl"]
        : ["linux-x86_64", "linux-x86_64-musl"];
    }
    return [];
  }
  return [];
}

/** Derive the expected executable name from an npm or PyPI package specification without running any tool. */
export function derivePackageCommandName(kind: "npx" | "uvx", packageSpec: string): string {
  if (kind === "npx") {
    let namePart = packageSpec;
    if (namePart.startsWith("@")) {
      const slashIndex = namePart.indexOf("/");
      if (slashIndex !== -1) {
        const versionAt = namePart.indexOf("@", slashIndex + 1);
        const unscoped =
          versionAt === -1
            ? namePart.slice(slashIndex + 1)
            : namePart.slice(slashIndex + 1, versionAt);
        if (unscoped.length > 0) return unscoped;
      }
    } else {
      const versionAt = namePart.indexOf("@");
      if (versionAt > 0) namePart = namePart.slice(0, versionAt);
    }
    return namePart;
  }
  const base = packageSpec.split(/[[\]=<>!~,@;]/u, 1)[0];
  return base && base.length > 0 ? base : packageSpec;
}

/** Resolve the best distribution target for the host platform without executing any probe commands. */
export function resolvePlatformTarget(
  agent: AcpRegistryAgent,
  options: ResolvePlatformTargetOptions = {},
): AcpRegistryTargetResolution {
  const sourceUrl = acpRegistryHttpsUrlSchema.parse(options.sourceUrl ?? OFFICIAL_ACP_REGISTRY_URL);
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const candidates = candidatePlatformsFor(platform, arch, options.libc);

  const binaryMap = agent.distribution.binary;
  let unsupportedArchiveFallback: AcpRegistryResolvedPlan | undefined;
  if (binaryMap) {
    for (const candidate of candidates) {
      const target = binaryMap[candidate];
      if (!target) continue;
      const forbiddenEnvKeys = findUnsafeAcpRegistryEnvKeys(target.env);
      const normalizedSha = target.sha256?.toLowerCase();
      const archiveSupported = isSupportedArchiveUrl(target.archive);
      const args = [...(target.args ?? [])];
      const env = target.env && Object.keys(target.env).length > 0 ? { ...target.env } : undefined;
      const blockedReason = !archiveSupported
        ? "unsupportedArchive"
        : !normalizedSha
          ? "missingSha256"
          : forbiddenEnvKeys.length > 0
            ? "forbiddenEnv"
            : undefined;
      const confirmation = acpRegistryInstallConfirmationSchema.parse({
        sourceUrl,
        agentId: agent.id,
        version: agent.version,
        distributionKind: "binary",
        platform: candidate,
        targetSpec: target.archive,
        command: target.cmd,
        ...(args.length > 0 ? { args } : {}),
        ...(env ? { env } : {}),
        ...(normalizedSha ? { sha256: normalizedSha } : {}),
      });
      const plan: AcpRegistryResolvedPlan = {
        supported: true,
        kind: "binary",
        platform: candidate,
        targetSpec: target.archive,
        command: target.cmd,
        args,
        ...(env ? { env } : {}),
        ...(normalizedSha ? { sha256: normalizedSha } : {}),
        canAutoInstall: blockedReason === undefined,
        ...(blockedReason ? { blockedReason } : {}),
        ...(forbiddenEnvKeys.length > 0 ? { forbiddenEnvKeys } : {}),
        confirmation,
      };
      if (!archiveSupported) {
        unsupportedArchiveFallback ??= plan;
        continue;
      }
      return plan;
    }
  }

  for (const kind of ["npx", "uvx"] as const) {
    const target = agent.distribution[kind];
    if (!target) continue;
    const forbiddenEnvKeys = findUnsafeAcpRegistryEnvKeys(target.env);
    const blockedReason = forbiddenEnvKeys.length > 0 ? "forbiddenEnv" : undefined;
    const command = derivePackageCommandName(kind, target.package);
    const args = [...(target.args ?? [])];
    const env = target.env && Object.keys(target.env).length > 0 ? { ...target.env } : undefined;
    const confirmation = acpRegistryInstallConfirmationSchema.parse({
      sourceUrl,
      agentId: agent.id,
      version: agent.version,
      distributionKind: kind,
      targetSpec: target.package,
      command,
      ...(args.length > 0 ? { args } : {}),
      ...(env ? { env } : {}),
    });
    return {
      supported: true,
      kind,
      targetSpec: target.package,
      command,
      args,
      ...(env ? { env } : {}),
      canAutoInstall: blockedReason === undefined,
      ...(blockedReason ? { blockedReason } : {}),
      ...(forbiddenEnvKeys.length > 0 ? { forbiddenEnvKeys } : {}),
      confirmation,
    };
  }

  if (unsupportedArchiveFallback) {
    return unsupportedArchiveFallback;
  }

  return {
    supported: false,
    kind: undefined,
    canAutoInstall: false,
    blockedReason: "unsupportedPlatform",
    confirmation: undefined,
  };
}

export class AcpRegistryCatalogStore {
  readonly dataDir: string;
  readonly cacheFile: string;
  readonly sourceUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number | undefined;
  private readonly maxBytes: number;
  private readonly now: () => Date;

  constructor(options: AcpRegistryCatalogStoreOptions = {}) {
    this.dataDir = resolveAcpRegistryDataDir(options.environment, options.dataDir);
    this.cacheFile = path.join(this.dataDir, "acp-registry-cache.json");
    this.sourceUrl = acpRegistryHttpsUrlSchema.parse(
      options.sourceUrl ?? OFFICIAL_ACP_REGISTRY_URL,
    );
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs;
    this.maxBytes = options.maxBytes ?? ACP_REGISTRY_MAX_BYTES;
    this.now = options.now ?? (() => new Date());
  }

  async readCache(): Promise<AcpRegistryCacheRecord | undefined> {
    let text: string;
    try {
      text = await readFile(this.cacheFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new Error("Could not read ACP Registry cache.", { cause: error });
    }
    try {
      return acpRegistryCacheRecordSchema.parse(JSON.parse(text));
    } catch (error) {
      throw new Error("ACP Registry cache has an invalid format or unsupported version.", {
        cause: error,
      });
    }
  }

  async writeCache(record: AcpRegistryCacheRecord): Promise<AcpRegistryCacheRecord> {
    const validated = acpRegistryCacheRecordSchema.parse(record);
    await mkdir(path.dirname(this.cacheFile), { recursive: true, mode: 0o700 });
    const release = await lockfile.lock(this.cacheFile, {
      realpath: false,
      retries: { retries: 12, minTimeout: 25, maxTimeout: 250 },
    });
    try {
      const temporary = `${this.cacheFile}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, `${JSON.stringify(validated, null, 2)}\n`, {
          flag: "wx",
          mode: 0o600,
        });
        await renameWithWindowsRetry(temporary, this.cacheFile);
      } finally {
        await rm(temporary, { force: true });
      }
      return validated;
    } finally {
      await release();
    }
  }

  async refresh(options: AcpRegistryCatalogFetchOptions = {}): Promise<AcpRegistryCacheRecord> {
    const sourceUrl = acpRegistryHttpsUrlSchema.parse(options.sourceUrl ?? this.sourceUrl);
    let existingCache: AcpRegistryCacheRecord | undefined;
    if (!options.ignoreEtag) {
      try {
        const cached = await this.readCache();
        if (cached && cached.sourceUrl === sourceUrl) existingCache = cached;
      } catch {
        existingCache = undefined;
      }
    }

    const headers: Record<string, string> = {
      accept: "application/json",
      "user-agent": "codexhost-acp-registry",
    };
    if (existingCache?.etag) {
      headers["if-none-match"] = existingCache.etag;
    }

    const response = await downloadAcpRegistryBytes(sourceUrl, {
      maxBytes: options.maxBytes ?? this.maxBytes,
      fetchImpl: this.fetchImpl,
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? this.timeoutMs,
      headers,
      allowNotModified: existingCache !== undefined,
    });

    const fetchedAt = this.now().toISOString();
    if (response.notModified && existingCache) {
      return this.writeCache({
        version: 1,
        fetchedAt,
        sourceUrl,
        ...((response.etag ?? existingCache.etag)
          ? { etag: response.etag ?? existingCache.etag }
          : {}),
        document: existingCache.document,
      });
    }
    if (response.notModified) {
      throw new Error("Unexpected HTTP 304 without a cached ACP Registry document.");
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(utf8.decode(response.bytes));
    } catch (error) {
      throw new Error("ACP Registry response is not valid UTF-8 JSON.", { cause: error });
    }
    const document: AcpRegistryDocument = acpRegistryDocumentSchema.parse(parsedJson);
    return this.writeCache({
      version: 1,
      fetchedAt,
      sourceUrl,
      ...(response.etag ? { etag: response.etag } : {}),
      document,
    });
  }

  async getCatalog(options: AcpRegistryCatalogGetOptions = {}): Promise<AcpRegistryCacheRecord> {
    const sourceUrl = acpRegistryHttpsUrlSchema.parse(options.sourceUrl ?? this.sourceUrl);
    if (!options.forceRefresh) {
      const cached = await this.readCache().catch(() => undefined);
      if (cached && cached.sourceUrl === sourceUrl) {
        if (options.maxAgeMs === undefined) return cached;
        const fetchedMs = Date.parse(cached.fetchedAt);
        if (Number.isFinite(fetchedMs) && this.now().getTime() - fetchedMs <= options.maxAgeMs) {
          return cached;
        }
      }
    }
    return this.refresh({
      sourceUrl,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxBytes: options.maxBytes,
      ignoreEtag: options.ignoreEtag,
    });
  }
}
