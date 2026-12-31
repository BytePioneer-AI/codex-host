import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import {
  createAuthSlotStore,
  sanitizeDiagnosticTail,
  type AuthSlotMetadata,
  type AuthSlotStore,
  type HarnessAuthCapability,
  type HarnessAuthPreflightResult,
} from "@codexhost/harness-adapter";
import { commandInvocation } from "@codexhost/harness-discovery";
import {
  HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE,
  harnessIdSchema,
  type AccountCreditsSnapshot,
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
import {
  fetchAntigravityQuota,
  probeAntigravityAcpTier,
  projectAntigravityQuota,
} from "./quota.js";

const antigravityHarnessId = harnessIdSchema.parse("antigravity");
const executeFile = promisify(execFile);

export const ANTIGRAVITY_OAUTH_METHOD_ID = "agy-oauth";
const ANTIGRAVITY_LOGIN_ARGS = ["login", "--no-browser"] as const;
const ANTIGRAVITY_LEGACY_LOGIN_ARGS = ["acp", "--login"] as const;
const LEGACY_LOGIN_FALLBACK_PATTERN =
  /unknown\s+(?:sub)?command|flag provided but not defined|unknown flag|unrecognized\s+(?:command|option|flag)/iu;

const ANSI_ESCAPE_PATTERN =
  /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)|[@-Z\\-_])/gu;
const GOOGLE_AUTH_URL_PATTERN = /https:\/\/accounts\.google\.com\/[^\s"'<>]+/iu;
const INITIAL_URL_WAIT_MS = 4_000;
const SUBMIT_SETTLE_WAIT_MS = 3_000;
const LOGIN_TIMEOUT_MS = 10 * 60_000;
const PROCESS_CLOSE_TIMEOUT_MS = 3_000;

export const ANTIGRAVITY_AUTH_METHODS: readonly HarnessAuthMethod[] = [
  {
    id: ANTIGRAVITY_OAUTH_METHOD_ID,
    label: "Google OAuth",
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

export type AntigravityInspectSlotQuota = (
  payload: AntigravityOAuthTokenPayload,
) => Promise<{ credits: AccountCreditsSnapshot; observedAt: string; plan?: string } | null>;

export interface AntigravityAuthDependencies {
  storage?: AntigravityAuthStorageDependencies;
  resolveExecutable?: () => string | undefined;
  spawnLoginProcess?: AntigravitySpawnLoginProcess;
  inspectSlotQuota?: AntigravityInspectSlotQuota;
  initialUrlWaitMs?: number;
  submitSettleWaitMs?: number;
  loginTimeoutMs?: number;
  killGraceMs?: number;
  now?: () => Date;
}

export class AntigravityExternalWriterActiveError extends Error {
  readonly code = HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE;

  constructor(
    message = "Another Antigravity client appears to be actively writing conversation state; wait until it is idle or force switch.",
  ) {
    super(message);
    this.name = "AntigravityExternalWriterActiveError";
  }
}

export interface AntigravityAuthControllerOptions {
  command?: string;
  environment: NodeJS.ProcessEnv;
  authSlotsDir?: string;
  hasActiveTurn: () => boolean;
  closeIdleSessions: () => Promise<void>;
  ownNativeSessionIds?: () => Iterable<string>;
  onAuthChanged: () => void;
  dependencies?: AntigravityAuthDependencies;
}

interface PendingAntigravityLogin {
  readonly loginId: string;
  readonly child: ChildProcess;
  readonly backupLivePayload: AntigravityOAuthTokenPayload | null;
  readonly addAsNewSlot: boolean;
  readonly previousActiveSlotId: string | undefined;
  readonly isolatedTempHome?: string;
  state: HarnessAuthActiveLogin["state"];
  verificationUri?: string;
  instructions?: string;
  error?: string;
  stdoutTail: string;
  stderrTail: string;
  submitted: boolean;
  cancelled: boolean;
  timedOut: boolean;
  timeoutTimer: ReturnType<typeof setTimeout> | null;
  restorePromise: Promise<void> | null;
  cleanupPromise: Promise<void> | null;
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
    ...(slot.cachedCredits ? { cachedCredits: slot.cachedCredits } : {}),
    ...(slot.cachedBalance ? { cachedBalance: slot.cachedBalance } : {}),
    ...(slot.cachedQuotaUpdatedAt ? { cachedQuotaUpdatedAt: slot.cachedQuotaUpdatedAt } : {}),
    updatedAt: slot.updatedAt,
  };
}

async function inspectIsolatedAntigravitySlotQuota(
  executable: string,
  payload: AntigravityOAuthTokenPayload,
  baseEnvironment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  now: () => Date,
): Promise<{ credits: AccountCreditsSnapshot; observedAt: string; plan?: string } | null> {
  const tempHome = await mkdtemp(path.join(os.tmpdir(), "cx-agy-quota-"));
  try {
    const geminiDir = path.join(tempHome, ".gemini");
    const cliDir = path.join(geminiDir, "antigravity-cli");
    await mkdir(cliDir, { recursive: true, mode: 0o700 });
    const serialized = JSON.stringify(payload);
    await writeFile(path.join(cliDir, "antigravity-oauth-token"), serialized, {
      mode: 0o600,
    });
    if (payload.unified === true) {
      await writeFile(path.join(geminiDir, "antigravity-unified-session"), "", { mode: 0o600 });
      await writeFile(path.join(cliDir, "antigravity-oauth-token-unified"), serialized, {
        mode: 0o600,
      });
    }
    const env: NodeJS.ProcessEnv = {
      ...baseEnvironment,
      HOME: tempHome,
      ...(platform === "win32" ? { USERPROFILE: tempHome } : {}),
      // Force agy 1.5+ into SSH mode so it reads `<HOME>/.gemini/antigravity-cli/antigravity-oauth-token`
      // without touching the active system Keyring entry.
      SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
    };
    const [reading, plan] = await Promise.all([
      fetchAntigravityQuota(async (args) => {
        const invocation = commandInvocation(executable, [...args], env);
        const { stdout } = await executeFile(invocation.command, invocation.arguments, {
          env,
          timeout: 20_000,
          windowsHide: true,
          windowsVerbatimArguments: invocation.windowsVerbatimArguments,
          maxBuffer: 4 * 1024 * 1024,
        });
        return stdout;
      }, now()),
      probeAntigravityAcpTier(executable, env, 12_000).catch(() => undefined),
    ]);
    const snapshot = reading ? projectAntigravityQuota(reading) : null;
    if (!snapshot) return null;
    const { fetchedAt, ...credits } = snapshot;
    return { credits, observedAt: fetchedAt, ...(plan ? { plan } : {}) };
  } catch {
    return null;
  } finally {
    await rm(tempHome, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function killProcessTree(
  child: ChildProcess,
  platform: NodeJS.Platform,
  graceMs = PROCESS_CLOSE_TIMEOUT_MS,
): Promise<void> {
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.signalCode !== null) return;
  if (platform === "win32") {
    const root = process.env.SystemRoot ?? process.env.SYSTEMROOT;
    if (root && path.win32.isAbsolute(root)) {
      await executeFile(
        path.win32.join(root, "System32", "taskkill.exe"),
        ["/PID", String(pid), "/T", "/F"],
        { timeout: graceMs, windowsHide: true },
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
        if (signal === 0) {
          return child.exitCode === null && child.signalCode === null;
        }
        if (child.exitCode === null && child.signalCode === null) {
          try {
            return child.kill(signal);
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
  const deadline = Date.now() + graceMs;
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
  readonly #closeIdleSessions: () => Promise<void>;
  readonly #ownNativeSessionIds: () => Iterable<string>;
  readonly #onAuthChanged: () => void;
  readonly #resolveExecutable: () => string | undefined;
  readonly #spawnLoginProcess: AntigravitySpawnLoginProcess;
  readonly #inspectSlotQuota: AntigravityInspectSlotQuota;
  readonly #initialUrlWaitMs: number;
  readonly #submitSettleWaitMs: number;
  readonly #loginTimeoutMs: number;
  readonly #killGraceMs: number;
  readonly #now: () => Date;

  #activeLogin: PendingAntigravityLogin | null = null;
  #disposed = false;
  readonly #backgroundSlotWrites = new Set<Promise<void>>();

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
    this.#closeIdleSessions = options.closeIdleSessions;
    this.#ownNativeSessionIds = options.ownNativeSessionIds ?? (() => []);
    this.#onAuthChanged = options.onAuthChanged;
    this.#resolveExecutable =
      deps.resolveExecutable ??
      (() =>
        resolveAntigravityExecutable({
          ...(this.#command ? { command: this.#command } : {}),
          environment: this.#environment,
        }));
    this.#spawnLoginProcess = deps.spawnLoginProcess ?? defaultSpawnLoginProcess;
    this.#inspectSlotQuota =
      deps.inspectSlotQuota ??
      (async (payload) => {
        const executable = this.#resolveExecutable();
        if (!executable) return null;
        return inspectIsolatedAntigravitySlotQuota(
          executable,
          payload,
          this.#environment,
          this.#storage.platform,
          this.#now,
        );
      });
    this.#initialUrlWaitMs = deps.initialUrlWaitMs ?? INITIAL_URL_WAIT_MS;
    this.#submitSettleWaitMs = deps.submitSettleWaitMs ?? SUBMIT_SETTLE_WAIT_MS;
    this.#loginTimeoutMs = deps.loginTimeoutMs ?? LOGIN_TIMEOUT_MS;
    this.#killGraceMs = deps.killGraceMs ?? PROCESS_CLOSE_TIMEOUT_MS;
  }

  /** Email of the Keyring account a newly spawned `agy` would use; undefined when unknown. */
  async liveAccountEmail(): Promise<string | undefined> {
    if (this.#disposed || detectAntigravityEnvOverrides(this.#environment).length) return undefined;
    try {
      return extractAntigravityEmail(await this.#storage.readLiveCredential());
    } catch {
      return undefined;
    }
  }

  /** Reads persisted identity & subscription tier for the currently active slot, if known. */
  async readActiveSlotProfile(): Promise<{ email?: string; plan?: string }> {
    if (this.#disposed) return {};
    try {
      const index = await this.#slotStore.readIndex();
      if (!index.activeSlotId) return {};
      const slot = index.slots.find((entry) => entry.id === index.activeSlotId);
      if (!slot) return {};
      return {
        ...(slot.email ? { email: slot.email } : {}),
        ...(slot.plan ? { plan: slot.plan } : {}),
      };
    } catch {
      return {};
    }
  }

  /** Persists the Google subscription tier label onto the currently active slot. */
  async recordActiveSlotPlan(plan: string): Promise<void> {
    const trimmed = plan.trim();
    if (!trimmed || this.#disposed) return;
    await this.#slotStore.withLock(async () => {
      const index = await this.#slotStore.readIndex();
      if (!index.activeSlotId) return;
      const pos = index.slots.findIndex((slot) => slot.id === index.activeSlotId);
      if (pos < 0 || index.slots[pos]!.plan === trimmed) return;
      index.slots[pos] = {
        ...index.slots[pos]!,
        plan: trimmed,
      };
      await this.#slotStore.writeIndex(index);
    });
  }

  /** Persist a live quota reading (and optional subscription tier) onto the currently active slot. */
  async recordActiveSlotCredits(
    credits: AccountCreditsSnapshot,
    observedAt: string = this.#now().toISOString(),
    plan?: string,
  ): Promise<void> {
    if (this.#disposed) return;
    const trimmedPlan = plan?.trim();
    await this.#slotStore.withLock(async () => {
      const index = await this.#slotStore.readIndex();
      if (!index.activeSlotId) return;
      const pos = index.slots.findIndex((slot) => slot.id === index.activeSlotId);
      if (pos < 0) return;
      index.slots[pos] = {
        ...index.slots[pos]!,
        cachedCredits: credits,
        cachedQuotaUpdatedAt: observedAt,
        ...(trimmedPlan ? { plan: trimmedPlan } : {}),
      };
      await this.#slotStore.writeIndex(index);
    });
  }

  async #refreshStandbySlotsQuota(
    targetAccountId?: string,
    skipAccountIds?: readonly string[],
  ): Promise<void> {
    const index = await this.#slotStore.readIndex();
    const skipped = skipAccountIds?.length ? new Set(skipAccountIds) : null;
    const candidates = index.slots.filter((slot) => {
      if (targetAccountId) return slot.id === targetAccountId;
      if (skipped?.has(slot.id)) return false;
      return slot.id !== index.activeSlotId;
    });
    if (candidates.length === 0) return;

    const updates = new Map<
      string,
      { credits: AccountCreditsSnapshot; observedAt: string; plan?: string }
    >();
    await Promise.all(
      candidates.map(async (slot) => {
        try {
          const payload =
            slot.id === index.activeSlotId
              ? await this.#storage.readLiveCredential()
              : await this.#storage.loadSlotPayload(this.#slotStore, slot.id);
          if (!payload) return;
          const reading = await this.#inspectSlotQuota(payload);
          if (reading) updates.set(slot.id, reading);
        } catch {
          // Best-effort per-slot refresh; preserve existing cached snapshot on error.
        }
      }),
    );

    if (updates.size === 0 || this.#disposed) return;
    await this.#slotStore.withLock(async () => {
      const latest = await this.#slotStore.readIndex();
      let changed = false;
      for (const [slotId, reading] of updates) {
        const pos = latest.slots.findIndex((slot) => slot.id === slotId);
        if (pos < 0) continue;
        latest.slots[pos] = {
          ...latest.slots[pos]!,
          cachedCredits: reading.credits,
          cachedQuotaUpdatedAt: reading.observedAt,
          ...(reading.plan ? { plan: reading.plan } : {}),
        };
        changed = true;
      }
      if (changed) {
        await this.#slotStore.writeIndex(latest);
      }
    });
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
        if (params.refresh) {
          await this.#syncLiveKeyringIntoIndex();
          await this.#refreshStandbySlotsQuota(params.accountId, params.skipAccountIds);
        }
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
        return this.#handleSwitchAccount(params.accountId, params.force === true);
      case "logout":
        return this.#handleLogout(params.accountId, params.force === true);
    }
  }

  async preflightMutation(params: HarnessAuthParams): Promise<HarnessAuthPreflightResult | void> {
    if (params.harnessId !== antigravityHarnessId) {
      throw new Error(`Antigravity AuthController cannot handle harness '${params.harnessId}'`);
    }
    if (this.#disposed) {
      throw new Error("Antigravity auth controller is disposed");
    }
    if (params.action === "switchAccount") {
      this.#assertNoEnvOverrides();
      const index = await this.#slotStore.readIndex();
      if (!index.slots.some((slot) => slot.id === params.accountId)) {
        throw new Error(`Antigravity account slot '${params.accountId}' does not exist`);
      }
      if (index.activeSlotId === params.accountId) {
        return;
      }
      await this.#assertNoExternalWriters({ force: params.force === true });
      return;
    }
    if (params.action === "logout") {
      const index = await this.#slotStore.readIndex();
      if (params.accountId && params.accountId !== index.activeSlotId) {
        return;
      }
      this.#assertNoEnvOverrides();
      await this.#assertNoExternalWriters({ force: params.force === true });
      return;
    }
    if (params.action === "loginStart") {
      if (params.addAsNewSlot === true) {
        const { isolated } = await this.#canRunIsolatedStandbyLogin();
        if (isolated) {
          return { mutatesLiveCredential: false };
        }
      }
      this.#assertNoEnvOverrides();
      await this.#assertNoExternalWriters({ force: params.force === true });
      return { mutatesLiveCredential: true };
    }
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    const active = this.#activeLogin;
    if (active) {
      await this.#cancelPendingLogin(active);
      this.#activeLogin = null;
    }
    if (this.#backgroundSlotWrites.size > 0) {
      await Promise.allSettled([...this.#backgroundSlotWrites]);
    }
  }

  #canAcceptManualSubmit(login: PendingAntigravityLogin): boolean {
    if (login.submitted || login.cancelled || login.timedOut) return false;
    if (login.state !== "waiting" && login.state !== "starting") return false;
    if (login.child.exitCode !== null || login.child.signalCode !== null || login.child.killed) {
      return false;
    }
    const stdin = login.child.stdin;
    return Boolean(stdin && !stdin.destroyed && !stdin.writableEnded && stdin.writable);
  }

  #buildActiveLoginStatus(login: PendingAntigravityLogin): HarnessAuthActiveLogin {
    const canSubmit = this.#canAcceptManualSubmit(login);
    return {
      loginId: login.loginId,
      methodId: ANTIGRAVITY_OAUTH_METHOD_ID,
      primitive: "browser-oauth",
      state: login.state,
      ...(login.verificationUri ? { verificationUri: login.verificationUri } : {}),
      canSubmitCode: canSubmit,
      canSubmitCallback: canSubmit,
      ...(login.instructions ? { instructions: login.instructions } : {}),
      ...(login.error ? { error: login.error } : {}),
    };
  }

  #scheduleStandbyQuotaInspection(slotId: string, payload: AntigravityOAuthTokenPayload): void {
    if (this.#disposed) return;
    void (async () => {
      try {
        const reading = await this.#inspectSlotQuota(payload);
        if (!reading || this.#disposed) return;
        const writeTask = this.#slotStore.withLock(async () => {
          if (this.#disposed) return;
          const latest = await this.#slotStore.readIndex();
          const savedPos = latest.slots.findIndex((slot) => slot.id === slotId);
          if (savedPos < 0) return;
          latest.slots[savedPos] = {
            ...latest.slots[savedPos]!,
            cachedCredits: reading.credits,
            cachedQuotaUpdatedAt: reading.observedAt,
            ...(reading.plan ? { plan: reading.plan } : {}),
          };
          await this.#slotStore.writeIndex(latest);
        });
        this.#backgroundSlotWrites.add(writeTask);
        try {
          await writeTask;
        } finally {
          this.#backgroundSlotWrites.delete(writeTask);
        }
      } catch {
        // Best-effort background quota capture for newly added standby slot.
      }
    })();
  }

  #assertNoEnvOverrides(): void {
    const overrides = detectAntigravityEnvOverrides(this.#environment);
    if (overrides.length > 0) {
      throw new Error(formatEnvOverrideError(overrides));
    }
  }

  async #assertNoExternalWriters(options?: { readonly force?: boolean }): Promise<void> {
    if (options?.force) return;
    const ownIds = new Set(this.#ownNativeSessionIds());
    const externalWriters = await this.#storage.detectActiveExternalWriters(ownIds);
    if (externalWriters.length > 0) {
      throw new AntigravityExternalWriterActiveError();
    }
  }

  async #assertSafeToMutateKeyring(options?: { readonly force?: boolean }): Promise<void> {
    // Reject if an external Antigravity IDE process has an active non-empty WAL, unless the user
    // explicitly confirmed a forced switch.
    await this.#assertNoExternalWriters(options);
    // Close all remaining Adapter-owned `agy acp` sessions and probes (including any active turns
    // not tracked in the Host thread map) so none can refresh and overwrite Keyring after the swap.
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

  async #handleSwitchAccount(accountId: string, force = false): Promise<HarnessAuthStatus> {
    this.#assertNoEnvOverrides();
    if (this.#activeLogin) {
      await this.#cancelPendingLogin(this.#activeLogin);
      this.#activeLogin = null;
    }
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
      await this.#assertSafeToMutateKeyring({ force });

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

      let readBack: AntigravityOAuthTokenPayload | null;
      try {
        await this.#storage.writeLiveCredential(targetPayload);
        readBack = await this.#storage.readLiveCredential();
      } catch (error) {
        await rollback();
        throw new Error(
          `Antigravity credential switch failed; attempted to restore previous credentials (${error instanceof Error ? error.message : String(error)})`,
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

  async #canRunIsolatedStandbyLogin(): Promise<{
    readonly isolated: boolean;
    readonly activeSlotId?: string;
  }> {
    const { live } = await this.#syncLiveKeyringIntoIndex();
    const index = await this.#slotStore.readIndex();
    if (live && index.activeSlotId) {
      return { isolated: true, activeSlotId: index.activeSlotId };
    }
    return { isolated: false };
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

    const addAsNewSlot = params.addAsNewSlot === true;
    const standbyCheck = await this.#canRunIsolatedStandbyLogin();

    // Adding a standby slot when an active account is already signed in runs `agy login` in an
    // isolated temporary HOME with SSH_CONNECTION so it writes to a temp file without touching
    // the live system Keyring or interrupting running Antigravity turns.
    if (addAsNewSlot && standbyCheck.isolated) {
      const startIsolated = async (args: readonly string[]): Promise<PendingAntigravityLogin> => {
        const tempHome = await mkdtemp(path.join(os.tmpdir(), "cx-agy-login-"));
        const isolatedEnv: NodeJS.ProcessEnv = {
          ...this.#environment,
          HOME: tempHome,
          ...(this.#storage.platform === "win32" ? { USERPROFILE: tempHome } : {}),
          SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
          SSH_CLIENT: "127.0.0.1 0 0",
        };
        return this.#startLoginAttempt(
          executable,
          args,
          isolatedEnv,
          null,
          true,
          standbyCheck.activeSlotId,
          tempHome,
        );
      };

      const initial = await startIsolated(ANTIGRAVITY_LOGIN_ARGS);
      if (
        initial.state === "failed" &&
        !initial.cancelled &&
        !initial.verificationUri &&
        LEGACY_LOGIN_FALLBACK_PATTERN.test(`${initial.stderrTail}\n${initial.stdoutTail}`)
      ) {
        await startIsolated(ANTIGRAVITY_LEGACY_LOGIN_ARGS);
      }
      return this.#handleStatus();
    }

    // Overwriting the live credential (first login or explicit re-login): verify no external IDE
    // writers and close any remaining Adapter sessions before touching live Keyring.
    await this.#assertSafeToMutateKeyring({ force: params.force === true });

    // Back up live Keyring so cancel/failure can restore it verbatim and switching back works.
    const backupLivePayload = await this.#storage.readLiveCredential();
    let previousActiveSlotId: string | undefined;
    await this.#slotStore.withLock(async () => {
      const index = await this.#slotStore.readIndex();
      previousActiveSlotId = index.activeSlotId;
      if (backupLivePayload && index.activeSlotId) {
        await this.#storage.saveSlotPayload(this.#slotStore, index.activeSlotId, backupLivePayload);
      }
    });

    // Prefer `agy login --no-browser` (agy >= 1.5.28, required when a unified Google session is
    // active). It prints the URL without `SSH_CLIENT`, which on Windows would make agy store the
    // credential in a file instead of the Keyring that this Host and later agy runs read.
    const initial = await this.#startLoginAttempt(
      executable,
      ANTIGRAVITY_LOGIN_ARGS,
      this.#environment,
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
      // Older CLIs only have `agy acp --login`, which prints the URL in an SSH session.
      await this.#startLoginAttempt(
        executable,
        ANTIGRAVITY_LEGACY_LOGIN_ARGS,
        { ...this.#environment, SSH_CLIENT: this.#environment.SSH_CLIENT || "1" },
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
    isolatedTempHome?: string,
  ): Promise<PendingAntigravityLogin> {
    let child: ChildProcess;
    try {
      child = this.#spawnLoginProcess(executable, args, {
        env: loginEnv,
        detached: this.#storage.platform !== "win32",
      });
    } catch (error) {
      if (isolatedTempHome) {
        await rm(isolatedTempHome, { recursive: true, force: true }).catch(() => undefined);
      }
      throw error;
    }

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
      ...(isolatedTempHome ? { isolatedTempHome } : {}),
      state: "starting",
      stdoutTail: "",
      stderrTail: "",
      submitted: false,
      cancelled: false,
      timedOut: false,
      timeoutTimer: null,
      restorePromise: null,
      cleanupPromise: null,
      urlResolvers: [],
      completionPromise,
    };
    this.#activeLogin = login;

    const inspectChunk = (chunk: string): void => {
      if (login.verificationUri || login.cancelled || login.timedOut) return;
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

    const clearLoginTimeout = (): void => {
      if (login.timeoutTimer) {
        clearTimeout(login.timeoutTimer);
        login.timeoutTimer = null;
      }
    };

    const finalize = async (exitCode: number | null, spawnError?: Error): Promise<void> => {
      clearLoginTimeout();
      try {
        if (login.cancelled || login.timedOut) {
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
        await this.#cleanupIsolatedHome(login);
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
      login.timedOut = true;
      clearLoginTimeout();
      void (async () => {
        try {
          await killProcessTree(child, this.#storage.platform, this.#killGraceMs);
          await this.#restoreLiveBackup(login);
          await this.#cleanupIsolatedHome(login);
        } finally {
          login.state = "failed";
          login.error = "Antigravity login timed out";
          for (const resolve of login.urlResolvers.splice(0)) {
            resolve();
          }
          resolveCompletion();
        }
      })();
    }, this.#loginTimeoutMs);
    login.timeoutTimer.unref?.();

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
    const fresh = login.isolatedTempHome
      ? await this.#storage.readIsolatedHomeCredential(login.isolatedTempHome)
      : await this.#storage.readLiveCredential();
    if (!fresh) {
      throw new Error(
        login.isolatedTempHome
          ? "Antigravity isolated login exited with code 0, but no credential file was written; upgrade agy >= 1.5.28 or try signing in again."
          : "Antigravity login exited with code 0, but no credentials were found in Keyring",
      );
    }
    const email = extractAntigravityEmail(fresh);
    const nowIso = this.#now().toISOString();

    let addedStandbySlotId: string | null = null;
    let activeChanged = false;
    await this.#slotStore.withLock(async () => {
      const index = await this.#slotStore.readIndex();
      const existing = email
        ? index.slots.find((slot) => slot.email?.toLowerCase() === email.toLowerCase())
        : undefined;
      const slotId = existing?.id ?? deriveAntigravitySlotId(fresh);
      await this.#storage.saveSlotPayload(this.#slotStore, slotId, fresh);

      const existingSlot = existing;
      const metadata: AuthSlotMetadata = {
        ...(existingSlot ?? {}),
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

      if (login.isolatedTempHome) {
        const currentActiveId = index.activeSlotId ?? login.previousActiveSlotId;
        if (currentActiveId) {
          index.activeSlotId = currentActiveId;
          if (currentActiveId !== slotId) {
            addedStandbySlotId = slotId;
          }
        } else {
          await this.#storage.writeLiveCredential(fresh);
          index.activeSlotId = slotId;
          activeChanged = true;
        }
      } else {
        const keptPreviousActive =
          Boolean(login.addAsNewSlot) &&
          Boolean(login.backupLivePayload) &&
          Boolean(login.previousActiveSlotId) &&
          login.previousActiveSlotId !== slotId;

        if (keptPreviousActive && login.backupLivePayload && login.previousActiveSlotId) {
          await this.#storage.writeLiveCredential(login.backupLivePayload);
          index.activeSlotId = login.previousActiveSlotId;
          addedStandbySlotId = slotId;
        } else {
          index.activeSlotId = slotId;
          activeChanged = true;
        }
      }
      await this.#slotStore.writeIndex(index);
    });

    // Capture an initial structured quota snapshot for newly added standby slots asynchronously
    // so the OAuth login completes immediately after persisting credentials.
    if (addedStandbySlotId) {
      this.#scheduleStandbyQuotaInspection(addedStandbySlotId, fresh);
    }

    if (activeChanged) {
      this.#onAuthChanged();
    }
  }

  #restoreLiveBackup(login: PendingAntigravityLogin): Promise<void> {
    if (login.isolatedTempHome) {
      return Promise.resolve();
    }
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

  #cleanupIsolatedHome(login: PendingAntigravityLogin): Promise<void> {
    if (!login.isolatedTempHome) {
      return Promise.resolve();
    }
    if (!login.cleanupPromise) {
      const dir = login.isolatedTempHome;
      login.cleanupPromise = rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
    return login.cleanupPromise;
  }

  async #cancelPendingLogin(login: PendingAntigravityLogin): Promise<void> {
    login.cancelled = true;
    if (login.timeoutTimer) {
      clearTimeout(login.timeoutTimer);
      login.timeoutTimer = null;
    }
    await killProcessTree(login.child, this.#storage.platform, this.#killGraceMs);
    if (login.state !== "succeeded") {
      await this.#restoreLiveBackup(login);
    }
    await this.#cleanupIsolatedHome(login);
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
    if (active.submitted || (active.state !== "waiting" && active.state !== "starting")) {
      throw new Error("The active Antigravity login is no longer accepting input");
    }
    const stdin = active.child.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded || !stdin.writable) {
      throw new Error("Antigravity login process stdin is no longer writable");
    }
    const line = input.replace(/[\r\n]+/gu, "").trim();
    if (!line) {
      throw new Error("Authorization code or callback URL cannot be empty");
    }

    await new Promise<void>((resolve, reject) => {
      stdin.write(`${line}\n`, "utf8", (error) => (error ? reject(error) : resolve()));
    });
    active.submitted = true;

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

  async #handleLogout(accountId?: string, force = false): Promise<HarnessAuthStatus> {
    if (this.#activeLogin) {
      await this.#cancelPendingLogin(this.#activeLogin);
      this.#activeLogin = null;
    }
    await this.#syncLiveKeyringIntoIndex();

    const mutatedLive = await this.#slotStore.withLock(async () => {
      const index = await this.#slotStore.readIndex();
      if (accountId && accountId !== index.activeSlotId) {
        const exists = index.slots.some((slot) => slot.id === accountId);
        if (!exists) {
          throw new Error(`Antigravity account slot '${accountId}' does not exist`);
        }
        await this.#storage.deleteSlotPayloadUnlocked(this.#slotStore, accountId);
        index.slots = index.slots.filter((slot) => slot.id !== accountId);
        await this.#slotStore.writeIndex(index);
        return false;
      }

      this.#assertNoEnvOverrides();
      await this.#assertSafeToMutateKeyring({ force });

      await this.#storage.deleteLiveCredential();
      if (index.activeSlotId) {
        await this.#storage.deleteSlotPayloadUnlocked(this.#slotStore, index.activeSlotId);
        index.slots = index.slots.filter((slot) => slot.id !== index.activeSlotId);
      }
      delete index.activeSlotId;
      await this.#slotStore.writeIndex(index);
      return true;
    });

    if (mutatedLive) {
      this.#onAuthChanged();
    }
    return this.#handleStatus();
  }
}
