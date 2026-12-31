import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import {
  createAuthSlotStore,
  sanitizeDiagnosticTail,
  type AuthSlotIndex,
  type AuthSlotStore,
  type HarnessAuthCapability,
} from "@codexhost/harness-adapter";
import {
  harnessAuthStatusSchema,
  harnessIdSchema,
  type HarnessAccountSnapshot,
  type HarnessAuthAccount,
  type HarnessAuthActiveLogin,
  type HarnessAuthMethod,
  type HarnessAuthParams,
  type HarnessAuthStatus,
} from "@codexhost/shared-contracts";

import { fetchCursorAccount } from "./account-usage.js";
import { cursorInvocation } from "./command.js";
import { cursorNativeLogin } from "./login-status.js";

const execFileAsync = promisify(execFile);

const CURSOR_HARNESS_ID = harnessIdSchema.parse("cursor-cli");
const ANSI_ESCAPE = /\u001b\[[0-9;?]*[a-zA-Z]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu;
const CURSOR_LOGIN_URL_PATTERN = /https:\/\/(?:www\.)?cursor\.(?:com|sh)\/login[^\s"'<>]*/iu;
const INITIAL_OUTPUT_WAIT_MS = 1_500;
const COMMAND_TIMEOUT_MS = 10_000;
const OS_STORE_STATUS_TTL_MS = 15_000;
const OS_STORE_STATUS_TIMEOUT_MS = 3_000;
const LOGIN_TIMEOUT_MS = 15 * 60_000;
const KILL_GRACE_MS = 2_000;
const AUTH_FILE_NAME = "auth.json";

export const CURSOR_AUTH_METHODS: readonly HarnessAuthMethod[] = [
  {
    id: "cursor-login",
    label: "Cursor Browser Login",
    description:
      "Sign in to Cursor in your browser. The CLI polls Cursor automatically once you approve.",
    primitive: "browser-oauth",
    supportsAddSlot: true,
    remoteSupported: true,
  },
  {
    id: "cursor-api-key",
    label: "Cursor API Key",
    description: "Authenticate using a Cursor API Key (CURSOR_API_KEY).",
    primitive: "secret-form",
    supportsAddSlot: true,
    remoteSupported: true,
    fields: [
      {
        id: "apiKey",
        label: "Cursor API Key",
        type: "secret",
        placeholder: "key_...",
        required: true,
      },
      {
        id: "label",
        label: "Account Label (optional)",
        type: "text",
        placeholder: "Work Cursor Key",
        required: false,
      },
    ],
  },
];

export interface CursorAuthProcess {
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
}

export interface CursorAuthDependencies {
  platform?: NodeJS.Platform;
  authFilePath?: (environment: NodeJS.ProcessEnv) => string;
  spawnLogin?: (
    command: string,
    args: string[],
    environment: NodeJS.ProcessEnv,
    windowsVerbatimArguments: boolean,
  ) => CursorAuthProcess;
  runLogout?: (environment: NodeJS.ProcessEnv) => Promise<void>;
  fetchAccount?: (environment: NodeJS.ProcessEnv) => Promise<HarnessAccountSnapshot | null>;
  checkNativeLogin?: (
    environment: NodeJS.ProcessEnv,
    command: string | undefined,
    timeoutMs?: number,
  ) => Promise<{ email: string | undefined } | null>;
  now?: () => Date;
  initialWaitMs?: number;
  loginTimeoutMs?: number;
  killGraceMs?: number;
}

export interface CursorAuthOptions {
  baseEnvironment: NodeJS.ProcessEnv;
  command?: string | undefined;
  authSlotsDir?: string | undefined;
  onAuthChanged: () => void;
  dependencies?: CursorAuthDependencies | undefined;
}

interface CursorApiKeyPayload {
  apiKey: string;
}

type CursorSlotPayload = { kind: "oauth"; authJson: Buffer } | { kind: "api-key"; apiKey: string };

interface ActiveCursorLogin {
  loginId: string;
  methodId: string;
  state: HarnessAuthActiveLogin["state"];
  verificationUri?: string;
  error?: string;
  process?: CursorAuthProcess | undefined;
  timeout?: ReturnType<typeof setTimeout> | undefined;
  terminal: boolean;
  exited: boolean;
  exitPromise: Promise<void>;
  resolveExit: () => void;
  outputBuffer: string;
  readyResolvers: Array<() => void>;
  stashedAuthJson?: Buffer | null;
  previousActiveSlotId?: string | undefined;
  restorePromise?: Promise<void> | undefined;
}

export function cursorAuthFilePath(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  const home = environment.HOME ?? environment.USERPROFILE ?? homedir();
  if (platform === "darwin") {
    return path.join(home, ".cursor", AUTH_FILE_NAME);
  }
  if (platform === "win32") {
    return path.join(
      environment.APPDATA ?? path.join(home, "AppData", "Roaming"),
      "Cursor",
      AUTH_FILE_NAME,
    );
  }
  return path.join(
    environment.XDG_CONFIG_HOME ?? path.join(home, ".config"),
    "cursor",
    AUTH_FILE_NAME,
  );
}

export function parseCursorLoginUrl(text: string): string | undefined {
  const cleaned = text.replace(ANSI_ESCAPE, "");
  const match = CURSOR_LOGIN_URL_PATTERN.exec(cleaned);
  return match?.[0]?.replace(/[.,;)\]]+$/u, "");
}

async function assertSafeWriteTarget(filePath: string): Promise<void> {
  if (process.platform === "win32") return;
  const dir = path.dirname(filePath);
  try {
    const dirStats = await lstat(dir);
    if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) {
      throw new Error(`Refusing unsafe Cursor credential directory: ${path.basename(dir)}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  try {
    const fileStats = await lstat(filePath);
    if (fileStats.isSymbolicLink() || !fileStats.isFile()) {
      throw new Error(`Refusing unsafe Cursor credential file: ${path.basename(filePath)}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

async function atomicWritePrivateFile(filePath: string, content: Buffer | string): Promise<void> {
  await assertSafeWriteTarget(filePath);
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    const dirStats = await lstat(dir);
    if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) {
      throw new Error(`Refusing unsafe Cursor credential directory: ${path.basename(dir)}`);
    }
  }
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(tempPath, "wx", 0o600);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
  await handle.close();
  try {
    await rename(tempPath, filePath);
    if (process.platform !== "win32") {
      await chmod(filePath, 0o600);
    }
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readOptionalFile(filePath: string): Promise<Buffer | null> {
  try {
    const stats = await lstat(filePath);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error(`Refusing non-regular Cursor credential file: ${path.basename(filePath)}`);
    }
    return await readFile(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function parseCursorAuthJson(content: Buffer | null) {
  const empty = { valid: false, storedInOsSecretStore: false, signedOut: false };
  if (!content || content.length === 0) return empty;
  try {
    const parsed = JSON.parse(content.toString("utf8")) as Record<string, unknown> | null;
    if (typeof parsed !== "object" || parsed === null) return empty;
    const signedOut = parsed.signedOut === true;
    const hasToken =
      (typeof parsed.accessToken === "string" && parsed.accessToken.trim().length > 0) ||
      (typeof parsed.refreshToken === "string" && parsed.refreshToken.trim().length > 0);
    return {
      valid: !signedOut && hasToken,
      storedInOsSecretStore: parsed.storedIn === "os-secret-store",
      signedOut,
    };
  } catch {
    return empty;
  }
}

function hasValidCursorAuthJson(content: Buffer | null): boolean {
  return parseCursorAuthJson(content).valid;
}

function sanitizeCursorError(raw: string, fallback: string): string {
  const cleaned = sanitizeDiagnosticTail(raw.replace(ANSI_ESCAPE, "")).replace(
    /key_[A-Za-z0-9_-]+/gu,
    "[redacted]",
  );
  const line = cleaned
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .at(-1);
  return (line ?? fallback).slice(0, 512);
}

function mergeEnv(base: NodeJS.ProcessEnv, override: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

export class CursorAuthController implements HarnessAuthCapability {
  readonly #baseEnvironment: NodeJS.ProcessEnv;
  readonly #command: string | undefined;
  readonly #store: AuthSlotStore | undefined;
  readonly #onAuthChanged: () => void;
  readonly #platform: NodeJS.Platform;
  readonly #authFilePath: (environment: NodeJS.ProcessEnv) => string;
  readonly #spawnLogin: NonNullable<CursorAuthDependencies["spawnLogin"]>;
  readonly #runLogout: NonNullable<CursorAuthDependencies["runLogout"]>;
  readonly #fetchAccount: NonNullable<CursorAuthDependencies["fetchAccount"]>;
  readonly #checkNativeLogin: NonNullable<CursorAuthDependencies["checkNativeLogin"]>;
  readonly #now: () => Date;
  readonly #initialWaitMs: number;
  readonly #loginTimeoutMs: number;
  readonly #killGraceMs: number;
  #activeEnvOverride: NodeJS.ProcessEnv = {};
  #envLoadPromise: Promise<void> | undefined;
  #browserStoreCheck: Promise<void> | undefined;
  #osStoreStatusCache:
    { login: { email: string | undefined } | null; expiresAt: number } | undefined;
  #osStoreStatusProbe: Promise<{ email: string | undefined } | null> | undefined;
  #osStoreStatusEpoch = 0;
  #activeLogin: ActiveCursorLogin | undefined;
  #disposed = false;

  constructor(options: CursorAuthOptions) {
    this.#baseEnvironment = { ...options.baseEnvironment };
    this.#command = options.command;
    this.#onAuthChanged = () => {
      this.#osStoreStatusCache = undefined;
      this.#osStoreStatusEpoch += 1;
      options.onAuthChanged();
    };
    this.#platform = options.dependencies?.platform ?? process.platform;
    this.#now = options.dependencies?.now ?? (() => new Date());
    this.#initialWaitMs = options.dependencies?.initialWaitMs ?? INITIAL_OUTPUT_WAIT_MS;
    this.#loginTimeoutMs = options.dependencies?.loginTimeoutMs ?? LOGIN_TIMEOUT_MS;
    this.#killGraceMs = options.dependencies?.killGraceMs ?? KILL_GRACE_MS;
    this.#authFilePath =
      options.dependencies?.authFilePath ?? ((env) => cursorAuthFilePath(env, this.#platform));
    this.#spawnLogin =
      options.dependencies?.spawnLogin ??
      ((command, args, environment, windowsVerbatimArguments) =>
        spawn(command, args, {
          cwd: environment.HOME ?? environment.USERPROFILE ?? homedir(),
          env: environment,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          windowsVerbatimArguments,
        }));
    this.#runLogout =
      options.dependencies?.runLogout ??
      (async (environment) => {
        const invocation = cursorInvocation(environment, this.#command, ["logout"]);
        await execFileAsync(invocation.command, invocation.arguments, {
          env: { ...environment, NO_OPEN_BROWSER: "1" },
          timeout: COMMAND_TIMEOUT_MS,
          maxBuffer: 256 * 1024,
          windowsHide: true,
          windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        }).catch(() => undefined);
      });
    this.#fetchAccount =
      options.dependencies?.fetchAccount ?? ((environment) => fetchCursorAccount({ environment }));
    this.#checkNativeLogin =
      options.dependencies?.checkNativeLogin ??
      ((environment, command, timeoutMs) =>
        cursorNativeLogin(environment, command, undefined, timeoutMs));
    if (options.authSlotsDir) {
      this.#store = createAuthSlotStore({
        harnessId: CURSOR_HARNESS_ID,
        authSlotsDir: options.authSlotsDir,
        now: this.#now,
      });
    }
  }

  effectiveEnvironment(): NodeJS.ProcessEnv {
    return mergeEnv(this.#baseEnvironment, this.#activeEnvOverride);
  }

  #loadActiveSlot(): Promise<void> {
    return (this.#envLoadPromise ??= this.#syncActiveSlotEnv());
  }

  async ensureEnvironmentLoaded(): Promise<NodeJS.ProcessEnv> {
    await this.#loadActiveSlot();
    const override = this.#activeEnvOverride;
    if (this.#platform === "win32" && Object.hasOwn(override, "AGENT_CLI_CREDENTIAL_STORE")) {
      // Another Cursor process can migrate auth.json after sign-in. Recheck before
      // starting a session, sharing the probe across concurrent startup requests.
      await (this.#browserStoreCheck ??= this.#resolveBrowserStore(override).finally(() => {
        this.#browserStoreCheck = undefined;
      }));
    }
    return this.effectiveEnvironment();
  }

  async #resolveBrowserStore(override: NodeJS.ProcessEnv): Promise<void> {
    override.AGENT_CLI_CREDENTIAL_STORE = "file";
    if (!this.#store || this.#baseEnvironment.AGENT_CLI_CREDENTIAL_STORE?.trim()) return;
    try {
      const file = await readOptionalFile(this.#authFilePath(this.effectiveEnvironment()));
      const authState = parseCursorAuthJson(file);
      if (!file || authState.valid || !authState.storedInOsSecretStore || authState.signedOut) {
        return;
      }
      const index = await this.#store.readIndex();
      const slot = index.slots.find((entry) => entry.id === index.activeSlotId);
      const email = slot?.email?.trim().toLowerCase();
      if (slot?.authKind !== "browser-oauth" || !email) return;
      const login = await this.#checkNativeLogin(this.#baseEnvironment, this.#command);
      if (login?.email === email) override.AGENT_CLI_CREDENTIAL_STORE = undefined;
    } catch {
      // Never select an unverified OS account or overwrite the native marker.
    }
  }

  async handle(params: HarnessAuthParams): Promise<HarnessAuthStatus> {
    if (this.#disposed) {
      throw new Error("Cursor auth capability is disposed");
    }
    // Polling account metadata must not spawn a status process each time.
    if (params.action === "logout") await this.ensureEnvironmentLoaded();
    else await this.#loadActiveSlot();
    switch (params.action) {
      case "status":
        return this.#buildStatus();
      case "loginStart":
        return this.#handleLoginStart(params);
      case "loginStatus":
        return this.#handleLoginStatus(params.loginId);
      case "loginSubmit":
        throw new Error(
          "Cursor browser login polls automatically and does not need a callback URL",
        );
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
    this.#osStoreStatusCache = undefined;
    this.#osStoreStatusEpoch += 1;
    const active = this.#activeLogin;
    if (active) {
      const shouldRestore = active.state !== "succeeded";
      active.terminal = true;
      this.#activeLogin = undefined;
      await this.#stopLoginProcessAndWait(active);
      if (shouldRestore) {
        await this.#restoreStashedAuth(active);
      }
    }
  }

  async #syncActiveSlotEnv(): Promise<void> {
    if (!this.#store) return;
    try {
      const index = await this.#store.readIndex();
      if (!index.activeSlotId) {
        this.#activeEnvOverride = {};
        return;
      }
      const slot = index.slots.find((entry) => entry.id === index.activeSlotId);
      if (!slot) {
        this.#activeEnvOverride = {};
        return;
      }
      if (slot.authKind === "api-key") {
        const payload = await this.#store.readSlotJson<CursorApiKeyPayload>(slot.id);
        this.#activeEnvOverride =
          typeof payload.apiKey === "string" && payload.apiKey.trim()
            ? { CURSOR_API_KEY: payload.apiKey.trim() }
            : {};
      } else {
        this.#activeEnvOverride = {
          CURSOR_API_KEY: undefined,
          AGENT_CLI_CREDENTIAL_STORE: "file",
        };
      }
    } catch {
      this.#activeEnvOverride = {};
    }
  }

  #formatActiveLogin(): HarnessAuthActiveLogin | undefined {
    const login = this.#activeLogin;
    if (!login) return undefined;
    return {
      loginId: login.loginId,
      methodId: login.methodId,
      primitive: "browser-oauth",
      state: login.state,
      ...(login.verificationUri ? { verificationUri: login.verificationUri } : {}),
      canSubmitCallback: false,
      ...(login.error ? { error: login.error } : {}),
      instructions: login.verificationUri
        ? "Open the link in your browser to sign in to Cursor. Completion is detected automatically."
        : "Waiting for Cursor login URL...",
    };
  }

  async #verifyOsStoreSlotLogin(email: string | undefined): Promise<boolean> {
    const expectedEmail = email?.trim().toLowerCase();
    if (!expectedEmail || this.#baseEnvironment.AGENT_CLI_CREDENTIAL_STORE?.trim()) return false;
    const cached = this.#osStoreStatusCache;
    if (cached && this.#now().getTime() < cached.expiresAt) {
      return cached.login?.email?.trim().toLowerCase() === expectedEmail;
    }
    let probe = this.#osStoreStatusProbe;
    if (!probe) {
      const epoch = this.#osStoreStatusEpoch;
      probe = this.#checkNativeLogin(
        this.#baseEnvironment,
        this.#command,
        OS_STORE_STATUS_TIMEOUT_MS,
      )
        .catch(() => null)
        .then((login) => {
          if (this.#osStoreStatusEpoch === epoch && !this.#disposed) {
            this.#osStoreStatusCache = {
              login,
              expiresAt: this.#now().getTime() + OS_STORE_STATUS_TTL_MS,
            };
          }
          return login;
        })
        .finally(() => {
          if (this.#osStoreStatusProbe === probe) this.#osStoreStatusProbe = undefined;
        });
      this.#osStoreStatusProbe = probe;
    }
    return (await probe)?.email?.trim().toLowerCase() === expectedEmail;
  }

  async #buildStatus(): Promise<HarnessAuthStatus> {
    const emptyIndex: AuthSlotIndex = { schemaVersion: 1, slots: [] };
    const index: AuthSlotIndex = this.#store
      ? await this.#store.readIndex().catch(() => emptyIndex)
      : emptyIndex;

    const env = this.effectiveEnvironment();
    const hasEnvApiKey = Boolean(env.CURSOR_API_KEY?.trim());
    const authFile = this.#authFilePath(env);
    const liveAuthContent = await readOptionalFile(authFile).catch(() => null);
    const liveAuth = parseCursorAuthJson(liveAuthContent);
    const hasLiveFileAuth = liveAuth.valid;

    const indexedActiveSlot = index.activeSlotId
      ? index.slots.find((entry) => entry.id === index.activeSlotId)
      : undefined;
    const activeSlotValid = indexedActiveSlot
      ? indexedActiveSlot.authKind === "api-key"
        ? hasEnvApiKey
        : hasLiveFileAuth
          ? true
          : liveAuth.storedInOsSecretStore && !liveAuth.signedOut
            ? await this.#verifyOsStoreSlotLogin(indexedActiveSlot.email)
            : false
      : false;

    const accounts: HarnessAuthAccount[] = index.slots.map((slot) => ({
      id: slot.id,
      label: slot.label,
      ...(slot.email ? { email: slot.email } : {}),
      ...(slot.plan ? { plan: slot.plan } : {}),
      ...(slot.provider ? { provider: slot.provider } : {}),
      authKind: slot.authKind,
      active: activeSlotValid && indexedActiveSlot?.id === slot.id,
      switchable: true,
      removable: true,
      ...(slot.cachedQuotaSummary ? { cachedQuotaSummary: slot.cachedQuotaSummary } : {}),
      updatedAt: slot.updatedAt,
    }));

    if (!indexedActiveSlot) {
      if (hasEnvApiKey) {
        accounts.push({
          id: "cursor:env-api-key",
          label: "CURSOR_API_KEY",
          authKind: "api-key",
          active: true,
          switchable: false,
          removable: false,
        });
      } else if (hasLiveFileAuth) {
        accounts.push({
          id: "cursor:native",
          label: "Cursor CLI",
          authKind: "browser-oauth",
          active: true,
          switchable: false,
          removable: false,
        });
      } else {
        // Check macOS Keychain or active account when not in file-only mode.
        const snapshot = await this.#fetchAccount(env).catch(() => null);
        if (snapshot) {
          accounts.push({
            id: "cursor:native",
            label: snapshot.email ?? "Cursor CLI",
            ...(snapshot.email ? { email: snapshot.email } : {}),
            ...(snapshot.plan ? { plan: snapshot.plan } : {}),
            authKind: "browser-oauth",
            active: true,
            switchable: false,
            removable: false,
          });
        }
      }
    }

    const finalActive = accounts.find((entry) => entry.active);
    const activeLogin = this.#formatActiveLogin();

    return harnessAuthStatusSchema.parse({
      harnessId: CURSOR_HARNESS_ID,
      mode: "single-slot",
      authenticated: Boolean(finalActive),
      ...(finalActive ? { activeAccountId: finalActive.id } : {}),
      accounts,
      methods: [...CURSOR_AUTH_METHODS],
      ...(activeLogin ? { activeLogin } : {}),
    });
  }

  async #preserveLiveOAuthUnlocked(
    liveAuthJson: Buffer,
  ): Promise<{ previousActiveSlotId: string | undefined }> {
    const store = this.#store!;
    const index = await store.readIndex();
    const activeSlot = index.activeSlotId
      ? index.slots.find((entry) => entry.id === index.activeSlotId)
      : undefined;

    if (activeSlot && activeSlot.authKind === "browser-oauth") {
      await store.writeSlotFiles(activeSlot.id, { [AUTH_FILE_NAME]: liveAuthJson });
      const pos = index.slots.findIndex((entry) => entry.id === activeSlot.id);
      if (pos >= 0) {
        index.slots[pos] = {
          ...index.slots[pos]!,
          updatedAt: this.#now().toISOString(),
        };
        await store.writeIndex(index);
      }
      return { previousActiveSlotId: activeSlot.id };
    }

    for (const slot of index.slots) {
      if (slot.authKind !== "browser-oauth") continue;
      const existingFiles = await store.readSlotFiles(slot.id).catch(() => null);
      if (existingFiles?.[AUTH_FILE_NAME]?.equals(liveAuthJson)) {
        return { previousActiveSlotId: index.activeSlotId };
      }
    }

    const capturedId = `oauth-${randomUUID().slice(0, 8)}`;
    await store.writeSlotFiles(capturedId, { [AUTH_FILE_NAME]: liveAuthJson });
    index.slots.push({
      id: capturedId,
      label: "Cursor Account",
      authKind: "browser-oauth",
      updatedAt: this.#now().toISOString(),
    });
    if (!activeSlot) {
      index.activeSlotId = capturedId;
    }
    await store.writeIndex(index);
    return { previousActiveSlotId: index.activeSlotId };
  }

  async #captureLiveOAuthSlotBeforeMutation(): Promise<{
    stashedAuthJson: Buffer | null;
    previousActiveSlotId: string | undefined;
  }> {
    const authFile = this.#authFilePath(this.effectiveEnvironment());
    const liveAuthJson = await readOptionalFile(authFile);
    const validLiveAuth = hasValidCursorAuthJson(liveAuthJson) ? liveAuthJson : null;
    if (!this.#store) {
      return { stashedAuthJson: validLiveAuth, previousActiveSlotId: undefined };
    }
    if (validLiveAuth) {
      const preserved = await this.#store.withLock(() =>
        this.#preserveLiveOAuthUnlocked(validLiveAuth),
      );
      return {
        stashedAuthJson: validLiveAuth,
        previousActiveSlotId: preserved.previousActiveSlotId,
      };
    }
    const index = await this.#store.readIndex();
    return { stashedAuthJson: null, previousActiveSlotId: index.activeSlotId };
  }

  async #cancelExistingLoginAndRestore(): Promise<void> {
    const previous = this.#activeLogin;
    if (!previous) return;
    const shouldRestore = previous.state !== "succeeded";
    previous.terminal = true;
    this.#activeLogin = undefined;
    await this.#stopLoginProcessAndWait(previous);
    if (shouldRestore) {
      await this.#restoreStashedAuth(previous);
    }
  }

  async #handleLoginStart(
    params: Extract<HarnessAuthParams, { action: "loginStart" }>,
  ): Promise<HarnessAuthStatus> {
    if (params.methodId === "cursor-api-key") {
      return this.#saveApiKeySlot(params);
    }
    if (params.methodId === "cursor-login") {
      return this.#startBrowserLogin(params);
    }
    throw new Error(`Unsupported Cursor login method: ${params.methodId}`);
  }

  async #saveApiKeySlot(
    params: Extract<HarnessAuthParams, { action: "loginStart" }>,
  ): Promise<HarnessAuthStatus> {
    if (!this.#store) {
      throw new Error("Auth slot storage is unavailable on this Host");
    }
    const apiKey = (params.secrets?.apiKey ?? "").trim();
    if (!apiKey) {
      throw new Error("A Cursor API Key is required");
    }

    await this.#cancelExistingLoginAndRestore();
    await this.#captureLiveOAuthSlotBeforeMutation();
    const authFile = this.#authFilePath(this.effectiveEnvironment());
    await rm(authFile, { force: true }).catch(() => undefined);

    const label = (params.options?.label ?? "").trim() || "Cursor API Key";
    const slotId = `apikey-${randomUUID().slice(0, 8)}`;

    await this.#store.withLock(async () => {
      await this.#store!.writeSlotJson(slotId, { apiKey } satisfies CursorApiKeyPayload);
    });
    await this.#store.upsertSlot(
      {
        id: slotId,
        label,
        authKind: "api-key",
        updatedAt: this.#now().toISOString(),
      },
      { setActive: true },
    );

    this.#activeEnvOverride = { CURSOR_API_KEY: apiKey };
    this.#onAuthChanged();
    return this.#buildStatus();
  }

  async #startBrowserLogin(
    params: Extract<HarnessAuthParams, { action: "loginStart" }>,
  ): Promise<HarnessAuthStatus> {
    await this.#cancelExistingLoginAndRestore();

    const loginEnv = mergeEnv(this.#baseEnvironment, {
      NO_OPEN_BROWSER: "1",
      CURSOR_API_KEY: undefined,
      ...(this.#store ? { AGENT_CLI_CREDENTIAL_STORE: "file" } : {}),
    });

    const authFile = this.#authFilePath(loginEnv);
    let stashedAuthJson: Buffer | null = null;
    let previousActiveSlotId: string | undefined;

    if (params.addAsNewSlot) {
      const captured = await this.#captureLiveOAuthSlotBeforeMutation();
      stashedAuthJson = captured.stashedAuthJson;
      previousActiveSlotId = captured.previousActiveSlotId;
      await rm(authFile, { force: true }).catch(() => undefined);
    } else if (this.#store) {
      const index = await this.#store.readIndex();
      const activeSlot = index.activeSlotId
        ? index.slots.find((entry) => entry.id === index.activeSlotId)
        : undefined;
      if (!activeSlot || activeSlot.authKind !== "browser-oauth") {
        await this.#captureLiveOAuthSlotBeforeMutation();
      }
    }

    const invocation = cursorInvocation(loginEnv, this.#command, ["login"]);
    const child = this.#spawnLogin(
      invocation.command,
      invocation.arguments,
      loginEnv,
      invocation.windowsVerbatimArguments,
    );

    const loginId = randomUUID();
    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    const login: ActiveCursorLogin = {
      loginId,
      methodId: "cursor-login",
      state: "starting",
      process: child,
      terminal: false,
      exited: false,
      exitPromise,
      resolveExit,
      outputBuffer: "",
      readyResolvers: [],
      ...(params.addAsNewSlot ? { stashedAuthJson, previousActiveSlotId } : {}),
    };
    this.#activeLogin = login;

    const notifyReady = () => {
      const resolvers = login.readyResolvers.splice(0);
      for (const resolve of resolvers) resolve();
    };

    const onChunk = (chunk: Buffer | string) => {
      if (this.#disposed || this.#activeLogin !== login || login.terminal) return;
      login.outputBuffer = `${login.outputBuffer}${chunk.toString()}`.slice(-16_384);
      const url = parseCursorLoginUrl(login.outputBuffer);
      if (url) {
        login.verificationUri = url;
        if (login.state === "starting") {
          login.state = "waiting";
        }
        notifyReady();
      }
    };

    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);

    child.on("error", (error) => {
      login.exited = true;
      login.resolveExit();
      if (login.timeout) clearTimeout(login.timeout);
      login.process = undefined;
      if (this.#disposed || this.#activeLogin !== login || login.terminal) return;
      login.terminal = true;
      void this.#restoreStashedAuth(login).finally(() => {
        if (this.#disposed || this.#activeLogin !== login) {
          notifyReady();
          return;
        }
        login.state = "failed";
        login.error = sanitizeCursorError(error.message, "Failed to launch Cursor CLI login");
        notifyReady();
      });
    });

    child.on("exit", (code) => {
      login.exited = true;
      login.resolveExit();
      if (login.timeout) clearTimeout(login.timeout);
      login.process = undefined;
      if (this.#disposed || this.#activeLogin !== login || login.terminal) return;
      login.terminal = true;
      if (code === 0) {
        void this.#finalizeBrowserLogin(login, loginEnv, authFile).finally(() => notifyReady());
      } else {
        void this.#restoreStashedAuth(login).finally(() => {
          if (this.#disposed || this.#activeLogin !== login) {
            notifyReady();
            return;
          }
          login.state = "failed";
          login.error = sanitizeCursorError(
            login.outputBuffer,
            `Cursor login exited with status ${code ?? "unknown"}`,
          );
          notifyReady();
        });
      }
    });

    login.timeout = setTimeout(() => {
      if (this.#disposed || this.#activeLogin !== login || login.terminal) {
        return;
      }
      login.terminal = true;
      login.state = "failed";
      login.error = "Cursor browser login timed out";
      void this.#stopLoginProcessAndWait(login)
        .then(() => this.#restoreStashedAuth(login))
        .finally(() => {
          notifyReady();
        });
    }, this.#loginTimeoutMs);
    login.timeout.unref?.();

    if (this.#initialWaitMs > 0) {
      await new Promise<void>((resolve) => {
        if (login.verificationUri || login.state === "succeeded" || login.state === "failed") {
          resolve();
          return;
        }
        const timer = setTimeout(() => resolve(), this.#initialWaitMs);
        timer.unref?.();
        login.readyResolvers.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }

    return this.#buildStatus();
  }

  async #finalizeBrowserLogin(
    login: ActiveCursorLogin,
    loginEnv: NodeJS.ProcessEnv,
    authFile: string,
  ): Promise<void> {
    if (this.#disposed || this.#activeLogin !== login) return;
    try {
      const authContent = await readOptionalFile(authFile);
      if (this.#disposed || this.#activeLogin !== login) return;
      const snapshot = await this.#fetchAccount(loginEnv).catch(() => null);
      if (this.#disposed || this.#activeLogin !== login) return;

      if (this.#store && hasValidCursorAuthJson(authContent)) {
        await this.#store.withLock(async () => {
          if (this.#disposed || this.#activeLogin !== login) return;
          const index = await this.#store!.readIndex();
          if (this.#disposed || this.#activeLogin !== login) return;
          const existingByEmail = snapshot?.email
            ? index.slots.find(
                (slot) => slot.authKind === "browser-oauth" && slot.email === snapshot.email,
              )
            : undefined;
          const slotId = existingByEmail?.id ?? `oauth-${randomUUID().slice(0, 8)}`;
          await this.#store!.writeSlotFiles(slotId, { [AUTH_FILE_NAME]: authContent! });
          if (this.#disposed || this.#activeLogin !== login) return;
          const slotRecord = {
            id: slotId,
            label: snapshot?.email ?? existingByEmail?.label ?? "Cursor Account",
            ...(snapshot?.email ? { email: snapshot.email } : {}),
            ...(snapshot?.plan ? { plan: snapshot.plan } : {}),
            authKind: "browser-oauth" as const,
            updatedAt: this.#now().toISOString(),
          };
          const pos = index.slots.findIndex((entry) => entry.id === slotId);
          if (pos >= 0) {
            index.slots[pos] = slotRecord;
          } else {
            index.slots.push(slotRecord);
          }
          index.activeSlotId = slotId;
          await this.#store!.writeIndex(index);
        });
        if (this.#disposed || this.#activeLogin !== login) return;
        this.#activeEnvOverride = {
          CURSOR_API_KEY: undefined,
          AGENT_CLI_CREDENTIAL_STORE: "file",
        };
      } else {
        if (this.#store) {
          await this.#store
            .withLock(async () => {
              if (this.#disposed || this.#activeLogin !== login) return;
              const index = await this.#store!.readIndex();
              if (this.#disposed || this.#activeLogin !== login) return;
              if (index.activeSlotId !== undefined) {
                delete index.activeSlotId;
                await this.#store!.writeIndex(index);
              }
            })
            .catch(() => undefined);
          if (this.#disposed || this.#activeLogin !== login) return;
        }
        this.#activeEnvOverride = { CURSOR_API_KEY: undefined };
      }
      if (this.#disposed || this.#activeLogin !== login) return;
      login.state = "succeeded";
      this.#onAuthChanged();
    } catch (error) {
      if (this.#disposed || this.#activeLogin !== login) return;
      await this.#restoreStashedAuth(login);
      if (this.#disposed || this.#activeLogin !== login) return;
      login.state = "failed";
      login.error = sanitizeCursorError(
        error instanceof Error ? error.message : String(error),
        "Failed to save Cursor login credentials",
      );
    }
  }

  async #restoreStashedAuth(login: ActiveCursorLogin): Promise<void> {
    if (!login.restorePromise) {
      login.restorePromise = (async () => {
        if (login.stashedAuthJson) {
          const authFile = this.#authFilePath(this.effectiveEnvironment());
          await atomicWritePrivateFile(authFile, login.stashedAuthJson).catch(() => undefined);
        }
        if (login.previousActiveSlotId && this.#store) {
          await this.#store.setActiveSlot(login.previousActiveSlotId).catch(() => undefined);
        }
      })();
    }
    await login.restorePromise;
  }

  async #handleLoginStatus(loginId: string): Promise<HarnessAuthStatus> {
    if (this.#activeLogin && this.#activeLogin.loginId !== loginId) {
      throw new Error("No matching active Cursor login session");
    }
    const status = await this.#buildStatus();
    if (
      this.#activeLogin &&
      (this.#activeLogin.state === "succeeded" || this.#activeLogin.state === "failed")
    ) {
      const finished = this.#activeLogin;
      setImmediate(() => {
        if (this.#activeLogin === finished) {
          this.#activeLogin = undefined;
        }
      });
    }
    return status;
  }

  async #handleLoginCancel(loginId: string): Promise<HarnessAuthStatus> {
    if (this.#activeLogin && this.#activeLogin.loginId === loginId) {
      const cancelled = this.#activeLogin;
      cancelled.terminal = true;
      this.#activeLogin = undefined;
      await this.#stopLoginProcessAndWait(cancelled);
      await this.#restoreStashedAuth(cancelled);
    }
    return this.#buildStatus();
  }

  async #handleSwitchAccount(accountId: string): Promise<HarnessAuthStatus> {
    if (!this.#store) {
      throw new Error("Auth slot storage is unavailable on this Host");
    }
    await this.#cancelExistingLoginAndRestore();

    const authFile = this.#authFilePath(this.effectiveEnvironment());

    await this.#store.withLock(async () => {
      const latestIndex = await this.#store!.readIndex();
      if (!latestIndex.slots.some((entry) => entry.id === accountId)) {
        throw new Error(`Cursor account slot '${accountId}' does not exist`);
      }
      if (latestIndex.activeSlotId === accountId) return;
      const activeSlot = latestIndex.activeSlotId
        ? latestIndex.slots.find((entry) => entry.id === latestIndex.activeSlotId)
        : undefined;
      if (!activeSlot || activeSlot.authKind !== "browser-oauth") {
        const liveAuthJson = await readOptionalFile(authFile);
        if (hasValidCursorAuthJson(liveAuthJson)) {
          await this.#preserveLiveOAuthUnlocked(liveAuthJson!);
        }
      }
    });

    await this.#store.saveBeforeSwitch<CursorSlotPayload>({
      targetSlotId: accountId,
      captureCurrent: async () => {
        const latestIndex = await this.#store!.readIndex();
        const previousSlot = latestIndex.activeSlotId
          ? latestIndex.slots.find((entry) => entry.id === latestIndex.activeSlotId)
          : undefined;
        if (!previousSlot || previousSlot.authKind !== "browser-oauth") return null;
        const currentBytes = await readOptionalFile(authFile);
        if (!currentBytes || !hasValidCursorAuthJson(currentBytes)) return null;
        return { kind: "oauth", authJson: currentBytes };
      },
      saveSlotPayload: async (slotId, payload) => {
        if (payload.kind === "oauth") {
          await this.#store!.writeSlotFiles(slotId, { [AUTH_FILE_NAME]: payload.authJson });
        }
      },
      loadSlotPayload: async (slotId) => {
        const latestIndex = await this.#store!.readIndex();
        const target = latestIndex.slots.find((entry) => entry.id === slotId);
        if (!target) {
          throw new Error(`Cursor account slot '${slotId}' does not exist`);
        }
        if (target.authKind === "api-key") {
          const parsed = await this.#store!.readSlotJson<CursorApiKeyPayload>(slotId);
          if (typeof parsed.apiKey !== "string" || !parsed.apiKey.trim()) {
            throw new Error(`Cursor API key slot '${slotId}' is missing its key`);
          }
          return { kind: "api-key", apiKey: parsed.apiKey.trim() };
        }
        const files = await this.#store!.readSlotFiles(slotId);
        const content = files[AUTH_FILE_NAME];
        if (!content) {
          throw new Error(`Cursor account slot '${slotId}' is missing ${AUTH_FILE_NAME}`);
        }
        return { kind: "oauth", authJson: content };
      },
      installTarget: async (payload) => {
        if (payload.kind === "api-key") {
          await rm(authFile, { force: true }).catch(() => undefined);
          this.#activeEnvOverride = { CURSOR_API_KEY: payload.apiKey };
        } else {
          await atomicWritePrivateFile(authFile, payload.authJson);
          this.#activeEnvOverride = {
            CURSOR_API_KEY: undefined,
            AGENT_CLI_CREDENTIAL_STORE: "file",
          };
        }
      },
    });

    this.#onAuthChanged();
    return this.#buildStatus();
  }

  async #handleLogout(accountId?: string): Promise<HarnessAuthStatus> {
    if (accountId !== undefined) {
      const index = this.#store ? await this.#store.readIndex() : undefined;
      if (accountId !== index?.activeSlotId) {
        if (this.#store && index?.slots.some((slot) => slot.id === accountId)) {
          await this.#store.deleteSlot(accountId);
          this.#onAuthChanged();
        }
        return this.#buildStatus();
      }
    }

    if (this.#activeLogin) {
      const cancelled = this.#activeLogin;
      cancelled.terminal = true;
      this.#activeLogin = undefined;
      await this.#stopLoginProcessAndWait(cancelled);
    }
    const authFile = this.#authFilePath(this.effectiveEnvironment());

    if (this.#store) {
      const index = await this.#store.readIndex();
      const activeSlot = index.activeSlotId
        ? index.slots.find((slot) => slot.id === index.activeSlotId)
        : undefined;
      if (activeSlot) {
        await this.#store.deleteSlot(activeSlot.id);
        if (activeSlot.authKind === "api-key") {
          this.#activeEnvOverride = {};
          this.#onAuthChanged();
          return this.#buildStatus();
        }
        await this.#runLogout(this.effectiveEnvironment()).catch(() => undefined);
        await rm(authFile, { force: true }).catch(() => undefined);
        this.#activeEnvOverride = {};
        this.#onAuthChanged();
        return this.#buildStatus();
      }
    }

    await this.#runLogout(this.effectiveEnvironment()).catch(() => undefined);
    await rm(authFile, { force: true }).catch(() => undefined);
    this.#activeEnvOverride = { CURSOR_API_KEY: undefined };
    this.#onAuthChanged();
    return this.#buildStatus();
  }

  async #stopLoginProcessAndWait(login: ActiveCursorLogin): Promise<void> {
    if (login.timeout) clearTimeout(login.timeout);
    const proc = login.process;
    login.process = undefined;
    if (!proc || login.exited) return;

    try {
      proc.kill("SIGTERM");
    } catch {
      // Already exited.
    }

    const waitForExit = (ms: number): Promise<void> =>
      new Promise<void>((resolve) => {
        if (login.exited) {
          resolve();
          return;
        }
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(done, ms);
        timer.unref?.();
        void login.exitPromise.then(done);
      });

    await waitForExit(this.#killGraceMs);
    if (!login.exited) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Already exited.
      }
      await waitForExit(Math.min(this.#killGraceMs, 500));
    }
  }
}
