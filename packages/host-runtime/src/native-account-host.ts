import { constants } from "node:fs";
import { access, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { Writable } from "node:stream";
import {
  environmentValue,
  isExecutableFile,
  LAUNCHER_EXECUTABLE_ENV,
} from "@codexhost/harness-discovery";
import {
  projectCodexRateLimitSnapshotToCredits,
  projectCodexRateLimitsToCredits,
} from "@codexhost/protocol-core";
import {
  currentCodexAccountFromOfficialRead,
  SingleNativeCodexAccount,
  type CodexAccountControl,
} from "./account/codex-account-control.js";
import { CodexAuthController } from "./account/codex-auth.js";
import { AccountRateLimits } from "./codex-runtime/account-rate-limits.js";
import { OfficialStartupError } from "./official-process-lifecycle.js";
import { officialEnvironment } from "./app-server-host.js";
import { OfficialRuntimeScope } from "./codex-runtime/official-runtime-scope.js";
import { createOwnedLoopbackBackend } from "./codex-runtime/owned-official-backends.js";
import {
  discoverOfficialCodexExecutable,
  isCodexDesktopPath,
  resolveOfficialCodexExecutable,
} from "./codex-runtime/command.js";
import {
  needsOfficialRemoteControlDisabled,
  officialAppServerEnvironment,
} from "./official-remote-control.js";
import {
  DESKTOP_CONTEXT_ENV,
  desktopBrowserMcpArguments,
  isHostBootstrapDiscoveryVariable,
  withoutDesktopContext,
} from "./desktop-context-environment.js";
import {
  assertCodexRuntimeFilesPresent,
  captureCodexRuntimeFiles,
  codexRuntimeFilesChanged,
  hasRemovedCodexRuntimeFiles,
  type CodexRuntimeFile,
} from "./codex-runtime/backend-files.js";

interface NativeStartup {
  stockCodexPath: string;
  arguments: string[];
  environment: NodeJS.ProcessEnv;
}

export interface OfficialCodexRuntimeControl {
  currentStartup(): {
    readonly stockCodexPath: string;
    readonly fromDesktop: boolean;
    readonly environment: NodeJS.ProcessEnv;
  };
  /** Update the resolved Codex executable and retire an idle backend so it takes effect without restarting the Host. */
  applyDiscoveredExecutable(
    nextPath: string,
    options?: {
      readonly forceRestartIdle?: boolean;
      readonly fromDesktop?: boolean;
      readonly expectedPath?: string;
    },
  ): Promise<{ readonly applied: boolean; readonly reason?: "activeWork" }>;
  /** Retire a running idle official backend before an in-place binary upgrade. */
  stopIfIdle(): Promise<{ readonly stopped: boolean; readonly reason?: "activeWork" }>;
}

export interface CodexAuthChangedEvent {
  readonly liveChanged: boolean;
  readonly source?: unknown;
}

export interface PreparedLocalCodex {
  officialRuntimeScope: OfficialRuntimeScope;
  accountControl: CodexAccountControl;
  accountRateLimits: AccountRateLimits;
  codexRuntimeControl: OfficialCodexRuntimeControl;
  codexAuth?: CodexAuthController;
  subscribeCodexAuthChanged(listener: (event: CodexAuthChangedEvent) => void): () => void;
  broadcastCodexAuthChanged(event: CodexAuthChangedEvent): void;
  /** Record Desktop's invocation and scope runtime context to its live attachment. */
  configureStartup(input: NativeStartup, attachment: AbortSignal): Promise<void>;
  close(): Promise<void>;
}

function desktopContextChanged(current: NativeStartup, next: NativeStartup): boolean {
  return DESKTOP_CONTEXT_ENV.some((key) => current.environment[key] !== next.environment[key]);
}

function argumentsChanged(current: readonly string[], next: readonly string[]): boolean {
  return (
    current.length !== next.length || current.some((argument, index) => argument !== next[index])
  );
}

function startupChanged(current: NativeStartup, next: NativeStartup): boolean {
  return (
    current.stockCodexPath !== next.stockCodexPath ||
    argumentsChanged(current.arguments, next.arguments) ||
    desktopContextChanged(current, next)
  );
}

function withDesktopContext(startup: NativeStartup, desktop: NodeJS.ProcessEnv): NativeStartup {
  const environment = withoutDesktopContext(startup.environment);
  for (const key of DESKTOP_CONTEXT_ENV) {
    const value = desktop[key];
    if (value !== undefined) environment[key] = value;
  }
  return { ...startup, environment };
}

/** Resolve aliases even when the last directories have not been created yet. */
export async function canonicalCodexHome(home: string): Promise<string> {
  const absolute = path.resolve(home);
  try {
    return await realpath(absolute);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    const parent = path.dirname(absolute);
    if (parent === absolute) throw error;
    return path.join(await canonicalCodexHome(parent), path.basename(absolute));
  }
}

export async function prepareLocalCodex(input: {
  stockCodexPath: string;
  arguments: string[];
  environment: NodeJS.ProcessEnv;
  diagnosticOutput: Writable;
  /** Shared service: Web-only use need not start the official Codex process. */
  deferStart?: boolean;
  /** A direct stdio Desktop owns this backend without a shared-service attachment. */
  directDesktop?: boolean;
  /** Remote Control retains its supplied arguments and first-invocation-only configuration. */
  remoteControl?: boolean;
  /** Optional auth slots directory for local Codex multi-account management. */
  authSlotsDir?: string;
  /** Optional override for official Codex discovery (used in tests). */
  discoverOfficialCodex?: typeof discoverOfficialCodexExecutable;
}): Promise<PreparedLocalCodex> {
  const sharedCodexHome = await canonicalCodexHome(path.join(homedir(), ".codex"));
  const home = await canonicalCodexHome(
    input.environment.CODEX_HOME ?? path.join(homedir(), ".codex"),
  );
  await mkdir(home, { recursive: true });
  const sharedDesktop = input.deferStart && !input.remoteControl;
  const startupFile =
    sharedDesktop && input.environment.CODEXHOST_DATA_DIR
      ? path.join(input.environment.CODEXHOST_DATA_DIR, "official-startup-v1.json")
      : undefined;
  let startup: NativeStartup = {
    stockCodexPath: input.stockCodexPath,
    arguments: sharedDesktop
      ? ["-c", "features.code_mode_host=true", "app-server"]
      : [...input.arguments],
    environment: input.deferStart ? withoutDesktopContext(input.environment) : input.environment,
  };
  let startupFromDesktop = isCodexDesktopPath(input.stockCodexPath);
  if (startupFile) {
    try {
      const saved = JSON.parse(await readFile(startupFile, "utf8"));
      if (
        typeof saved.stockCodexPath === "string" &&
        path.isAbsolute(saved.stockCodexPath) &&
        Array.isArray(saved.arguments) &&
        saved.arguments.every((argument: unknown) => typeof argument === "string")
      ) {
        const savedExecutable = await access(saved.stockCodexPath, constants.X_OK).then(
          () => saved.stockCodexPath,
          () => "",
        );
        startup.stockCodexPath = input.stockCodexPath || savedExecutable;
        if (!input.stockCodexPath && savedExecutable) {
          startupFromDesktop = isCodexDesktopPath(savedExecutable);
        }
        startup.arguments = saved.arguments;
      }
    } catch {
      // Missing or damaged startup records use the baseline invocation.
    }
  }
  const discoverCodex = input.discoverOfficialCodex ?? discoverOfficialCodexExecutable;
  if (startup.stockCodexPath) {
    startup.stockCodexPath =
      (await resolveOfficialCodexExecutable(startup.stockCodexPath, input.environment)) ?? "";
    if (!startup.stockCodexPath) startupFromDesktop = false;
  } else {
    const discovered = await discoverCodex("", input.environment);
    startup.stockCodexPath = discovered.executablePath ?? "";
    startupFromDesktop = discovered.source === "desktop";
  }
  const desktopStartups = new Map<AbortSignal, NativeStartup>();
  const nextStartup = () => [...desktopStartups.values()].at(-1) ?? startup;
  const remoteControlScope = (desktopAttached = desktopStartups.size > 0) => ({
    codexHome: home,
    sharedCodexHome,
    remoteControlBridge: input.remoteControl === true,
    desktopAttached: input.directDesktop === true || desktopAttached,
  });
  let runningRemoteControlDisabled = false;
  const registrationChanged = () =>
    runningRemoteControlDisabled !== needsOfficialRemoteControlDisabled(remoteControlScope());
  const effectiveStartup = (): NativeStartup => {
    const next = nextStartup();
    // An older attachment can outlive a failed first launch and its subsequent recovery.
    return input.remoteControl && next !== startup
      ? withDesktopContext(startup, next.environment)
      : next;
  };
  const hostLauncherExecutable = environmentValue(input.environment, LAUNCHER_EXECUTABLE_ENV);
  const hostDiscoveryEntries = Object.entries(input.environment).filter(([key]) =>
    isHostBootstrapDiscoveryVariable(key),
  );
  const withHostDiscoveryEnvironment = (environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
    const result: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(environment)) {
      if (!isHostBootstrapDiscoveryVariable(key)) result[key] = value;
    }
    for (const [key, value] of hostDiscoveryEntries) {
      if (value !== undefined) result[key] = value;
    }
    return result;
  };
  let startupQueue = Promise.resolve();
  let startupFileQueue = Promise.resolve();
  let running: NativeStartup | undefined;
  let lastAttemptedStartup: NativeStartup | undefined;
  let startupConfigured = false;
  let backendFiles: CodexRuntimeFile[] = [];
  let missingExecutablePath: string | undefined;
  let clearedMissingExecutable = false;
  function recordStartupFile(options?: { readonly logFailure?: boolean }): Promise<void> {
    if (!startupFile) return Promise.resolve();
    const targetFile = startupFile;
    const write = startupFileQueue.then(async () => {
      const snapshot = startup;
      if (!snapshot.stockCodexPath) return;
      try {
        await mkdir(path.dirname(targetFile), { recursive: true });
        await writeFile(
          targetFile,
          JSON.stringify({
            stockCodexPath: snapshot.stockCodexPath,
            arguments: snapshot.arguments,
          }),
          { mode: 0o600 },
        );
      } catch {
        if (options?.logFailure) {
          input.diagnosticOutput.write(
            "codexhost: could not record official Codex startup arguments\n",
          );
        }
      }
    });
    startupFileQueue = write.then(
      () => undefined,
      () => undefined,
    );
    return write;
  }
  const scope = new OfficialRuntimeScope({
    permanentHome: home,
    diagnosticOutput: input.diagnosticOutput,
    // Local Desktop connections outlive a failed official backend generation.
    recovery: {},
    shouldReplaceIdleBackend: () => {
      if (!running) return false;
      if (registrationChanged() || codexRuntimeFilesChanged(backendFiles)) return true;
      if (!input.deferStart) return false;
      const next = effectiveStartup();
      return next.stockCodexPath !== "" && startupChanged(running, next);
    },
    recoverMissingExecutable: async () => {
      if (scope.closed) return false;
      const failed = lastAttemptedStartup ?? effectiveStartup();
      const failedPath = failed.stockCodexPath;
      if (!failedPath && !clearedMissingExecutable) return false;
      if (failedPath) missingExecutablePath = failedPath;
      const latestBeforeProbe = effectiveStartup().stockCodexPath;
      if (latestBeforeProbe && latestBeforeProbe !== failedPath) {
        return true;
      }
      // Never override an attached Desktop's own invocation on non-Remote-Control hosts.
      if (desktopStartups.size > 0 && !input.remoteControl) return false;
      const probeEnvironment = withHostDiscoveryEnvironment({
        ...withoutDesktopContext(input.environment),
        ...failed.environment,
      });
      const discovery = await discoverCodex("", probeEnvironment, {
        verifyExplicitExecutable: true,
      });
      if (scope.closed) return false;
      const latestAfterProbe = effectiveStartup().stockCodexPath;
      if (latestAfterProbe && latestAfterProbe !== failedPath) {
        return true;
      }
      if (desktopStartups.size > 0 && !input.remoteControl) return false;
      if (!discovery.executablePath || discovery.executablePath === failedPath) {
        return false;
      }
      startup = { ...startup, stockCodexPath: discovery.executablePath };
      startupFromDesktop = discovery.source === "desktop";
      clearedMissingExecutable = false;
      if (missingExecutablePath === failedPath) missingExecutablePath = undefined;
      await recordStartupFile();
      if (scope.closed || (desktopStartups.size > 0 && !input.remoteControl)) return false;
      input.diagnosticOutput.write(
        "codexhost: refreshed official Codex executable after missing binary\n",
      );
      return true;
    },
    createBackend: () => {
      try {
        const configuration = effectiveStartup();
        lastAttemptedStartup = configuration;
        if (!configuration.stockCodexPath)
          throw new OfficialStartupError("no compatible Codex executable found");
        backendFiles = captureCodexRuntimeFiles(configuration.stockCodexPath);
        running = configuration;
        const registration = remoteControlScope();
        runningRemoteControlDisabled = needsOfficialRemoteControlDisabled(registration);
        const childEnvironment = officialAppServerEnvironment(
          { ...officialEnvironment(configuration.environment), CODEX_HOME: home },
          registration,
        );
        const backend = createOwnedLoopbackBackend({
          stockCodexPath: configuration.stockCodexPath,
          cwd: home,
          arguments: [
            ...configuration.arguments,
            ...desktopBrowserMcpArguments(configuration.environment),
          ],
          environment: childEnvironment,
        });
        startupConfigured = true;
        // Before the first successful start, a failed backend may release this provisional choice.
        void backend.closed.then(() => {
          startupConfigured = false;
        });
        return backend;
      } catch (error) {
        startupConfigured = false;
        throw error;
      }
    },
  });
  // controlRequest requires an initialized client on this same owned backend.
  // This connection only reads native identity; it does not own authentication.
  const identityReader = scope.owner.attachManagement(async () => {});
  identityReader.configure({
    clientInfo: { name: "codexhost_identity_reader", version: "1" },
    capabilities: { experimentalApi: true },
  });
  try {
    if (!input.deferStart) await scope.start();
  } catch (error) {
    await scope.close();
    identityReader.close();
    throw error;
  }
  let current: ReturnType<typeof currentCodexAccountFromOfficialRead> = null;
  const snapshot = () => ({
    version: 2 as const,
    currentAccountId: current?.accountId ?? null,
    phase: scope.gate.phase,
    revision: scope.gate.revision,
    accounts: current ? [current] : [],
  });
  const accounts = new SingleNativeCodexAccount(snapshot, async () => {
    await scope.start();
    const response = await scope.owner.controlRequest("account/read", { refreshToken: false });
    if (response.error) throw new Error("Official Account read failed");
    current = currentCodexAccountFromOfficialRead(response.result);
    return snapshot();
  });
  const pinnedExecutableMissing = (candidatePath?: string): boolean => {
    if (!startup.stockCodexPath) return true;
    if (missingExecutablePath === startup.stockCodexPath) return true;
    if (
      backendFiles[0]?.path === startup.stockCodexPath &&
      hasRemovedCodexRuntimeFiles(backendFiles)
    ) {
      return true;
    }
    return (
      candidatePath !== undefined &&
      !isExecutableFile(startup.stockCodexPath, process.platform) &&
      isExecutableFile(candidatePath, process.platform)
    );
  };
  const remoteInvocationPinned = () =>
    input.remoteControl === true && (startupConfigured || scope.owner.hasStartedSuccessfully);

  async function applyStartup(configuration: NativeStartup, attachment: AbortSignal) {
    if (!input.deferStart || scope.closed || attachment.aborted) return;
    let resolved: NativeStartup | undefined;
    if (!remoteInvocationPinned()) {
      const stockCodexPath = await resolveOfficialCodexExecutable(
        configuration.stockCodexPath,
        configuration.environment,
      );
      if (scope.closed || attachment.aborted) return;
      if (!remoteInvocationPinned()) {
        if (!stockCodexPath) throw new Error("Official Codex executable is a shim or proxy");
        resolved = { ...configuration, stockCodexPath, arguments: [...configuration.arguments] };
      }
    }
    if (
      resolved === undefined &&
      remoteInvocationPinned() &&
      pinnedExecutableMissing(configuration.stockCodexPath)
    ) {
      let replacementPath: string | undefined;
      if (hostLauncherExecutable || input.discoverOfficialCodex) {
        const discovered = await discoverCodex(
          "",
          withHostDiscoveryEnvironment(startup.environment),
          {
            verifyExplicitExecutable: true,
          },
        );
        if (scope.closed || attachment.aborted) return;
        if (discovered.source === "desktop" && discovered.executablePath) {
          replacementPath = discovered.executablePath;
        }
      }
      if (!replacementPath) {
        replacementPath = await resolveOfficialCodexExecutable(
          configuration.stockCodexPath,
          configuration.environment,
        );
        if (scope.closed || attachment.aborted) return;
      }
      if (pinnedExecutableMissing(replacementPath)) {
        if (!replacementPath) throw new Error("Official Codex executable is a shim or proxy");
        // Keep the pinned Remote Control arguments and Host environment; only refresh the missing binary path.
        resolved = { ...startup, stockCodexPath: replacementPath };
      }
    }
    let next = resolved ?? startup;
    if (input.remoteControl) {
      // The listener pins the native invocation; runtime context belongs to each attached Desktop.
      next = withDesktopContext(next, configuration.environment);
      startupConfigured = true;
    }
    if (scope.closed || attachment.aborted) return;
    const current = scope.owner.running && running ? running : effectiveStartup();
    const changed =
      startupChanged(current, next) ||
      (scope.owner.running &&
        runningRemoteControlDisabled !==
          needsOfficialRemoteControlDisabled(remoteControlScope(true))) ||
      (scope.owner.running && codexRuntimeFilesChanged(backendFiles));
    const hadMissingExecutable = missingExecutablePath !== undefined;
    startup = { ...next, environment: withoutDesktopContext(next.environment) };
    startupFromDesktop = isCodexDesktopPath(next.stockCodexPath) || !input.remoteControl;
    if (next.stockCodexPath) clearedMissingExecutable = false;
    if (missingExecutablePath && missingExecutablePath !== next.stockCodexPath) {
      missingExecutablePath = undefined;
    }
    if (desktopStartups.has(attachment)) desktopStartups.delete(attachment);
    else {
      attachment.addEventListener(
        "abort",
        () => {
          if (desktopStartups.delete(attachment) && desktopStartups.size === 0)
            reconcileRegistration();
        },
        { once: true },
      );
    }
    desktopStartups.set(attachment, next);
    // The running generation owns the files it started with.
    if (scope.owner.running && (!changed || scope.owner.busyForRestart))
      assertCodexRuntimeFilesPresent(backendFiles);
    if (changed && scope.owner.generation > 0 && scope.owner.busyForRestart) {
      if (registrationChanged()) reconcileRegistration();
      input.diagnosticOutput.write(
        "codexhost: Desktop startup differs; preserving active official Codex work\n",
      );
      await recordStartupFile({ logFailure: true });
      return;
    }
    const recorded = recordStartupFile({ logFailure: true });
    try {
      if (changed && (scope.owner.generation > 0 || hadMissingExecutable)) await scope.stop();
    } finally {
      await recorded;
    }
  }
  async function applyDiscoveredExecutable(
    nextPath: string,
    options?: {
      readonly forceRestartIdle?: boolean;
      readonly fromDesktop?: boolean;
      readonly expectedPath?: string;
    },
  ): Promise<{ readonly applied: boolean; readonly reason?: "activeWork" }> {
    if (scope.closed) return { applied: false };
    // Never replace a live Desktop attachment's bundled Codex invocation.
    if (desktopStartups.size > 0) return { applied: false };
    if (
      options?.expectedPath !== undefined &&
      effectiveStartup().stockCodexPath !== options.expectedPath
    ) {
      return { applied: false };
    }
    const current = scope.owner.running && running ? running : effectiveStartup();
    const pathChanged = current.stockCodexPath !== nextPath;
    const filesChanged =
      scope.owner.running &&
      (options?.forceRestartIdle === true || codexRuntimeFilesChanged(backendFiles));
    const needsRestart = pathChanged || filesChanged;
    if (needsRestart && scope.owner.running && scope.owner.busyForRestart) {
      return { applied: false, reason: "activeWork" };
    }
    const hadMissingExecutable = missingExecutablePath !== undefined;
    if (!nextPath && current.stockCodexPath) clearedMissingExecutable = true;
    else if (nextPath) clearedMissingExecutable = false;
    startup = { ...startup, stockCodexPath: nextPath };
    startupFromDesktop = options?.fromDesktop ?? isCodexDesktopPath(nextPath);
    if (missingExecutablePath && missingExecutablePath !== nextPath) {
      missingExecutablePath = undefined;
    }
    if (needsRestart && (scope.owner.generation > 0 || hadMissingExecutable)) {
      await scope.stop();
    }
    return { applied: true };
  }

  async function stopIfIdle(): Promise<{
    readonly stopped: boolean;
    readonly reason?: "activeWork";
  }> {
    if (scope.closed) return { stopped: true };
    if (scope.owner.running && scope.owner.busyForRestart) {
      return { stopped: false, reason: "activeWork" };
    }
    if (scope.owner.running || scope.owner.generation > 0) {
      await scope.stop();
    }
    return { stopped: true };
  }

  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = startupQueue.then(operation);
    startupQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  // A resident host may receive no further requests after Desktop disconnects.
  // Turn completion alone does not cover pending RPCs or thread status changes.
  let registrationRetry: NodeJS.Timeout | undefined;
  let closing = false;
  function reconcileRegistration(): void {
    void enqueue(async () => {
      clearTimeout(registrationRetry);
      if (closing || scope.closed || !scope.owner.running || !registrationChanged()) return;
      if (scope.owner.busyForRestart) {
        registrationRetry = setTimeout(reconcileRegistration, 250);
        registrationRetry.unref();
        return;
      }
      await scope.stop();
      // Standalone Web can start lazily; an attached Desktop needs registration now.
      if (!closing && !scope.closed && desktopStartups.size > 0) await scope.start();
    }).catch(() => {
      input.diagnosticOutput.write("codexhost: could not refresh Remote Control registration\n");
    });
  }
  // An attachment can also change while the backend is still initializing.
  const unsubscribeRegistration = scope.gate.subscribe(() => {
    if (scope.gate.phase === "ready") {
      if (running && missingExecutablePath === running.stockCodexPath) {
        missingExecutablePath = undefined;
      }
      if (registrationChanged()) reconcileRegistration();
    }
  });

  const codexRuntimeControl: OfficialCodexRuntimeControl = {
    currentStartup() {
      const current = effectiveStartup();
      return {
        stockCodexPath: current.stockCodexPath,
        fromDesktop:
          desktopStartups.size > 0
            ? isCodexDesktopPath(current.stockCodexPath) || !input.remoteControl
            : startupFromDesktop,
        environment: withHostDiscoveryEnvironment(current.environment),
      };
    },
    applyDiscoveredExecutable: (nextPath, options) =>
      enqueue(() => applyDiscoveredExecutable(nextPath, options)),
    stopIfIdle: () => enqueue(() => stopIfIdle()),
  };

  const accountRateLimits = new AccountRateLimits();
  const codexAuthListeners = new Set<(event: CodexAuthChangedEvent) => void>();
  const subscribeCodexAuthChanged = (listener: (event: CodexAuthChangedEvent) => void) => {
    codexAuthListeners.add(listener);
    return () => {
      codexAuthListeners.delete(listener);
    };
  };
  const broadcastCodexAuthChanged = (event: CodexAuthChangedEvent) => {
    for (const listener of [...codexAuthListeners]) {
      try {
        listener(event);
      } catch {
        // Isolate listener failures across Host sessions.
      }
    }
  };
  const isRemoteSsh = input.environment.CODEXHOST_REMOTE_SSH_MANAGED === "1";
  const resolvedAuthSlotsDir =
    input.authSlotsDir ??
    (input.environment.CODEXHOST_DATA_DIR
      ? path.join(path.resolve(input.environment.CODEXHOST_DATA_DIR), "auth-slots")
      : undefined);
  const codexAuth =
    !isRemoteSsh && resolvedAuthSlotsDir
      ? new CodexAuthController({
          codexHome: home,
          authSlotsDir: resolvedAuthSlotsDir,
          scope,
          environment: () => codexRuntimeControl.currentStartup().environment,
          resolveCodexExecutable: async () => {
            const current = codexRuntimeControl.currentStartup();
            if (current.stockCodexPath) return current.stockCodexPath;
            return (await resolveOfficialCodexExecutable("", current.environment)) ?? undefined;
          },
          readObservedQuota: () => {
            const accountId = accounts.currentAccountId();
            if (!accountId) return null;
            const resetCredits = accountRateLimits.getResetCredits(accountId);
            const cachedCredits =
              projectCodexRateLimitSnapshotToCredits(
                accountRateLimits.getSnapshot(accountId),
                resetCredits,
              ) ?? projectCodexRateLimitsToCredits(accountRateLimits.get(accountId), resetCredits);
            if (!cachedCredits) return null;
            const cachedQuotaUpdatedAt = accountRateLimits.getObservedAt(accountId) ?? undefined;
            return {
              cachedCredits,
              ...(cachedQuotaUpdatedAt ? { cachedQuotaUpdatedAt } : {}),
            };
          },
        })
      : undefined;

  return {
    officialRuntimeScope: scope,
    accountControl: accounts,
    accountRateLimits,
    codexRuntimeControl,
    ...(codexAuth ? { codexAuth } : {}),
    subscribeCodexAuthChanged,
    broadcastCodexAuthChanged,
    configureStartup: (configuration, attachment) =>
      enqueue(() => applyStartup(configuration, attachment)),
    close: async () => {
      closing = true;
      clearTimeout(registrationRetry);
      unsubscribeRegistration();
      desktopStartups.clear();
      codexAuthListeners.clear();
      await codexAuth?.dispose();
      await scope.close();
      await startupFileQueue;
      identityReader.close();
    },
  };
}
