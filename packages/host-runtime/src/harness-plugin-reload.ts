import type { HarnessAdapter } from "@codexhost/harness-adapter";
import type { ExternalHarnessId } from "@codexhost/protocol-core";
import type { HarnessPluginDescriptor } from "@codexhost/shared-contracts";

import type { HarnessPluginAdapter, LoadHarnessPluginsOptions } from "./harness-plugin-loader.js";
import {
  isLoadTimeoutPlaceholder,
  isUnavailablePlaceholder,
} from "./harness-plugin-placeholder.js";

export interface LoadTimeoutReloadTarget {
  id: ExternalHarnessId;
  placeholder: HarnessAdapter;
  revision: number;
}
export interface HarnessPluginReloadDeps {
  isAborted(): boolean;
  hasPluginRoots(): boolean;
  waitForPlugins(): Promise<void>;
  getPlaceholder(id: ExternalHarnessId): HarnessAdapter | undefined;
  isEnabled(id: ExternalHarnessId): Promise<boolean>;
  loadInstalledPlugins(
    id: ExternalHarnessId,
    placeholder: HarnessAdapter,
    revision: number,
  ): Promise<void>;
  getCurrentAdapter(id: ExternalHarnessId): HarnessAdapter | undefined;
  getPublishedAdapter(id: ExternalHarnessId): HarnessAdapter | undefined;
  publishChange(id: ExternalHarnessId): Promise<void>;
  diagnose(error: unknown, message: string): void;
}

/** Coordinates connection-local, single-flight reloads of loadTimeout placeholders. */
export class HarnessPluginReloadCoordinator {
  readonly #reloads = new Map<ExternalHarnessId, { revision: number; promise: Promise<boolean> }>();
  readonly #revisions = new Map<ExternalHarnessId, number>();
  readonly #deps: HarnessPluginReloadDeps;

  constructor(deps: HarnessPluginReloadDeps) {
    this.#deps = deps;
  }

  advanceEnablementRevision(id: ExternalHarnessId): void {
    this.#revisions.set(id, (this.#revisions.get(id) ?? 0) + 1);
  }

  #revision(id: ExternalHarnessId): number {
    return this.#revisions.get(id) ?? 0;
  }

  canPublishLoadTimeoutReplacement(
    id: ExternalHarnessId,
    placeholder: HarnessAdapter,
    revision: number,
  ): boolean {
    if (this.#deps.isAborted()) return false;
    if (this.#revision(id) !== revision) return false;
    const external = this.#deps.getPublishedAdapter(id);
    return external === undefined || external === placeholder;
  }

  canCommitLoadTimeoutReplacement(
    id: ExternalHarnessId,
    placeholder: HarnessAdapter,
    revision: number,
  ): boolean {
    return (
      this.canPublishLoadTimeoutReplacement(id, placeholder, revision) &&
      isLoadTimeoutPlaceholder(placeholder) &&
      this.#deps.getPlaceholder(id) === placeholder
    );
  }

  async canReplaceLoadTimeoutPlaceholder(
    id: ExternalHarnessId,
    placeholder: HarnessAdapter,
    revision: number,
  ): Promise<boolean> {
    if (!this.canCommitLoadTimeoutReplacement(id, placeholder, revision)) return false;
    return this.#deps.isEnabled(id);
  }

  loadTimeoutLoaderOptions(input: {
    onlyId?: string;
    reload?: LoadTimeoutReloadTarget;
    onPublished(descriptor: HarnessPluginDescriptor, adapter: HarnessPluginAdapter): void;
  }): Pick<
    LoadHarnessPluginsOptions,
    | "replaceLoadTimeout"
    | "beforeReplaceLoadTimeout"
    | "beforeReplaceCommit"
    | "onLoadTimeoutReplaced"
  > {
    const target = input.reload;
    if (!target) return {};
    const { id, placeholder, revision } = target;
    const { onlyId } = input;
    return {
      replaceLoadTimeout: true,
      beforeReplaceLoadTimeout: async (
        descriptor: HarnessPluginDescriptor,
        adapter: HarnessPluginAdapter,
      ) => {
        if (!onlyId || descriptor.id !== onlyId || isUnavailablePlaceholder(adapter)) return false;
        return this.canReplaceLoadTimeoutPlaceholder(id, placeholder, revision);
      },
      beforeReplaceCommit: (descriptor: HarnessPluginDescriptor, adapter: HarnessPluginAdapter) => {
        if (!onlyId || descriptor.id !== onlyId) return false;
        if (isUnavailablePlaceholder(adapter)) return false;
        return this.canCommitLoadTimeoutReplacement(id, placeholder, revision);
      },
      onLoadTimeoutReplaced: (
        descriptor: HarnessPluginDescriptor,
        adapter: HarnessPluginAdapter,
      ) => {
        if (
          !onlyId ||
          descriptor.kind === "usage" ||
          descriptor.id !== onlyId ||
          isUnavailablePlaceholder(adapter) ||
          !this.canPublishLoadTimeoutReplacement(id, placeholder, revision)
        ) {
          return;
        }
        input.onPublished(descriptor, adapter);
      },
    };
  }

  reloadLoadTimeoutPlugin(id: ExternalHarnessId): Promise<boolean> {
    const revision = this.#revision(id);
    const existing = this.#reloads.get(id);
    if (existing) {
      if (existing.revision === revision) return existing.promise;
      // A new enablement generation is current: wait out the stale reload, then try this generation.
      return existing.promise.then(() => {
        if (this.#deps.isAborted()) return false;
        return this.reloadLoadTimeoutPlugin(id);
      });
    }
    const task = (async (): Promise<boolean> => {
      await this.#deps.waitForPlugins();
      if (this.#deps.isAborted() || !this.#deps.hasPluginRoots()) return false;
      if (this.#revision(id) !== revision) return false;
      const placeholder = this.#deps.getPlaceholder(id);
      if (!placeholder || !isLoadTimeoutPlaceholder(placeholder)) return false;
      if (!(await this.canReplaceLoadTimeoutPlaceholder(id, placeholder, revision))) return false;
      if (this.#revision(id) !== revision) return false;
      await this.#deps.loadInstalledPlugins(id, placeholder, revision);
      const current = this.#deps.getCurrentAdapter(id);
      // A retry that timed out again produces another placeholder; keep the old entry and caches intact.
      if (!current || current === placeholder || isUnavailablePlaceholder(current)) return false;
      if (this.#deps.getPublishedAdapter(id) !== current) return false;
      await this.#deps.publishChange(id);
      return true;
    })().catch((error: unknown) => {
      this.#deps.diagnose(error, "Harness plugin reload failed");
      return false;
    });
    const entry = { revision, promise: Promise.resolve(false) };
    const tracked = task.finally(() => {
      if (this.#reloads.get(id) === entry) this.#reloads.delete(id);
    });
    entry.promise = tracked;
    this.#reloads.set(id, entry);
    return tracked;
  }
}
