import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";

import {
  createAuthSlotStore,
  sanitizeDiagnosticTail,
  type AuthSlotMetadata,
  type AuthSlotStore,
  type HarnessAuthCapability,
} from "@codexhost/harness-adapter";
import { commandInvocation } from "@codexhost/harness-discovery";
import {
  harnessIdSchema,
  type HarnessAuthAccount,
  type HarnessAuthActiveLogin,
  type HarnessAuthMethod,
  type HarnessAuthParams,
  type HarnessAuthStatus,
} from "@codexhost/shared-contracts";

import {
  AntigravityAuthStorage,
  AntigravityCredentialCorruptedError,
  AntigravityKeyringError,
  detectAntigravityEnvOverrides,
  extractAntigravityEmail,
  extractAntigravityRefreshToken,
  resolveAntigravityHomeDirectory,
  type AntigravityAuthStorageDependencies,
  type AntigravityOAuthTokenPayload,
} from "./antigravity-auth-storage.js";
import { resolveAntigravityExecutable } from "./command.js";

const antigravityHarnessId = harnessIdSchema.parse("antigravity");
const executeFile = promisify(execFile);

export const ANTIGRAVITY_OAUTH_METHOD_ID = "agy-oauth";
const ANTIGRAVITY_LOGIN_ARGS = ["login", "--no-browser"] as const;
const ANTIGRAVITY_LEGACY_LOGIN_ARGS = ["acp", "--login"] as const;
const LEGACY_LOGIN_FALLBACK_PATTERN =
  /unknown\s+(?:sub)?command|flag provided but not defined|unknown flag|unrecognized\s+(?:command|option|flag)/iu;

const ANSI_ESCAPE_PATTERN =
  // eslint-disable-next-line no-control-regex
  /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)|[@-Z\\-_])/gu;
const GOOGLE_AUTH_URL_PATTERN = /https:\/\/accounts\.google\.com\/[^\s"'<>]+/iu;
const INITIAL_URL_WAIT_MS = 4_000;
const SUBMIT_SETTLE_WAIT_MS = 3_000;
const PROCESS_CLOSE_TIMEOUT_MS = 3_000;

export const ANTIGRAVITY_AUTH_METHODS: readonly HarnessAuthMethod[] = [
  {
    id: ANTIGRAVITY_OAUTH_METHOD_ID,
    label: "Google Account (Antigravity OAuth)",
    description:
      "Sign in with your Google account in the browser and paste the authorization code or callback URL.",
    primitive: "browser-oauth",
    supportsAddSlot: true,
    remoteSupported: true,
  },
];

export type AntigravitySpawnLoginProcess = (
  executable: string,
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv;
    detached: boolean;
  },
) => ChildProcess;

export interface AntigravityAuthDependencies {
  storage?: AntigravityAuthStorageDependencies;
  resolveExecutable?: () => string | undefined;
  spawnLoginProcess?: AntigravitySpawnLoginProcess;
  initialUrlWaitMs?: number;
  submitSettleWaitMs?: number;
  now?: () => Date;
}

export interface AntigravityAuthControllerOptions {
  command?: string;
  environment: NodeJS.ProcessEnv;
  authSlotsDir?: string;
  hasActiveTurn: () => boolean;
  closeIdleSessions: () => Promise<void>;
  onAuthChanged: () => void;
  dependencies?: AntigravityAuthDependencies;
}

interface PendingAntigravityLogin {
  readonly loginId: string;
  readonly child: ChildProcess;
  readonly backupLivePayload: AntigravityOAuthTokenPayload | null;
  readonly addAsNewSlot: boolean;
  readonly previousActiveSlotId: string | undefined;
  state: HarnessAuthActiveLogin["state"];
  verificationUri?: string;
  instructions?: string;
  error?: string;
  stdoutTail: string;
  stderrTail: string;
  cancelled: boolean;
  restorePromise: Promise<void> | null;
  urlResolvers: Array<() => void>;
  completionPromise: Promise<void>;
}

function defaultSpawnLoginProcess(
  executable: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; detached: boolean },
): ChildProcess {
  const invocation = commandInvocation(executable, [...args], options.env);
  return spawn(invocation.command, invocation.arguments, {
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    detached: options.detached,
  });
}

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_PATTERN, "");
}

export function extractGoogleOAuthUrl(text: string): string | undefined {
  const match = GOOGLE_AUTH_URL_PATTERN.exec(stripAnsi(text));
  if (!match) return undefined;
  const candidate = match[0].replace(/[),.;]+$/u, "");
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === "https:" && parsed.hostname === "accounts.google.com") {
      return parsed.toString();
    }
  } catch {
    // Ignore malformed URLs.
  }
  return undefined;
}

function deriveAntigravitySlotId(payload: AntigravityOAuthTokenPayload): string {
  const identity =
    extractAntigravityEmail(payload)?.toLowerCase() ?? extractAntigravityRefreshToken(payload);
  if (!identity) {
    return `agy-${randomUUID().slice(0, 8)}`;
  }
  const digest = createHash("sha256").update(identity, "utf8").digest("hex").slice(0, 12);
  return `agy-oauth-${digest}`;
}

function labelFromPayload(payload: AntigravityOAuthTokenPayload): string {
  return extractAntigravityEmail(payload) ?? "Antigravity Account";
}

function toAuthAccount(
  slot: AuthSlotMetadata,
  activeSlotId: string | undefined,
  switchable: boolean,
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
    switchable,
    ...(slot.cachedQuotaSummary ? { cachedQuotaSummary: slot.cachedQuotaSummary } : {}),
    updatedAt: slot.updatedAt,
  };
}

async function killProcessTree(child: ChildProcess, platform: NodeJS.Platform): Promise<void> {
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.signalCode !== null) return;
  if (platform === "win32") {
    const root = process.env.SystemRoot ?? process.env.SYSTEMROOT;
    if (root && path.win32.isAbsolute(root)) {
      await executeFile(
        path.win32.join(root, "System32", "taskkill.exe"),
        ["/PID", String(pid), "/T", "/F"],
        { timeout: PROCESS_CLOSE_TIMEOUT_MS, windowsHide: true },
      ).catch(() => undefined);
    } else {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore already-exited child.
      }
    }
    return;
  }

  const sendGroup = (signal: NodeJS.Signals | 0): boolean => {
    try {
      process.kill(-pid, signal);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (signal === 0 && code === "EPERM") return true;
      if (code === "ESRCH") {
        if (signal !== 0 && child.exitCode === null && child.signalCode === null) {
          try {
            child.kill(signal);
          } catch {
            // Process already exited.
          }
        }
        return false;
      }
      try {
        child.kill(signal);
        return true;
      } catch {
        return false;
      }
    }
  };

  if (!sendGroup("SIGTERM")) return;
  const deadline = Date.now() + PROCESS_CLOSE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null || !sendGroup(0)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  sendGroup("SIGKILL");
}

function formatEnvOverrideError(overrides: readonly string[]): string {
  return (
    `Environment variable override detected (${overrides.join(", ")}). ` +
    "Antigravity ignores Keyring slots while these variables are set; unset them to manage or switch Keyring accounts."
  );
}

export class AntigravityAuthController implements HarnessAuthCapability {
  readonly #command: string | undefined;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #storage: AntigravityAuthStorage;
  readonly #slotStore: AuthSlotStore;
  readonly #hasActiveTurn: () => boolean;
  readonly #closeIdleSessions: () => Promise<void>;
  readonly #onAuthChanged: () => void;
  readonly #resolveExecutable: () => string | undefined;
  readonly #spawnLoginProcess: AntigravitySpawnLoginProcess;
  readonly #initialUrlWaitMs: number;
  readonly #submitSettleWaitMs: number;
  readonly #now: () => Date;

  #activeLogin: PendingAntigravityLogin | null = null;
  #disposed = false;

  constructor(options: AntigravityAuthControllerOptions) {
    this.#command = options.command;
    this.#environment = options.environment;
    const deps = options.dependencies ?? {};
    this.#storage = new AntigravityAuthStorage(options.environment, deps.storage);
    const homeDir = resolveAntigravityHomeDirectory(
      options.environment,
      deps.storage?.homeDirectory,
    );
    const authSlotsDir = options.authSlotsDir ?? path.join(homeDir, ".codexhost", "auth-slots");
    this.#now = deps.now ?? (() => new Date());
    this.#slotStore = createAuthSlotStore({
      harnessId: antigravityHarnessId,
      authSlotsDir,
      now: this.#now,
    });
    this.#hasActiveTurn = options.hasActiveTurn;
    this.#closeIdleSessions = options.closeIdleSessions;
    this.#onAuthChanged = options.onAuthChanged;
    this.#resolveExecutable =
      deps.resolveExecutable ??
      (() =>
        resolveAntigravityExecutable({
          ...(this.#command ? { command: this.#command } : {}),
          environment: this.#environment,
        }));
    this.#spawnLoginProcess = deps.spawnLoginProcess ?? defaultSpawnLoginProcess;
    this.#initialUrlWaitMs = deps.initialUrlWaitMs ?? INITIAL_URL_WAIT_MS;
    this.#submitSettleWaitMs = deps.submitSettleWaitMs ?? SUBMIT_SETTLE_WAIT_MS;
  }

  async handle(params: HarnessAuthParams): Promise<HarnessAuthStatus> {
    if (params.harnessId !== antigravityHarnessId) {
      throw new Error(`Antigravity AuthController cannot handle harness '${params.harnessId}'`);
    }
    if (this.#disposed) {
      throw new Error("Antigravity auth controller is disposed");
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

  #buildActiveLoginStatus(login: PendingAntigravityLogin): HarnessAuthActiveLogin {
    return {
      loginId: login.loginId,
      methodId: ANTIGRAVITY_OAUTH_METHOD_ID,
      primitive: "browser-oauth",
      state: login.state,
      ...(login.verificationUri ? { verificationUri: login.verificationUri } : {}),
      canSubmitCode: true,
      canSubmitCallback: true,
      ...(login.instructions ? { instructions: login.instructions } : {}),
      ...(login.error ? { error: login.error } : {}),
    };
  }

  #assertNoEnvOverrides(): void {
    const overrides = detectAntigravityEnvOverrides(this.#environment);
    if (overrides.length > 0) {
      throw new Error(formatEnvOverrideError(overrides));
    }
  }

  async #assertSafeToMutateKeyring(): Promise<void> {
    // Step 1: Reject if any Antigravity Session has an active Turn.
    if (this.#hasActiveTurn()) {
      throw new Error(
        "Cannot switch or modify Antigravity account while a Turn is running; wait for active Turns to finish.",
      );
    }
    // Step 2: Reject if an external Antigravity IDE/CLI process has an active non-empty WAL.
    const externalWriters = await this.#storage.detectActiveExternalWriters();
    if (externalWriters.length > 0) {
      throw new Error(
        "Another Antigravity client appears to be actively writing conversation state; wait until it is idle before switching accounts.",
      );
    }
    // Step 3: Close all idle Adapter-owned `agy acp` child processes so none can refresh and
    // overwrite Keyring after the swap.
    await this.#closeIdleSessions();
  }

  async #syncLiveKeyringIntoIndex(): Promise<{
    live: AntigravityOAuthTokenPayload | null;
    readError?: string;
  }> {
    let live: AntigravityOAuthTokenPayload | null;
    try {
      live = await this.#storage.readLiveCredential();
    } catch (error) {
      if (
        error instanceof AntigravityKeyringError ||
        error instanceof AntigravityCredentialCorruptedError
      ) {
        return { live: null, readError: sanitizeDiagnosticTail(error.message) };
      }
      return {
        live: null,
        readError: sanitizeDiagnosticTail(error instanceof Error ? error.message : String(error)),
      };
    }

    if (!live) {
      return { live: null };
    }

    const email = extractAntigravityEmail(live);
    const nowIso = this.#now().toISOString();
    await this.#slotStore.withLock(async () => {
      const index = await this.#slotStore.readIndex();
      const activeSlot = index.activeSlotId
        ? index.slots.find((slot) => slot.id === index.activeSlotId)
        : undefined;
      let matched = email
        ? index.slots.find((slot) => slot.email?.toLowerCase() === email.toLowerCase())
        : undefined;
      if (!matched && activeSlot && (!email || !activeSlot.email)) {
        matched = activeSlot;
      }
      if (!matched) {
        const slotId = deriveAntigravitySlotId(live!);
        index.slots.push({
          id: slotId,
          label: labelFromPayload(live!),
          ...(email ? { email } : {}),
          provider: "google",
          authKind: "oauth",
          updatedAt: nowIso,
        });
        index.activeSlotId = slotId;
      } else {
        const updated: AuthSlotMetadata = {
          ...matched,
          label: labelFromPayload(live!),
          ...(email ? { email } : {}),
          updatedAt: nowIso,
        };
        const pos = index.slots.findIndex((slot) => slot.id === matched!.id);
        if (pos >= 0) index.slots[pos] = updated;
        index.activeSlotId = matched.id;
      }
      await this.#slotStore.writeIndex(index);
    });

    return { live };
  }

  async #handleStatus(extraError?: string): Promise<HarnessAuthStatus> {
    const overrides = detectAntigravityEnvOverrides(this.#environment);
    const { live, readError } = await this.#syncLiveKeyringIntoIndex();
    const index = await this.#slotStore.readIndex();
    const hasEnvOverride = overrides.length > 0;
    const authenticated = Boolean(live || hasEnvOverride);
    const effectiveError =
      extraError ?? (hasEnvOverride ? formatEnvOverrideError(overrides) : readError);

    return {
      harnessId: antigravityHarnessId,
      mode: "single-slot",
      authenticated,
      ...(index.activeSlotId && !hasEnvOverride ? { activeAccountId: index.activeSlotId } : {}),
      accounts: index.slots.map((slot) =>
        toAuthAccount(slot, hasEnvOverride ? undefined : index.activeSlotId, !hasEnvOverride),
      ),
      methods: [...ANTIGRAVITY_AUTH_METHODS],
      ...(this.#activeLogin
        ? { activeLogin: this.#buildActiveLoginStatus(this.#activeLogin) }
        : {}),
      ...(effectiveError ? { error: effectiveError } : {}),
    };
  }

  async #handleSwitchAccount(accountId: string): Promise<HarnessAuthStatus> {
    this.#assertNoEnvOverrides();
    await this.#syncLiveKeyringIntoIndex();

    await this.#slotStore.withLock(async () => {
      const index = await this.#slotStore.readIndex();
      const targetSlot = index.slots.find((slot) => slot.id === accountId);
      if (!targetSlot) {
        throw new Error(`Antigravity account slot '${accountId}' does not exist`);
      }
      if (index.activeSlotId === accountId) {
        return;
      }

      // Steps 1–3: Active Turn guard -> external WAL scan -> close all idle ACP child processes.
      await this.#assertSafeToMutateKeyring();

      // Step 4: Read and back up current live Keyring payload to its slot (non-44 errors abort).
      const previousLive = await this.#storage.readLiveCredential();
      const previousSlotId = index.activeSlotId;
      if (previousLive && previousSlotId) {
        await this.#storage.saveSlotPayload(this.#slotStore, previousSlotId, previousLive);
        const pos = index.slots.findIndex((slot) => slot.id === previousSlotId);
        if (pos >= 0) {
          index.slots[pos] = {
            ...index.slots[pos]!,
            updatedAt: this.#now().toISOString(),
          };
        }
      }

      // Step 5: Write target slot and immediately read back to verify email & refresh_token match;
      // roll back live Keyring immediately on any mismatch.
      const targetPayload = await this.#storage.loadSlotPayload(this.#slotStore, accountId);
      const expectedEmail = extractAntigravityEmail(targetPayload);
      const expectedRefreshToken = extractAntigravityRefreshToken(targetPayload);

      const rollback = async (): Promise<void> => {
        if (previousLive) {
          await this.#storage.writeLiveCredential(previousLive).catch(() => undefined);
        } else {
          await this.#storage.deleteLiveCredential().catch(() => undefined);
        }
      };

      await this.#storage.writeLiveCredential(targetPayload);
      let readBack: AntigravityOAuthTokenPayload | null;
      try {
        readBack = await this.#storage.readLiveCredential();
      } catch (error) {
        await rollback();
        throw new Error(
          `Antigravity Keyring readback failed after switch; rolled back previous credentials (${error instanceof Error ? error.message : String(error)})`,
        );
      }

      const actualEmail = extractAntigravityEmail(readBack);
      const actualRefreshToken = extractAntigravityRefreshToken(readBack);
      if (
        !readBack ||
        actualEmail !== expectedEmail ||
        actualRefreshToken !== expectedRefreshToken
      ) {
        await rollback();
        throw new Error(
          "Antigravity Keyring readback verification failed (email or refresh token mismatch); rolled back previous credentials.",
        );
      }

      index.activeSlotId = accountId;
      await this.#slotStore.writeIndex(index);
    });

    // Step 6: Clear adapter caches (#cache, #quota, #quotaFetchedAt, #quotaFailureCount).
    this.#onAuthChanged();
    return this.#handleStatus();
  }

  async #handleLoginStart(
    params: Extract<HarnessAuthParams, { action: "loginStart" }>,
  ): Promise<HarnessAuthStatus> {
    if (params.methodId !== ANTIGRAVITY_OAUTH_METHOD_ID) {
      throw new Error(`Unsupported Antigravity authentication method '${params.methodId}'`);
    }
    this.#assertNoEnvOverrides();

    if (this.#activeLogin) {
      await this.#cancelPendingLogin(this.#activeLogin);
      this.#activeLogin = null;
    }

    const executable = this.#resolveExecutable();
    if (!executable) {
      throw new Error("Antigravity CLI (agy) is not installed");
    }

    // Close idle ACP sessions and verify no active turns / external writers before touching Keyring.
    await this.#assertSafeToMutateKeyring();

    // Sync and back up live Keyring so cancel/failure can restore it verbatim and switching back works.
    await this.#syncLiveKeyringIntoIndex();
    const backupLivePayload = await this.#storage.readLiveCredential();
    let previousActiveSlotId: string | undefined;
    await this.#slotStore.withLock(async () => {
      const index = await this.#slotStore.readIndex();
      previousActiveSlotId = index.activeSlotId;
      if (backupLivePayload && index.activeSlotId) {
        await this.#storage.saveSlotPayload(this.#slotStore, index.activeSlotId, backupLivePayload);
      }
    });

    const addAsNewSlot = params.addAsNewSlot === true;

    // Prefer `agy login --no-browser` (agy >= 1.5.28, required when a unified Google session is
    // active) and fall back to legacy `agy acp --login` with `SSH_CLIENT=1` on older CLIs.
    const loginEnv: NodeJS.ProcessEnv = {
      ...this.#environment,
      SSH_CLIENT: this.#environment.SSH_CLIENT || "1",
    };

    const initial = await this.#startLoginAttempt(
      executable,
      ANTIGRAVITY_LOGIN_ARGS,
      loginEnv,
      backupLivePayload,
      addAsNewSlot,
      previousActiveSlotId,
    );
    if (
      initial.state === "failed" &&
      !initial.cancelled &&
      !initial.verificationUri &&
      LEGACY_LOGIN_FALLBACK_PATTERN.test(`${initial.stderrTail}\n${initial.stdoutTail}`)
    ) {
      await this.#startLoginAttempt(
        executable,
        ANTIGRAVITY_LEGACY_LOGIN_ARGS,
        loginEnv,
        backupLivePayload,
        addAsNewSlot,
        previousActiveSlotId,
      );
    }
    return this.#handleStatus();
  }

  async #startLoginAttempt(
    executable: string,
    args: readonly string[],
    loginEnv: NodeJS.ProcessEnv,
    backupLivePayload: AntigravityOAuthTokenPayload | null,
    addAsNewSlot: boolean,
    previousActiveSlotId: string | undefined,
  ): Promise<PendingAntigravityLogin> {
    const child = this.#spawnLoginProcess(executable, args, {
      env: loginEnv,
      detached: this.#storage.platform !== "win32",
    });

    const loginId = randomUUID();
    let resolveCompletion!: () => void;
    const completionPromise = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });

    const login: PendingAntigravityLogin = {
      loginId,
      child,
      backupLivePayload,
      addAsNewSlot,
      previousActiveSlotId,
      state: "starting",
      instructions:
        "Open the Google sign-in link in your browser, then paste the authorization code or full callback URL below.",
      stdoutTail: "",
      stderrTail: "",
      cancelled: false,
      restorePromise: null,
      urlResolvers: [],
      completionPromise,
    };
    this.#activeLogin = login;

    const inspectChunk = (chunk: string): void => {
      if (login.verificationUri) return;
      const url = extractGoogleOAuthUrl(chunk);
      if (!url) return;
      login.verificationUri = url;
      if (login.state === "starting") {
        login.state = "waiting";
      }
      for (const resolve of login.urlResolvers.splice(0)) {
        resolve();
      }
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      login.stdoutTail = (login.stdoutTail + chunk).slice(-8192);
      inspectChunk(chunk);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      login.stderrTail = (login.stderrTail + chunk).slice(-8192);
      inspectChunk(chunk);
    });

    const finalize = async (exitCode: number | null, spawnError?: Error): Promise<void> => {
      try {
        if (login.cancelled) {
          await this.#restoreLiveBackup(login);
          return;
        }
        if (spawnError) {
          await this.#restoreLiveBackup(login);
          login.state = "failed";
          login.error = sanitizeDiagnosticTail(spawnError.message);
          return;
        }
        if (exitCode !== 0) {
          await this.#restoreLiveBackup(login);
          login.state = "failed";
          const detail = sanitizeDiagnosticTail(
            login.stderrTail.trim() ||
              login.stdoutTail.trim() ||
              `exit code ${exitCode ?? "unknown"}`,
          );
          login.error = `Antigravity login failed: ${detail}`;
          return;
        }
        await this.#finalizeSuccessfulLogin(login);
        login.state = "succeeded";
      } catch (error) {
        await this.#restoreLiveBackup(login);
        login.state = "failed";
        login.error = sanitizeDiagnosticTail(
          error instanceof Error ? error.message : String(error),
        );
      } finally {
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

    await this.#waitForUrlOrExit(login, this.#initialUrlWaitMs);
    return login;
  }

  async #waitForUrlOrExit(login: PendingAntigravityLogin, timeoutMs: number): Promise<void> {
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

  async #finalizeSuccessfulLogin(login: PendingAntigravityLogin): Promise<void> {
    const fresh = await this.#storage.readLiveCredential();
    if (!fresh) {
      throw new Error(
        "Antigravity login exited with code 0, but no credentials were found in Keyring",
      );
    }
    const email = extractAntigravityEmail(fresh);
    const nowIso = this.#now().toISOString();

    await this.#slotStore.withLock(async () => {
      const index = await this.#slotStore.readIndex();
      const existing = email
        ? index.slots.find((slot) => slot.email?.toLowerCase() === email.toLowerCase())
        : undefined;
      const slotId = existing?.id ?? deriveAntigravitySlotId(fresh);
      await this.#storage.saveSlotPayload(this.#slotStore, slotId, fresh);

      const metadata: AuthSlotMetadata = {
        id: slotId,
        label: labelFromPayload(fresh),
        ...(email ? { email } : {}),
        provider: "google",
        authKind: "oauth",
        updatedAt: nowIso,
      };
      const pos = index.slots.findIndex((slot) => slot.id === slotId);
      if (pos >= 0) {
        index.slots[pos] = metadata;
      } else {
        index.slots.push(metadata);
      }

      if (
        login.addAsNewSlot &&
        login.backupLivePayload &&
        login.previousActiveSlotId &&
        login.previousActiveSlotId !== slotId
      ) {
        await this.#storage.writeLiveCredential(login.backupLivePayload);
        index.activeSlotId = login.previousActiveSlotId;
      } else {
        index.activeSlotId = slotId;
      }
      await this.#slotStore.writeIndex(index);
    });

    this.#onAuthChanged();
  }

  #restoreLiveBackup(login: PendingAntigravityLogin): Promise<void> {
    if (!login.restorePromise) {
      login.restorePromise = (async () => {
        if (login.backupLivePayload) {
          await this.#storage.writeLiveCredential(login.backupLivePayload).catch(() => undefined);
        } else {
          await this.#storage.deleteLiveCredential().catch(() => undefined);
        }
      })();
    }
    return login.restorePromise;
  }

  async #cancelPendingLogin(login: PendingAntigravityLogin): Promise<void> {
    login.cancelled = true;
    await killProcessTree(login.child, this.#storage.platform);
    await this.#restoreLiveBackup(login);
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
      throw new Error("No active Antigravity login matches the requested loginId");
    }
    if (active.state !== "waiting" && active.state !== "starting") {
      throw new Error("The active Antigravity login is no longer accepting input");
    }
    const stdin = active.child.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      throw new Error("Antigravity login process stdin is no longer writable");
    }
    const line = input.replace(/[\r\n]+/gu, "").trim();
    if (!line) {
      throw new Error("Authorization code or callback URL cannot be empty");
    }

    await new Promise<void>((resolve, reject) => {
      stdin.write(`${line}\n`, "utf8", (error) => (error ? reject(error) : resolve()));
    });

    await Promise.race([
      active.completionPromise,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.#submitSettleWaitMs);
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

  async #handleLogout(accountId?: string): Promise<HarnessAuthStatus> {
    const index = await this.#slotStore.readIndex();
    if (accountId && accountId !== index.activeSlotId) {
      const exists = index.slots.some((slot) => slot.id === accountId);
      if (!exists) {
        throw new Error(`Antigravity account slot '${accountId}' does not exist`);
      }
      await this.#storage.deleteSlotPayload(this.#slotStore, accountId);
      return this.#handleStatus();
    }

    this.#assertNoEnvOverrides();
    if (this.#hasActiveTurn()) {
      throw new Error(
        "Cannot sign out of Antigravity while a Turn is running; wait for active Turns to finish.",
      );
    }
    await this.#closeIdleSessions();

    await this.#storage.deleteLiveCredential();
    if (index.activeSlotId) {
      await this.#storage.deleteSlotPayload(this.#slotStore, index.activeSlotId);
    } else {
      await this.#slotStore.setActiveSlot(undefined);
    }

    this.#onAuthChanged();
    return this.#handleStatus();
  }
}
