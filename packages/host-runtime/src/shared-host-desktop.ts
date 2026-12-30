import type { IncomingMessage } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { AppServerHost, type AppServerHostOptions } from "./app-server-host.js";
import type { HostExtensionManager } from "./host-extension-manager.js";
import { SharedThreadBridge } from "./shared-thread-bridge.js";
import type { SharedThreadOwner } from "./shared-thread-owner.js";
import type { ExternalThreadStore } from "./external-thread-repository.js";
import type { PreparedLocalCodex } from "./native-account-host.js";
import { installedHarnessPluginOptions } from "./installed-harness-plugins.js";
import type { RemoteAppServerSession, RemoteAppServerSessionStreams } from "./remote-app-server.js";
import type { DelegationControlRegistration } from "./delegation-types.js";
import {
  DELEGATION_RUNTIME_ENDPOINT_ENV,
  DELEGATION_RUNTIME_TOKEN_ENV,
} from "./delegation-types.js";
import type { ModelPriceCatalog } from "./model-prices.js";
import { RuntimeMaintenance } from "./runtime-maintenance.js";
import { consoleEntrypoint, createHostConsoleOpener } from "./console-opener.js";
import { createHostDesktopShellOpener } from "./desktop-shell-opener.js";
import { createHostWebOpener } from "./web-opener.js";
import type { HostUpdateCoordinator } from "./update-coordinator.js";
import type { HostReleaseAnnouncement } from "./release-announcement.js";
import type { HostProductTelemetry } from "./product-telemetry.js";
import {
  isDesktopContextVariable,
  isHostBootstrapDiscoveryVariable,
  withoutDesktopContext,
} from "./desktop-context-environment.js";
import type { HarnessAvailabilityCache } from "./availability-cache.js";
import type { HarnessAccountInspectionCache } from "./harness-accounts.js";
import type { CodexHomeResolution } from "./codex-isolation.js";

/** Runtime/control context is private to an authenticated Desktop connection. It
 * cannot change the service's data root, native account home or execution owner. */
function desktopContext(
  base: NodeJS.ProcessEnv,
  request?: IncomingMessage,
): { environment: NodeJS.ProcessEnv; arguments: string[] | undefined } {
  const raw = request?.headers["x-codexhost-desktop-context"];
  if (raw === undefined) return { environment: base, arguments: undefined };
  if (typeof raw !== "string" || raw.length > 16_000)
    throw new Error("Invalid Desktop runtime context");
  const value: unknown = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid Desktop runtime context");
  const envelope = value as Record<string, unknown>;
  if (
    envelope.version !== 1 ||
    !Array.isArray(envelope.arguments) ||
    !envelope.arguments.every((argument) => typeof argument === "string") ||
    !envelope.environment ||
    typeof envelope.environment !== "object" ||
    Array.isArray(envelope.environment)
  )
    throw new Error("Invalid Desktop runtime context");
  const context: NodeJS.ProcessEnv = {};
  for (const [key, entry] of Object.entries(envelope.environment)) {
    if (!isDesktopContextVariable(key) || typeof entry !== "string")
      throw new Error("Invalid Desktop runtime context field");
    if (isHostBootstrapDiscoveryVariable(key)) continue;
    context[key] = entry;
  }
  return {
    arguments: envelope.arguments as string[],
    environment: {
      ...withoutDesktopContext(base),
      ...context,
      CODEXHOST_DATA_DIR: base.CODEXHOST_DATA_DIR,
      CODEX_HOME: base.CODEX_HOME,
      [DELEGATION_RUNTIME_ENDPOINT_ENV]: base[DELEGATION_RUNTIME_ENDPOINT_ENV],
      [DELEGATION_RUNTIME_TOKEN_ENV]: base[DELEGATION_RUNTIME_TOKEN_ENV],
    },
  };
}

export function sharedHostDesktop(
  options: {
    environment: NodeJS.ProcessEnv;
    runtimeUrl: string;
    stockCodex: string;
    official: PreparedLocalCodex;
    owner: SharedThreadOwner;
    sharedExternalStoreOwner?: AppServerHostOptions["sharedExternalStoreOwner"];
    delegatedThreadActivity?: AppServerHostOptions["delegatedThreadActivity"];
    sharedArtifacts?: AppServerHostOptions["sharedArtifacts"];
    hostExtensions?: HostExtensionManager | undefined;
    store: ExternalThreadStore;
    prices: ModelPriceCatalog;
    updateCoordinator?: HostUpdateCoordinator;
    releaseAnnouncement?: HostReleaseAnnouncement;
    productTelemetry?: HostProductTelemetry;
    availabilityCache?: HarnessAvailabilityCache;
    accountInspections?: HarnessAccountInspectionCache;
    codexHomeResolution?: CodexHomeResolution;
    delegation(): DelegationControlRegistration | undefined;
    register(api: DelegationControlRegistration): (() => void) | undefined;
    connected: Set<AppServerHost>;
    running: Set<Promise<number>>;
    onActiveWorkChanged?(): void;
  },
  streams: RemoteAppServerSessionStreams,
  request?: IncomingMessage,
): RemoteAppServerSession {
  const { environment, arguments: nativeArguments } = desktopContext(options.environment, request);
  const stockCodexPath = environment.CODEXHOST_STOCK_CODEX_PATH ?? options.stockCodex;
  if (nativeArguments && stockCodexPath && !path.isAbsolute(stockCodexPath))
    throw new Error("Desktop requires an absolute native Codex executable");
  const runtime = environment.CODEXHOST_HOST_RUNTIME_PATH;
  const runtimePath = runtime && path.isAbsolute(runtime) ? runtime : undefined;
  const entry = runtimePath ? consoleEntrypoint(runtimePath) : null;
  const delegation = options.delegation();
  const webOpener = createHostWebOpener(options.environment);
  const desktopShellOpener = createHostDesktopShellOpener(options.environment);
  const createHost = () =>
    new AppServerHost({
      stockCodexPath: options.stockCodex,
      arguments: [],
      environment,
      ...(options.sharedArtifacts ? { sharedArtifacts: options.sharedArtifacts } : {}),
      hostExtensions: options.hostExtensions,
      desktopInput: streams.input,
      desktopOutput: streams.output,
      diagnosticOutput: streams.diagnosticOutput,
      officialRuntimeScope: options.official.officialRuntimeScope,
      codexRuntimeControl: options.official.codexRuntimeControl,
      accountControl: options.official.accountControl,
      officialRateLimits: options.official.accountRateLimits,
      ...(options.official.codexAuth ? { codexAuth: options.official.codexAuth } : {}),
      subscribeCodexAuthChanged: options.official.subscribeCodexAuthChanged,
      broadcastCodexAuthChanged: options.official.broadcastCodexAuthChanged,
      mappingStore: options.store,
      closeMappingStoreOnExit: false,
      modelPrices: options.prices,
      sharedThreads: new SharedThreadBridge({
        connect: async () => options.owner.connect(),
        delegateCreates: true,
        ownsNativeSections: true,
        diagnose: (error) => streams.diagnosticOutput.write(`Shared Host: ${String(error)}\n`),
      }),
      ...(options.sharedExternalStoreOwner
        ? { sharedExternalStoreOwner: options.sharedExternalStoreOwner }
        : {}),
      ...(options.delegatedThreadActivity
        ? { delegatedThreadActivity: options.delegatedThreadActivity }
        : {}),
      ...(delegation ? { sharedDelegation: delegation } : {}),
      ...installedHarnessPluginOptions(
        environment,
        false,
        runtimePath ? pathToFileURL(runtimePath).href : options.runtimeUrl,
      ),
      ...(runtimePath
        ? {
            runtimeMaintenance: new RuntimeMaintenance({ runtimePath, remote: false, environment }),
          }
        : {}),
      ...(options.releaseAnnouncement ? { releaseAnnouncement: options.releaseAnnouncement } : {}),
      ...(options.productTelemetry ? { productTelemetry: options.productTelemetry } : {}),
      ...(options.updateCoordinator ? { updateCoordinator: options.updateCoordinator } : {}),
      ...(options.availabilityCache ? { availabilityCache: options.availabilityCache } : {}),
      ...(options.accountInspections ? { accountInspections: options.accountInspections } : {}),
      ...(options.codexHomeResolution ? { codexHomeResolution: options.codexHomeResolution } : {}),
      ...(entry
        ? { consoleOpener: createHostConsoleOpener({ entrypoint: entry, environment }) }
        : {}),
      ...(webOpener ? { webOpener } : {}),
      ...(desktopShellOpener ? { desktopShellOpener } : {}),
      onDelegationApi: options.register,
    });
  let host: AppServerHost | undefined;
  const attachment = new AbortController();
  return {
    run: async () => {
      let running: Promise<number> | undefined;
      let unsubscribeActivity: (() => void) | undefined;
      try {
        if (nativeArguments) {
          await options.official.configureStartup(
            { stockCodexPath, arguments: nativeArguments, environment },
            attachment.signal,
          );
        }
        if (attachment.signal.aborted) return 0;
        options.productTelemetry?.recordSurface("codex-desktop");
        host = createHost();
        options.connected.add(host);
        if (options.onActiveWorkChanged) {
          unsubscribeActivity = host.subscribeActiveWorkChanged(options.onActiveWorkChanged);
          options.onActiveWorkChanged();
        }
        void options.hostExtensions?.seedDefaultDesktopExtensions(undefined, environment);
        running = host.run();
        options.running.add(running);
        return await running;
      } finally {
        attachment.abort();
        unsubscribeActivity?.();
        if (host) options.connected.delete(host);
        if (running) options.running.delete(running);
        options.onActiveWorkChanged?.();
      }
    },
    disconnect: () => {
      attachment.abort();
      host?.disconnect();
    },
    close: () => {
      attachment.abort();
      host?.close();
    },
  };
}
