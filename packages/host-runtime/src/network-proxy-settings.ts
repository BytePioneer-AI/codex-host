import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  NETWORK_PROXY_SET_METHOD,
  networkProxyGetParamsSchema,
  networkProxySetParamsSchema,
  type NetworkProxySetParams,
  type NetworkProxySettings,
} from "@codexhost/shared-contracts";

import { codexhostDataDirectory } from "./external-clients.js";

/** Read by the native Launcher (`crates/platform/src/app_proxy.rs`) when it starts a service. */
const SETTINGS_FILE = "network-proxy-v1.json";
/** Set by the Launcher on processes whose proxy variables came from the saved settings. */
const APPLIED_URL_ENV = "CODEXHOST_APP_PROXY_URL";
const APPLIED_BYPASS_ENV = "CODEXHOST_APP_PROXY_BYPASS_LIST";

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
): Promise<NetworkProxySettings> {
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
  };
}
