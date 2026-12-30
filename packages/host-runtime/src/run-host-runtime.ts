import { sharedNativeBackend } from "./native-relay.js";
import { RuntimeMaintenance } from "./runtime-maintenance.js";
import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import type { RuntimeLaunch, resolveHostRuntimePaths } from "./runtime-launch.js";
export { runHostRuntime, resolveHostRuntimePaths } from "./runtime-launch.js";

import { HarnessEnablementStore } from "@codexhost/harness-plugin-files";
import { UPDATE_RUNTIME_ENV } from "@codexhost/update-manager";

import {
  FileDelegationWatchSetStore,
  defaultDelegationWatchSetDirectory,
} from "./delegation-watch-set-store.js";
import { AppServerHost, officialEnvironment } from "./app-server-host.js";
import {
  codexAuthSlotsDirectory,
  codexHomeEnvironment,
  resolveCodexHome,
  type CodexHomeResolution,
} from "./codex-isolation.js";
import { prepareLocalCodex } from "./native-account-host.js";
import { SingleNativeCodexAccount } from "./account/codex-account-control.js";
import { OfficialRuntimeScope } from "./codex-runtime/official-runtime-scope.js";
import { createOwnedUnixBackend } from "./codex-runtime/owned-official-backends.js";
import { DelegationControlRegistry } from "./delegation-control-registry.js";
import {
  FileDelegationWatchStore,
  defaultDelegationWatchDirectory,
} from "./delegation-watch-store.js";
import { installedHarnessPluginOptions } from "./installed-harness-plugins.js";
import { startDelegationControlServer } from "./delegation-control-server.js";
import {
  ExternalClientRegistry,
  codexhostDataDirectory,
  defaultExternalClientsPath,
} from "./external-clients.js";
import { ClientEventLog, eventRetentionDays } from "./external-client-events.js";
import { cliCredentialsPath } from "./cli-credentials.js";
import { externalClientMcp } from "./external-client-mcp.js";
import { externalClientEventStream, externalClientRouter } from "./external-client-routes.js";
import { HostInventory } from "./host-inventory.js";
import { FileThreadRefsStore } from "./thread-refs.js";
import {
  externalClientDescriptorPath,
  externalClientPort,
  startExternalClientServer,
  type ExternalClientServer,
} from "./external-client-server.js";
import { installDelegationSkills } from "./delegation-skill.js";
import { installSidebarBrowserSkill } from "./sidebar-browser-skill.js";
import { ensureUiCardsSkill } from "./ui-cards-skill.js";
import { ensureArtifactsSkill } from "./artifacts/skill.js";
import type { DelegationControlRegistration } from "./delegation-types.js";
import { readRemoteDelegationThread } from "./remote-delegation-read.js";
import { createRemotePeerDelegationClient } from "./remote-peer-delegation.js";
import { FilePeerStartIdempotencyStore } from "./peer-start-idempotency-store.js";
import {
  DELEGATION_CLI_NODE_PATH_ENV,
  DELEGATION_CLI_PATH_ENV,
  DELEGATION_RUNTIME_ENDPOINT_ENV,
  DELEGATION_RUNTIME_TOKEN_ENV,
} from "./delegation-types.js";
import { createProductionExternalThreadStore } from "./external-thread-repository.js";
import { SharedThreadOwner } from "./shared-thread-owner.js";
import { DelegatedThreadActivity } from "./delegated-thread-activity.js";
import { startClientChannelServer } from "./client-channel-server.js";
import {
  SharedThreadBridge,
  connectSharedThreads,
  sharedThreadSocketPath,
} from "./shared-thread-bridge.js";
import {
  createRemoteControlAppServerPlan,
  publishRemoteControlAppServerDescriptor,
} from "./remote-control-app-server.js";
import {
  createRemoteAppServerWebSocketListener,
  isRemoteUnixListenerInvocation,
  officialListenerArgumentsForRemoteListener,
  prepareRemoteAppServerSocketDirectory,
  remoteAppServerSocketPath,
  remoteUnixListenerUrl,
} from "./remote-app-server.js";
import { watchRemoteListenerSupervisor } from "./remote-listener-supervisor.js";
import { remoteOfficialAppServerSocketPath } from "./remote-official-app-server.js";
import { startConsoleControlServer } from "./console-control-server.js";
import { consoleEntrypoint, createHostConsoleOpener } from "./console-opener.js";
import { createHostDesktopShellOpener } from "./desktop-shell-opener.js";
import { createHostWebOpener } from "./web-opener.js";
import type { UpdateRunningTask } from "@codexhost/shared-contracts";
import { createHostUpdateCoordinator } from "./update-coordinator.js";
import { readUpdateBackgroundStagingPreference } from "./update-rpc.js";
import { HostReleaseAnnouncement } from "./release-announcement.js";
import { HostProductTelemetry } from "./product-telemetry.js";
import { ModelPriceCatalog, defaultModelPriceDirectory } from "./model-prices.js";
import { AnnualReportService } from "./annual-report.js";
import { UsageStatistics } from "./usage-statistics.js";
import {
  connectLocalSharedExternalHost,
  sharedHostLauncherPath,
  sharedHostDataDirectory,
} from "./local-shared-host.js";
import { HarnessAvailabilityCache } from "./availability-cache.js";

export const MANAGED_REMOTE_APP_SERVER_PROCESS_TITLE = "codexhost remote app-server listener";

export function createRemoteOfficialAppServerPlan(
  arguments_: readonly string[],
  desktopControlSocketPath: string,
  token?: string,
): {
  socketPath: string;
  listenerArguments: string[];
} {
  const socketPath = remoteOfficialAppServerSocketPath(desktopControlSocketPath, token);
  return {
    socketPath,
    listenerArguments: officialListenerArgumentsForRemoteListener(arguments_, socketPath),
  };
}

export function hasLauncherManagedUpdateRuntime(
  environment: NodeJS.ProcessEnv,
  hostRuntimePath?: string,
): boolean {
  if (!environment[UPDATE_RUNTIME_ENV.launcherPid]) return false;
  const npmPackageRoot = environment[UPDATE_RUNTIME_ENV.npmPackageRoot];
  if (!npmPackageRoot || !hostRuntimePath) return true;
  const extendedPrefix = "\\\\?\\";
  const windows =
    process.platform === "win32" ||
    npmPackageRoot.startsWith(extendedPrefix) ||
    hostRuntimePath.startsWith(extendedPrefix);
  const paths = windows ? path.win32 : path;
  const packageRoot = windows ? ordinaryWindowsUpdatePath(npmPackageRoot) : npmPackageRoot;
  const runtime = windows ? ordinaryWindowsUpdatePath(hostRuntimePath) : hostRuntimePath;
  if (!paths.isAbsolute(packageRoot) || !paths.isAbsolute(runtime)) return false;
  const runtimePackageRoot = paths.dirname(paths.dirname(paths.normalize(runtime)));
  return paths.relative(packageRoot, runtimePackageRoot) === "";
}

function ordinaryWindowsUpdatePath(value: string): string {
  return value.replace(/^\\\\\?\\UNC\\/iu, "\\\\").replace(/^\\\\\?\\(?=[a-z]:[\\/])/iu, "");
}

function remoteSharedHostLaunch(
  runtime: string | undefined,
  environment: NodeJS.ProcessEnv,
  stockCodex: string,
) {
  if (!runtime) throw new Error("Shared Host runtime path is unavailable");
  return {
    launcher: sharedHostLauncherPath(runtime, environment),
    runtime,
    stockCodex,
    dataDirectory: sharedHostDataDirectory(environment),
    ...(environment.CODEX_HOME ? { codexHome: environment.CODEX_HOME } : {}),
  };
}

/** New SSH external Threads always require the independent owner, including source launches. */
export function createRemoteSharedExternalBridge(
  runtime: string | undefined,
  environment: NodeJS.ProcessEnv,
  stockCodex: string,
): SharedThreadBridge {
  return new SharedThreadBridge({
    connect: async () =>
      connectLocalSharedExternalHost(remoteSharedHostLaunch(runtime, environment, stockCodex)),
    delegateCreates: true,
    diagnose: (error) => process.stderr.write(`codexhost shared external Host: ${String(error)}\n`),
  });
}

/**
 * The CLI stays the native Launcher. npm packages ship no Node, so the Launcher
 * runs the delegation CLI with the Node that started this npm installation.
 */
export function delegationCliEnvironment(
  environment: NodeJS.ProcessEnv,
  hostRuntimePath?: string,
): Record<string, string> {
  let packagedCli: string | undefined;
  if (hostRuntimePath && path.isAbsolute(hostRuntimePath)) {
    const candidate = path.resolve(
      path.dirname(hostRuntimePath),
      "../bin",
      process.platform === "win32" ? "codexhost.exe" : "codexhost",
    );
    try {
      if (statSync(candidate).isFile()) packagedCli = candidate;
    } catch {
      /* Source-only runtimes may have no packaged Launcher. */
    }
  }
  const cliPath =
    environment[DELEGATION_CLI_PATH_ENV] ??
    environment[UPDATE_RUNTIME_ENV.launcherExecutable] ??
    packagedCli;
  const nodePath =
    environment[DELEGATION_CLI_NODE_PATH_ENV] ??
    environment[UPDATE_RUNTIME_ENV.npmNodePath] ??
    (packagedCli && cliPath === packagedCli ? process.execPath : undefined);
  return {
    ...(cliPath ? { [DELEGATION_CLI_PATH_ENV]: cliPath } : {}),
    ...(nodePath && path.isAbsolute(nodePath) ? { [DELEGATION_CLI_NODE_PATH_ENV]: nodePath } : {}),
  };
}

export async function prepareDelegationRuntime(input: {
  environment: NodeJS.ProcessEnv;
  hostRuntimePath?: string;
  createHost(
    environment: NodeJS.ProcessEnv,
    onDelegationApi: (api: DelegationControlRegistration) => (() => void) | undefined,
    registry: DelegationControlRegistry,
  ): Promise<number>;
}): Promise<number> {
  const diagnoseWatch = (error: unknown) =>
    process.stderr.write(
      `codexhost delegation watch: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
  const events = new ClientEventLog({
    directory: path.join(codexhostDataDirectory(input.environment), "client-events"),
    retentionDays: eventRetentionDays(input.environment),
  });
  const registry = new DelegationControlRegistry({
    remoteRead: (request) => readRemoteDelegationThread(input.environment, request),
    remotePeer: createRemotePeerDelegationClient(input.environment),
    peerStartStore: new FilePeerStartIdempotencyStore(
      path.join(codexhostDataDirectory(input.environment), "peer-delegation-requests"),
    ),
    diagnose: diagnoseWatch,
    watchSetStore: new FileDelegationWatchSetStore(
      defaultDelegationWatchSetDirectory(input.environment),
      diagnoseWatch,
    ),
    watchStore: new FileDelegationWatchStore(
      defaultDelegationWatchDirectory(input.environment),
      diagnoseWatch,
    ),
    refs: new FileThreadRefsStore(
      path.join(codexhostDataDirectory(input.environment), "thread-refs"),
    ),
    clientEvents: events,
    environment: input.environment,
  });
  const token = randomBytes(32).toString("hex");
  const inventory = new HostInventory(input.environment);
  const server = await startDelegationControlServer({
    token,
    api: registry,
    watchApi: registry,
    inventory,
    environment: input.environment,
  });
  const externalServer = await startExternalClients(
    input.environment,
    registry,
    events,
    inventory,
  ).then(
    (started) => {
      if (started)
        process.stderr.write(`codexhost external clients: listening on ${started.endpoint}\n`);
      return started;
    },
    (error: unknown) => {
      process.stderr.write(`codexhost external clients: ${String(error)}\n`);
      return undefined;
    },
  );
  const environment = {
    ...input.environment,
    ...delegationCliEnvironment(input.environment, input.hostRuntimePath),
    [DELEGATION_RUNTIME_ENDPOINT_ENV]: server.endpoint,
    [DELEGATION_RUNTIME_TOKEN_ENV]: token,
  };
  await installDelegationSkills({ environment: input.environment })
    .then((results) => {
      for (const result of results) {
        if (result.status === "conflict") {
          process.stderr.write(
            `codexhost delegation Skill conflict: preserving user-managed file at ${result.path}\n`,
          );
        }
      }
    })
    .catch((error) => {
      process.stderr.write(`codexhost delegation Skill installation failed: ${String(error)}\n`);
    });
  await installSidebarBrowserSkill({ environment: input.environment })
    .then((result) => {
      if (result.status === "conflict") {
        process.stderr.write(
          `codexhost browser Skill conflict: preserving user-managed file at ${result.path}\n`,
        );
      }
    })
    .catch((error) => {
      process.stderr.write(`codexhost browser Skill installation failed: ${String(error)}\n`);
    });
  await ensureUiCardsSkill({ environment: input.environment }).catch((error) => {
    process.stderr.write(`codexhost ui Skill installation failed: ${String(error)}\n`);
  });
  await ensureArtifactsSkill({ environment: input.environment }).catch((error) => {
    process.stderr.write(`codexhost artifacts Skill installation failed: ${String(error)}\n`);
  });
  try {
    return await input.createHost(environment, (value) => registry.register(value), registry);
  } finally {
    registry.close();
    await externalServer?.close();
    await server.close();
  }
}

async function startExternalClients(
  environment: NodeJS.ProcessEnv,
  registry: DelegationControlRegistry,
  events: ClientEventLog,
  inventory: HostInventory,
): Promise<ExternalClientServer | undefined> {
  const port = externalClientPort(environment);
  if (port === undefined) return undefined;
  const cliToken = `chc_${randomBytes(32).toString("base64url")}`;
  const clients = new ExternalClientRegistry(defaultExternalClientsPath(environment), cliToken);
  const route = externalClientRouter({
    api: registry,
    watchApi: registry,
    events,
    inventory,
    environment,
  });
  return startExternalClientServer({
    port,
    clients,
    route,
    streams: {
      "/v1/events": externalClientEventStream(events, clients),
      "/mcp": externalClientMcp(route),
    },
    descriptorPath: externalClientDescriptorPath(environment),
    cliCredentials: { path: cliCredentialsPath(environment), token: cliToken },
    diagnose: (message) => process.stderr.write(`codexhost external clients: ${message}\n`),
  });
}

/**
 * Exposes the Desktop-facing Host to the local console while it runs. Only the
 * Launcher-started local Host does; the channel is best effort.
 */
async function runWithConsoleControl(
  host: AppServerHost,
  enabled: boolean,
  environment: NodeJS.ProcessEnv,
  registry: DelegationControlRegistry,
  codexResolution?: CodexHomeResolution,
): Promise<number> {
  const control = enabled
    ? await startConsoleControlServer({
        target: host,
        environment,
        nativeCodexHomeScope: codexResolution?.scopeKey,
      }).catch((error: unknown) => {
        process.stderr.write(
          `codexhost Host Runtime: console channel unavailable: ${error instanceof Error ? error.message : String(error)}\n`,
        );
        return undefined;
      })
    : undefined;
  const clients = enabled
    ? await startClientChannelServer({
        target: host,
        ...(codexResolution
          ? {
              nativeCodexHome: codexResolution.effectiveHome,
              nativeCodexHomeSource: codexResolution.source,
              nativeCodexHomeScope: codexResolution.scopeKey,
            }
          : {}),
        peerDelegation: (params) => registry.handlePeerDelegationChannelRequest(params),
        watchSets: registry,
        peerWatchNudge: (params) => {
          const result = registry.handlePeerWatchNudgeChannelRequest(params);
          host.observeRemotePeerEvent(params);
          return result;
        },
        environment,
      }).catch((error: unknown) => {
        process.stderr.write(
          `codexhost Host Runtime: client channel unavailable: ${error instanceof Error ? error.message : String(error)}\n`,
        );
        return undefined;
      })
    : undefined;
  try {
    return await host.run();
  } finally {
    await clients?.close().catch(() => undefined);
    await control?.close().catch(() => undefined);
  }
}

export async function runFullHostRuntime(
  input: RuntimeLaunch,
  stockCodexPath: string,
  {
    packaged: hostRuntimePath,
    maintenance: maintenanceRuntimePath,
  }: ReturnType<typeof resolveHostRuntimePaths>,
): Promise<number> {
  const isRemoteSsh =
    isRemoteUnixListenerInvocation(input.arguments) ||
    input.environment.CODEXHOST_REMOTE_SSH_MANAGED === "1";
  const codexResolution = isRemoteSsh
    ? undefined
    : await resolveCodexHome({
        dataDirectory: codexhostDataDirectory(input.environment),
        environment: input.environment,
      });
  const baseEnvironment = codexResolution
    ? codexHomeEnvironment(input.environment, codexResolution)
    : input.environment;
  const runtimeMaintenance = maintenanceRuntimePath
    ? new RuntimeMaintenance({
        runtimePath: maintenanceRuntimePath,
        remote: isRemoteUnixListenerInvocation(input.arguments),
        environment: baseEnvironment,
      })
    : undefined;
  // One price table per runtime; it refreshes in the background and never blocks startup.
  const modelPrices = new ModelPriceCatalog({
    directory: defaultModelPriceDirectory(baseEnvironment),
    diagnose: (message) => process.stderr.write(`codexhost Host Runtime: ${message}\n`),
  });
  void modelPrices.start();
  const usageStatistics = new UsageStatistics({
    directory: path.join(defaultModelPriceDirectory(baseEnvironment), "usage-statistics"),
    prices: modelPrices,
    staleAfterMs: 20_000,
    ...(codexResolution
      ? {
          cacheScopes: {
            "codex-usage": {
              scopeKey: codexResolution.scopeKey,
              expectedSourcePrefix: codexResolution.effectiveHome,
            },
          },
        }
      : {}),
    diagnose: (message) => process.stderr.write(`codexhost Host Runtime: ${message}\n`),
  });
  const annualReport = new AnnualReportService({
    usageStatistics,
    dataDirectory: defaultModelPriceDirectory(input.environment),
    diagnose: (message) => process.stderr.write(`codexhost Host Runtime: ${message}\n`),
  });
  usageStatistics.scheduleWarmup();
  let readRunningTasks: () => readonly UpdateRunningTask[] = () => [];
  let refreshRunningTasks: () => Promise<void> = () => Promise.resolve();
  const ownedUpdateCoordinator =
    !input.updateCoordinator &&
    hostRuntimePath &&
    hasLauncherManagedUpdateRuntime(input.environment, hostRuntimePath)
      ? createHostUpdateCoordinator({
          hostRuntimePath,
          environment: input.environment,
          runningTasks: () => readRunningTasks(),
          refreshRunningTasks: () => refreshRunningTasks(),
          background: { enabled: true },
          readBackgroundStagingEnabled: () =>
            readUpdateBackgroundStagingPreference(input.environment),
        })
      : undefined;
  const updateCoordinator = input.updateCoordinator ?? ownedUpdateCoordinator;
  const releaseAnnouncement = maintenanceRuntimePath
    ? new HostReleaseAnnouncement(maintenanceRuntimePath, input.environment)
    : undefined;
  const productTelemetry = new HostProductTelemetry({
    runtimePath: maintenanceRuntimePath,
    environment: input.environment,
  });
  productTelemetry.recordSurface(
    isRemoteUnixListenerInvocation(input.arguments) ||
      input.environment.CODEXHOST_REMOTE_SSH_MANAGED === "1"
      ? "ssh-remote"
      : "codex-desktop",
  );
  productTelemetry.start();
  const announcementOptions = {
    ...(releaseAnnouncement ? { releaseAnnouncement } : {}),
    productTelemetry,
  };
  // Only a Launcher-started local Host can open the console on this machine.
  // The development entry does not pass its URL; the Launcher still exports the path.
  const consoleHostRuntimePath = hostRuntimePath ?? input.environment.CODEXHOST_HOST_RUNTIME_PATH;
  const consoleEntry =
    consoleHostRuntimePath &&
    path.isAbsolute(consoleHostRuntimePath) &&
    input.environment.CODEXHOST_LAUNCHER_EXECUTABLE &&
    input.environment.CODEXHOST_REMOTE_SSH_MANAGED !== "1"
      ? consoleEntrypoint(consoleHostRuntimePath)
      : null;
  const consoleOpener = consoleEntry
    ? createHostConsoleOpener({ entrypoint: consoleEntry, environment: input.environment })
    : undefined;

  const runBody = async (): Promise<number> => {
    if (!isRemoteUnixListenerInvocation(input.arguments)) {
      const webOpener = createHostWebOpener(baseEnvironment);
      const desktopShellOpener = createHostDesktopShellOpener(baseEnvironment);
      const remoteControlPlan = createRemoteControlAppServerPlan({
        arguments: input.arguments,
        environment: baseEnvironment,
        ...(hostRuntimePath ? { hostRuntimePath } : {}),
      });
      const environment = remoteControlPlan?.environment ?? baseEnvironment;
      return prepareDelegationRuntime({
        environment,
        ...(hostRuntimePath ? { hostRuntimePath } : {}),
        createHost: async (delegationEnvironment, onDelegationApi, registry) => {
          const official = await prepareLocalCodex({
            stockCodexPath,
            arguments: remoteControlPlan?.officialArguments ?? input.arguments,
            environment: delegationEnvironment,
            diagnosticOutput: process.stderr,
            authSlotsDir: codexResolution
              ? codexAuthSlotsDirectory(
                  codexhostDataDirectory(delegationEnvironment),
                  codexResolution.scopeKey,
                )
              : path.join(codexhostDataDirectory(delegationEnvironment), "auth-slots"),
            remoteControl: remoteControlPlan !== null,
            directDesktop:
              remoteControlPlan === null && baseEnvironment.CODEXHOST_REMOTE_SSH_MANAGED !== "1",
          });
          const shared = {
            officialRuntimeScope: official.officialRuntimeScope,
            codexRuntimeControl: official.codexRuntimeControl,
            accountControl: official.accountControl,
            officialRateLimits: official.accountRateLimits,
            ...(official.codexAuth ? { codexAuth: official.codexAuth } : {}),
            subscribeCodexAuthChanged: official.subscribeCodexAuthChanged,
            broadcastCodexAuthChanged: official.broadcastCodexAuthChanged,
          };
          if (!remoteControlPlan) {
            const availabilityCache = new HarnessAvailabilityCache(
              path.join(
                codexhostDataDirectory(delegationEnvironment),
                "cache",
                "harness-availability-v1.json",
              ),
            );
            try {
              const host = new AppServerHost({
                harnessEnablementWritable: process.platform === "win32",
                ...(runtimeMaintenance ? { runtimeMaintenance } : {}),
                modelPrices,
                usageStatistics,
                annualReport,
                availabilityCache,
                ...(codexResolution ? { codexHomeResolution: codexResolution } : {}),
                ...(process.platform !== "win32"
                  ? {
                      sharedThreads: new SharedThreadBridge({
                        connect: () => connectSharedThreads(delegationEnvironment),
                        delegateCreates: false,
                        diagnose: (error) =>
                          process.stderr.write(`codexhost shared Threads: ${String(error)}\n`),
                      }),
                    }
                  : {}),
                stockCodexPath,
                arguments: input.arguments,
                environment: delegationEnvironment,
                ...shared,
                ...installedHarnessPluginOptions(
                  delegationEnvironment,
                  false,
                  input.hostRuntimeUrl,
                ),
                watchRebindRegistry: registry,
                onDelegationApi,
                ...announcementOptions,
                ...(updateCoordinator ? { updateCoordinator } : {}),
                ...(consoleOpener ? { consoleOpener } : {}),
                ...(webOpener ? { webOpener } : {}),
                ...(desktopShellOpener ? { desktopShellOpener } : {}),
              });
              readRunningTasks = () => host.runningTasks();
              refreshRunningTasks = () => host.refreshUnobservedActiveSubagents();
              void host.hostExtensions?.seedDefaultDesktopExtensions(
                undefined,
                delegationEnvironment,
              );
              return await runWithConsoleControl(
                host,
                consoleOpener !== undefined,
                delegationEnvironment,
                registry,
                codexResolution,
              );
            } finally {
              await availabilityCache.flush();
              productTelemetry.close();
              await official.close();
            }
          }
          const mappingStore = createProductionExternalThreadStore(delegationEnvironment, {
            ...(codexResolution ? { projectScopeKey: codexResolution.scopeKey } : {}),
          });
          const delegatedThreadActivity = new DelegatedThreadActivity();
          const availabilityCache = new HarnessAvailabilityCache(
            path.join(
              codexhostDataDirectory(delegationEnvironment),
              "cache",
              "harness-availability-v1.json",
            ),
          );
          let listener: ReturnType<typeof createRemoteAppServerWebSocketListener> | undefined;
          try {
            await mappingStore.initialize();
            const common = {
              watchRebindRegistry: registry,
              harnessEnablementWritable: false,
              stockCodexPath,
              environment: delegationEnvironment,
              availabilityCache,
              ...(codexResolution ? { codexHomeResolution: codexResolution } : {}),
              ...shared,
              ...installedHarnessPluginOptions(delegationEnvironment, false, input.hostRuntimeUrl),
              mappingStore,
              closeMappingStoreOnExit: false,
              delegatedThreadActivity,
              ...announcementOptions,
              ...(updateCoordinator ? { updateCoordinator } : {}),
              ...(consoleOpener ? { consoleOpener } : {}),
              ...(webOpener ? { webOpener } : {}),
              ...(desktopShellOpener ? { desktopShellOpener } : {}),
            };
            const roomLocks = new Map<string, Promise<unknown>>();
            const host = new AppServerHost({
              ...(runtimeMaintenance ? { runtimeMaintenance } : {}),
              modelPrices,
              usageStatistics,
              annualReport,
              ...common,
              remoteControlGroupRooms: { locks: roomLocks, primary: true },
              arguments: input.arguments,
              // Every Remote Control client shares this backend and Mapping Store.
              onDelegationApi: (api) => registry.register(api, { harnessCatalog: true }),
            });
            listener = createRemoteAppServerWebSocketListener({
              socketPath: remoteControlPlan.pipePath,
              diagnosticOutput: process.stderr,
              createSession: ({ input: desktopInput, output: desktopOutput, diagnosticOutput }) =>
                new AppServerHost({
                  ...(runtimeMaintenance ? { runtimeMaintenance } : {}),
                  modelPrices,
                  usageStatistics,
                  annualReport,
                  ...common,
                  remoteControlGroupRooms: { locks: roomLocks, primary: false },
                  sharedSchedules: host.schedules,
                  sharedUiCards: host.uiCards,
                  sharedArtifacts: host.artifacts,
                  hostExtensions: host.hostExtensions,
                  arguments: [],
                  desktopInput,
                  desktopOutput,
                  diagnosticOutput,
                  onDelegationApi: (api) => registry.register(api),
                }),
            });
            await listener.listen();
            await publishRemoteControlAppServerDescriptor(remoteControlPlan);
            void host.hostExtensions?.seedDefaultDesktopExtensions(
              undefined,
              delegationEnvironment,
            );
            // Official failure/replacement must never close this listener or external Harnesses.
            return await runWithConsoleControl(
              host,
              consoleOpener !== undefined,
              delegationEnvironment,
              registry,
              codexResolution,
            );
          } finally {
            await availabilityCache.flush();
            productTelemetry.close();
            try {
              await listener?.close();
            } finally {
              try {
                await official.close();
              } finally {
                await mappingStore.close();
              }
            }
          }
        },
      });
    }

    if (process.platform === "win32") {
      throw new Error("Remote Unix app-server listener is unavailable on Windows");
    }
    const listenUrl = remoteUnixListenerUrl(input.arguments);
    if (!listenUrl) throw new Error("Remote app-server listener URL is unavailable");
    return prepareDelegationRuntime({
      environment: input.environment,
      ...(hostRuntimePath ? { hostRuntimePath } : {}),
      createHost: async (delegationEnvironment, _onDelegationApi, registry) => {
        const socketPath = remoteAppServerSocketPath(delegationEnvironment, listenUrl);
        const officialPlan = createRemoteOfficialAppServerPlan(input.arguments, socketPath);
        const shareNative = delegationEnvironment.CODEXHOST_SSH_NATIVE_HOST === "shared";
        const officialRuntimeScope = new OfficialRuntimeScope({
          permanentHome: path.resolve(
            delegationEnvironment.CODEX_HOME ?? path.join(homedir(), ".codex"),
          ),
          diagnosticOutput: process.stderr,
          // The listener outlives Desktop connections and Shim reuses it on
          // reconnect, so a failed official generation must be replaced here.
          recovery: {},
          createBackend: () =>
            shareNative
              ? sharedNativeBackend(
                  remoteSharedHostLaunch(
                    maintenanceRuntimePath,
                    delegationEnvironment,
                    stockCodexPath,
                  ),
                )
              : createOwnedUnixBackend({
                  stockCodexPath,
                  arguments: officialPlan.listenerArguments,
                  socketPath: officialPlan.socketPath,
                  environment: officialEnvironment(delegationEnvironment),
                  diagnosticOutput: process.stderr,
                }),
        });
        const accountControl = new SingleNativeCodexAccount(() => ({
          version: 2,
          currentAccountId: "remote-native",
          phase: officialRuntimeScope.gate.phase,
          revision: officialRuntimeScope.gate.revision,
          accounts: [{ accountId: "remote-native", label: "Remote native Codex Account" }],
        }));
        const mappingStore = createProductionExternalThreadStore(delegationEnvironment);
        await mappingStore.initialize();
        const availabilityCache = new HarnessAvailabilityCache(
          path.join(
            codexhostDataDirectory(delegationEnvironment),
            "cache",
            "harness-availability-v1.json",
          ),
        );
        const sharedOwner = new SharedThreadOwner();
        let sharedDelegation: DelegationControlRegistration | undefined;
        const externalHost = new AppServerHost({
          ...(runtimeMaintenance ? { runtimeMaintenance } : {}),
          modelPrices,
          usageStatistics,
          annualReport,
          availabilityCache,
          stockCodexPath,
          arguments: [],
          environment: delegationEnvironment,
          desktopInput: sharedOwner.input,
          desktopOutput: sharedOwner.output,
          diagnosticOutput: process.stderr,
          externalOnly: true,
          harnessEnablementWritable: false,
          sharedHarnessEnablement: new HarnessEnablementStore({
            CODEXHOST_DATA_DIR: sharedHostDataDirectory(delegationEnvironment),
          }),
          ...announcementOptions,
          sharedThreads: createRemoteSharedExternalBridge(
            maintenanceRuntimePath,
            delegationEnvironment,
            stockCodexPath,
          ),
          ...installedHarnessPluginOptions(delegationEnvironment, true, input.hostRuntimeUrl),
          mappingStore,
          closeMappingStoreOnExit: false,
          officialRuntimeScope,
          accountControl,
          onDelegationApi: (api) => {
            sharedDelegation = api;
            return registry.register(api, { harnessCatalog: true });
          },
        });
        const externalRunning = externalHost.run();
        const sharedListener = createRemoteAppServerWebSocketListener({
          socketPath: sharedThreadSocketPath(delegationEnvironment),
          diagnosticOutput: process.stderr,
          createSession: (streams) => sharedOwner.createSession(streams),
        });
        const listener = createRemoteAppServerWebSocketListener({
          socketPath,
          diagnosticOutput: process.stderr,
          createSession: ({ input: desktopInput, output: desktopOutput, diagnosticOutput }) => {
            return new AppServerHost({
              ...(runtimeMaintenance ? { runtimeMaintenance } : {}),
              modelPrices,
              usageStatistics,
              annualReport,
              availabilityCache,
              ...(sharedDelegation ? { sharedDelegation } : {}),
              sharedArtifacts: externalHost.artifacts,
              hostExtensions: externalHost.hostExtensions,
              sharedThreads: new SharedThreadBridge({
                connect: async () => sharedOwner.connect(),
                delegateCreates: true,
                ownsNativeSections: true,
                diagnose: (error) =>
                  diagnosticOutput.write(`codexhost shared Threads: ${String(error)}\n`),
              }),
              stockCodexPath,
              arguments: [],
              environment: delegationEnvironment,
              desktopInput,
              desktopOutput,
              diagnosticOutput,
              ...installedHarnessPluginOptions(delegationEnvironment, true, input.hostRuntimeUrl),
              mappingStore,
              closeMappingStoreOnExit: false,
              officialRuntimeScope,
              listenerOwnsOfficialStartup: shareNative,
              accountControl,
              onDelegationApi: (api) => registry.register(api),
              ...announcementOptions,
              ...(updateCoordinator ? { updateCoordinator } : {}),
            });
          },
        });

        const stop = (): void => {
          void listener.close();
        };
        void externalRunning.then(stop, stop);
        // Desktop's reconnect cleanup can kill the Shim supervisor and stock Codex
        // while this retitled listener survives. An unsupervised listener must
        // close normally and release its socket instead of lingering or crashing
        // on its closed diagnostic pipes.
        let supervisorLost = false;
        const supervisor = watchRemoteListenerSupervisor({
          onLost: (reason) => {
            supervisorLost = true;
            process.stderr.write(`codexhost: remote listener ${reason}; closing\n`);
            stop();
          },
          // Shim always spawns this listener as its child, so an init parent at
          // startup means the supervisor is already gone.
          supervisorRequired: true,
        });
        try {
          await prepareRemoteAppServerSocketDirectory(socketPath);
          await prepareRemoteAppServerSocketDirectory(
            sharedThreadSocketPath(delegationEnvironment),
          );
          // Also covers a loss reported while the directory was being prepared.
          if (supervisorLost) return 0;
          await listener.listen();
          await sharedListener.listen();
          if (supervisorLost) return 0;
          process.title = MANAGED_REMOTE_APP_SERVER_PROCESS_TITLE;
          process.once("SIGINT", stop);
          process.once("SIGTERM", stop);
          // The Shim waits for the sockets. A cold shared Host can take longer
          // than that deadline, so let the Scope gate and retry native work.
          void officialRuntimeScope.start().catch(() => {
            officialRuntimeScope.gate.unavailable();
          });
          await listener.closed;
          return 0;
        } finally {
          await availabilityCache.flush();
          productTelemetry.close();
          supervisor.close();
          process.removeListener("SIGINT", stop);
          process.removeListener("SIGTERM", stop);
          try {
            await listener.close();
          } finally {
            try {
              await sharedListener.close();
              externalHost.close();
              sharedOwner.close();
              await externalRunning;
              sharedOwner.output.end();
            } finally {
              try {
                await officialRuntimeScope.close();
              } finally {
                await mappingStore.close();
              }
            }
          }
        }
      },
    });
  };
  try {
    return await runBody();
  } finally {
    usageStatistics.close();
    ownedUpdateCoordinator?.dispose?.();
  }
}
