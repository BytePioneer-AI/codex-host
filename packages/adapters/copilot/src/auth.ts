import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import {
  createAuthSlotStore,
  sanitizeDiagnosticTail,
  type AuthSlotIndex,
  type AuthSlotStore,
  type HarnessAuthCapability,
} from "@codexhost/harness-adapter";
import { withNodeRuntimeOnPath } from "@codexhost/harness-discovery";
import {
  harnessAuthStatusSchema,
  type HarnessAuthAccount,
  type HarnessAuthActiveLogin,
  type HarnessAuthMethod,
  type HarnessAuthParams,
  type HarnessAuthStatus,
} from "@codexhost/shared-contracts";

import { copilotEnvironment } from "./client.js";
import { resolveCopilotExecutable } from "./command.js";
import { copilotId } from "./refs.js";

const execFileAsync = promisify(execFile);

const ANSI_ESCAPE = /\u001b\[[0-9;?]*[a-zA-Z]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu;
const DEFAULT_HOST = "github.com";
const HOST_PATTERN =
  /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/u;
const DEVICE_URI_PATTERN = /https?:\/\/[^\s"'<>]+\/login\/device[^\s"'<>]*/iu;
const ANY_HTTPS_URL_PATTERN = /https:\/\/[^\s"'<>]+/iu;
const DEVICE_CODE_PATTERN = /\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/u;
const INITIAL_OUTPUT_WAIT_MS = 1_500;
const COMMAND_TIMEOUT_MS = 10_000;
const LOGIN_TIMEOUT_MS = 15 * 60_000;
const KILL_GRACE_MS = 2_000;
const CLI_ACCOUNT_PREFIX = "copilot:cli:";

export const COPILOT_AUTH_METHODS: readonly HarnessAuthMethod[] = [
  {
    id: "copilot-device",
    label: "GitHub Device Login",
    description: "Authenticate GitHub Copilot CLI via GitHub device authorization code.",
    primitive: "device-code",
    supportsAddSlot: false,
    remoteSupported: true,
    fields: [
      {
        id: "host",
        label: "GitHub Host (optional)",
        type: "text",
        placeholder: DEFAULT_HOST,
        defaultValue: DEFAULT_HOST,
        required: false,
      },
    ],
  },
  {
    id: "copilot-pat",
    label: "Fine-grained Personal Access Token",
    description:
      'Use a GitHub Fine-grained PAT (github_pat_...) with the "Copilot Requests" permission. Classic ghp_ tokens are not supported.',
    primitive: "secret-form",
    supportsAddSlot: true,
    remoteSupported: true,
    fields: [
      {
        id: "token",
        label: "Fine-grained PAT",
        type: "secret",
        placeholder: "github_pat_...",
        required: true,
        helpUrl: "https://github.com/settings/personal-access-tokens/new",
      },
      {
        id: "label",
        label: "Account Label (optional)",
        type: "text",
        placeholder: "Work Copilot PAT",
        required: false,
      },
      {
        id: "host",
        label: "GitHub Host (optional)",
        type: "text",
        placeholder: DEFAULT_HOST,
        defaultValue: DEFAULT_HOST,
        required: false,
      },
    ],
  },
];

export interface CopilotGhAccount {
  host: string;
  username: string;
  active: boolean;
}

export interface CopilotCliAccount {
  host: string;
  username: string;
  active: boolean;
}

export interface CopilotDeviceLoginInfo {
  verificationUri?: string;
  userCode?: string;
}

export interface CopilotAuthCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CopilotAuthProcess {
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
}

export interface CopilotAuthDependencies {
  runCommand?: (
    command: string,
    args: string[],
    environment: NodeJS.ProcessEnv,
    timeoutMs?: number,
  ) => Promise<CopilotAuthCommandResult>;
  spawnLogin?: (
    command: string,
    args: string[],
    environment: NodeJS.ProcessEnv,
  ) => CopilotAuthProcess;
  resolveCopilotCommand?: (environment: NodeJS.ProcessEnv) => string;
  readNativeCliAccounts?: (environment: NodeJS.ProcessEnv) => Promise<CopilotCliAccount[]>;
  now?: () => Date;
  initialWaitMs?: number;
  loginTimeoutMs?: number;
  killGraceMs?: number;
}

export interface CopilotAuthOptions {
  baseEnvironment: NodeJS.ProcessEnv;
  authSlotsDir?: string | undefined;
  onAuthChanged: () => void;
  dependencies?: CopilotAuthDependencies | undefined;
}

interface PatSlotPayload {
  token: string;
  host?: string;
}

interface ActiveDeviceLogin {
  loginId: string;
  methodId: string;
  host: string;
  state: HarnessAuthActiveLogin["state"];
  verificationUri?: string;
  userCode?: string;
  error?: string;
  process?: CopilotAuthProcess | undefined;
  timeout?: ReturnType<typeof setTimeout> | undefined;
  killTimer?: ReturnType<typeof setTimeout> | undefined;
  timedOut?: boolean;
  outputBuffer: string;
  readyResolvers: Array<() => void>;
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE, "");
}

export function parseCopilotDeviceOutput(text: string): CopilotDeviceLoginInfo {
  const cleaned = stripAnsi(text);
  const uriMatch = DEVICE_URI_PATTERN.exec(cleaned) ?? ANY_HTTPS_URL_PATTERN.exec(cleaned);
  const codeMatch = DEVICE_CODE_PATTERN.exec(cleaned);
  const verificationUri = uriMatch?.[0]?.replace(/[.,;)\]]+$/u, "");
  const userCode = codeMatch?.[1];
  return {
    ...(verificationUri ? { verificationUri } : {}),
    ...(userCode ? { userCode } : {}),
  };
}

export function parseGhAuthStatusOutput(output: string): CopilotGhAccount[] {
  const cleaned = stripAnsi(output);
  const lines = cleaned.split(/\r?\n/u);
  const accounts: CopilotGhAccount[] = [];
  let currentHost = DEFAULT_HOST;
  let currentAccount: CopilotGhAccount | undefined;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    // Top-level host header (not indented, no spaces, looks like a domain)
    if (!/^\s/u.test(rawLine) && HOST_PATTERN.test(trimmed)) {
      currentHost = trimmed.toLowerCase();
      currentAccount = undefined;
      continue;
    }

    const modernMatch = /Logged in to\s+([^\s]+)\s+(?:account|as)\s+([^\s(]+)/iu.exec(trimmed);
    if (modernMatch) {
      const host = (modernMatch[1] ?? currentHost).toLowerCase();
      const username = (modernMatch[2] ?? "").trim();
      if (username) {
        currentHost = host;
        currentAccount = { host, username, active: true };
        accounts.push(currentAccount);
      }
      continue;
    }

    const activeMatch = /Active account:\s*(true|false)/iu.exec(trimmed);
    if (activeMatch && currentAccount) {
      currentAccount.active = activeMatch[1]?.toLowerCase() === "true";
    }
  }

  return accounts;
}

function normalizeHost(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim().toLowerCase();
  if (!trimmed) return DEFAULT_HOST;
  const withoutScheme = trimmed.replace(/^https?:\/\//iu, "").replace(/\/.*$/u, "");
  if (!HOST_PATTERN.test(withoutScheme)) {
    throw new Error("GitHub host must be a valid hostname (for example, github.com)");
  }
  return withoutScheme;
}

function ghAccountId(host: string, username: string): string {
  return `gh:${host}:${username}`;
}

function parseGhAccountId(accountId: string): { host: string; username: string } | undefined {
  if (!accountId.startsWith("gh:")) return undefined;
  const rest = accountId.slice(3);
  const separator = rest.indexOf(":");
  if (separator <= 0 || separator === rest.length - 1) return undefined;
  const host = rest.slice(0, separator);
  const username = rest.slice(separator + 1);
  if (!HOST_PATTERN.test(host) || !/^[a-zA-Z0-9._-]+$/u.test(username)) return undefined;
  return { host, username };
}

function cliAccountId(host: string, username: string): string {
  return `${CLI_ACCOUNT_PREFIX}${host}:${username}`;
}

function normalizeHostLoose(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_HOST;
  const trimmed = raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//iu, "")
    .replace(/\/.*$/u, "");
  return trimmed && HOST_PATTERN.test(trimmed) ? trimmed : DEFAULT_HOST;
}

export async function readCopilotCliConfigAccounts(
  environment: NodeJS.ProcessEnv,
): Promise<CopilotCliAccount[]> {
  const copilotHome =
    environment.COPILOT_HOME?.trim() ||
    path.join(
      environment.HOME?.trim() || environment.USERPROFILE?.trim() || os.homedir(),
      ".copilot",
    );
  const configPath = path.join(copilotHome, "config.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(configPath, "utf8"));
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const config = parsed as Record<string, unknown>;

  const lastUser =
    config.last_logged_in_user &&
    typeof config.last_logged_in_user === "object" &&
    !Array.isArray(config.last_logged_in_user)
      ? (config.last_logged_in_user as Record<string, unknown>)
      : undefined;
  const lastLogin =
    typeof lastUser?.login === "string"
      ? lastUser.login.trim()
      : typeof lastUser?.username === "string"
        ? lastUser.username.trim()
        : "";
  const lastHost = lastLogin ? normalizeHostLoose(lastUser?.host) : undefined;

  const accounts: CopilotCliAccount[] = [];
  const seen = new Set<string>();
  const addUser = (rawEntry: unknown) => {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) return;
    const entry = rawEntry as Record<string, unknown>;
    const username =
      typeof entry.login === "string"
        ? entry.login.trim()
        : typeof entry.username === "string"
          ? entry.username.trim()
          : "";
    if (!username) return;
    const host = normalizeHostLoose(entry.host);
    const key = `${host}:${username.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    accounts.push({
      host,
      username,
      active: Boolean(
        lastLogin && lastHost === host && lastLogin.toLowerCase() === username.toLowerCase(),
      ),
    });
  };

  if (Array.isArray(config.logged_in_users)) {
    for (const entry of config.logged_in_users) {
      addUser(entry);
    }
  }
  if (lastUser) {
    addUser(lastUser);
  }
  if (accounts.length > 0 && !accounts.some((entry) => entry.active)) {
    accounts[0]!.active = true;
  }
  return accounts;
}

export function resolveCopilotProcessInvocation(
  command: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  if (platform === "win32" && /\.[cm]?js$/iu.test(command)) {
    return { command: process.execPath, args: [command, ...args] };
  }
  return { command, args };
}

function defaultRunCommand(
  command: string,
  args: string[],
  environment: NodeJS.ProcessEnv,
  timeoutMs = COMMAND_TIMEOUT_MS,
): Promise<CopilotAuthCommandResult> {
  const invocation = resolveCopilotProcessInvocation(command, args);
  return new Promise((resolve, reject) => {
    execFileAsync(invocation.command, invocation.args, {
      env: withNodeRuntimeOnPath(environment),
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
      windowsHide: true,
    }).then(
      ({ stdout, stderr }) =>
        resolve({ exitCode: 0, stdout: String(stdout), stderr: String(stderr) }),
      (error: unknown) => {
        const err = error as NodeJS.ErrnoException & {
          code?: string | number;
          stdout?: string;
          stderr?: string;
        };
        if (err.code === "ENOENT") {
          reject(err);
          return;
        }
        resolve({
          exitCode: typeof err.code === "number" ? err.code : 1,
          stdout: String(err.stdout ?? ""),
          stderr: String(err.stderr ?? err.message ?? ""),
        });
      },
    );
  });
}

function defaultSpawnLogin(
  command: string,
  args: string[],
  environment: NodeJS.ProcessEnv,
): CopilotAuthProcess {
  const invocation = resolveCopilotProcessInvocation(command, args);
  return spawn(invocation.command, invocation.args, {
    cwd: environment.HOME ?? environment.USERPROFILE ?? os.homedir(),
    env: withNodeRuntimeOnPath(environment),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

function sanitizeLoginError(raw: string, fallback: string): string {
  const cleaned = sanitizeDiagnosticTail(stripAnsi(raw)).replace(
    /github_pat_[A-Za-z0-9_]+/gu,
    "[redacted]",
  );
  const line = cleaned
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .at(-1);
  return (line ?? fallback).slice(0, 512);
}

export class CopilotAuthController implements HarnessAuthCapability {
  readonly #baseEnvironment: NodeJS.ProcessEnv;
  readonly #store: AuthSlotStore | undefined;
  readonly #onAuthChanged: () => void;
  readonly #runCommand: NonNullable<CopilotAuthDependencies["runCommand"]>;
  readonly #spawnLogin: NonNullable<CopilotAuthDependencies["spawnLogin"]>;
  readonly #resolveCopilotCommand: NonNullable<CopilotAuthDependencies["resolveCopilotCommand"]>;
  readonly #readNativeCliAccounts: NonNullable<CopilotAuthDependencies["readNativeCliAccounts"]>;
  readonly #now: () => Date;
  readonly #initialWaitMs: number;
  readonly #loginTimeoutMs: number;
  readonly #killGraceMs: number;
  #activeEnvOverride: NodeJS.ProcessEnv = {};
  #envLoadPromise: Promise<void> | undefined;
  #activeLogin: ActiveDeviceLogin | undefined;
  #disposed = false;

  constructor(options: CopilotAuthOptions) {
    this.#baseEnvironment = { ...options.baseEnvironment };
    this.#onAuthChanged = options.onAuthChanged;
    this.#now = options.dependencies?.now ?? (() => new Date());
    this.#initialWaitMs = options.dependencies?.initialWaitMs ?? INITIAL_OUTPUT_WAIT_MS;
    this.#loginTimeoutMs = options.dependencies?.loginTimeoutMs ?? LOGIN_TIMEOUT_MS;
    this.#killGraceMs = options.dependencies?.killGraceMs ?? KILL_GRACE_MS;
    this.#runCommand = options.dependencies?.runCommand ?? defaultRunCommand;
    this.#spawnLogin = options.dependencies?.spawnLogin ?? defaultSpawnLogin;
    this.#resolveCopilotCommand =
      options.dependencies?.resolveCopilotCommand ??
      ((env) => resolveCopilotExecutable({ environment: env }));
    this.#readNativeCliAccounts =
      options.dependencies?.readNativeCliAccounts ?? readCopilotCliConfigAccounts;
    if (options.authSlotsDir) {
      this.#store = createAuthSlotStore({
        harnessId: copilotId,
        authSlotsDir: options.authSlotsDir,
        now: this.#now,
      });
    }
  }

  /** Returns the effective child process environment including any active PAT slot override. */
  effectiveEnvironment(): NodeJS.ProcessEnv {
    return copilotEnvironment(this.#baseEnvironment, this.#activeEnvOverride);
  }

  /** Lazily hydrates any active PAT slot from AuthSlotStore before inspecting or opening sessions. */
  async ensureEnvironmentLoaded(): Promise<NodeJS.ProcessEnv> {
    if (!this.#envLoadPromise) {
      this.#envLoadPromise = this.#syncActiveSlotEnv();
    }
    await this.#envLoadPromise;
    return this.effectiveEnvironment();
  }

  async handle(params: HarnessAuthParams): Promise<HarnessAuthStatus> {
    if (this.#disposed) {
      throw new Error("Copilot auth capability is disposed");
    }
    await this.ensureEnvironmentLoaded();
    switch (params.action) {
      case "status":
        return this.#buildStatus();
      case "loginStart":
        return this.#handleLoginStart(params);
      case "loginStatus":
        return this.#handleLoginStatus(params.loginId);
      case "loginSubmit":
        throw new Error("Copilot login does not accept manual callback submission");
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
    this.#terminateActiveLogin();
    this.#activeLogin = undefined;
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
      if (!slot || slot.authKind !== "pat") {
        this.#activeEnvOverride = {};
        return;
      }
      const payload = await this.#store.readSlotJson<PatSlotPayload>(slot.id);
      if (typeof payload.token === "string" && payload.token.trim()) {
        this.#activeEnvOverride = {
          COPILOT_GITHUB_TOKEN: payload.token.trim(),
          ...(payload.host && payload.host !== DEFAULT_HOST ? { GH_HOST: payload.host } : {}),
        };
      } else {
        this.#activeEnvOverride = {};
      }
    } catch {
      this.#activeEnvOverride = {};
    }
  }

  async #readGhAccounts(): Promise<CopilotGhAccount[]> {
    try {
      const result = await this.#runCommand("gh", ["auth", "status"], this.#baseEnvironment, 5_000);
      const combined = `${result.stdout}\n${result.stderr}`;
      return parseGhAuthStatusOutput(combined);
    } catch {
      return [];
    }
  }

  #formatActiveLogin(): HarnessAuthActiveLogin | undefined {
    const login = this.#activeLogin;
    if (!login) return undefined;
    return {
      loginId: login.loginId,
      methodId: login.methodId,
      primitive: "device-code",
      state: login.state,
      ...(login.verificationUri ? { verificationUri: login.verificationUri } : {}),
      ...(login.userCode ? { userCode: login.userCode } : {}),
      ...(login.error ? { error: login.error } : {}),
      instructions: login.userCode
        ? `Open the verification URL and enter code ${login.userCode} to sign in to Copilot.`
        : "Waiting for GitHub Copilot device authorization code...",
    };
  }

  async #buildStatus(): Promise<HarnessAuthStatus> {
    const emptyIndex: AuthSlotIndex = { schemaVersion: 1, slots: [] };
    const [ghAccounts, cliAccounts, index] = await Promise.all([
      this.#readGhAccounts(),
      this.#readNativeCliAccounts(this.#baseEnvironment).catch(() => []),
      this.#store ? this.#store.readIndex().catch(() => emptyIndex) : Promise.resolve(emptyIndex),
    ]);

    const activeSlotId = index.activeSlotId;
    const activePatSlot = activeSlotId
      ? index.slots.find((slot) => slot.id === activeSlotId && slot.authKind === "pat")
      : undefined;

    const accounts: HarnessAuthAccount[] = [];
    for (const gh of ghAccounts) {
      const id = ghAccountId(gh.host, gh.username);
      accounts.push({
        id,
        label: gh.host === DEFAULT_HOST ? gh.username : `${gh.username} (${gh.host})`,
        provider: gh.host,
        authKind: "github-cli",
        active: !activePatSlot && gh.active,
        switchable: true,
        removable: false,
      });
    }

    const hasActiveGhAccount = accounts.some((entry) => entry.active);
    for (const cli of cliAccounts) {
      const id = cliAccountId(cli.host, cli.username).slice(0, 256);
      const label = (
        cli.host === DEFAULT_HOST ? cli.username : `${cli.username} (${cli.host})`
      ).slice(0, 320);
      accounts.push({
        id,
        label,
        provider: cli.host.slice(0, 128),
        authKind: "copilot-cli",
        active: !activePatSlot && !hasActiveGhAccount && cli.active,
        switchable: false,
        removable: true,
      });
    }

    for (const slot of index.slots) {
      accounts.push({
        id: slot.id,
        label: slot.label,
        ...(slot.email ? { email: slot.email } : {}),
        ...(slot.plan ? { plan: slot.plan } : {}),
        ...(slot.provider ? { provider: slot.provider } : {}),
        authKind: slot.authKind,
        active: activePatSlot?.id === slot.id,
        switchable: true,
        removable: true,
        ...(slot.cachedQuotaSummary ? { cachedQuotaSummary: slot.cachedQuotaSummary } : {}),
        updatedAt: slot.updatedAt,
      });
    }

    const activeAccount = accounts.find((entry) => entry.active);
    const hasEnvToken = Boolean(
      this.effectiveEnvironment().COPILOT_GITHUB_TOKEN?.trim() ||
      this.effectiveEnvironment().GITHUB_TOKEN?.trim() ||
      this.effectiveEnvironment().GH_TOKEN?.trim(),
    );

    if (!activeAccount && hasEnvToken && !activePatSlot) {
      const envAccount: HarnessAuthAccount = {
        id: "copilot:env-token",
        label: "Environment Token",
        provider: this.effectiveEnvironment().GH_HOST?.trim() || DEFAULT_HOST,
        authKind: "env-token",
        active: true,
        switchable: false,
        removable: false,
      };
      accounts.push(envAccount);
    }

    const finalActive = accounts.find((entry) => entry.active);
    const activeLogin = this.#formatActiveLogin();

    return harnessAuthStatusSchema.parse({
      harnessId: copilotId,
      mode: "single-slot",
      authenticated: Boolean(finalActive),
      ...(finalActive ? { activeAccountId: finalActive.id } : {}),
      accounts,
      methods: [...COPILOT_AUTH_METHODS],
      ...(activeLogin ? { activeLogin } : {}),
    });
  }

  async #handleLoginStart(
    params: Extract<HarnessAuthParams, { action: "loginStart" }>,
  ): Promise<HarnessAuthStatus> {
    if (params.methodId === "copilot-pat") {
      return this.#savePatSlot(params);
    }
    if (params.methodId === "copilot-device") {
      return this.#startDeviceLogin(params);
    }
    throw new Error(`Unsupported Copilot login method: ${params.methodId}`);
  }

  async #savePatSlot(
    params: Extract<HarnessAuthParams, { action: "loginStart" }>,
  ): Promise<HarnessAuthStatus> {
    if (!this.#store) {
      throw new Error("Auth slot storage is unavailable on this Host");
    }
    const token = (params.secrets?.token ?? "").trim();
    if (!token) {
      throw new Error("A GitHub Fine-grained Personal Access Token is required");
    }
    if (token.startsWith("ghp_")) {
      throw new Error(
        'Classic GitHub PATs (ghp_) are not supported by Copilot CLI. Create a Fine-grained PAT (github_pat_...) with the "Copilot Requests" permission.',
      );
    }
    const host = normalizeHost(params.options?.host);
    const customLabel = (params.options?.label ?? "").trim();
    const label = customLabel || (host === DEFAULT_HOST ? "GitHub PAT" : `GitHub PAT (${host})`);
    const slotId = `pat-${randomUUID().slice(0, 8)}`;

    await this.#store.withLock(async () => {
      await this.#store!.writeSlotJson(slotId, {
        token,
        ...(host !== DEFAULT_HOST ? { host } : {}),
      } satisfies PatSlotPayload);
    });
    await this.#store.upsertSlot(
      {
        id: slotId,
        label,
        provider: host,
        authKind: "pat",
        updatedAt: this.#now().toISOString(),
        ...(host !== DEFAULT_HOST ? { extra: { host } } : {}),
      },
      { setActive: true },
    );

    this.#terminateActiveLogin();
    this.#activeLogin = undefined;
    this.#activeEnvOverride = {
      COPILOT_GITHUB_TOKEN: token,
      ...(host !== DEFAULT_HOST ? { GH_HOST: host } : {}),
    };
    this.#onAuthChanged();
    return this.#buildStatus();
  }

  async #startDeviceLogin(
    params: Extract<HarnessAuthParams, { action: "loginStart" }>,
  ): Promise<HarnessAuthStatus> {
    const host = normalizeHost(params.options?.host);
    const executable = this.#resolveCopilotCommand(this.#baseEnvironment);

    this.#terminateActiveLogin();
    const loginId = randomUUID();
    const args = ["login", "--device-code", ...(host !== DEFAULT_HOST ? ["--host", host] : [])];
    const loginEnv = copilotEnvironment(this.#baseEnvironment, {
      COPILOT_GITHUB_TOKEN: undefined,
      GH_TOKEN: undefined,
      GITHUB_TOKEN: undefined,
      NO_OPEN_BROWSER: "1",
      BROWSER: "true",
    });

    const child = this.#spawnLogin(executable, args, loginEnv);
    const login: ActiveDeviceLogin = {
      loginId,
      methodId: "copilot-device",
      host,
      state: "starting",
      process: child,
      outputBuffer: "",
      readyResolvers: [],
    };
    this.#activeLogin = login;

    const notifyReady = () => {
      const resolvers = login.readyResolvers.splice(0);
      for (const resolve of resolvers) resolve();
    };

    const onChunk = (chunk: Buffer | string) => {
      if (this.#disposed || this.#activeLogin !== login) return;
      login.outputBuffer = `${login.outputBuffer}${chunk.toString()}`.slice(-16_384);
      const parsed = parseCopilotDeviceOutput(login.outputBuffer);
      if (parsed.verificationUri) login.verificationUri = parsed.verificationUri;
      if (parsed.userCode) login.userCode = parsed.userCode;
      if (login.state === "starting" && (login.verificationUri || login.userCode)) {
        login.state = "waiting";
      }
      if (login.verificationUri && login.userCode) {
        notifyReady();
      }
    };

    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);

    child.on("error", (error) => {
      clearTimeout(login.timeout);
      clearTimeout(login.killTimer);
      login.timeout = undefined;
      login.killTimer = undefined;
      login.process = undefined;
      if (
        this.#disposed ||
        this.#activeLogin !== login ||
        login.timedOut ||
        login.state === "succeeded" ||
        login.state === "failed"
      ) {
        notifyReady();
        return;
      }
      login.state = "failed";
      login.error = sanitizeLoginError(error.message, "Failed to launch Copilot CLI login");
      notifyReady();
    });

    child.on("exit", (code) => {
      clearTimeout(login.timeout);
      clearTimeout(login.killTimer);
      login.timeout = undefined;
      login.killTimer = undefined;
      login.process = undefined;
      if (
        this.#disposed ||
        this.#activeLogin !== login ||
        login.timedOut ||
        login.state === "succeeded" ||
        login.state === "failed"
      ) {
        notifyReady();
        return;
      }
      if (code === 0) {
        void (async () => {
          try {
            if (
              this.#disposed ||
              this.#activeLogin !== login ||
              login.timedOut ||
              login.state === "succeeded" ||
              login.state === "failed"
            ) {
              return;
            }
            if (this.#store) {
              await this.#store
                .withLock(async () => {
                  if (this.#disposed || this.#activeLogin !== login || login.timedOut) return;
                  const index = await this.#store!.readIndex();
                  if (this.#disposed || this.#activeLogin !== login || login.timedOut) return;
                  if (index.activeSlotId !== undefined) {
                    delete index.activeSlotId;
                    await this.#store!.writeIndex(index);
                  }
                })
                .catch(() => undefined);
              if (this.#disposed || this.#activeLogin !== login || login.timedOut) return;
            }
            if (this.#disposed || this.#activeLogin !== login || login.timedOut) return;
            this.#activeEnvOverride = {
              COPILOT_GITHUB_TOKEN: undefined,
              GITHUB_TOKEN: undefined,
              GH_TOKEN: undefined,
            };
            login.state = "succeeded";
            this.#onAuthChanged();
          } finally {
            notifyReady();
          }
        })();
      } else {
        login.state = "failed";
        login.error = sanitizeLoginError(
          login.outputBuffer,
          `Copilot login exited with status ${code ?? "unknown"}`,
        );
        notifyReady();
      }
    });

    login.timeout = setTimeout(() => {
      if (
        this.#disposed ||
        this.#activeLogin !== login ||
        login.timedOut ||
        login.state === "succeeded" ||
        login.state === "failed"
      ) {
        return;
      }
      login.timedOut = true;
      login.state = "failed";
      login.error = "Copilot device login timed out";
      const proc = login.process;
      if (proc) {
        try {
          proc.kill("SIGTERM");
        } catch {
          // Ignore kill error on already exited process.
        }
        login.killTimer = setTimeout(() => {
          if (login.process === proc) {
            try {
              proc.kill("SIGKILL");
            } catch {
              // Ignore kill error on already exited process.
            }
          }
        }, this.#killGraceMs);
        login.killTimer.unref?.();
      }
      notifyReady();
    }, this.#loginTimeoutMs);
    login.timeout.unref?.();

    // Wait briefly so the initial response carries the verification URI and code when emitted promptly.
    if (this.#initialWaitMs > 0) {
      await new Promise<void>((resolve) => {
        if (
          (login.verificationUri && login.userCode) ||
          login.state === "succeeded" ||
          login.state === "failed"
        ) {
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

  async #handleLoginStatus(loginId: string): Promise<HarnessAuthStatus> {
    if (this.#activeLogin && this.#activeLogin.loginId !== loginId) {
      throw new Error("No matching active Copilot login session");
    }
    const status = await this.#buildStatus();
    if (
      this.#activeLogin &&
      (this.#activeLogin.state === "succeeded" || this.#activeLogin.state === "failed")
    ) {
      // Keep terminal state for this poll so Host observes the transition, then clear on next status.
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
      this.#terminateActiveLogin();
      this.#activeLogin = undefined;
    }
    return this.#buildStatus();
  }

  async #handleSwitchAccount(accountId: string): Promise<HarnessAuthStatus> {
    const ghTarget = parseGhAccountId(accountId);
    if (ghTarget) {
      const args = [
        "auth",
        "switch",
        "--user",
        ghTarget.username,
        ...(ghTarget.host !== DEFAULT_HOST ? ["--hostname", ghTarget.host] : []),
      ];
      const result = await this.#runCommand("gh", args, this.#baseEnvironment, COMMAND_TIMEOUT_MS);
      if (result.exitCode !== 0) {
        throw new Error(
          sanitizeLoginError(result.stderr || result.stdout, "Failed to switch GitHub CLI account"),
        );
      }
      if (this.#store) {
        await this.#store.setActiveSlot(undefined);
      }
      this.#activeEnvOverride = {
        COPILOT_GITHUB_TOKEN: undefined,
        GITHUB_TOKEN: undefined,
        GH_TOKEN: undefined,
        GH_HOST: ghTarget.host !== DEFAULT_HOST ? ghTarget.host : undefined,
      };
      this.#onAuthChanged();
      return this.#buildStatus();
    }

    if (!this.#store) {
      throw new Error(`Unknown Copilot account '${accountId}'`);
    }
    const index = await this.#store.readIndex();
    const slot = index.slots.find((entry) => entry.id === accountId);
    if (!slot) {
      throw new Error(`Copilot account slot '${accountId}' does not exist`);
    }
    const payload = await this.#store.readSlotJson<PatSlotPayload>(slot.id);
    if (typeof payload.token !== "string" || !payload.token.trim()) {
      throw new Error(`Copilot PAT slot '${accountId}' is missing its token`);
    }
    await this.#store.setActiveSlot(slot.id);
    this.#activeEnvOverride = {
      COPILOT_GITHUB_TOKEN: payload.token.trim(),
      ...(payload.host && payload.host !== DEFAULT_HOST ? { GH_HOST: payload.host } : {}),
    };
    this.#onAuthChanged();
    return this.#buildStatus();
  }

  async #handleLogout(accountId?: string): Promise<HarnessAuthStatus> {
    if (accountId !== undefined) {
      if (this.#store) {
        const index = await this.#store.readIndex();
        if (index.slots.some((slot) => slot.id === accountId)) {
          const wasActive = index.activeSlotId === accountId;
          if (wasActive) {
            this.#terminateActiveLogin();
            this.#activeLogin = undefined;
          }
          await this.#store.deleteSlot(accountId);
          if (wasActive) {
            this.#activeEnvOverride = {};
          }
          this.#onAuthChanged();
          return this.#buildStatus();
        }
      }

      if (accountId.startsWith(CLI_ACCOUNT_PREFIX)) {
        try {
          const executable = this.#resolveCopilotCommand(this.#baseEnvironment);
          await this.#runCommand(executable, ["logout"], this.#baseEnvironment, COMMAND_TIMEOUT_MS);
        } catch {
          // Best-effort native CLI logout when copilot binary or native session is absent.
        }
        this.#onAuthChanged();
        return this.#buildStatus();
      }

      if (parseGhAccountId(accountId)) {
        throw new Error("GitHub CLI accounts must be signed out with `gh auth logout`");
      }
      if (accountId === "copilot:env-token") {
        throw new Error(
          "Environment token credentials cannot be signed out here; unset the environment variable instead",
        );
      }
      throw new Error(`Copilot account '${accountId}' does not exist`);
    }

    this.#terminateActiveLogin();
    this.#activeLogin = undefined;

    if (this.#store) {
      const index = await this.#store.readIndex();
      if (index.activeSlotId) {
        await this.#store.setActiveSlot(undefined);
        this.#activeEnvOverride = {};
        this.#onAuthChanged();
        return this.#buildStatus();
      }
    }

    try {
      const executable = this.#resolveCopilotCommand(this.#baseEnvironment);
      await this.#runCommand(executable, ["logout"], this.#baseEnvironment, COMMAND_TIMEOUT_MS);
    } catch {
      // Best-effort native CLI logout when copilot binary or native session is absent.
    }
    this.#activeEnvOverride = {};
    this.#onAuthChanged();
    return this.#buildStatus();
  }

  #terminateActiveLogin(): void {
    const login = this.#activeLogin;
    if (!login) return;
    if (login.timeout) clearTimeout(login.timeout);
    if (login.killTimer) clearTimeout(login.killTimer);
    login.timeout = undefined;
    login.killTimer = undefined;
    if (login.process) {
      const proc = login.process;
      login.process = undefined;
      try {
        proc.kill("SIGTERM");
      } catch {
        // Already exited.
      }
      const hardKill = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      }, this.#killGraceMs);
      hardKill.unref?.();
    }
  }
}
