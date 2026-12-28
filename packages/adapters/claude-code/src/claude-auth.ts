import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  createAuthSlotStore,
  sanitizeDiagnosticTail,
  validateLoopbackCallbackUrl,
  type AuthSlotMetadata,
  type AuthSlotStore,
  type HarnessAuthCapability,
} from "@codexhost/harness-adapter";
import {
  harnessIdSchema,
  type HarnessAuthAccount,
  type HarnessAuthActiveLogin,
  type HarnessAuthMethod,
  type HarnessAuthParams,
  type HarnessAuthStatus,
} from "@codexhost/shared-contracts";

import {
  ClaudeAuthStorage,
  ClaudeCredentialCorruptedError,
  ClaudeKeychainError,
  resolveClaudeHomeDirectory,
  type ClaudeAuthStorageDependencies,
  type ClaudeLiveOAuthState,
  type ClaudeOAuthAccountProfile,
  type ClaudeOAuthCredentials,
  type ClaudeSlotPayload,
} from "./claude-auth-storage.js";
import {
  claudeCliInvocation,
  resolveClaudeCodeExecutable,
  withNodeRuntimeOnPath,
} from "./command.js";
import { closeClaudeProcessGroup } from "./process-fence.js";

const claudeCodeHarnessId = harnessIdSchema.parse("claude-code");

export const CLAUDE_OAUTH_METHOD_ID = "claude-oauth";
export const CLAUDE_API_KEY_METHOD_ID = "claude-api-key";

const CLAUDE_LOGIN_STRIPPED_ENV_KEYS = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
] as const;

const CLAUDE_SECRET_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
] as const;

const ANSI_ESCAPE_PATTERN =
  // eslint-disable-next-line no-control-regex
  /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)|[@-Z\\-_])/gu;
const URL_CANDIDATE_PATTERN = /https?:\/\/[^\s"'<>]+/giu;
const INITIAL_URL_WAIT_MS = 4_000;
const URL_POLL_INTERVAL_MS = 50;
const CALLBACK_SETTLE_WAIT_MS = 3_000;
const LOGIN_TIMEOUT_MS = 10 * 60_000;
const LOGOUT_TIMEOUT_MS = 15_000;
const PROCESS_CLOSE_TIMEOUT_MS = 3_000;

export const CLAUDE_AUTH_METHODS: readonly HarnessAuthMethod[] = [
  {
    id: CLAUDE_OAUTH_METHOD_ID,
    label: "Claude.ai OAuth",
    description:
      "Sign in with a Claude.ai account in the browser using an isolated temporary session.",
    primitive: "browser-oauth",
    supportsAddSlot: true,
    remoteSupported: true,
  },
  {
    id: CLAUDE_API_KEY_METHOD_ID,
    label: "API Key / Custom Gateway",
    description:
      "Configure an Anthropic API key, custom gateway token, or CLAUDE_CODE_OAUTH_TOKEN for managed sessions.",
    primitive: "secret-form",
    supportsAddSlot: true,
    remoteSupported: true,
    fields: [
      {
        id: "label",
        label: "Account label",
        type: "text",
        placeholder: "Work API / Gateway",
        required: false,
      },
      {
        id: "authMode",
        label: "Credential type",
        type: "select",
        required: true,
        defaultValue: "api-key",
        options: [
          {
            value: "api-key",
            label: "Anthropic API Key (ANTHROPIC_API_KEY)",
          },
          {
            value: "auth-token",
            label: "Gateway Auth Token (ANTHROPIC_AUTH_TOKEN)",
          },
          {
            value: "oauth-token",
            label: "Claude OAuth Token (CLAUDE_CODE_OAUTH_TOKEN)",
          },
        ],
      },
      {
        id: "apiKey",
        label: "Secret key / token",
        type: "secret",
        placeholder: "sk-ant-...",
        required: true,
      },
      {
        id: "baseUrl",
        label: "Custom base URL (optional)",
        type: "text",
        placeholder: "https://api.example.com",
        required: false,
      },
    ],
  },
];

export type ClaudeSpawnLoginProcess = (
  executable: string,
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv;
    cwd: string;
    detached: boolean;
  },
) => ChildProcess;

export type ClaudeRunLogoutCommand = (
  executable: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

export interface ClaudeAuthDependencies {
  storage?: ClaudeAuthStorageDependencies;
  resolveExecutable?: () => string;
  spawnLoginProcess?: ClaudeSpawnLoginProcess;
  runLogoutCommand?: ClaudeRunLogoutCommand;
  fetch?: typeof globalThis.fetch;
  tempRoot?: string;
  initialUrlWaitMs?: number;
  callbackSettleWaitMs?: number;
  loginTimeoutMs?: number;
  killGraceMs?: number;
  now?: () => Date;
}

export interface ClaudeAuthControllerOptions {
  command?: string;
  environment: NodeJS.ProcessEnv;
  authSlotsDir?: string;
  onAuthChanged?: () => void;
  dependencies?: ClaudeAuthDependencies;
}

interface PendingClaudeOAuthLogin {
  readonly loginId: string;
  readonly addAsNewSlot: boolean;
  readonly tempDir: string;
  readonly urlFilePath: string;
  readonly tempStorage: ClaudeAuthStorage;
  readonly child: ChildProcess;
  state: HarnessAuthActiveLogin["state"];
  verificationUri?: string;
  expectedRedirectUri?: string;
  instructions?: string;
  error?: string;
  stdoutTail: string;
  stderrTail: string;
  cancelled: boolean;
  cleanupPromise: Promise<void> | null;
  urlResolvers: Array<() => void>;
  completionPromise: Promise<void>;
  pollTimer: ReturnType<typeof setInterval> | null;
  timeoutTimer: ReturnType<typeof setTimeout> | null;
}

function defaultSpawnLoginProcess(
  executable: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; cwd: string; detached: boolean },
): ChildProcess {
  const invocation = claudeCliInvocation(executable, args);
  return spawn(invocation.command, invocation.args, {
    cwd: options.cwd,
    env: withNodeRuntimeOnPath(options.env),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    detached: options.detached,
  });
}

function defaultRunLogoutCommand(
  executable: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const invocation = claudeCliInvocation(executable, args);
  return new Promise((resolve, reject) => {
    execFile(
      invocation.command,
      invocation.args,
      {
        env: withNodeRuntimeOnPath(options.env),
        timeout: options.timeoutMs,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ exitCode: 0, stdout: stdout ?? "", stderr: stderr ?? "" });
          return;
        }
        const err = error as NodeJS.ErrnoException & { code?: number | string };
        if (typeof err.code === "number") {
          resolve({ exitCode: err.code, stdout: stdout ?? "", stderr: stderr ?? "" });
          return;
        }
        reject(error);
      },
    );
  });
}

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function emailFromProfile(
  profile: ClaudeOAuthAccountProfile | null | undefined,
): string | undefined {
  if (!profile) return undefined;
  return trimmedString(profile.emailAddress) ?? trimmedString(profile.email);
}

function planFromCredentials(creds: ClaudeOAuthCredentials | null | undefined): string | undefined {
  if (!creds) return undefined;
  return trimmedString(creds.subscriptionType) ?? trimmedString(creds.rateLimitTier);
}

function labelFromOAuth(
  creds: ClaudeOAuthCredentials | null | undefined,
  profile: ClaudeOAuthAccountProfile | null | undefined,
): string {
  return (
    emailFromProfile(profile) ??
    trimmedString(profile?.displayName) ??
    trimmedString(profile?.organizationName) ??
    (planFromCredentials(creds) ? `Claude (${planFromCredentials(creds)})` : "Claude.ai Account")
  );
}

function deriveOAuthSlotId(
  profile: ClaudeOAuthAccountProfile | null | undefined,
  creds: ClaudeOAuthCredentials,
): string {
  const identity =
    trimmedString(profile?.accountUuid) ??
    emailFromProfile(profile)?.toLowerCase() ??
    trimmedString(creds.refreshToken) ??
    trimmedString(creds.accessToken);
  if (!identity) {
    return `claude-${randomUUID().slice(0, 8)}`;
  }
  const digest = createHash("sha256").update(identity, "utf8").digest("hex").slice(0, 12);
  return `claude-oauth-${digest}`;
}

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_PATTERN, "");
}

function trimUrlTrailingPunctuation(raw: string): string {
  return raw.replace(/[),.;]+$/u, "");
}

export function extractClaudeAuthorizeUrl(text: string): {
  authorizeUrl?: string;
  redirectUri?: string;
} {
  const clean = stripAnsi(text);
  const matches = clean.match(URL_CANDIDATE_PATTERN) ?? [];
  for (const candidate of matches) {
    const cleaned = trimUrlTrailingPunctuation(candidate);
    let parsed: URL;
    try {
      parsed = new URL(cleaned);
    } catch {
      continue;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") continue;
    const redirectUri = parsed.searchParams.get("redirect_uri") ?? undefined;
    if (redirectUri || /claude\.ai|anthropic\.com/iu.test(parsed.hostname)) {
      return {
        authorizeUrl: parsed.toString(),
        ...(redirectUri ? { redirectUri } : {}),
      };
    }
  }
  return {};
}

function isLoopbackHttpRedirect(uri: string | undefined): boolean {
  if (!uri) return false;
  try {
    const parsed = new URL(uri);
    return (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
    );
  } catch {
    return false;
  }
}

function sanitizeOptionalBaseUrl(raw: string | undefined): string | undefined {
  const value = trimmedString(raw);
  if (!value) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("Custom base URL must be a valid http or https URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Custom base URL must use http or https");
  }
  return parsed.toString().replace(/\/+$/u, "");
}

async function createTempBrowserScript(
  tempDir: string,
  platform: NodeJS.Platform,
): Promise<string> {
  if (platform === "win32") {
    const scriptPath = path.join(tempDir, "open-browser.cmd");
    await writeFile(
      scriptPath,
      [
        "@echo off",
        "setlocal DisableDelayedExpansion",
        'if "%CODEXHOST_BROWSER_URL_FILE%"=="" exit /b 0',
        'set "URL=%~1"',
        'set "OUT=%CODEXHOST_BROWSER_URL_FILE%"',
        "setlocal EnableDelayedExpansion",
        '>"!OUT!" echo(!URL!',
        "",
      ].join("\r\n"),
      "utf8",
    );
    return scriptPath;
  }
  const scriptPath = path.join(tempDir, "open-browser.sh");
  await writeFile(
    scriptPath,
    '#!/bin/sh\nif [ -n "$CODEXHOST_BROWSER_URL_FILE" ]; then\n  printf \'%s\\n\' "$1" > "$CODEXHOST_BROWSER_URL_FILE"\nfi\n',
    { encoding: "utf8", mode: 0o700 },
  );
  await chmod(scriptPath, 0o700);
  return scriptPath;
}

function buildIsolatedLoginEnvironment(
  baseEnvironment: NodeJS.ProcessEnv,
  tempDir: string,
  browserScriptPath: string,
  urlFilePath: string,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...baseEnvironment };
  for (const key of CLAUDE_LOGIN_STRIPPED_ENV_KEYS) {
    delete next[key];
  }
  next.CLAUDE_CONFIG_DIR = tempDir;
  next.BROWSER = browserScriptPath;
  next.CODEXHOST_BROWSER_URL_FILE = urlFilePath;
  return next;
}

function toAuthAccount(
  slot: AuthSlotMetadata,
  activeSlotId: string | undefined,
): HarnessAuthAccount {
  return {
    id: slot.id,
    label: slot.label,
    ...(slot.email ? { email: slot.email } : {}),
    ...(slot.plan ? { plan: slot.plan } : {}),
    ...(slot.provider ? { provider: slot.provider } : {}),
    authKind: slot.authKind,
    active: slot.id === activeSlotId,
    removable: true,
    switchable: true,
    ...(slot.cachedQuotaSummary ? { cachedQuotaSummary: slot.cachedQuotaSummary } : {}),
    updatedAt: slot.updatedAt,
  };
}

function buildBaseEnvAccount(environment: NodeJS.ProcessEnv): HarnessAuthAccount | undefined {
  const hasOAuthToken = Boolean(trimmedString(environment.CLAUDE_CODE_OAUTH_TOKEN));
  const hasAuthToken = Boolean(trimmedString(environment.ANTHROPIC_AUTH_TOKEN));
  const hasApiKey = Boolean(trimmedString(environment.ANTHROPIC_API_KEY));
  if (!hasOAuthToken && !hasAuthToken && !hasApiKey) {
    return undefined;
  }
  let hostLabel: string | undefined;
  const rawBaseUrl = trimmedString(environment.ANTHROPIC_BASE_URL);
  if (rawBaseUrl) {
    try {
      const parsed = new URL(rawBaseUrl);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        hostLabel = parsed.hostname;
      }
    } catch {
      // Ignore malformed ANTHROPIC_BASE_URL during status inspection.
    }
  }
  const label = hasOAuthToken
    ? "Claude OAuth Token (Environment)"
    : hasAuthToken
      ? hostLabel
        ? `Gateway (${hostLabel}) (Environment)`
        : "Anthropic Auth Token (Environment)"
      : hostLabel
        ? `Anthropic API Key (${hostLabel}, Environment)`
        : "Anthropic API Key (Environment)";
  return {
    id: "env",
    label,
    provider: hostLabel ?? "anthropic",
    authKind: "env",
    active: true,
    removable: false,
    switchable: false,
  };
}

function oauthConflictWarningMessage(): string {
  return (
    "CLAUDE_CODE_OAUTH_TOKEN is set in the host environment and overrides native Claude CLI Keychain OAuth; " +
    "CodexHost suppresses it for managed sessions while an OAuth slot is active."
  );
}

export class ClaudeAuthController implements HarnessAuthCapability {
  readonly #command: string | undefined;
  readonly #baseEnvironment: NodeJS.ProcessEnv;
  readonly #storage: ClaudeAuthStorage;
  readonly #slotStore: AuthSlotStore;
  readonly #onAuthChanged: (() => void) | undefined;
  readonly #resolveExecutable: () => string;
  readonly #spawnLoginProcess: ClaudeSpawnLoginProcess;
  readonly #runLogoutCommand: ClaudeRunLogoutCommand;
  readonly #fetch: typeof globalThis.fetch;
  readonly #tempRoot: string;
  readonly #initialUrlWaitMs: number;
  readonly #callbackSettleWaitMs: number;
  readonly #loginTimeoutMs: number;
  readonly #killGraceMs: number;
  readonly #now: () => Date;

  #activeLogin: PendingClaudeOAuthLogin | null = null;
  #runtimeLoaded = false;
  #runtimeLoadPromise: Promise<void> | null = null;
  #runtimeEnvOverrides: Record<string, string | undefined> | null = null;
  #disposed = false;

  constructor(options: ClaudeAuthControllerOptions) {
    this.#command = options.command;
    this.#baseEnvironment = options.environment;
    const deps = options.dependencies ?? {};
    this.#storage = new ClaudeAuthStorage(options.environment, deps.storage);
    const homeDir = resolveClaudeHomeDirectory(options.environment, deps.storage?.homeDirectory);
    const authSlotsDir = options.authSlotsDir ?? path.join(homeDir, ".codexhost", "auth-slots");
    this.#now = deps.now ?? (() => new Date());
    this.#slotStore = createAuthSlotStore({
      harnessId: claudeCodeHarnessId,
      authSlotsDir,
      now: this.#now,
    });
    this.#onAuthChanged = options.onAuthChanged;
    this.#resolveExecutable =
      deps.resolveExecutable ??
      (() =>
        resolveClaudeCodeExecutable({
          ...(this.#command ? { command: this.#command } : {}),
          environment: this.#baseEnvironment,
        }));
    this.#spawnLoginProcess = deps.spawnLoginProcess ?? defaultSpawnLoginProcess;
    this.#runLogoutCommand = deps.runLogoutCommand ?? defaultRunLogoutCommand;
    this.#fetch = deps.fetch ?? globalThis.fetch.bind(globalThis);
    this.#tempRoot = deps.tempRoot ?? os.tmpdir();
    this.#initialUrlWaitMs = deps.initialUrlWaitMs ?? INITIAL_URL_WAIT_MS;
    this.#callbackSettleWaitMs = deps.callbackSettleWaitMs ?? CALLBACK_SETTLE_WAIT_MS;
    this.#loginTimeoutMs = deps.loginTimeoutMs ?? LOGIN_TIMEOUT_MS;
    this.#killGraceMs = deps.killGraceMs ?? PROCESS_CLOSE_TIMEOUT_MS;
    const hasExplicitSlotIndex =
      Boolean(options.authSlotsDir) && existsSync(path.join(this.#slotStore.rootDir, "index.json"));
    this.#runtimeLoaded = !hasExplicitSlotIndex;
  }

  needsRuntimeEnvironmentLoad(): boolean {
    return !this.#runtimeLoaded && !this.#disposed;
  }

  /**
   * Loads active slot runtime environment overrides (e.g., active `secret-form` slot or
   * OAuth `CLAUDE_CODE_OAUTH_TOKEN` suppression) once before child processes spawn.
   */
  async ensureRuntimeEnvironmentLoaded(): Promise<void> {
    if (this.#runtimeLoaded || this.#disposed) return;
    if (!this.#runtimeLoadPromise) {
      this.#runtimeLoadPromise = this.#refreshRuntimeEnvironment().finally(() => {
        this.#runtimeLoadPromise = null;
      });
    }
    await this.#runtimeLoadPromise;
  }

  hasRuntimeEnvironmentOverrides(): boolean {
    return this.#runtimeEnvOverrides !== null;
  }

  /** Applies active slot environment overrides onto a base environment without mutating the input. */
  applyRuntimeEnvironment(baseEnvironment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    if (!this.#runtimeEnvOverrides) {
      return baseEnvironment;
    }
    const next: NodeJS.ProcessEnv = { ...baseEnvironment };
    for (const [key, value] of Object.entries(this.#runtimeEnvOverrides)) {
      if (value === undefined) {
        delete next[key];
      } else {
        next[key] = value;
      }
    }
    return next;
  }

  async #refreshRuntimeEnvironment(): Promise<void> {
    try {
      const index = await this.#slotStore.readIndex();
      const activeSlot = index.activeSlotId
        ? index.slots.find((slot) => slot.id === index.activeSlotId)
        : undefined;
      if (activeSlot && activeSlot.authKind !== "oauth") {
        const payload = await this.#storage.loadSlotPayload(this.#slotStore, activeSlot.id);
        if (payload.kind === "secret-form") {
          const overrides: Record<string, string | undefined> = {};
          for (const key of CLAUDE_SECRET_ENV_KEYS) {
            overrides[key] = undefined;
          }
          for (const [key, value] of Object.entries(payload.env)) {
            if (value) overrides[key] = value;
          }
          this.#runtimeEnvOverrides = overrides;
          this.#runtimeLoaded = true;
          return;
        }
      }
      if (
        activeSlot?.authKind === "oauth" &&
        trimmedString(this.#baseEnvironment.CLAUDE_CODE_OAUTH_TOKEN)
      ) {
        this.#runtimeEnvOverrides = { CLAUDE_CODE_OAUTH_TOKEN: undefined };
      } else {
        this.#runtimeEnvOverrides = null;
      }
    } catch {
      this.#runtimeEnvOverrides = null;
    } finally {
      this.#runtimeLoaded = true;
    }
  }

  async handle(params: HarnessAuthParams): Promise<HarnessAuthStatus> {
    if (params.harnessId !== claudeCodeHarnessId) {
      throw new Error(`Claude AuthController cannot handle harness '${params.harnessId}'`);
    }
    if (this.#disposed) {
      throw new Error("Claude Code auth controller is disposed");
    }
    switch (params.action) {
      case "status":
        return this.#handleStatus();
      case "loginStart":
        return this.#handleLoginStart(params);
      case "loginStatus":
        return this.#handleLoginStatus(params.loginId);
      case "loginSubmit":
        return this.#handleLoginSubmit(params.loginId, params.input);
      case "loginCancel":
        return this.#handleLoginCancel(params.loginId);
      case "switchAccount":
        return this.#handleSwitchAccount(params.accountId);
      case "logout":
        return this.#handleLogout(params.accountId);
    }
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    const active = this.#activeLogin;
    if (active) {
      await this.#cancelPendingLogin(active);
      this.#activeLogin = null;
    }
  }

  #buildActiveLoginStatus(login: PendingClaudeOAuthLogin): HarnessAuthActiveLogin {
    return {
      loginId: login.loginId,
      methodId: CLAUDE_OAUTH_METHOD_ID,
      primitive: "browser-oauth",
      state: login.state,
      ...(login.verificationUri ? { verificationUri: login.verificationUri } : {}),
      ...(login.expectedRedirectUri && isLoopbackHttpRedirect(login.expectedRedirectUri)
        ? { canSubmitCallback: true }
        : {}),
      ...(login.instructions ? { instructions: login.instructions } : {}),
      ...(login.error ? { error: login.error } : {}),
    };
  }

  async #syncLiveOAuthIntoIndex(): Promise<{
    live: ClaudeLiveOAuthState | null;
    readError?: string;
  }> {
    let live: ClaudeLiveOAuthState;
    try {
      live = await this.#storage.readLiveOAuthState();
    } catch (error) {
      if (error instanceof ClaudeKeychainError || error instanceof ClaudeCredentialCorruptedError) {
        return { live: null, readError: sanitizeDiagnosticTail(error.message) };
      }
      return {
        live: null,
        readError: sanitizeDiagnosticTail(error instanceof Error ? error.message : String(error)),
      };
    }

    if (!live.claudeAiOauth) {
      return { live };
    }

    await this.#slotStore.withLock(async () => {
      const index = await this.#slotStore.readIndex();
      const activeSlot = index.activeSlotId
        ? index.slots.find((slot) => slot.id === index.activeSlotId)
        : undefined;
      const email = emailFromProfile(live.oauthAccount);
      const accountUuid = trimmedString(live.oauthAccount?.accountUuid);
      const plan = planFromCredentials(live.claudeAiOauth);

      const hasIdentity = Boolean(accountUuid || email);
      let matched = index.slots.find(
        (slot) =>
          slot.authKind === "oauth" &&
          ((accountUuid && slot.extra?.accountUuid === accountUuid) ||
            (email && slot.email?.toLowerCase() === email.toLowerCase())),
      );
      if (
        !matched &&
        activeSlot?.authKind === "oauth" &&
        (!hasIdentity || (!activeSlot.email && !activeSlot.extra?.accountUuid))
      ) {
        matched = activeSlot;
      }

      const nowIso = this.#now().toISOString();
      const activeIsSecretForm = Boolean(activeSlot && activeSlot.authKind !== "oauth");
      if (!matched) {
        const slotId = deriveOAuthSlotId(live.oauthAccount, live.claudeAiOauth!);
        const metadata: AuthSlotMetadata = {
          id: slotId,
          label: labelFromOAuth(live.claudeAiOauth, live.oauthAccount),
          ...(email ? { email } : {}),
          ...(plan ? { plan } : {}),
          provider: "anthropic",
          authKind: "oauth",
          updatedAt: nowIso,
          ...(accountUuid ? { extra: { accountUuid } } : {}),
        };
        index.slots.push(metadata);
        if (!activeIsSecretForm) {
          index.activeSlotId = slotId;
        }
        await this.#slotStore.writeIndex(index);
      } else {
        const updated: AuthSlotMetadata = {
          ...matched,
          label: labelFromOAuth(live.claudeAiOauth, live.oauthAccount),
          ...(email ? { email } : {}),
          ...(plan ? { plan } : {}),
          updatedAt: nowIso,
          ...(accountUuid ? { extra: { ...(matched.extra ?? {}), accountUuid } } : {}),
        };
        const position = index.slots.findIndex((slot) => slot.id === matched!.id);
        if (position >= 0) {
          index.slots[position] = updated;
        }
        if (!activeIsSecretForm) {
          index.activeSlotId = matched.id;
        }
        await this.#slotStore.writeIndex(index);
      }
    });

    return { live };
  }

  async #handleStatus(extraError?: string): Promise<HarnessAuthStatus> {
    const { live, readError } = await this.#syncLiveOAuthIntoIndex();
    await this.#refreshRuntimeEnvironment();
    const index = await this.#slotStore.readIndex();
    const activeSlot = index.activeSlotId
      ? index.slots.find((slot) => slot.id === index.activeSlotId)
      : undefined;

    const envAccount = buildBaseEnvAccount(this.#baseEnvironment);
    const activeIsOAuth = activeSlot?.authKind === "oauth";
    const hasEffectiveActiveSlot = Boolean(activeSlot && (!activeIsOAuth || live?.claudeAiOauth));
    const usingBaseEnv =
      !hasEffectiveActiveSlot && !live?.claudeAiOauth && envAccount !== undefined;
    const authenticated = Boolean(hasEffectiveActiveSlot || live?.claudeAiOauth || envAccount);

    let effectiveError = extraError ?? readError;
    if (
      !effectiveError &&
      activeIsOAuth &&
      trimmedString(this.#baseEnvironment.CLAUDE_CODE_OAUTH_TOKEN)
    ) {
      effectiveError = oauthConflictWarningMessage();
    }

    const activeAccountId = usingBaseEnv
      ? envAccount.id
      : hasEffectiveActiveSlot
        ? activeSlot!.id
        : index.activeSlotId;
    const slotAccounts = index.slots.map((slot) =>
      toAuthAccount(slot, usingBaseEnv ? undefined : index.activeSlotId),
    );
    const accounts = usingBaseEnv ? [envAccount, ...slotAccounts] : slotAccounts;
    return {
      harnessId: claudeCodeHarnessId,
      mode: "single-slot",
      authenticated,
      ...(activeAccountId ? { activeAccountId } : {}),
      accounts,
      methods: [...CLAUDE_AUTH_METHODS],
      ...(this.#activeLogin
        ? { activeLogin: this.#buildActiveLoginStatus(this.#activeLogin) }
        : {}),
      ...(effectiveError ? { error: effectiveError } : {}),
    };
  }

  async #handleLoginStart(
    params: Extract<HarnessAuthParams, { action: "loginStart" }>,
  ): Promise<HarnessAuthStatus> {
    if (params.methodId === CLAUDE_API_KEY_METHOD_ID) {
      return this.#handleSecretFormLogin(params);
    }
    if (params.methodId === CLAUDE_OAUTH_METHOD_ID) {
      return this.#handleBrowserOAuthLoginStart(params.addAsNewSlot === true);
    }
    throw new Error(`Unsupported Claude Code authentication method '${params.methodId}'`);
  }

  async #handleSecretFormLogin(
    params: Extract<HarnessAuthParams, { action: "loginStart" }>,
  ): Promise<HarnessAuthStatus> {
    const options = params.options ?? {};
    const secrets = params.secrets ?? {};
    const rawAuthMode = trimmedString(options.authMode);
    let authMode: "api-key" | "auth-token" | "oauth-token";
    if (
      rawAuthMode === "api-key" ||
      rawAuthMode === "auth-token" ||
      rawAuthMode === "oauth-token"
    ) {
      authMode = rawAuthMode;
    } else if (trimmedString(secrets.CLAUDE_CODE_OAUTH_TOKEN)) {
      authMode = "oauth-token";
    } else if (trimmedString(secrets.ANTHROPIC_AUTH_TOKEN)) {
      authMode = "auth-token";
    } else {
      authMode = "api-key";
    }

    const secretValue =
      trimmedString(secrets.apiKey) ??
      (authMode === "oauth-token"
        ? trimmedString(secrets.CLAUDE_CODE_OAUTH_TOKEN)
        : authMode === "auth-token"
          ? trimmedString(secrets.ANTHROPIC_AUTH_TOKEN)
          : trimmedString(secrets.ANTHROPIC_API_KEY));
    if (!secretValue) {
      throw new Error("A secret API key or token is required");
    }

    const baseUrl = sanitizeOptionalBaseUrl(options.baseUrl ?? options.ANTHROPIC_BASE_URL);
    const env: Extract<ClaudeSlotPayload, { kind: "secret-form" }>["env"] = {};
    if (authMode === "api-key") {
      env.ANTHROPIC_API_KEY = secretValue;
    } else if (authMode === "auth-token") {
      env.ANTHROPIC_AUTH_TOKEN = secretValue;
    } else {
      env.CLAUDE_CODE_OAUTH_TOKEN = secretValue;
    }
    if (baseUrl) {
      env.ANTHROPIC_BASE_URL = baseUrl;
    }

    let hostLabel: string | undefined;
    if (baseUrl) {
      hostLabel = new URL(baseUrl).hostname;
    }
    const defaultLabel =
      authMode === "oauth-token"
        ? "Claude OAuth Token"
        : hostLabel
          ? `Gateway (${hostLabel})`
          : "Anthropic API Key";
    const label = trimmedString(options.label) ?? defaultLabel;
    const slotId = `claude-key-${randomUUID().slice(0, 8)}`;
    const payload: ClaudeSlotPayload = { kind: "secret-form", authMode, env };
    const metadata: AuthSlotMetadata = {
      id: slotId,
      label,
      provider: hostLabel ?? "anthropic",
      authKind: authMode === "oauth-token" ? "oauth-token" : baseUrl ? "custom-gateway" : "api-key",
      updatedAt: this.#now().toISOString(),
      ...(baseUrl ? { extra: { baseUrl } } : {}),
    };

    const shouldActivate = await this.#slotStore.withLock(async () => {
      const index = await this.#slotStore.readIndex();
      const previousActive = index.activeSlotId
        ? index.slots.find((slot) => slot.id === index.activeSlotId)
        : undefined;
      const activate = !params.addAsNewSlot || !previousActive;

      if (activate && previousActive?.authKind === "oauth") {
        await this.#backupLiveOAuthUnderLocks(previousActive.id);
      }

      await this.#storage.saveSlotPayload(this.#slotStore, slotId, payload);
      index.slots.push(metadata);
      if (activate) {
        index.activeSlotId = slotId;
      }
      await this.#slotStore.writeIndex(index);
      return activate;
    });

    if (shouldActivate) {
      await this.#refreshRuntimeEnvironment();
      this.#onAuthChanged?.();
    }

    return this.#handleStatus();
  }

  async #handleBrowserOAuthLoginStart(addAsNewSlot: boolean): Promise<HarnessAuthStatus> {
    if (this.#activeLogin) {
      await this.#cancelPendingLogin(this.#activeLogin);
      this.#activeLogin = null;
    }

    const executable = this.#resolveExecutable();
    const tempDir = await mkdtemp(path.join(this.#tempRoot, "codexhost-claude-login-"));
    if (this.#storage.platform !== "win32") {
      await chmod(tempDir, 0o700).catch(() => undefined);
    }

    let browserScriptPath: string;
    const urlFilePath = path.join(tempDir, "browser-url.txt");
    try {
      browserScriptPath = await createTempBrowserScript(tempDir, this.#storage.platform);
    } catch (error) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }

    const loginEnv = buildIsolatedLoginEnvironment(
      this.#baseEnvironment,
      tempDir,
      browserScriptPath,
      urlFilePath,
    );
    const tempStorage = this.#storage.forEnvironment({
      ...this.#baseEnvironment,
      CLAUDE_CONFIG_DIR: tempDir,
    });

    let child: ChildProcess;
    try {
      child = this.#spawnLoginProcess(executable, ["auth", "login"], {
        env: loginEnv,
        cwd: tempDir,
        detached: this.#storage.platform !== "win32",
      });
    } catch (error) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }

    const loginId = randomUUID();
    let resolveCompletion!: () => void;
    const completionPromise = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });

    const login: PendingClaudeOAuthLogin = {
      loginId,
      addAsNewSlot,
      tempDir,
      urlFilePath,
      tempStorage,
      child,
      state: "starting",
      instructions:
        "Open the authorization link in your browser. For remote hosts, paste the localhost callback URL after signing in.",
      stdoutTail: "",
      stderrTail: "",
      cancelled: false,
      cleanupPromise: null,
      urlResolvers: [],
      completionPromise,
      pollTimer: null,
      timeoutTimer: null,
    };
    this.#activeLogin = login;

    const stopPollTimer = (): void => {
      if (login.pollTimer) {
        clearInterval(login.pollTimer);
        login.pollTimer = null;
      }
    };

    const clearLoginTimeout = (): void => {
      if (login.timeoutTimer) {
        clearTimeout(login.timeoutTimer);
        login.timeoutTimer = null;
      }
    };

    const notifyUrlCaptured = (rawText: string): void => {
      if (login.verificationUri) return;
      const extracted = extractClaudeAuthorizeUrl(rawText);
      if (!extracted.authorizeUrl) return;
      login.verificationUri = extracted.authorizeUrl;
      if (extracted.redirectUri) {
        login.expectedRedirectUri = extracted.redirectUri;
      }
      stopPollTimer();
      if (login.state === "starting") {
        login.state = "waiting";
      }
      for (const resolve of login.urlResolvers.splice(0)) {
        resolve();
      }
    };

    const pollUrlFile = async (): Promise<void> => {
      if (login.verificationUri || login.cancelled || login.cleanupPromise) {
        stopPollTimer();
        return;
      }
      try {
        const content = await readFile(login.urlFilePath, "utf8");
        if (content.trim()) {
          notifyUrlCaptured(content);
        }
      } catch {
        // File does not exist until BROWSER hook runs.
      }
    };

    login.pollTimer = setInterval(() => {
      void pollUrlFile();
    }, URL_POLL_INTERVAL_MS);
    login.pollTimer.unref?.();

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      login.stdoutTail = (login.stdoutTail + chunk).slice(-8192);
      notifyUrlCaptured(chunk);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      login.stderrTail = (login.stderrTail + chunk).slice(-8192);
      notifyUrlCaptured(chunk);
    });

    const finalize = async (exitCode: number | null, spawnError?: Error): Promise<void> => {
      stopPollTimer();
      clearLoginTimeout();
      try {
        if (login.cancelled) {
          return;
        }
        if (spawnError) {
          login.state = "failed";
          login.error = sanitizeDiagnosticTail(spawnError.message);
          return;
        }
        if (exitCode !== 0) {
          login.state = "failed";
          const detail = sanitizeDiagnosticTail(
            login.stderrTail.trim() ||
              login.stdoutTail.trim() ||
              `exit code ${exitCode ?? "unknown"}`,
          );
          login.error = `Claude login failed: ${detail}`;
          return;
        }
        await this.#finalizeSuccessfulOAuthLogin(login);
        login.state = "succeeded";
      } catch (error) {
        login.state = "failed";
        login.error = sanitizeDiagnosticTail(
          error instanceof Error ? error.message : String(error),
        );
      } finally {
        await this.#cleanupTempLoginResources(login);
        for (const resolve of login.urlResolvers.splice(0)) {
          resolve();
        }
        resolveCompletion();
      }
    };

    let finalized = false;
    child.once("error", (error) => {
      if (finalized) return;
      finalized = true;
      void finalize(null, error);
    });
    child.once("close", (code) => {
      if (finalized) return;
      finalized = true;
      void finalize(code);
    });

    login.timeoutTimer = setTimeout(() => {
      if (finalized || login.cancelled) return;
      finalized = true;
      stopPollTimer();
      clearLoginTimeout();
      void (async () => {
        try {
          await this.#terminateLoginProcess(login.child);
          await this.#cleanupTempLoginResources(login);
        } finally {
          login.state = "failed";
          login.error = "Claude Code login timed out";
          for (const resolve of login.urlResolvers.splice(0)) {
            resolve();
          }
          resolveCompletion();
        }
      })();
    }, this.#loginTimeoutMs);
    login.timeoutTimer.unref?.();

    await this.#waitForUrlOrExit(login, this.#initialUrlWaitMs);
    return this.#handleStatus();
  }

  async #waitForUrlOrExit(login: PendingClaudeOAuthLogin, timeoutMs: number): Promise<void> {
    if (login.verificationUri || login.state === "succeeded" || login.state === "failed") {
      return;
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      login.urlResolvers.push(done);
      void login.completionPromise.then(done);
    });
  }

  async #finalizeSuccessfulOAuthLogin(login: PendingClaudeOAuthLogin): Promise<void> {
    const tempLive = await login.tempStorage.readLiveOAuthState();
    if (!tempLive.claudeAiOauth) {
      throw new Error(
        "Claude login exited cleanly, but no OAuth credentials were written to the isolated session",
      );
    }

    const email = emailFromProfile(tempLive.oauthAccount);
    const accountUuid = trimmedString(tempLive.oauthAccount?.accountUuid);
    const plan = planFromCredentials(tempLive.claudeAiOauth);
    const nowIso = this.#now().toISOString();

    const payload: ClaudeSlotPayload = {
      kind: "oauth",
      claudeAiOauth: tempLive.claudeAiOauth,
      ...(tempLive.oauthAccount ? { oauthAccount: tempLive.oauthAccount } : {}),
    };

    const activated = await this.#slotStore.withLock(async () => {
      const index = await this.#slotStore.readIndex();
      const existing = index.slots.find(
        (slot) =>
          slot.authKind === "oauth" &&
          ((accountUuid && slot.extra?.accountUuid === accountUuid) ||
            (email && slot.email?.toLowerCase() === email.toLowerCase())),
      );
      const slotId =
        existing?.id ?? deriveOAuthSlotId(tempLive.oauthAccount, tempLive.claudeAiOauth!);
      const previousActiveId = index.activeSlotId;
      const previousActive = previousActiveId
        ? index.slots.find((slot) => slot.id === previousActiveId)
        : undefined;

      await this.#storage.saveSlotPayload(this.#slotStore, slotId, payload);

      const metadata: AuthSlotMetadata = {
        id: slotId,
        label: labelFromOAuth(tempLive.claudeAiOauth, tempLive.oauthAccount),
        ...(email ? { email } : {}),
        ...(plan ? { plan } : {}),
        provider: "anthropic",
        authKind: "oauth",
        updatedAt: nowIso,
        ...(accountUuid ? { extra: { accountUuid } } : {}),
      };
      const position = index.slots.findIndex((slot) => slot.id === slotId);
      if (position >= 0) {
        index.slots[position] = metadata;
      } else {
        index.slots.push(metadata);
      }

      const shouldActivate = !login.addAsNewSlot || !previousActive || previousActive.id === slotId;
      if (shouldActivate) {
        await this.#storage.withClaudeLocks({ includeProfileLock: true }, async () => {
          if (
            previousActive &&
            previousActive.id !== slotId &&
            previousActive.authKind === "oauth"
          ) {
            const currentLive = await this.#storage.readLiveOAuthState();
            if (currentLive.claudeAiOauth) {
              await this.#storage.saveSlotPayload(this.#slotStore, previousActive.id, {
                kind: "oauth",
                claudeAiOauth: currentLive.claudeAiOauth,
                ...(currentLive.oauthAccount ? { oauthAccount: currentLive.oauthAccount } : {}),
              });
            }
          }
          await this.#storage.writeLiveOAuthState({
            claudeAiOauth: tempLive.claudeAiOauth,
            oauthAccount: tempLive.oauthAccount,
            updateProfile: true,
          });
        });
        index.activeSlotId = slotId;
      }

      await this.#slotStore.writeIndex(index);
      return shouldActivate;
    });

    if (activated) {
      await this.#refreshRuntimeEnvironment();
    }
    this.#onAuthChanged?.();
  }

  #cleanupTempLoginResources(login: PendingClaudeOAuthLogin): Promise<void> {
    if (!login.cleanupPromise) {
      login.cleanupPromise = (async () => {
        await login.tempStorage
          .deleteMacKeychainItem(login.tempStorage.keychainService)
          .catch(() => undefined);
        await rm(login.tempDir, { recursive: true, force: true }).catch(() => undefined);
      })();
    }
    return login.cleanupPromise;
  }

  async #terminateLoginProcess(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
      } else {
        child.once("exit", () => resolve());
        child.once("close", () => resolve());
      }
    });
    await closeClaudeProcessGroup(child, this.#killGraceMs, false, exited).catch(() => undefined);
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Process already exited.
      }
      await Promise.race([
        exited,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, this.#killGraceMs);
          timer.unref?.();
        }),
      ]);
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      }
    }
  }

  async #cancelPendingLogin(login: PendingClaudeOAuthLogin): Promise<void> {
    login.cancelled = true;
    if (login.pollTimer) {
      clearInterval(login.pollTimer);
      login.pollTimer = null;
    }
    if (login.timeoutTimer) {
      clearTimeout(login.timeoutTimer);
      login.timeoutTimer = null;
    }
    await this.#terminateLoginProcess(login.child);
    await this.#cleanupTempLoginResources(login);
    for (const resolve of login.urlResolvers.splice(0)) {
      resolve();
    }
  }

  async #handleLoginStatus(loginId: string): Promise<HarnessAuthStatus> {
    const active = this.#activeLogin;
    if (!active || active.loginId !== loginId) {
      return this.#handleStatus();
    }
    const status = await this.#handleStatus();
    if (status.activeLogin?.state === "succeeded" || status.activeLogin?.state === "failed") {
      this.#activeLogin = null;
    }
    return status;
  }

  async #handleLoginSubmit(loginId: string, input: string): Promise<HarnessAuthStatus> {
    const active = this.#activeLogin;
    if (!active || active.loginId !== loginId) {
      throw new Error("No active Claude Code login matches the requested loginId");
    }
    if (active.state !== "waiting" && active.state !== "starting") {
      throw new Error("The active Claude Code login is no longer accepting callback submissions");
    }
    if (!active.expectedRedirectUri) {
      throw new Error(
        "Claude Code login has not published a loopback redirect URI yet; retry shortly",
      );
    }

    const validatedUrl = validateLoopbackCallbackUrl(input, active.expectedRedirectUri);
    validatedUrl.hostname = "127.0.0.1";
    const response = await this.#fetch(validatedUrl.toString(), {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status >= 400) {
      throw new Error(`Local OAuth callback listener rejected the URL (HTTP ${response.status})`);
    }

    await Promise.race([
      active.completionPromise,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.#callbackSettleWaitMs);
        timer.unref?.();
      }),
    ]);

    const status = await this.#handleStatus();
    if (status.activeLogin?.state === "succeeded" || status.activeLogin?.state === "failed") {
      this.#activeLogin = null;
    }
    return status;
  }

  async #handleLoginCancel(loginId: string): Promise<HarnessAuthStatus> {
    const active = this.#activeLogin;
    if (active && active.loginId === loginId) {
      await this.#cancelPendingLogin(active);
      this.#activeLogin = null;
    }
    return this.#handleStatus();
  }

  async #backupLiveOAuthUnderLocks(previousSlotId: string): Promise<void> {
    await this.#storage.withClaudeLocks({ includeProfileLock: true }, async () => {
      const live = await this.#storage.readLiveOAuthState();
      if (!live.claudeAiOauth) return;
      await this.#storage.saveSlotPayload(this.#slotStore, previousSlotId, {
        kind: "oauth",
        claudeAiOauth: live.claudeAiOauth,
        ...(live.oauthAccount ? { oauthAccount: live.oauthAccount } : {}),
      });
    });
  }

  async #handleSwitchAccount(accountId: string): Promise<HarnessAuthStatus> {
    await this.#syncLiveOAuthIntoIndex();
    let conflictWarning: string | undefined;

    await this.#slotStore.withLock(async () => {
      const index = await this.#slotStore.readIndex();
      const targetSlot = index.slots.find((slot) => slot.id === accountId);
      if (!targetSlot) {
        throw new Error(`Claude Code account slot '${accountId}' does not exist`);
      }

      const previousSlotId = index.activeSlotId;
      const previousSlot = previousSlotId
        ? index.slots.find((slot) => slot.id === previousSlotId)
        : undefined;

      if (previousSlotId === accountId) {
        if (
          targetSlot.authKind === "oauth" &&
          trimmedString(this.#baseEnvironment.CLAUDE_CODE_OAUTH_TOKEN)
        ) {
          conflictWarning = oauthConflictWarningMessage();
        }
        return;
      }

      const targetPayload = await this.#storage.loadSlotPayload(this.#slotStore, accountId);

      if (targetPayload.kind === "oauth") {
        // Switching to OAuth: lock in canonical order, save live credentials back to previous OAuth
        // slot before overwriting, and NEVER invoke `claude auth logout`.
        await this.#storage.withClaudeLocks({ includeProfileLock: true }, async () => {
          if (previousSlot?.authKind === "oauth") {
            const live = await this.#storage.readLiveOAuthState();
            if (live.claudeAiOauth) {
              await this.#storage.saveSlotPayload(this.#slotStore, previousSlot.id, {
                kind: "oauth",
                claudeAiOauth: live.claudeAiOauth,
                ...(live.oauthAccount ? { oauthAccount: live.oauthAccount } : {}),
              });
              const pos = index.slots.findIndex((slot) => slot.id === previousSlot.id);
              if (pos >= 0) {
                index.slots[pos] = {
                  ...index.slots[pos]!,
                  updatedAt: this.#now().toISOString(),
                };
              }
            }
          }
          await this.#storage.writeLiveOAuthState({
            claudeAiOauth: targetPayload.claudeAiOauth,
            oauthAccount: targetPayload.oauthAccount ?? null,
            updateProfile: true,
          });
        });
        if (trimmedString(this.#baseEnvironment.CLAUDE_CODE_OAUTH_TOKEN)) {
          conflictWarning = oauthConflictWarningMessage();
        }
      } else {
        // Switching to a secret-form slot (API key / gateway / token): back up previous live OAuth
        // first without modifying live Keychain credentials.
        if (previousSlot?.authKind === "oauth") {
          await this.#backupLiveOAuthUnderLocks(previousSlot.id);
        }
      }

      index.activeSlotId = accountId;
      await this.#slotStore.writeIndex(index);
    });

    await this.#refreshRuntimeEnvironment();
    this.#onAuthChanged?.();
    return this.#handleStatus(conflictWarning);
  }

  async #handleLogout(accountId?: string): Promise<HarnessAuthStatus> {
    const index = await this.#slotStore.readIndex();
    const targetId = accountId ?? index.activeSlotId;

    // Removing a non-active saved slot never revokes or mutates live credentials.
    if (accountId && accountId !== index.activeSlotId) {
      const exists = index.slots.some((slot) => slot.id === accountId);
      if (!exists) {
        throw new Error(`Claude Code account slot '${accountId}' does not exist`);
      }
      await this.#storage.deleteSlotPayload(this.#slotStore, accountId);
      return this.#handleStatus();
    }

    const activeSlot = targetId ? index.slots.find((slot) => slot.id === targetId) : undefined;

    if (activeSlot && activeSlot.authKind !== "oauth") {
      await this.#storage.deleteSlotPayload(this.#slotStore, activeSlot.id);
      await this.#refreshRuntimeEnvironment();
      this.#onAuthChanged?.();
      return this.#handleStatus();
    }

    // Explicit logout of the active OAuth account invokes `claude auth logout` to revoke
    // server-side tokens, then clears live `claudeAiOauth` + `oauthAccount` while preserving
    // `mcpOAuth` and all other profile settings.
    let logoutWarning: string | undefined;
    try {
      const executable = this.#resolveExecutable();
      const logoutEnv: NodeJS.ProcessEnv = { ...this.#baseEnvironment };
      delete logoutEnv.CLAUDECODE;
      delete logoutEnv.CLAUDE_CODE_ENTRYPOINT;
      const result = await this.#runLogoutCommand(executable, ["auth", "logout"], {
        env: logoutEnv,
        timeoutMs: LOGOUT_TIMEOUT_MS,
      });
      if (result.exitCode !== 0) {
        const detail = sanitizeDiagnosticTail(result.stderr.trim() || result.stdout.trim());
        logoutWarning = detail
          ? `claude auth logout exited with code ${result.exitCode}: ${detail}`
          : undefined;
      }
    } catch (error) {
      logoutWarning = sanitizeDiagnosticTail(
        error instanceof Error ? error.message : String(error),
      );
    }

    await this.#storage.withClaudeLocks({ includeProfileLock: true }, async () => {
      await this.#storage.writeLiveOAuthState({
        claudeAiOauth: null,
        oauthAccount: null,
        updateProfile: true,
      });
    });

    if (activeSlot) {
      await this.#storage.deleteSlotPayload(this.#slotStore, activeSlot.id);
    } else {
      await this.#slotStore.setActiveSlot(undefined);
    }

    await this.#refreshRuntimeEnvironment();
    this.#onAuthChanged?.();
    return this.#handleStatus(logoutWarning);
  }
}
