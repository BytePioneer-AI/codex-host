import { writeFile, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  discoverHostClientChannel,
  isHostClientChannelOnline,
  normalizeCodexEnvironment,
} from "@codexhost/desktop-control";
import { AppServerHost } from "./app-server-host.js";
import {
  CodexIsolationConfigError,
  canonicalCodexHome,
  codexAuthSlotsDirectory,
  codexHomeEnvironment,
  resolveCodexHome,
  sameCanonicalCodexHome,
  type CodexHomeResolution,
} from "./codex-isolation.js";
import { createProductionExternalThreadStore } from "./external-thread-repository.js";
import { installedHarnessPluginOptions } from "./installed-harness-plugins.js";
import { hasLauncherManagedUpdateRuntime, prepareDelegationRuntime } from "./run-host-runtime.js";
import { isCodexIsolationRpcMethod, type UpdateRunningTask } from "@codexhost/shared-contracts";
import { createHostUpdateCoordinator } from "./update-coordinator.js";
import { mergeUpdateRunningTasks } from "./update-recovery-manifest.js";
import { readUpdateBackgroundStagingPreference } from "./update-rpc.js";
import { HostReleaseAnnouncement } from "./release-announcement.js";
import { HostProductTelemetry } from "./product-telemetry.js";
import { prepareLocalCodex } from "./native-account-host.js";
import { startClientChannelServer } from "./client-channel-server.js";
import { startConsoleControlServer } from "./console-control-server.js";
import { SharedThreadOwner } from "./shared-thread-owner.js";
import { DelegatedThreadActivity } from "./delegated-thread-activity.js";
import { nativeRelaySession } from "./native-relay.js";
import { sharedHostDesktop } from "./shared-host-desktop.js";
import type { DelegationControlRegistration } from "./delegation-types.js";
import { watchRemoteListenerSupervisor } from "./remote-listener-supervisor.js";
import { ModelPriceCatalog, defaultModelPriceDirectory } from "./model-prices.js";
import { AnnualReportService } from "./annual-report.js";
import { UsageStatistics } from "./usage-statistics.js";
import {
  createRemoteControlAppServerPlan,
  publishRemoteControlAppServerDescriptor,
} from "./remote-control-app-server.js";
import { createRemoteAppServerWebSocketListener } from "./remote-app-server.js";
import { HarnessAvailabilityCache } from "./availability-cache.js";
import { HarnessAccountInspectionCache } from "./harness-accounts.js";

/** Rust owns the process tree. This owner outlives every Web/Desktop connection. */
export async function runSharedHostService(
  arguments_: string[],
  environment: NodeJS.ProcessEnv,
  runtimeUrl: string,
): Promise<number> {
  const { values } = parseArgs({
    args: arguments_,
    options: {
      data: { type: "string" },
      plugins: { type: "string" },
      "codex-home": { type: "string" },
      "codex-home-source": { type: "string" },
      "stock-codex": { type: "string" },
      "ready-file": { type: "string" },
      stop: { type: "boolean" },
      reason: { type: "string" },
    },
  });
  if (!values.data || !path.isAbsolute(values.data))
    throw new Error("Shared Host requires an absolute data directory");
  const dataDirectory = values.data;
  const ready = async (message: string) => {
    const file = values["ready-file"];
    if (!file) return;
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, message, { mode: 0o600, flag: "wx" });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
  };
  const directory = path.join(values.data, "client-hosts");
  const existing = await discoverHostClientChannel(directory);
  if (values.stop) {
    if (!existing || !(await isHostClientChannelOnline(existing))) {
      process.stdout.write("Shared Host is not running\n");
      return 0;
    }
    if (existing.owner !== "service") throw new Error("Refusing to stop a Desktop-owned Host");
    const response = await fetch(`http://127.0.0.1:${existing.port}/v1/shutdown`, {
      method: "POST",
      redirect: "error",
      headers: { authorization: `Bearer ${existing.token}`, "content-type": "application/json" },
      body: JSON.stringify(values.reason ? { reason: values.reason } : {}),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error("Host did not confirm shutdown; do not retry automatically");
    const { result } = (await response.json()) as { result: { runningTasks?: number } };
    process.stdout.write(
      typeof result.runningTasks === "number" && result.runningTasks > 0
        ? `Shared Host stopped; interrupted ${result.runningTasks} running task(s)\n`
        : "Shared Host stopped\n",
    );
    return 0;
  }
  if (existing && (await isHostClientChannelOnline(existing))) {
    if (existing.owner !== "service") {
      await ready("A Desktop-owned Host is running; update and restart it first\n");
      return 1;
    }
    const requestedCodexHome =
      values["codex-home"]?.trim() || normalizeCodexEnvironment(environment).CODEX_HOME?.trim();
    if (requestedCodexHome) {
      if (existing.nativeCodexHome) {
        const [requestedCanonical, runningCanonical] = await Promise.all([
          canonicalCodexHome(requestedCodexHome),
          canonicalCodexHome(existing.nativeCodexHome),
        ]);
        if (!sameCanonicalCodexHome(requestedCanonical, runningCanonical)) {
          await ready(
            `A Shared Host is already running with Codex directory ${runningCanonical}, which does not match requested ${requestedCanonical}. Restart CodexHost services to apply the new Codex directory.\n`,
          );
          return 1;
        }
      } else if (values["codex-home-source"] === "isolated") {
        await ready(
          "An older Shared Host is running without Codex data isolation support; restart CodexHost services first.\n",
        );
        return 1;
      }
    }
    await ready("ready\n");
    return 0;
  }
  let codexResolution: CodexHomeResolution;
  try {
    codexResolution = await resolveCodexHome({
      dataDirectory: values.data,
      environment,
      cliCodexHome: values["codex-home"],
      cliCodexHomeSource: values["codex-home-source"],
      ignorePersistedToggle: environment.CODEXHOST_REMOTE_SSH_MANAGED === "1",
    });
  } catch (error) {
    if (error instanceof CodexIsolationConfigError) {
      await ready(`${error.message}\n`);
      return 1;
    }
    throw error;
  }
  const env = {
    ...codexHomeEnvironment(environment, codexResolution),
    CODEXHOST_DATA_DIR: values.data,
  };
  const store = createProductionExternalThreadStore(env, {
    projectScopeKey: codexResolution.scopeKey,
  });
  try {
    await store.initialize();
  } catch (error) {
    await ready(
      `Shared Host could not acquire its store: ${error instanceof Error ? error.message : "initialization failed"}\n`,
    );
    return 1;
  }
  const prices = new ModelPriceCatalog({
    directory: defaultModelPriceDirectory(env),
    diagnose: (message) => process.stderr.write(`${message}\n`),
  });
  void prices.start();
  const usageStatistics = new UsageStatistics({
    directory: path.join(defaultModelPriceDirectory(env), "usage-statistics"),
    prices,
    staleAfterMs: 20_000,
    cacheScopes: {
      "codex-usage": {
        scopeKey: codexResolution.scopeKey,
        expectedSourcePrefix: codexResolution.effectiveHome,
      },
    },
    diagnose: (message) => process.stderr.write(`${message}\n`),
  });
  const annualReport = new AnnualReportService({
    usageStatistics,
    dataDirectory: defaultModelPriceDirectory(env),
    diagnose: (message) => process.stderr.write(`${message}\n`),
  });
  usageStatistics.scheduleWarmup();
  try {
    return await prepareDelegationRuntime({
      environment: env,
      createHost: async (delegationEnvironment, _register, registry) => {
        const remote = createRemoteControlAppServerPlan({
          arguments: ["app-server"],
          environment: delegationEnvironment,
          hostRuntimePath: environment.CODEXHOST_HOST_RUNTIME_PATH ?? "",
        });
        const hostEnvironment = remote?.environment ?? delegationEnvironment;
        // The same native scope/account control serves every Desktop connection.
        // Web-only use does not start stock Codex or depend on it being installed.
        const official = await prepareLocalCodex({
          stockCodexPath: values["stock-codex"] ?? "",
          arguments: remote?.officialArguments ?? ["app-server"],
          environment: hostEnvironment,
          diagnosticOutput: process.stderr,
          deferStart: true,
          remoteControl: remote !== null,
          authSlotsDir: codexAuthSlotsDirectory(dataDirectory, codexResolution.scopeKey),
        });
        const owner = new SharedThreadOwner();
        const delegatedThreadActivity = new DelegatedThreadActivity();
        const desktops = new Set<AppServerHost>();
        const desktopRuns = new Set<Promise<number>>();
        let delegation: DelegationControlRegistration | undefined;
        const installed = installedHarnessPluginOptions(hostEnvironment, false, runtimeUrl);
        const runtimePath = hostEnvironment.CODEXHOST_HOST_RUNTIME_PATH;
        let runningTasksCount = (): number => 0;
        let runningTasksList = (): readonly UpdateRunningTask[] => [];
        let refreshRunningTasks = (): Promise<void> => Promise.resolve();
        const activeWorkListeners = new Set<() => void>();
        const updateCoordinator =
          runtimePath && hasLauncherManagedUpdateRuntime(hostEnvironment, runtimePath)
            ? createHostUpdateCoordinator({
                hostRuntimePath: runtimePath,
                environment: hostEnvironment,
                runningTaskCount: () => runningTasksCount(),
                runningTasks: () => runningTasksList(),
                refreshRunningTasks: () => refreshRunningTasks(),
                onActiveWorkChanged: (listener) => {
                  activeWorkListeners.add(listener);
                  return () => {
                    activeWorkListeners.delete(listener);
                  };
                },
                diagnose: (error) =>
                  process.stderr.write(
                    `codexhost restartWhenIdle failed: ${error instanceof Error ? error.message : String(error)}\n`,
                  ),
                background: { enabled: true },
                readBackgroundStagingEnabled: () =>
                  readUpdateBackgroundStagingPreference(hostEnvironment),
              })
            : undefined;
        const releaseAnnouncement = new HostReleaseAnnouncement(
          fileURLToPath(runtimeUrl),
          hostEnvironment,
        );
        const productTelemetry = new HostProductTelemetry({
          runtimePath: fileURLToPath(runtimeUrl),
          environment: hostEnvironment,
        });
        if (hostEnvironment.CODEXHOST_REMOTE_SSH_MANAGED === "1") {
          productTelemetry.recordSurface("ssh-remote");
        }
        productTelemetry.start();
        const availabilityCache = new HarnessAvailabilityCache(
          path.join(env.CODEXHOST_DATA_DIR, "cache", "harness-availability-v1.json"),
        );
        // One Account snapshot cache: the forced refresh of any connection notifies every other.
        const accountInspections = new HarnessAccountInspectionCache();
        const host = new AppServerHost({
          watchRebindRegistry: registry,
          stockCodexPath: values["stock-codex"] ?? "",
          arguments: [],
          environment: hostEnvironment,
          desktopInput: owner.input,
          desktopOutput: owner.output,
          diagnosticOutput: process.stderr,
          externalOnly: true,
          harnessEnablementWritable: true,
          desktopConnected: () => desktops.size > 0,
          mappingStore: store,
          closeMappingStoreOnExit: false,
          delegatedThreadActivity,
          officialRuntimeScope: official.officialRuntimeScope,
          codexRuntimeControl: official.codexRuntimeControl,
          accountControl: official.accountControl,
          officialRateLimits: official.accountRateLimits,
          ...(official.codexAuth ? { codexAuth: official.codexAuth } : {}),
          subscribeCodexAuthChanged: official.subscribeCodexAuthChanged,
          broadcastCodexAuthChanged: official.broadcastCodexAuthChanged,
          modelPrices: prices,
          usageStatistics,
          annualReport,
          releaseAnnouncement,
          productTelemetry,
          availabilityCache,
          accountInspections,
          codexHomeResolution: codexResolution,
          ...(updateCoordinator ? { updateCoordinator } : {}),
          ...installed,
          ...(values.plugins
            ? (() => {
                const resolvedPlugins = path.resolve(values.plugins);
                const knownSharedRoots = new Set([
                  path.resolve(installed.pluginRoots[0] ?? ""),
                  path.resolve(path.dirname(fileURLToPath(runtimeUrl)), "..", "adapters"),
                ]);
                return {
                  pluginRoots: [values.plugins, ...installed.pluginRoots.slice(1)],
                  sharedPluginRoots: knownSharedRoots.has(resolvedPlugins) ? [values.plugins] : [],
                };
              })()
            : {}),
          onDelegationApi: (api) => {
            delegation = api;
            return registry.register(api, { harnessCatalog: true });
          },
        });
        runningTasksList = () =>
          mergeUpdateRunningTasks([host, ...desktops].map((instance) => instance.runningTasks()));
        refreshRunningTasks = async () => {
          await Promise.allSettled(
            [host, ...desktops].map((instance) => instance.refreshUnobservedActiveSubagents()),
          );
        };
        runningTasksCount = () =>
          new Set([
            ...official.officialRuntimeScope.owner.activeThreadIds,
            ...[host, ...desktops].flatMap((owner) => owner.runningThreadIds()),
          ]).size + (host.hostExtensions?.activeOperationCount() ?? 0);
        const notifyActiveWorkChanged = () => {
          for (const listener of [...activeWorkListeners]) listener();
        };
        const unsubscribeHostActivity = host.subscribeActiveWorkChanged(notifyActiveWorkChanged);
        const running = host.run();
        let stopping = false;
        let admissionClosed = false;
        const beginShutdown = () => {
          admissionClosed = true;
          owner.beginShutdown();
          host.beginShutdown();
          for (const desktop of desktops) desktop.beginShutdown();
        };
        const closeAll = () => {
          for (const desktop of desktops) desktop.close();
          host.close();
          owner.close();
        };
        const stop = async (stopOptions?: { reason?: string }) => {
          if (stopping) return;
          stopping = true;
          beginShutdown();
          const intent = updateCoordinator?.resolvePendingUpdateIntent
            ? await updateCoordinator.resolvePendingUpdateIntent()
            : (updateCoordinator?.pendingUpdateIntent?.() ?? null);
          const isUpdateShutdown = stopOptions?.reason === "update" || intent !== null;
          if (isUpdateShutdown) {
            const nowMs = Date.now();
            const desktopList = [...desktops];
            const desktopSnapshots = await Promise.all(
              desktopList.map((desktop) =>
                desktop.captureInterruptedThreadsSnapshot(nowMs).catch(() => []),
              ),
            );
            const desktopExternalThreads = desktopList.flatMap((desktop) =>
              desktop.claimExternalThreadsForUpdateShutdown(),
            );
            await host
              .prepareForUpdateShutdown({
                fromVersion: intent?.fromVersion ?? "0.0.0",
                toVersion: intent?.toVersion ?? "0.0.0",
                autoResume: intent?.autoResume ?? true,
                dataDirectory: env.CODEXHOST_DATA_DIR,
                additionalThreads: desktopSnapshots.flat(),
                additionalExternalThreads: desktopExternalThreads,
              })
              .catch((error: unknown) => {
                process.stderr.write(
                  `codexhost update recovery shutdown failed: ${error instanceof Error ? error.message : String(error)}\n`,
                );
              });
          }
          closeAll();
        };
        const onSignal = () => {
          void stop();
        };
        void running.catch(onSignal);
        const desktopOptions = {
          environment: hostEnvironment,
          runtimeUrl,
          stockCodex: values["stock-codex"] ?? "",
          official,
          owner,
          sharedExternalStoreOwner: host.sharedExternalStoreOwner(),
          delegatedThreadActivity,
          sharedArtifacts: host.artifacts,
          hostExtensions: host.hostExtensions,
          store,
          prices,
          releaseAnnouncement,
          productTelemetry,
          availabilityCache,
          accountInspections,
          codexHomeResolution: codexResolution,
          ...(updateCoordinator ? { updateCoordinator } : {}),
          delegation: () => delegation,
          register: (api: DelegationControlRegistration) => registry.register(api),
          connected: desktops,
          running: desktopRuns,
          onActiveWorkChanged: notifyActiveWorkChanged,
        };
        let channel: Awaited<ReturnType<typeof startClientChannelServer>> | undefined;
        let console: Awaited<ReturnType<typeof startConsoleControlServer>> | undefined;
        let remoteListener: ReturnType<typeof createRemoteAppServerWebSocketListener> | undefined;
        const supervisor = watchRemoteListenerSupervisor({
          onLost: onSignal,
          supervisorRequired: true,
        });
        process.once("SIGTERM", onSignal);
        process.once("SIGINT", onSignal);
        try {
          channel = await startClientChannelServer({
            environment: env,
            owner: "service",
            nativeCodexHome: official.officialRuntimeScope.permanentHome,
            nativeCodexHomeSource: codexResolution.source,
            nativeCodexHomeScope: codexResolution.scopeKey,
            nativeSession: (streams) => nativeRelaySession(official.officialRuntimeScope, streams),
            externalSession: (streams) => owner.createSession(streams),
            shutdown: {
              isStopping: () => stopping || admissionClosed,
              beginStop: beginShutdown,
              runningTasks: () => runningTasksCount(),
              stop,
            },
            desktopSession: (streams, request) =>
              sharedHostDesktop(desktopOptions, streams, request),
            target: {
              clientEvents: host.clientEvents,
              handleClientRequest: (method, params, requestOptions) =>
                host.handleClientRequest(method, params, requestOptions),
              clientSnapshot: (id, snapshotOptions) => host.clientSnapshot(id, snapshotOptions),
              followNativeThread: (id) => host.followNativeThread(id),
              respondClient: (input) => host.respondClient(input),
            },
            peerDelegation: (params) => registry.handlePeerDelegationChannelRequest(params),
            watchSets: registry,
            peerWatchNudge: (params) => {
              const result = registry.handlePeerWatchNudgeChannelRequest(params);
              host.observeRemotePeerEvent(params);
              return result;
            },
          });
          console = await startConsoleControlServer({
            environment: env,
            nativeCodexHomeScope: codexResolution.scopeKey,
            target: {
              clientEvents: host.clientEvents,
              handleConsoleRequest: (method, params) =>
                (method.startsWith("codexhost/update/") ||
                method.startsWith("codexhost/extensions/") ||
                method.startsWith("codexhost/harness/enablement/") ||
                isCodexIsolationRpcMethod(method)
                  ? host
                  : ([...desktops].at(-1) ?? host)
                ).handleConsoleRequest(method, params),
            },
          });
          if (remote) {
            remoteListener = createRemoteAppServerWebSocketListener({
              socketPath: remote.pipePath,
              diagnosticOutput: process.stderr,
              createSession: (streams) => sharedHostDesktop(desktopOptions, streams),
            });
            await remoteListener.listen();
            await publishRemoteControlAppServerDescriptor(remote);
          }
          await ready("ready\n");
          return await running;
        } finally {
          unsubscribeHostActivity();
          await availabilityCache.flush();
          productTelemetry.close();
          updateCoordinator?.dispose?.();
          supervisor.close();
          process.removeListener("SIGTERM", onSignal);
          process.removeListener("SIGINT", onSignal);
          stopping = true;
          closeAll();
          await Promise.allSettled([channel?.close(), console?.close(), remoteListener?.close()]);
          try {
            await running;
            await Promise.allSettled([...desktopRuns]);
          } finally {
            owner.output.end();
            await official.close();
          }
        }
      },
    });
  } finally {
    usageStatistics.close();
    prices.close();
    await store.close();
  }
}
