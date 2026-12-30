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
          false,
          credentialAccess,
          agent,
        ),
      options.pendingHost,
    );
  };
}
