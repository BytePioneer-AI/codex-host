import type { HarnessAdapter } from "@codexhost/harness-adapter";
import type { HarnessUsageStatisticsAdapter } from "@codexhost/harness-adapter/plugin";
import {
  isHarnessPluginInScope,
  type HarnessId,
  type HarnessPluginDescriptor,
  type HarnessPluginScope,
} from "@codexhost/shared-contracts";

import {
  isLoadTimeoutPlaceholder as isLoadTimeoutAdapter,
  isUnavailablePlaceholder,
} from "./harness-plugin-placeholder.js";
import { HostPluginRuntime, type HostPluginHandle } from "./host-plugin-runtime.js";

type PluginAdapter = HarnessAdapter | HarnessUsageStatisticsAdapter;

interface RegistryEntry {
  descriptor: HarnessPluginDescriptor;
  adapter: PluginAdapter;
  fiber?: HostPluginHandle;
}

/** One registry belongs to one Host connection, not to the process global scope. */
export class HarnessPluginRegistry {
  readonly #entries = new Map<HarnessId, RegistryEntry>();
  readonly #runtime = new HostPluginRuntime();
  readonly #cleanupErrors: unknown[] = [];
  readonly #closedAdapters = new WeakSet<PluginAdapter>();
  #mutation: Promise<void> = Promise.resolve();
  #closed = false;
  #closing: Promise<void> | undefined;

  constructor(readonly scope: HarnessPluginScope = "external") {}

  #enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#mutation.then(task, task);
    this.#mutation = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  #validate(descriptor: HarnessPluginDescriptor, adapter: PluginAdapter): void {
    if (this.#closed) throw new Error("Plugin registry is closed");
    if (!isHarnessPluginInScope(descriptor.id, this.scope))
      throw new Error("Plugin identity is outside this runtime's scope");
    if (adapter.harnessId !== descriptor.id) throw new Error("Plugin Adapter identity mismatch");
    if ((descriptor.kind === "usage") === "open" in adapter) {
      throw new Error("Plugin kind does not match its Adapter");
    }
  }

  async #closeAdapter(adapter: PluginAdapter): Promise<void> {
    if (this.#closedAdapters.has(adapter)) return;
    this.#closedAdapters.add(adapter);
    try {
      await adapter.close();
    } catch (error) {
      this.#cleanupErrors.push(error);
    }
  }

  #isAdapterOwned(adapter: PluginAdapter): boolean {
    for (const entry of this.#entries.values()) {
      if (entry.adapter === adapter) return true;
    }
    return false;
  }

  async #mountEntry(entry: RegistryEntry): Promise<HostPluginHandle> {
    const { descriptor, adapter } = entry;
    return this.#runtime.mount({
      name: descriptor.id,
      apply: (ctx) => {
        ctx.effect(() => {
          return async () => {
            // An old fiber disposed after a placeholder replacement must not delete its successor.
            if (this.#entries.get(descriptor.id) !== entry) return;
            this.#entries.delete(descriptor.id);
            await this.#closeAdapter(adapter);
          };
        });
      },
    });
  }

  async #register(descriptor: HarnessPluginDescriptor, adapter: PluginAdapter): Promise<void> {
    let committed = false;
    try {
      this.#validate(descriptor, adapter);
      if (this.#entries.has(descriptor.id)) throw new Error("Duplicate Harness plugin identity");
      const entry: RegistryEntry = { descriptor: structuredClone(descriptor), adapter };
      const fiber = await this.#mountEntry(entry);
      if (this.#closed) {
        await fiber.dispose().catch((error: unknown) => this.#cleanupErrors.push(error));
        throw new Error("Plugin registry is closed");
      }
      entry.fiber = fiber;
      this.#entries.set(descriptor.id, entry);
      committed = true;
    } catch (error) {
      if (!committed && !this.#isAdapterOwned(adapter)) await this.#closeAdapter(adapter);
      throw error;
    }
  }

  register(descriptor: HarnessPluginDescriptor, adapter: PluginAdapter): Promise<void> {
    // Preserve the synchronous contract for closed/scope/identity/duplicate validation.
    this.#validate(descriptor, adapter);
    if (this.#entries.has(descriptor.id)) throw new Error("Duplicate Harness plugin identity");
    return this.#enqueue(() => this.#register(descriptor, adapter));
  }

  /** Replace only a loadTimeout placeholder; normal plugins and other failures stay immutable. */
  replaceLoadTimeout(
    descriptor: HarnessPluginDescriptor,
    adapter: PluginAdapter,
    onSwap?: (next: PluginAdapter, previous: PluginAdapter) => void,
    beforeCommit?: (descriptor: HarnessPluginDescriptor, adapter: PluginAdapter) => boolean,
  ): Promise<boolean> {
    return this.#enqueue(async () => {
      let committed = false;
      let closed = false;
      const closeCandidate = async () => {
        if (closed) return;
        closed = true;
        await this.#closeAdapter(adapter);
      };
      try {
        this.#validate(descriptor, adapter);
        if (isUnavailablePlaceholder(adapter)) {
          throw new Error("Unavailable placeholders cannot replace a loadTimeout placeholder");
        }
        const previous = this.#entries.get(descriptor.id);
        if (!previous) throw new Error("Harness plugin identity is not registered");
        if (!isLoadTimeoutAdapter(previous.adapter)) {
          throw new Error("Only loadTimeout placeholders can be replaced");
        }
        const entry: RegistryEntry = { descriptor: structuredClone(descriptor), adapter };
        const fiber = await this.#mountEntry(entry);
        if (
          this.#closed ||
          this.#entries.get(descriptor.id) !== previous ||
          !isLoadTimeoutAdapter(previous.adapter)
        ) {
          await fiber.dispose().catch((error: unknown) => this.#cleanupErrors.push(error));
          throw new Error(
            this.#closed
              ? "Plugin registry is closed"
              : "Harness plugin placeholder changed during replacement",
          );
        }
        let approved = true;
        try {
          approved = beforeCommit ? beforeCommit(descriptor, adapter) : true;
        } catch (error) {
          await fiber
            .dispose()
            .catch((cleanupError: unknown) => this.#cleanupErrors.push(cleanupError));
          throw error;
        }
        if (!approved) {
          await fiber.dispose().catch((error: unknown) => this.#cleanupErrors.push(error));
          await closeCandidate();
          return false;
        }
        entry.fiber = fiber;
        // Publish the new entry first; the old fiber is disposed only after every owner switched.
        this.#entries.set(descriptor.id, entry);
        try {
          onSwap?.(adapter, previous.adapter);
        } catch (error) {
          this.#entries.set(descriptor.id, previous);
          await fiber
            .dispose()
            .catch((cleanupError: unknown) => this.#cleanupErrors.push(cleanupError));
          throw error;
        }
        committed = true;
        if (previous.fiber) {
          await previous.fiber.dispose().catch((error: unknown) => this.#cleanupErrors.push(error));
        }
        // The old effect disposer intentionally skipped its adapter after the identity changed.
        await this.#closeAdapter(previous.adapter);
        return true;
      } catch (error) {
        if (!committed) await closeCandidate();
        throw error;
      }
    });
  }

  /** True when the current entry is a retryable loadTimeout placeholder. */
  isLoadTimeoutPlaceholder(id: HarnessId): boolean {
    const entry = this.#entries.get(id);
    return entry !== undefined && isLoadTimeoutAdapter(entry.adapter);
  }

  get adapters(): ReadonlyMap<HarnessId, HarnessAdapter> {
    return new Map(
      [...this.#entries].flatMap(([id, { descriptor, adapter }]) =>
        descriptor.kind !== "usage" && "open" in adapter ? [[id, adapter] as const] : [],
      ),
    );
  }

  get usageAdapters(): ReadonlyMap<HarnessId, HarnessUsageStatisticsAdapter> {
    return new Map(
      [...this.#entries].flatMap(([id, { descriptor, adapter }]) =>
        descriptor.kind === "usage" && !("open" in adapter) ? [[id, adapter] as const] : [],
      ),
    );
  }

  list(): HarnessPluginDescriptor[] {
    return [...this.#entries.values()].map(({ descriptor }) => structuredClone(descriptor));
  }

  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    const pending = this.#mutation;
    this.#closing = pending
      .then(
        () => this.#runtime.close(),
        () => this.#runtime.close(),
      )
      .then(() => {
        if (this.#cleanupErrors.length)
          throw new AggregateError(this.#cleanupErrors, "Harness plugin cleanup failed");
      });
    return this.#closing;
  }
}
