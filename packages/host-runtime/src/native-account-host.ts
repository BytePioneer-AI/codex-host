import { constants } from "node:fs";
import { access, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { Writable } from "node:stream";
import { isExecutableFile } from "@codexhost/harness-discovery";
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
import { CodexLiveAccountWatch } from "./account/codex-live-account.js";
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
    /** Changes even when a new Desktop attaches at the same installation path. */
    readonly revision: number;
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
      readonly expectedRevision?: number;
    },
  ): Promise<
    | { readonly applied: true; readonly revision: number }
    | { readonly applied: false; readonly reason?: "activeWork" }
  >;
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
  const hostEnvironment = withoutDesktopContext(input.environment);
  const hostDiscoveryEntries = Object.entries(hostEnvironment).filter(([key]) =>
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
  let startupRevision = 0;
  let startupQueue = Promise.resolve();
  let startupFileQueue = Promise.resolve();
  let running: NativeStartup | undefined;
  let attemptedRevision = 0;
  let startupConfigured = false;
  let backendFiles: CodexRuntimeFile[] = [];
  const liveAccount = new CodexLiveAccountWatch(home);
  let accountReplaced = false;
  // A status clear must retain the retry target, including Desktop installs outside known bundles.
  let missingExecutable: { path: string; fromDesktop: boolean } | undefined;

  function recordStartupFile(): Promise<void> {
    if (!startupFile || !startup.stockCodexPath) return Promise.resolve();
    const targetFile = startupFile;
    const { stockCodexPath, arguments: args } = startup;
    // Recovery can run inside a queued start, so disk writes must not wait on startupQueue.
    startupFileQueue = startupFileQueue
      .then(async () => {
        await mkdir(path.dirname(targetFile), { recursive: true });
        await writeFile(targetFile, JSON.stringify({ stockCodexPath, arguments: args }), {
          mode: 0o600,
        });
      })
      .catch(() => {
        input.diagnosticOutput.write(
          "codexhost: could not record official Codex startup arguments\n",
        );
      });
    return startupFileQueue;
  }
  const scope = new OfficialRuntimeScope({
    permanentHome: home,
    diagnosticOutput: input.diagnosticOutput,
    // Local Desktop connections outlive a failed official backend generation.
    recovery: {},
    shouldReplaceIdleBackend: () => {
      if (!running) return false;
      if (liveAccount.changed()) {
        accountReplaced = true;
        return true;
      }
      if (registrationChanged() || codexRuntimeFilesChanged(backendFiles)) return true;
      if (!input.deferStart) return false;
      const next = effectiveStartup();
      return next.stockCodexPath !== "" && startupChanged(running, next);
    },
    recoverMissingExecutable: async () => {
      if (scope.closed) return false;
      // A newer invocation wins even if it was installed at the same absolute path.
      const retryCurrent = () =>
        isExecutableFile(effectiveStartup().stockCodexPath, process.platform);
      if (attemptedRevision !== startupRevision) return retryCurrent();
      const failedPath = effectiveStartup().stockCodexPath;
      if (failedPath) missingExecutable = { path: failedPath, fromDesktop: startupFromDesktop };
      // Never override an attached Desktop's own invocation on non-Remote-Control hosts.
      if (desktopStartups.size > 0 && !input.remoteControl) return false;
      const previous = failedPath ? undefined : missingExecutable;
      const discovery = await discoverCodex(previous?.path ?? "", hostEnvironment, {
        verifyExplicitExecutable: true,
        fromDesktop: previous?.fromDesktop ?? false,
      });
      if (scope.closed) return false;
      if (attemptedRevision !== startupRevision) return retryCurrent();
      if (
        !discovery.executablePath ||
        discovery.executablePath === failedPath ||
        !isExecutableFile(discovery.executablePath, process.platform)
      ) {
        return false;
      }
      startup = { ...startup, stockCodexPath: discovery.executablePath };
      startupFromDesktop = discovery.source === "desktop";
      const revision = ++startupRevision;
      missingExecutable = undefined;
      await recordStartupFile();
      if (scope.closed) return false;
      if (revision !== startupRevision) return retryCurrent();
      input.diagnosticOutput.write(
        "codexhost: refreshed official Codex executable after missing binary\n",
      );
      return true;
    },
    createBackend: () => {
      try {
        const configuration = effectiveStartup();
        attemptedRevision = startupRevision;
        if (!configuration.stockCodexPath) {
          throw new OfficialStartupError(
            missingExecutable ? "ENOENT" : "no compatible Codex executable found",
          );
        }
        backendFiles = captureCodexRuntimeFiles(configuration.stockCodexPath);
        liveAccount.capture();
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
  const pinnedExecutableMissing = () =>
    !startup.stockCodexPath ||
    missingExecutable?.path === startup.stockCodexPath ||
    (backendFiles[0]?.path === startup.stockCodexPath &&
      hasRemovedCodexRuntimeFiles(backendFiles)) ||
    !isExecutableFile(startup.stockCodexPath, process.platform);
  const remoteInvocationPinned = () =>
    input.remoteControl === true && (startupConfigured || scope.owner.hasStartedSuccessfully);

  async function applyStartup(configuration: NativeStartup, attachment: AbortSignal) {
    if (!input.deferStart || scope.closed || attachment.aborted) return;
    let resolved: NativeStartup | undefined;
    let fromDesktop = false;
    if (!remoteInvocationPinned()) {
      if (!configuration.stockCodexPath)
        throw new Error("Desktop requires an absolute native Codex executable");
      const stockCodexPath = await resolveOfficialCodexExecutable(
        configuration.stockCodexPath,
        configuration.environment,
      );
      if (scope.closed || attachment.aborted) return;
      if (!remoteInvocationPinned()) {
        if (!stockCodexPath) throw new Error("Official Codex executable is a shim or proxy");
        resolved = { ...configuration, stockCodexPath, arguments: [...configuration.arguments] };
        fromDesktop = !input.remoteControl || isCodexDesktopPath(stockCodexPath);
      }
    }
    if (!resolved && pinnedExecutableMissing()) {
      // A Desktop may trigger discovery, but cannot choose a pinned listener's replacement.
      const revision = startupRevision;
      const discovery = await discoverCodex("", hostEnvironment).catch(() => undefined);
      if (scope.closed || attachment.aborted) return;
      if (
        startupRevision === revision &&
        discovery?.executablePath &&
        isExecutableFile(discovery.executablePath, process.platform) &&
        pinnedExecutableMissing()
      ) {
        resolved = { ...startup, stockCodexPath: discovery.executablePath };
        fromDesktop = discovery.source === "desktop";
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
    if (resolved) {
      startup = { ...resolved, environment: withoutDesktopContext(resolved.environment) };
      startupFromDesktop = fromDesktop;
      if (missingExecutable?.path !== startup.stockCodexPath) missingExecutable = undefined;
    }
    startupRevision++;
    if (desktopStartups.has(attachment)) desktopStartups.delete(attachment);
    else {
      attachment.addEventListener(
        "abort",
        () => {
          if (!desktopStartups.delete(attachment)) return;
          startupRevision++;
          if (desktopStartups.size === 0) reconcileRegistration();
        },
        { once: true },
      );
    }
    desktopStartups.set(attachment, next);
    const recorded = recordStartupFile();
    try {
      if (!scope.owner.running) return;
      if (changed && !scope.owner.busyForRestart) {
        await scope.stop(scope.owner.generation);
        return;
      }
      // A pinned listener can accept Desktop context even while its replacement is unavailable.
      if (resolved) assertCodexRuntimeFilesPresent(backendFiles);
      if (changed) {
        if (registrationChanged()) reconcileRegistration();
        input.diagnosticOutput.write(
          "codexhost: Desktop startup differs; preserving active official Codex work\n",
        );
      }
    } finally {
      await recorded;
    }
  }
  const applyDiscoveredExecutable: OfficialCodexRuntimeControl["applyDiscoveredExecutable"] =
    async (nextPath, options) => {
      if (scope.closed) return { applied: false };
      // Never replace a live Desktop attachment's bundled Codex invocation.
      if (desktopStartups.size > 0) return { applied: false };
      if (options?.expectedRevision !== undefined && startupRevision !== options.expectedRevision) {
        return { applied: false };
      }
      // The package can disappear while its version is being probed or this update is queued.
      if (
        nextPath &&
        nextPath !== startup.stockCodexPath &&
        !isExecutableFile(nextPath, process.platform)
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
      const fromDesktop = options?.fromDesktop ?? isCodexDesktopPath(nextPath);
      if (nextPath !== startup.stockCodexPath || fromDesktop !== startupFromDesktop) {
        const previousPath = startup.stockCodexPath;
        // An existing CLI rejected as outdated is not a temporarily missing installation.
        missingExecutable =
          !nextPath &&
          previousPath &&
          (startupFromDesktop || !isExecutableFile(previousPath, process.platform))
            ? { path: previousPath, fromDesktop: startupFromDesktop }
            : undefined;
        startup = { ...startup, stockCodexPath: nextPath };
        startupFromDesktop = fromDesktop;
        startupRevision++;
      }
      const revision = startupRevision;
      if (needsRestart && scope.owner.running) await scope.stop(scope.owner.generation);
      return { applied: true, revision };
    };

  async function stopIfIdle(): Promise<{
    readonly stopped: boolean;
    readonly reason?: "activeWork";
  }> {
    if (scope.closed) return { stopped: true };
    if (scope.owner.running) {
      if (scope.owner.busyForRestart) return { stopped: false, reason: "activeWork" };
      await scope.stop(scope.owner.generation);
      if (scope.owner.running) return { stopped: false, reason: "activeWork" };
    } else if (scope.owner.generation > 0) {
      // An explicit upgrade must also cancel a pending automatic restart.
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
      await scope.stop(scope.owner.generation);
      // Standalone Web can start lazily; an attached Desktop needs registration now.
      if (!closing && !scope.closed && desktopStartups.size > 0) await scope.start();
    }).catch(() => {
      input.diagnosticOutput.write("codexhost: could not refresh Remote Control registration\n");
    });
  }
  // An attachment can also change while the backend is still initializing.
  const unsubscribeRegistration = scope.gate.subscribe(() => {
    if (scope.gate.phase === "ready") {
      if (running && missingExecutable?.path === running.stockCodexPath) {
        missingExecutable = undefined;
        startupRevision++;
      }
      if (registrationChanged()) reconcileRegistration();
      if (accountReplaced) {
        accountReplaced = false;
        // The cached account and limits belong to the previous process.
        broadcastCodexAuthChanged({ liveChanged: true });
      }
    }
  });

  const codexRuntimeControl: OfficialCodexRuntimeControl = {
    currentStartup() {
      const current = effectiveStartup();
      return {
        revision: startupRevision,
        stockCodexPath: current.stockCodexPath,
        fromDesktop: (desktopStartups.size > 0 && !input.remoteControl) || startupFromDesktop,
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
          diagnosticOutput: input.diagnosticOutput,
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
      try {
        await scope.close();
      } finally {
        await startupFileQueue;
        identityReader.close();
      }
    },
  };
}
