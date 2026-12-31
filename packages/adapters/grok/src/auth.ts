import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";

import {
  createAuthSlotStore,
  type AuthSlotMetadata,
  type AuthSlotStore,
  type HarnessAuthCapability,
} from "@codexhost/harness-adapter";
import { commandInvocation, runInstallationCommand } from "@codexhost/harness-discovery";
import {
  harnessAuthStatusSchema,
  harnessIdSchema,
  type HarnessAuthAccount,
  type HarnessAuthActiveLogin,
  type HarnessAuthMethod,
  type HarnessAuthParams,
  type HarnessAuthStatus,
} from "@codexhost/shared-contracts";

import { findUnifiedGrokAuthEntry, resolveGrokHome } from "./grok-credits.js";

const GROK_HARNESS_ID = harnessIdSchema.parse("grok");
const GROK_DEVICE_METHOD_ID = "grok-device";
const GROK_API_KEY_METHOD_ID = "grok-api-key";
const GROK_NATIVE_READONLY_ACCOUNT_ID = "grok-native-readonly";
const AUTH_JSON_FILE = "auth.json";
const API_KEY_SECRET_FILE = "secret.json";
const LOGIN_START_PROBE_MS = 2_500;
const STATUS_PROBE_TIMEOUT_MS = 3_000;
const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60_000;
const LOGOUT_TIMEOUT_MS = 15_000;
const KILL_GRACE_MS = 2_000;

const GROK_AUTH_METHODS: readonly HarnessAuthMethod[] = [
  {
    id: GROK_DEVICE_METHOD_ID,
    label: "xAI Account (Device Code)",
    description: "Sign in to your xAI account using `grok login --device-auth`.",
    primitive: "device-code",
    supportsAddSlot: true,
    remoteSupported: true,
  },
  {
    id: GROK_API_KEY_METHOD_ID,
    label: "xAI API Key",
    description: "Authenticate with an XAI_API_KEY injected into Grok subprocesses.",
    primitive: "secret-form",
    supportsAddSlot: true,
    remoteSupported: true,
    fields: [
      {
        id: "apiKey",
        label: "XAI_API_KEY",
        type: "secret",
        placeholder: "xai-...",
        required: true,
      },
      {
        id: "label",
        label: "Account Label (Optional)",
        type: "text",
        placeholder: "Work xAI API Key",
        required: false,
      },
    ],
  },
];

interface GrokApiKeyPayload {
  apiKey: string;
}

type GrokSlotPayload = { kind: "oauth"; authJson: Buffer } | { kind: "api-key"; apiKey: string };

export interface GrokAuthRuntimeOverlay {
  apiKey?: string;
  suppressEnvApiKeys: boolean;
}

export interface GrokAuthDependencies {
  environment: () => NodeJS.ProcessEnv;
  authSlotsDir?: string;
  resolveExecutable: (environment: NodeJS.ProcessEnv) => string;
  prepareForAuthMutation: () => Promise<void>;
  invalidateAfterAuthMutation: () => void;
  loginTimeoutMs?: number;
  now?: () => Date;
}

interface ActiveGrokLogin {
  loginId: string;
  methodId: string;
  grokHome: string;
  addAsNewSlot: boolean;
  state: HarnessAuthActiveLogin["state"];
  verificationUri?: string;
  userCode?: string;
  instructions?: string;
  error?: string;
  child: ChildProcessWithoutNullStreams;
  timeout: ReturnType<typeof setTimeout>;
  cancelled: boolean;
  preLoginBackup?: Buffer | null;
  restorePromise?: Promise<void>;
  settled: Promise<void>;
  notifyOutput: () => void;
  waitForProgress: (timeoutMs: number) => Promise<void>;
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, "");
}

function validateHttpUrl(candidate: string): string | undefined {
  const trimmed = candidate.trim().replace(/[),.;]+$/u, "");
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
  } catch {
    // Ignore invalid URL strings.
  }
  return undefined;
}

export function parseGrokDeviceLoginOutput(text: string): {
  verificationUri?: string;
  userCode?: string;
} {
  const clean = stripAnsi(text);
  let verificationUri: string | undefined;
  let userCode: string | undefined;

  const xaiUrl = /(https?:\/\/accounts\.x\.ai\/[^\s"'<>]+)/iu.exec(clean);
  if (xaiUrl?.[1]) {
    verificationUri = validateHttpUrl(xaiUrl[1]);
  }
  if (!verificationUri) {
    const genericUrl = /(?:visit|open|url|link|browser)[^:\n]*:\s*(https?:\/\/[^\s"'<>]+)/iu.exec(
      clean,
    );
    if (genericUrl?.[1]) {
      verificationUri = validateHttpUrl(genericUrl[1]);
    }
  }
  if (!verificationUri) {
    const anyUrl = /(https?:\/\/[^\s"'<>]+)/iu.exec(clean);
    if (anyUrl?.[1]) {
      verificationUri = validateHttpUrl(anyUrl[1]);
    }
  }

  const labeledCode =
    /(?:enter(?:\s+the)?\s+code|user\s+code|verification\s+code|device\s+code|code)\s*[:=]\s*([A-Za-z0-9][A-Za-z0-9-]{3,63})/iu.exec(
      clean,
    );
  if (labeledCode?.[1]) {
    userCode = labeledCode[1].trim();
  }
  if (!userCode) {
    // Strip URLs before looking for standalone dashed device codes like ABCD-EFGH.
    const withoutUrls = clean.replace(/https?:\/\/[^\s"'<>]+/giu, " ");
    const dashed = /\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/u.exec(withoutUrls);
    if (dashed?.[1]) {
      userCode = dashed[1];
    }
  }

  return {
    ...(verificationUri ? { verificationUri } : {}),
    ...(userCode ? { userCode } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface GrokAuthIdentity {
  email?: string;
  userId?: string;
  label: string;
}

type LiveGrokAuthState =
  | { kind: "xai-oauth"; content: Buffer; identity: GrokAuthIdentity }
  | { kind: "unified-oidc"; identity: GrokAuthIdentity }
  | { kind: "none" };

function identityFromRecord(value: Record<string, unknown>, fallback: string): GrokAuthIdentity {
  const email =
    typeof value.email === "string" && value.email.trim() ? value.email.trim() : undefined;
  const rawUserId = typeof value.user_id === "string" ? value.user_id : value.userId;
  const userId = typeof rawUserId === "string" && rawUserId.trim() ? rawUserId.trim() : undefined;
  return {
    ...(email ? { email } : {}),
    ...(userId ? { userId } : {}),
    label: email ?? userId ?? fallback,
  };
}

export function extractGrokAuthIdentity(raw: Buffer | string): GrokAuthIdentity | null {
  try {
    const parsed = JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : raw) as unknown;
    if (!isRecord(parsed)) return null;
    const match = Object.entries(parsed).find(
      ([issuer, value]) =>
        (issuer === "https://auth.x.ai" || issuer.startsWith("https://auth.x.ai::")) &&
        isRecord(value) &&
        typeof value.key === "string" &&
        value.key.length > 0,
    );
    return match && isRecord(match[1]) ? identityFromRecord(match[1], "Grok OAuth") : null;
  } catch {
    return null;
  }
}

async function probeGrokCliAuthStatus(
  resolveExecutable: (environment: NodeJS.ProcessEnv) => string,
  environment: NodeJS.ProcessEnv,
  grokHome: string,
): Promise<GrokAuthIdentity | null> {
  const probeEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...environment,
    GROK_HOME: grokHome,
    NO_OPEN_BROWSER: "1",
  };
  for (const key of Object.keys(probeEnv)) {
    if (
      key === "XAI_API_KEY" ||
      key === "GROK_API_KEY" ||
      key === "GROK_TOKEN" ||
      /^CODEXHOST_(CLIENT|RUNTIME)_/iu.test(key) ||
      probeEnv[key] === undefined
    ) {
      delete probeEnv[key];
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const commandPromise = runInstallationCommand(
      resolveExecutable(probeEnv),
      ["status"],
      probeEnv,
      STATUS_PROBE_TIMEOUT_MS,
    );
    commandPromise.catch(() => {});
    const output = await Promise.race([
      commandPromise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), STATUS_PROBE_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    if (output === null) return null;
    const parsed = JSON.parse(stripAnsi(output).trim()) as unknown;
    if (!isRecord(parsed) || parsed.isAuthenticated !== true || parsed.hasAccessToken === false)
      return null;
    if (parsed.status === "unauthenticated" || parsed.status === "logged_out") return null;
    return identityFromRecord(parsed, "Grok Account");
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function assertSafeWriteTarget(filePath: string): Promise<void> {
  if (process.platform === "win32") return;
  const dir = path.dirname(filePath);
  try {
    const dirStats = await lstat(dir);
    if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) {
      throw new Error(`Refusing unsafe Grok credential directory: ${path.basename(dir)}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  try {
    const fileStats = await lstat(filePath);
    if (fileStats.isSymbolicLink() || !fileStats.isFile()) {
      throw new Error(`Refusing unsafe Grok credential file: ${path.basename(filePath)}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

async function atomicWritePrivateFile(filePath: string, content: string | Buffer): Promise<void> {
  await assertSafeWriteTarget(filePath);
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    const dirStats = await lstat(dir);
    if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) {
      throw new Error(`Refusing unsafe Grok credential directory: ${path.basename(dir)}`);
    }
    await chmod(dir, 0o700).catch(() => undefined);
  }
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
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
      await chmod(filePath, 0o600).catch(() => undefined);
    }
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readLiveGrokAuthState(grokHome: string): Promise<LiveGrokAuthState> {
  const authPath = path.join(grokHome, AUTH_JSON_FILE);
  try {
    const stats = await lstat(authPath);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error("Refusing non-regular Grok auth.json file");
    }
    const content = await readFile(authPath);
    const identity = extractGrokAuthIdentity(content);
    if (identity) return { kind: "xai-oauth", content, identity };
    try {
      const unified = findUnifiedGrokAuthEntry(JSON.parse(content.toString("utf8")) as unknown);
      if (unified) {
        return {
          kind: "unified-oidc",
          identity: identityFromRecord(unified, "Grok Account (OIDC)"),
        };
      }
    } catch {
      // Ignore malformed JSON; caller falls back to none / CLI probe.
    }
    return { kind: "none" };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "none" };
    throw error;
  }
}

async function readLiveGrokAuthJson(grokHome: string): Promise<Buffer | null> {
  const state = await readLiveGrokAuthState(grokHome);
  return state.kind === "xai-oauth" ? state.content : null;
}

async function removeLiveGrokAuthJson(grokHome: string): Promise<void> {
  await rm(path.join(grokHome, AUTH_JSON_FILE), { force: true }).catch(() => undefined);
}

async function installLiveGrokAuthJson(grokHome: string, content: Buffer): Promise<void> {
  await atomicWritePrivateFile(path.join(grokHome, AUTH_JSON_FILE), content);
}

async function terminateChildProcessTree(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });
  const signalProcess = (signal: NodeJS.Signals) => {
    if (child.pid === undefined) return;
    if (process.platform === "win32") {
      try {
        spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
      } catch {
        child.kill();
      }
      return;
    }
    try {
      process.kill(-child.pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        // Process already exited.
      }
    }
  };

  signalProcess("SIGTERM");
  const finished = await Promise.race([
    exited.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), KILL_GRACE_MS)),
  ]);
  if (!finished && child.exitCode === null && child.signalCode === null) {
    signalProcess("SIGKILL");
    await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 1_000))]);
  }
}

async function runGrokLogoutCommand(
  executable: string,
  environment: NodeJS.ProcessEnv,
): Promise<void> {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env, ...environment };
  delete cleanEnv.XAI_API_KEY;
  delete cleanEnv.GROK_API_KEY;
  delete cleanEnv.GROK_TOKEN;
  for (const [key, value] of Object.entries(cleanEnv)) {
    if (value === undefined) delete cleanEnv[key];
  }
  const invocation = commandInvocation(executable, ["logout"], cleanEnv);
  await new Promise<void>((resolve) => {
    const child = spawn(invocation.command, invocation.arguments, {
      env: cleanEnv,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });
    const timer = setTimeout(() => {
      void terminateChildProcessTree(child).finally(resolve);
    }, LOGOUT_TIMEOUT_MS);
    timer.unref();
    child.once("error", () => {
      clearTimeout(timer);
      resolve();
    });
    child.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export class GrokAuthCapability implements HarnessAuthCapability {
  readonly #deps: GrokAuthDependencies;
  readonly #store: AuthSlotStore | null;
  readonly #now: () => Date;
  readonly #loginTimeoutMs: number;
  #activeLogin: ActiveGrokLogin | null = null;
  #lastTerminalLogin: HarnessAuthActiveLogin | null = null;
  #overlayLoadPromise: Promise<void> | undefined;
  #runtimeOverlay: GrokAuthRuntimeOverlay = { suppressEnvApiKeys: false };
  #disposed = false;

  constructor(deps: GrokAuthDependencies) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => new Date());
    this.#loginTimeoutMs = deps.loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
    this.#store = deps.authSlotsDir
      ? createAuthSlotStore({
          harnessId: GROK_HARNESS_ID,
          authSlotsDir: deps.authSlotsDir,
          now: this.#now,
        })
      : null;
  }

  #grokHome(environment: NodeJS.ProcessEnv = this.#deps.environment()): string {
    return resolveGrokHome(environment);
  }

  async resolveRuntimeOverlay(): Promise<GrokAuthRuntimeOverlay> {
    if (!this.#store) {
      return { ...this.#runtimeOverlay };
    }
    if (!this.#overlayLoadPromise) {
      this.#overlayLoadPromise = this.#syncRuntimeOverlayFromStore();
    }
    await this.#overlayLoadPromise;
    return { ...this.#runtimeOverlay };
  }

  async #syncRuntimeOverlayFromStore(): Promise<void> {
    if (!this.#store) return;
    try {
      const index = await this.#store.readIndex();
      if (!index.activeSlotId) {
        this.#runtimeOverlay = { suppressEnvApiKeys: false };
        return;
      }
      const activeSlot = index.slots.find((slot) => slot.id === index.activeSlotId);
      if (!activeSlot) {
        this.#runtimeOverlay = { suppressEnvApiKeys: false };
        return;
      }
      if (activeSlot.authKind === "api-key") {
        const secret = await this.#store.readSlotJson<GrokApiKeyPayload>(
          activeSlot.id,
          API_KEY_SECRET_FILE,
        );
        this.#runtimeOverlay = {
          apiKey: secret.apiKey,
          suppressEnvApiKeys: false,
        };
      } else {
        this.#runtimeOverlay = { suppressEnvApiKeys: true };
      }
    } catch {
      this.#runtimeOverlay = { suppressEnvApiKeys: false };
    }
  }

  async handle(params: HarnessAuthParams): Promise<HarnessAuthStatus> {
    switch (params.action) {
      case "status":
        return this.#status();
      case "loginStart":
        return this.#loginStart(params);
      case "loginStatus":
        return this.#loginStatus(params.loginId);
      case "loginSubmit":
        throw new Error("Grok authentication does not accept submitted codes or callbacks");
      case "loginCancel":
        return this.#loginCancel(params.loginId);
      case "switchAccount":
        return this.#switchAccount(params.accountId);
      case "logout":
        return this.#logout(params.accountId);
    }
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    if (this.#activeLogin) {
      await this.#cancelActiveLogin(true);
    }
  }

  #activeLoginSnapshot(login: ActiveGrokLogin): HarnessAuthActiveLogin {
    return {
      loginId: login.loginId,
      methodId: login.methodId,
      primitive: "device-code",
      state: login.state,
      ...(login.verificationUri ? { verificationUri: login.verificationUri } : {}),
      ...(login.userCode ? { userCode: login.userCode } : {}),
      ...(login.instructions ? { instructions: login.instructions } : {}),
      ...(login.error ? { error: login.error } : {}),
    };
  }

  async #upsertSlotUnlocked(slot: AuthSlotMetadata, setActive: boolean): Promise<void> {
    if (!this.#store) return;
    const index = await this.#store.readIndex();
    const existingPosition = index.slots.findIndex((entry) => entry.id === slot.id);
    if (existingPosition >= 0) {
      index.slots[existingPosition] = slot;
    } else {
      index.slots.push(slot);
    }
    if (setActive) {
      index.activeSlotId = slot.id;
    }
    await this.#store.writeIndex(index);
  }

  async #captureCurrentSlotUnlocked(): Promise<{
    previousActiveSlotId?: string;
    liveBackup: Buffer | null;
  }> {
    const grokHome = this.#grokHome();
    const liveAuth = await readLiveGrokAuthJson(grokHome);
    if (!this.#store) {
      return { liveBackup: liveAuth };
    }
    const index = await this.#store.readIndex();
    const activeSlot = index.activeSlotId
      ? index.slots.find((slot) => slot.id === index.activeSlotId)
      : undefined;
    if (activeSlot && activeSlot.authKind === "oauth" && liveAuth) {
      await this.#store.writeSlotFiles(activeSlot.id, { [AUTH_JSON_FILE]: liveAuth });
      const identity = extractGrokAuthIdentity(liveAuth);
      await this.#upsertSlotUnlocked(
        {
          ...activeSlot,
          ...(identity?.email ? { email: identity.email } : {}),
          label: identity?.label ?? activeSlot.label,
          updatedAt: this.#now().toISOString(),
        },
        false,
      );
    } else if (liveAuth) {
      for (const slot of index.slots) {
        if (slot.authKind !== "oauth") continue;
        const existingFiles = await this.#store.readSlotFiles(slot.id).catch(() => null);
        if (existingFiles?.[AUTH_JSON_FILE]?.equals(liveAuth)) {
          return {
            ...(index.activeSlotId ? { previousActiveSlotId: index.activeSlotId } : {}),
            liveBackup: liveAuth,
          };
        }
      }
      const identity = extractGrokAuthIdentity(liveAuth);
      const slotId = `oauth-${randomUUID().slice(0, 8)}`;
      await this.#store.writeSlotFiles(slotId, { [AUTH_JSON_FILE]: liveAuth });
      await this.#upsertSlotUnlocked(
        {
          id: slotId,
          label: identity?.label ?? "Grok OAuth",
          ...(identity?.email ? { email: identity.email } : {}),
          provider: "xai",
          authKind: "oauth",
          updatedAt: this.#now().toISOString(),
        },
        !activeSlot,
      );
      return {
        previousActiveSlotId: activeSlot ? activeSlot.id : slotId,
        liveBackup: liveAuth,
      };
    }
    return {
      ...(index.activeSlotId ? { previousActiveSlotId: index.activeSlotId } : {}),
      liveBackup: liveAuth,
    };
  }

  async #buildStatus(activeLogin?: HarnessAuthActiveLogin): Promise<HarnessAuthStatus> {
    await this.resolveRuntimeOverlay();
    const env = this.#deps.environment();
    const grokHome = this.#grokHome(env);
    const liveState = await readLiveGrokAuthState(grokHome).catch((): LiveGrokAuthState => ({
      kind: "none",
    }));
    const liveAuth = liveState.kind === "xai-oauth" ? liveState.content : null;
    const liveIdentity = liveState.kind === "xai-oauth" ? liveState.identity : null;
    const envApiKey = env.XAI_API_KEY?.trim() || env.GROK_API_KEY?.trim() || env.GROK_TOKEN?.trim();

    const accounts: HarnessAuthAccount[] = [];
    let activeAccountId: string | undefined;
    let authenticated = false;

    if (this.#store) {
      const index = await this.#store.readIndex();
      for (const slot of index.slots) {
        const isActive = slot.id === index.activeSlotId;
        const slotAvailable =
          !isActive ||
          (slot.authKind === "api-key" ? Boolean(this.#runtimeOverlay.apiKey) : liveAuth !== null);
        if (isActive && slotAvailable) {
          activeAccountId = slot.id;
          authenticated = true;
        }
        accounts.push({
          id: slot.id,
          label: slot.label,
          ...(slot.email ? { email: slot.email } : {}),
          ...(slot.plan ? { plan: slot.plan } : {}),
          ...(slot.provider ? { provider: slot.provider } : {}),
          authKind: slot.authKind,
          active: isActive && slotAvailable,
          removable: true,
          switchable: liveState.kind !== "unified-oidc",
          ...(slot.cachedQuotaSummary ? { cachedQuotaSummary: slot.cachedQuotaSummary } : {}),
          updatedAt: slot.updatedAt,
        });
      }
    }

    if (!authenticated && liveIdentity) {
      authenticated = true;
      activeAccountId = "grok-native-oauth";
      accounts.unshift({
        id: activeAccountId,
        label: liveIdentity.label,
        ...(liveIdentity.email ? { email: liveIdentity.email } : {}),
        provider: "xai",
        authKind: "oauth",
        active: true,
        removable: true,
        switchable: false,
      });
    } else if (
      !authenticated &&
      envApiKey &&
      !this.#runtimeOverlay.suppressEnvApiKeys &&
      liveState.kind !== "unified-oidc"
    ) {
      authenticated = true;
      activeAccountId = "grok-env-api-key";
      accounts.unshift({
        id: activeAccountId,
        label: "xAI API Key (Environment)",
        provider: "xai",
        authKind: "api-key",
        active: true,
        removable: false,
        switchable: false,
      });
    } else if (!authenticated) {
      const readonlyIdentity =
        liveState.kind === "unified-oidc"
          ? liveState.identity
          : await probeGrokCliAuthStatus(this.#deps.resolveExecutable, env, grokHome);
      if (readonlyIdentity) {
        authenticated = true;
        activeAccountId = GROK_NATIVE_READONLY_ACCOUNT_ID;
        accounts.unshift({
          id: activeAccountId,
          label: readonlyIdentity.label,
          ...(readonlyIdentity.email ? { email: readonlyIdentity.email } : {}),
          authKind: "oauth",
          active: true,
          removable: false,
          switchable: false,
        });
      }
    }

    return harnessAuthStatusSchema.parse({
      harnessId: GROK_HARNESS_ID,
      mode: "single-slot",
      authenticated,
      ...(activeAccountId ? { activeAccountId } : {}),
      accounts,
      methods: [...GROK_AUTH_METHODS],
      ...(activeLogin ? { activeLogin } : {}),
    });
  }

  async #status(): Promise<HarnessAuthStatus> {
    const active =
      this.#activeLogin &&
      (this.#activeLogin.state === "starting" || this.#activeLogin.state === "waiting")
        ? this.#activeLoginSnapshot(this.#activeLogin)
        : undefined;
    return this.#buildStatus(active);
  }

  async #loginStart(
    params: Extract<HarnessAuthParams, { action: "loginStart" }>,
  ): Promise<HarnessAuthStatus> {
    if (params.methodId === GROK_API_KEY_METHOD_ID) {
      return this.#loginWithApiKey(params);
    }
    if (params.methodId === GROK_DEVICE_METHOD_ID) {
      return this.#loginWithDeviceCode(params);
    }
    throw new Error(`Unsupported Grok auth method: '${params.methodId}'`);
  }

  async #loginWithApiKey(
    params: Extract<HarnessAuthParams, { action: "loginStart" }>,
  ): Promise<HarnessAuthStatus> {
    const apiKey = params.secrets?.apiKey?.trim();
    if (!apiKey) {
      throw new Error("xAI API key is required");
    }
    const customLabel = params.options?.label?.trim().slice(0, 120);

    if (this.#activeLogin) {
      await this.#cancelActiveLogin(true);
    }
    this.#lastTerminalLogin = null;

    await this.#deps.prepareForAuthMutation();
    const grokHome = this.#grokHome();

    const saveAndInstall = async () => {
      // Save live OAuth auth.json back into its slot first, then remove native auth.json
      // because the real `grok` CLI gives auth.json higher priority than XAI_API_KEY.
      await this.#captureCurrentSlotUnlocked();
      await removeLiveGrokAuthJson(grokHome);

      if (this.#store) {
        const index = await this.#store.readIndex();
        const activeSlot = index.activeSlotId
          ? index.slots.find((slot) => slot.id === index.activeSlotId)
          : undefined;
        const slotId =
          !params.addAsNewSlot && activeSlot?.authKind === "api-key"
            ? activeSlot.id
            : `apikey-${randomUUID().slice(0, 8)}`;
        await this.#store.writeSlotJson(
          slotId,
          { apiKey } satisfies GrokApiKeyPayload,
          API_KEY_SECRET_FILE,
        );
        await this.#upsertSlotUnlocked(
          {
            id: slotId,
            label: customLabel || "xAI API Key",
            provider: "xai",
            authKind: "api-key",
            updatedAt: this.#now().toISOString(),
          },
          true,
        );
      }

      this.#overlayLoadPromise = Promise.resolve();
      this.#runtimeOverlay = { apiKey, suppressEnvApiKeys: false };
    };

    if (this.#store) {
      await this.#store.withLock(saveAndInstall);
    } else {
      await saveAndInstall();
    }

    this.#deps.invalidateAfterAuthMutation();
    return this.#buildStatus();
  }

  async #loginWithDeviceCode(
    params: Extract<HarnessAuthParams, { action: "loginStart" }>,
  ): Promise<HarnessAuthStatus> {
    if (this.#activeLogin) {
      await this.#cancelActiveLogin(true);
    }
    this.#lastTerminalLogin = null;

    await this.#deps.prepareForAuthMutation();
    if (this.#disposed) {
      throw new Error("Grok Auth capability is disposed");
    }
    const baseEnv = this.#deps.environment();
    const executable = this.#deps.resolveExecutable(baseEnv);
    const grokHome = this.#grokHome(baseEnv);

    let preLoginBackup: Buffer | null | undefined;
    if (params.addAsNewSlot) {
      const captured = this.#store
        ? await this.#store.withLock(() => this.#captureCurrentSlotUnlocked())
        : await this.#captureCurrentSlotUnlocked();
      if (this.#disposed) {
        throw new Error("Grok Auth capability is disposed");
      }
      preLoginBackup = captured.liveBackup;
      if (preLoginBackup) {
        await removeLiveGrokAuthJson(grokHome);
      }
    } else if (this.#store) {
      const captured = await this.#store.withLock(async () => {
        const index = await this.#store!.readIndex();
        const activeSlot = index.activeSlotId
          ? index.slots.find((slot) => slot.id === index.activeSlotId)
          : undefined;
        if (!activeSlot || activeSlot.authKind !== "oauth") {
          return this.#captureCurrentSlotUnlocked();
        }
        return {
          liveBackup: await readLiveGrokAuthJson(grokHome).catch(() => null),
        };
      });
      if (this.#disposed) {
        throw new Error("Grok Auth capability is disposed");
      }
      preLoginBackup = captured.liveBackup;
    } else {
      preLoginBackup = await readLiveGrokAuthJson(grokHome).catch(() => null);
    }

    if (this.#disposed) {
      if (params.addAsNewSlot && preLoginBackup) {
        await installLiveGrokAuthJson(grokHome, preLoginBackup).catch(() => undefined);
      }
      throw new Error("Grok Auth capability is disposed");
    }

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...baseEnv,
      GROK_HOME: grokHome,
    };
    delete childEnv.XAI_API_KEY;
    delete childEnv.GROK_API_KEY;
    delete childEnv.GROK_TOKEN;
    for (const [key, value] of Object.entries(childEnv)) {
      if (value === undefined) delete childEnv[key];
    }

    const invocation = commandInvocation(executable, ["login", "--device-auth"], childEnv);
    const child = spawn(invocation.command, invocation.arguments, {
      env: childEnv,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });

    const loginId = randomUUID();
    const progressWaiters = new Set<() => void>();
    const notifyOutput = () => {
      for (const resolve of progressWaiters) resolve();
      progressWaiters.clear();
    };
    const waitForProgress = (timeoutMs: number) =>
      new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          progressWaiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, timeoutMs);
        progressWaiters.add(done);
      });

    let combinedOutput = "";
    let settleFinished!: () => void;
    const settled = new Promise<void>((resolve) => {
      settleFinished = resolve;
    });

    const timeout = setTimeout(() => {
      if (!login.cancelled && (login.state === "starting" || login.state === "waiting")) {
        login.error = "Grok device login timed out";
        login.state = "failed";
        void terminateChildProcessTree(child);
      }
    }, this.#loginTimeoutMs);
    timeout.unref();

    const login: ActiveGrokLogin = {
      loginId,
      methodId: GROK_DEVICE_METHOD_ID,
      grokHome,
      addAsNewSlot: params.addAsNewSlot === true,
      state: "starting",
      instructions: "Waiting for xAI verification URL and code...",
      child,
      timeout,
      cancelled: false,
      ...(preLoginBackup !== undefined ? { preLoginBackup } : {}),
      settled,
      notifyOutput,
      waitForProgress,
    };

    const handleChunk = (chunk: Buffer | string) => {
      combinedOutput = `${combinedOutput}${chunk.toString("utf8")}`.slice(-16_384);
      const parsed = parseGrokDeviceLoginOutput(combinedOutput);
      let changed = false;
      if (parsed.verificationUri && login.verificationUri !== parsed.verificationUri) {
        login.verificationUri = parsed.verificationUri;
        changed = true;
      }
      if (parsed.userCode && login.userCode !== parsed.userCode) {
        login.userCode = parsed.userCode;
        changed = true;
      }
      if ((login.verificationUri || login.userCode) && login.state === "starting") {
        login.state = "waiting";
        login.instructions = login.userCode
          ? `Open the xAI verification URL and enter code ${login.userCode}.`
          : "Open the xAI verification URL to complete Grok sign-in.";
        changed = true;
      }
      if (changed) notifyOutput();
    };

    child.stdout.on("data", handleChunk);
    child.stderr.on("data", handleChunk);

    const finishLogin = async (exitCode: number | null, spawnError?: Error) => {
      clearTimeout(login.timeout);
      try {
        if (login.cancelled || this.#disposed) {
          await this.#restorePreLoginBackup(login);
          return;
        }
        if (spawnError || exitCode !== 0) {
          await this.#restorePreLoginBackup(login);
          login.state = "failed";
          login.error =
            login.error ??
            (spawnError
              ? `Failed to start Grok login: ${spawnError.message}`
              : `Grok login exited with code ${exitCode ?? "unknown"}`);
          this.#lastTerminalLogin = this.#activeLoginSnapshot(login);
          return;
        }

        const liveAuth = await readLiveGrokAuthJson(grokHome);
        if (login.cancelled || this.#disposed || this.#activeLogin !== login) {
          await this.#restorePreLoginBackup(login);
          return;
        }
        const identity = liveAuth ? extractGrokAuthIdentity(liveAuth) : null;
        if (!liveAuth || !identity) {
          await this.#restorePreLoginBackup(login);
          login.state = "failed";
          login.error = "Grok login completed without writing valid auth.json credentials";
          this.#lastTerminalLogin = this.#activeLoginSnapshot(login);
          return;
        }

        if (this.#store) {
          await this.#store.withLock(async () => {
            if (login.cancelled || this.#disposed || this.#activeLogin !== login) return;
            const index = await this.#store!.readIndex();
            const existingActive = index.activeSlotId
              ? index.slots.find((slot) => slot.id === index.activeSlotId)
              : undefined;
            const reuseExistingSlot =
              !login.addAsNewSlot && existingActive && existingActive.authKind === "oauth";
            const slotId = reuseExistingSlot
              ? existingActive.id
              : `oauth-${randomUUID().slice(0, 8)}`;
            await this.#store!.writeSlotFiles(slotId, { [AUTH_JSON_FILE]: liveAuth });
            if (login.cancelled || this.#disposed || this.#activeLogin !== login) return;
            await this.#upsertSlotUnlocked(
              {
                id: slotId,
                label: identity.label,
                ...(identity.email ? { email: identity.email } : {}),
                provider: "xai",
                authKind: "oauth",
                updatedAt: this.#now().toISOString(),
              },
              true,
            );
          });
        }
        if (login.cancelled || this.#disposed || this.#activeLogin !== login) {
          return;
        }

        // Enforce explicit mutual exclusion: OAuth slot suppresses ambient API key env vars.
        this.#overlayLoadPromise = Promise.resolve();
        this.#runtimeOverlay = { suppressEnvApiKeys: true };
        this.#deps.invalidateAfterAuthMutation();
        login.state = "succeeded";
        login.instructions = "Signed in to Grok.";
        this.#lastTerminalLogin = this.#activeLoginSnapshot(login);
      } finally {
        if (this.#activeLogin === login) {
          this.#activeLogin = null;
        }
        notifyOutput();
        settleFinished();
      }
    };

    let handledExit = false;
    child.once("error", (error) => {
      if (handledExit) return;
      handledExit = true;
      void finishLogin(null, error);
    });
    child.once("close", (code) => {
      if (handledExit) return;
      handledExit = true;
      void finishLogin(code);
    });

    this.#activeLogin = login;

    const deadline = Date.now() + LOGIN_START_PROBE_MS;
    while (
      this.#activeLogin === login &&
      (login.state === "starting" || login.state === "waiting") &&
      !(login.verificationUri && login.userCode)
    ) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await waitForProgress(remaining);
    }

    const snapshot =
      this.#activeLogin === login
        ? this.#activeLoginSnapshot(login)
        : (this.#lastTerminalLogin ?? this.#activeLoginSnapshot(login));
    return this.#buildStatus(snapshot);
  }

  async #loginStatus(loginId: string): Promise<HarnessAuthStatus> {
    if (this.#activeLogin?.loginId === loginId) {
      return this.#buildStatus(this.#activeLoginSnapshot(this.#activeLogin));
    }
    if (this.#lastTerminalLogin?.loginId === loginId) {
      return this.#buildStatus(this.#lastTerminalLogin);
    }
    throw new Error(`Grok login session '${loginId}' was not found`);
  }

  async #restorePreLoginBackup(login: ActiveGrokLogin): Promise<void> {
    if (!login.restorePromise) {
      login.restorePromise = (async () => {
        if (login.addAsNewSlot && login.preLoginBackup) {
          await installLiveGrokAuthJson(login.grokHome, login.preLoginBackup).catch(
            () => undefined,
          );
        }
      })();
    }
    await login.restorePromise;
  }

  async #cancelActiveLogin(restoreBackup: boolean): Promise<void> {
    const login = this.#activeLogin;
    if (!login) return;
    login.cancelled = true;
    if (!restoreBackup) {
      delete login.preLoginBackup;
    }
    clearTimeout(login.timeout);
    await terminateChildProcessTree(login.child);
    await login.settled.catch(() => undefined);
    if (restoreBackup) {
      await this.#restorePreLoginBackup(login);
    }
    if (this.#activeLogin === login) {
      this.#activeLogin = null;
    }
  }

  async #loginCancel(loginId: string): Promise<HarnessAuthStatus> {
    if (this.#activeLogin?.loginId === loginId) {
      await this.#cancelActiveLogin(true);
    }
    if (this.#lastTerminalLogin?.loginId === loginId) {
      this.#lastTerminalLogin = null;
    }
    return this.#status();
  }

  async #switchAccount(accountId: string): Promise<HarnessAuthStatus> {
    if (!this.#store) {
      throw new Error("Grok Account slot storage is unavailable");
    }
    if (this.#activeLogin) {
      await this.#cancelActiveLogin(true);
    }
    this.#lastTerminalLogin = null;

    await this.#deps.prepareForAuthMutation();
    const grokHome = this.#grokHome();

    await this.#store.withLock(async () => {
      const index = await this.#store!.readIndex();
      const targetSlot = index.slots.find((slot) => slot.id === accountId);
      if (!targetSlot) {
        throw new Error(`Grok Account slot '${accountId}' does not exist`);
      }
      const liveState = await readLiveGrokAuthState(grokHome);
      if (liveState.kind === "unified-oidc") {
        throw new Error("Cannot switch accounts while a read-only native Grok login is active");
      }
      if (index.activeSlotId === accountId) {
        if (targetSlot.authKind === "oauth") {
          const liveAuth = await readLiveGrokAuthJson(grokHome);
          if (!liveAuth) {
            const files = await this.#store!.readSlotFiles(accountId);
            const authJson = files[AUTH_JSON_FILE];
            if (!authJson) {
              throw new Error(`Grok OAuth slot '${accountId}' is missing auth.json`);
            }
            await installLiveGrokAuthJson(grokHome, authJson);
            this.#overlayLoadPromise = Promise.resolve();
            this.#runtimeOverlay = { suppressEnvApiKeys: true };
          }
        }
        this.#deps.invalidateAfterAuthMutation();
        return;
      }
      const activeSlot = index.activeSlotId
        ? index.slots.find((slot) => slot.id === index.activeSlotId)
        : undefined;
      if (!activeSlot || activeSlot.authKind !== "oauth") {
        await this.#captureCurrentSlotUnlocked();
      }
    });

    await this.#store.saveBeforeSwitch<GrokSlotPayload>({
      targetSlotId: accountId,
      captureCurrent: async () => {
        const index = await this.#store!.readIndex();
        const activeSlot = index.activeSlotId
          ? index.slots.find((slot) => slot.id === index.activeSlotId)
          : undefined;
        if (!activeSlot || activeSlot.authKind === "api-key") {
          return null;
        }
        const liveAuth = await readLiveGrokAuthJson(grokHome);
        return liveAuth ? { kind: "oauth", authJson: liveAuth } : null;
      },
      saveSlotPayload: async (slotId, payload) => {
        if (payload.kind === "oauth") {
          await this.#store!.writeSlotFiles(slotId, { [AUTH_JSON_FILE]: payload.authJson });
        }
      },
      loadSlotPayload: async (slotId) => {
        const index = await this.#store!.readIndex();
        const slot = index.slots.find((entry) => entry.id === slotId);
        if (!slot) throw new Error(`Grok Account slot '${slotId}' does not exist`);
        if (slot.authKind === "api-key") {
          const secret = await this.#store!.readSlotJson<GrokApiKeyPayload>(
            slotId,
            API_KEY_SECRET_FILE,
          );
          if (!secret?.apiKey?.trim()) {
            throw new Error(`Grok API key slot '${slotId}' is corrupted`);
          }
          return { kind: "api-key", apiKey: secret.apiKey };
        }
        const files = await this.#store!.readSlotFiles(slotId);
        const authJson = files[AUTH_JSON_FILE];
        if (!authJson) {
          throw new Error(`Grok OAuth slot '${slotId}' is missing auth.json`);
        }
        return { kind: "oauth", authJson };
      },
      installTarget: async (payload: GrokSlotPayload) => {
        if (payload.kind === "oauth") {
          // Restore auth.json and explicitly mask overriding XAI_API_KEY / GROK_API_KEY / GROK_TOKEN.
          await installLiveGrokAuthJson(grokHome, payload.authJson);
          this.#overlayLoadPromise = Promise.resolve();
          this.#runtimeOverlay = { suppressEnvApiKeys: true };
        } else {
          // Remove native auth.json so XAI_API_KEY takes effect without conflict.
          await removeLiveGrokAuthJson(grokHome);
          this.#overlayLoadPromise = Promise.resolve();
          this.#runtimeOverlay = { apiKey: payload.apiKey, suppressEnvApiKeys: false };
        }
        // Native credentials are already live even if saving the active slot fails.
        this.#deps.invalidateAfterAuthMutation();
      },
    });

    return this.#buildStatus();
  }

  async #logout(accountId?: string): Promise<HarnessAuthStatus> {
    if (accountId === GROK_NATIVE_READONLY_ACCOUNT_ID) {
      return this.#status();
    }
    if (accountId !== undefined) {
      const index = this.#store ? await this.#store.readIndex() : undefined;
      const isActiveNative = accountId === "grok-native-oauth" && (!index || !index.activeSlotId);
      const isActiveSlot = Boolean(index?.activeSlotId && accountId === index.activeSlotId);
      if (!isActiveNative && !isActiveSlot) {
        if (this.#store && index?.slots.some((slot) => slot.id === accountId)) {
          await this.#store.deleteSlot(accountId);
        }
        return this.#status();
      }
    }

    if (this.#activeLogin) {
      await this.#cancelActiveLogin(false);
    }
    this.#lastTerminalLogin = null;

    await this.#deps.prepareForAuthMutation();
    await this.resolveRuntimeOverlay();
    const env = this.#deps.environment();
    const grokHome = this.#grokHome(env);
    const index = this.#store ? await this.#store.readIndex() : undefined;
    const activeSlotId = index?.activeSlotId;
    const activeSlot = activeSlotId
      ? index?.slots.find((slot) => slot.id === activeSlotId)
      : undefined;
    const isApiKeyActive =
      activeSlot?.authKind === "api-key" || Boolean(this.#runtimeOverlay.apiKey);

    const liveState = await readLiveGrokAuthState(grokHome).catch((): LiveGrokAuthState => ({
      kind: "none",
    }));
    if (!isApiKeyActive && liveState.kind === "xai-oauth") {
      try {
        const executable = this.#deps.resolveExecutable(env);
        await runGrokLogoutCommand(executable, { ...env, GROK_HOME: grokHome });
      } catch {
        // Fallback cleanup removes auth.json even if CLI is unavailable.
      }
      await removeLiveGrokAuthJson(grokHome);
    } else if (!isApiKeyActive && !activeSlot && accountId === undefined) {
      return this.#buildStatus();
    }

    if (this.#store) {
      const targetToDelete = accountId ?? activeSlotId;
      if (
        targetToDelete &&
        targetToDelete !== "grok-native-oauth" &&
        targetToDelete !== "grok-env-api-key"
      ) {
        await this.#store.deleteSlot(targetToDelete);
      } else {
        await this.#store.setActiveSlot(undefined);
      }
    }

    this.#overlayLoadPromise = Promise.resolve();
    this.#runtimeOverlay = { suppressEnvApiKeys: false };
    this.#deps.invalidateAfterAuthMutation();
    return this.#buildStatus();
  }
}
