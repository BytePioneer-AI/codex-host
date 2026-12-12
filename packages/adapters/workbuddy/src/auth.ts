import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";

import type {
  HarnessAuthCapability,
  HarnessInspection,
  InspectHarnessInput,
} from "@codexhost/harness-adapter";
import {
  harnessAuthStatusSchema,
  type HarnessAuthAccount,
  type HarnessAuthActiveLogin,
  type HarnessAuthMethod,
  type HarnessAuthParams,
  type HarnessAuthStatus,
} from "@codexhost/shared-contracts";

import { resolveWorkBuddyLaunch } from "./command.js";
import { WORKBUDDY_DISTRIBUTIONS, type WorkBuddyDistribution } from "./distribution.js";

export const WORKBUDDY_EXTERNAL_APP_NAMES: Record<WorkBuddyDistribution, string> = {
  global: "WorkBuddy AI",
  cn: "WorkBuddy",
};

export interface WorkBuddyLaunchRequest {
  command: string;
  args: string[];
  platform: NodeJS.Platform;
}

export interface WorkBuddyAuthDependencies {
  launchApp?: (request: WorkBuddyLaunchRequest) => Promise<void> | void;
  resolveAppTarget?: (
    environment: NodeJS.ProcessEnv,
    distribution: WorkBuddyDistribution,
    platform: NodeJS.Platform,
  ) => string | undefined;
}

export interface WorkBuddyAuthOptions {
  distribution: WorkBuddyDistribution;
  environment: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  managedRemoteHost: boolean;
  inspect: (input?: InspectHarnessInput) => Promise<HarnessInspection>;
  dependencies?: WorkBuddyAuthDependencies | undefined;
}

interface ActiveHandoffLogin {
  loginId: string;
  methodId: string;
  state: HarnessAuthActiveLogin["state"];
  instructions: string;
}

function methodIdForDistribution(distribution: WorkBuddyDistribution): string {
  return distribution === "cn" ? "workbuddy-cn-desktop" : "workbuddy-desktop";
}

export function workBuddyAuthMethods(distribution: WorkBuddyDistribution): HarnessAuthMethod[] {
  const appName = WORKBUDDY_EXTERNAL_APP_NAMES[distribution];
  return [
    {
      id: methodIdForDistribution(distribution),
      label: `Open ${appName}`,
      description: `Sign in inside ${appName}, then click Re-check.`,
      primitive: "external-app-handoff",
      supportsAddSlot: false,
      remoteSupported: false,
    },
  ];
}

export function extractMacAppBundlePath(executablePath: string): string | undefined {
  const match = /^(.*?\.app)(?:\/|$)/u.exec(executablePath);
  return match?.[1];
}

export function resolveWorkBuddyDesktopTarget(
  environment: NodeJS.ProcessEnv,
  distribution: WorkBuddyDistribution,
  platform: NodeJS.Platform,
): string | undefined {
  try {
    const launch = resolveWorkBuddyLaunch(environment, { distribution, platform });
    if (platform === "darwin") {
      return (
        extractMacAppBundlePath(launch.bundle?.executable ?? launch.executable) ??
        WORKBUDDY_EXTERNAL_APP_NAMES[distribution]
      );
    }
    return launch.bundle?.executable ?? launch.executable;
  } catch {
    return platform === "darwin" ? WORKBUDDY_EXTERNAL_APP_NAMES[distribution] : undefined;
  }
}

export function buildWorkBuddyLaunchRequest(
  target: string,
  platform: NodeJS.Platform,
): WorkBuddyLaunchRequest | undefined {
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

function defaultLaunchApp(request: WorkBuddyLaunchRequest): void {
  try {
    const child = spawn(request.command, request.args, {
      detached: true,
      stdio: "ignore",
      windowsHide: request.platform === "win32",
    });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // Best-effort handoff: never fail auth status if the desktop app cannot be launched.
  }
}

export class WorkBuddyAuthController implements HarnessAuthCapability {
  readonly #distribution: WorkBuddyDistribution;
  readonly #harnessId: HarnessAuthStatus["harnessId"];
  readonly #externalAppName: string;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #platform: NodeJS.Platform;
  readonly #managedRemoteHost: boolean;
  readonly #inspect: (input?: InspectHarnessInput) => Promise<HarnessInspection>;
  readonly #launchApp: NonNullable<WorkBuddyAuthDependencies["launchApp"]>;
  readonly #resolveAppTarget: NonNullable<WorkBuddyAuthDependencies["resolveAppTarget"]>;
  #activeLogin: ActiveHandoffLogin | undefined;
  #disposed = false;

  constructor(options: WorkBuddyAuthOptions) {
    this.#distribution = options.distribution;
    this.#harnessId = WORKBUDDY_DISTRIBUTIONS[options.distribution].harnessId;
    this.#externalAppName = WORKBUDDY_EXTERNAL_APP_NAMES[options.distribution];
    this.#environment = { ...options.environment };
    this.#platform = options.platform;
    this.#managedRemoteHost = options.managedRemoteHost;
    this.#inspect = options.inspect;
    this.#launchApp = options.dependencies?.launchApp ?? defaultLaunchApp;
    this.#resolveAppTarget =
      options.dependencies?.resolveAppTarget ?? resolveWorkBuddyDesktopTarget;
  }

  async handle(params: HarnessAuthParams): Promise<HarnessAuthStatus> {
    if (this.#disposed) {
      throw new Error(`${this.#externalAppName} auth capability is disposed`);
    }
    switch (params.action) {
      case "status":
        return this.#buildStatus(params.refresh === true);
      case "loginStart":
        return this.#handleLoginStart(params.methodId);
      case "loginStatus":
        return this.#handleLoginStatus(params.loginId);
      case "loginSubmit":
        throw new Error(
          `${this.#externalAppName} authentication completes inside the desktop application`,
        );
      case "loginCancel":
        if (this.#activeLogin?.loginId === params.loginId) {
          this.#activeLogin = undefined;
        }
        return this.#buildStatus(false);
      case "switchAccount":
        throw new Error(
          `Switch accounts directly inside ${this.#externalAppName}, then click Re-check`,
        );
      case "logout":
        throw new Error(`Sign out directly inside ${this.#externalAppName}, then click Re-check`);
    }
  }

  dispose(): void {
    this.#disposed = true;
    this.#activeLogin = undefined;
  }

  #inspectionCwd(): string {
    return this.#environment.HOME ?? this.#environment.USERPROFILE ?? homedir();
  }

  async #buildStatus(refresh: boolean): Promise<HarnessAuthStatus> {
    const inspection = await this.#inspect({ cwd: this.#inspectionCwd(), refresh });
    const authenticated = inspection.status === "ready";
    const accountId = `${this.#harnessId}:desktop`;
    const accounts: HarnessAuthAccount[] = authenticated
      ? [
          {
            id: accountId,
            label: this.#externalAppName,
            authKind: "external-app",
            active: true,
            switchable: false,
            removable: false,
          },
        ]
      : [];

    if (authenticated && this.#activeLogin && this.#activeLogin.state === "waiting") {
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

    const error =
      !authenticated && inspection.error && inspection.error.code !== "authenticationRequired"
        ? inspection.error.message.slice(0, 512)
        : undefined;

    return harnessAuthStatusSchema.parse({
      harnessId: this.#harnessId,
      mode: "external-app",
      externalAppName: this.#externalAppName,
      authenticated,
      ...(authenticated ? { activeAccountId: accountId } : {}),
      accounts,
      methods: workBuddyAuthMethods(this.#distribution),
      ...(activeLogin ? { activeLogin } : {}),
      ...(error ? { error } : {}),
    });
  }

  async #handleLoginStart(methodId: string): Promise<HarnessAuthStatus> {
    const expectedMethodId = methodIdForDistribution(this.#distribution);
    if (methodId !== expectedMethodId) {
      throw new Error(`Unsupported ${this.#externalAppName} login method: ${methodId}`);
    }

    let launched = false;
    if (!this.#managedRemoteHost) {
      const target = this.#resolveAppTarget(this.#environment, this.#distribution, this.#platform);
      const request = target ? buildWorkBuddyLaunchRequest(target, this.#platform) : undefined;
      if (request) {
        try {
          await this.#launchApp(request);
          launched = true;
        } catch {
          // Best-effort launch: keep handoff instructions usable even if spawn fails.
        }
      }
    }

    const instructions = this.#managedRemoteHost
      ? `Open ${this.#externalAppName} directly on the Host computer, sign in there, then click Re-check.`
      : launched
        ? `Opened ${this.#externalAppName}. Sign in inside the app, then click Re-check.`
        : `Open ${this.#externalAppName} on this computer, sign in inside the app, then click Re-check.`;

    this.#activeLogin = {
      loginId: randomUUID(),
      methodId: expectedMethodId,
      state: "waiting",
      instructions,
    };

    return this.#buildStatus(true);
  }

  async #handleLoginStatus(loginId: string): Promise<HarnessAuthStatus> {
    if (this.#activeLogin && this.#activeLogin.loginId !== loginId) {
      throw new Error(`No matching active ${this.#externalAppName} handoff session`);
    }
    const status = await this.#buildStatus(true);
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
