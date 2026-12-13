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
  type HarnessAuthAccount,
  type HarnessAuthActiveLogin,
  type HarnessAuthMethod,
} from "@codexhost/shared-contracts";

import type { Invocation } from "./installation.js";
import { HARNESS_ID } from "./native.js";

export const MINIMAX_API_KEY_METHOD_ID = "minimax-api-key";
export const MINIMAX_OAUTH_METHOD_ID = "minimax-oauth";

export type MiniMaxRegion = "cn" | "global";

const execFileAsync = promisify(execFile);

const INITIAL_URL_WAIT_MS = 1_500;
const LOGIN_TIMEOUT_MS = 10 * 60_000;
const LOGOUT_TIMEOUT_MS = 10_000;
const KILL_GRACE_MS = 1_500;
const ANSI_ESCAPE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu;
const URL_PATTERN = /https?:\/\/[^\s"'<>)\]]+/giu;

interface MiniMaxApiKeyPayload {
  apiKey: string;
  region: MiniMaxRegion;
}

export interface MiniMaxLoginProcess {
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  once(event: "error", listener: (error: Error) => void): this;
}

export type MiniMaxSpawnLogin = (
  invocation: Invocation,
  args: string[],
  options: { env: NodeJS.ProcessEnv },
) => MiniMaxLoginProcess;

export type MiniMaxRunLogout = (
  invocation: Invocation,
  args: string[],
  options: { env: NodeJS.ProcessEnv },
) => Promise<void>;

interface ActiveMiniMaxLogin {
  readonly loginId: string;
  readonly methodId: string;
  readonly region: MiniMaxRegion;
  readonly child: MiniMaxLoginProcess;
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

const REGION_OPTIONS = [
  { value: "cn", label: "中国区 (CN / api.minimaxi.com)" },
  { value: "global", label: "国际区 (Global / api.minimax.io)" },
] as const;

const MINIMAX_AUTH_METHODS: readonly HarnessAuthMethod[] = [
  {
    id: MINIMAX_API_KEY_METHOD_ID,
    label: "MiniMax API Key",
    description:
      "配置 MiniMax API Key 与区域（CN / Global），通过子进程环境变量安全注入并支持多槽位切换",
    primitive: "secret-form",
    supportsAddSlot: true,
    remoteSupported: true,
    fields: [
      {
        id: "region",
        label: "服务区域",
        type: "select",
        required: true,
        defaultValue: "cn",
        options: [...REGION_OPTIONS],
      },
      {
        id: "apiKey",
        label: "API Key",
        type: "secret",
        required: true,
        placeholder: "MCODE_PROVIDER_API_KEY / MINIMAX_API_KEY",
      },
      {
        id: "label",
        label: "账号标签（可选）",
        type: "text",
        required: false,
        placeholder: "例如：工作 MiniMax CN",
      },
    ],
  },
  {
    id: MINIMAX_OAUTH_METHOD_ID,
    label: "MiniMax 浏览器 OAuth 登录",
    description: "调用 mcode login --region <region> 生成授权链接并在浏览器完成登录",
    primitive: "browser-oauth",
    supportsAddSlot: false,
    remoteSupported: false,
    fields: [
      {
        id: "region",
        label: "服务区域",
        type: "select",
        required: false,
        defaultValue: "cn",
        options: [...REGION_OPTIONS],
      },
    ],
  },
];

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
      // Keep scanning.
    }
  }
  return undefined;
}

function parseRegion(raw: string | undefined): MiniMaxRegion {
  const normalized = (raw?.trim() || "cn").toLowerCase();
  if (normalized === "cn" || normalized === "global") return normalized;
  throw new Error(`Unsupported MiniMax region: '${raw}' (expected 'cn' or 'global')`);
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
    .replace(/\b(?:MCODE_PROVIDER_API_KEY|MINIMAX_API_KEY)\s*=\s*\S+/giu, "[redacted]")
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
    label: slot.label,
    ...(slot.email ? { email: slot.email } : {}),
    ...(slot.plan ? { plan: slot.plan } : {}),
    ...(slot.provider ? { provider: slot.provider } : {}),
    authKind: slot.authKind,
    active,
    removable: true,
    // Native mcode OAuth credentials are not captured into per-slot snapshots, so only API-key slots are switchable.
    switchable: !active && slot.authKind !== "oauth",
    ...(slot.cachedQuotaSummary ? { cachedQuotaSummary: slot.cachedQuotaSummary } : {}),
    updatedAt: slot.updatedAt,
  };
}

function defaultSpawnLogin(
  invocation: Invocation,
  args: string[],
  options: { env: NodeJS.ProcessEnv },
): ChildProcess {
  return spawn(invocation.executable, [...invocation.args, ...args], {
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
  });
}

async function defaultRunLogout(
  invocation: Invocation,
  args: string[],
  options: { env: NodeJS.ProcessEnv },
): Promise<void> {
  await execFileAsync(invocation.executable, [...invocation.args, ...args], {
    env: options.env,
    timeout: LOGOUT_TIMEOUT_MS,
    maxBuffer: 256 * 1024,
    windowsHide: true,
  });
}

export interface MiniMaxAuthOptions {
  readonly authSlotsDir?: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly resolveInvocation: () => Invocation;
  readonly spawnLogin?: MiniMaxSpawnLogin;
  readonly runLogout?: MiniMaxRunLogout;
  readonly onAuthChanged?: () => void;
  readonly now?: () => Date;
  readonly loginTimeoutMs?: number;
  readonly killGraceMs?: number;
}

export interface MiniMaxAuthController extends HarnessAuthCapability {
  resolveEnvironment(
    baseEnvironment: NodeJS.ProcessEnv,
    overrideEnvironment?: Record<string, string | undefined>,
  ): Promise<NodeJS.ProcessEnv>;
}

export function createMiniMaxAuth(options: MiniMaxAuthOptions): MiniMaxAuthController {
  const now = options.now ?? (() => new Date());
  const spawnLogin = options.spawnLogin ?? defaultSpawnLogin;
  const runLogout = options.runLogout ?? defaultRunLogout;
  const loginTimeoutMs = options.loginTimeoutMs ?? LOGIN_TIMEOUT_MS;
  const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
  const store: AuthSlotStore | undefined = options.authSlotsDir
    ? createAuthSlotStore({
        harnessId: HARNESS_ID,
        authSlotsDir: options.authSlotsDir,
        now,
      })
    : undefined;

  let activeLogin: ActiveMiniMaxLogin | undefined;
  const runningLogins = new Set<ActiveMiniMaxLogin>();

  const requireStore = (): AuthSlotStore => {
    if (!store) {
      throw new Error("MiniMax Code auth slot storage directory is not configured");
    }
    return store;
  };

  const toActiveLoginSnapshot = (
    login: ActiveMiniMaxLogin | undefined,
  ): HarnessAuthActiveLogin | undefined => {
    if (!login) return undefined;
    return {
      loginId: login.loginId,
      methodId: login.methodId,
      primitive: "browser-oauth",
      state: login.state,
      ...(login.verificationUri ? { verificationUri: login.verificationUri } : {}),
      instructions:
        login.region === "cn"
          ? "请在浏览器中打开授权链接完成 MiniMax (CN) 登录"
          : "Open the authorization URL in your browser to complete MiniMax (Global) sign-in",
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
    const accounts = index.slots.map((slot) => slotToAccount(slot, activeSlot?.id));
    if (activeSlot) {
      return harnessAuthStatusSchema.parse({
        harnessId: HARNESS_ID,
        mode: "single-slot",
        authenticated: true,
        activeAccountId: activeSlot.id,
        accounts,
        methods: [...MINIMAX_AUTH_METHODS],
        ...(loginSnapshot ? { activeLogin: loginSnapshot } : {}),
      });
    }
    const ambientKey =
      options.environment.MCODE_PROVIDER_API_KEY?.trim() ||
      options.environment.MINIMAX_API_KEY?.trim();
    if (ambientKey) {
      const envAccount: HarnessAuthAccount = {
        id: "env",
        label: "MiniMax API Key (Environment)",
        provider: "MiniMax",
        authKind: "env",
        active: true,
        removable: false,
        switchable: false,
      };
      return harnessAuthStatusSchema.parse({
        harnessId: HARNESS_ID,
        mode: "single-slot",
        authenticated: true,
        activeAccountId: envAccount.id,
        accounts: [envAccount, ...accounts],
        methods: [...MINIMAX_AUTH_METHODS],
        ...(loginSnapshot ? { activeLogin: loginSnapshot } : {}),
      });
    }
    return harnessAuthStatusSchema.parse({
      harnessId: HARNESS_ID,
      mode: "single-slot",
      authenticated: false,
      accounts,
      methods: [...MINIMAX_AUTH_METHODS],
      ...(loginSnapshot ? { activeLogin: loginSnapshot } : {}),
    });
  };

  const terminateLogin = async (target: ActiveMiniMaxLogin): Promise<void> => {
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
        // Already exited.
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
    const targets = new Set<ActiveMiniMaxLogin>(runningLogins);
    if (activeLogin) targets.add(activeLogin);
    await Promise.all([...targets].map((target) => terminateLogin(target)));
  };

  const resolveEnvironment = async (
    baseEnvironment: NodeJS.ProcessEnv,
    overrideEnvironment?: Record<string, string | undefined>,
  ): Promise<NodeJS.ProcessEnv> => {
    const merged: NodeJS.ProcessEnv = overrideEnvironment
      ? { ...baseEnvironment, ...overrideEnvironment }
      : { ...baseEnvironment };
    if (!store) return merged;
    const index = await store.readIndex();
    const activeSlot = index.activeSlotId
      ? index.slots.find((slot) => slot.id === index.activeSlotId)
      : undefined;
    if (!activeSlot) return merged;
    if (
      overrideEnvironment?.MCODE_PROVIDER_API_KEY?.trim() ||
      overrideEnvironment?.MINIMAX_API_KEY?.trim()
    ) {
      return merged;
    }
    if (activeSlot.authKind === "oauth") {
      delete merged.MCODE_PROVIDER_API_KEY;
      delete merged.MINIMAX_API_KEY;
      const region = activeSlot.extra?.region;
      if (region) {
        merged.MCODE_REGION = region;
        merged.MINIMAX_REGION = region;
      }
      return merged;
    }
    const payload = await store.readSlotJson<MiniMaxApiKeyPayload>(activeSlot.id);
    if (payload.apiKey) {
      merged.MCODE_PROVIDER_API_KEY = payload.apiKey;
      merged.MINIMAX_API_KEY = payload.apiKey;
      merged.MCODE_REGION = payload.region;
      merged.MINIMAX_REGION = payload.region;
    }
    return merged;
  };

  const startOAuthLogin = async (region: MiniMaxRegion): Promise<HarnessAuthStatus> => {
    await cancelRunningLogin();
    const invocation = options.resolveInvocation();
    const loginEnv: NodeJS.ProcessEnv = {
      ...options.environment,
      NO_BROWSER: "1",
    };
    delete loginEnv.MCODE_PROVIDER_API_KEY;
    delete loginEnv.MINIMAX_API_KEY;

    const child = spawnLogin(invocation, ["login", "--region", region], { env: loginEnv });
    const loginId = `login-${randomUUID().slice(0, 12)}`;
    let resolveUrlReady = (): void => undefined;
    const urlReady = new Promise<void>((resolve) => {
      resolveUrlReady = resolve;
    });

    let stderrTail = "";
    let stdoutTail = "";

    let resolveFinished = (): void => undefined;
    const finished = new Promise<void>((resolve) => {
      resolveFinished = resolve;
    });

    const login: ActiveMiniMaxLogin = {
      loginId,
      methodId: MINIMAX_OAUTH_METHOD_ID,
      region,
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
        login.error = "MiniMax Code OAuth login timed out";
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
      login.error = sanitizeLoginError(error.message, "MiniMax Code OAuth login failed to start");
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
        const finish = store
          ? store.withLock(async () => {
              const index = await store.readIndex();
              const nextSlots = index.slots.filter((slot) => slot.authKind !== "oauth");
              nextSlots.push({
                id: `oauth-${region}`,
                label: region === "cn" ? "MiniMax OAuth (CN)" : "MiniMax OAuth (Global)",
                provider: region === "cn" ? "MiniMax CN" : "MiniMax Global",
                authKind: "oauth",
                extra: { region },
                updatedAt: now().toISOString(),
              });
              await store.writeIndex({
                schemaVersion: 1,
                activeSlotId: `oauth-${region}`,
                slots: nextSlots,
              });
            })
          : Promise.resolve();
        void finish
          .then(() => {
            options.onAuthChanged?.();
            if (!login.cancelled && !login.timedOut) login.state = "succeeded";
          })
          .catch((err: unknown) => {
            if (!login.cancelled && !login.timedOut) {
              login.state = "failed";
              login.error = sanitizeLoginError(
                err instanceof Error ? err.message : String(err),
                "MiniMax Code OAuth completed, but saving slot metadata failed",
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
        `MiniMax Code OAuth login exited (${code ?? signal ?? "unknown"})`,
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
      throw new Error("MiniMax Code login does not accept manual callback submissions");
    }
    if (params.action === "loginStart") {
      if (params.methodId === MINIMAX_OAUTH_METHOD_ID) {
        const region = parseRegion(params.options?.region);
        return startOAuthLogin(region);
      }
      if (params.methodId !== MINIMAX_API_KEY_METHOD_ID) {
        throw new Error(`Unsupported MiniMax Code auth method: '${params.methodId}'`);
      }
      await cancelRunningLogin();
      const activeStore = requireStore();
      const region = parseRegion(params.options?.region);
      const apiKey = validateSecret(params.secrets?.apiKey, "MiniMax API Key");
      const customLabel = params.options?.label?.trim();

      await activeStore.withLock(async () => {
        const index = await activeStore.readIndex();
        const activeEntry = index.activeSlotId
          ? index.slots.find((slot) => slot.id === index.activeSlotId)
          : undefined;
        const reuseActive =
          !params.addAsNewSlot && activeEntry && activeEntry.authKind === "api-key";
        const slotId = reuseActive ? activeEntry.id : `slot-${randomUUID().slice(0, 12)}`;
        const defaultLabel = region === "cn" ? "MiniMax API Key (CN)" : "MiniMax API Key (Global)";
        const label = customLabel || (reuseActive ? activeEntry.label : undefined) || defaultLabel;
        await activeStore.writeSlotJson(slotId, { apiKey, region } satisfies MiniMaxApiKeyPayload);
        const slotMeta: AuthSlotMetadata = {
          id: slotId,
          label,
          provider: region === "cn" ? "MiniMax CN" : "MiniMax Global",
          authKind: "api-key",
          extra: { region },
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
      const index = await activeStore.readIndex();
      const targetSlot = index.slots.find((slot) => slot.id === params.accountId);
      if (targetSlot?.authKind === "oauth") {
        throw new Error(
          "MiniMax Code OAuth credentials are managed natively by mcode and cannot be switched as saved slots; run MiniMax OAuth login instead",
        );
      }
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
        const invocation = options.resolveInvocation();
        const logoutEnv: NodeJS.ProcessEnv = { ...options.environment };
        delete logoutEnv.MCODE_PROVIDER_API_KEY;
        delete logoutEnv.MINIMAX_API_KEY;
        try {
          await runLogout(invocation, ["logout"], { env: logoutEnv });
        } catch (error) {
          throw new Error(
            sanitizeLoginError(
              error instanceof Error ? error.message : String(error),
              "Failed to clear native MiniMax Code OAuth credentials",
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
