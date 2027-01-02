import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  NETWORK_PROXY_SET_METHOD,
  networkProxyGetParamsSchema,
  networkProxySetParamsSchema,
  type NetworkProxyEffectiveSource,
  type NetworkProxySetParams,
  type NetworkProxySettings,
} from "@codexhost/shared-contracts";

import { codexhostDataDirectory } from "./external-clients.js";

/** Read by the native Launcher (`crates/platform/src/app_proxy.rs`) when it starts a service. */
const SETTINGS_FILE = "network-proxy-v1.json";
/** Set by the Launcher on processes whose proxy variables came from the saved settings. */
const APPLIED_URL_ENV = "CODEXHOST_APP_PROXY_URL";
const APPLIED_BYPASS_ENV = "CODEXHOST_APP_PROXY_BYPASS_LIST";
/** Set by the Launcher on non-Windows processes for system-proxy fallbacks (SHA-256 digests). */
const SYSTEM_FALLBACKS_ENV = "CODEXHOST_SYSTEM_PROXY_FALLBACKS";

const PROXY_ENV_CANDIDATES = [
  ["https_proxy", "HTTPS_PROXY", "HTTPS_PROXY"],
  ["http_proxy", "HTTP_PROXY", "HTTP_PROXY"],
  ["all_proxy", "ALL_PROXY", "ALL_PROXY"],
] as const;

/** Strips userinfo, path, query, and fragment so proxy credentials never leave the Host. */
function redactProxyUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = URL.parse(trimmed);
  if (parsed?.hostname) {
    const explicitPort = trimmed
      .replace(/^[a-z][a-z\d+.-]*:\/\//iu, "")
      .split(/[/?#\\]/u, 1)[0]
      ?.replace(/^.*@/u, "")
      .match(/:(\d+)$/u)?.[1];
    const port = parsed.port || explicitPort;
    return `${parsed.protocol}//${parsed.hostname}${port ? `:${port}` : ""}`;
  }
  const match = trimmed.match(/^([a-z][a-z\d+.-]*:\/\/)?(.*)$/iu);
  const scheme = match?.[1]?.toLowerCase() ?? "";
  const authority = (match?.[2] ?? trimmed).split(/[/?#\\]/u, 1)[0] ?? "";
  const host = authority.includes("@")
    ? authority.slice(authority.lastIndexOf("@") + 1)
    : authority;
  return host ? `${scheme}${host}` : null;
}

function isSystemFallback(
  environment: NodeJS.ProcessEnv,
  canonical: (typeof PROXY_ENV_CANDIDATES)[number][2],
  rawValue: string,
): boolean {
  const digest = createHash("sha256").update(rawValue).digest("hex");
  if (environment[`CODEXHOST_SYSTEM_${canonical}`] === digest) return true;
  const fallbacks = environment[SYSTEM_FALLBACKS_ENV];
  if (!fallbacks) return false;
  return fallbacks.split(",").includes(`${canonical}=${digest}`);
}

export function resolveEffectiveProxy(environment: NodeJS.ProcessEnv): {
  effectiveProxySource: NetworkProxyEffectiveSource;
  effectiveProxyUrl: string | null;
} {
  const applied = environment[APPLIED_URL_ENV] || null;
  if (applied) {
    return {
      effectiveProxySource: "app",
      effectiveProxyUrl: redactProxyUrl(applied),
    };
  }
  for (const [lower, upper, canonical] of PROXY_ENV_CANDIDATES) {
    const lowerValue = environment[lower];
    const upperValue = environment[upper];
    const raw = lowerValue?.trim() ? lowerValue : upperValue?.trim() ? upperValue : null;
    if (!raw) continue;
    return {
      effectiveProxySource: isSystemFallback(environment, canonical, raw) ? "system" : "env",
      effectiveProxyUrl: redactProxyUrl(raw),
    };
  }
  return {
    effectiveProxySource: "direct",
    effectiveProxyUrl: null,
  };
}

export class NetworkProxySettingsError extends Error {
  override name = "NetworkProxySettingsError";
}

function settingsPath(environment: NodeJS.ProcessEnv): string {
  return path.join(codexhostDataDirectory(environment), SETTINGS_FILE);
}

/** A missing or damaged file reads as "no proxy", matching what the Launcher applies. */
async function readSaved(environment: NodeJS.ProcessEnv): Promise<NetworkProxySetParams> {
  try {
    const document = JSON.parse(await readFile(settingsPath(environment), "utf8")) as Record<
      string,
      unknown
    >;
    if (document.version === 1) {
      return networkProxySetParamsSchema.parse({
        proxyUrl: document.proxyUrl,
        bypassList: document.bypassList,
      });
    }
  } catch {
    // Fall through to the unset state; saving again replaces the file.
  }
  return { proxyUrl: null, bypassList: [] };
}

async function writeSaved(
  environment: NodeJS.ProcessEnv,
  settings: NetworkProxySetParams,
): Promise<void> {
  const file = settingsPath(environment);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify({ version: 1, ...settings }, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Serves the saved application proxy. Running processes keep the proxy they started with. */
export async function handleNetworkProxyRequest(
  environment: NodeJS.ProcessEnv,
  method: string,
  params: unknown,
): Promise<
  NetworkProxySettings & {
    effectiveProxySource: NetworkProxyEffectiveSource;
    effectiveProxyUrl: string | null;
  }
> {
  if (method === NETWORK_PROXY_SET_METHOD) {
    const parsed = networkProxySetParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw new NetworkProxySettingsError(
        parsed.error.issues[0]?.message ?? "Invalid network proxy settings",
      );
    }
    await writeSaved(environment, parsed.data);
  } else if (!networkProxyGetParamsSchema.safeParse(params ?? {}).success) {
    throw new NetworkProxySettingsError("Invalid network proxy params");
  }
  return {
    ...(await readSaved(environment)),
    appliedProxyUrl: environment[APPLIED_URL_ENV] || null,
    appliedBypassList: environment[APPLIED_BYPASS_ENV]?.split(",").filter(Boolean) ?? [],
    ...resolveEffectiveProxy(environment),
  };
}
