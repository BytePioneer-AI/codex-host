import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";

import {
  createAuthSlotStore,
  sanitizeDiagnosticTail,
  type AuthSlotMetadata,
  type AuthSlotStore,
  type HarnessAuthCapability,
  type HarnessAuthParams,
  type HarnessAuthStatus,
} from "@codexhost/harness-adapter";
import {
  harnessAuthStatusSchema,
  harnessIdSchema,
  type HarnessAuthAccount,
  type HarnessAuthActiveLogin,
  type HarnessAuthMethod,
} from "@codexhost/shared-contracts";

import { QODER_RUNTIMES, type QoderVariant } from "./qoder-runtime.js";

export const QODER_PAT_METHOD_ID = "qoder-pat";
export const QODER_CN_PAT_METHOD_ID = "qoder-cn-pat";
export const QODER_OAUTH_METHOD_ID = "qoder-oauth";

const execFileAsync = promisify(execFile);

const NATIVE_OAUTH_SLOT_ID = "native-oauth";
const INITIAL_URL_WAIT_MS = 1_500;
const LOGIN_TIMEOUT_MS = 10 * 60_000;
const LOGOUT_TIMEOUT_MS = 10_000;
const KILL_GRACE_MS = 1_500;
const MAX_LABEL_LENGTH = 320;
const ANSI_ESCAPE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu;
const URL_PATTERN = /https?:\/\/[^\s"'<>)\]]+/giu;

interface QoderPatPayload {
  token: string;
}

export interface QoderLoginProcess {
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  once(event: "error", listener: (error: Error) => void): this;
}

export type QoderSpawnLogin = (
  executable: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv },
) => QoderLoginProcess;

export type QoderRunLogout = (
  executable: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv },
) => Promise<void>;

interface ActiveOAuthLogin {
  readonly loginId: string;
  readonly methodId: string;
  readonly child: QoderLoginProcess;
  state: HarnessAuthActiveLogin["state"];
  verificationUri?: string;
  error?: string;
  cancelled: boolean;
  timedOut: boolean;
  exited: boolean;
  readonly urlReady: Promise<void>;
  resolveUrlReady: () => void;
  readonly finished: Promise<void>;
  ttlTimer?: ReturnType<typeof setTimeout> | undefined;
  killTimer?: ReturnType<typeof setTimeout> | undefined;
}

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE, "");
}

function extractHttpUrl(text: string): string | undefined {
  const cleaned = stripAnsi(text);
  for (const match of cleaned.matchAll(URL_PATTERN)) {
    const candidate = match[0].replace(/[.,;:!?]+$/u, "");
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed.href;
      }
    } catch {
      // Continue scanning for a valid URL.
    }
  }
  return undefined;
}

function validateSecret(raw: string | undefined, label: string): string {
  const value = raw?.trim() ?? "";
  if (!value) throw new Error(`${label} is required`);
  if (/[\r\n\0]/u.test(value)) throw new Error(`${label} contains invalid control characters`);
  return value;
}

function sanitizeLoginError(raw: string, fallback: string): string {
  const cleaned = sanitizeDiagnosticTail(stripAnsi(raw))
    .replace(/\b(?:Bearer|Token)\s+[A-Za-z0-9._~+/=-]{8,}/giu, "[redacted]")
    .replace(/\b(?:QODER(?:CN)?_PERSONAL_ACCESS_TOKEN)\s*=\s*\S+/giu, "[redacted]")
    .replace(/([?&](?:code|access_token|refresh_token|id_token|token)=)[^&\s]+/giu, "$1[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu, "[redacted]")
    .trim();
  return cleaned ? cleaned.slice(0, 512) : fallback;
}

function slotToAccount(
  slot: AuthSlotMetadata,
  activeSlotId: string | undefined,
): HarnessAuthAccount {
  const active = slot.id === activeSlotId;
  return {
    id: slot.id,
    label: slot.label.slice(0, MAX_LABEL_LENGTH),
    ...(slot.email ? { email: slot.email } : {}),
    ...(slot.plan ? { plan: slot.plan } : {}),
    ...(slot.provider ? { provider: slot.provider } : {}),
    authKind: slot.authKind,
    active,
    removable: true,
    switchable: !active,
    ...(slot.cachedQuotaSummary ? { cachedQuotaSummary: slot.cachedQuotaSummary } : {}),
    updatedAt: slot.updatedAt,
  };
}

function qoderAuthMethods(variant: QoderVariant): HarnessAuthMethod[] {
  const cn = variant === "cn";
  const runtime = QODER_RUNTIMES[variant];
  return [
    {
      id: cn ? QODER_CN_PAT_METHOD_ID : QODER_PAT_METHOD_ID,
      label: cn ? "Qoder CN Personal Access Token" : "Qoder Personal Access Token",
      description: cn
        ? `使用 ${runtime.accessTokenEnvironmentVariable} 登录，支持多槽位即时切换`
        : `Sign in with ${runtime.accessTokenEnvironmentVariable} and switch slots instantly`,
      primitive: "secret-form",
      supportsAddSlot: true,
      remoteSupported: true,
      fields: [
        {
          id: "token",
          label: "Personal Access Token",
          type: "secret",
          required: true,
          placeholder: runtime.accessTokenEnvironmentVariable,
        },
        {
          id: "label",
          label: "账号标签（可选）",
          type: "text",
          required: false,
          placeholder: cn ? "例如：工作 Qoder CN" : "e.g. Work Qoder",
        },
      ],
    },
    {
      id: QODER_OAUTH_METHOD_ID,
      label: cn ? "Qoder CN 浏览器 OAuth 登录" : "Qoder Browser OAuth",
      description: cn
        ? "调用 qoderclicn login 生成授权链接并在浏览器完成登录"
        : "Launch qodercli login to authorize in your browser",
      primitive: "browser-oauth",
      supportsAddSlot: false,
      remoteSupported: false,
    },
  ];
}

export interface QoderAuthOptions {
  readonly variant: QoderVariant;
  readonly authSlotsDir?: string;
  readonly environment: Record<string, string | undefined>;
  readonly resolveExecutable: () => string;
  readonly spawnLogin?: QoderSpawnLogin;
  readonly runLogout?: QoderRunLogout;
  readonly onAuthChanged?: () => void;
  readonly now?: () => Date;
  readonly loginTimeoutMs?: number;
  readonly killGraceMs?: number;
}

export interface QoderAuthController extends HarnessAuthCapability {
  resolveEnvironment(
    baseEnvironment: Record<string, string | undefined>,
    overrideEnvironment?: Record<string, string | undefined>,
  ): Promise<Record<string, string | undefined>>;
}

export function resolveQoderCommandInvocation(
  executable: string,
  args: string[],
): { command: string; args: string[] } {
  // Windows npm shims resolve to the CLI's JavaScript entrypoint, which requires node.
  if (/\.[cm]?js$/iu.test(executable)) {
    return { command: process.execPath, args: [executable, ...args] };
  }
  return { command: executable, args };
}

function defaultSpawnLogin(
  executable: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv },
): ChildProcess {
  const invocation = resolveQoderCommandInvocation(executable, args);
  return spawn(invocation.command, invocation.args, {
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
  });
}

async function defaultRunLogout(
  executable: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv },
): Promise<void> {
  const invocation = resolveQoderCommandInvocation(executable, args);
  await execFileAsync(invocation.command, invocation.args, {
    env: options.env,
    timeout: LOGOUT_TIMEOUT_MS,
    maxBuffer: 256 * 1024,
    windowsHide: true,
  });
}

export function createQoderAuth(options: QoderAuthOptions): QoderAuthController {
  const runtime = QODER_RUNTIMES[options.variant];
  const harnessId = harnessIdSchema.parse(runtime.harnessId);
  const patMethodId = options.variant === "cn" ? QODER_CN_PAT_METHOD_ID : QODER_PAT_METHOD_ID;
  const displayName = options.variant === "cn" ? "Qoder CN" : "Qoder";
  const now = options.now ?? (() => new Date());
  const spawnLogin = options.spawnLogin ?? defaultSpawnLogin;
  const runLogout = options.runLogout ?? defaultRunLogout;
  const loginTimeoutMs = options.loginTimeoutMs ?? LOGIN_TIMEOUT_MS;
  const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
  const methods = qoderAuthMethods(options.variant);

  const store: AuthSlotStore | undefined = options.authSlotsDir
    ? createAuthSlotStore({
        harnessId,
        authSlotsDir: options.authSlotsDir,
        now,
      })
    : undefined;

  let activeLogin: ActiveOAuthLogin | undefined;
  const runningLogins = new Set<ActiveOAuthLogin>();

  const requireStore = (): AuthSlotStore => {
    if (!store) {
      throw new Error(`${displayName} auth slot storage directory is not configured`);
    }
    return store;
  };

  const toActiveLoginSnapshot = (
    login: ActiveOAuthLogin | undefined,
  ): HarnessAuthActiveLogin | undefined => {
    if (!login) return undefined;
    return {
      loginId: login.loginId,
      methodId: login.methodId,
      primitive: "browser-oauth",
      state: login.state,
      ...(login.verificationUri ? { verificationUri: login.verificationUri } : {}),
      instructions:
        options.variant === "cn"
          ? "请在浏览器打开授权链接完成 Qoder CN 登录"
          : "Open the authorization URL in your browser to complete Qoder sign-in",
      ...(login.error ? { error: login.error } : {}),
    };
  };

  const buildStatus = async (
    loginSnapshot: HarnessAuthActiveLogin | undefined = toActiveLoginSnapshot(activeLogin),
  ): Promise<HarnessAuthStatus> => {
    const index = store ? await store.readIndex() : { schemaVersion: 1 as const, slots: [] };
    const activeSlot = index.activeSlotId
      ? index.slots.find((slot) => slot.id === index.activeSlotId)
      : undefined;
    const accounts: HarnessAuthAccount[] = index.slots.map((slot) =>
      slotToAccount(slot, activeSlot?.id),
    );
    if (activeSlot) {
      return harnessAuthStatusSchema.parse({
        harnessId,
        mode: "single-slot",
        authenticated: true,
        activeAccountId: activeSlot.id,
        accounts,
        methods,
        ...(loginSnapshot ? { activeLogin: loginSnapshot } : {}),
      });
    }
    const ambientToken = options.environment[runtime.accessTokenEnvironmentVariable]?.trim();
    if (ambientToken) {
      const envAccount: HarnessAuthAccount = {
        id: "env",
        label: `${displayName} PAT (Environment)`,
        provider: displayName,
        authKind: "env",
        active: true,
        removable: false,
        switchable: false,
      };
      return harnessAuthStatusSchema.parse({
        harnessId,
        mode: "single-slot",
        authenticated: true,
        activeAccountId: envAccount.id,
        accounts: [envAccount, ...accounts],
        methods,
        ...(loginSnapshot ? { activeLogin: loginSnapshot } : {}),
      });
    }
    return harnessAuthStatusSchema.parse({
      harnessId,
      mode: "single-slot",
      authenticated: false,
      accounts,
      methods,
      ...(loginSnapshot ? { activeLogin: loginSnapshot } : {}),
    });
  };

  const terminateLogin = async (target: ActiveOAuthLogin): Promise<void> => {
    target.cancelled = true;
    if (target.ttlTimer) {
      clearTimeout(target.ttlTimer);
      target.ttlTimer = undefined;
    }
    if (target.killTimer) {
      clearTimeout(target.killTimer);
      target.killTimer = undefined;
    }
    if (activeLogin === target) {
      activeLogin = undefined;
    }
    if (!target.exited) {
      try {
        target.child.kill("SIGTERM");
      } catch {
        // Process may already have exited.
      }
      let escalateTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          target.finished,
          new Promise<void>((resolve) => {
            escalateTimer = setTimeout(() => {
              if (!target.exited) {
                try {
                  target.child.kill("SIGKILL");
                } catch {
                  // Ignore already exited.
                }
              }
              resolve();
            }, killGraceMs);
            escalateTimer.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(escalateTimer);
      }
    }
    target.resolveUrlReady();
  };

  const cancelRunningLogin = async (expectedLoginId?: string): Promise<void> => {
    if (expectedLoginId) {
      const target =
        activeLogin?.loginId === expectedLoginId
          ? activeLogin
          : [...runningLogins].find((entry) => entry.loginId === expectedLoginId);
      if (target) {
        await terminateLogin(target);
      }
      return;
    }
    const targets = new Set<ActiveOAuthLogin>(runningLogins);
    if (activeLogin) targets.add(activeLogin);
    await Promise.all([...targets].map((target) => terminateLogin(target)));
  };

  const resolveEnvironment = async (
    baseEnvironment: Record<string, string | undefined>,
    overrideEnvironment?: Record<string, string | undefined>,
  ): Promise<Record<string, string | undefined>> => {
    const base = overrideEnvironment
      ? { ...baseEnvironment, ...overrideEnvironment }
      : { ...baseEnvironment };
    if (!store) return base;
    const index = await store.readIndex();
    const activeSlot = index.activeSlotId
      ? index.slots.find((slot) => slot.id === index.activeSlotId)
      : undefined;
    if (!activeSlot) return base;
    // Explicit per-session token overrides take precedence if provided.
    if (overrideEnvironment?.[runtime.accessTokenEnvironmentVariable]?.trim()) {
      return base;
    }
    if (activeSlot.authKind === "oauth") {
      base[runtime.accessTokenEnvironmentVariable] = undefined;
      return base;
    }
    const payload = await store.readSlotJson<QoderPatPayload>(activeSlot.id);
    if (payload.token) {
      base[runtime.accessTokenEnvironmentVariable] = payload.token;
    }
    return base;
  };

  const startOAuthLogin = async (): Promise<HarnessAuthStatus> => {
    await cancelRunningLogin();
    const executable = options.resolveExecutable();
    const loginEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...options.environment,
      NO_BROWSER: "1",
    };
    delete loginEnv[runtime.accessTokenEnvironmentVariable];

    const child = spawnLogin(executable, ["login"], { env: loginEnv });
    const loginId = `login-${randomUUID().slice(0, 12)}`;
    let resolveUrlReady = (): void => undefined;
    const urlReady = new Promise<void>((resolve) => {
      resolveUrlReady = resolve;
    });

    let stderrTail = "";
    let stdoutTail = "";

    const recordOAuthSuccess = async (): Promise<void> => {
      if (store) {
        await store.upsertSlot(
          {
            id: NATIVE_OAUTH_SLOT_ID,
            label: `${displayName} OAuth`,
            provider: displayName,
            authKind: "oauth",
            updatedAt: now().toISOString(),
          },
          { setActive: true },
        );
      }
      options.onAuthChanged?.();
    };

    let resolveFinished = (): void => undefined;
    const finished = new Promise<void>((resolve) => {
      resolveFinished = resolve;
    });

    const login: ActiveOAuthLogin = {
      loginId,
      methodId: QODER_OAUTH_METHOD_ID,
      child,
      state: "starting",
      cancelled: false,
      timedOut: false,
      exited: false,
      urlReady,
      resolveUrlReady,
      finished,
    };
    runningLogins.add(login);
    login.ttlTimer = setTimeout(() => {
      if (activeLogin === login && !login.cancelled && !login.exited && !login.timedOut) {
        login.timedOut = true;
        login.state = "failed";
        login.error = `${displayName} OAuth login timed out`;
        try {
          login.child.kill("SIGTERM");
        } catch {
          // Ignore already exited.
        }
        login.killTimer = setTimeout(() => {
          if (!login.exited) {
            try {
              login.child.kill("SIGKILL");
            } catch {
              // Ignore already exited.
            }
          }
        }, killGraceMs);
        login.killTimer.unref?.();
        login.resolveUrlReady();
      }
    }, loginTimeoutMs);
    login.ttlTimer.unref?.();
    activeLogin = login;

    const inspectOutput = (chunk: string, isStderr: boolean): void => {
      if (isStderr) stderrTail = (stderrTail + chunk).slice(-4096);
      else stdoutTail = (stdoutTail + chunk).slice(-4096);
      if (!login.verificationUri) {
        const url = extractHttpUrl(chunk) ?? extractHttpUrl(isStderr ? stderrTail : stdoutTail);
        if (url) {
          login.verificationUri = url;
          if (login.state === "starting") login.state = "waiting";
          login.resolveUrlReady();
        }
      }
    };

    child.stdout?.on("data", (chunk: Buffer | string) => inspectOutput(String(chunk), false));
    child.stderr?.on("data", (chunk: Buffer | string) => inspectOutput(String(chunk), true));

    const cleanupTimers = (): void => {
      if (login.ttlTimer) {
        clearTimeout(login.ttlTimer);
        login.ttlTimer = undefined;
      }
      if (login.killTimer) {
        clearTimeout(login.killTimer);
        login.killTimer = undefined;
      }
      runningLogins.delete(login);
    };

    child.once("error", (error) => {
      login.exited = true;
      cleanupTimers();
      if (
        login.cancelled ||
        login.timedOut ||
        login.state === "succeeded" ||
        login.state === "failed"
      ) {
        login.resolveUrlReady();
        resolveFinished();
        return;
      }
      login.state = "failed";
      login.error = sanitizeLoginError(error.message, `${displayName} OAuth login failed to start`);
      login.resolveUrlReady();
      resolveFinished();
    });

    child.once("exit", (code, signal) => {
      login.exited = true;
      cleanupTimers();
      if (
        login.cancelled ||
        login.timedOut ||
        login.state === "succeeded" ||
        login.state === "failed"
      ) {
        login.resolveUrlReady();
        resolveFinished();
        return;
      }
      if (code === 0) {
        void recordOAuthSuccess()
          .then(() => {
            if (!login.cancelled && !login.timedOut) login.state = "succeeded";
          })
          .catch((err: unknown) => {
            if (!login.cancelled && !login.timedOut) {
              login.state = "failed";
              login.error = sanitizeLoginError(
                err instanceof Error ? err.message : String(err),
                `${displayName} OAuth login completed, but saving slot metadata failed`,
              );
            }
          })
          .finally(() => {
            login.resolveUrlReady();
            resolveFinished();
          });
        return;
      }
      login.state = "failed";
      login.error = sanitizeLoginError(
        stderrTail || stdoutTail,
        `${displayName} OAuth login exited (${code ?? signal ?? "unknown"})`,
      );
      login.resolveUrlReady();
      resolveFinished();
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        urlReady,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, INITIAL_URL_WAIT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }

    const snapshot = toActiveLoginSnapshot(login);
    if ((login.state === "succeeded" || login.state === "failed") && activeLogin === login) {
      activeLogin = undefined;
    }
    return buildStatus(snapshot);
  };

  const handle = async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
    if (params.action === "status") {
      return buildStatus();
    }
    if (params.action === "loginStatus") {
      const current = activeLogin;
      if (current && current.loginId === params.loginId) {
        const snapshot = toActiveLoginSnapshot(current);
        if (current.state === "succeeded" || current.state === "failed") {
          activeLogin = undefined;
        }
        return buildStatus(snapshot);
      }
      return buildStatus(undefined);
    }
    if (params.action === "loginCancel") {
      await cancelRunningLogin(params.loginId);
      return buildStatus(undefined);
    }
    if (params.action === "loginSubmit") {
      throw new Error(`${displayName} login does not accept manual callback submissions`);
    }
    if (params.action === "loginStart") {
      if (params.methodId === QODER_OAUTH_METHOD_ID) {
        return startOAuthLogin();
      }
      if (params.methodId !== patMethodId) {
        throw new Error(`Unsupported ${displayName} auth method: '${params.methodId}'`);
      }
      await cancelRunningLogin();
      const activeStore = requireStore();
      const token = validateSecret(
        params.secrets?.token ?? params.secrets?.pat ?? params.secrets?.apiKey,
        "Personal Access Token",
      );
      const customLabel = params.options?.label?.trim().slice(0, MAX_LABEL_LENGTH);

      await activeStore.withLock(async () => {
        const index = await activeStore.readIndex();
        const activeEntry = index.activeSlotId
          ? index.slots.find((slot) => slot.id === index.activeSlotId)
          : undefined;
        const reuseActive = !params.addAsNewSlot && activeEntry && activeEntry.authKind === "pat";
        const slotId = reuseActive ? activeEntry.id : `slot-${randomUUID().slice(0, 12)}`;
        const label = (
          customLabel ||
          (reuseActive ? activeEntry.label : undefined) ||
          `${displayName} PAT`
        ).slice(0, MAX_LABEL_LENGTH);
        await activeStore.writeSlotJson(slotId, { token } satisfies QoderPatPayload);
        const slotMeta: AuthSlotMetadata = {
          id: slotId,
          label,
          provider: displayName,
          authKind: "pat",
          updatedAt: now().toISOString(),
        };
        const nextSlots = [...index.slots];
        const position = nextSlots.findIndex((entry) => entry.id === slotId);
        if (position >= 0) nextSlots[position] = slotMeta;
        else nextSlots.push(slotMeta);
        await activeStore.writeIndex({
          schemaVersion: 1,
          activeSlotId: slotId,
          slots: nextSlots,
        });
      });
      options.onAuthChanged?.();
      return buildStatus(undefined);
    }
    if (params.action === "switchAccount") {
      await cancelRunningLogin();
      const activeStore = requireStore();
      await activeStore.setActiveSlot(params.accountId);
      options.onAuthChanged?.();
      return buildStatus(undefined);
    }
    if (params.action === "logout") {
      await cancelRunningLogin();
      const activeStore = requireStore();
      const index = await activeStore.readIndex();
      const targetId = params.accountId ?? index.activeSlotId;
      const targetSlot = targetId ? index.slots.find((slot) => slot.id === targetId) : undefined;
      const shouldClearNativeOAuth =
        targetSlot?.authKind === "oauth" || (!params.accountId && !index.activeSlotId);
      if (shouldClearNativeOAuth) {
        const executable = options.resolveExecutable();
        const logoutEnv: NodeJS.ProcessEnv = {
          ...process.env,
          ...options.environment,
        };
        delete logoutEnv[runtime.accessTokenEnvironmentVariable];
        try {
          await runLogout(executable, ["logout"], { env: logoutEnv });
        } catch (error) {
          throw new Error(
            sanitizeLoginError(
              error instanceof Error ? error.message : String(error),
              `Failed to clear native ${displayName} OAuth credentials`,
            ),
          );
        }
      }
      if (targetSlot) {
        await activeStore.deleteSlot(targetSlot.id);
      } else if (!params.accountId && index.activeSlotId) {
        await activeStore.setActiveSlot(undefined);
      }
      options.onAuthChanged?.();
      return buildStatus(undefined);
    }
    return buildStatus();
  };

  return {
    handle,
    resolveEnvironment,
    dispose: () => cancelRunningLogin(),
  };
}
