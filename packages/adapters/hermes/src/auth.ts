import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import {
  validateLoopbackCallbackUrl as validateStrictLoopbackCallbackUrl,
  type HarnessAuthCapability,
} from "@codexhost/harness-adapter";
import { commandInvocation } from "@codexhost/harness-discovery";
import {
  harnessAuthStatusSchema,
  harnessIdSchema,
  type HarnessAuthAccount,
  type HarnessAuthActiveLogin,
  type HarnessAuthMethod,
  type HarnessAuthParams,
  type HarnessAuthStatus,
} from "@codexhost/shared-contracts";

import { HermesExecutableError, resolveHermesExecutable } from "./command.js";
import { inventoryPythonCandidates, venvPythonFromShim } from "./hermes-inventory.js";
import { nativeHermesPythonCommand } from "./hermes-runtime.js";
import { getHermesInstallProgress } from "./installation.js";
import {
  HERMES_GOOGLE_PLUGIN_ID,
  HERMES_GOOGLE_PROVIDER_ID,
  hermesHomeDirectory,
  inspectHermesSolsticeStatus,
  isHermesVersionSupportedForGoogleUltra,
  type HermesSolsticeStatus,
} from "./solstice.js";

const execFileAsync = promisify(execFile);
const hermesHarnessId = harnessIdSchema.parse("hermes");

const MAX_ACCOUNTS = 64;
const INSTALL_TIMEOUT_MS = 120_000;
const CLI_MUTATION_TIMEOUT_MS = 30_000;
const LOGIN_READY_WAIT_MS = 4_500;
const LOGIN_MAX_LIFETIME_MS = 10 * 60_000;
const CALLBACK_SETTLE_WAIT_MS = 1_200;
const CALLBACK_FETCH_TIMEOUT_MS = 10_000;

const POOL_ACCOUNT_PREFIX = "pool:";
const PROVIDER_ACCOUNT_PREFIX = "provider:";
const API_KEY_METHOD_ID = "api-key";

const HERMES_API_KEY_PROVIDERS = [
  { value: "openrouter", label: "OpenRouter" },
  { value: "anthropic", label: "Anthropic" },
  { value: "openai", label: "OpenAI" },
  { value: "google", label: "Google Gemini" },
  { value: "xai", label: "xAI (Grok)" },
  { value: "deepseek", label: "DeepSeek" },
  { value: "fireworks", label: "Fireworks AI" },
  { value: "together", label: "Together AI" },
  { value: "groq", label: "Groq" },
  { value: "mistral", label: "Mistral" },
  { value: "zai", label: "Z.AI (GLM)" },
  { value: "moonshot", label: "Moonshot (Kimi)" },
  { value: "minimax", label: "MiniMax" },
  { value: "nous", label: "Nous Research" },
] as const;

interface HermesOAuthMethodSpec {
  id: string;
  provider: string;
  label: string;
  description: string;
  primitive: "browser-oauth" | "device-code";
}

const HERMES_OAUTH_METHOD_SPECS: readonly HermesOAuthMethodSpec[] = [
  {
    id: HERMES_GOOGLE_PROVIDER_ID,
    provider: HERMES_GOOGLE_PROVIDER_ID,
    label: "Google AI Ultra",
    description: "Sign in with Google AI Ultra (auto-installs Hermes google plugin if needed)",
    primitive: "browser-oauth",
  },
  {
    id: "nous",
    provider: "nous",
    label: "Nous Portal (OAuth)",
    description: "Sign in with Nous Portal using device code",
    primitive: "device-code",
  },
  {
    id: "openai-codex",
    provider: "openai-codex",
    label: "OpenAI Codex (OAuth)",
    description: "Sign in with ChatGPT / OpenAI Codex OAuth",
    primitive: "device-code",
  },
  {
    id: "xai-oauth",
    provider: "xai-oauth",
    label: "xAI / Grok (OAuth)",
    description: "Sign in with xAI OAuth device code",
    primitive: "device-code",
  },
  {
    id: "anthropic",
    provider: "anthropic",
    label: "Anthropic (OAuth)",
    description: "Sign in with Anthropic OAuth",
    primitive: "browser-oauth",
  },
  {
    id: "openrouter",
    provider: "openrouter",
    label: "OpenRouter (OAuth)",
    description: "Sign in with OpenRouter browser PKCE",
    primitive: "browser-oauth",
  },
];

const ADD_API_KEY_PYTHON_SCRIPT = `
import json, sys, uuid

payload = json.load(sys.stdin)
raw_provider = str(payload.get("provider") or "").strip()
api_key = str(payload.get("api_key") or "").strip()
custom_label = str(payload.get("label") or "").strip()

if not raw_provider:
    raise SystemExit("Provider is required.")
if not api_key:
    raise SystemExit("API key is required.")

from agent.credential_pool import AUTH_TYPE_API_KEY, SOURCE_MANUAL, PooledCredential, load_pool
from hermes_cli import auth_commands

provider = auth_commands._typed_provider(raw_provider)
configured_provider = auth_commands._configured_provider_entry(provider)
if not auth_commands._is_known_provider(provider, configured_provider):
    raise SystemExit(f"Unknown Hermes provider '{raw_provider}'.")

pool = load_pool(provider)
try:
    auth_commands._unsuppress_provider_sources(provider)
except Exception:
    pass

label = custom_label or f"api-key-{len(pool.entries()) + 1}"
entry = PooledCredential(
    provider=provider,
    id=uuid.uuid4().hex[:6],
    label=label,
    auth_type=AUTH_TYPE_API_KEY,
    priority=0,
    source=SOURCE_MANUAL,
    access_token=api_key,
    base_url=auth_commands._provider_base_url(provider),
)
saved = pool.add_entry(entry)
print("codexhost_hermes_api_key=" + json.dumps({"provider": provider, "id": saved.id, "label": saved.label}))
`;

export interface HermesAuthOptions {
  command?: string;
  environment?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  onMutated?: () => void;
  /** Test hooks for deterministic mocking without touching host binaries. */
  inspectSolstice?: () => Promise<HermesSolsticeStatus>;
  runCli?: (args: string[], timeoutMs: number) => Promise<{ stdout: string; stderr: string }>;
  spawnCli?: (args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
  addApiKeyViaPython?: (input: {
    provider: string;
    apiKey: string;
    label?: string;
  }) => Promise<void>;
  relayCallback?: (url: string) => Promise<void>;
  loginReadyWaitMs?: number;
  callbackSettleWaitMs?: number;
}

interface ActiveHermesLogin {
  loginId: string;
  methodId: string;
  provider: string;
  primitive: "browser-oauth" | "device-code";
  child: ChildProcess;
  state: HarnessAuthActiveLogin["state"];
  verificationUri?: string;
  userCode?: string;
  redirectUri?: string;
  instructions?: string;
  error?: string;
  output: string;
  timer: ReturnType<typeof setTimeout>;
  readyResolve?: () => void;
  settled: boolean;
}

function clampString(value: string, max: number): string {
  const trimmed = value.trim();
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*[A-Za-z]/gu, "");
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
  if (error instanceof Error && error.message) return clampString(error.message, 600);
  return fallback;
}

function looksLikeEmail(value: string | undefined): boolean {
  return Boolean(value && /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value.trim()));
}

export function extractHermesOAuthHints(text: string): {
  verificationUri?: string;
  userCode?: string;
  redirectUri?: string;
} {
  const clean = stripAnsi(text);
  const urlMatches = [...clean.matchAll(/https:\/\/[^\s"'<>)\]]+/gu)];
  let verificationUri: string | undefined;
  for (const match of urlMatches) {
    try {
      const candidate = new URL(match[0].replace(/[.,;]+$/u, "")).toString();
      verificationUri = candidate;
      if (
        /accounts\.google|oauth|authorize|device|openrouter\.ai\/auth|portal\.nousresearch|auth\.openai|auth\.x\.ai|claude\.ai|anthropic/iu.test(
          candidate,
        )
      ) {
        break;
      }
    } catch {
      // Ignore malformed URL fragment.
    }
  }

  let redirectUri: string | undefined;
  if (verificationUri) {
    try {
      const parsed = new URL(verificationUri);
      const rawRedirect =
        parsed.searchParams.get("redirect_uri") ?? parsed.searchParams.get("callback_url");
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
      // Ignore malformed redirect query param.
    }
  }
  if (!redirectUri) {
    const loopbackMatch = /http:\/\/(?:127\.0\.0\.1|localhost):\d+(?:\/[^\s"'<>)\]]*)?/iu.exec(
      clean,
    );
    if (loopbackMatch?.[0]) {
      try {
        redirectUri = new URL(loopbackMatch[0].replace(/[.,;]+$/u, "")).toString();
      } catch {
        // Ignore malformed loopback URL.
      }
    }
  }

  let userCode: string | undefined;
  const codePatterns = [
    /enter\s+code[:\s]+([A-Z0-9][A-Z0-9-]{3,24})/iu,
    /user\s+code[:\s]+([A-Z0-9][A-Z0-9-]{3,24})/iu,
    /verification\s+code[:\s]+([A-Z0-9][A-Z0-9-]{3,24})/iu,
    /\bcode[:\s]+([A-Z0-9]{4,8}-[A-Z0-9]{4,8})\b/u,
  ];
  for (const pattern of codePatterns) {
    const match = pattern.exec(clean);
    if (match?.[1]) {
      userCode = clampString(match[1], 128);
      break;
    }
  }

  return {
    ...(verificationUri ? { verificationUri } : {}),
    ...(userCode ? { userCode } : {}),
    ...(redirectUri ? { redirectUri } : {}),
  };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isGuestRecord(entry: Record<string, unknown>): boolean {
  if (entry.free_tier === true || entry.is_guest === true || entry.anonymous === true) return true;
  const source = typeof entry.source === "string" ? entry.source.toLowerCase() : "";
  if (source === "guest" || source === "anonymous" || source === "free_tier") return true;
  if (isObjectRecord(entry.extra)) {
    if (
      entry.extra.free_tier === true ||
      entry.extra.is_guest === true ||
      entry.extra.anonymous === true
    ) {
      return true;
    }
  }
  return false;
}

function formatUpdatedAt(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) {
    return clampString(value, 128);
  }
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value > 1e12 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  return undefined;
}

/**
 * Reads sanitized account metadata from `$HERMES_HOME/auth.json`.
 * Never extracts, logs, or returns token/key values.
 */
export async function readSanitizedHermesAuthAccounts(
  environment: NodeJS.ProcessEnv,
): Promise<HarnessAuthAccount[]> {
  const authPath = path.join(hermesHomeDirectory(environment), "auth.json");
  let parsed: unknown;
  try {
    const raw = await readFile(authPath, "utf8");
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!isObjectRecord(parsed)) return [];

  const accounts: HarnessAuthAccount[] = [];
  const representedProviders = new Set<string>();

  const credentialPool = parsed.credential_pool;
  if (isObjectRecord(credentialPool)) {
    const providerNames = Object.keys(credentialPool).sort((a, b) => a.localeCompare(b));
    for (const provider of providerNames) {
      const rawRows = credentialPool[provider];
      if (!Array.isArray(rawRows) || rawRows.length === 0) continue;
      const rows = rawRows
        .filter((row): row is Record<string, unknown> => isObjectRecord(row) && !isGuestRecord(row))
        .sort((left, right) => {
          const leftPriority =
            typeof left.priority === "number" ? left.priority : Number.MAX_SAFE_INTEGER;
          const rightPriority =
            typeof right.priority === "number" ? right.priority : Number.MAX_SAFE_INTEGER;
          return leftPriority - rightPriority;
        });
      if (rows.length === 0) continue;
      representedProviders.add(provider.toLowerCase());

      for (let index = 0; index < rows.length; index += 1) {
        if (accounts.length >= MAX_ACCOUNTS) break;
        const row = rows[index]!;
        const target =
          typeof row.id === "string" && row.id.trim()
            ? row.id.trim()
            : typeof row.label === "string" && row.label.trim()
              ? row.label.trim()
              : String(index + 1);
        const label =
          typeof row.label === "string" && row.label.trim()
            ? row.label.trim()
            : `${provider} #${index + 1}`;
        const rawEmail =
          (typeof row.email === "string" && row.email.trim()) ||
          (typeof row.account_email === "string" && row.account_email.trim()) ||
          (isObjectRecord(row.extra) &&
            typeof row.extra.email === "string" &&
            row.extra.email.trim()) ||
          (looksLikeEmail(label) ? label : undefined);
        const rawAuthType =
          typeof row.auth_type === "string" ? row.auth_type.trim().toLowerCase() : "";
        const authKind = rawAuthType === "oauth" ? "oauth" : "api_key";
        const isDead = row.last_status === "dead";
        const updatedAt = formatUpdatedAt(row.last_status_at ?? row.last_refresh ?? row.updated_at);
        accounts.push({
          id: clampString(`${POOL_ACCOUNT_PREFIX}${provider}:${target}`, 256),
          label: clampString(label, 320),
          ...(rawEmail ? { email: clampString(rawEmail, 320) } : {}),
          provider: clampString(provider, 128),
          authKind,
          active: index === 0 && !isDead,
          removable: true,
          switchable: rows.length > 1,
          ...(updatedAt ? { updatedAt } : {}),
        });
      }
    }
  }

  const providers = parsed.providers;
  if (isObjectRecord(providers)) {
    const providerNames = Object.keys(providers).sort((a, b) => a.localeCompare(b));
    for (const provider of providerNames) {
      if (accounts.length >= MAX_ACCOUNTS) break;
      if (representedProviders.has(provider.toLowerCase())) continue;
      const entry = providers[provider];
      if (!isObjectRecord(entry) || isGuestRecord(entry)) continue;
      const hasCredential =
        Boolean(entry.access_token) ||
        Boolean(entry.api_key) ||
        Boolean(entry.refresh_token) ||
        Boolean(entry.agent_key) ||
        (isObjectRecord(entry.tokens) && Boolean(entry.tokens.access_token));
      if (!hasCredential) continue;

      const label =
        (typeof entry.label === "string" && entry.label.trim()) ||
        (typeof entry.email === "string" && entry.email.trim()) ||
        (typeof entry.account_email === "string" && entry.account_email.trim()) ||
        provider;
      const rawEmail =
        (typeof entry.email === "string" && entry.email.trim()) ||
        (typeof entry.account_email === "string" && entry.account_email.trim()) ||
        (looksLikeEmail(label) ? label : undefined);
      const authKind =
        entry.auth_type === "api_key" ||
        (Boolean(entry.api_key) && !entry.refresh_token && !entry.tokens)
          ? "api_key"
          : "oauth";
      const updatedAt = formatUpdatedAt(
        entry.last_refresh ?? entry.updated_at ?? entry.obtained_at,
      );
      accounts.push({
        id: clampString(`${PROVIDER_ACCOUNT_PREFIX}${provider}`, 256),
        label: clampString(label, 320),
        ...(rawEmail ? { email: clampString(rawEmail, 320) } : {}),
        provider: clampString(provider, 128),
        authKind,
        active: true,
        removable: true,
        switchable: false,
        ...(updatedAt ? { updatedAt } : {}),
      });
    }
  }

  return accounts;
}

function buildHermesAuthMethods(): HarnessAuthMethod[] {
  const oauthMethods: HarnessAuthMethod[] = HERMES_OAUTH_METHOD_SPECS.map((spec) => ({
    id: spec.id,
    label: spec.label,
    description: spec.description,
    primitive: spec.primitive,
    fields: [
      {
        id: "label",
        label: "Label",
        type: "text",
        required: false,
        placeholder: spec.label,
      },
    ],
    supportsAddSlot: true,
    remoteSupported: true,
  }));

  const apiKeyMethod: HarnessAuthMethod = {
    id: API_KEY_METHOD_ID,
    label: "API Key",
    description: "Add an API key to a Hermes provider credential pool",
    primitive: "secret-form",
    fields: [
      {
        id: "provider",
        label: "Provider",
        type: "select",
        required: true,
        options: HERMES_API_KEY_PROVIDERS.map((item) => ({
          value: item.value,
          label: item.label,
        })),
      },
      {
        id: "apiKey",
        label: "API Key",
        type: "secret",
        required: true,
      },
      {
        id: "label",
        label: "Label",
        type: "text",
        required: false,
        placeholder: "Optional pool entry label",
      },
    ],
    supportsAddSlot: true,
    remoteSupported: true,
  };

  return [...oauthMethods, apiKeyMethod];
}

async function resolveHermesPythonForScript(
  hermesExecutable: string,
  script: string,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<{ command: string; args: string[] }> {
  const nativeCmd = await nativeHermesPythonCommand(
    hermesExecutable,
    script,
    environment,
    CLI_MUTATION_TIMEOUT_MS,
    platform,
  ).catch(() => null);
  if (nativeCmd) {
    return { command: nativeCmd.command, args: nativeCmd.arguments };
  }

  const candidates = [
    (await venvPythonFromShim(hermesExecutable, platform)) ?? "",
    ...inventoryPythonCandidates(hermesExecutable, platform),
  ].filter((candidate, index, all) => candidate.length > 0 && all.indexOf(candidate) === index);

  for (const candidate of candidates) {
    try {
      await access(candidate);
      return { command: candidate, args: ["-I", "-c", script] };
    } catch {
      // Try next Python candidate.
    }
  }
  throw new Error("Could not locate Hermes Python runtime to store API key securely.");
}

async function defaultAddApiKeyViaPython(
  input: { provider: string; apiKey: string; label?: string },
  options: HermesAuthOptions,
): Promise<void> {
  const environment = { ...process.env, ...options.environment };
  const platform = options.platform ?? process.platform;
  const executable = resolveHermesExecutable({
    ...(options.command ? { command: options.command } : {}),
    environment,
    platform,
  });
  const { command, args } = await resolveHermesPythonForScript(
    executable,
    ADD_API_KEY_PYTHON_SCRIPT,
    environment,
    platform,
  );
  const payload = JSON.stringify({
    provider: input.provider,
    api_key: input.apiKey,
    ...(input.label ? { label: input.label } : {}),
  });

  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: path.dirname(command),
      env: environment,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finishResolve = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore already exited.
      }
      finishReject(new Error("Timed out saving Hermes API key"));
    }, CLI_MUTATION_TIMEOUT_MS);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      finishReject(error);
    });
    child.on("close", (code) => {
      if (code === 0) {
        finishResolve();
        return;
      }
      finishReject(
        new Error(
          conciseOutputError(
            stderr || stdout,
            `Failed to save Hermes API key (exit ${String(code)})`,
          ),
        ),
      );
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(payload, "utf8");
  });
}

function parsePoolAccountId(accountId: string): { provider: string; target: string } | null {
  if (!accountId.startsWith(POOL_ACCOUNT_PREFIX)) return null;
  const rest = accountId.slice(POOL_ACCOUNT_PREFIX.length);
  const separator = rest.lastIndexOf(":");
  if (separator <= 0 || separator >= rest.length - 1) return null;
  const provider = rest.slice(0, separator).trim();
  const target = rest.slice(separator + 1).trim();
  if (!provider || !target) return null;
  return { provider, target };
}

function buildActiveLoginSnapshot(
  session: ActiveHermesLogin,
  overrideState?: HarnessAuthActiveLogin["state"],
  overrideError?: string,
): HarnessAuthActiveLogin {
  const state = overrideState ?? session.state;
  const error = overrideError ?? session.error;
  return {
    loginId: session.loginId,
    methodId: session.methodId,
    primitive: session.primitive,
    state,
    ...(session.verificationUri ? { verificationUri: session.verificationUri } : {}),
    ...(session.userCode ? { userCode: session.userCode } : {}),
    ...(session.redirectUri ? { canSubmitCallback: true } : {}),
    ...(session.instructions ? { instructions: session.instructions } : {}),
    ...(error ? { error: clampString(error, 1024) } : {}),
  };
}

export function createHermesAuthCapability(options: HermesAuthOptions = {}): HarnessAuthCapability {
  const methods = buildHermesAuthMethods();
  let active: ActiveHermesLogin | null = null;
  let disposed = false;
  let startGeneration = 0;
  const loginReadyWaitMs = options.loginReadyWaitMs ?? LOGIN_READY_WAIT_MS;
  const callbackSettleWaitMs = options.callbackSettleWaitMs ?? CALLBACK_SETTLE_WAIT_MS;

  const effectiveEnv = (): NodeJS.ProcessEnv => ({
    ...process.env,
    ...options.environment,
  });

  const runCli = async (
    args: string[],
    timeoutMs: number,
  ): Promise<{ stdout: string; stderr: string }> => {
    if (options.runCli) return options.runCli(args, timeoutMs);
    const environment = effectiveEnv();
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
  };

  const spawnCli = (args: string[]): ChildProcess => {
    const environment = { ...effectiveEnv(), PYTHONUNBUFFERED: "1" };
    if (options.spawnCli) return options.spawnCli(args, environment);
    const platform = options.platform ?? process.platform;
    const executable = resolveHermesExecutable({
      ...(options.command ? { command: options.command } : {}),
      environment,
      platform,
    });
    const invocation = commandInvocation(executable, args, environment, platform);
    return spawn(invocation.command, invocation.arguments, {
      env: environment,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });
  };

  const inspectSolstice = (): Promise<HermesSolsticeStatus> =>
    options.inspectSolstice
      ? options.inspectSolstice()
      : inspectHermesSolsticeStatus({
          ...(options.command ? { command: options.command } : {}),
          ...(options.environment ? { environment: options.environment } : {}),
          ...(options.platform ? { platform: options.platform } : {}),
        });

  const stopSession = (target: ActiveHermesLogin): void => {
    clearTimeout(target.timer);
    if (!target.child.killed && target.child.exitCode === null) {
      try {
        target.child.kill("SIGTERM");
      } catch {
        // Ignore already exited.
      }
    }
    target.readyResolve?.();
    if (active === target) {
      active = null;
    }
  };

  const stopActive = (): void => {
    if (!active) return;
    stopSession(active);
  };

  const buildStatus = async (overrides?: {
    activeLogin?: HarnessAuthActiveLogin;
    error?: string;
    solstice?: HermesSolsticeStatus;
  }): Promise<HarnessAuthStatus> => {
    const environment = effectiveEnv();
    const [diskAccounts, solstice] = await Promise.all([
      readSanitizedHermesAuthAccounts(environment),
      overrides?.solstice ? Promise.resolve(overrides.solstice) : inspectSolstice(),
    ]);

    const accounts = [...diskAccounts];
    const hasGoogleAccount = accounts.some(
      (account) => account.provider?.toLowerCase() === HERMES_GOOGLE_PROVIDER_ID,
    );
    if (solstice.authenticated && !hasGoogleAccount && accounts.length < MAX_ACCOUNTS) {
      const label = solstice.accountLabel?.trim() || "Google AI Ultra";
      accounts.push({
        id: `${PROVIDER_ACCOUNT_PREFIX}${HERMES_GOOGLE_PROVIDER_ID}`,
        label: clampString(label, 320),
        ...(looksLikeEmail(label) ? { email: clampString(label, 320) } : {}),
        provider: HERMES_GOOGLE_PROVIDER_ID,
        authKind: "oauth",
        active: true,
        removable: true,
        switchable: false,
      });
    }

    const installProgress = getHermesInstallProgress();
    const activeAccount = accounts.find((account) => account.active) ?? accounts[0];
    const notInstalledError =
      !overrides?.error && solstice.phase === "hermes-not-installed"
        ? "Hermes CLI is not installed."
        : undefined;

    return harnessAuthStatusSchema.parse({
      harnessId: hermesHarnessId,
      mode: "coexistence",
      authenticated: accounts.length > 0,
      ...(activeAccount ? { activeAccountId: activeAccount.id } : {}),
      accounts,
      methods: solstice.phase === "hermes-not-installed" ? [] : methods,
      ...(overrides?.activeLogin ? { activeLogin: overrides.activeLogin } : {}),
      ...(installProgress ? { activeInstallation: installProgress.action, installProgress } : {}),
      ...(overrides?.error
        ? { error: clampString(overrides.error, 1024) }
        : notInstalledError
          ? { error: notInstalledError }
          : {}),
    });
  };

  const disposedStatus = (): HarnessAuthStatus =>
    harnessAuthStatusSchema.parse({
      harnessId: hermesHarnessId,
      mode: "coexistence",
      authenticated: false,
      accounts: [],
      methods: [],
      error: "Hermes auth capability is disposed.",
    });

  const startOAuthProcess = async (
    spec: HermesOAuthMethodSpec,
    label: string | undefined,
  ): Promise<HarnessAuthStatus> => {
    const generation = ++startGeneration;
    stopActive();

    let solsticeBefore: HermesSolsticeStatus | undefined;
    if (spec.provider === HERMES_GOOGLE_PROVIDER_ID) {
      solsticeBefore = await inspectSolstice();
      if (disposed) return disposedStatus();
      if (generation !== startGeneration) {
        return buildStatus({
          ...(active ? { activeLogin: buildActiveLoginSnapshot(active) } : {}),
        });
      }
      if (solsticeBefore.phase === "hermes-not-installed") {
        return buildStatus({
          solstice: solsticeBefore,
          error: "Hermes CLI is not installed.",
        });
      }
      const supported = isHermesVersionSupportedForGoogleUltra(solsticeBefore.hermesVersion);
      if (supported === false && !solsticeBefore.pluginInstalled) {
        return buildStatus({
          solstice: solsticeBefore,
          error: `Google AI Ultra requires Hermes Agent >= 0.23.6 (installed: ${solsticeBefore.hermesVersion ?? "unknown"}).`,
        });
      }
      if (!solsticeBefore.pluginInstalled) {
        try {
          await runCli(
            ["plugins", "install", "--force", "--yes-deps", "--enable", HERMES_GOOGLE_PLUGIN_ID],
            INSTALL_TIMEOUT_MS,
          );
          if (disposed) return disposedStatus();
          if (generation !== startGeneration) {
            return buildStatus({
              ...(active ? { activeLogin: buildActiveLoginSnapshot(active) } : {}),
            });
          }
          options.onMutated?.();
        } catch (error) {
          if (disposed) return disposedStatus();
          return buildStatus({
            error: conciseCliError(error, "Failed to install Hermes official google plugin"),
          });
        }
      }
    }

    if (disposed) return disposedStatus();
    if (generation !== startGeneration) {
      return buildStatus({
        ...(active ? { activeLogin: buildActiveLoginSnapshot(active) } : {}),
      });
    }

    const cliArgs =
      spec.provider === HERMES_GOOGLE_PROVIDER_ID
        ? ["auth", "add", HERMES_GOOGLE_PROVIDER_ID]
        : ["auth", "add", spec.provider, "--type", "oauth", "--no-browser"];
    if (label) {
      cliArgs.push("--label", label);
    }

    let child: ChildProcess;
    try {
      child = spawnCli(cliArgs);
    } catch (error) {
      return buildStatus({
        error: conciseCliError(error, `Failed to start ${spec.label} sign-in`),
      });
    }

    let readyResolve: (() => void) | undefined;
    const readyPromise = new Promise<void>((resolve) => {
      readyResolve = resolve;
    });

    const session: ActiveHermesLogin = {
      loginId: randomUUID(),
      methodId: spec.id,
      provider: spec.provider,
      primitive: spec.primitive,
      child,
      state: "starting",
      output: "",
      settled: false,
      timer: setTimeout(() => {
        if (active === session) {
          session.state = "failed";
          session.error = `${spec.label} sign-in timed out`;
          session.settled = true;
          if (!child.killed && child.exitCode === null) {
            child.kill("SIGTERM");
          }
          session.readyResolve?.();
        }
      }, LOGIN_MAX_LIFETIME_MS),
      ...(readyResolve ? { readyResolve } : {}),
    };
    session.timer.unref?.();
    active = session;

    const handleChunk = (chunk: Buffer): void => {
      session.output += chunk.toString("utf8");
      if (session.output.length > 32_768) {
        session.output = session.output.slice(-32_768);
      }
      const hints = extractHermesOAuthHints(session.output);
      if (hints.verificationUri) session.verificationUri = hints.verificationUri;
      if (hints.userCode) {
        session.userCode = hints.userCode;
        session.primitive = "device-code";
      }
      if (hints.redirectUri) session.redirectUri = hints.redirectUri;
      const readyForUser =
        session.primitive === "device-code"
          ? Boolean(session.verificationUri && session.userCode)
          : Boolean(session.verificationUri);
      if (session.state === "starting" && readyForUser) {
        session.state = "waiting";
        session.readyResolve?.();
      }
    };

    child.stdout?.on("data", handleChunk);
    child.stderr?.on("data", handleChunk);
    child.on("error", (error) => {
      clearTimeout(session.timer);
      session.state = "failed";
      session.error = error.message || `Failed to start ${spec.label} sign-in`;
      session.settled = true;
      session.readyResolve?.();
    });
    child.on("close", (code) => {
      clearTimeout(session.timer);
      session.settled = true;
      if (code === 0) {
        session.state = "succeeded";
        if (!disposed) options.onMutated?.();
      } else if (session.state !== "failed") {
        session.state = "failed";
        session.error = conciseOutputError(
          session.output,
          `${spec.label} sign-in did not complete (exit ${String(code)})`,
        );
      }
      session.readyResolve?.();
    });

    const waitTimer = setTimeout(() => session.readyResolve?.(), loginReadyWaitMs);
    waitTimer.unref?.();
    await readyPromise;
    clearTimeout(waitTimer);

    if (disposed) {
      stopSession(session);
      return disposedStatus();
    }
    if (active !== session) {
      stopSession(session);
      return buildStatus({
        ...(active ? { activeLogin: buildActiveLoginSnapshot(active) } : {}),
      });
    }

    if (session.state === "succeeded") {
      const snapshot = buildActiveLoginSnapshot(session, "succeeded");
      stopSession(session);
      return buildStatus({ activeLogin: snapshot });
    }
    if (session.state === "failed") {
      const failureError = session.error ?? `${spec.label} sign-in failed`;
      const snapshot = buildActiveLoginSnapshot(session, "failed", failureError);
      stopSession(session);
      return buildStatus({ activeLogin: snapshot, error: failureError });
    }
    if (session.state === "starting" && (session.verificationUri || session.userCode)) {
      session.state = "waiting";
    }
    return buildStatus({ activeLogin: buildActiveLoginSnapshot(session) });
  };

  return {
    dispose: () => {
      disposed = true;
      startGeneration += 1;
      stopActive();
    },

    async handle(params: HarnessAuthParams): Promise<HarnessAuthStatus> {
      if (disposed) {
        return disposedStatus();
      }
      if (params.action === "status") {
        if (active) {
          if (active.state === "succeeded") {
            stopActive();
            return buildStatus();
          }
          if (active.state === "failed") {
            const err = active.error;
            stopActive();
            return buildStatus(err ? { error: err } : undefined);
          }
          return buildStatus({ activeLogin: buildActiveLoginSnapshot(active) });
        }
        return buildStatus();
      }

      if (params.action === "loginStart") {
        const methodId = params.methodId.trim();

        if (methodId === API_KEY_METHOD_ID) {
          const provider = (params.options?.provider ?? "").trim();
          const apiKey = (params.secrets?.apiKey ?? params.secrets?.key ?? "").trim();
          const label = params.options?.label?.trim() || undefined;
          if (!provider) {
            return buildStatus({ error: "Provider is required." });
          }
          if (!apiKey) {
            return buildStatus({ error: "API key is required." });
          }
          try {
            if (options.addApiKeyViaPython) {
              await options.addApiKeyViaPython({
                provider,
                apiKey,
                ...(label ? { label } : {}),
              });
            } else {
              await defaultAddApiKeyViaPython(
                { provider, apiKey, ...(label ? { label } : {}) },
                options,
              );
            }
            options.onMutated?.();
            return await buildStatus();
          } catch (error) {
            const message =
              error instanceof HermesExecutableError
                ? error.message
                : conciseCliError(error, "Failed to save Hermes API key");
            return buildStatus({ error: message });
          }
        }

        const oauthSpec = HERMES_OAUTH_METHOD_SPECS.find((spec) => spec.id === methodId);
        if (!oauthSpec) {
          return buildStatus({ error: `Unsupported Hermes auth method '${methodId}'.` });
        }
        const label = params.options?.label?.trim() || undefined;
        return startOAuthProcess(oauthSpec, label);
      }

      if (params.action === "loginStatus") {
        if (!active || active.loginId !== params.loginId) {
          return buildStatus({
            ...(active ? { activeLogin: buildActiveLoginSnapshot(active) } : {}),
            error: "Hermes sign-in session is no longer active.",
          });
        }
        if (active.state === "succeeded") {
          const snapshot = buildActiveLoginSnapshot(active, "succeeded");
          stopActive();
          return buildStatus({ activeLogin: snapshot });
        }
        if (active.state === "failed") {
          const err = active.error ?? "Hermes sign-in failed";
          const snapshot = buildActiveLoginSnapshot(active, "failed", err);
          stopActive();
          return buildStatus({ activeLogin: snapshot, error: err });
        }
        return buildStatus({ activeLogin: buildActiveLoginSnapshot(active) });
      }

      if (params.action === "loginSubmit") {
        if (!active || active.loginId !== params.loginId) {
          return buildStatus({
            ...(active ? { activeLogin: buildActiveLoginSnapshot(active) } : {}),
            error: "No active Hermes OAuth session to deliver this callback to.",
          });
        }
        if (!active.redirectUri) {
          return buildStatus({
            activeLogin: buildActiveLoginSnapshot(active),
            error: "No active Hermes OAuth loopback callback listener to deliver this URL to.",
          });
        }
        let validated: URL;
        try {
          validated = validateStrictLoopbackCallbackUrl(params.input, active.redirectUri);
        } catch (error) {
          return buildStatus({
            activeLogin: buildActiveLoginSnapshot(active),
            error:
              error instanceof Error
                ? error.message
                : "Callback URL must match the active loopback redirect address.",
          });
        }
        validated.hostname = "127.0.0.1";
        try {
          if (options.relayCallback) {
            await options.relayCallback(validated.toString());
          } else {
            await fetch(validated.toString(), {
              method: "GET",
              redirect: "manual",
              signal: AbortSignal.timeout(CALLBACK_FETCH_TIMEOUT_MS),
            });
          }
          await new Promise((resolve) => setTimeout(resolve, callbackSettleWaitMs));
        } catch (error) {
          return buildStatus({
            activeLogin: buildActiveLoginSnapshot(active),
            error: conciseCliError(error, "Failed to deliver callback URL to Hermes"),
          });
        }

        if (active && active.state === "succeeded") {
          const snapshot = buildActiveLoginSnapshot(active, "succeeded");
          stopActive();
          return buildStatus({ activeLogin: snapshot });
        }
        if (active && active.state === "failed") {
          const err = active.error ?? "Hermes sign-in failed";
          const snapshot = buildActiveLoginSnapshot(active, "failed", err);
          stopActive();
          return buildStatus({ activeLogin: snapshot, error: err });
        }
        return buildStatus(active ? { activeLogin: buildActiveLoginSnapshot(active) } : undefined);
      }

      if (params.action === "loginCancel") {
        if (active && active.loginId === params.loginId) {
          stopActive();
        }
        return buildStatus();
      }

      if (params.action === "switchAccount") {
        const parsed = parsePoolAccountId(params.accountId);
        if (!parsed) {
          return buildStatus({
            error: "Only pooled Hermes credentials can be promoted to primary priority.",
          });
        }
        try {
          await runCli(
            ["auth", "priority", parsed.provider, parsed.target, "0"],
            CLI_MUTATION_TIMEOUT_MS,
          );
          options.onMutated?.();
          return await buildStatus();
        } catch (error) {
          return buildStatus({
            error: conciseCliError(error, `Failed to update priority for ${parsed.provider}`),
          });
        }
      }

      // params.action === "logout"
      const accountId = params.accountId?.trim();
      if (!accountId) {
        return buildStatus({ error: "Specify a Hermes credential or provider to sign out." });
      }
      stopActive();
      const poolTarget = parsePoolAccountId(accountId);
      try {
        if (poolTarget) {
          // Never pass --sub for built-in providers; `auth remove <provider> <target>` removes one pool row.
          await runCli(
            ["auth", "remove", poolTarget.provider, poolTarget.target],
            CLI_MUTATION_TIMEOUT_MS,
          );
        } else {
          const provider = accountId.startsWith(PROVIDER_ACCOUNT_PREFIX)
            ? accountId.slice(PROVIDER_ACCOUNT_PREFIX.length).trim()
            : accountId;
          if (!provider) {
            return buildStatus({ error: "Invalid Hermes provider identifier." });
          }
          await runCli(["auth", "logout", provider], CLI_MUTATION_TIMEOUT_MS);
        }
        options.onMutated?.();
        return await buildStatus();
      } catch (error) {
        return buildStatus({
          error: conciseCliError(error, "Failed to remove Hermes credential"),
        });
      }
    },
  };
}
