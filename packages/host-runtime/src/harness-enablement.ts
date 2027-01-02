import { readPluginIcon, type HarnessEnablementStore } from "@codexhost/harness-plugin-files";
import type {
  HarnessEnablementGetResult,
  HarnessEnablementSetResult,
  HarnessId,
} from "@codexhost/shared-contracts";
import { featuredAcpIconDataUrl } from "./featured-acp-auto-detect.js";
import { discoverLoadableHarnessPlugins } from "./harness-plugin-loader.js";

export class HarnessEnablementError extends Error {
  constructor(
    readonly code: -32601 | -32602,
    message: string,
  ) {
    super(message);
  }
}

export class HarnessEnablement {
  #pending: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly store: HarnessEnablementStore,
    private readonly options: {
      writable: boolean;
      roots: readonly string[];
      sharedChunkRoots?: readonly string[];
      environment?: Readonly<Record<string, string | undefined>>;
      reservedIds: ReadonlySet<string>;
      loaded(id: HarnessId): boolean;
      pendingRestart?(id: HarnessId): boolean;
      apply(id: HarnessId, enabled: boolean): Promise<void>;
    },
  ) {}

  async #candidates(id?: string) {
    const environment = this.options.environment ?? this.store.environment;
    const plugins = await discoverLoadableHarnessPlugins({
      roots: this.options.roots,
      ...(this.options.sharedChunkRoots !== undefined
        ? { sharedChunkRoots: this.options.sharedChunkRoots }
        : {}),
      ...(environment !== undefined ? { environment } : {}),
      reservedIds: this.options.reservedIds,
      ...(id ? { onlyIds: new Set([id]) } : {}),
    });
    return plugins.filter(({ manifest }) => manifest.kind !== "usage");
  }

  async get(): Promise<HarnessEnablementGetResult> {
    const [candidates, settings] = await Promise.all([
      this.#candidates(),
      this.store.read().then(
        ({ disabledIds }) => ({ disabledIds, error: undefined }),
        (error: Error) => ({ disabledIds: [], error: error.message }),
      ),
    ]);
    const { disabledIds, error } = settings;
    const disabled = new Set(disabledIds);
    const harnesses = await Promise.all(
      candidates.map(async (candidate) => {
        const { root, manifest } = candidate;
        const { id, name, version, iconStyle } = manifest;
        const icon =
          featuredAcpIconDataUrl(id) ??
          (manifest.icon
            ? await readPluginIcon(root, manifest.icon).catch(() => undefined)
            : undefined);
        const enabled = !error && !disabled.has(id);
        return {
          plugin: {
            id,
            name,
            version,
            ...(iconStyle ? { iconStyle } : {}),
            ...(icon ? { icon } : {}),
          },
          enabled,
          ...(!enabled && this.options.loaded(id) ? { restartToRelease: true as const } : {}),
          ...(error ? { error } : {}),
        };
      }),
    );
    return { writable: this.options.writable && !error, harnesses };
  }

  set(id: string, enabled: boolean): Promise<HarnessEnablementSetResult> {
    if (!this.options.writable)
      throw new HarnessEnablementError(-32601, "Harness enablement is read-only on this Host");
    const operation = this.#pending.then(async () => {
      const [candidate] = await this.#candidates(id);
      if (!candidate)
        throw new HarnessEnablementError(-32602, "Harness is outside the enablement directory");
      if (enabled && this.options.pendingRestart?.(candidate.manifest.id)) {
        throw new HarnessEnablementError(
          -32602,
          "Harness configuration changed; restart the Host before re-enabling it",
        );
      }
      await this.store.set(id, enabled);
      await this.options.apply(candidate.manifest.id, enabled);
      return { enabled };
    });
    this.#pending = operation.catch(() => undefined);
    return operation;
  }

  async drain(): Promise<void> {
    await this.#pending;
  }
}
