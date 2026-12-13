import { execFile, spawn, type ChildProcess } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import type { HarnessSolsticeCapability } from "@codexhost/harness-adapter";
import { commandInvocation } from "@codexhost/harness-discovery";
import {
  hermesSolsticeStatusSchema,
  type HermesSolsticeActiveLogin,
  type HermesSolsticeModel,
  type HermesSolsticeParams,
  type HermesSolsticeStatus,
} from "@codexhost/shared-contracts";

import { HermesExecutableError, resolveHermesExecutable } from "./command.js";
import { inventoryPythonCandidates, venvPythonFromShim } from "./hermes-inventory.js";
import { nativeHermesPythonCommand } from "./hermes-runtime.js";
import { getHermesInstallProgress } from "./installation.js";

const execFileAsync = promisify(execFile);

export const HERMES_GOOGLE_PLUGIN_ID = "google";
export const HERMES_GOOGLE_PROVIDER_ID = "google-ai-ultra";
const PROBE_TIMEOUT_MS = 15_000;
const INSTALL_TIMEOUT_MS = 120_000;
const LOGOUT_TIMEOUT_MS = 30_000;
const LOGIN_READY_WAIT_MS = 4_500;
const LOGIN_MAX_LIFETIME_MS = 10 * 60_000;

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

function conciseOutputError(text: string, fallback: string): string {
  const clean = stripAnsi(text).trim();
  if (clean) {
    const lines = clean
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("hermes: source-update"));
    const tail = lines.slice(-3).join(" ").slice(0, 600);
    if (tail) return tail;
  }
  return fallback;
}

function conciseCliError(error: unknown, fallback: string): string {
  const err = error as { stderr?: unknown; stdout?: unknown; message?: unknown } | null;
  const stderr = typeof err?.stderr === "string" ? err.stderr.trim() : "";
  const stdout = typeof err?.stdout === "string" ? err.stdout.trim() : "";
  const combined = stderr || stdout;
  if (combined) return conciseOutputError(combined, fallback);
  if (error instanceof Error && error.message) return error.message.slice(0, 600);
  return fallback;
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
      return hermesSolsticeStatusSchema.parse({
        phase: "hermes-not-installed",
        pluginInstalled: false,
        authenticated: false,
        models: [],
        ...(installProgress ? { activeInstallation: installProgress.action, installProgress } : {}),
      });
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

  return hermesSolsticeStatusSchema.parse({
    phase,
    ...(hermesVersion ? { hermesVersion } : {}),
    pluginInstalled,
    ...(pluginVersion ? { pluginVersion } : {}),
    authenticated,
    ...(accountLabel ? { accountLabel } : {}),
    models,
    ...(installProgress ? { activeInstallation: installProgress.action, installProgress } : {}),
  });
}

async function runHermesCli(
  args: string[],
  timeoutMs: number,
  options: HermesSolsticeOptions,
): Promise<{ stdout: string; stderr: string }> {
  const environment = { ...process.env, ...options.environment };
  const platform = options.platform ?? process.platform;
  const executable = resolveHermesExecutable({
    ...(options.command ? { command: options.command } : {}),
    environment,
    platform,
  });
  const invocation = commandInvocation(executable, args, environment, platform);
  return execFileAsync(invocation.command, invocation.arguments, {
    env: environment,
    timeout: timeoutMs,
    maxBuffer: 512 * 1024,
    windowsHide: true,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
  });
}

interface ActiveLoginProcess {
  child: ChildProcess;
  state: HermesSolsticeActiveLogin["state"];
  authUrl?: string;
  redirectUri?: string;
  error?: string;
  output: string;
  timer: ReturnType<typeof setTimeout>;
  readyResolve?: () => void;
}

export function createHermesSolsticeCapability(
  options: HermesSolsticeOptions = {},
): HarnessSolsticeCapability & { dispose(): void } {
  let active: ActiveLoginProcess | null = null;

  const stopActive = (): void => {
    if (!active) return;
    clearTimeout(active.timer);
    if (!active.child.killed && active.child.exitCode === null) {
      active.child.kill("SIGTERM");
    }
    active.readyResolve?.();
    active = null;
  };

  const activeLoginSnapshot = (): HermesSolsticeActiveLogin | undefined => {
    if (!active) return undefined;
    return {
      state: active.state,
      ...(active.authUrl ? { authUrl: active.authUrl } : {}),
      ...(active.redirectUri ? { canSubmitCallback: true } : {}),
      ...(active.error ? { error: active.error } : {}),
    };
  };

  const startLogin = async (): Promise<HermesSolsticeStatus> => {
    stopActive();
    const environment = { ...process.env, ...options.environment, PYTHONUNBUFFERED: "1" };
    const platform = options.platform ?? process.platform;
    const executable = resolveHermesExecutable({
      ...(options.command ? { command: options.command } : {}),
      environment,
      platform,
    });
    const invocation = commandInvocation(
      executable,
      ["auth", "add", HERMES_GOOGLE_PROVIDER_ID],
      environment,
      platform,
    );
    const child = spawn(invocation.command, invocation.arguments, {
      env: environment,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });

    let readyResolve: (() => void) | undefined;
    const readyPromise = new Promise<void>((resolve) => {
      readyResolve = resolve;
    });

    const session: ActiveLoginProcess = {
      child,
      state: "starting",
      output: "",
      timer: setTimeout(() => {
        if (active === session) {
          session.state = "failed";
          session.error = "Google AI Ultra sign-in timed out";
          child.kill("SIGTERM");
        }
      }, LOGIN_MAX_LIFETIME_MS),
      ...(readyResolve ? { readyResolve } : {}),
    };
    active = session;

    const handleChunk = (chunk: Buffer): void => {
      session.output += chunk.toString("utf8");
      if (session.output.length > 32_768) {
        session.output = session.output.slice(-32_768);
      }
      const hints = extractAuthHintsFromOutput(session.output);
      if (hints.authUrl) session.authUrl = hints.authUrl;
      if (hints.redirectUri) session.redirectUri = hints.redirectUri;
      if (session.state === "starting" && session.authUrl) {
        session.state = "waiting";
        session.readyResolve?.();
      }
    };

    child.stdout?.on("data", handleChunk);
    child.stderr?.on("data", handleChunk);
    child.on("error", (error) => {
      clearTimeout(session.timer);
      session.state = "failed";
      session.error = error.message || "Failed to start Google AI Ultra sign-in";
      session.readyResolve?.();
    });
    child.on("close", (code) => {
      clearTimeout(session.timer);
      if (code === 0) {
        session.state = "succeeded";
        options.onMutated?.();
      } else if (session.state !== "failed") {
        session.state = "failed";
        session.error = conciseOutputError(
          session.output,
          `Google AI Ultra sign-in did not complete (exit ${String(code)})`,
        );
      }
      session.readyResolve?.();
    });

    const waitTimer = setTimeout(() => session.readyResolve?.(), LOGIN_READY_WAIT_MS);
    await readyPromise;
    clearTimeout(waitTimer);

    const status = await inspectHermesSolsticeStatus(options);
    const loginSnap = activeLoginSnapshot();
    if (loginSnap?.state === "succeeded" && status.authenticated) {
      active = null;
      return status;
    }
    return hermesSolsticeStatusSchema.parse({
      ...status,
      ...(loginSnap ? { activeLogin: loginSnap } : {}),
      ...(loginSnap?.authUrl ? { authUrl: loginSnap.authUrl } : {}),
      ...(loginSnap?.error ? { error: loginSnap.error } : {}),
    });
  };

  return Object.freeze({
    dispose: stopActive,
    async handle(params: HermesSolsticeParams): Promise<HermesSolsticeStatus> {
      if (params.action === "status") {
        const status = await inspectHermesSolsticeStatus(options);
        if (active) {
          if (active.state === "succeeded" || status.authenticated) {
            stopActive();
            return status;
          }
          if (active.state === "failed") {
            const failedErr = active.error;
            stopActive();
            return hermesSolsticeStatusSchema.parse({
              ...status,
              ...(failedErr ? { error: failedErr } : {}),
            });
          }
          const loginSnap = activeLoginSnapshot();
          return hermesSolsticeStatusSchema.parse({
            ...status,
            ...(loginSnap ? { activeLogin: loginSnap } : {}),
            ...(loginSnap?.authUrl ? { authUrl: loginSnap.authUrl } : {}),
          });
        }
        return status;
      }

      if (params.action === "installPlugin") {
        stopActive();
        try {
          await runHermesCli(
            ["plugins", "install", "--force", "--yes-deps", "--enable", HERMES_GOOGLE_PLUGIN_ID],
            INSTALL_TIMEOUT_MS,
            options,
          );
          options.onMutated?.();
          return inspectHermesSolsticeStatus(options);
        } catch (error) {
          const current = await inspectHermesSolsticeStatus(options);
          return hermesSolsticeStatusSchema.parse({
            ...current,
            error: conciseCliError(error, "Failed to install Hermes official google plugin"),
          });
        }
      }

      if (params.action === "logout") {
        stopActive();
        try {
          await runHermesCli(
            ["auth", "logout", HERMES_GOOGLE_PROVIDER_ID],
            LOGOUT_TIMEOUT_MS,
            options,
          );
          options.onMutated?.();
          return inspectHermesSolsticeStatus(options);
        } catch (error) {
          const current = await inspectHermesSolsticeStatus(options);
          return hermesSolsticeStatusSchema.parse({
            ...current,
            error: conciseCliError(error, "Failed to sign out of Google AI Ultra"),
          });
        }
      }

      if (params.action === "loginCancel") {
        stopActive();
        return inspectHermesSolsticeStatus(options);
      }

      if (params.action === "loginSubmit") {
        if (!active || !active.redirectUri) {
          const current = await inspectHermesSolsticeStatus(options);
          return hermesSolsticeStatusSchema.parse({
            ...current,
            error: "No active Google OAuth callback listener to deliver this URL to.",
          });
        }
        const validated = validateLoopbackCallbackUrl(params.callbackUrl, active.redirectUri);
        if (!validated) {
          const current = await inspectHermesSolsticeStatus(options);
          const loginSnap = activeLoginSnapshot();
          return hermesSolsticeStatusSchema.parse({
            ...current,
            ...(loginSnap ? { activeLogin: loginSnap } : {}),
            error:
              "Callback URL must match the local http://127.0.0.1 callback address from the browser redirect.",
          });
        }
        try {
          await fetch(validated.toString(), { method: "GET", redirect: "manual" });
          await new Promise((resolve) => setTimeout(resolve, 1_200));
        } catch (error) {
          const current = await inspectHermesSolsticeStatus(options);
          const loginSnap = activeLoginSnapshot();
          return hermesSolsticeStatusSchema.parse({
            ...current,
            ...(loginSnap ? { activeLogin: loginSnap } : {}),
            error: conciseCliError(error, "Failed to deliver callback URL to Hermes"),
          });
        }
        const status = await inspectHermesSolsticeStatus(options);
        if (status.authenticated) {
          stopActive();
          return status;
        }
        const loginSnap = activeLoginSnapshot();
        return hermesSolsticeStatusSchema.parse({
          ...status,
          ...(loginSnap ? { activeLogin: loginSnap } : {}),
          ...(loginSnap?.error ? { error: loginSnap.error } : {}),
        });
      }

      // params.action === "login"
      try {
        return await startLogin();
      } catch (error) {
        const current = await inspectHermesSolsticeStatus(options);
        return hermesSolsticeStatusSchema.parse({
          ...current,
          error: conciseCliError(error, "Failed to sign in with Google AI Ultra"),
        });
      }
    },
  });
}
