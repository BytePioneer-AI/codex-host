import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  authErrorFields,
  SanitizedAuthError,
  type HarnessAuthCapability,
  type HarnessCredentialImports,
} from "@codexhost/harness-adapter";
import {
  harnessAdapterAuthStatusSchema,
  harnessIdSchema,
  type HarnessAuthAccount,
  type HarnessAuthActiveLogin,
  type HarnessAuthMethod,
  type HarnessAuthParams,
  type HarnessAuthStatus,
} from "@codexhost/shared-contracts";

import { findPiPackageDirectory, resolvePiExecutable } from "./command.js";
import { resolvePiAgentDir } from "./pi-agent-dir.js";

const piHarnessId = harnessIdSchema.parse("pi");

const MAX_ACCOUNTS = 64;
const MAX_METHODS = 32;
const MAX_OPTIONS = 64;
const IMPORT_ACCOUNT_PREFIX = "codexhost-account-";
const OAUTH_METHOD_PREFIX = "oauth:";
const API_KEY_METHOD_ID = "api-key";
const API_KEY_METHOD_PREFIX = "api-key:";
const DEFAULT_LOGIN_READY_WAIT_MS = 4_500;
const DEFAULT_SUBMIT_SETTLE_WAIT_MS = 1_500;
const DEFAULT_MAX_LOGIN_LIFETIME_MS = 10 * 60_000;
const PI_AUTH_INSTALLATION_ERROR =
  "Pi in-app authentication requires the official Pi installer or an npm installation of @earendil-works/pi-coding-agent. Standalone binaries are not supported for in-app login.";

const POPULAR_PROVIDER_ORDER = [
  "anthropic",
  "openai",
  "openai-codex",
  "google",
  "openrouter",
  "xai",
  "github-copilot",
  "deepseek",
  "groq",
  "mistral",
  "zai",
  "moonshotai",
  "minimax",
  "fireworks",
  "together",
];

export interface PiAuthPrompt {
  signal?: AbortSignal;
  type: "text" | "secret" | "select" | "manual_code";
  message: string;
  placeholder?: string;
  options?: readonly { id: string; label: string; description?: string }[];
}

export type PiAuthEvent =
  | { type: "info"; message: string; links?: readonly { url: string; label?: string }[] }
  | { type: "auth_url"; url: string; instructions?: string }
  | {
      type: "device_code";
      userCode: string;
      verificationUri: string;
      intervalSeconds?: number;
      expiresInSeconds?: number;
    }
  | { type: "progress"; message: string };

export interface PiAuthInteraction {
  signal?: AbortSignal;
  prompt(prompt: PiAuthPrompt): Promise<string>;
  notify(event: PiAuthEvent): void;
}

export interface PiProviderDescriptor {
  id: string;
  name?: string;
  auth?: {
    oauth?: {
      name?: string;
      loginLabel?: string;
    };
    apiKey?: {
      name?: string;
      login?: unknown;
    };
  };
}

export interface PiAuthStorageBackend {
  withLock?<T>(fn: (current: string | undefined) => { result: T; next?: string }): T;
  withLockAsync?<T>(
    fn: (current: string | undefined) => Promise<{ result: T; next?: string }>,
    options?: { signal?: AbortSignal },
  ): Promise<T>;
}

export interface PiModelRuntimeLike {
  getProviders(): readonly PiProviderDescriptor[];
  login(
    providerId: string,
    type: "api_key" | "oauth",
    interaction: PiAuthInteraction,
    options?: { signal?: AbortSignal; getDeviceId?: () => string },
  ): Promise<unknown>;
  logout(providerId: string, options?: { signal?: AbortSignal }): Promise<void>;
}

interface PiDeviceSettings {
  getOrCreateDeviceId(): string;
  flush(): Promise<void>;
}

export interface PiLoadedAuthRuntime {
  backend: PiAuthStorageBackend;
  runtime: PiModelRuntimeLike;
  deviceSettings?: PiDeviceSettings;
}

export interface PiAuthOptions {
  command?: string;
  environment?: NodeJS.ProcessEnv;
  credentialImports?: HarnessCredentialImports;
  onMutated?: () => void;
  /** Test hook to inject a mocked Pi auth storage backend + ModelRuntime. */
  loadRuntime?: (input: { agentDir: string; authPath: string }) => Promise<PiLoadedAuthRuntime>;
  loginReadyWaitMs?: number;
  submitSettleWaitMs?: number;
  maxLoginLifetimeMs?: number;
}

class PiUnsupportedLayoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PiUnsupportedLayoutError";
  }
}

interface PendingPrompt {
  prompt: PiAuthPrompt;
  resolve: (value: string) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

interface ActivePiOAuthLogin {
  loginId: string;
  redactionSecrets: string[];
  methodId: string;
  providerId: string;
  primitive: "browser-oauth" | "device-code";
  state: HarnessAuthActiveLogin["state"];
  controller: AbortController;
  verificationUri?: string;
  userCode?: string;
  canSubmitCode: boolean;
  canSubmitCallback: boolean;
  instructions?: string;
  expiresAt?: string;
  error?: string | SanitizedAuthError;
  pendingPrompt: PendingPrompt | null;
  readyResolve?: () => void;
  submitSettleResolve?: (() => void) | undefined;
  timer: ReturnType<typeof setTimeout>;
}

function clampString(value: string, max: number): string {
  const trimmed = value.trim();
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeHttpUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

// Pi providers may echo just the decoded code or state after consuming a callback.
function submittedLoginSecrets(input: string): string[] {
  const secrets = new Set([input]);
  const url = URL.parse(input);
  const sections = url ? [url.search.slice(1), url.hash.slice(1)] : input.split("#");
  for (const section of sections) {
    for (const field of section.split("&")) {
      // A bare code or state may contain trailing "=" padding.
      if (field.length >= 3) secrets.add(field);
      const value = field.slice(field.indexOf("=") + 1);
      if (value.length >= 3) secrets.add(value);
    }
    for (const value of new URLSearchParams(section).values()) {
      if (value.length >= 3) secrets.add(value);
    }
  }
  return [...secrets];
}

function loginError(
  error: unknown,
  fallback: string,
  params?: HarnessAuthParams,
  extraSecrets: readonly string[] = [],
): SanitizedAuthError {
  return new SanitizedAuthError(error, { fallback, params, extraSecrets, maxLength: 1024 });
}

/** Locally extracts only an email label from a JWT access token without exposing token contents. */
function extractSanitizedEmailFromOAuth(credential: Record<string, unknown>): string | undefined {
  if (credential.type !== "oauth" || typeof credential.access !== "string") return undefined;
  const parts = credential.access.split(".");
  if (parts.length < 2 || !parts[1]) return undefined;
  try {
    const claims: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (!isObjectRecord(claims)) return undefined;
    const profile = claims["https://api.openai.com/profile"];
    const email = isObjectRecord(profile) ? profile.email : claims.email;
    if (typeof email === "string" && email.trim() && email.length <= 320) {
      return email.trim();
    }
  } catch {
    // Non-JWT access token; ignore.
  }
  return undefined;
}

async function readBackendAuthRaw(backend: PiAuthStorageBackend): Promise<string | undefined> {
  if (backend.withLockAsync) {
    return backend.withLockAsync(async (current) => ({ result: current }));
  }
  if (backend.withLock) {
    return backend.withLock((current) => ({ result: current }));
  }
  return undefined;
}

async function writeBackendApiKey(
  backend: PiAuthStorageBackend,
  providerId: string,
  apiKey: string,
  signal?: AbortSignal,
): Promise<void> {
  const updater = (current: string | undefined): { result: void; next: string } => {
    let parsed: Record<string, unknown> = {};
    if (current && current.trim().length > 0) {
      const value: unknown = JSON.parse(current);
      if (!isObjectRecord(value)) {
        throw new Error("Invalid Pi auth store format");
      }
      parsed = { ...value };
    }
    parsed[providerId] = { type: "api_key", key: apiKey };
    return { result: undefined, next: `${JSON.stringify(parsed, null, 2)}\n` };
  };

  if (backend.withLockAsync) {
    await backend.withLockAsync(async (current) => updater(current), {
      ...(signal ? { signal } : {}),
    });
    return;
  }
  if (backend.withLock) {
    backend.withLock(updater);
    return;
  }
  throw new Error("Pi auth storage backend does not support locked writes");
}

/** Load the auth runtime belonging to the selected Pi CLI. */
async function loadInstalledPiAuthRuntime(
  command: string | undefined,
  environment: NodeJS.ProcessEnv,
  agentDir: string,
  authPath: string,
  methodId?: string,
): Promise<PiLoadedAuthRuntime> {
  const resolved = resolvePiExecutable({
    ...(command ? { command } : {}),
    environment,
  });
  if (!path.isAbsolute(resolved) || !existsSync(resolved)) {
    throw new PiUnsupportedLayoutError(
      "Pi CLI executable was not found. Use the official Pi installer or npm to manage Pi credentials in app.",
    );
  }
  const packageDir = findPiPackageDirectory(resolved);
  if (!packageDir) {
    throw new PiUnsupportedLayoutError(PI_AUTH_INSTALLATION_ERROR);
  }

  const authStoragePath = path.join(packageDir, "dist", "core", "auth-storage.js");
  const modelRuntimePath = path.join(packageDir, "dist", "core", "model-runtime.js");
  if (!existsSync(authStoragePath) || !existsSync(modelRuntimePath)) {
    throw new PiUnsupportedLayoutError(
      "Installed Pi package does not expose dist/core/auth-storage.js and dist/core/model-runtime.js. Update @earendil-works/pi-coding-agent to manage credentials in app.",
    );
  }

  const [storageModule, runtimeModule] = (await Promise.all([
    import(pathToFileURL(authStoragePath).href),
    import(pathToFileURL(modelRuntimePath).href),
  ])) as [
    {
      FileAuthStorageBackend?: new (authPath?: string) => PiAuthStorageBackend;
      AuthStorage?: { fromStorage(backend: PiAuthStorageBackend): unknown };
    },
    {
      ModelRuntime?: {
        create(options?: Record<string, unknown>): Promise<PiModelRuntimeLike>;
      };
    },
  ];

  if (
    typeof storageModule.FileAuthStorageBackend !== "function" ||
    typeof storageModule.AuthStorage?.fromStorage !== "function" ||
    typeof runtimeModule.ModelRuntime?.create !== "function"
  ) {
    throw new PiUnsupportedLayoutError(
      "Installed Pi package version does not expose compatible AuthStorage/ModelRuntime APIs.",
    );
  }

  const backend = new storageModule.FileAuthStorageBackend(authPath);
  const credentials = storageModule.AuthStorage.fromStorage(backend);
  const runtime = await runtimeModule.ModelRuntime.create({
    credentials,
    authPath,
    modelsPath: path.join(agentDir, "models.json"),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const loaded: PiLoadedAuthRuntime = { backend, runtime };
  if (methodId !== `${OAUTH_METHOD_PREFIX}openai`) return loaded;

  const settingsPath = path.join(packageDir, "dist", "core", "settings-manager.js");
  if (!existsSync(settingsPath)) return loaded;
  const { SettingsManager } = (await import(pathToFileURL(settingsPath).href)) as {
    SettingsManager?: {
      create(cwd: string, agentDir: string, options: { projectTrusted: boolean }): PiDeviceSettings;
    };
  };
  const settings = SettingsManager?.create?.(process.cwd(), agentDir, { projectTrusted: false });
  if (typeof settings?.getOrCreateDeviceId === "function") loaded.deviceSettings = settings;
  return loaded;
}

function providerSortRank(id: string): number {
  const index = POPULAR_PROVIDER_ORDER.indexOf(id.toLowerCase());
  return index >= 0 ? index : POPULAR_PROVIDER_ORDER.length;
}

function buildPiMethods(providers: readonly PiProviderDescriptor[]): HarnessAuthMethod[] {
  const sorted = [...providers].sort((left, right) => {
    const rankDiff = providerSortRank(left.id) - providerSortRank(right.id);
    if (rankDiff !== 0) return rankDiff;
    return left.id.localeCompare(right.id);
  });

  const oauthMethods: HarnessAuthMethod[] = [];
  const apiKeyOptions: Array<{ value: string; label: string }> = [];

  for (const provider of sorted) {
    const id = provider.id?.trim();
    if (!id) continue;
    const displayName = provider.name?.trim() || id;

    if (provider.auth?.oauth) {
      const oauthLabel =
        provider.auth.oauth.loginLabel?.trim() ||
        provider.auth.oauth.name?.trim() ||
        `${displayName} (OAuth)`;
      oauthMethods.push({
        id: clampString(`${OAUTH_METHOD_PREFIX}${id}`, 128),
        label: clampString(oauthLabel, 256),
        primitive: "browser-oauth",
        supportsAddSlot: false,
        remoteSupported: true,
      });
    }

    if (provider.auth?.apiKey && apiKeyOptions.length < MAX_OPTIONS) {
      apiKeyOptions.push({
        value: clampString(id, 256),
        label: clampString(provider.auth.apiKey.name?.trim() || displayName, 256),
      });
    }
  }

  const apiKeyMethod: HarnessAuthMethod | undefined =
    apiKeyOptions.length > 0
      ? {
          id: API_KEY_METHOD_ID,
          label: "API Key",
          description: "Store an API key in Pi's auth.json for a provider",
          primitive: "secret-form",
          fields: [
            {
              id: "provider",
              label: "Provider",
              type: "select",
              required: true,
              options: apiKeyOptions,
            },
            {
              id: "apiKey",
              label: "API Key",
              type: "secret",
              required: true,
            },
          ],
          supportsAddSlot: false,
          remoteSupported: true,
        }
      : undefined;

  const oauthBudget = apiKeyMethod ? MAX_METHODS - 1 : MAX_METHODS;
  return [...oauthMethods.slice(0, oauthBudget), ...(apiKeyMethod ? [apiKeyMethod] : [])];
}

function buildActiveLoginSnapshot(
  session: ActivePiOAuthLogin,
  overrideState?: HarnessAuthActiveLogin["state"],
  overrideError?: string | SanitizedAuthError,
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
    ...(session.canSubmitCode ? { canSubmitCode: true } : {}),
    ...(session.canSubmitCallback ? { canSubmitCallback: true } : {}),
    ...(session.instructions ? { instructions: session.instructions } : {}),
    ...(session.expiresAt ? { expiresAt: session.expiresAt } : {}),
    ...(error ? { error: typeof error === "string" ? error : error.message } : {}),
  };
}

function formatPromptInstructions(prompt: PiAuthPrompt): string {
  if (prompt.type === "select" && prompt.options && prompt.options.length > 0) {
    const choices = prompt.options.map((option) => `${option.id} (${option.label})`).join(", ");
    return clampString(`${prompt.message} Options: ${choices}`, 2048);
  }
  return clampString(prompt.message, 2048);
}

function makeAbortError(message: string): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

export function createPiAuthCapability(options: PiAuthOptions = {}): HarnessAuthCapability {
  const loginReadyWaitMs = options.loginReadyWaitMs ?? DEFAULT_LOGIN_READY_WAIT_MS;
  const submitSettleWaitMs = options.submitSettleWaitMs ?? DEFAULT_SUBMIT_SETTLE_WAIT_MS;
  const maxLoginLifetimeMs = options.maxLoginLifetimeMs ?? DEFAULT_MAX_LOGIN_LIFETIME_MS;

  let activeLogin: ActivePiOAuthLogin | null = null;
  let disposed = false;

  const effectiveEnv = (): NodeJS.ProcessEnv => ({
    ...process.env,
    ...options.environment,
  });

  const loadRuntime = async (methodId?: string): Promise<PiLoadedAuthRuntime> => {
    const env = effectiveEnv();
    const agentDir = resolvePiAgentDir(env);
    const authPath = path.join(agentDir, "auth.json");
    return options.loadRuntime
      ? options.loadRuntime({ agentDir, authPath })
      : loadInstalledPiAuthRuntime(options.command, env, agentDir, authPath, methodId);
  };

  const stopActiveLogin = (): void => {
    const current = activeLogin;
    if (!current) return;
    activeLogin = null;
    current.redactionSecrets = [];
    clearTimeout(current.timer);
    if (current.pendingPrompt) {
      const pending = current.pendingPrompt;
      current.pendingPrompt = null;
      pending.cleanup();
      pending.reject(makeAbortError("Pi sign-in was cancelled"));
    }
    if (!current.controller.signal.aborted) {
      current.controller.abort();
    }
    current.readyResolve?.();
    current.submitSettleResolve?.();
  };

  const readOwnedImportNames = async (): Promise<Map<string, string | undefined>> => {
    const map = new Map<string, string | undefined>();
    if (!options.credentialImports) return map;
    try {
      const records = await options.credentialImports.list();
      for (const record of records) {
        map.set(record.name, record.source.label);
      }
    } catch {
      // A missing agentDir or unsupported layout means no managed imports to list.
    }
    return map;
  };

  const readSanitizedAccounts = async (
    backend: PiAuthStorageBackend,
    providers: readonly PiProviderDescriptor[],
  ): Promise<HarnessAuthAccount[]> => {
    const [rawAuth, ownedImports] = await Promise.all([
      readBackendAuthRaw(backend).catch(() => undefined),
      readOwnedImportNames(),
    ]);
    if (!rawAuth || !rawAuth.trim()) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawAuth);
    } catch {
      return [];
    }
    if (!isObjectRecord(parsed)) return [];

    const providerNames = new Map<string, string>();
    for (const provider of providers) {
      if (provider.id) providerNames.set(provider.id, provider.name?.trim() || provider.id);
    }

    const accounts: HarnessAuthAccount[] = [];
    for (const providerId of Object.keys(parsed).sort((a, b) => a.localeCompare(b))) {
      if (accounts.length >= MAX_ACCOUNTS) break;
      const entry = parsed[providerId];
      if (!isObjectRecord(entry)) continue;
      const rawType = typeof entry.type === "string" ? entry.type : "unknown";
      const authKind = rawType === "oauth" || rawType === "api_key" ? rawType : "unknown";
      const email = extractSanitizedEmailFromOAuth(entry);
      const isOwnedImport = ownedImports.has(providerId);
      const importLabel = ownedImports.get(providerId);
      const id = isOwnedImport
        ? clampString(`${IMPORT_ACCOUNT_PREFIX}${providerId}`, 256)
        : clampString(providerId, 256);
      const label = clampString(
        importLabel || email || providerNames.get(providerId) || providerId,
        320,
      );

      accounts.push({
        id,
        label,
        ...(email ? { email: clampString(email, 320) } : {}),
        provider: clampString(providerId, 128),
        authKind,
        active: true,
        removable: true,
        switchable: false,
      });
    }
    return accounts;
  };

  const buildStatus = async (overrides?: {
    loaded?: { backend: PiAuthStorageBackend; runtime: PiModelRuntimeLike };
    activeLogin?: HarnessAuthActiveLogin;
    error?: string | SanitizedAuthError;
  }): Promise<HarnessAuthStatus> => {
    const secrets = activeLogin?.redactionSecrets;
    try {
      const loaded = overrides?.loaded ?? (await loadRuntime());
      const providers = loaded.runtime.getProviders();
      const accounts = await readSanitizedAccounts(loaded.backend, providers);
      const methods = buildPiMethods(providers);
      const activeAccount = accounts[0];

      return harnessAdapterAuthStatusSchema.parse({
        harnessId: piHarnessId,
        mode: "coexistence",
        authenticated: accounts.length > 0,
        ...(activeAccount ? { activeAccountId: activeAccount.id } : {}),
        accounts,
        methods,
        ...(overrides?.activeLogin ? { activeLogin: overrides.activeLogin } : {}),
        ...authErrorFields(overrides?.error),
      });
    } catch (error) {
      const message =
        overrides?.error ?? loginError(error, PI_AUTH_INSTALLATION_ERROR, undefined, secrets);
      return harnessAdapterAuthStatusSchema.parse({
        harnessId: piHarnessId,
        mode: "coexistence",
        authenticated: false,
        accounts: [],
        methods: [],
        ...(overrides?.activeLogin ? { activeLogin: overrides.activeLogin } : {}),
        ...authErrorFields(message),
      });
    }
  };

  return {
    dispose(): void {
      disposed = true;
      stopActiveLogin();
    },

    async handle(params: HarnessAuthParams): Promise<HarnessAuthStatus> {
      if (disposed) {
        return harnessAdapterAuthStatusSchema.parse({
          harnessId: piHarnessId,
          mode: "coexistence",
          authenticated: false,
          accounts: [],
          methods: [],
          error: "Pi Adapter is closed",
        });
      }

      if (params.action === "status") {
        if (activeLogin) {
          if (activeLogin.state === "succeeded") {
            stopActiveLogin();
            return buildStatus();
          }
          if (activeLogin.state === "failed") {
            const err = activeLogin.error;
            stopActiveLogin();
            return buildStatus(err ? { error: err } : undefined);
          }
          return buildStatus({ activeLogin: buildActiveLoginSnapshot(activeLogin) });
        }
        return buildStatus();
      }

      if (params.action === "loginStart") {
        const methodId = params.methodId.trim();
        let loaded: PiLoadedAuthRuntime;
        try {
          loaded = await loadRuntime(methodId);
        } catch (error) {
          return buildStatus({
            error: loginError(error, PI_AUTH_INSTALLATION_ERROR, params),
          });
        }
        if (disposed) {
          return harnessAdapterAuthStatusSchema.parse({
            harnessId: piHarnessId,
            mode: "coexistence",
            authenticated: false,
            accounts: [],
            methods: [],
            error: "Pi Adapter is closed",
          });
        }

        // API key flow
        if (methodId === API_KEY_METHOD_ID || methodId.startsWith(API_KEY_METHOD_PREFIX)) {
          const providerId =
            methodId === API_KEY_METHOD_ID
              ? (params.options?.provider ?? "").trim()
              : methodId.slice(API_KEY_METHOD_PREFIX.length).trim();
          const apiKey = (params.secrets?.apiKey ?? params.secrets?.key ?? "").trim();
          if (!providerId) {
            return buildStatus({ loaded, error: "Provider selection is required." });
          }
          if (!apiKey) {
            return buildStatus({ loaded, error: "API key is required." });
          }

          const provider = loaded.runtime
            .getProviders()
            .find((candidate) => candidate.id === providerId);
          try {
            if (provider?.auth?.apiKey?.login) {
              const controller = new AbortController();
              let keySupplied = false;
              const autoInteraction: PiAuthInteraction = {
                signal: controller.signal,
                notify: () => undefined,
                prompt: async (prompt) => {
                  if (prompt.type === "secret" || !keySupplied) {
                    keySupplied = true;
                    return apiKey;
                  }
                  const extraValue = params.options?.[prompt.message] ?? params.options?.value;
                  if (extraValue !== undefined) return extraValue;
                  throw new Error(
                    `Provider '${providerId}' requires additional input: ${prompt.message}`,
                  );
                },
              };
              await loaded.runtime.login(providerId, "api_key", autoInteraction, {
                signal: controller.signal,
              });
            } else {
              await writeBackendApiKey(loaded.backend, providerId, apiKey);
            }
            options.onMutated?.();
            return await buildStatus({ loaded });
          } catch (error) {
            return buildStatus({
              loaded,
              error: loginError(error, `Failed to save API key for '${providerId}'`, params),
            });
          }
        }

        // OAuth flow
        if (!methodId.startsWith(OAUTH_METHOD_PREFIX)) {
          return buildStatus({ loaded, error: `Unsupported Pi auth method '${methodId}'.` });
        }
        const providerId = methodId.slice(OAUTH_METHOD_PREFIX.length).trim();
        if (!providerId) {
          return buildStatus({ loaded, error: "Invalid Pi OAuth provider method." });
        }

        stopActiveLogin();

        const controller = new AbortController();
        let readyResolve: (() => void) | undefined;
        const readyPromise = new Promise<void>((resolve) => {
          readyResolve = resolve;
        });

        const session: ActivePiOAuthLogin = {
          loginId: randomUUID(),
          redactionSecrets: Object.values(params.secrets ?? {}),
          methodId,
          providerId,
          primitive: "browser-oauth",
          state: "starting",
          controller,
          canSubmitCode: false,
          canSubmitCallback: false,
          pendingPrompt: null,
          timer: setTimeout(() => {
            if (activeLogin === session) {
              session.state = "failed";
              session.error = "Pi OAuth sign-in timed out";
              session.redactionSecrets = [];
              controller.abort();
              session.readyResolve?.();
              session.submitSettleResolve?.();
            }
          }, maxLoginLifetimeMs),
          ...(readyResolve ? { readyResolve } : {}),
        };
        session.timer.unref?.();
        activeLogin = session;

        const interaction: PiAuthInteraction = {
          signal: controller.signal,
          notify(event) {
            if (event.type === "auth_url") {
              const url = safeHttpUrl(event.url);
              if (url) session.verificationUri = url;
              if (event.instructions) {
                session.instructions = clampString(event.instructions, 2048);
              }
              session.primitive = "browser-oauth";
              if (session.state === "starting") session.state = "waiting";
              session.readyResolve?.();
            } else if (event.type === "device_code") {
              const url = safeHttpUrl(event.verificationUri);
              if (url) session.verificationUri = url;
              session.userCode = clampString(event.userCode, 128);
              session.primitive = "device-code";
              if (
                typeof event.expiresInSeconds === "number" &&
                Number.isFinite(event.expiresInSeconds) &&
                event.expiresInSeconds > 0
              ) {
                session.expiresAt = new Date(
                  Date.now() + event.expiresInSeconds * 1000,
                ).toISOString();
              }
              if (session.state === "starting") session.state = "waiting";
              session.readyResolve?.();
            } else if (event.type === "progress") {
              if (event.message) {
                session.instructions = clampString(event.message, 2048);
              }
            } else if (event.type === "info") {
              if (event.message) {
                session.instructions = clampString(event.message, 2048);
              }
              if (!session.verificationUri && event.links?.[0]?.url) {
                const url = safeHttpUrl(event.links[0].url);
                if (url) session.verificationUri = url;
              }
            }
          },
          prompt(prompt) {
            if (controller.signal.aborted || prompt.signal?.aborted) {
              return Promise.reject(makeAbortError("Pi OAuth prompt aborted"));
            }
            return new Promise<string>((resolve, reject) => {
              session.state = "waiting";
              session.instructions = formatPromptInstructions(prompt);
              session.canSubmitCode = true;
              session.canSubmitCallback = prompt.type === "manual_code";

              const onAbort = () => {
                if (session.pendingPrompt?.resolve === resolve) {
                  session.pendingPrompt = null;
                  session.canSubmitCode = false;
                  session.canSubmitCallback = false;
                }
                cleanup();
                reject(makeAbortError("Pi OAuth prompt aborted"));
              };
              const cleanup = () => {
                controller.signal.removeEventListener("abort", onAbort);
                prompt.signal?.removeEventListener("abort", onAbort);
              };
              controller.signal.addEventListener("abort", onAbort, { once: true });
              prompt.signal?.addEventListener("abort", onAbort, { once: true });

              session.pendingPrompt = { prompt, resolve, reject, cleanup };
              session.readyResolve?.();
              session.submitSettleResolve?.();
            });
          },
        };

        const { deviceSettings } = loaded;
        void loaded.runtime
          .login(providerId, "oauth", interaction, {
            signal: controller.signal,
            ...(deviceSettings ? { getDeviceId: () => deviceSettings.getOrCreateDeviceId() } : {}),
          })
          .then(() => {
            clearTimeout(session.timer);
            if (session.pendingPrompt) {
              session.pendingPrompt.cleanup();
              session.pendingPrompt = null;
            }
            session.canSubmitCode = false;
            session.canSubmitCallback = false;
            if (controller.signal.aborted) return;
            session.state = "succeeded";
            options.onMutated?.();
            session.redactionSecrets = [];
            session.readyResolve?.();
            session.submitSettleResolve?.();
          })
          .catch((error: unknown) => {
            clearTimeout(session.timer);
            if (session.pendingPrompt) {
              session.pendingPrompt.cleanup();
              session.pendingPrompt = null;
            }
            session.canSubmitCode = false;
            session.canSubmitCallback = false;
            if (activeLogin === session && !controller.signal.aborted) {
              session.state = "failed";
              session.error = loginError(
                error,
                `Pi OAuth sign-in failed for '${providerId}'`,
                undefined,
                session.redactionSecrets,
              );
            }
            session.redactionSecrets = [];
            session.readyResolve?.();
            session.submitSettleResolve?.();
          });

        const waitTimer = setTimeout(() => session.readyResolve?.(), loginReadyWaitMs);
        await readyPromise;
        clearTimeout(waitTimer);
        // Pi queues the first device ID write; a cancelled login may be retried immediately.
        if (deviceSettings) await deviceSettings.flush();

        if (session.state === "succeeded") {
          const snapshot = buildActiveLoginSnapshot(session, "succeeded");
          stopActiveLogin();
          return buildStatus({ loaded, activeLogin: snapshot });
        }
        if (session.state === "failed") {
          const err = session.error ?? `Pi OAuth sign-in failed for '${providerId}'`;
          const snapshot = buildActiveLoginSnapshot(session, "failed", err);
          stopActiveLogin();
          return buildStatus({ loaded, activeLogin: snapshot, error: err });
        }
        if (
          session.state === "starting" &&
          (session.verificationUri || session.userCode || session.pendingPrompt)
        ) {
          session.state = "waiting";
        }
        return buildStatus({ loaded, activeLogin: buildActiveLoginSnapshot(session) });
      }

      if (params.action === "loginStatus") {
        if (!activeLogin || activeLogin.loginId !== params.loginId) {
          return buildStatus({
            ...(activeLogin ? { activeLogin: buildActiveLoginSnapshot(activeLogin) } : {}),
            error: "Pi sign-in session is no longer active.",
          });
        }
        if (activeLogin.state === "succeeded") {
          const snapshot = buildActiveLoginSnapshot(activeLogin, "succeeded");
          stopActiveLogin();
          return buildStatus({ activeLogin: snapshot });
        }
        if (activeLogin.state === "failed") {
          const err = activeLogin.error ?? "Pi OAuth sign-in failed";
          const snapshot = buildActiveLoginSnapshot(activeLogin, "failed", err);
          stopActiveLogin();
          return buildStatus({ activeLogin: snapshot, error: err });
        }
        return buildStatus({ activeLogin: buildActiveLoginSnapshot(activeLogin) });
      }

      if (params.action === "loginSubmit") {
        const current = activeLogin;
        if (!current || current.loginId !== params.loginId) {
          return buildStatus({
            ...(current ? { activeLogin: buildActiveLoginSnapshot(current) } : {}),
            error: "No active Pi OAuth session to submit input to.",
          });
        }
        const pending = current.pendingPrompt;
        if (!pending) {
          return buildStatus({
            activeLogin: buildActiveLoginSnapshot(current),
            error: "Pi OAuth sign-in is not currently waiting for manual code or callback input.",
          });
        }

        const settlePromise = new Promise<void>((resolve) => {
          current.submitSettleResolve = resolve;
        });

        current.pendingPrompt = null;
        current.canSubmitCode = false;
        current.canSubmitCallback = false;
        pending.cleanup();
        current.redactionSecrets.push(...submittedLoginSecrets(params.input));
        pending.resolve(params.input);

        const settleTimer = setTimeout(() => current.submitSettleResolve?.(), submitSettleWaitMs);
        await settlePromise;
        clearTimeout(settleTimer);
        current.submitSettleResolve = undefined;

        if (current.state === "succeeded") {
          const snapshot = buildActiveLoginSnapshot(current, "succeeded");
          stopActiveLogin();
          return buildStatus({ activeLogin: snapshot });
        }
        if (current.state === "failed") {
          const err = current.error ?? "Pi OAuth sign-in failed";
          const snapshot = buildActiveLoginSnapshot(current, "failed", err);
          stopActiveLogin();
          return buildStatus({ activeLogin: snapshot, error: err });
        }
        return buildStatus({ activeLogin: buildActiveLoginSnapshot(current) });
      }

      if (params.action === "loginCancel") {
        if (activeLogin && activeLogin.loginId === params.loginId) {
          stopActiveLogin();
        }
        return buildStatus();
      }

      if (params.action === "switchAccount") {
        return buildStatus({
          error:
            "Pi runs multiple providers concurrently; select the desired provider/model directly instead of switching a global account.",
        });
      }

      // params.action === "logout"
      const accountId = params.accountId?.trim();
      if (!accountId) {
        return buildStatus({ error: "Specify a Pi provider account to remove." });
      }

      const ownedImports = await readOwnedImportNames();
      const prefixedImportName = accountId.startsWith(IMPORT_ACCOUNT_PREFIX)
        ? accountId.slice(IMPORT_ACCOUNT_PREFIX.length).trim()
        : undefined;
      const ownedImportName = prefixedImportName
        ? ownedImports.has(prefixedImportName)
          ? prefixedImportName
          : undefined
        : ownedImports.has(accountId)
          ? accountId
          : undefined;

      if (ownedImportName) {
        if (!options.credentialImports) {
          return buildStatus({
            error:
              "Imported Pi credentials cannot be removed because credentialImports is unavailable.",
          });
        }
        try {
          await options.credentialImports.remove(ownedImportName);
          options.onMutated?.();
          return await buildStatus();
        } catch (error) {
          return buildStatus({
            error: loginError(error, `Failed to remove imported Pi account '${ownedImportName}'`),
          });
        }
      }

      // If ownership was dropped from ownedImports, fall back to runtime.logout() with the provider key.
      const logoutTargetId = prefixedImportName || accountId;

      let loaded: { backend: PiAuthStorageBackend; runtime: PiModelRuntimeLike };
      try {
        loaded = await loadRuntime();
      } catch (error) {
        return buildStatus({
          error: loginError(error, PI_AUTH_INSTALLATION_ERROR),
        });
      }
      if (disposed) {
        return harnessAdapterAuthStatusSchema.parse({
          harnessId: piHarnessId,
          mode: "coexistence",
          authenticated: false,
          accounts: [],
          methods: [],
          error: "Pi Adapter is closed",
        });
      }

      try {
        const controller = new AbortController();
        await loaded.runtime.logout(logoutTargetId, { signal: controller.signal });
        options.onMutated?.();
        return await buildStatus({ loaded });
      } catch (error) {
        return buildStatus({
          loaded,
          error: loginError(error, `Failed to sign out of Pi provider '${logoutTargetId}'`),
        });
      }
    },
  };
}
