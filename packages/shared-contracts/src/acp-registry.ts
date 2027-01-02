import { z } from "zod";

import {
  CUSTOM_ACP_ENV_KEY_PATTERN,
  CUSTOM_ACP_ID_PREFIX,
  customAcpAgentConfigSchema,
  customAcpHarnessIdSchema,
  isForbiddenCustomAcpEnvKey,
  type CustomAcpHarnessId,
} from "./generic-acp.js";
import { rejectExplicitUndefined } from "./json-value.js";

export const OFFICIAL_ACP_REGISTRY_URL =
  "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json" as const;
export const ACP_REGISTRY_MAX_BYTES = 4 * 1024 * 1024;
export const ACP_REGISTRY_BINARY_MAX_BYTES = 256 * 1024 * 1024;
export const ACP_REGISTRY_UNPACKED_MAX_BYTES = 512 * 1024 * 1024;

export const ACP_REGISTRY_PLATFORMS = [
  "darwin-aarch64",
  "darwin-x86_64",
  "linux-aarch64",
  "linux-aarch64-musl",
  "linux-x86_64",
  "linux-x86_64-musl",
  "windows-aarch64",
  "windows-x86_64",
] as const;

export const ACP_REGISTRY_DISTRIBUTION_KINDS = ["binary", "npx", "uvx"] as const;

export const acpRegistryPlatformSchema = z.enum(ACP_REGISTRY_PLATFORMS);
export type AcpRegistryPlatform = z.infer<typeof acpRegistryPlatformSchema>;

export const acpRegistryDistributionKindSchema = z.enum(ACP_REGISTRY_DISTRIBUTION_KINDS);
export type AcpRegistryDistributionKind = z.infer<typeof acpRegistryDistributionKindSchema>;

export const acpRegistryHttpsUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .regex(/^https:\/\/[^/?#\\\s]+/iu, "Expected a credential-free HTTPS URL")
  .pipe(z.url({ protocol: /^https$/u }))
  .refine((value) => {
    const parsed = new URL(value);
    return (
      parsed.protocol === "https:" && !parsed.username && !parsed.password && !/[\\\s]/u.test(value)
    );
  }, "URL must be a credential-free HTTPS URL without backslashes or whitespace");

export const acpRegistrySha256Schema = z
  .string()
  .regex(/^[a-f0-9]{64}$/iu, "Expected a 64-character hexadecimal SHA-256 digest");

const WINDOWS_RESERVED_NAME_PATTERN = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/iu;

function isSafePathToken(value: string): boolean {
  return (
    !value.includes("..") && !/[. ]$/u.test(value) && !WINDOWS_RESERVED_NAME_PATTERN.test(value)
  );
}

export const acpRegistryAgentIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/u,
    "ACP Registry agent ID must contain only ASCII letters, digits, dots, underscores, or hyphens",
  )
  .refine(isSafePathToken, "ACP Registry agent ID must be a safe single path segment");

export const acpRegistryVersionSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._+-]*$/u,
    "ACP Registry version must be a safe portable version token",
  )
  .refine(isSafePathToken, "ACP Registry version must be a safe single path segment");

export const acpRegistryCmdSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => {
    if (value.trim().length === 0) return false;
    if (/[\x00-\x1f\x7f]/u.test(value)) return false;
    if (value.startsWith("/") || value.startsWith("\\") || /^[A-Za-z]:/u.test(value)) return false;
    if (value.endsWith("/") || value.endsWith("\\")) return false;
    const normalized = value.replaceAll("\\", "/");
    const rawSegments = normalized.split("/");
    let meaningfulSegments = 0;
    for (let index = 0; index < rawSegments.length; index += 1) {
      const segment = rawSegments[index];
      if (!segment || segment === "..") return false;
      if (segment === ".") {
        if (meaningfulSegments > 0) return false;
        continue;
      }
      if (/[. ]$/u.test(segment) || /[<>:"|?*]/u.test(segment)) return false;
      if (WINDOWS_RESERVED_NAME_PATTERN.test(segment)) return false;
      meaningfulSegments += 1;
    }
    return meaningfulSegments > 0;
  }, "Binary command must be a safe relative path without NUL, control characters, or traversal");

const NPX_PACKAGE_SPEC_PATTERN =
  /^(?:@[a-z0-9][a-z0-9._-]{0,213}\/)?[a-z0-9][a-z0-9._-]{0,213}(?:@[A-Za-z0-9^~][A-Za-z0-9._+^~-]{0,127})?$/u;

const UVX_PACKAGE_SPEC_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?:\[[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?:,[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)*\])?(?:@[A-Za-z0-9][A-Za-z0-9._+-]*|(?:===|==|!=|<=|>=|~=|<|>)[A-Za-z0-9._*+-]+(?:,(?:===|==|!=|<=|>=|~=|<|>)[A-Za-z0-9._*+-]+)*)?$/u;

function hasSafePackageSpecBasics(value: string): boolean {
  if (
    value.startsWith("-") ||
    value.startsWith("/") ||
    value.startsWith("\\") ||
    value.startsWith(".")
  ) {
    return false;
  }
  if (/[\s\x00-\x1f\x7f\\:#]/u.test(value)) return false;
  if (value.includes("..")) return false;
  return true;
}

export const acpRegistryNpxPackageSpecSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (value) => hasSafePackageSpecBasics(value) && NPX_PACKAGE_SPEC_PATTERN.test(value),
    "npm package spec must be a registry package name with optional @version (no URLs, git refs, or direct repo specs)",
  );

export const acpRegistryUvxPackageSpecSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (value) =>
      hasSafePackageSpecBasics(value) &&
      !value.includes("/") &&
      !value.toLowerCase().includes("@git+") &&
      UVX_PACKAGE_SPEC_PATTERN.test(value),
    "uvx package spec must be a PyPI distribution name with optional extras and version specifiers (no direct URLs or paths)",
  );

export const acpRegistryPackageSpecSchema = z.union([
  acpRegistryNpxPackageSpecSchema,
  acpRegistryUvxPackageSpecSchema,
]);

const acpRegistryArgSchema = z
  .string()
  .max(4096)
  .refine((value) => !value.includes("\u0000"), "Arguments must not contain NUL bytes");

const acpRegistryArgsSchema = z.array(acpRegistryArgSchema).max(64).optional();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return (proto === Object.prototype || proto === null) && !Object.hasOwn(value, "__proto__");
}

const acpRegistryRawEnvSchema: z.ZodType<Record<string, string>> = z
  .custom<Record<string, string>>(
    (value): value is Record<string, string> => isPlainRecord(value),
    "Environment must be a plain object",
  )
  .pipe(
    z
      .record(
        z
          .string()
          .min(1)
          .max(256)
          .refine(
            (key) => !key.includes("\u0000"),
            "Environment variable names must not contain NUL bytes",
          ),
        z
          .string()
          .max(8192)
          .refine(
            (value) => !value.includes("\u0000"),
            "Environment variable values must not contain NUL bytes",
          ),
      )
      .refine(
        (env) => Object.keys(env).length <= 64,
        "Environment cannot define more than 64 variables",
      ),
  );

export const acpRegistryBinaryTargetSchema = z.object({
  archive: acpRegistryHttpsUrlSchema,
  cmd: acpRegistryCmdSchema,
  sha256: acpRegistrySha256Schema.optional(),
  args: acpRegistryArgsSchema,
  env: acpRegistryRawEnvSchema.optional(),
});
export type AcpRegistryBinaryTarget = z.infer<typeof acpRegistryBinaryTargetSchema>;

export const acpRegistryNpxTargetSchema = z.object({
  package: acpRegistryNpxPackageSpecSchema,
  args: acpRegistryArgsSchema,
  env: acpRegistryRawEnvSchema.optional(),
});
export type AcpRegistryNpxTarget = z.infer<typeof acpRegistryNpxTargetSchema>;

export const acpRegistryUvxTargetSchema = z.object({
  package: acpRegistryUvxPackageSpecSchema,
  args: acpRegistryArgsSchema,
  env: acpRegistryRawEnvSchema.optional(),
});
export type AcpRegistryUvxTarget = z.infer<typeof acpRegistryUvxTargetSchema>;

export const acpRegistryPackageTargetSchema = z.object({
  package: acpRegistryPackageSpecSchema,
  args: acpRegistryArgsSchema,
  env: acpRegistryRawEnvSchema.optional(),
});
export type AcpRegistryPackageTarget = z.infer<typeof acpRegistryPackageTargetSchema>;

export const acpRegistryDistributionSchema = z.object({
  binary: z.partialRecord(acpRegistryPlatformSchema, acpRegistryBinaryTargetSchema).optional(),
  npx: acpRegistryNpxTargetSchema.optional(),
  uvx: acpRegistryUvxTargetSchema.optional(),
});
export type AcpRegistryDistribution = z.infer<typeof acpRegistryDistributionSchema>;

export const acpRegistryAgentSchema = z.object({
  id: acpRegistryAgentIdSchema,
  name: z.string().trim().min(1).max(128),
  version: acpRegistryVersionSchema,
  description: z.string().max(4096).optional(),
  repository: acpRegistryHttpsUrlSchema.optional(),
  website: acpRegistryHttpsUrlSchema.optional(),
  authors: z.array(z.string().max(256)).max(64).optional(),
  license: z.string().max(128).optional(),
  license_url: acpRegistryHttpsUrlSchema.optional(),
  icon: acpRegistryHttpsUrlSchema.optional(),
  distribution: acpRegistryDistributionSchema,
});
export type AcpRegistryAgent = z.infer<typeof acpRegistryAgentSchema>;

export const acpRegistryDocumentSchema = z
  .object({
    version: z.string().trim().min(1).max(64),
    agents: z.array(acpRegistryAgentSchema).max(512),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    for (const [index, agent] of value.agents.entries()) {
      const key = agent.id.toLowerCase();
      if (seen.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["agents", index, "id"],
          message: `Duplicate ACP Registry agent ID "${agent.id}"`,
        });
      } else {
        seen.add(key);
      }
    }
  });
export type AcpRegistryDocument = z.infer<typeof acpRegistryDocumentSchema>;

export const acpRegistryInstallConfirmationSchema = z
  .object({
    sourceUrl: acpRegistryHttpsUrlSchema,
    agentId: acpRegistryAgentIdSchema,
    version: acpRegistryVersionSchema,
    distributionKind: acpRegistryDistributionKindSchema,
    platform: acpRegistryPlatformSchema.optional(),
    targetSpec: z.string().min(1).max(2048),
    command: z.string().min(1).max(1024),
    args: acpRegistryArgsSchema,
    env: acpRegistryRawEnvSchema.optional(),
    sha256: acpRegistrySha256Schema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    rejectExplicitUndefined(["platform", "args", "env", "sha256"])(value, ctx);
    if (value.distributionKind === "binary" && value.platform === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["platform"],
        message: "Binary install confirmation must specify a platform",
      });
    }
  });
export type AcpRegistryInstallConfirmation = z.infer<typeof acpRegistryInstallConfirmationSchema>;

/** Forward-compatible persisted installation record (`installed.json`). */
export const acpRegistryInstalledRecordSchema = z
  .object({
    schemaVersion: z.literal(1),
    sourceUrl: acpRegistryHttpsUrlSchema,
    agentId: acpRegistryAgentIdSchema,
    harnessId: customAcpHarnessIdSchema,
    name: z.string().trim().min(1).max(128),
    version: acpRegistryVersionSchema,
    distributionKind: acpRegistryDistributionKindSchema,
    platform: acpRegistryPlatformSchema.optional(),
    targetSpec: z.string().min(1).max(2048),
    installPath: z.string().min(1).max(2048),
    command: z.string().min(1).max(1024),
    sha256: acpRegistrySha256Schema.optional(),
    installedAt: z.string().min(1).max(64),
  })
  .superRefine(rejectExplicitUndefined(["platform", "sha256"]));
export type AcpRegistryInstalledRecord = z.infer<typeof acpRegistryInstalledRecordSchema>;

export function findUnsafeAcpRegistryEnvKeys(
  env: Readonly<Record<string, string>> | undefined,
): string[] {
  if (!env) return [];
  const unsafe: string[] = [];
  for (const key of Object.keys(env)) {
    if (!CUSTOM_ACP_ENV_KEY_PATTERN.test(key) || isForbiddenCustomAcpEnvKey(key)) {
      unsafe.push(key);
    }
  }
  return unsafe;
}

/** Deterministic browser-safe 64-bit hash (12 hex chars) used only when ID normalization is lossy. */
function shortStableHash(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x050c5d1f;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193) ^ (h1 >>> 13);
  }
  const part1 = (h1 >>> 0).toString(16).padStart(8, "0");
  const part2 = ((h2 >>> 0) & 0xffff).toString(16).padStart(4, "0");
  return `${part1}${part2}`;
}

/**
 * Map an official ACP Registry agent ID to a validated `acp.<normalizedId>` Harness ID.
 * Simple canonical IDs (e.g. `gemini`, `claude-acp`) map directly without suffixing; IDs that
 * undergo lossy separator folding or trimming receive a deterministic hash suffix to prevent collisions.
 */
export function registryHarnessIdFor(agentId: string): CustomAcpHarnessId {
  const parsedId = acpRegistryAgentIdSchema.parse(agentId);
  const lower = parsedId.toLowerCase();
  const normalized = lower
    .replace(/[._-]+/gu, (match) => match[0] ?? "-")
    .replace(/^[._-]+|[._-]+$/gu, "");
  const direct = `${CUSTOM_ACP_ID_PREFIX}${normalized}`;
  if (normalized === lower && customAcpHarnessIdSchema.safeParse(direct).success) {
    return customAcpHarnessIdSchema.parse(direct);
  }
  const suffix = shortStableHash(lower);
  const maxBaseLength = 128 - CUSTOM_ACP_ID_PREFIX.length - 1 - suffix.length;
  const base = normalized.slice(0, maxBaseLength).replace(/[._-]+$/gu, "") || "agent";
  return customAcpHarnessIdSchema.parse(`${CUSTOM_ACP_ID_PREFIX}${base}-${suffix}`);
}

export const ACP_REGISTRY_LIST_METHOD = "codexhost/acp-registry/list" as const;
export const ACP_REGISTRY_INSTALL_START_METHOD = "codexhost/acp-registry/install/start" as const;
export const ACP_REGISTRY_INSTALL_STATUS_METHOD = "codexhost/acp-registry/install/status" as const;
export const ACP_REGISTRY_UNINSTALL_METHOD = "codexhost/acp-registry/uninstall" as const;
export const CUSTOM_ACP_AGENTS_LIST_METHOD = "codexhost/acp-agents/list" as const;
export const CUSTOM_ACP_AGENTS_UPSERT_METHOD = "codexhost/acp-agents/upsert" as const;
export const CUSTOM_ACP_AGENTS_REMOVE_METHOD = "codexhost/acp-agents/remove" as const;

export const ACP_REGISTRY_RPC_METHODS = Object.freeze([
  ACP_REGISTRY_LIST_METHOD,
  ACP_REGISTRY_INSTALL_START_METHOD,
  ACP_REGISTRY_INSTALL_STATUS_METHOD,
  ACP_REGISTRY_UNINSTALL_METHOD,
  CUSTOM_ACP_AGENTS_LIST_METHOD,
  CUSTOM_ACP_AGENTS_UPSERT_METHOD,
  CUSTOM_ACP_AGENTS_REMOVE_METHOD,
] as const);

export type AcpRegistryRpcMethod = (typeof ACP_REGISTRY_RPC_METHODS)[number];

export function isAcpRegistryRpcMethod(method: string): method is AcpRegistryRpcMethod {
  return (ACP_REGISTRY_RPC_METHODS as readonly string[]).includes(method);
}

export const acpRegistryBlockedReasonSchema = z.enum([
  "missingSha256",
  "forbiddenEnv",
  "unsupportedPlatform",
  "unsupportedArchive",
]);
export type AcpRegistryBlockedReasonCode = z.infer<typeof acpRegistryBlockedReasonSchema>;

export const acpRegistryListParamsSchema = z
  .object({
    refresh: z.boolean().optional(),
  })
  .strict()
  .superRefine(rejectExplicitUndefined(["refresh"]));
export type AcpRegistryListParams = z.infer<typeof acpRegistryListParamsSchema>;

export const acpRegistryAgentResolutionSchema = z
  .object({
    supported: z.boolean(),
    kind: acpRegistryDistributionKindSchema.optional(),
    platform: acpRegistryPlatformSchema.optional(),
    targetSpec: z.string().min(1).max(2048).optional(),
    command: z.string().min(1).max(1024).optional(),
    canAutoInstall: z.boolean(),
    blockedReason: acpRegistryBlockedReasonSchema.optional(),
    confirmation: acpRegistryInstallConfirmationSchema.optional(),
  })
  .strict()
  .superRefine(
    rejectExplicitUndefined([
      "kind",
      "platform",
      "targetSpec",
      "command",
      "blockedReason",
      "confirmation",
    ]),
  );
export type AcpRegistryAgentResolution = z.infer<typeof acpRegistryAgentResolutionSchema>;

export const acpRegistryAgentSummarySchema = z
  .object({
    id: acpRegistryAgentIdSchema,
    harnessId: customAcpHarnessIdSchema,
    name: z.string().trim().min(1).max(128),
    version: acpRegistryVersionSchema,
    description: z.string().max(4096).optional(),
    website: acpRegistryHttpsUrlSchema.optional(),
    repository: acpRegistryHttpsUrlSchema.optional(),
    icon: acpRegistryHttpsUrlSchema.optional(),
    installedVersion: acpRegistryVersionSchema.optional(),
    updateAvailable: z.boolean(),
    resolution: acpRegistryAgentResolutionSchema,
  })
  .strict()
  .superRefine(
    rejectExplicitUndefined(["description", "website", "repository", "icon", "installedVersion"]),
  );
export type AcpRegistryAgentSummary = z.infer<typeof acpRegistryAgentSummarySchema>;

export const acpRegistryListResultSchema = z
  .object({
    writable: z.boolean(),
    sourceUrl: acpRegistryHttpsUrlSchema,
    fetchedAt: z.string().min(1).max(64).optional(),
    agents: z.array(acpRegistryAgentSummarySchema),
  })
  .strict()
  .superRefine(rejectExplicitUndefined(["fetchedAt"]));
export type AcpRegistryListResult = z.infer<typeof acpRegistryListResultSchema>;

export const acpRegistryInstallStartParamsSchema = z
  .object({
    agentId: acpRegistryAgentIdSchema,
    confirmation: acpRegistryInstallConfirmationSchema,
  })
  .strict();
export type AcpRegistryInstallStartParams = z.infer<typeof acpRegistryInstallStartParamsSchema>;

export const acpRegistryInstallStatusParamsSchema = z
  .object({
    taskId: z.string().uuid(),
  })
  .strict();
export type AcpRegistryInstallStatusParams = z.infer<typeof acpRegistryInstallStatusParamsSchema>;

export const acpRegistryInstallTaskResultSchema = z
  .object({
    harnessId: customAcpHarnessIdSchema,
    record: acpRegistryInstalledRecordSchema,
    agent: customAcpAgentConfigSchema,
    restartRequired: z.boolean(),
  })
  .strict();
export type AcpRegistryInstallTaskResult = z.infer<typeof acpRegistryInstallTaskResultSchema>;

export const acpRegistryInstallTaskSchema = z.discriminatedUnion("status", [
  z.object({ taskId: z.string().uuid(), status: z.literal("running") }).strict(),
  z
    .object({
      taskId: z.string().uuid(),
      status: z.literal("succeeded"),
      result: acpRegistryInstallTaskResultSchema,
    })
    .strict(),
  z
    .object({
      taskId: z.string().uuid(),
      status: z.literal("failed"),
      error: z.object({ code: z.number().int(), message: z.string().min(1).max(2048) }).strict(),
    })
    .strict(),
]);
export type AcpRegistryInstallTask = z.infer<typeof acpRegistryInstallTaskSchema>;

export const acpRegistryUninstallParamsSchema = z
  .object({
    agentId: acpRegistryAgentIdSchema,
  })
  .strict();
export type AcpRegistryUninstallParams = z.infer<typeof acpRegistryUninstallParamsSchema>;

export const acpRegistryUninstallResultSchema = z
  .object({
    harnessId: customAcpHarnessIdSchema,
    removedConfig: z.boolean(),
    removedFiles: z.boolean(),
    restartRequired: z.boolean(),
  })
  .strict();
export type AcpRegistryUninstallResult = z.infer<typeof acpRegistryUninstallResultSchema>;

export const customAcpAgentsListParamsSchema = z.object({}).strict();
export type CustomAcpAgentsListParams = z.infer<typeof customAcpAgentsListParamsSchema>;

export const customAcpAgentsListResultSchema = z
  .object({
    writable: z.boolean(),
    agents: z.array(customAcpAgentConfigSchema),
  })
  .strict();
export type CustomAcpAgentsListResult = z.infer<typeof customAcpAgentsListResultSchema>;

export const customAcpAgentsUpsertParamsSchema = z
  .object({
    agent: customAcpAgentConfigSchema,
    mode: z.enum(["create", "update"]).optional(),
  })
  .strict()
  .superRefine(rejectExplicitUndefined(["mode"]));
export type CustomAcpAgentsUpsertParams = z.infer<typeof customAcpAgentsUpsertParamsSchema>;

export const customAcpAgentsUpsertResultSchema = z
  .object({
    agent: customAcpAgentConfigSchema,
    restartRequired: z.boolean(),
  })
  .strict();
export type CustomAcpAgentsUpsertResult = z.infer<typeof customAcpAgentsUpsertResultSchema>;

export const customAcpAgentsRemoveParamsSchema = z
  .object({
    id: customAcpHarnessIdSchema,
  })
  .strict();
export type CustomAcpAgentsRemoveParams = z.infer<typeof customAcpAgentsRemoveParamsSchema>;

export const customAcpAgentsRemoveResultSchema = z
  .object({
    removed: z.boolean(),
    restartRequired: z.boolean(),
  })
  .strict();
export type CustomAcpAgentsRemoveResult = z.infer<typeof customAcpAgentsRemoveResultSchema>;
