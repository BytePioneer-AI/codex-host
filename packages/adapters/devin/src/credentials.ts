import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { parse } from "smol-toml";

export interface DevinCredentials {
  apiKey: string;
  /** `environment` keys override the stored `devin auth login`. */
  source: "environment" | "file";
  /** `api_server_url` from credentials.toml; absent for environment keys. */
  apiServerUrl?: string;
}

/** Devin's data directory: `%APPDATA%\devin` on Windows, `${XDG_DATA_HOME:-~/.local/share}/devin` elsewhere. */
export function devinDataDirectory(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    const appData =
      environment.APPDATA?.trim() ||
      path.join(environment.USERPROFILE?.trim() || os.homedir(), "AppData", "Roaming");
    return path.join(appData, "devin");
  }
  // The XDG spec ignores relative paths.
  const xdg = environment.XDG_DATA_HOME?.trim();
  return path.join(
    xdg && path.isAbsolute(xdg)
      ? xdg
      : path.join(environment.HOME?.trim() || os.homedir(), ".local", "share"),
    "devin",
  );
}

export function devinCredentialsPath(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  return path.join(devinDataDirectory(environment, platform), "credentials.toml");
}

/**
 * Devin 3000.11+ requires an explicit ACP `authenticate` call carrying the
 * user's API key in `_meta.api_key`; the only alternative advertised by the
 * agent is a PKCE browser flow that must never be triggered implicitly.
 * `devin auth login` stores that key in credentials.toml, so the adapter reads
 * it back for Devin's own handshake and for the read-only plan status query
 * against the same `api_server_url` the CLI uses.
 */
export async function devinCredentials(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Promise<DevinCredentials | undefined> {
  const explicit =
    environment.CODEXHOST_DEVIN_API_KEY?.trim() ||
    environment.DEVIN_API_KEY?.trim() ||
    environment.WINDSURF_API_KEY?.trim();
  if (explicit) return { apiKey: explicit, source: "environment" };
  try {
    const file = devinCredentialsPath(environment, platform);
    const parsed = parse(await readFile(file, "utf8"));
    const key = parsed["windsurf_api_key"];
    if (typeof key !== "string" || !key.trim()) return undefined;
    const server = parsed["api_server_url"];
    return {
      apiKey: key.trim(),
      source: "file",
      ...(typeof server === "string" && server.trim() ? { apiServerUrl: server.trim() } : {}),
    };
  } catch {
    return undefined;
  }
}

export async function devinApiKey(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  return (await devinCredentials(environment, platform))?.apiKey;
}
