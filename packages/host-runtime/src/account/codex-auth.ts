import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Writable } from "node:stream";
import { isDeepStrictEqual } from "node:util";

import {
  createAuthSlotStore,
  validateLoopbackCallbackUrl,
  type AuthSlotIndex,
  type AuthSlotMetadata,
  type AuthSlotStore,
  type HarnessAuthCapability,
  type HarnessAuthPreflightResult,
} from "@codexhost/harness-adapter";
import type { JsonObject } from "@codexhost/protocol-core";
import {
  CODEX_STANDBY_AUTH_EXPIRED_SUMMARY,
  HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE,
  harnessAuthStatusSchema,
  harnessIdSchema,
  type AccountCreditsSnapshot,
  type HarnessAuthAccount,
  type HarnessAuthActiveLogin,
  type HarnessAuthMethod,
  type HarnessAuthParams,
  type HarnessAuthStatus,
} from "@codexhost/shared-contracts";
import { z } from "zod";

import { CodexRuntime } from "../codex-runtime/codex-runtime.js";
import {
  spawnOfficialAppServerConnection,
  type OfficialAppServerConnection,
} from "../official-app-server-connection.js";
import { sanitizeAuthErrorText } from "./auth-error-sanitize.js";
import {
  assertCodexSlotAuthCompleteForSwitch,
  resolveEffectiveCodexCredentialStoreMode,
  rollbackCodexAccountSwitch,
  unsupportedCodexStoreErrorMessage,
  verifyOfficialCodexAccountResponse,
} from "./codex-auth-verification.js";
import { parseCodexCredentialPayload } from "./codex-credential-export.js";
import {
  CODEX_WHAM_RESET_CREDITS_TIMEOUT_MS,
  CODEX_WHAM_USAGE_TIMEOUT_MS,
  fetchCodexWhamUsage,
  type CodexWhamUsageResult,
} from "./codex-wham-client.js";

export const CODEX_HARNESS_ID = harnessIdSchema.parse("codex");
export const CODEX_DEVICE_CODE_METHOD_ID = "chatgpt-device-code";
export const CODEX_BROWSER_OAUTH_METHOD_ID = "chatgpt-browser";
export const CODEX_API_KEY_METHOD_ID = "api-key";

const AUTH_FILE_NAME = "auth.json";
const CONFIG_FILE_NAME = "config.toml";
const STATE_WAL_FILE_NAME = "state_5.sqlite-wal";
const DEFAULT_ISSUER = "https://auth.openai.com";
const DEFAULT_INTERRUPT_GRACE_MS = 1_500;
const DEFAULT_LOGIN_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_WAL_CONFLICT_WINDOW_MS = 60_000;
const DEFAULT_CALLBACK_SETTLE_WAIT_MS = 3_000;
const CALLBACK_FETCH_TIMEOUT_MS = 10_000;
const DEFAULT_STANDBY_REFRESH_CACHE_TTL_MS = 60_000;
const DEFAULT_STANDBY_REFRESH_STAGGER_MS = 50;
const DEFAULT_STANDBY_REFRESH_CONCURRENCY = 2;
const DEFAULT_STANDBY_RATE_LIMIT_COOLDOWN_MS = 60_000;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const ALLOWED_SUCCESS_REDIRECT_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

const CONFLICTING_ENV_KEYS = [
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "CODEX_AUTH_TOKEN",
  "CODEX_ACCESS_TOKEN",
] as const;

const ISOLATED_LOGIN_ENV_ALLOWLIST = new Set([
  "HOME",
  "USERPROFILE",
  "SYSTEMROOT",
  "WINDIR",
  "PATH",
  "TMP",
  "TEMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
]);

export const CODEX_AUTH_METHODS: readonly HarnessAuthMethod[] = [
  {
    id: CODEX_BROWSER_OAUTH_METHOD_ID,
    label: "ChatGPT (Browser OAuth)",
    description:
      "Sign in with a ChatGPT account in your browser. Works locally via automatic loopback callback, or paste the callback URL over remote Web.",
    primitive: "browser-oauth",
    supportsAddSlot: true,
    remoteSupported: true,
  },
  {
    id: CODEX_DEVICE_CODE_METHOD_ID,
    label: "ChatGPT (Device Code)",
    description:
      "Sign in with a ChatGPT account using a one-time device code. Works locally and over remote Web.",
    primitive: "device-code",
    supportsAddSlot: true,
    remoteSupported: true,
  },
  {
    id: CODEX_API_KEY_METHOD_ID,
    label: "OpenAI API Key",
    description: "Authenticate using an OpenAI API key stored in Codex auth.json.",
    primitive: "secret-form",
    supportsAddSlot: true,
    remoteSupported: true,
    fields: [
      {
        id: "apiKey",
        label: "API Key",
        type: "secret",
        placeholder: "sk-...",
        required: true,
      },
    ],
  },
];

export interface CodexAuthQuotaSnapshot {
  readonly cachedCredits?: AccountCreditsSnapshot;
  readonly cachedQuotaUpdatedAt?: string;
}

export interface CodexAuthRuntimeOwner {
  readonly running: boolean;
  readonly activeThreadIds: readonly string[];
  activeTurnId(threadId: string): string | undefined;
  controlRequest(method: string, params: JsonObject): Promise<JsonObject>;
  onTurnCompleted(listener: (threadId: string, turn: JsonObject) => void): () => void;
}

export interface CodexAuthMaintenanceControl {
  start(options?: { readonly publishReady?: boolean }): Promise<void>;
  publishReady?(): void;
  stop(): Promise<void>;
}

export interface CodexAuthScope {
  readonly owner: CodexAuthRuntimeOwner;
  readonly closed: boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
  withMaintenance?<T>(operation: (control: CodexAuthMaintenanceControl) => Promise<T>): Promise<T>;
}

export interface CodexAuthHandleOutcome {
  readonly status: HarnessAuthStatus;
  readonly authChanged: boolean;
  readonly liveChanged: boolean;
}

export interface CodexAuthCapability extends HarnessAuthCapability {
  handleWithOutcome?(params: HarnessAuthParams): Promise<CodexAuthHandleOutcome>;
}

export interface CodexAuthControllerOptions {
  readonly codexHome: string;
  readonly authSlotsDir: string;
  readonly scope: CodexAuthScope;
  readonly environment?: () => NodeJS.ProcessEnv;
  readonly resolveCodexExecutable: () => string | undefined | Promise<string | undefined>;
  readonly readObservedQuota?: () => CodexAuthQuotaSnapshot | null | undefined;
  readonly spawnLoginConnection?: (input: {
    stockCodexPath: string;
    arguments: string[];
    cwd: string;
    environment: NodeJS.ProcessEnv;
  }) => OfficialAppServerConnection;
  readonly now?: () => Date;
  readonly fetch?: typeof globalThis.fetch;
  readonly loginTimeoutMs?: number;
  readonly callbackSettleWaitMs?: number;
  readonly interruptGraceMs?: number;
  readonly externalWalConflictWindowMs?: number;
  readonly standbyRefreshCacheTtlMs?: number;
  readonly standbyRefreshStaggerMs?: number;
  readonly standbyRefreshConcurrency?: number;
  readonly standbyRefreshTimeoutMs?: number;
  readonly standbyResetCreditsTimeoutMs?: number;
  readonly standbyRefreshRetryDelayMs?: number;
  readonly configReadTimeoutMs?: number;
  readonly diagnosticOutput?: Writable;
}

export type ParsedCodexAuth =
  | {
      readonly kind: "chatgpt";
      readonly slotId: string;
      readonly label: string;
      readonly email?: string;
      readonly plan?: string;
      readonly accountId?: string;
      readonly sub?: string;
      readonly issuer: string;
      readonly authKind: "chatgpt";
      readonly provider: "openai";
      readonly extra?: Record<string, string>;
    }
  | {
      readonly kind: "api-key";
      readonly slotId: string;
      readonly label: string;
      readonly authKind: "api-key";
      readonly provider: "openai";
    };

interface ActiveCodexLogin {
  readonly loginId: string;
  readonly methodId: typeof CODEX_DEVICE_CODE_METHOD_ID | typeof CODEX_BROWSER_OAUTH_METHOD_ID;
  readonly primitive: "device-code" | "browser-oauth";
  readonly tmpDir: string;
  readonly addAsNewSlot: boolean;
  readonly force: boolean;
  readonly expiresAt: string;
  readonly runtime: CodexRuntime;
  readonly timeout: ReturnType<typeof setTimeout>;
  readonly completionPromise: Promise<void>;
  readonly resolveCompletion: () => void;
  state: HarnessAuthActiveLogin["state"];
  serverLoginId?: string;
  verificationUri?: string;
  expectedRedirectUri?: string;
  userCode?: string;
  error?: string;
  interruptedTurnCount?: number;
  authChanged: boolean;
  liveChanged: boolean;
  outcomeReported: boolean;
  cancelled: boolean;
  closed: boolean;
  finalizing?: Promise<void>;
}

const loginCompletedParamsSchema = z.object({
  loginId: z.string().min(1),
  success: z.boolean(),
  error: z.string().nullable().optional(),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeIssuer(value: unknown): string | undefined {
  const raw = nonEmptyString(value);
  if (!raw) return undefined;
  return raw.replace(/\/+$/u, "");
}

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function decodeJwtPayload(token: unknown): Record<string, unknown> | null {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function maskApiKeyLabel(normalizedKey: string): string {
  if (normalizedKey.length >= 4) {
    return `API Key (…${normalizedKey.slice(-4)})`;
  }
  return "API Key";
}

function parseValidatedLoginUrl(candidate: unknown): string | undefined {
  const raw = nonEmptyString(candidate);
  if (!raw || raw.length > 2048) return undefined;
  try {
    const parsed = new URL(raw);
    if (
      (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
      parsed.username !== "" ||
      parsed.password !== ""
    ) {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function extractLoopbackRedirectUri(authUrl: string): string | undefined {
  try {
    const parsed = new URL(authUrl);
    const redirectUri = nonEmptyString(parsed.searchParams.get("redirect_uri"));
    if (!redirectUri) return undefined;
    const redirect = new URL(redirectUri);
    const host = redirect.hostname.toLowerCase();
    if (
      redirect.protocol === "http:" &&
      (host === "localhost" || host === "127.0.0.1") &&
      redirect.username === "" &&
      redirect.password === ""
    ) {
      return redirect.toString();
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function effectiveHttpPort(url: URL): string {
  return url.port || (url.protocol === "http:" ? "80" : "");
}

function resolveLoopbackSuccessRedirectUrl(locationHeader: string | null, callbackUrl: URL): URL {
  const rawLocation = locationHeader?.trim() ?? "";
  if (!rawLocation) {
    throw new Error("Local OAuth callback redirect is missing a Location header");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawLocation, callbackUrl);
  } catch {
    throw new Error("Local OAuth callback redirect Location is invalid");
  }
  if (parsed.protocol !== "http:") {
    throw new Error("Local OAuth callback redirect must use the http scheme");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("Local OAuth callback redirect must not include credentials");
  }
  if (!ALLOWED_SUCCESS_REDIRECT_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error("Local OAuth callback redirect must target a loopback host");
  }
  if (effectiveHttpPort(parsed) !== effectiveHttpPort(callbackUrl)) {
    throw new Error("Local OAuth callback redirect port does not match the active login listener");
  }
  if (parsed.pathname !== "/success") {
    throw new Error("Local OAuth callback redirect path must be /success");
  }
  const target = new URL(callbackUrl.origin);
  target.hostname = "127.0.0.1";
  target.pathname = "/success";
  target.search = parsed.search;
  target.hash = "";
  return target;
}

function createExternalConflictError(message: string): Error & { code: number } {
  return Object.assign(new Error(message), {
    code: HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE,
  });
}

function conflictingEnvErrorMessage(vars: readonly string[]): string {
  return `Cannot modify live Codex credentials while environment variable override (${vars.join(", ")}) is set.`;
}

function detectConflictingEnvVars(env: NodeJS.ProcessEnv): string[] {
  const found: string[] = [];
  for (const key of CONFLICTING_ENV_KEYS) {
    if (nonEmptyString(env[key]) !== undefined) {
      found.push(key);
    }
  }
  return found;
}

/**
 * Parses the root-level `cli_auth_credentials_store` key from `$CODEX_HOME/config.toml`.
 * Defaults to `"file"` when the file or key is absent.
 */
export async function readCodexCredentialStoreMode(codexHome: string): Promise<string> {
  const configPath = path.join(codexHome, CONFIG_FILE_NAME);
  let content: string;
  try {
    content = await readFile(configPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return "file";
    }
    throw error;
  }
  const lines = content.split(/\r?\n/u);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    // Stop at the first TOML [table] section; cli_auth_credentials_store is a root key.
    if (trimmed.startsWith("[")) break;
    const match = /^cli_auth_credentials_store\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(?:#.*)?$/u.exec(
      trimmed,
    );
    if (match) {
      const value = (match[1] ?? match[2] ?? "").trim().toLowerCase();
      return value || "file";
    }
  }
  return "file";
}

/**
 * Inspects raw Codex `auth.json` bytes and derives a stable identity key and sanitized display
 * metadata without ever retaining or returning plaintext secrets.
 */
export function parseCodexAuthBytes(raw: Buffer): ParsedCodexAuth | null {
  const text = raw.toString("utf8").trim();
  if (!text) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Codex auth.json contains invalid JSON");
  }
  if (!isRecord(parsed)) {
    throw new Error("Codex auth.json must contain a JSON object");
  }

  const rawApiKey = nonEmptyString(parsed.OPENAI_API_KEY);
  if (rawApiKey) {
    const slotId = `apikey-${sha256Hex(`apikey\0${rawApiKey}`).slice(0, 24)}`;
    return {
      kind: "api-key",
      slotId,
      label: maskApiKeyLabel(rawApiKey),
      authKind: "api-key",
      provider: "openai",
    };
  }

  const authMode = nonEmptyString(parsed.auth_mode)?.toLowerCase();
  if (authMode && authMode !== "chatgpt") return null;

  const tokens = isRecord(parsed.tokens) ? parsed.tokens : null;
  if (!tokens) return null;
  const accessToken = nonEmptyString(tokens.access_token);
  const idToken = nonEmptyString(tokens.id_token);
  const refreshToken = nonEmptyString(tokens.refresh_token);
  if (!accessToken || (!refreshToken && !idToken)) return null;

  const idClaims = decodeJwtPayload(idToken);
  const accessClaims = decodeJwtPayload(accessToken);
  const idAuth =
    idClaims && isRecord(idClaims["https://api.openai.com/auth"])
      ? idClaims["https://api.openai.com/auth"]
      : null;
  const accessAuth =
    accessClaims && isRecord(accessClaims["https://api.openai.com/auth"])
      ? accessClaims["https://api.openai.com/auth"]
      : null;
  const idProfile =
    idClaims && isRecord(idClaims["https://api.openai.com/profile"])
      ? idClaims["https://api.openai.com/profile"]
      : null;
  const accessProfile =
    accessClaims && isRecord(accessClaims["https://api.openai.com/profile"])
      ? accessClaims["https://api.openai.com/profile"]
      : null;

  const issuer =
    normalizeIssuer(idClaims?.iss) ?? normalizeIssuer(accessClaims?.iss) ?? DEFAULT_ISSUER;
  const sub = nonEmptyString(idClaims?.sub) ?? nonEmptyString(accessClaims?.sub);
  const accountId =
    nonEmptyString(tokens.account_id) ??
    nonEmptyString(idAuth?.chatgpt_account_id) ??
    nonEmptyString(accessAuth?.chatgpt_account_id);
  const email =
    nonEmptyString(idClaims?.email) ??
    nonEmptyString(accessClaims?.email) ??
    nonEmptyString(idProfile?.email) ??
    nonEmptyString(accessProfile?.email);
  const plan = (
    nonEmptyString(idAuth?.chatgpt_plan_type) ?? nonEmptyString(accessAuth?.chatgpt_plan_type)
  )?.toLowerCase();

  let keyMaterial: string;
  if (sub || accountId) {
    keyMaterial = `chatgpt\0${issuer}\0${sub ?? ""}\0${accountId ?? ""}`;
  } else if (email) {
    keyMaterial = `chatgpt\0${issuer}\0email\0${email.toLowerCase()}`;
  } else {
    keyMaterial = `chatgpt\0${issuer}\0token\0${refreshToken ?? accessToken ?? idToken ?? ""}`;
  }

  const slotId = `chatgpt-${sha256Hex(keyMaterial).slice(0, 24)}`;
  const extra = accountId ? { accountId } : undefined;
  return {
    kind: "chatgpt",
    slotId,
    label: email ?? "ChatGPT Account",
    ...(email ? { email } : {}),
    ...(plan ? { plan } : {}),
    ...(accountId ? { accountId } : {}),
    ...(sub ? { sub } : {}),
    issuer,
    authKind: "chatgpt",
    provider: "openai",
    ...(extra ? { extra } : {}),
  };
}

function buildSlotMetadata(
  parsed: ParsedCodexAuth,
  updatedAt: string,
  existing?: AuthSlotMetadata,
  quota?: CodexAuthQuotaSnapshot | null,
): AuthSlotMetadata {
  const cachedCredits = quota?.cachedCredits ?? existing?.cachedCredits;
  const cachedQuotaUpdatedAt = quota?.cachedQuotaUpdatedAt ?? existing?.cachedQuotaUpdatedAt;
  const cachedQuotaSummary = existing?.cachedQuotaSummary;
  const cachedBalance = existing?.cachedBalance;

  if (parsed.kind === "api-key") {
    return {
      id: parsed.slotId,
      label: parsed.label,
      provider: parsed.provider,
      authKind: parsed.authKind,
      updatedAt,
      ...(cachedQuotaSummary ? { cachedQuotaSummary } : {}),
      ...(cachedCredits ? { cachedCredits } : {}),
      ...(cachedBalance ? { cachedBalance } : {}),
      ...(cachedQuotaUpdatedAt ? { cachedQuotaUpdatedAt } : {}),
    };
  }

  return {
    id: parsed.slotId,
    label: parsed.label,
    ...(parsed.email ? { email: parsed.email } : existing?.email ? { email: existing.email } : {}),
    ...(parsed.plan ? { plan: parsed.plan } : existing?.plan ? { plan: existing.plan } : {}),
    provider: parsed.provider,
    authKind: parsed.authKind,
    updatedAt,
    ...(cachedQuotaSummary ? { cachedQuotaSummary } : {}),
    ...(cachedCredits ? { cachedCredits } : {}),
    ...(cachedBalance ? { cachedBalance } : {}),
    ...(cachedQuotaUpdatedAt ? { cachedQuotaUpdatedAt } : {}),
    ...(parsed.extra ? { extra: parsed.extra } : existing?.extra ? { extra: existing.extra } : {}),
  };
}

async function atomicWritePrivateFile(filePath: string, content: Buffer | string): Promise<void> {
  const directory = path.dirname(filePath);
  await mkdir(directory, { recursive: true });
  try {
    const existing = await lstat(filePath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`Refusing to overwrite non-regular file: ${path.basename(filePath)}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  const temporary = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  await handle.close();
  try {
    await rename(temporary, filePath);
    if (process.platform !== "win32") {
      await chmod(filePath, 0o600);
    }
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

function sanitizeLoginFailureMessage(raw: unknown, fallback: string): string {
  return sanitizeAuthErrorText(raw, { fallback });
}

function standbyQuotaMetadataEquals(a: AuthSlotMetadata, b: AuthSlotMetadata): boolean {
  return (
    a.cachedQuotaSummary === b.cachedQuotaSummary &&
    a.cachedQuotaUpdatedAt === b.cachedQuotaUpdatedAt &&
    a.plan === b.plan &&
    isDeepStrictEqual(a.cachedCredits ?? null, b.cachedCredits ?? null)
  );
}

interface StandbyRefreshOutcome {
  readonly result: CodexWhamUsageResult;
  readonly generation: number;
  readonly fingerprint: string;
}

/**
 * Native Codex multi-account authentication controller implementing `HarnessAuthCapability`.
 * Manages isolated credential slots under `<authSlotsDir>/codex` and swaps live
 * `$CODEX_HOME/auth.json` atomically around `OfficialRuntimeScope` restarts.
 */
export class CodexAuthController implements CodexAuthCapability {
  readonly #codexHome: string;
  readonly #authJsonPath: string;
  readonly #store: AuthSlotStore;
  readonly #scope: CodexAuthScope;
  readonly #environment: () => NodeJS.ProcessEnv;
  readonly #resolveCodexExecutable: () => string | undefined | Promise<string | undefined>;
  readonly #readObservedQuota: (() => CodexAuthQuotaSnapshot | null | undefined) | undefined;
  readonly #spawnLoginConnection: CodexAuthControllerOptions["spawnLoginConnection"];
  readonly #now: () => Date;
  readonly #fetch: typeof globalThis.fetch;
  readonly #loginTimeoutMs: number;
  readonly #callbackSettleWaitMs: number;
  readonly #interruptGraceMs: number;
  readonly #externalWalConflictWindowMs: number;
  readonly #standbyRefreshCacheTtlMs: number;
  readonly #standbyRefreshStaggerMs: number;
  readonly #standbyRefreshConcurrency: number;
  readonly #standbyRefreshTimeoutMs: number;
  readonly #standbyResetCreditsTimeoutMs: number;
  readonly #standbyRefreshRetryDelayMs: number | undefined;
  readonly #configReadTimeoutMs: number | undefined;
  readonly #diagnosticOutput: Writable | undefined;
  readonly #standbySlotGeneration = new Map<string, number>();
  readonly #standbyRefreshInFlight = new Map<
    string,
    {
      readonly generation: number;
      readonly promise: Promise<StandbyRefreshOutcome | undefined>;
    }
  >();
  readonly #standbyRefreshCache = new Map<
    string,
    {
      readonly cachedAtMs: number;
      readonly result: CodexWhamUsageResult;
      readonly generation: number;
      readonly fingerprint: string;
    }
  >();
  readonly #standbyRetryAfterUntil = new Map<string, number>();
  #activeLogin: ActiveCodexLogin | undefined;
  #disposed = false;

  constructor(options: CodexAuthControllerOptions) {
    this.#codexHome = path.resolve(options.codexHome);
    this.#authJsonPath = path.join(this.#codexHome, AUTH_FILE_NAME);
    this.#now = options.now ?? (() => new Date());
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#store = createAuthSlotStore({
      harnessId: CODEX_HARNESS_ID,
      authSlotsDir: options.authSlotsDir,
      now: this.#now,
    });
    this.#scope = options.scope;
    this.#environment = options.environment ?? (() => process.env);
    this.#resolveCodexExecutable = options.resolveCodexExecutable;
    this.#readObservedQuota = options.readObservedQuota;
    this.#spawnLoginConnection = options.spawnLoginConnection;
    this.#loginTimeoutMs = options.loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
    this.#callbackSettleWaitMs = options.callbackSettleWaitMs ?? DEFAULT_CALLBACK_SETTLE_WAIT_MS;
    this.#interruptGraceMs = options.interruptGraceMs ?? DEFAULT_INTERRUPT_GRACE_MS;
    this.#externalWalConflictWindowMs =
      options.externalWalConflictWindowMs ?? DEFAULT_WAL_CONFLICT_WINDOW_MS;
    this.#standbyRefreshCacheTtlMs =
      options.standbyRefreshCacheTtlMs ?? DEFAULT_STANDBY_REFRESH_CACHE_TTL_MS;
    this.#standbyRefreshStaggerMs =
      options.standbyRefreshStaggerMs ?? DEFAULT_STANDBY_REFRESH_STAGGER_MS;
    this.#standbyRefreshConcurrency = Math.min(
      3,
      Math.max(1, options.standbyRefreshConcurrency ?? DEFAULT_STANDBY_REFRESH_CONCURRENCY),
    );
    this.#standbyRefreshTimeoutMs = options.standbyRefreshTimeoutMs ?? CODEX_WHAM_USAGE_TIMEOUT_MS;
    this.#standbyResetCreditsTimeoutMs =
      options.standbyResetCreditsTimeoutMs ?? CODEX_WHAM_RESET_CREDITS_TIMEOUT_MS;
    this.#standbyRefreshRetryDelayMs = options.standbyRefreshRetryDelayMs;
    this.#configReadTimeoutMs = options.configReadTimeoutMs;
    this.#diagnosticOutput = options.diagnosticOutput;
  }

  #resolveCredentialStoreMode() {
    return resolveEffectiveCodexCredentialStoreMode({
      owner: this.#scope.owner,
      readConfigTomlMode: () => readCodexCredentialStoreMode(this.#codexHome),
      ...(this.#configReadTimeoutMs !== undefined ? { timeoutMs: this.#configReadTimeoutMs } : {}),
    });
  }

  async preflightMutation(params: HarnessAuthParams): Promise<HarnessAuthPreflightResult | void> {
    if (
      params.action !== "switchAccount" &&
      params.action !== "logout" &&
      params.action !== "loginStart"
    ) {
      return undefined;
    }

    const store = await this.#resolveCredentialStoreMode();
    if (store.mode !== "file") {
      throw new Error(unsupportedCodexStoreErrorMessage(store.mode, store.source));
    }

    const index = await this.#store.readIndex();
    const liveRaw = await this.#readLiveAuthRaw();
    const liveAuth = liveRaw ? parseCodexAuthBytes(liveRaw) : null;
    const activeSlotId = liveAuth?.slotId ?? index.activeSlotId;

    if (params.action === "switchAccount") {
      this.#assertNoEnvOverride();
      if (!index.slots.some((slot) => slot.id === params.accountId)) {
        throw new Error("Codex account slot not found");
      }
      if (activeSlotId === params.accountId && liveAuth?.slotId === params.accountId) {
        return { mutatesLiveCredential: false };
      }
      await this.#assertNoExternalConflict(params.force === true, index.activeSlotId, liveAuth);
      return { mutatesLiveCredential: true };
    }

    if (params.action === "logout") {
      const isStandby = Boolean(params.accountId && params.accountId !== activeSlotId);
      if (isStandby) {
        return { mutatesLiveCredential: false };
      }
      this.#assertNoEnvOverride();
      await this.#assertNoExternalConflict(params.force === true, index.activeSlotId, liveAuth);
      return { mutatesLiveCredential: true };
    }

    // loginStart
    const willActivate = liveAuth === null || params.addAsNewSlot !== true;
    if (willActivate) {
      this.#assertNoEnvOverride();
      await this.#assertNoExternalConflict(params.force === true, index.activeSlotId, liveAuth);
    }
    return { mutatesLiveCredential: willActivate };
  }

  async handle(params: HarnessAuthParams): Promise<HarnessAuthStatus> {
    const outcome = await this.handleWithOutcome(params);
    return outcome.status;
  }

  async handleWithOutcome(params: HarnessAuthParams): Promise<CodexAuthHandleOutcome> {
    if (this.#disposed) {
      throw new Error("Codex authentication controller has been disposed");
    }
    switch (params.action) {
      case "status": {
        let authChanged = false;
        if (params.refresh) {
          authChanged = await this.#refreshStandbySlotsQuota({
            ...(params.accountId ? { targetAccountId: params.accountId } : {}),
            ...(params.skipAccountIds ? { skipAccountIds: params.skipAccountIds } : {}),
          });
        }
        return {
          status: await this.#store.withLock(() => this.#buildStatusLocked()),
          authChanged,
          liveChanged: false,
        };
      }
      case "switchAccount":
        return this.#store.withLock(() =>
          this.#switchAccountLocked(params.accountId, params.force === true),
        );
      case "logout":
        return this.#store.withLock(() =>
          this.#logoutLocked(params.accountId, params.force === true),
        );
      case "loginStart":
        return this.#handleLoginStart(params);
      case "loginStatus":
        return this.#handleLoginStatus(params.loginId);
      case "loginCancel":
        return {
          status: await this.#handleLoginCancel(params.loginId),
          authChanged: false,
          liveChanged: false,
        };
      case "loginSubmit":
        return this.#handleLoginSubmit(params.loginId, params.input);
    }
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    const login = this.#activeLogin;
    this.#activeLogin = undefined;
    if (login) {
      login.cancelled = true;
      await this.#cleanupLogin(login);
      login.resolveCompletion();
    }
  }

  #currentSlotGeneration(slotId: string): number {
    return this.#standbySlotGeneration.get(slotId) ?? 0;
  }

  #invalidateStandbySlotState(slotId: string): void {
    this.#standbySlotGeneration.set(slotId, this.#currentSlotGeneration(slotId) + 1);
    this.#standbyRefreshInFlight.delete(slotId);
    this.#standbyRefreshCache.delete(slotId);
    this.#standbyRetryAfterUntil.delete(slotId);
  }

  #assertNoEnvOverride(): void {
    const vars = detectConflictingEnvVars(this.#environment());
    if (vars.length > 0) {
      throw new Error(conflictingEnvErrorMessage(vars));
    }
  }

  async #readLiveAuthRaw(): Promise<Buffer | null> {
    try {
      const stats = await lstat(this.#authJsonPath);
      if (stats.isSymbolicLink() || !stats.isFile()) {
        throw new Error("Codex auth.json must be a regular file");
      }
      return await readFile(this.#authJsonPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw error;
    }
  }

  async #assertNoExternalConflict(
    force: boolean,
    recordedActiveSlotId: string | undefined,
    liveAuth: ParsedCodexAuth | null,
  ): Promise<void> {
    if (force) return;

    // Never raise a WAL conflict against our own running OfficialRuntimeScope owner.
    if (!this.#scope.owner.running) {
      const walPath = path.join(this.#codexHome, STATE_WAL_FILE_NAME);
      try {
        const walStats = await stat(walPath);
        const ageMs = this.#now().getTime() - walStats.mtimeMs;
        if (walStats.size > 0 && ageMs <= this.#externalWalConflictWindowMs) {
          throw createExternalConflictError(
            "Another Codex process recently wrote to state_5.sqlite-wal. Retry with force to switch anyway.",
          );
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
    }

    // Detect unexpected external identity switch in auth.json (same-account token refresh is allowed).
    if (recordedActiveSlotId && liveAuth && liveAuth.slotId !== recordedActiveSlotId) {
      throw createExternalConflictError(
        "Codex auth.json was changed externally to another account. Retry with force to switch anyway.",
      );
    }
  }

  async #syncLiveAuthLocked(): Promise<{ index: AuthSlotIndex; liveAuth: ParsedCodexAuth | null }> {
    const index = await this.#store.readIndex();
    const liveRaw = await this.#readLiveAuthRaw();
    const liveAuth = liveRaw ? parseCodexAuthBytes(liveRaw) : null;

    if (!liveRaw || !liveAuth) {
      if (index.activeSlotId !== undefined) {
        delete index.activeSlotId;
        await this.#store.writeIndex(index);
      }
      return { index, liveAuth: null };
    }

    const existingIndex = index.slots.findIndex((entry) => entry.id === liveAuth.slotId);
    const existingSlot = existingIndex >= 0 ? index.slots[existingIndex] : undefined;

    let slotBytesMatch = false;
    if (existingSlot) {
      try {
        const storedFiles = await this.#store.readSlotFiles(liveAuth.slotId);
        const storedAuth = storedFiles[AUTH_FILE_NAME];
        slotBytesMatch = storedAuth !== undefined && storedAuth.equals(liveRaw);
      } catch {
        slotBytesMatch = false;
      }
    }

    if (!slotBytesMatch) {
      await this.#store.writeSlotFiles(liveAuth.slotId, { [AUTH_FILE_NAME]: liveRaw });
      this.#invalidateStandbySlotState(liveAuth.slotId);
    } else if (index.activeSlotId !== liveAuth.slotId) {
      this.#invalidateStandbySlotState(liveAuth.slotId);
    }

    const existingWithoutStaleExpired =
      (!slotBytesMatch || index.activeSlotId !== liveAuth.slotId) &&
      existingSlot?.cachedQuotaSummary === CODEX_STANDBY_AUTH_EXPIRED_SUMMARY
        ? (({ cachedQuotaSummary: _dropped, ...rest }) => rest)(existingSlot)
        : existingSlot;

    const updatedMetadata = buildSlotMetadata(
      liveAuth,
      !existingSlot || !slotBytesMatch ? this.#now().toISOString() : existingSlot.updatedAt,
      existingWithoutStaleExpired,
    );

    const metadataChanged =
      !existingSlot ||
      existingSlot.label !== updatedMetadata.label ||
      existingSlot.email !== updatedMetadata.email ||
      existingSlot.plan !== updatedMetadata.plan ||
      existingSlot.authKind !== updatedMetadata.authKind ||
      existingSlot.cachedQuotaSummary !== updatedMetadata.cachedQuotaSummary ||
      existingSlot.updatedAt !== updatedMetadata.updatedAt ||
      JSON.stringify(existingSlot.extra ?? null) !== JSON.stringify(updatedMetadata.extra ?? null);

    if (metadataChanged || index.activeSlotId !== liveAuth.slotId) {
      if (existingIndex >= 0) {
        index.slots[existingIndex] = updatedMetadata;
      } else {
        index.slots.push(updatedMetadata);
      }
      index.activeSlotId = liveAuth.slotId;
      await this.#store.writeIndex(index);
    }

    return { index, liveAuth };
  }

  async #buildStatusLocked(options?: {
    readonly interruptedTurnCount?: number;
    readonly activeLoginOverride?: HarnessAuthActiveLogin;
  }): Promise<HarnessAuthStatus> {
    const store = await this.#resolveCredentialStoreMode();
    const storeMode = store.mode;
    const envVars = detectConflictingEnvVars(this.#environment());

    let index: AuthSlotIndex;
    let statusError: string | undefined;
    let liveAuthenticated = false;

    if (storeMode !== "file") {
      statusError = unsupportedCodexStoreErrorMessage(storeMode, store.source);
      index = await this.#store.readIndex();
      // Never touch Keychain. If official runtime is already running, check live identity read-only.
      if (this.#scope.owner.running) {
        try {
          const read = await this.#scope.owner.controlRequest("account/read", {
            refreshToken: false,
          });
          if (isRecord(read.result) && isRecord(read.result.account)) {
            liveAuthenticated = true;
          }
        } catch {
          // Keep status read-only and non-throwing.
        }
      }
    } else {
      try {
        const synced = await this.#syncLiveAuthLocked();
        index = synced.index;
        liveAuthenticated = synced.liveAuth !== null;
      } catch (error) {
        index = await this.#store.readIndex();
        statusError = sanitizeLoginFailureMessage(error, "Failed to read Codex auth.json");
      }
      if (!statusError && envVars.length > 0) {
        statusError = conflictingEnvErrorMessage(envVars);
      }
    }

    const canMutateLive = storeMode === "file" && envVars.length === 0;
    const canModifySlots = storeMode === "file";
    const activeAccountId = storeMode === "file" ? index.activeSlotId : undefined;
    const authenticated = storeMode === "file" ? Boolean(activeAccountId) : liveAuthenticated;

    const accounts: HarnessAuthAccount[] = index.slots.map((slot) => {
      const active = storeMode === "file" && slot.id === activeAccountId;
      return {
        id: slot.id,
        label: slot.label,
        ...(slot.email ? { email: slot.email } : {}),
        ...(slot.plan ? { plan: slot.plan } : {}),
        ...(slot.provider ? { provider: slot.provider } : {}),
        authKind: slot.authKind,
        active,
        removable: active ? canMutateLive : canModifySlots,
        switchable: active ? false : canMutateLive,
        ...(slot.cachedQuotaSummary ? { cachedQuotaSummary: slot.cachedQuotaSummary } : {}),
        ...(slot.cachedCredits ? { cachedCredits: slot.cachedCredits } : {}),
        ...(slot.cachedBalance ? { cachedBalance: slot.cachedBalance } : {}),
        ...(slot.cachedQuotaUpdatedAt ? { cachedQuotaUpdatedAt: slot.cachedQuotaUpdatedAt } : {}),
        updatedAt: slot.updatedAt,
      };
    });

    const activeLogin = options?.activeLoginOverride ?? this.#projectActiveLogin();

    return harnessAuthStatusSchema.parse({
      harnessId: CODEX_HARNESS_ID,
      mode: "single-slot",
      authenticated,
      ...(activeAccountId ? { activeAccountId } : {}),
      accounts,
      methods: [...CODEX_AUTH_METHODS],
      ...(activeLogin ? { activeLogin } : {}),
      ...(options?.interruptedTurnCount !== undefined && options.interruptedTurnCount > 0
        ? { interruptedTurnCount: options.interruptedTurnCount }
        : {}),
      ...(statusError ? { error: statusError } : {}),
    });
  }

  #projectActiveLogin(login = this.#activeLogin): HarnessAuthActiveLogin | undefined {
    if (!login) return undefined;
    return {
      loginId: login.loginId,
      methodId: login.methodId,
      primitive: login.primitive,
      state: login.state,
      ...(login.verificationUri ? { verificationUri: login.verificationUri } : {}),
      ...(login.primitive === "browser-oauth" && login.expectedRedirectUri
        ? { canSubmitCallback: true }
        : {}),
      ...(login.userCode ? { userCode: login.userCode } : {}),
      expiresAt: login.expiresAt,
      ...(login.error ? { error: login.error } : {}),
    };
  }

  async #interruptActiveTurns(): Promise<number> {
    if (!this.#scope.owner.running) return 0;
    const threadIds = [...this.#scope.owner.activeThreadIds];
    if (threadIds.length === 0) return 0;

    let interruptedCount = 0;
    await Promise.allSettled(
      threadIds.map(async (threadId) => {
        const turnId = this.#scope.owner.activeTurnId(threadId);
        const params: JsonObject = turnId ? { threadId, turnId } : { threadId };
        await this.#scope.owner.controlRequest("turn/interrupt", params);
        interruptedCount += 1;
      }),
    );

    if (this.#scope.owner.activeThreadIds.length > 0 && this.#interruptGraceMs > 0) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          unsubscribe();
          resolve();
        };
        const unsubscribe = this.#scope.owner.onTurnCompleted(() => {
          if (this.#scope.owner.activeThreadIds.length === 0) {
            finish();
          }
        });
        const timer = setTimeout(finish, this.#interruptGraceMs);
        timer.unref();
        if (this.#scope.owner.activeThreadIds.length === 0) {
          finish();
        }
      });
    }

    return interruptedCount;
  }

  async #persistSlotSnapshotLocked(
    index: AuthSlotIndex,
    raw: Buffer,
    parsed: ParsedCodexAuth,
    quota?: CodexAuthQuotaSnapshot | null,
  ): Promise<void> {
    await this.#store.writeSlotFiles(parsed.slotId, { [AUTH_FILE_NAME]: raw });
    this.#invalidateStandbySlotState(parsed.slotId);
    const existingPos = index.slots.findIndex((entry) => entry.id === parsed.slotId);
    const existingSlot = existingPos >= 0 ? index.slots[existingPos] : undefined;
    const existingWithoutStaleExpired =
      existingSlot?.cachedQuotaSummary === CODEX_STANDBY_AUTH_EXPIRED_SUMMARY
        ? (({ cachedQuotaSummary: _dropped, ...rest }) => rest)(existingSlot)
        : existingSlot;
    const nextMeta = buildSlotMetadata(
      parsed,
      this.#now().toISOString(),
      existingWithoutStaleExpired,
      quota,
    );
    if (existingPos >= 0) {
      index.slots[existingPos] = nextMeta;
    } else {
      index.slots.push(nextMeta);
    }
    await this.#store.writeIndex(index);
  }

  #runWithMaintenance<T>(
    operation: (control: CodexAuthMaintenanceControl) => Promise<T>,
  ): Promise<T> {
    if (this.#scope.withMaintenance) {
      return this.#scope.withMaintenance(operation);
    }
    return operation({
      start: () => this.#scope.start(),
      publishReady: () => undefined,
      stop: () => this.#scope.stop(),
    });
  }

  async #switchAccountLocked(
    targetSlotId: string,
    force: boolean,
  ): Promise<CodexAuthHandleOutcome> {
    const { interruptedTurnCount, mutatedLive } = await this.#switchSlotCoreLocked(
      targetSlotId,
      force,
    );
    const status = await this.#buildStatusLocked({ interruptedTurnCount });
    return {
      status,
      authChanged: mutatedLive,
      liveChanged: mutatedLive,
    };
  }

  async #switchSlotCoreLocked(
    targetSlotId: string,
    force: boolean,
    options?: { readonly allowNoOp?: boolean },
  ): Promise<{ readonly interruptedTurnCount: number; readonly mutatedLive: boolean }> {
    // Step 1: Precondition guards + external conflict check.
    const store = await this.#resolveCredentialStoreMode();
    if (store.mode !== "file") {
      throw new Error(unsupportedCodexStoreErrorMessage(store.mode, store.source));
    }
    this.#assertNoEnvOverride();

    const index = await this.#store.readIndex();
    const targetSlot = index.slots.find((entry) => entry.id === targetSlotId);
    if (!targetSlot) {
      throw new Error("Codex account slot not found");
    }

    const targetFiles = await this.#store.readSlotFiles(targetSlotId);
    const targetRaw = targetFiles[AUTH_FILE_NAME];
    if (!targetRaw) {
      throw new Error("Target Codex account slot is missing auth.json");
    }
    assertCodexSlotAuthCompleteForSwitch(targetRaw);
    const targetAuth = parseCodexAuthBytes(targetRaw);
    if (!targetAuth) {
      throw new Error("Target Codex account slot does not contain valid credentials");
    }

    const initialLiveRaw = await this.#readLiveAuthRaw();
    const initialLiveAuth = initialLiveRaw ? parseCodexAuthBytes(initialLiveRaw) : null;

    if (
      options?.allowNoOp !== false &&
      index.activeSlotId === targetSlotId &&
      initialLiveAuth?.slotId === targetSlotId &&
      initialLiveRaw?.equals(targetRaw)
    ) {
      return { interruptedTurnCount: 0, mutatedLive: false };
    }

    await this.#assertNoExternalConflict(force, index.activeSlotId, initialLiveAuth);

    // Step 2: Interrupt active native Codex Turns with bounded grace period.
    const interruptedTurnCount = await this.#interruptActiveTurns();

    // Step 3: Double-capture old auth.json around scope.stop() so rotated refresh_tokens are kept.
    const quotaSnapshot = this.#readObservedQuota?.() ?? null;
    const preStopRaw = await this.#readLiveAuthRaw();
    if (preStopRaw) {
      const preStopAuth = parseCodexAuthBytes(preStopRaw);
      if (preStopAuth && preStopAuth.slotId !== targetSlotId) {
        await this.#persistSlotSnapshotLocked(index, preStopRaw, preStopAuth, quotaSnapshot);
      }
    }

    this.#invalidateStandbySlotState(targetSlotId);
    const verified = await this.#runWithMaintenance(async (control) => {
      await control.stop();

      let backupRaw: Buffer | null = preStopRaw;
      let wroteLiveAuth = false;
      try {
        const postStopRaw = await this.#readLiveAuthRaw();
        backupRaw = postStopRaw ?? preStopRaw;
        if (postStopRaw) {
          const postStopAuth = parseCodexAuthBytes(postStopRaw);
          if (postStopAuth && postStopAuth.slotId !== targetSlotId) {
            await this.#persistSlotSnapshotLocked(index, postStopRaw, postStopAuth, quotaSnapshot);
          }
        }

        // Step 4: Atomically write target auth.json, restart under barrier, verify via account/read.
        await atomicWritePrivateFile(this.#authJsonPath, targetRaw);
        wroteLiveAuth = true;
        await control.start({ publishReady: false });
        let readResponse: JsonObject;
        try {
          readResponse = await this.#scope.owner.controlRequest("account/read", {
            refreshToken: false,
          });
        } catch (readError) {
          const detail = sanitizeLoginFailureMessage(readError, "account/read request failed");
          throw new Error(`Official Codex account verification failed at account/read (${detail})`);
        }
        const matched = verifyOfficialCodexAccountResponse(readResponse, targetAuth);
        control.publishReady?.();
        return matched;
      } catch (error) {
        // Step 5: Roll back live auth.json (if overwritten), verify restored account, then release barrier.
        return rollbackCodexAccountSwitch({
          primaryError: error,
          wroteLiveAuth,
          backupRaw,
          control,
          owner: this.#scope.owner,
          parseBackupAuth: parseCodexAuthBytes,
          restoreBackupAuthFile: (raw) => atomicWritePrivateFile(this.#authJsonPath, raw),
          clearLiveAuthAndActiveSlot: async () => {
            await rm(this.#authJsonPath, { force: true });
            if (index.activeSlotId !== undefined) {
              delete index.activeSlotId;
              await this.#store.writeIndex(index);
            }
          },
          ...(this.#diagnosticOutput ? { diagnosticOutput: this.#diagnosticOutput } : {}),
        });
      }
    });

    // Commit active slot in index after live verification succeeds.
    const targetPosition = index.slots.findIndex((entry) => entry.id === targetSlotId);
    if (targetPosition >= 0) {
      const existing = index.slots[targetPosition]!;
      const cleaned =
        existing.cachedQuotaSummary === CODEX_STANDBY_AUTH_EXPIRED_SUMMARY
          ? (({ cachedQuotaSummary: _dropped, ...rest }) => rest)(existing)
          : existing;
      index.slots[targetPosition] = {
        ...cleaned,
        ...(verified.email ? { email: verified.email, label: verified.email } : {}),
        ...(verified.plan ? { plan: verified.plan } : {}),
        updatedAt: this.#now().toISOString(),
      };
    }
    this.#invalidateStandbySlotState(targetSlotId);
    index.activeSlotId = targetSlotId;
    await this.#store.writeIndex(index);
    return { interruptedTurnCount, mutatedLive: true };
  }

  async #isStandbySlotRefreshStillValid(
    slotId: string,
    generation: number,
    fingerprint: string,
  ): Promise<boolean> {
    if (this.#disposed || this.#currentSlotGeneration(slotId) !== generation) {
      return false;
    }
    try {
      const [latestIndex, currentFiles] = await Promise.all([
        this.#store.readIndex(),
        this.#store.readSlotFiles(slotId),
      ]);
      if (this.#disposed || this.#currentSlotGeneration(slotId) !== generation) {
        return false;
      }
      if (latestIndex.activeSlotId === slotId) return false;
      if (!latestIndex.slots.some((entry) => entry.id === slotId)) return false;
      const currentRaw = currentFiles[AUTH_FILE_NAME];
      if (!currentRaw || sha256Hex(currentRaw) !== fingerprint) return false;
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Read-only on-demand quota refresh for local file-backed ChatGPT OAuth standby slots.
   * Never calls `refresh_token`, never mutates slot `auth.json` bytes, and never runs in a timer.
   */
  async #refreshStandbySlotsQuota(options?: {
    readonly targetAccountId?: string;
    readonly skipAccountIds?: readonly string[];
  }): Promise<boolean> {
    if (this.#disposed) return false;
    // A concurrent check may finish while we await the slot lock. Only bypass a prior success.
    const prior = this.#standbyRefreshCache.get(options?.targetAccountId ?? "");
    let storeMode: string;
    try {
      storeMode = await readCodexCredentialStoreMode(this.#codexHome);
    } catch {
      return false;
    }
    if (storeMode !== "file") return false;

    const index = await this.#store.withLock(async () => {
      try {
        return (await this.#syncLiveAuthLocked()).index;
      } catch {
        return this.#store.readIndex();
      }
    });

    const skipped = options?.skipAccountIds?.length ? new Set(options.skipAccountIds) : null;
    const candidates = index.slots.filter((slot) => {
      if (slot.id === index.activeSlotId) return false;
      if (slot.authKind !== "chatgpt") return false;
      if (options?.targetAccountId) return slot.id === options.targetAccountId;
      if (skipped?.has(slot.id)) return false;
      return true;
    });
    if (candidates.length === 0) return false;

    const outcomes = new Map<string, StandbyRefreshOutcome>();
    const concurrency = Math.min(this.#standbyRefreshConcurrency, candidates.length);
    let nextIndex = 0;

    const runSlot = async (slotId: string): Promise<void> => {
      if (this.#disposed) return;
      const nowMs = this.#now().getTime();
      const generation = this.#currentSlotGeneration(slotId);
      const retryAfterUntil = this.#standbyRetryAfterUntil.get(slotId);
      if (retryAfterUntil !== undefined && nowMs < retryAfterUntil) {
        return;
      }
      const cached = this.#standbyRefreshCache.get(slotId);
      if (
        cached &&
        (cached !== prior || cached.result.kind === "auth_expired") &&
        cached.generation === generation &&
        nowMs - cached.cachedAtMs < this.#standbyRefreshCacheTtlMs
      ) {
        outcomes.set(slotId, {
          result: cached.result,
          generation: cached.generation,
          fingerprint: cached.fingerprint,
        });
        return;
      }

      let inFlight = this.#standbyRefreshInFlight.get(slotId);
      if (!inFlight || inFlight.generation !== generation) {
        const promise = (async (): Promise<StandbyRefreshOutcome | undefined> => {
          let authRaw: Buffer | undefined;
          try {
            const files = await this.#store.readSlotFiles(slotId);
            authRaw = files[AUTH_FILE_NAME];
          } catch {
            return undefined;
          }
          if (!authRaw || this.#disposed || this.#currentSlotGeneration(slotId) !== generation) {
            return undefined;
          }
          const fingerprint = sha256Hex(authRaw);
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(authRaw.toString("utf8"));
          } catch {
            return undefined;
          }
          const credential = parseCodexCredentialPayload(parsedJson);
          if (!credential?.oauth.accountId) return undefined;

          const result = await fetchCodexWhamUsage({
            accessToken: credential.oauth.access,
            accountId: credential.oauth.accountId,
            fetchImpl: this.#fetch,
            timeoutMs: this.#standbyRefreshTimeoutMs,
            resetCreditsTimeoutMs: this.#standbyResetCreditsTimeoutMs,
            ...(this.#standbyRefreshRetryDelayMs !== undefined
              ? { retryDelayMs: this.#standbyRefreshRetryDelayMs }
              : {}),
            now: this.#now,
          });
          if (!(await this.#isStandbySlotRefreshStillValid(slotId, generation, fingerprint))) {
            return undefined;
          }
          const settledAtMs = this.#now().getTime();
          if (result.kind === "rate_limited") {
            const waitMs = result.retryAfterMs ?? DEFAULT_STANDBY_RATE_LIMIT_COOLDOWN_MS;
            this.#standbyRetryAfterUntil.set(slotId, settledAtMs + waitMs);
          } else if (result.kind === "ok" || result.kind === "auth_expired") {
            this.#standbyRetryAfterUntil.delete(slotId);
            this.#standbyRefreshCache.set(slotId, {
              cachedAtMs: settledAtMs,
              result,
              generation,
              fingerprint,
            });
          }
          return { result, generation, fingerprint };
        })().finally(() => {
          if (this.#standbyRefreshInFlight.get(slotId)?.promise === promise) {
            this.#standbyRefreshInFlight.delete(slotId);
          }
        });
        inFlight = { generation, promise };
        this.#standbyRefreshInFlight.set(slotId, inFlight);
      }

      try {
        const outcome = await inFlight.promise;
        if (
          outcome &&
          !this.#disposed &&
          this.#currentSlotGeneration(slotId) === outcome.generation
        ) {
          outcomes.set(slotId, outcome);
        }
      } catch {
        // Best-effort per-slot read; preserve existing cached snapshot on unexpected errors.
      }
    };

    const workers = Array.from({ length: concurrency }, async (_, workerIndex) => {
      if (workerIndex > 0 && this.#standbyRefreshStaggerMs > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, workerIndex * this.#standbyRefreshStaggerMs);
          timer.unref?.();
        });
      }
      while (!this.#disposed) {
        const current = nextIndex;
        nextIndex += 1;
        if (current >= candidates.length) break;
        const slot = candidates[current]!;
        if (current >= concurrency && this.#standbyRefreshStaggerMs > 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, this.#standbyRefreshStaggerMs);
            timer.unref?.();
          });
        }
        await runSlot(slot.id);
      }
    });
    await Promise.all(workers);

    if (outcomes.size === 0 || this.#disposed) return false;

    return this.#store.withLock(async () => {
      if (this.#disposed) return false;
      const latest = await this.#store.readIndex();
      let changed = false;
      for (const [slotId, outcome] of outcomes) {
        if (this.#disposed || this.#currentSlotGeneration(slotId) !== outcome.generation) {
          continue;
        }
        if (latest.activeSlotId === slotId) {
          continue;
        }
        const pos = latest.slots.findIndex((entry) => entry.id === slotId);
        if (pos < 0) continue;
        let currentAuthRaw: Buffer | undefined;
        try {
          const files = await this.#store.readSlotFiles(slotId);
          currentAuthRaw = files[AUTH_FILE_NAME];
        } catch {
          continue;
        }
        if (!currentAuthRaw || sha256Hex(currentAuthRaw) !== outcome.fingerprint) {
          continue;
        }
        if (this.#disposed || this.#currentSlotGeneration(slotId) !== outcome.generation) {
          continue;
        }

        const current = latest.slots[pos]!;
        const { result } = outcome;
        if (result.kind === "ok") {
          const { cachedQuotaSummary: _cleared, ...withoutSummary } = current;
          const nextSlot: AuthSlotMetadata = {
            ...withoutSummary,
            cachedCredits: result.credits,
            cachedQuotaUpdatedAt: result.observedAt,
            ...(result.planType ? { plan: result.planType } : {}),
          };
          if (!standbyQuotaMetadataEquals(current, nextSlot)) {
            latest.slots[pos] = nextSlot;
            changed = true;
          }
        } else if (result.kind === "auth_expired") {
          // Preserve existing cachedCredits & cachedQuotaUpdatedAt; never refresh tokens silently.
          if (current.cachedQuotaSummary !== CODEX_STANDBY_AUTH_EXPIRED_SUMMARY) {
            latest.slots[pos] = {
              ...current,
              cachedQuotaSummary: CODEX_STANDBY_AUTH_EXPIRED_SUMMARY,
            };
            changed = true;
          }
        }
        // Transient failures (429 / 5xx / timeout / Cloudflare) keep existing snapshot untouched.
      }
      if (changed) {
        await this.#store.writeIndex(latest);
      }
      return changed;
    });
  }

  async #logoutLocked(
    accountId: string | undefined,
    force: boolean,
  ): Promise<CodexAuthHandleOutcome> {
    const store = await this.#resolveCredentialStoreMode();
    if (store.mode !== "file") {
      throw new Error(unsupportedCodexStoreErrorMessage(store.mode, store.source));
    }

    const index = await this.#store.readIndex();
    const liveRaw = await this.#readLiveAuthRaw();
    const liveAuth = liveRaw ? parseCodexAuthBytes(liveRaw) : null;
    const activeSlotId = liveAuth?.slotId ?? index.activeSlotId;

    // Standby slot removal: zero interruption, delete only slot files and index entry.
    if (accountId && accountId !== activeSlotId) {
      await this.#deleteSlotFilesAndEntryLocked(index, accountId);
      return {
        status: await this.#buildStatusLocked(),
        authChanged: true,
        liveChanged: false,
      };
    }

    // Active slot logout: guard env/conflict, interrupt turns, stop scope, clear live auth.json, restart.
    this.#assertNoEnvOverride();
    await this.#assertNoExternalConflict(force, index.activeSlotId, liveAuth);

    const interruptedTurnCount = await this.#interruptActiveTurns();
    await this.#runWithMaintenance(async (control) => {
      await control.stop();
      let failed = false;
      try {
        await rm(this.#authJsonPath, { force: true });

        const slotToDelete = accountId ?? activeSlotId;
        if (slotToDelete) {
          await this.#deleteSlotFilesAndEntryLocked(index, slotToDelete);
        } else if (index.activeSlotId !== undefined) {
          delete index.activeSlotId;
          await this.#store.writeIndex(index);
        }
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        if (failed) {
          await control.start().catch(() => undefined);
        }
      }
      await control.start();
    });
    return {
      status: await this.#buildStatusLocked({ interruptedTurnCount }),
      authChanged: true,
      liveChanged: true,
    };
  }

  async #deleteSlotFilesAndEntryLocked(index: AuthSlotIndex, slotId: string): Promise<void> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(slotId)) {
      throw new Error("Invalid Codex account slot ID");
    }
    const slotsRoot = path.resolve(this.#store.rootDir, "slots");
    const slotDir = path.resolve(slotsRoot, slotId);
    const rel = path.relative(slotsRoot, slotDir);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error("Invalid Codex account slot ID");
    }
    await rm(slotDir, { recursive: true, force: true });
    this.#invalidateStandbySlotState(slotId);
    index.slots = index.slots.filter((entry) => entry.id !== slotId);
    if (index.activeSlotId === slotId) {
      delete index.activeSlotId;
    }
    await this.#store.writeIndex(index);
  }

  async #handleLoginStart(
    params: Extract<HarnessAuthParams, { action: "loginStart" }>,
  ): Promise<CodexAuthHandleOutcome> {
    const store = await this.#resolveCredentialStoreMode();
    if (store.mode !== "file") {
      throw new Error(unsupportedCodexStoreErrorMessage(store.mode, store.source));
    }

    if (params.methodId === CODEX_API_KEY_METHOD_ID) {
      return this.#store.withLock(() => this.#handleApiKeyLoginLocked(params));
    }
    if (
      params.methodId === CODEX_DEVICE_CODE_METHOD_ID ||
      params.methodId === CODEX_BROWSER_OAUTH_METHOD_ID
    ) {
      return this.#startIsolatedChatGptLogin(
        params.methodId,
        params.addAsNewSlot === true,
        params.force === true,
      );
    }
    throw new Error(`Unsupported Codex login method: ${params.methodId}`);
  }

  async #handleApiKeyLoginLocked(
    params: Extract<HarnessAuthParams, { action: "loginStart" }>,
  ): Promise<CodexAuthHandleOutcome> {
    const apiKey = nonEmptyString(params.secrets?.apiKey);
    if (!apiKey) {
      throw new Error("OpenAI API key is required");
    }

    const { index, liveAuth } = await this.#syncLiveAuthLocked();
    const willActivate = liveAuth === null || params.addAsNewSlot !== true;
    if (willActivate) {
      this.#assertNoEnvOverride();
      await this.#assertNoExternalConflict(params.force === true, index.activeSlotId, liveAuth);
    }

    const raw = Buffer.from(`${JSON.stringify({ OPENAI_API_KEY: apiKey }, null, 2)}\n`, "utf8");
    const parsed = parseCodexAuthBytes(raw);
    if (!parsed) {
      throw new Error("OpenAI API key could not be stored");
    }

    await this.#persistSlotSnapshotLocked(index, raw, parsed);

    if (!willActivate) {
      return {
        status: await this.#buildStatusLocked(),
        authChanged: true,
        liveChanged: false,
      };
    }

    const { interruptedTurnCount, mutatedLive } = await this.#switchSlotCoreLocked(
      parsed.slotId,
      params.force === true,
      { allowNoOp: false },
    );
    return {
      status: await this.#buildStatusLocked({ interruptedTurnCount }),
      authChanged: true,
      liveChanged: mutatedLive,
    };
  }

  async #startIsolatedChatGptLogin(
    methodId: typeof CODEX_DEVICE_CODE_METHOD_ID | typeof CODEX_BROWSER_OAUTH_METHOD_ID,
    addAsNewSlot: boolean,
    force: boolean,
  ): Promise<CodexAuthHandleOutcome> {
    // Validate preflight guards before spawning subprocess when activation will mutate live auth.
    await this.#store.withLock(async () => {
      const store = await this.#resolveCredentialStoreMode();
      if (store.mode !== "file") {
        throw new Error(unsupportedCodexStoreErrorMessage(store.mode, store.source));
      }
      const index = await this.#store.readIndex();
      const liveRaw = await this.#readLiveAuthRaw();
      const liveAuth = liveRaw ? parseCodexAuthBytes(liveRaw) : null;
      const willActivate = liveAuth === null || !addAsNewSlot;
      if (willActivate) {
        this.#assertNoEnvOverride();
        await this.#assertNoExternalConflict(force, index.activeSlotId, liveAuth);
      }
    });

    // Clean up any existing in-flight login session before starting a new one.
    if (this.#activeLogin) {
      const previous = this.#activeLogin;
      this.#activeLogin = undefined;
      previous.cancelled = true;
      await this.#cleanupLogin(previous);
      previous.resolveCompletion();
    }

    const stockCodexPath = await this.#resolveCodexExecutable();
    if (!stockCodexPath) {
      throw new Error("Official Codex executable is unavailable");
    }

    const loginId = randomUUID();
    const tmpDir = path.join(this.#store.rootDir, `tmp-login-${loginId}`);
    await mkdir(this.#store.rootDir, { recursive: true, mode: 0o700 });
    await mkdir(tmpDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      await chmod(this.#store.rootDir, 0o700);
      await chmod(tmpDir, 0o700);
    }
    await atomicWritePrivateFile(
      path.join(tmpDir, CONFIG_FILE_NAME),
      'cli_auth_credentials_store = "file"\n[features]\nplugins = false\n',
    );

    const baseEnv = this.#environment();
    const isolatedEnv: NodeJS.ProcessEnv = {
      ...Object.fromEntries(
        Object.entries(baseEnv).filter(([key]) =>
          ISOLATED_LOGIN_ENV_ALLOWLIST.has(key.toUpperCase()),
        ),
      ),
      CODEX_HOME: tmpDir,
    };

    const earlyCompletions: Array<z.infer<typeof loginCompletedParamsSchema>> = [];

    const handleCompletionEvent = (event: z.infer<typeof loginCompletedParamsSchema>): void => {
      if (session.cancelled || session.finalizing) return;
      if (session.serverLoginId === undefined) {
        earlyCompletions.push(event);
        return;
      }
      if (event.loginId !== session.serverLoginId) return;
      session.finalizing = this.#finalizeIsolatedLogin(session, event.success, event.error);
    };

    const connectionFactory = this.#spawnLoginConnection ?? spawnOfficialAppServerConnection;
    const connection = connectionFactory({
      stockCodexPath,
      arguments: ["app-server"],
      cwd: tmpDir,
      environment: isolatedEnv,
    });

    const runtime = new CodexRuntime({
      generation: 1,
      connection,
      diagnosticOutput: new Writable({
        write(_chunk, _encoding, callback) {
          callback();
        },
      }),
      onClosed: (error) => {
        if (session.cancelled || session.closed || session.finalizing) return;
        if (session.state === "waiting" || session.state === "starting") {
          session.state = "failed";
          session.error = sanitizeLoginFailureMessage(
            error,
            "Codex login process exited before completing authentication",
          );
          session.finalizing = this.#cleanupLogin(session).finally(() => {
            session.resolveCompletion();
          });
        }
      },
      onOutput: async ({ value }) => {
        if (!isRecord(value) || value.method !== "account/login/completed") return;
        const parsed = loginCompletedParamsSchema.safeParse(value.params);
        if (!parsed.success) return;
        handleCompletionEvent(parsed.data);
      },
    });

    const expiresAt = new Date(this.#now().getTime() + this.#loginTimeoutMs).toISOString();
    const timeout = setTimeout(() => {
      if (session.cancelled || session.finalizing) return;
      if (session.state === "starting" || session.state === "waiting") {
        session.state = "failed";
        session.error = "Codex login timed out";
        session.finalizing = this.#cleanupLogin(session).finally(() => {
          session.resolveCompletion();
        });
      }
    }, this.#loginTimeoutMs);
    timeout.unref();

    const completion = Promise.withResolvers<void>();
    const session: ActiveCodexLogin = {
      loginId,
      methodId,
      primitive: methodId === CODEX_DEVICE_CODE_METHOD_ID ? "device-code" : "browser-oauth",
      tmpDir,
      addAsNewSlot,
      force,
      expiresAt,
      runtime,
      timeout,
      completionPromise: completion.promise,
      resolveCompletion: completion.resolve,
      state: "starting",
      authChanged: false,
      liveChanged: false,
      outcomeReported: false,
      cancelled: false,
      closed: false,
    };
    this.#activeLogin = session;

    try {
      const initResponse = await runtime.request("initialize", {
        clientInfo: { name: "codexhost_account_login", version: "1" },
        capabilities: { experimentalApi: true },
      });
      if (initResponse.error) {
        throw new Error("Could not initialize Codex login session");
      }
      await runtime.send({ method: "initialized", params: {} });

      const startParams: JsonObject =
        methodId === CODEX_DEVICE_CODE_METHOD_ID
          ? { type: "chatgptDeviceCode" }
          : { type: "chatgpt" };
      const startResponse = await runtime.request("account/login/start", startParams);
      if (startResponse.error || !isRecord(startResponse.result)) {
        throw new Error(
          isRecord(startResponse.error) && typeof startResponse.error.message === "string"
            ? startResponse.error.message
            : "Codex login start failed",
        );
      }

      const result = startResponse.result;
      const serverLoginId = nonEmptyString(result.loginId);
      if (!serverLoginId) {
        throw new Error("Codex login response did not include a loginId");
      }

      if (methodId === CODEX_DEVICE_CODE_METHOD_ID) {
        const verificationUri = parseValidatedLoginUrl(
          result.verificationUrl ?? result.verificationUri,
        );
        const userCode = nonEmptyString(result.userCode);
        if (!verificationUri || !userCode) {
          throw new Error("Codex device-code response is missing verification URL or user code");
        }
        session.verificationUri = verificationUri;
        session.userCode = userCode;
      } else {
        const authUrl = parseValidatedLoginUrl(
          result.authUrl ?? result.verificationUrl ?? result.verificationUri,
        );
        if (!authUrl) {
          throw new Error("Codex browser OAuth response is missing authorization URL");
        }
        session.verificationUri = authUrl;
        const expectedRedirectUri = extractLoopbackRedirectUri(authUrl);
        if (expectedRedirectUri) {
          session.expectedRedirectUri = expectedRedirectUri;
        }
      }

      session.serverLoginId = serverLoginId;
      session.state = "waiting";

      for (const early of earlyCompletions) {
        if (early.loginId === serverLoginId) {
          handleCompletionEvent(early);
          break;
        }
      }
      if (session.finalizing) {
        await session.finalizing;
      }

      const { authChanged, liveChanged } = this.#consumeLoginOutcome(session);

      const status = await this.#store.withLock(() =>
        this.#buildStatusLocked({
          ...(session.interruptedTurnCount !== undefined
            ? { interruptedTurnCount: session.interruptedTurnCount }
            : {}),
        }),
      );
      return { status, authChanged, liveChanged };
    } catch (error) {
      session.cancelled = true;
      if (this.#activeLogin === session) {
        this.#activeLogin = undefined;
      }
      await this.#cleanupLogin(session);
      session.resolveCompletion();
      throw new Error(sanitizeLoginFailureMessage(error, "Failed to start Codex login"));
    }
  }

  async #finalizeIsolatedLogin(
    session: ActiveCodexLogin,
    success: boolean,
    errorMessage?: string | null,
  ): Promise<void> {
    clearTimeout(session.timeout);
    try {
      if (!success) {
        session.state = "failed";
        session.error = sanitizeLoginFailureMessage(errorMessage, "Codex login failed");
        await this.#cleanupLogin(session);
        return;
      }

      let rawAuth: Buffer;
      try {
        rawAuth = await readFile(path.join(session.tmpDir, AUTH_FILE_NAME));
      } catch {
        session.state = "failed";
        session.error = "Codex login completed without writing auth.json";
        await this.#cleanupLogin(session);
        return;
      }

      await this.#cleanupLogin(session);

      if (session.cancelled || this.#disposed) return;

      let addedStandbyChatGptSlotId: string | undefined;
      try {
        await this.#store.withLock(async () => {
          const parsed = parseCodexAuthBytes(rawAuth);
          if (!parsed) {
            throw new Error("Codex login produced empty credentials");
          }
          const { index, liveAuth } = await this.#syncLiveAuthLocked();
          await this.#persistSlotSnapshotLocked(index, rawAuth, parsed);

          const shouldActivate = liveAuth === null || !session.addAsNewSlot;
          let mutatedLive = false;
          if (shouldActivate) {
            const switched = await this.#switchSlotCoreLocked(parsed.slotId, session.force, {
              allowNoOp: false,
            });
            session.interruptedTurnCount = switched.interruptedTurnCount;
            mutatedLive = switched.mutatedLive;
          } else if (parsed.kind === "chatgpt") {
            addedStandbyChatGptSlotId = parsed.slotId;
          }
          session.authChanged = true;
          session.liveChanged = mutatedLive;
        });
        if (addedStandbyChatGptSlotId && !session.cancelled && !this.#disposed) {
          await this.#refreshStandbySlotsQuota({
            targetAccountId: addedStandbyChatGptSlotId,
          }).catch(() => false);
        }
        session.state = "succeeded";
      } catch (error) {
        session.state = "failed";
        session.error = sanitizeLoginFailureMessage(error, "Failed to save Codex account");
      }
    } finally {
      session.resolveCompletion();
    }
  }

  async #cleanupLogin(session: ActiveCodexLogin): Promise<void> {
    clearTimeout(session.timeout);
    if (!session.closed) {
      session.closed = true;
      try {
        if (session.runtime.connection.stopProcess) {
          await session.runtime.stopProcess();
        } else {
          session.runtime.close();
        }
      } catch {
        session.runtime.close();
      }
    }
    await rm(session.tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }

  #consumeLoginOutcome(login: ActiveCodexLogin): {
    readonly authChanged: boolean;
    readonly liveChanged: boolean;
  } {
    if (login.state !== "succeeded" || login.outcomeReported) {
      return { authChanged: false, liveChanged: false };
    }
    login.outcomeReported = true;
    return {
      authChanged: login.authChanged,
      liveChanged: login.liveChanged,
    };
  }

  async #handleLoginStatus(loginId: string): Promise<CodexAuthHandleOutcome> {
    const login = this.#activeLogin;
    if (login && login.loginId === loginId && login.finalizing) {
      await login.finalizing;
    }
    const activeLoginSnapshot =
      login && login.loginId === loginId ? this.#projectActiveLogin(login) : undefined;
    const interruptedTurnCount =
      login && login.loginId === loginId ? login.interruptedTurnCount : undefined;
    const { authChanged, liveChanged } =
      login && login.loginId === loginId
        ? this.#consumeLoginOutcome(login)
        : { authChanged: false, liveChanged: false };
    if (
      login &&
      login.loginId === loginId &&
      (login.state === "succeeded" || login.state === "failed")
    ) {
      this.#activeLogin = undefined;
    }
    const status = await this.#store.withLock(() =>
      this.#buildStatusLocked({
        ...(activeLoginSnapshot ? { activeLoginOverride: activeLoginSnapshot } : {}),
        ...(interruptedTurnCount !== undefined ? { interruptedTurnCount } : {}),
      }),
    );
    return { status, authChanged, liveChanged };
  }

  async #handleLoginSubmit(loginId: string, input: string): Promise<CodexAuthHandleOutcome> {
    const active = this.#activeLogin;
    if (!active || active.loginId !== loginId) {
      throw new Error("No active Codex login matches the requested loginId");
    }
    if (active.primitive !== "browser-oauth") {
      throw new Error("Only Codex browser OAuth login accepts callback URL submission");
    }
    if (active.state !== "waiting" && active.state !== "starting") {
      throw new Error("The active Codex login is no longer accepting callback submissions");
    }
    if (!active.expectedRedirectUri) {
      throw new Error(
        "Codex browser OAuth login did not advertise a loopback redirect URI for manual callback submission",
      );
    }

    const validatedUrl = validateLoopbackCallbackUrl(input, active.expectedRedirectUri);
    validatedUrl.hostname = "127.0.0.1";
    const deadline = performance.now() + CALLBACK_FETCH_TIMEOUT_MS;
    const response = await this.#fetch(validatedUrl.toString(), {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(CALLBACK_FETCH_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => undefined);
    if (REDIRECT_STATUS_CODES.has(response.status)) {
      const successUrl = resolveLoopbackSuccessRedirectUrl(
        response.headers.get("location"),
        validatedUrl,
      );
      const remainingMs = Math.floor(deadline - performance.now());
      if (remainingMs <= 0) {
        throw new Error("Local OAuth callback /success handshake timed out");
      }
      const successResponse = await this.#fetch(successUrl.toString(), {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(remainingMs),
      });
      await successResponse.body?.cancel().catch(() => undefined);
      if (successResponse.status >= 300 && successResponse.status < 400) {
        throw new Error(
          `Local OAuth callback /success handshake returned unexpected redirect (HTTP ${successResponse.status})`,
        );
      }
      if (successResponse.status >= 400) {
        throw new Error(
          `Local OAuth callback /success handshake failed (HTTP ${successResponse.status})`,
        );
      }
    } else if (response.status >= 300) {
      throw new Error(`Local OAuth callback listener rejected the URL (HTTP ${response.status})`);
    }

    if (this.#callbackSettleWaitMs > 0) {
      await Promise.race([
        active.completionPromise,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, this.#callbackSettleWaitMs);
          timer.unref?.();
        }),
      ]);
    }

    return this.#handleLoginStatus(loginId);
  }

  async #handleLoginCancel(loginId: string): Promise<HarnessAuthStatus> {
    const login = this.#activeLogin;
    if (login && login.loginId === loginId) {
      login.cancelled = true;
      this.#activeLogin = undefined;
      await this.#cleanupLogin(login);
      login.resolveCompletion();
    }
    return this.#store.withLock(() => this.#buildStatusLocked());
  }
}
