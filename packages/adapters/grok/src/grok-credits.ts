import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { commandInvocation } from "@codexhost/harness-discovery";
import type { HarnessAccountSnapshot, HarnessLocalizations } from "@codexhost/shared-contracts";
import os from "node:os";
import path from "node:path";

import { resolveGrokExecutable } from "./command.js";

export const GROK_CREDITS_ENDPOINT = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
/** The native CLI reads the subscription name from here (`subscription_tier_display`). */
export const GROK_SETTINGS_ENDPOINT = "https://cli-chat-proxy.grok.com/v1/settings";
const REQUEST_TIMEOUT_MS = 15_000;
// Leave room for process cleanup inside the Host's 12s inspection.
const USAGE_TIMEOUT_MS = 8_000;
// A silent notification can arrive after the Host cache expires, between orb polls.
const ORB_REFRESH_MS = 12 * 60_000;
/** The plan is optional decoration, so it never delays the quota for long. */
const PLAN_TIMEOUT_MS = 2_000;

export interface GrokProductUsage {
  product: string;
  localizations?: HarnessLocalizations | undefined;
  usagePercent: number;
}

export interface GrokCreditsSnapshot {
  usedPercent: number;
  resetsAt?: string;
  periodType: "weekly" | "monthly" | "unknown";
  productUsage?: GrokProductUsage[];
  fetchedAt: string;
}

export interface FetchGrokCreditsInput {
  unifiedCache?: UnifiedQuotaCache;
  command?: string;
  environment?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  now?: Date;
  readAuthFile?(filePath: string): Promise<string>;
  fetch?(url: string, init: RequestInit): Promise<Response>;
}

export interface UnifiedQuotaCache {
  refresh?: Promise<void>;
  cleanup?: Promise<void>;
  usage?: {
    login: string;
    signal: AbortSignal | undefined;
    result: Promise<HarnessAccountSnapshot | null>;
  };
  entry?: {
    snapshot: GrokCreditsSnapshot;
    unified?: {
      login: string;
      until: number;
      account: HarnessAccountSnapshot;
      isCurrent(): boolean;
    };
  };
}

// credits() is synchronous. Check only metadata there, never reload credentials or run a CLI.
export function authVersion(file: string): string | null {
  try {
    const info = statSync(file, { bigint: true });
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch {
    return null;
  }
}

export interface FetchGrokAccountInput extends FetchGrokCreditsInput {
  /** Also read the subscription name for the account page; Composer polling skips it. */
  includePlan?: boolean;
  allowCredentialRefresh?: boolean;
  planTimeoutMs?: number;
}

/** The subscription name from native /v1/settings, or undefined when it is not usable. */
export function parseGrokPlan(value: unknown): string | undefined {
  if (!isRecord(value) || typeof value.subscription_tier_display !== "string") return undefined;
  const plan = value.subscription_tier_display.trim();
  return plan && plan.length <= 128 && !/[\u0000-\u001f\u007f]/u.test(plan) ? plan : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finitePercent(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.min(100, Math.max(0, value));
}

function nonNegativeCentValue(value: unknown): number | undefined {
  if (!isRecord(value)) return undefined;
  // Grok's Cent wrapper can omit val for zero amounts.
  const amount = value.val === undefined ? 0 : value.val;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) return undefined;
  return amount;
}

export function resolveGrokHome(environment: NodeJS.ProcessEnv = process.env): string {
  const explicit = environment.GROK_HOME?.trim();
  if (explicit) return explicit;
  const home = environment.HOME?.trim() || environment.USERPROFILE?.trim() || os.homedir();
  return path.join(home, ".grok");
}

function grokHome(environment: NodeJS.ProcessEnv): string {
  return resolveGrokHome(environment);
}

function periodTypeFrom(value: unknown): GrokCreditsSnapshot["periodType"] {
  if (typeof value !== "string") return "unknown";
  const normalized = value.toUpperCase();
  if (normalized.includes("WEEKLY")) return "weekly";
  if (normalized.includes("MONTHLY")) return "monthly";
  return "unknown";
}

function productUsageFrom(value: unknown): GrokProductUsage[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const products = value.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.product !== "string") return [];
    const usagePercent = finitePercent(entry.usagePercent);
    const labels: Readonly<Record<string, string>> = {
      GrokBuild: "Build",
      GrokChat: "Chat",
      GrokImagine: "Imagine",
      GrokVoice: "Voice",
    };
    const label = Object.hasOwn(labels, entry.product) ? labels[entry.product] : undefined;
    return usagePercent === undefined
      ? []
      : [
          {
            product: entry.product,
            ...(label ? { localizations: { en: { label }, "zh-CN": { label } } } : {}),
            usagePercent,
          },
        ];
  });
  return products.length > 0 ? products : undefined;
}

export function parseGrokCreditsResponse(
  value: unknown,
  fetchedAt = new Date().toISOString(),
): GrokCreditsSnapshot | null {
  if (!isRecord(value) || !isRecord(value.config)) return null;
  const config = value.config;
  const period = isRecord(config.currentPeriod) ? config.currentPeriod : undefined;
  const periodType = periodTypeFrom(period?.type);
  const resetsAt =
    (typeof period?.end === "string" && period.end.length > 0 ? period.end : undefined) ??
    (typeof config.billingPeriodEnd === "string" && config.billingPeriodEnd.length > 0
      ? config.billingPeriodEnd
      : undefined);
  let usedPercent = finitePercent(config.creditUsagePercent);
  if (config.creditUsagePercent === undefined) {
    const monthlyLimit = nonNegativeCentValue(config.monthlyLimit);
    const used = nonNegativeCentValue(config.used);
    if (
      (config.monthlyLimit !== undefined && monthlyLimit === undefined) ||
      (config.used !== undefined && used === undefined)
    )
      return null;
    // Follow Grok's included-credit calculation, never the separate on-demand spending cap.
    if (monthlyLimit !== undefined && monthlyLimit > 0) {
      usedPercent = Math.min(100, ((used ?? 0) / monthlyLimit) * 100);
    } else if (
      periodType !== "unknown" &&
      resetsAt !== undefined &&
      Number.isFinite(Date.parse(resetsAt))
    ) {
      // Grok defaults omitted usage to zero. Require a recognizable period, not just any config.
      usedPercent = 0;
    }
  }
  if (usedPercent === undefined) return null;
  const productUsage = productUsageFrom(config.productUsage);
  return {
    usedPercent,
    periodType,
    fetchedAt,
    ...(resetsAt ? { resetsAt } : {}),
    ...(productUsage ? { productUsage } : {}),
  };
}

function selectAccessToken(
  auth: unknown,
  now: Date,
): { key: string; email?: string; label?: string } | null {
  if (!isRecord(auth)) return null;
  const entries = Object.entries(auth)
    .filter(
      ([issuer, value]) =>
        (issuer === "https://auth.x.ai" || issuer.startsWith("https://auth.x.ai::")) &&
        isRecord(value) &&
        typeof value.key === "string" &&
        value.key.length > 0,
    )
    .sort(
      ([left], [right]) =>
        Number(right.startsWith("https://auth.x.ai")) -
        Number(left.startsWith("https://auth.x.ai")),
    );
  for (const [, value] of entries) {
    if (!isRecord(value) || typeof value.key !== "string") continue;
    if (typeof value.expires_at === "string") {
      const expiresAt = Date.parse(value.expires_at);
      if (Number.isFinite(expiresAt) && expiresAt <= now.getTime()) continue;
    }
    return {
      key: value.key,
      ...(typeof value.email === "string" && value.email.trim()
        ? { email: value.email.trim() }
        : {}),
      ...(typeof value.user_id === "string" && value.user_id.trim()
        ? { label: value.user_id.trim() }
        : {}),
    };
  }
  return null;
}

// The supervisor owns a private kill-on-close Job before it starts the CLI.
// A .cmd shim can exit while descendants still hold its output pipes. Use only
// the supervisor handle for cancellation, never a possibly recycled PID.
const windowsUsageJob = `
$ErrorActionPreference = "Stop"
Add-Type -Name Job -Namespace Grok -MemberDefinition '
[DllImport("kernel32.dll")] public static extern IntPtr CreateJobObjectW(IntPtr attributes, IntPtr name);
[DllImport("kernel32.dll")] public static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] info, int size);
[DllImport("kernel32.dll")] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);'
$job = [Grok.Job]::CreateJobObjectW(0, 0)
# JOBOBJECT_EXTENDED_LIMIT_INFORMATION, LimitFlags at byte 16, KILL_ON_JOB_CLOSE (0x2000).
$limits = New-Object byte[] 144
$limits[17] = 32
if (![Grok.Job]::SetInformationJobObject($job, 9, $limits, $limits.Length)) { exit 1 }
if (![Grok.Job]::AssignProcessToJobObject($job, [Diagnostics.Process]::GetCurrentProcess().Handle)) { exit 1 }
$info = New-Object Diagnostics.ProcessStartInfo
$info.UseShellExecute = $false
$info.FileName = $env:CODEXHOST_USAGE_COMMAND
$info.Arguments = $env:CODEXHOST_USAGE_ARGUMENTS
$env:CODEXHOST_USAGE_COMMAND = $env:CODEXHOST_USAGE_ARGUMENTS = $null
$p = [Diagnostics.Process]::Start($info)
$p.WaitForExit()
exit $p.ExitCode
`;

function readUsage(
  executable: string,
  env: NodeJS.ProcessEnv,
  { signal, unifiedCache }: FetchGrokAccountInput,
): Promise<string | null> {
  const invocation = commandInvocation(executable, ["usage", "--json"], env);
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(null);
    let { command, arguments: args } = invocation;
    if (process.platform === "win32") {
      const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
      env = {
        SystemRoot: systemRoot,
        TEMP: os.tmpdir(),
        TMP: os.tmpdir(),
        ...env,
        CODEXHOST_USAGE_COMMAND:
          command === "cmd.exe" ? path.join(systemRoot, "System32", command) : command,
        CODEXHOST_USAGE_ARGUMENTS: args.join(" "),
      };
      command = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", windowsUsageJob];
    }
    const child = spawn(command, args, {
      cwd: os.homedir(),
      env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let done = false;
    const timer = setTimeout(stop, USAGE_TIMEOUT_MS);
    function finish(output: string | null) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      if (output === null) {
        if (process.platform === "win32") {
          if (child.pid && child.exitCode === null && child.signalCode === null) {
            // A deadline answers the caller immediately. Do not start a second
            // command until Windows closes the previous supervisor and its pipes.
            if (unifiedCache) {
              unifiedCache.cleanup = new Promise<void>((released) => {
                child.once("close", () => {
                  delete unifiedCache.cleanup;
                  released();
                });
              });
            }
            child.kill();
          }
        } else if (child.pid) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        }
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
      }
      resolve(output);
    }
    function stop() {
      finish(null);
    }
    signal?.addEventListener("abort", stop, { once: true });
    child.once("error", stop);
    child.once("close", (code) =>
      finish(code === 0 ? Buffer.concat(chunks).toString("utf8") : null),
    );
    for (const stream of [child.stdout, child.stderr]) {
      stream.once("error", stop);
      stream.on("data", (chunk: Buffer) => {
        if (done) return;
        bytes += chunk.length;
        if (bytes > 64 * 1024) return stop();
        if (stream === child.stdout) chunks.push(chunk);
      });
    }
  });
}

function validReset(value: unknown, now: number): value is string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/iu.test(
      value,
    ) ||
    !(Date.parse(value) > now)
  )
    return false;
  // Date.parse rolls Feb 30 into March. Check the wall date before applying the offset.
  const date = value.slice(0, 10);
  return new Date(date).toISOString().slice(0, 10) === date;
}

/** Match the Unified Grok Build OIDC entry shape in native auth.json. */
export function findUnifiedGrokAuthEntry(auth: unknown): Record<string, unknown> | null {
  if (!isRecord(auth)) return null;
  for (const entry of Object.values(auth)) {
    if (
      isRecord(entry) &&
      entry.auth_mode === "oidc" &&
      entry.oidc_issuer === "https://cursor.com" &&
      entry.api_origin === "https://api2.cursor.sh"
    ) {
      return entry;
    }
  }
  return null;
}

/** Unified Grok Build owns the sign-in. Never forward its credentials to xAI billing. */
async function unifiedAccount(
  auth: unknown,
  environment: NodeJS.ProcessEnv,
  input: FetchGrokAccountInput,
): Promise<HarnessAccountSnapshot | null> {
  if (input.signal?.aborted || !findUnifiedGrokAuthEntry(auth)) return null;

  const executable = resolveGrokExecutable({
    environment,
    ...(input.command ? { command: input.command } : {}),
  });
  const env = { ...environment };
  for (const name of Object.keys(env)) {
    if (/^CODEXHOST_(CLIENT|RUNTIME)_/iu.test(name)) delete env[name];
  }
  // A stuck supervisor must never carry the next call beyond the Host deadline.
  if (input.unifiedCache?.cleanup) {
    const cleanup = input.unifiedCache.cleanup;
    let timer: NodeJS.Timeout | undefined;
    try {
      const released = await Promise.race([
        cleanup.then(() => true),
        new Promise<boolean>((done) => {
          timer = setTimeout(() => done(false), 1_000);
        }),
      ]);
      if (!released) return null;
    } finally {
      clearTimeout(timer);
    }
  }
  const output = await readUsage(executable, env, input);
  if (output === null) return null;
  const usage: unknown = JSON.parse(output);
  if (!isRecord(usage) || usage.status !== "ok" || usage.partialFailure != null) return null;
  const { usedPercent, period, resetsAt } = usage;
  if (
    typeof usedPercent !== "number" ||
    !Number.isFinite(usedPercent) ||
    usedPercent < 0 ||
    usedPercent > 100 ||
    (period !== "weekly" && period !== "monthly") ||
    !validReset(resetsAt, input.now?.getTime() ?? Date.now())
  )
    return null;
  // This plan is already in the CLI reply, unlike the separate legacy settings request.
  const plan = parseGrokPlan({ subscription_tier_display: usage.plan });
  return {
    credits: { usedPercent, periodType: period, resetsAt },
    ...(plan ? { plan } : {}),
  };
}

// Share only the command that's still running. Each reader rechecks the login
// before committing, and a refresh after command completion gets a new sample.
function readUnifiedQuota(
  login: string,
  auth: unknown,
  environment: NodeJS.ProcessEnv,
  input: FetchGrokAccountInput,
) {
  const cache = input.unifiedCache;
  if (!cache) return unifiedAccount(auth, environment, input);
  const active = cache.usage;
  if (active?.login === login && active.signal === input.signal) return active.result;
  const result = unifiedAccount(auth, environment, input).finally(() => {
    if (cache.usage?.result === result) delete cache.usage;
  });
  cache.usage = { login, signal: input.signal, result };
  return result;
}

export async function fetchGrokAccount(
  input: FetchGrokAccountInput = {},
): Promise<HarnessAccountSnapshot | null> {
  const cache = input.unifiedCache;
  const refresh =
    cache && input.allowCredentialRefresh !== false ? Promise.withResolvers<void>() : undefined;
  if (cache && refresh) cache.refresh = refresh.promise;
  let next: UnifiedQuotaCache["entry"];
  try {
    const environment = input.environment ?? process.env;
    // Do not attribute a saved OAuth account to an explicitly API-configured environment.
    if (
      [environment.XAI_API_KEY, environment.GROK_API_KEY, environment.GROK_TOKEN].some((value) =>
        value?.trim(),
      )
    )
      return null;
    const now = input.now ?? new Date();
    const authPath = path.join(grokHome(environment), "auth.json");
    // A transient auth read, parse or billing failure may retain legacy credits only.
    if (!cache?.entry?.unified) next = cache?.entry;
    const readAuth = () => input.readAuthFile?.(authPath) ?? readFile(authPath, "utf8");
    const raw = await readAuth();
    const auth: unknown = JSON.parse(raw);
    const token = selectAccessToken(auth, now);
    if (!token) {
      next = undefined;
      const login = cache
        ? createHash("sha256").update(authPath).update("\0").update(raw).digest("hex")
        : "";
      if (input.allowCredentialRefresh === false) {
        const entry = cache?.entry?.unified;
        return !input.signal?.aborted && entry?.login === login && entry.until > now.getTime()
          ? structuredClone(entry.account)
          : null;
      }
      const account = await readUnifiedQuota(login, auth, environment, input);
      if (!account) return null;
      // An external CLI login change bypasses the Adapter's auth generation.
      const version = cache ? authVersion(authPath) : null;
      if ((await readAuth()) !== raw || input.signal?.aborted) return null;
      if (cache && cache.refresh !== refresh?.promise) {
        // Composer reads the shared snapshot itself. An account caller needs the
        // winning result, but must never commit its own superseded reading.
        if (input.includePlan === false) return null;
        while (cache.refresh && !input.signal?.aborted) await cache.refresh;
        const latest = cache.entry?.unified;
        return !input.signal?.aborted &&
          latest?.login === login &&
          latest.until > (input.now?.getTime() ?? Date.now()) &&
          latest.isCurrent()
          ? structuredClone(latest.account)
          : null;
      }
      if (cache && account.credits?.resetsAt) {
        const snapshot = creditsSnapshot(account.credits, now);
        if (!snapshot) return null;
        next = {
          snapshot,
          unified: {
            login,
            until: Math.min(Date.parse(account.credits.resetsAt), now.getTime() + ORB_REFRESH_MS),
            account: structuredClone(account),
            isCurrent: () => version !== null && authVersion(authPath) === version,
          },
        };
      }
      return input.includePlan === false ? { credits: account.credits } : account;
    }
    const fetchImpl = input.fetch ?? fetch;
    const request = (url: string, timeoutMs: number): Promise<Response> =>
      fetchImpl(url, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token.key}`,
          "x-xai-token-auth": "xai-grok-cli",
          Accept: "application/json",
        },
        signal: input.signal
          ? AbortSignal.any([input.signal, AbortSignal.timeout(timeoutMs)])
          : AbortSignal.timeout(timeoutMs),
      });
    const credits = request(GROK_CREDITS_ENDPOINT, REQUEST_TIMEOUT_MS);
    // Read in parallel with the quota; any failure only omits the plan.
    const plan =
      input.includePlan === false
        ? Promise.resolve(undefined)
        : request(GROK_SETTINGS_ENDPOINT, input.planTimeoutMs ?? PLAN_TIMEOUT_MS)
            .then(async (response) =>
              response.ok ? parseGrokPlan(await response.json()) : undefined,
            )
            .catch(() => undefined);
    const response = await credits;
    if (!response.ok) return null;
    const snapshot = parseGrokCreditsResponse(await response.json(), now.toISOString());
    if (!snapshot) return null;
    const planName = await plan;
    next = { snapshot };
    return {
      credits: {
        usedPercent: snapshot.usedPercent,
        periodType: snapshot.periodType,
        ...(snapshot.resetsAt ? { resetsAt: snapshot.resetsAt } : {}),
        ...(snapshot.productUsage ? { productUsage: [...snapshot.productUsage] } : {}),
      },
      ...(token.email ? { email: token.email } : {}),
      ...(token.label ? { label: token.label } : {}),
      ...(planName ? { plan: planName } : {}),
    };
  } catch {
    return null;
  } finally {
    // Account inspection and Composer refreshes share a single ordered commit point.
    if (cache && refresh && cache.refresh === refresh.promise) {
      delete cache.refresh;
      if (next) cache.entry = next;
      else delete cache.entry;
    }
    refresh?.resolve();
  }
}

export async function fetchGrokCredits(
  input: FetchGrokCreditsInput = {},
): Promise<GrokCreditsSnapshot | null> {
  const account = await fetchGrokAccount({ ...input, includePlan: false });
  return creditsSnapshot(account?.credits, input.now ?? new Date());
}

function creditsSnapshot(
  credits: HarnessAccountSnapshot["credits"],
  now: Date,
): GrokCreditsSnapshot | null {
  if (credits?.usedPercent === undefined) return null;
  return {
    usedPercent: credits.usedPercent,
    periodType:
      credits.periodType === "weekly" || credits.periodType === "monthly"
        ? credits.periodType
        : "unknown",
    fetchedAt: now.toISOString(),
    ...(credits.resetsAt ? { resetsAt: credits.resetsAt } : {}),
    ...(credits.productUsage ? { productUsage: credits.productUsage } : {}),
  };
}
