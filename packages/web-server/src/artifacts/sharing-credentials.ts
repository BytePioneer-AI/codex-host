/**
 * Stores user-supplied BYO Cloudflare sharing credentials under `<webDataDir>/artifact-sharing-provider-v1.json`
 * with strict POSIX `0o600` file permissions. Public read methods return only masked summaries.
 */
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { ArtifactShareProviderConfigSummary } from "@codexhost/shared-contracts";
import { z } from "zod";
import type { DataDir } from "../store.ts";

export const ARTIFACT_SHARING_PROVIDER_FILENAME = "artifact-sharing-provider-v1.json";
const SECRET_FILE_MODE = 0o600;

const cloudflareCredentialsSchema = z.object({
  accountId: z.string().min(1).max(128),
  apiToken: z.string().min(1).max(512),
  subdomain: z.string().min(1).max(128).optional(),
  updatedAt: z.iso.datetime(),
});

const persistedSharingProvidersSchema = z.object({
  version: z.literal(1),
  cloudflare: cloudflareCredentialsSchema.optional(),
});

export interface CloudflareCredentials {
  readonly accountId: string;
  readonly apiToken: string;
  readonly subdomain?: string | undefined;
  readonly updatedAt: string;
}

interface PersistedSharingProviders {
  readonly version: 1;
  readonly cloudflare?: CloudflareCredentials | undefined;
}

export function maskSecretValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= 8) return "****";
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
}

function emptyConfigSummary(): ArtifactShareProviderConfigSummary {
  return {
    configured: false,
    accountIdMasked: null,
    tokenMasked: null,
    subdomain: null,
    updatedAt: null,
  };
}

function summarizeCloudflare(
  creds: CloudflareCredentials | undefined,
): ArtifactShareProviderConfigSummary {
  if (!creds) return emptyConfigSummary();
  return {
    configured: true,
    accountIdMasked: maskSecretValue(creds.accountId),
    tokenMasked: maskSecretValue(creds.apiToken),
    subdomain: creds.subdomain ?? null,
    updatedAt: creds.updatedAt,
  };
}

function normalizeSubdomain(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//u, "")
    .replace(/\.workers\.dev\/?$/u, "")
    .replace(/\/+$/u, "");
  return cleaned.length > 0 ? cleaned : undefined;
}

export class SharingCredentialsStore {
  constructor(
    private readonly data: DataDir,
    private readonly now: () => number = () => Date.now(),
  ) {}

  get filePath(): string {
    return this.data.path(ARTIFACT_SHARING_PROVIDER_FILENAME);
  }

  private load(): PersistedSharingProviders {
    const target = this.filePath;
    if (!existsSync(target)) {
      return { version: 1 };
    }
    try {
      if (process.platform !== "win32") {
        const mode = statSync(target).mode & 0o777;
        if ((mode & 0o077) !== 0) {
          chmodSync(target, SECRET_FILE_MODE);
        }
      }
      const raw = JSON.parse(readFileSync(target, "utf8")) as unknown;
      const parsed = persistedSharingProvidersSchema.safeParse(raw);
      if (!parsed.success) {
        return { version: 1 };
      }
      return {
        version: 1,
        ...(parsed.data.cloudflare
          ? {
              cloudflare: {
                accountId: parsed.data.cloudflare.accountId,
                apiToken: parsed.data.cloudflare.apiToken,
                ...(parsed.data.cloudflare.subdomain !== undefined
                  ? { subdomain: parsed.data.cloudflare.subdomain }
                  : {}),
                updatedAt: parsed.data.cloudflare.updatedAt,
              },
            }
          : {}),
      };
    } catch {
      return { version: 1 };
    }
  }

  private save(next: PersistedSharingProviders): void {
    const target = this.filePath;
    mkdirSync(dirname(target), { recursive: true });
    const temp = `${target}.${String(process.pid)}.${randomUUID()}.tmp`;
    const payload: Record<string, unknown> = { version: 1 };
    if (next.cloudflare) {
      payload.cloudflare = {
        accountId: next.cloudflare.accountId,
        apiToken: next.cloudflare.apiToken,
        ...(next.cloudflare.subdomain !== undefined
          ? { subdomain: next.cloudflare.subdomain }
          : {}),
        updatedAt: next.cloudflare.updatedAt,
      };
    }
    try {
      writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, {
        mode: SECRET_FILE_MODE,
        flag: "wx",
      });
      renameSync(temp, target);
      if (process.platform !== "win32") {
        chmodSync(target, SECRET_FILE_MODE);
      }
    } finally {
      rmSync(temp, { force: true });
    }
  }

  getCloudflareCredentials(): CloudflareCredentials | null {
    return this.load().cloudflare ?? null;
  }

  getCloudflareSummary(): ArtifactShareProviderConfigSummary {
    return summarizeCloudflare(this.load().cloudflare);
  }

  setCloudflareCredentials(input: {
    readonly accountId: string;
    readonly apiToken: string;
    readonly subdomain?: string | undefined;
  }): ArtifactShareProviderConfigSummary {
    const subdomain = normalizeSubdomain(input.subdomain);
    const cloudflare: CloudflareCredentials = {
      accountId: input.accountId.trim(),
      apiToken: input.apiToken.trim(),
      ...(subdomain !== undefined ? { subdomain } : {}),
      updatedAt: new Date(this.now()).toISOString(),
    };
    this.save({ version: 1, cloudflare });
    return summarizeCloudflare(cloudflare);
  }

  updateCloudflareSubdomain(rawSubdomain: string): void {
    const current = this.load().cloudflare;
    if (!current) return;
    const subdomain = normalizeSubdomain(rawSubdomain);
    if (!subdomain || current.subdomain === subdomain) return;
    this.save({
      version: 1,
      cloudflare: {
        ...current,
        subdomain,
      },
    });
  }

  clearCloudflareCredentials(): ArtifactShareProviderConfigSummary {
    rmSync(this.filePath, { force: true });
    return emptyConfigSummary();
  }
}
