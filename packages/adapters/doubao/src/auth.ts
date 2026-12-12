import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

import { terminateProcessTree } from "@codexhost/adapter-acp";
import { readValidatedQrPngDataUrl, type HarnessAuthCapability } from "@codexhost/harness-adapter";
import { commandInvocation } from "@codexhost/harness-discovery";
import {
  harnessAuthStatusSchema,
  harnessIdSchema,
  type HarnessAuthAccount,
  type HarnessAuthActiveLogin,
  type HarnessAuthMethod,
  type HarnessAuthParams,
  type HarnessAuthStatus,
} from "@codexhost/shared-contracts";

import { doubaoEnvironment, resolveDoubaoExecutable, runDoubaoCli } from "./command.js";

const DOUBAO_HARNESS_ID = harnessIdSchema.parse("doubao");
const DOUBAO_QR_METHOD_ID = "doubao-qr";
const DOUBAO_NATIVE_ACCOUNT_ID = "doubao-native";
const LOGIN_START_PROBE_MS = 3_000;
const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60_000;
const STATUS_TIMEOUT_MS = 15_000;
const LOGOUT_TIMEOUT_MS = 15_000;

const DOUBAO_AUTH_METHODS: readonly HarnessAuthMethod[] = [
  {
    id: DOUBAO_QR_METHOD_ID,
    label: "Doubao QR Code",
    description:
      "Sign in by scanning a Doubao QR code. Signing in while authenticated logs out the current account first.",
    primitive: "qr-image",
    supportsAddSlot: false,
    remoteSupported: true,
  },
];

export interface DoubaoAuthDependencies {
  environment: () => NodeJS.ProcessEnv;
  command?: string;
  allowedQrRoots?: readonly string[];
  prepareForAuthMutation: () => Promise<void>;
  invalidateAfterAuthMutation: () => void;
  loginTimeoutMs?: number;
}

interface ActiveDoubaoLogin {
  loginId: string;
  methodId: string;
  state: HarnessAuthActiveLogin["state"];
  qrDataUrl?: string;
  instructions?: string;
  error?: string;
  child: ChildProcessWithoutNullStreams;
  detached: boolean;
  exited: Promise<void>;
  timeout: ReturnType<typeof setTimeout>;
  cancelled: boolean;
  validationFailed: boolean;
  pendingQrRead: Promise<void> | null;
  settled: Promise<void>;
  notifyOutput: () => void;
  waitForProgress: (timeoutMs: number) => Promise<void>;
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, "");
}

/** Canonical root directories from which `doubao login --qr=png` may emit QR PNG files. */
export function doubaoAllowedQrRoots(
  environment: NodeJS.ProcessEnv = process.env,
  extraRoots: readonly string[] = [],
): string[] {
  const candidates: Array<string | undefined> = [
    os.tmpdir(),
    environment.TMPDIR,
    environment.TEMP,
    environment.TMP,
    environment.DOUBAO_HOME,
    ...extraRoots,
  ];
  const home = environment.HOME?.trim() || environment.USERPROFILE?.trim() || os.homedir();
  if (home) {
    candidates.push(
      path.join(home, ".doubao"),
      path.join(home, "Library", "Application Support", "doubao"),
      path.join(home, "Library", "Application Support", "Doubao"),
      path.join(home, "Library", "Caches", "doubao"),
      path.join(home, "Library", "Caches", "Doubao"),
      path.join(environment.XDG_DATA_HOME?.trim() || path.join(home, ".local", "share"), "doubao"),
      path.join(environment.XDG_CONFIG_HOME?.trim() || path.join(home, ".config"), "doubao"),
      path.join(environment.XDG_CACHE_HOME?.trim() || path.join(home, ".cache"), "doubao"),
    );
  }
  if (environment.APPDATA?.trim()) {
    candidates.push(path.join(environment.APPDATA.trim(), "doubao"));
  }
  if (environment.LOCALAPPDATA?.trim()) {
    candidates.push(path.join(environment.LOCALAPPDATA.trim(), "doubao"));
  }

  const unique = new Set<string>();
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (!trimmed || !path.isAbsolute(trimmed)) continue;
    unique.add(path.resolve(trimmed));
  }
  return [...unique];
}

export function parseDoubaoQrLine(line: string): {
  qrImagePath?: string;
  instructions?: string;
} {
  const clean = stripAnsi(line).trim();
  if (!clean) return {};

  const qrMatch = /(?:^|\s)QR_IMAGE=(.+)$/u.exec(clean);
  if (qrMatch?.[1]) {
    const qrImagePath = qrMatch[1].trim();
    if (qrImagePath) {
      return { qrImagePath };
    }
  }

  if (
    /已扫描|等待.*确认|请在手机|scanned|waiting\s+for\s+(?:phone\s+)?confirm|confirm\s+on/iu.test(
      clean,
    )
  ) {
    return { instructions: clean.slice(0, 512) };
  }
  if (/请.*扫码|扫描二维码|scan\s+(?:the\s+)?qr/iu.test(clean)) {
    return { instructions: clean.slice(0, 512) };
  }
  if (/二维码已过期|qr.*expired/iu.test(clean)) {
    return { instructions: clean.slice(0, 512) };
  }
  return {};
}

function parseDoubaoStatusLabel(stdout: string): string {
  const clean = stripAnsi(stdout).trim();
  if (!clean) return "Doubao";
  try {
    const parsed = JSON.parse(clean) as Record<string, unknown>;
    const user =
      parsed.user && typeof parsed.user === "object"
        ? (parsed.user as Record<string, unknown>)
        : parsed;
    for (const key of ["nickname", "name", "username", "email", "account"]) {
      const value = user[key];
      if (typeof value === "string" && value.trim()) {
        return value.trim().slice(0, 128);
      }
    }
  } catch {
    // Plain text output (for example, `已登录`).
  }
  const accountMatch = /(?:账号|用户|account|user)\s*[:：]\s*([^\r\n]+)/iu.exec(clean);
  if (accountMatch?.[1]?.trim()) {
    return accountMatch[1].trim().slice(0, 128);
  }
  return "Doubao";
}

export class DoubaoAuthCapability implements HarnessAuthCapability {
  readonly #deps: DoubaoAuthDependencies;
  readonly #loginTimeoutMs: number;
  #activeLogin: ActiveDoubaoLogin | null = null;
  #lastTerminalLogin: HarnessAuthActiveLogin | null = null;

  constructor(deps: DoubaoAuthDependencies) {
    this.#deps = deps;
    this.#loginTimeoutMs = deps.loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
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
        throw new Error("Doubao QR login does not accept submitted codes or callbacks");
      case "loginCancel":
        return this.#loginCancel(params.loginId);
      case "switchAccount":
        throw new Error(
          "Doubao does not support saved multi-account slots; start QR login to switch accounts",
        );
      case "logout":
        return this.#logout();
    }
  }

  async dispose(): Promise<void> {
    if (this.#activeLogin) {
      await this.#cancelActiveLogin();
    }
  }

  #activeLoginSnapshot(login: ActiveDoubaoLogin): HarnessAuthActiveLogin {
    return {
      loginId: login.loginId,
      methodId: login.methodId,
      primitive: "qr-image",
      state: login.state,
      ...(login.qrDataUrl ? { qrDataUrl: login.qrDataUrl } : {}),
      ...(login.instructions ? { instructions: login.instructions } : {}),
      ...(login.error ? { error: login.error } : {}),
    };
  }

  async #probeAuthStatus(): Promise<{
    authenticated: boolean;
    label?: string;
    error?: string;
  }> {
    const environment = this.#deps.environment();
    let executable: string;
    try {
      executable = resolveDoubaoExecutable(environment, this.#deps.command);
    } catch (error) {
      return {
        authenticated: false,
        error: error instanceof Error ? error.message : "Doubao CLI is not installed",
      };
    }
    try {
      const result = await runDoubaoCli(executable, ["auth", "status"], environment, {
        timeoutMs: STATUS_TIMEOUT_MS,
      });
      if (result.exitCode === 0) {
        return {
          authenticated: true,
          label: parseDoubaoStatusLabel(result.stdout),
        };
      }
      return { authenticated: false };
    } catch (error) {
      return {
        authenticated: false,
        error: error instanceof Error ? error.message : "Failed to inspect Doubao auth status",
      };
    }
  }

  async #buildStatus(activeLogin?: HarnessAuthActiveLogin): Promise<HarnessAuthStatus> {
    const probed = await this.#probeAuthStatus();
    const accounts: HarnessAuthAccount[] = probed.authenticated
      ? [
          {
            id: DOUBAO_NATIVE_ACCOUNT_ID,
            label: probed.label ?? "Doubao",
            authKind: "qr",
            active: true,
            removable: true,
            switchable: false,
          },
        ]
      : [];

    return harnessAuthStatusSchema.parse({
      harnessId: DOUBAO_HARNESS_ID,
      mode: "single-slot",
      authenticated: probed.authenticated,
      ...(probed.authenticated ? { activeAccountId: DOUBAO_NATIVE_ACCOUNT_ID } : {}),
      accounts,
      methods: [...DOUBAO_AUTH_METHODS],
      ...(activeLogin ? { activeLogin } : {}),
      ...(probed.error ? { error: probed.error.slice(0, 1024) } : {}),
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
    if (params.methodId !== DOUBAO_QR_METHOD_ID) {
      throw new Error(`Unsupported Doubao auth method: '${params.methodId}'`);
    }

    if (this.#activeLogin) {
      await this.#cancelActiveLogin();
    }
    this.#lastTerminalLogin = null;

    const baseEnv = this.#deps.environment();
    const executable = resolveDoubaoExecutable(baseEnv, this.#deps.command);
    const currentStatus = await this.#probeAuthStatus();

    // Switching accounts on Doubao requires logging out the current Keychain session first.
    if (params.addAsNewSlot || currentStatus.authenticated) {
      await this.#deps.prepareForAuthMutation();
      await runDoubaoCli(executable, ["logout"], baseEnv, {
        timeoutMs: LOGOUT_TIMEOUT_MS,
      }).catch(() => undefined);
      this.#deps.invalidateAfterAuthMutation();
    }

    const childEnv = doubaoEnvironment(baseEnv);
    const invocation = commandInvocation(executable, ["login", "--qr=png"], childEnv);
    const detached = process.platform !== "win32";
    const child = spawn(invocation.command, invocation.arguments, {
      env: childEnv,
      detached,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
    });

    const allowedRoots = doubaoAllowedQrRoots(baseEnv, this.#deps.allowedQrRoots);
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

    let settleFinished!: () => void;
    const settled = new Promise<void>((resolve) => {
      settleFinished = resolve;
    });

    const timeout = setTimeout(() => {
      if (!login.cancelled && (login.state === "starting" || login.state === "waiting")) {
        login.error = "Doubao QR login timed out";
        login.state = "failed";
        void terminateProcessTree(child, exited, { detached }).catch(() => undefined);
      }
    }, this.#loginTimeoutMs);
    timeout.unref();

    const login: ActiveDoubaoLogin = {
      loginId,
      methodId: DOUBAO_QR_METHOD_ID,
      state: "starting",
      instructions: "Generating Doubao QR code...",
      child,
      detached,
      exited,
      timeout,
      cancelled: false,
      validationFailed: false,
      pendingQrRead: null,
      settled,
      notifyOutput,
      waitForProgress,
    };

    const processLine = (line: string) => {
      if (login.cancelled || login.validationFailed) return;
      const parsed = parseDoubaoQrLine(line);
      if (parsed.qrImagePath) {
        const qrPath = parsed.qrImagePath;
        // Read the QR PNG immediately before `doubao` exits and deletes the temporary file.
        const readTask = readValidatedQrPngDataUrl(qrPath, allowedRoots)
          .then((dataUrl) => {
            if (login.cancelled || login.validationFailed) return;
            login.qrDataUrl = dataUrl;
            if (login.state === "starting") {
              login.state = "waiting";
              if (login.instructions === "Generating Doubao QR code...") {
                login.instructions = "Scan the QR code with the Doubao app to sign in.";
              }
            }
            notifyOutput();
          })
          .catch((error: unknown) => {
            if (login.cancelled) return;
            login.validationFailed = true;
            login.state = "failed";
            login.error =
              error instanceof Error ? error.message : "Doubao QR code image validation failed";
            this.#lastTerminalLogin = this.#activeLoginSnapshot(login);
            notifyOutput();
            void terminateProcessTree(child, exited, { detached }).catch(() => undefined);
          });
        login.pendingQrRead = readTask;
      }
      if (parsed.instructions) {
        login.instructions = parsed.instructions;
        if (login.state === "starting" && login.qrDataUrl) {
          login.state = "waiting";
        }
        notifyOutput();
      }
    };

    const attachLineReader = (stream: NodeJS.ReadableStream) => {
      const decoder = new StringDecoder("utf8");
      let remainder = "";
      stream.on("data", (chunk: Buffer) => {
        remainder += decoder.write(chunk);
        const lines = remainder.split(/\r?\n/u);
        remainder = lines.pop() ?? "";
        for (const line of lines) processLine(line);
      });
      stream.on("end", () => {
        remainder += decoder.end();
        if (remainder) processLine(remainder);
      });
    };

    attachLineReader(child.stdout);
    attachLineReader(child.stderr);

    const finishLogin = async (exitCode: number | null, spawnError?: Error) => {
      clearTimeout(login.timeout);
      try {
        if (login.pendingQrRead) {
          await login.pendingQrRead.catch(() => undefined);
        }
        if (login.cancelled || login.validationFailed) {
          return;
        }
        if (spawnError || exitCode !== 0) {
          login.state = "failed";
          login.error =
            login.error ??
            (spawnError
              ? `Failed to start Doubao login: ${spawnError.message}`
              : `Doubao QR login exited with code ${exitCode ?? "unknown"}`);
          this.#lastTerminalLogin = this.#activeLoginSnapshot(login);
          return;
        }
        this.#deps.invalidateAfterAuthMutation();
        login.state = "succeeded";
        login.instructions = "Signed in to Doubao.";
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
      !login.qrDataUrl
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
    throw new Error(`Doubao login session '${loginId}' was not found`);
  }

  async #cancelActiveLogin(): Promise<void> {
    const login = this.#activeLogin;
    if (!login) return;
    login.cancelled = true;
    clearTimeout(login.timeout);
    await terminateProcessTree(login.child, login.exited, { detached: login.detached }).catch(
      () => undefined,
    );
    await login.settled.catch(() => undefined);
    if (this.#activeLogin === login) {
      this.#activeLogin = null;
    }
  }

  async #loginCancel(loginId: string): Promise<HarnessAuthStatus> {
    if (this.#activeLogin?.loginId === loginId) {
      await this.#cancelActiveLogin();
    }
    if (this.#lastTerminalLogin?.loginId === loginId) {
      this.#lastTerminalLogin = null;
    }
    return this.#status();
  }

  async #logout(): Promise<HarnessAuthStatus> {
    if (this.#activeLogin) {
      await this.#cancelActiveLogin();
    }
    this.#lastTerminalLogin = null;

    await this.#deps.prepareForAuthMutation();
    const environment = this.#deps.environment();
    try {
      const executable = resolveDoubaoExecutable(environment, this.#deps.command);
      await runDoubaoCli(executable, ["logout"], environment, {
        timeoutMs: LOGOUT_TIMEOUT_MS,
      });
    } finally {
      this.#deps.invalidateAfterAuthMutation();
    }
    return this.#buildStatus();
  }
}
