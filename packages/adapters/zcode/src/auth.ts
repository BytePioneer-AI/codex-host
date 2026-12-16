import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

import type { HarnessAuthCapability } from "@codexhost/harness-adapter";
import {
  harnessAuthStatusSchema,
  type HarnessAuthAccount,
  type HarnessAuthActiveLogin,
  type HarnessAuthMethod,
  type HarnessAuthParams,
  type HarnessAuthStatus,
} from "@codexhost/shared-contracts";

import {
  readSystemCredentialKey,
  type ReadSystemKey,
  type ReadSystemKeyOptions,
} from "./credential-keyring.js";
import { readCredentials, ZcodeCredentialError } from "./credentials.js";
import { ZcodeError } from "./errors.js";
import { resolveInstallation, type ZcodeInstallation } from "./installation.js";
import { ZCODE_ID } from "./models.js";
import { readLoginChannel, readOAuthUserId, type LoginChannel } from "./oauth-account.js";

export const ZCODE_EXTERNAL_APP_NAME = "ZCode Desktop";

export const ZCODE_AUTH_METHODS: readonly HarnessAuthMethod[] = [
  {
    id: "zcode-desktop",
    label: "Open ZCode Desktop",
    description: "Sign in inside ZCode Desktop, then click Re-check.",
    primitive: "external-app-handoff",
    supportsAddSlot: false,
    remoteSupported: false,
  },
  {
    id: "zcode-keychain-retry",
    label: "Retry Keychain Authorization",
    description: "Re-authorize read-only OS Keychain access to detect your ZCode Desktop login.",
    primitive: "external-app-handoff",
    supportsAddSlot: false,
    remoteSupported: false,
  },
];

export interface ZcodeLaunchRequest {
  command: string;
  args: string[];
  platform: NodeJS.Platform;
}

export interface ZcodeAuthDependencies {
  platform?: NodeJS.Platform;
  resolveInstallation?: (
    environment: NodeJS.ProcessEnv,
    app?: string,
    platform?: NodeJS.Platform,
  ) => Promise<ZcodeInstallation>;
  readSystemKey?: ReadSystemKey;
  launchApp?: (request: ZcodeLaunchRequest) => Promise<void> | void;
}

export interface ZcodeAuthOptions {
  environment: NodeJS.ProcessEnv;
  app?: string | undefined;
  managedRemoteHost: boolean;
  onAuthChanged: () => void;
  dependencies?: ZcodeAuthDependencies | undefined;
}

interface ActiveHandoffLogin {
  loginId: string;
  methodId: string;
  state: HarnessAuthActiveLogin["state"];
  instructions: string;
}

export interface ZcodeReadOnlyAuthObservation {
  authenticated: boolean;
  channel?: LoginChannel;
  userId?: string;
  displayLabel?: string;
  credentialAccessRequired: boolean;
  error?: string;
  installation?: ZcodeInstallation;
}

export function extractZcodeMacAppBundle(runtimePath: string): string | undefined {
  const match = /^(.*?\.app)(?:\/|$)/u.exec(runtimePath);
  return match?.[1];
}

export function buildZcodeLaunchRequest(
  target: string,
  platform: NodeJS.Platform,
): ZcodeLaunchRequest | undefined {
  if (!target.trim()) return undefined;
  if (platform === "darwin") {
    return { command: "/usr/bin/open", args: ["-a", target], platform };
  }
  if (platform === "win32") {
    return { command: target, args: [], platform };
  }
  if (platform === "linux") {
    return { command: target, args: [], platform };
  }
  return undefined;
}

function defaultLaunchApp(request: ZcodeLaunchRequest): void {
  try {
    const child = spawn(request.command, request.args, {
      detached: true,
      stdio: "ignore",
      windowsHide: request.platform === "win32",
    });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // Best-effort handoff only.
  }
}

async function readSafeDisplayLabel(
  credential: (key: string) => Promise<string>,
  channel: LoginChannel,
): Promise<string | undefined> {
  try {
    const raw = await credential(`oauth:${channel}:user_info`);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const candidate =
      (typeof parsed.displayName === "string" && parsed.displayName.trim()) ||
      (typeof parsed.username === "string" && parsed.username.trim()) ||
      undefined;
    return candidate ? candidate.slice(0, 128) : undefined;
  } catch {
    return undefined;
  }
}

export class ZcodeAuthController implements HarnessAuthCapability {
  readonly #environment: NodeJS.ProcessEnv;
  readonly #app: string | undefined;
  readonly #managedRemoteHost: boolean;
  readonly #platform: NodeJS.Platform;
  readonly #onAuthChanged: () => void;
  readonly #resolveInstallation: NonNullable<ZcodeAuthDependencies["resolveInstallation"]>;
  readonly #readSystemKey: ReadSystemKey;
  readonly #launchApp: NonNullable<ZcodeAuthDependencies["launchApp"]>;
  #activeLogin: ActiveHandoffLogin | undefined;
  #disposed = false;

  constructor(options: ZcodeAuthOptions) {
    this.#environment = { ...options.environment };
    this.#app = options.app;
    this.#managedRemoteHost = options.managedRemoteHost;
    this.#platform = options.dependencies?.platform ?? process.platform;
    this.#onAuthChanged = options.onAuthChanged;
    this.#resolveInstallation = options.dependencies?.resolveInstallation ?? resolveInstallation;
    this.#readSystemKey = options.dependencies?.readSystemKey ?? readSystemCredentialKey;
    this.#launchApp = options.dependencies?.launchApp ?? defaultLaunchApp;
  }

  async handle(params: HarnessAuthParams): Promise<HarnessAuthStatus> {
    if (this.#disposed) {
      throw new Error("ZCode auth capability is disposed");
    }
    switch (params.action) {
      case "status":
        return this.#buildStatus(
          params.refresh === true ? { access: "retry", requestedAt: performance.now() } : {},
        );
      case "loginStart":
        return this.#handleLoginStart(params.methodId);
      case "loginStatus":
        return this.#handleLoginStatus(params.loginId);
      case "loginSubmit":
        throw new Error("ZCode authentication completes inside ZCode Desktop");
      case "loginCancel":
        if (this.#activeLogin?.loginId === params.loginId) {
          this.#activeLogin = undefined;
        }
        return this.#buildStatus({});
      case "switchAccount":
        throw new Error("Switch accounts directly inside ZCode Desktop, then click Re-check");
      case "logout":
        throw new Error("Sign out directly inside ZCode Desktop, then click Re-check");
    }
  }

  dispose(): void {
    this.#disposed = true;
    this.#activeLogin = undefined;
  }

  /** Strictly read-only observation reusing `credentials.ts` without writing credentials or Keychain. */
  async #observeReadOnly(keyOptions: ReadSystemKeyOptions): Promise<ZcodeReadOnlyAuthObservation> {
    let installation: ZcodeInstallation;
    try {
      installation = await this.#resolveInstallation(this.#environment, this.#app, this.#platform);
    } catch (error) {
      return {
        authenticated: false,
        credentialAccessRequired: false,
        error:
          error instanceof ZcodeError
            ? error.message
            : "ZCode Desktop installation could not be located",
      };
    }

    try {
      const credential = await readCredentials(
        installation,
        this.#environment,
        this.#readSystemKey,
        keyOptions,
      );
      const channel = await readLoginChannel(credential);
      if (!channel) {
        return {
          authenticated: false,
          credentialAccessRequired: false,
          installation,
        };
      }
      const [userId, displayLabel] = await Promise.all([
        readOAuthUserId(credential, channel).catch(() => undefined),
        readSafeDisplayLabel(credential, channel),
      ]);
      return {
        authenticated: true,
        channel,
        ...(userId ? { userId } : {}),
        ...(displayLabel ? { displayLabel } : {}),
        credentialAccessRequired: false,
        installation,
      };
    } catch (error) {
      if (error instanceof ZcodeCredentialError) {
        return {
          authenticated: false,
          credentialAccessRequired: error.code === "credentialAccessRequired",
          error: error.message,
          installation,
        };
      }
      return {
        authenticated: false,
        credentialAccessRequired: false,
        error:
          error instanceof Error && error.message
            ? error.message.slice(0, 512)
            : "Failed to inspect ZCode Desktop credentials",
        installation,
      };
    }
  }

  async #buildStatus(keyOptions: ReadSystemKeyOptions): Promise<HarnessAuthStatus> {
    const observation = await this.#observeReadOnly(keyOptions);
    const accountId = observation.channel ? `zcode:${observation.channel}` : "zcode:desktop";
    const accounts: HarnessAuthAccount[] = observation.authenticated
      ? [
          {
            id: accountId,
            label: observation.displayLabel ?? ZCODE_EXTERNAL_APP_NAME,
            ...(observation.channel ? { provider: observation.channel } : {}),
            authKind: "external-app",
            active: true,
            switchable: false,
            removable: false,
          },
        ]
      : [];

    if (observation.authenticated && this.#activeLogin?.state === "waiting") {
      this.#activeLogin = { ...this.#activeLogin, state: "succeeded" };
    }

    const activeLogin: HarnessAuthActiveLogin | undefined = this.#activeLogin
      ? {
          loginId: this.#activeLogin.loginId,
          methodId: this.#activeLogin.methodId,
          primitive: "external-app-handoff",
          state: this.#activeLogin.state,
          instructions: this.#activeLogin.instructions,
        }
      : undefined;

    return harnessAuthStatusSchema.parse({
      harnessId: ZCODE_ID,
      mode: "external-app",
      externalAppName: ZCODE_EXTERNAL_APP_NAME,
      authenticated: observation.authenticated,
      ...(observation.authenticated ? { activeAccountId: accountId } : {}),
      accounts,
      methods: [...ZCODE_AUTH_METHODS],
      ...(activeLogin ? { activeLogin } : {}),
      ...(observation.error ? { error: observation.error.slice(0, 512) } : {}),
    });
  }

  async #handleLoginStart(methodId: string): Promise<HarnessAuthStatus> {
    if (methodId === "zcode-keychain-retry") {
      this.#activeLogin = undefined;
      this.#onAuthChanged();
      return this.#buildStatus({ access: "retry", requestedAt: performance.now() });
    }

    if (methodId !== "zcode-desktop") {
      throw new Error(`Unsupported ZCode login method: ${methodId}`);
    }

    let launched = false;
    if (!this.#managedRemoteHost) {
      let target: string | undefined;
      try {
        const installation = await this.#resolveInstallation(
          this.#environment,
          this.#app,
          this.#platform,
        );
        target =
          this.#platform === "darwin"
            ? (extractZcodeMacAppBundle(installation.runtime) ?? this.#app ?? "ZCode")
            : installation.runtime;
      } catch {
        target = this.#platform === "darwin" ? this.#app?.trim() || "ZCode" : undefined;
      }
      const request = target ? buildZcodeLaunchRequest(target, this.#platform) : undefined;
      if (request) {
        try {
          await this.#launchApp(request);
          launched = true;
        } catch {
          // Best-effort launch only.
        }
      }
    }

    const instructions = this.#managedRemoteHost
      ? "Open ZCode Desktop directly on the Host computer, sign in there, then click Re-check."
      : launched
        ? "Opened ZCode Desktop. Sign in inside ZCode Desktop, then click Re-check."
        : "Open ZCode Desktop on this computer, sign in inside the app, then click Re-check.";

    this.#activeLogin = {
      loginId: randomUUID(),
      methodId: "zcode-desktop",
      state: "waiting",
      instructions,
    };

    return this.#buildStatus({});
  }

  async #handleLoginStatus(loginId: string): Promise<HarnessAuthStatus> {
    if (this.#activeLogin && this.#activeLogin.loginId !== loginId) {
      throw new Error("No matching active ZCode handoff session");
    }
    this.#onAuthChanged();
    const status = await this.#buildStatus({ access: "retry", requestedAt: performance.now() });
    if (this.#activeLogin?.state === "succeeded") {
      const finished = this.#activeLogin;
      setImmediate(() => {
        if (this.#activeLogin === finished) {
          this.#activeLogin = undefined;
        }
      });
    }
    return status;
  }
}
