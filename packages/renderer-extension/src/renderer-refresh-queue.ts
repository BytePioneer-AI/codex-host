import type { RendererModelClient } from "./renderer-model-client.js";

/** Serializes queued Harness refreshes while preserving each request's own parameters. */
export class HarnessRefreshQueue {
  #tail: Promise<void> = Promise.resolve();

  constructor(readonly client: RendererModelClient) {}

  enqueue(after: Promise<void>, run: () => Promise<void> | undefined): Promise<void> {
    const result = this.#tail
      .catch(() => undefined)
      .then(async () => {
        await after.catch(() => undefined);
        await run();
      });
    this.#tail = result.catch(() => undefined);
    return result;
  }

  static enqueueIfBusy(options: {
    readonly state: {
      queuedDirectory?: HarnessRefreshQueue | undefined;
      request?: { readonly client: RendererModelClient; readonly promise: Promise<void> } | null;
    };
    readonly client: RendererModelClient;
    readonly canRun: () => boolean;
    readonly run: () => Promise<void>;
  }): Promise<void> | undefined {
    if (options.state.request?.client !== options.client) return undefined;
    const queue =
      options.state.queuedDirectory?.client === options.client
        ? options.state.queuedDirectory
        : new HarnessRefreshQueue(options.client);
    options.state.queuedDirectory = queue;
    return queue.enqueue(options.state.request.promise, async () => {
      while (options.state.request?.client === options.client) {
        const active = options.state.request.promise;
        await active.catch(() => undefined);
        if (options.state.request?.promise !== active) continue;
        await Promise.resolve();
        if (options.state.request?.promise === active) break;
      }
      if (!options.canRun()) return;
      await options.run();
    });
  }
}

export interface HarnessAgentsToInspectOptions {
  readonly plugins: readonly { readonly id: string }[] | null | undefined;
  readonly directoryChanged?: boolean | string | undefined;
  readonly force: boolean;
  readonly directoryOnly: boolean | string;
  readonly availability: Readonly<Record<string, string | undefined>>;
  readonly changedDirectoryIds?: ReadonlyMap<string, unknown> | undefined;
  readonly recoveredDirectoryError: boolean;
  readonly passiveAgents: readonly string[];
}

/** Keeps targeted refresh scoped while preserving pending changes and directory-error recovery. */
export function collectHarnessAgentsToInspect(options: HarnessAgentsToInspectOptions): Set<string> {
  const plugins = options.plugins ?? [];
  const requestedTarget =
    typeof options.directoryChanged === "string" ? options.directoryChanged : undefined;
  const agents = new Set<string>(
    requestedTarget !== undefined
      ? plugins.some(({ id }) => id === requestedTarget)
        ? [requestedTarget]
        : []
      : options.force || options.directoryOnly
        ? plugins
            .filter(({ id }) => !options.directoryOnly || options.availability[id] === "checking")
            .map(({ id }) => id)
        : options.passiveAgents,
  );
  for (const { id } of plugins) {
    if (options.changedDirectoryIds?.has(id)) agents.add(id);
  }
  if (requestedTarget !== undefined && options.recoveredDirectoryError) {
    for (const { id } of plugins) {
      if (options.availability[id] === "checking") agents.add(id);
    }
  }
  return agents;
}

export interface HarnessObservationOptions {
  readonly refresh: boolean;
  readonly force: boolean;
  readonly credentialAccess: "retry" | undefined;
}

/** Only the explicitly targeted Harness keeps force and credential flags; extra checks stay passive. */
export function harnessObservationForAgent(
  directoryChanged: boolean | string | undefined,
  agent: string,
  options: HarnessObservationOptions,
): {
  readonly refresh: boolean;
  readonly forcedRefresh: boolean;
  readonly credentialAccess?: "retry";
} {
  const requestedTarget = typeof directoryChanged === "string" ? directoryChanged : undefined;
  const passive = requestedTarget !== undefined && agent !== requestedTarget;
  return {
    refresh: passive ? false : options.refresh,
    forcedRefresh: passive ? false : options.refresh && options.force,
    ...(!passive && options.credentialAccess ? { credentialAccess: options.credentialAccess } : {}),
  };
}

export interface HarnessRefreshTargetOptions {
  readonly refreshConnectionHosts: (
    hostIds: readonly string[],
    refreshHost: (hostId: string) => Promise<void>,
    pendingHost?: (hostId: string) => Promise<void> | undefined,
  ) => Promise<void>;
  readonly refreshHarnessAvailabilityForHost: (
    hostId: string,
    refresh: boolean,
    retry: boolean,
    force: boolean,
    credentialAccess: "retry" | undefined,
    directoryChanged: boolean | string,
  ) => Promise<void>;
  readonly pendingHost: (hostId: string) => Promise<void> | undefined;
}

/** Builds a single-Host/single-Harness refresh that preserves explicit retry semantics. */
export function createHarnessRefreshTarget(options: HarnessRefreshTargetOptions) {
  return (hostId: string, agent: string, credentialAccess?: "retry"): Promise<void> => {
    if (hostId === "durable") return Promise.resolve();
    return options.refreshConnectionHosts(
      [hostId],
      (target) =>
        options.refreshHarnessAvailabilityForHost(
          target,
          true,
          false,
          true,
          credentialAccess,
          agent,
        ),
      options.pendingHost,
    );
  };
}
