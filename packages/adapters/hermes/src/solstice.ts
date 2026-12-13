import { execFile } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { commandInvocation } from "@codexhost/harness-discovery";

import { HermesExecutableError, resolveHermesExecutable } from "./command.js";
import { inventoryPythonCandidates, venvPythonFromShim } from "./hermes-inventory.js";
import { nativeHermesPythonCommand } from "./hermes-runtime.js";
import { getHermesInstallProgress } from "./installation.js";

export type HermesSolsticePhase =
  | "hermes-not-installed"
  | "hermes-upgrade-required"
  | "plugin-not-installed"
  | "login-required"
  | "ready"
  | "unavailable";

export interface HermesSolsticeModel {
  id: string;
  label: string;
}

export interface HermesSolsticeActiveLogin {
  state: "starting" | "waiting" | "succeeded" | "failed";
  authUrl?: string;
  canSubmitCallback?: boolean;
  error?: string;
}

export interface HermesSolsticeInstallProgress {
  action: "install" | "update";
  stage?: "checking" | "cloning" | "installing" | "finalizing";
}

/** Read-only status and setup progress for Hermes's official Google AI Ultra Gemini quota plugin. */
export interface HermesSolsticeStatus {
  phase: HermesSolsticePhase;
  hermesVersion?: string;
  pluginInstalled: boolean;
  pluginVersion?: string;
  authenticated: boolean;
  accountLabel?: string;
  models: HermesSolsticeModel[];
  activeInstallation?: "install" | "update";
  installProgress?: HermesSolsticeInstallProgress;
  activeLogin?: HermesSolsticeActiveLogin;
  authUrl?: string;
  error?: string;
}

const execFileAsync = promisify(execFile);

export const HERMES_GOOGLE_PLUGIN_ID = "google";
export const HERMES_GOOGLE_PROVIDER_ID = "google-ai-ultra";
const PROBE_TIMEOUT_MS = 15_000;

const KNOWN_GOOGLE_ULTRA_MODELS: readonly HermesSolsticeModel[] = Object.freeze([
  { id: "google-ai-ultra:gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
  { id: "google-ai-ultra:gemini-4-neon", label: "Gemini 4 Neon" },
  { id: "google-ai-ultra:gemini-4-carbon", label: "Gemini 4 Carbon" },
  { id: "google-ai-ultra:gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite" },
  { id: "google-ai-ultra:gemini-flash-lite-latest", label: "Gemini Flash-Lite (Latest)" },
]);

const GOOGLE_ULTRA_PROBE_SCRIPT = `
import json, os, pathlib
result = {
    "hermesVersion": None,
    "pluginInstalled": False,
    "pluginVersion": None,
    "authenticated": False,
    "accountLabel": None,
    "models": [],
}

for mod_name, attr in (("hermes_constants", "VERSION"), ("hermes_cli", "__version__")):
    try:
        mod = __import__(mod_name, fromlist=[attr])
        val = getattr(mod, attr, None)
        if isinstance(val, str) and val.strip() and val.strip() != "0.0.0":
            result["hermesVersion"] = val.strip()
            break
    except Exception:
        pass
if not result["hermesVersion"]:
    try:
        import importlib.metadata
        v = importlib.metadata.version("hermes-agent")
        if v and v != "0.0.0":
            result["hermesVersion"] = v
    except Exception:
        pass

hermes_home = pathlib.Path(os.environ.get("HERMES_HOME") or (pathlib.Path.home() / ".hermes"))
plugin_yaml = hermes_home / "plugins" / "google" / "plugin.yaml"
if plugin_yaml.is_file():
    result["pluginInstalled"] = True
    try:
        for line in plugin_yaml.read_text(encoding="utf-8", errors="ignore").splitlines():
            stripped = line.strip()
            if stripped.startswith("version:"):
                ver = stripped.split(":", 1)[1].strip().strip('"').strip("'")
                if ver:
                    result["pluginVersion"] = ver
                break
    except Exception:
        pass

try:
    from providers import get_provider_profile
    prof = get_provider_profile("google-ai-ultra")
    if prof is not None:
        result["pluginInstalled"] = True
        status_fn = getattr(prof, "auth_status", None)
        if callable(status_fn):
            st = status_fn()
            if isinstance(st, dict) and st.get("logged_in") is True:
                result["authenticated"] = True
                lbl = st.get("email") or st.get("account_email") or st.get("source_label")
                if isinstance(lbl, str) and lbl.strip():
                    result["accountLabel"] = lbl.strip()
        display_names = {}
        try:
            import sys
            mod = sys.modules.get(prof.__class__.__module__)
            if mod is not None:
                display_names = getattr(mod, "MODEL_DISPLAY_NAMES", {}) or {}
        except Exception:
            pass
        fallback = getattr(prof, "fallback_models", None) or ()
        for mid in fallback:
            s = str(mid).strip()
            if s:
                label = str(display_names.get(s) or s)
                result["models"].append({"id": "google-ai-ultra:" + s, "label": label})
except Exception:
    pass

if not result["authenticated"]:
    try:
        from hermes_cli.inventory import build_models_payload, load_picker_context
        context = load_picker_context()
        payload = build_models_payload(
            context,
            explicit_only=True,
            include_unconfigured=False,
            picker_hints=False,
            canonical_order=True,
            pricing=False,
            capabilities=False,
            refresh=False,
            probe_custom_providers=False,
            probe_current_custom_provider=False,
            max_models=64,
        )
        for row in payload.get("providers") or []:
            slug = str(row.get("slug") or "").strip().lower()
            if slug == "google-ai-ultra":
                result["pluginInstalled"] = True
                if row.get("authenticated") is not False and row.get("available") is not False:
                    result["authenticated"] = True
                if not result["models"]:
                    for entry in row.get("models") or []:
                        mid = (
                            str(entry.get("id") or entry.get("model") or entry.get("name") or "").strip()
                            if isinstance(entry, dict)
                            else str(entry).strip()
                        )
                        if mid:
                            result["models"].append({"id": "google-ai-ultra:" + mid, "label": mid})
    except Exception:
        pass

print("codexhost_google_ultra=" + json.dumps(result))
`;

/** Official `google` plugin (Google AI Ultra) requires Hermes Agent >= 0.23.6 (including 1.0.0+). */
export function isHermesVersionSupportedForGoogleUltra(
  version: string | undefined,
): boolean | null {
  if (!version) return null;
  const trimmed = version.trim();
  if (!trimmed || trimmed === "0.0.0") return null;
  const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?/u.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3] ?? 0);
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) return null;
  if (major > 0) return true;
  if (minor > 23) return true;
  return minor === 23 && patch >= 6;
}

export function hermesHomeDirectory(environment: NodeJS.ProcessEnv): string {
  const configured = environment.HERMES_HOME?.trim();
  if (configured) return path.resolve(configured);
  const home = environment.HOME || environment.USERPROFILE || os.homedir();
  return path.join(home, ".hermes");
}

interface DiskGoogleSnapshot {
  pluginInstalled: boolean;
  pluginVersion?: string;
}

export async function readDiskGooglePluginSnapshot(
  environment: NodeJS.ProcessEnv,
): Promise<DiskGoogleSnapshot> {
  const home = hermesHomeDirectory(environment);
  try {
    const yaml = await readFile(path.join(home, "plugins", "google", "plugin.yaml"), "utf8");
    const match = /^\s*version:\s*["']?([^"'\r\n#]+)["']?/m.exec(yaml);
    const pluginVersion = match?.[1]?.trim()?.slice(0, 64);
    return {
      pluginInstalled: true,
      ...(pluginVersion ? { pluginVersion } : {}),
    };
  } catch {
    return { pluginInstalled: false };
  }
}

interface ProbePayload {
  hermesVersion?: string | null;
  pluginInstalled?: boolean;
  pluginVersion?: string | null;
  authenticated?: boolean;
  accountLabel?: string | null;
  models?: Array<{ id?: string; label?: string }>;
}

async function runGoogleUltraPythonProbe(
  hermesExecutable: string,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Promise<ProbePayload | null> {
  const nativeCmd = await nativeHermesPythonCommand(
    hermesExecutable,
    GOOGLE_ULTRA_PROBE_SCRIPT,
    environment,
    PROBE_TIMEOUT_MS,
    platform,
  ).catch(() => null);

  let command: string | null = nativeCmd?.command ?? null;
  const args: string[] = nativeCmd?.arguments ?? ["-I", "-c", GOOGLE_ULTRA_PROBE_SCRIPT];

  if (!command) {
    const candidates = [
      (await venvPythonFromShim(hermesExecutable, platform)) ?? "",
      ...inventoryPythonCandidates(hermesExecutable, platform),
    ].filter((c, i, all) => c.length > 0 && all.indexOf(c) === i);
    for (const candidate of candidates) {
      try {
        await access(candidate);
        command = candidate;
        break;
      } catch {
        // Try next candidate.
      }
    }
  }
  if (!command) return null;

  try {
    const { stdout } = await execFileAsync(command, args, {
      cwd: path.dirname(command),
      env: environment,
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
      windowsHide: true,
    });
    const line = stdout
      .split(/\r?\n/u)
      .find((entry) => entry.startsWith("codexhost_google_ultra="));
    if (!line) return null;
    return JSON.parse(line.slice("codexhost_google_ultra=".length)) as ProbePayload;
  } catch {
    return null;
  }
}

async function readHermesCliVersion(
  hermesExecutable: string,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  const invocation = commandInvocation(hermesExecutable, ["--version"], environment, platform);
  try {
    const { stdout, stderr } = await execFileAsync(invocation.command, invocation.arguments, {
      env: environment,
      timeout: 10_000,
      maxBuffer: 64 * 1024,
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });
    const text = `${stdout}\n${stderr}`;
    const match = /Hermes Agent v?([\w.+?-]{1,96})(?:\s|$)/im.exec(text);
    const v = match?.[1]?.trim();
    return v && v !== "0.0.0" ? v : undefined;
  } catch {
    return undefined;
  }
}

function normalizeModels(
  raw: Array<{ id?: string; label?: string }> | undefined,
  includeFallback: boolean,
): HermesSolsticeModel[] {
  const seen = new Set<string>();
  const models: HermesSolsticeModel[] = [];
  for (const item of raw ?? []) {
    const id = typeof item?.id === "string" ? item.id.trim() : "";
    const label = typeof item?.label === "string" ? item.label.trim() : "";
    if (!id || !label || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, label });
  }
  if (models.length > 0) return models;
  return includeFallback ? [...KNOWN_GOOGLE_ULTRA_MODELS] : [];
}

export function deriveGoogleUltraPhase(input: {
  hermesInstalled: boolean;
  hermesVersion?: string;
  pluginInstalled: boolean;
  authenticated: boolean;
}): HermesSolsticeStatus["phase"] {
  if (!input.hermesInstalled) return "hermes-not-installed";
  const supported = isHermesVersionSupportedForGoogleUltra(input.hermesVersion);
  if (supported === false && !input.pluginInstalled) return "hermes-upgrade-required";
  if (input.authenticated) return "ready";
  if (!input.pluginInstalled) return "plugin-not-installed";
  return "login-required";
}

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*[A-Za-z]/gu, "");
}

export function extractAuthHintsFromOutput(text: string): {
  authUrl?: string;
  redirectUri?: string;
} {
  const clean = stripAnsi(text);
  const urlMatches = [...clean.matchAll(/https:\/\/[^\s"'<>)\]]+/gu)];
  let authUrl: string | undefined;
  for (const match of urlMatches) {
    try {
      const candidate = new URL(match[0].replace(/[.,;]+$/u, "")).toString();
      authUrl = candidate;
      if (/accounts\.google|oauth|authorize/iu.test(candidate)) break;
    } catch {
      // Ignore malformed URL fragment.
    }
  }
  let redirectUri: string | undefined;
  if (authUrl) {
    try {
      const parsed = new URL(authUrl);
      const rawRedirect = parsed.searchParams.get("redirect_uri");
      if (rawRedirect) {
        const redirect = new URL(rawRedirect);
        if (
          redirect.protocol === "http:" &&
          (redirect.hostname === "127.0.0.1" || redirect.hostname === "localhost")
        ) {
          redirectUri = redirect.toString();
        }
      }
    } catch {
      // Ignore malformed redirect_uri.
    }
  }
  return {
    ...(authUrl ? { authUrl } : {}),
    ...(redirectUri ? { redirectUri } : {}),
  };
}

export function validateLoopbackCallbackUrl(
  callbackUrl: string,
  expectedRedirectUri: string,
): URL | null {
  let submitted: URL;
  let expected: URL;
  try {
    submitted = new URL(callbackUrl.trim());
    expected = new URL(expectedRedirectUri);
  } catch {
    return null;
  }
  if (submitted.protocol !== "http:") return null;
  if (submitted.hostname !== "127.0.0.1" && submitted.hostname !== "localhost") return null;
  if (submitted.port !== expected.port) return null;
  if (submitted.pathname !== expected.pathname) return null;
  submitted.hostname = "127.0.0.1";
  return submitted;
}

export interface HermesSolsticeOptions {
  command?: string;
  environment?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  onMutated?: () => void;
}

export async function inspectHermesSolsticeStatus(
  options: HermesSolsticeOptions = {},
): Promise<HermesSolsticeStatus> {
  const environment = { ...process.env, ...options.environment };
  const platform = options.platform ?? process.platform;

  const installProgress = getHermesInstallProgress();
  let executable: string;
  try {
    executable = resolveHermesExecutable({
      ...(options.command ? { command: options.command } : {}),
      environment,
      platform,
    });
  } catch (error) {
    if (error instanceof HermesExecutableError) {
      return {
        phase: "hermes-not-installed",
        pluginInstalled: false,
        authenticated: false,
        models: [],
        ...(installProgress ? { activeInstallation: installProgress.action, installProgress } : {}),
      };
    }
    throw error;
  }

  const [disk, probe] = await Promise.all([
    readDiskGooglePluginSnapshot(environment),
    runGoogleUltraPythonProbe(executable, environment, platform),
  ]);

  const rawProbeVersion =
    typeof probe?.hermesVersion === "string" && probe.hermesVersion.trim() !== "0.0.0"
      ? probe.hermesVersion.trim()
      : undefined;
  const hermesVersion =
    rawProbeVersion || (await readHermesCliVersion(executable, environment, platform));
  const pluginInstalled = Boolean(probe?.pluginInstalled || disk.pluginInstalled);
  const pluginVersion =
    (typeof probe?.pluginVersion === "string" && probe.pluginVersion.trim()) || disk.pluginVersion;
  const authenticated = Boolean(probe?.authenticated);
  const accountLabel =
    typeof probe?.accountLabel === "string" && probe.accountLabel.trim()
      ? probe.accountLabel.trim()
      : undefined;
  const models = normalizeModels(probe?.models, authenticated || pluginInstalled);
  const hermesRunnable = Boolean(probe || hermesVersion);

  const phase = deriveGoogleUltraPhase({
    hermesInstalled: hermesRunnable,
    ...(hermesVersion ? { hermesVersion } : {}),
    pluginInstalled,
    authenticated,
  });

  return {
    phase,
    ...(hermesVersion ? { hermesVersion } : {}),
    pluginInstalled,
    ...(pluginVersion ? { pluginVersion } : {}),
    authenticated,
    ...(accountLabel ? { accountLabel } : {}),
    models,
    ...(installProgress ? { activeInstallation: installProgress.action, installProgress } : {}),
  };
}
