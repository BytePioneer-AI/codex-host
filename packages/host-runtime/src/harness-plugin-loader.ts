import path from "node:path";
import { realpath } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import type { HarnessAdapter, HarnessError } from "@codexhost/harness-adapter";
import type {
  HarnessPluginContext,
  HarnessPluginModule,
  HarnessUsageStatisticsAdapter,
  HarnessUsageStatisticsPluginModule,
} from "@codexhost/harness-adapter/plugin";

import {
  HARNESS_PLUGIN_API_VERSION,
  HARNESS_PLUGIN_LIMIT,
  isHarnessPluginInScope,
  harnessPluginDescriptorSchema,
  type HarnessPluginDescriptor,
  type HarnessPluginScope,
} from "@codexhost/shared-contracts";

import {
  HarnessEnablementStore,
  discoverHarnessPlugins,
  inspectSharedChunkDirectory,
  pluginResourcePath,
  readPluginIcon,
  type InstalledHarnessPlugin,
} from "@codexhost/harness-plugin-files";

import { HarnessPluginRegistry } from "./harness-plugin-registry.js";
import {
  isLoadTimeoutPlaceholder,
  markLoadTimeoutPlaceholder,
  markUnavailablePlaceholder,
} from "./harness-plugin-placeholder.js";

export {
  isLoadTimeoutPlaceholder,
  isUnavailablePlaceholder,
} from "./harness-plugin-placeholder.js";

export type HarnessPluginDiagnosticCode =
  | "invalidRoot"
  | "invalidConfiguration"
  | "invalidManifest"
  | "duplicateId"
  | "notFound"
  | "incompatibleVersion"
  | "loadFailed"
  | "launchSettingsUnreadable"
  | "loadTimeout"
  | "warmupFailed"
  | "cleanupFailed";

export interface HarnessPluginDiagnostic {
  code: HarnessPluginDiagnosticCode;
  id?: string;
}

export interface LoadHarnessPluginsOptions {
  /** Absolute trusted roots only. Default enablement comes from each root's enabled.json. */
  roots: readonly string[];
  /** Roots allowed to hold a reserved `_shared/` chunk directory (e.g. preinstalled plugins). */
  sharedChunkRoots?: readonly string[];
  context: HarnessPluginContext;
  /** Defaults to external; official Codex is not a plugin. */
  scope?: HarnessPluginScope;
  /** Server-owned explicit enablement instead of enabled.json, still bounded by scope. */
  enabledIds?: ReadonlySet<string>;
  registry?: HarnessPluginRegistry;
  /** Local, persisted entrypoints; requested only for opted-in plugins. */
  launchCommandForPlugin?: (id: string) => Promise<string | undefined>;
  /** Prevent conflicts with explicitly injected Adapters, e.g. test fixtures. */
  reservedIds?: ReadonlySet<string>;
  /** Bound for one plugin's asynchronous import and factory. Defaults to 10s. */
  loadTimeoutMs?: number;
  /** Stop taking new candidates and cancel in-flight import/factory waits. */
  signal?: AbortSignal;
  /** Defaults to true. Disable only when the caller intentionally needs cold instances. */
  warmup?: boolean;
  /** Dedicated runtime owners (e.g. a Broker) may instantiate only their requested plugin. */
  onlyIds?: ReadonlySet<string>;
  /** A GUI proxy loads usage plugins only; the shared owner loads Session adapters. */
  sessionPlugins?: boolean;
  /** Load statistics-only plugins first and publish their settled registry before Session
   * plugins start. Ownership/cleanup remains with the returned registry.
   */
  onUsageAdaptersLoaded?: (adapters: ReadonlyMap<string, HarnessUsageStatisticsAdapter>) => void;
  diagnose?: (diagnostic: HarnessPluginDiagnostic) => void;
  /** Share one serial module-evaluation gate across startup batches and on-demand reloads. */
  importGate?: ImportGate;
  /** Allow only loadTimeout placeholders in `registry` to be re-imported and replaced. */
  replaceLoadTimeout?: boolean;
  /** Final check immediately before a loadTimeout replacement is published; false discards it. */
  beforeReplaceLoadTimeout?: (
    descriptor: HarnessPluginDescriptor,
    adapter: HarnessPluginAdapter,
  ) => boolean | Promise<boolean>;
  /** Synchronous commit-point check; false preserves the old placeholder and closes the candidate. */
  beforeReplaceCommit?: (
    descriptor: HarnessPluginDescriptor,
    adapter: HarnessPluginAdapter,
  ) => boolean;
  /** Runs synchronously after the registry swap and before the old placeholder fiber is disposed. */
  onLoadTimeoutReplaced?: (
    descriptor: HarnessPluginDescriptor,
    adapter: HarnessPluginAdapter,
    previous: HarnessPluginAdapter,
  ) => void;
}

type Candidate = InstalledHarnessPlugin;
export type HarnessPluginAdapter = HarnessAdapter | HarnessUsageStatisticsAdapter;
type PluginAdapter = HarnessPluginAdapter;

interface LoadedAdapter {
  adapter: PluginAdapter;
  warmup?: () => void;
}

function hasValidSessionUsage(value: object): boolean {
  const capability: unknown = Reflect.get(value, "sessionUsage");
  return (
    capability === undefined ||
    (capability !== null &&
      typeof capability === "object" &&
      ["observe", "read"].every((key) => typeof Reflect.get(capability, key) === "function") &&
      ["requestOptions", "shouldForwardNotification", "reset"].every(
        (key) =>
          Reflect.get(capability, key) === undefined ||
          typeof Reflect.get(capability, key) === "function",
      ))
  );
}

function isAdapter(value: unknown): value is HarnessAdapter {
  if (!value || typeof value !== "object") return false;
  return (
    hasValidSessionUsage(value) &&
    ["inspect", "open", "close"].every((key) => typeof Reflect.get(value, key) === "function") &&
    ["credits", "refreshCredits", "balance", "refreshBalance"].every(
      (key) =>
        Reflect.get(value, key) === undefined || typeof Reflect.get(value, key) === "function",
    )
  );
}

function isUsageAdapter(value: unknown): value is HarnessUsageStatisticsAdapter {
  if (!value || typeof value !== "object" || typeof Reflect.get(value, "close") !== "function")
    return false;
  const capability: unknown = Reflect.get(value, "usageStatistics");
  return (
    hasValidSessionUsage(value) &&
    !!capability &&
    typeof capability === "object" &&
    ["listSources", "readSource"].every(
      (key) => typeof Reflect.get(capability, key) === "function",
    ) &&
    !("open" in value) &&
    !("inspect" in value)
  );
}

async function closeCandidate(value: unknown): Promise<void> {
  if (value && typeof value === "object") {
    const close: unknown = Reflect.get(value, "close");
    if (typeof close === "function") await Reflect.apply(close, value, []);
  }
}

function unavailableAdapter(
  descriptor: HarnessPluginDescriptor,
  code: HarnessPluginDiagnosticCode,
): PluginAdapter {
  const error: HarnessError = {
    code: "unavailable",
    message: `Harness plugin is unavailable (${code})`,
    retryable: code === "loadTimeout",
    stage: "pluginLoad",
  };
  const adapter: PluginAdapter =
    descriptor.kind === "usage"
      ? {
          harnessId: descriptor.id,
          usageStatistics: {
            listSources: async () => {
              throw new Error(error.message);
            },
            readSource: async () => {
              throw new Error(error.message);
            },
          },
          close: async () => undefined,
        }
      : {
          harnessId: descriptor.id,
          inspect: async () => ({ status: "unavailable", error }),
          open: async () => ({ ok: false, error }),
          close: async () => undefined,
        };
  return markUnavailablePlaceholder(
    code === "loadTimeout" ? markLoadTimeoutPlaceholder(adapter) : adapter,
  );
}

export interface ImportGateSlot {
  /** Idempotently let the next queued import begin. */
  release(): void;
}

export type ImportGate = <T>(
  task: (slot: ImportGateSlot) => Promise<T>,
  signal?: AbortSignal,
) => Promise<T | undefined>;

/** Bundled plugin modules evaluate synchronously on import. Running one at a time, each after
 * a macrotask turn, bounds the longest event-loop stall to one plugin instead of a worker wave,
 * so the Host's endpoints keep answering while plugins load in the background.
 *
 * A task holds the slot only until it settles or explicitly releases it on timeout, so a hung
 * top-level await cannot block later imports. Queued tasks cancelled by `signal` never run.
 */
export function createImportGate(): ImportGate {
  let tail: Promise<void> = Promise.resolve();
  return <T>(task: (slot: ImportGateSlot) => Promise<T>, signal?: AbortSignal) => {
    if (signal?.aborted) return Promise.resolve(undefined);
    const result = Promise.withResolvers<T | undefined>();
    const released = Promise.withResolvers<void>();
    let isReleased = false;
    let started = false;
    const release = () => {
      if (isReleased) return;
      isReleased = true;
      released.resolve();
    };
    const slot: ImportGateSlot = { release };
    const wait = tail;
    tail = released.promise;
    const onAbort = () => {
      if (!started) result.resolve(undefined);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const drive = wait.then(async () => {
      try {
        if (signal?.aborted) {
          result.resolve(undefined);
          return;
        }
        await setImmediate();
        if (signal?.aborted) {
          result.resolve(undefined);
          return;
        }
        started = true;
        result.resolve(await task(slot));
      } catch (error) {
        result.reject(error);
      } finally {
        signal?.removeEventListener("abort", onAbort);
        release();
      }
    });
    void drive.catch((error: unknown) => {
      result.reject(error);
      release();
    });
    return result.promise;
  };
}

/** An asynchronous timeout cannot sandbox synchronous or process-wide plugin failures. */
async function loadAdapter(
  candidate: Candidate,
  context: HarnessPluginContext,
  timeoutMs: number,
  diagnose: (diagnostic: HarnessPluginDiagnostic) => void,
  warmup: boolean,
  importGate: ImportGate,
  allowedSharedRoots?: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<LoadedAdapter> {
  const { manifest } = candidate;
  let expired = false;
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let slot: ImportGateSlot | undefined;
  let onAbort: (() => void) | undefined;
  const timeout = Promise.withResolvers<never>();
  const aborted = Promise.withResolvers<never>();

  const expire = (asCancelled: boolean) => {
    if (expired) return;
    expired = true;
    cancelled = asCancelled;
    // Releasing the slot is idempotent and lets queued imports continue even if this import hangs.
    slot?.release();
    if (asCancelled) aborted.reject(new PluginLoadCancelled());
    else timeout.reject(new PluginLoadTimeout());
  };

  if (signal?.aborted) throw new PluginLoadCancelled();
  if (signal) {
    onAbort = () => expire(true);
    signal.addEventListener("abort", onAbort, { once: true });
  }

  const operation = (async () => {
    const module: unknown = await importGate(async (gateSlot) => {
      slot = gateSlot;
      if (expired || signal?.aborted) return undefined;
      // The gate waits for a macrotask turn after acquiring the slot, so the timeout only covers
      // this plugin's own import and factory work, never its time waiting in the queue.
      timer = setTimeout(() => expire(false), timeoutMs);
      const entry = await pluginResourcePath(candidate.root, manifest.entry);
      if (!/\.(?:mjs|js)$/u.test(entry))
        throw new Error("Plugin entry must be an ESM JavaScript module");
      const parentRoot = candidate.sourceRoot ?? path.dirname(candidate.root);
      const isSharedRoot = allowedSharedRoots !== undefined && allowedSharedRoots.has(parentRoot);
      if (isSharedRoot) {
        const sharedStatus = await inspectSharedChunkDirectory(parentRoot, { allowEmpty: true });
        if (expired) return undefined;
        if (sharedStatus !== "absent" && sharedStatus !== "valid") {
          throw new Error("Plugin shared chunk directory is invalid");
        }
      }
      if (expired) return undefined;
      return import(pathToFileURL(entry).href);
    }, signal);
    if (expired || signal?.aborted) return undefined;
    const factory =
      manifest.kind === "usage" ? "createUsageStatisticsAdapter" : "createHarnessAdapter";
    if (
      !module ||
      typeof module !== "object" ||
      typeof Reflect.get(module, factory) !== "function"
    ) {
      throw new Error("Plugin entry has no Adapter factory");
    }
    const input = { ...context, environment: Object.freeze({ ...context.environment }) };
    const value =
      manifest.kind === "usage"
        ? await (module as HarnessUsageStatisticsPluginModule).createUsageStatisticsAdapter(input)
        : await (module as HarnessPluginModule).createHarnessAdapter(input);
    if (expired || signal?.aborted) {
      await closeCandidate(value).catch(() => diagnose({ id: manifest.id, code: "cleanupFailed" }));
      return undefined;
    }
    const valid = manifest.kind === "usage" ? isUsageAdapter(value) : isAdapter(value);
    if (!valid || value.harnessId !== manifest.id) {
      await closeCandidate(value).catch(() => diagnose({ id: manifest.id, code: "cleanupFailed" }));
      throw new Error("Plugin Adapter is invalid or expired");
    }
    const warmupTask =
      warmup && isAdapter(value)
        ? () => {
            try {
              const result = (module as HarnessPluginModule).warmup?.(value);
              void Promise.resolve(result).catch(() =>
                diagnose({ id: manifest.id, code: "warmupFailed" }),
              );
            } catch {
              diagnose({ id: manifest.id, code: "warmupFailed" });
            }
          }
        : undefined;
    return { adapter: value, ...(warmupTask ? { warmup: warmupTask } : {}) };
  })();

  try {
    const races: Array<Promise<LoadedAdapter | undefined>> = [
      operation,
      timeout.promise,
      aborted.promise,
    ];
    const loaded = await Promise.race(races);
    if (cancelled || signal?.aborted) {
      if (loaded)
        await closeCandidate(loaded.adapter).catch(() =>
          diagnose({ id: manifest.id, code: "cleanupFailed" }),
        );
      throw new PluginLoadCancelled();
    }
    if (expired) {
      if (loaded)
        await closeCandidate(loaded.adapter).catch(() =>
          diagnose({ id: manifest.id, code: "cleanupFailed" }),
        );
      throw new PluginLoadTimeout();
    }
    if (!loaded) throw new PluginLoadTimeout();
    return loaded;
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

class PluginLoadTimeout extends Error {}
class PluginLoadCancelled extends Error {}
class PluginLaunchSettingsUnreadable extends Error {}

export async function discoverLoadableHarnessPlugins(
  options: Pick<
    LoadHarnessPluginsOptions,
    | "roots"
    | "scope"
    | "enabledIds"
    | "reservedIds"
    | "onlyIds"
    | "sessionPlugins"
    | "sharedChunkRoots"
  >,
  diagnose: (diagnostic: HarnessPluginDiagnostic) => void = () => undefined,
): Promise<InstalledHarnessPlugin[]> {
  if (options.roots.length > 8) throw new Error("Too many Harness plugin roots");
  const scope = options.scope ?? "external";
  const { plugins: candidates, enabledIds } = await discoverHarnessPlugins(
    options.roots,
    (code) => diagnose({ code }),
    options.enabledIds,
    options.sharedChunkRoots !== undefined
      ? { sharedChunkRoots: options.sharedChunkRoots }
      : undefined,
  );
  const counts = new Map<string, number>();
  for (const { manifest } of candidates)
    counts.set(manifest.id, (counts.get(manifest.id) ?? 0) + 1);
  for (const id of enabledIds) {
    if (isHarnessPluginInScope(id, scope) && !counts.has(id)) diagnose({ id, code: "notFound" });
  }
  if (candidates.length > HARNESS_PLUGIN_LIMIT) {
    diagnose({ code: "invalidRoot" });
    return [];
  }
  const conflicted = new Set<string>();
  const pending: Candidate[] = [];
  for (const candidate of candidates) {
    const { manifest } = candidate;
    // Runtime ownership is checked before imports, factory calls, or warmup. An
    // enabled.json entry or onlyIds selection cannot widen the owner's scope.
    if (!isHarnessPluginInScope(manifest.id, scope)) continue;
    if (!candidate.enabled || (options.onlyIds && !options.onlyIds.has(manifest.id))) continue;
    if (options.sessionPlugins === false && manifest.kind !== "usage") continue;
    if (counts.get(manifest.id) !== 1 || options.reservedIds?.has(manifest.id)) {
      if (!conflicted.has(manifest.id)) diagnose({ id: manifest.id, code: "duplicateId" });
      conflicted.add(manifest.id);
      continue;
    }
    pending.push(candidate);
  }
  return pending;
}

/** Discover all manifests before importing any module, so duplicate IDs never win a race. */
export async function loadHarnessPlugins(
  options: LoadHarnessPluginsOptions,
): Promise<HarnessPluginRegistry> {
  const timeoutMs = options.loadTimeoutMs ?? 10_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    throw new Error("Plugin load timeout must be between 1 and 60000 milliseconds");
  }
  const scope = options.scope ?? options.registry?.scope ?? "external";
  const registry = options.registry ?? new HarnessPluginRegistry(scope);
  if (registry.scope !== scope) throw new Error("Plugin registry scope mismatch");
  // Diagnostics contain stable codes and public identity only, never module errors,
  // filesystem paths, configuration values, or credentials supplied by plugins.
  const diagnose = (diagnostic: HarnessPluginDiagnostic): void => {
    try {
      options.diagnose?.(diagnostic);
    } catch {
      /* Diagnostics cannot change loading. */
    }
  };
  let allowedSharedRoots: Set<string> | undefined;
  if (options.sharedChunkRoots !== undefined) {
    allowedSharedRoots = new Set<string>();
    for (const candidate of options.sharedChunkRoots) {
      if (!path.isAbsolute(candidate)) continue;
      try {
        allowedSharedRoots.add(await realpath(candidate));
      } catch {
        /* Non-existent preinstalled root cannot contribute shared chunks. */
      }
    }
  }
  const candidates = await discoverLoadableHarnessPlugins({ ...options, scope }, diagnose);
  const existing = new Set(registry.list().map(({ id }) => id));
  const replaceable = new Set<string>();
  if (options.replaceLoadTimeout) {
    for (const [id, adapter] of registry.adapters) {
      if (isLoadTimeoutPlaceholder(adapter)) replaceable.add(id);
    }
    for (const [id, adapter] of registry.usageAdapters) {
      if (isLoadTimeoutPlaceholder(adapter)) replaceable.add(id);
    }
  }
  const store = new HarnessEnablementStore(options.context.environment);
  const preferences = await store.read().catch(() => null);
  const disabled = new Set(preferences?.disabledIds);
  const pending = candidates.filter(
    ({ manifest }) =>
      (!existing.has(manifest.id) || replaceable.has(manifest.id)) &&
      (manifest.kind === "usage" || (preferences !== null && !disabled.has(manifest.id))),
  );
  // Each plugin gets a full import/factory budget. Four workers overlap a slow
  // neighbor without shrinking later plugins to whatever time remains.
  // Filesystem discovery and synchronous plugin execution are not preemptible.
  if (options.signal?.aborted) return registry;
  const importGate = options.importGate ?? createImportGate();
  let next = 0;
  let batch = pending;
  const loaded = new Map<
    Candidate,
    {
      descriptor: HarnessPluginDescriptor;
      adapter: PluginAdapter;
      warmup?: () => void;
    }
  >();
  const worker = async (): Promise<void> => {
    for (;;) {
      if (options.signal?.aborted) return;
      const candidate = batch[next++];
      if (!candidate) return;
      if (options.signal?.aborted) return;
      const { manifest } = candidate;
      const descriptor = harnessPluginDescriptorSchema.parse({
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        ...(manifest.kind ? { kind: manifest.kind } : {}),
        ...(manifest.launchCommand && !options.context.managedRemoteHost
          ? { launchCommand: true }
          : {}),
        ...(manifest.iconStyle ? { iconStyle: manifest.iconStyle } : {}),
        ...(manifest.links ? { links: manifest.links } : {}),
        ...(manifest.installation ? { installation: manifest.installation } : {}),
        ...(manifest.notice ? { notice: manifest.notice } : {}),
      });
      let adapter: PluginAdapter;
      let warmupTask: (() => void) | undefined;
      let failure: HarnessPluginDiagnosticCode | undefined;
      if (manifest.adapterApiVersion !== HARNESS_PLUGIN_API_VERSION) {
        failure = "incompatibleVersion";
        adapter = unavailableAdapter(descriptor, failure);
      } else {
        try {
          if (manifest.icon) descriptor.icon = await readPluginIcon(candidate.root, manifest.icon);
          const launchCommand = descriptor.launchCommand
            ? await options.launchCommandForPlugin?.(manifest.id).catch((error: unknown) => {
                // Do not fall back to discovery: the saved installation path was explicit.
                throw new PluginLaunchSettingsUnreadable(undefined, { cause: error });
              })
            : undefined;
          const loadedAdapter = await loadAdapter(
            candidate,
            { ...options.context, ...(launchCommand ? { launchCommand } : {}) },
            timeoutMs,
            diagnose,
            options.warmup !== false,
            importGate,
            allowedSharedRoots,
            options.signal,
          );
          adapter = loadedAdapter.adapter;
          warmupTask = loadedAdapter.warmup;
          if (options.signal?.aborted) {
            await adapter.close().catch(() => diagnose({ id: manifest.id, code: "cleanupFailed" }));
            return;
          }
        } catch (error) {
          if (error instanceof PluginLoadCancelled) return;
          failure =
            error instanceof PluginLoadTimeout
              ? "loadTimeout"
              : error instanceof PluginLaunchSettingsUnreadable
                ? "launchSettingsUnreadable"
                : "loadFailed";
          adapter = unavailableAdapter(descriptor, failure);
        }
      }
      if (failure) diagnose({ id: manifest.id, code: failure });
      loaded.set(candidate, {
        descriptor,
        adapter,
        ...(warmupTask ? { warmup: warmupTask } : {}),
      });
    }
  };
  const batches = options.onUsageAdaptersLoaded
    ? [
        pending.filter((c) => c.manifest.kind === "usage"),
        pending.filter((c) => c.manifest.kind !== "usage"),
      ]
    : [pending];
  const discardUnregistered = async (): Promise<void> => {
    const entries = [...loaded.values()];
    loaded.clear();
    for (const entry of entries) {
      await closeCandidate(entry.adapter).catch(() =>
        diagnose({ id: entry.descriptor.id, code: "cleanupFailed" }),
      );
    }
  };
  for (const [index, candidates] of batches.entries()) {
    batch = candidates;
    next = 0;
    await Promise.all(Array.from({ length: Math.min(4, batch.length) }, () => worker()));
    try {
      for (const candidate of batch) {
        if (options.signal?.aborted) {
          await discardUnregistered();
          return registry;
        }
        const entry = loaded.get(candidate);
        if (!entry) continue;
        if (replaceable.has(entry.descriptor.id)) {
          const approved = options.beforeReplaceLoadTimeout
            ? await options.beforeReplaceLoadTimeout(entry.descriptor, entry.adapter)
            : true;
          if (options.signal?.aborted) {
            await discardUnregistered();
            return registry;
          }
          if (!approved) {
            loaded.delete(candidate);
            await entry.adapter
              .close()
              .catch(() => diagnose({ id: entry.descriptor.id, code: "cleanupFailed" }));
            continue;
          }
          // Transfer ownership to the Registry before awaiting; Registry closes it on rejection.
          const replacing = registry.replaceLoadTimeout(
            entry.descriptor,
            entry.adapter,
            options.onLoadTimeoutReplaced
              ? (adapter, previous) =>
                  options.onLoadTimeoutReplaced!(entry.descriptor, adapter, previous)
              : undefined,
            options.beforeReplaceCommit
              ? (descriptor, adapter) => options.beforeReplaceCommit!(descriptor, adapter)
              : undefined,
          );
          // Only transfer ownership after the Registry accepted the call into its queue.
          loaded.delete(candidate);
          const replaced = await replacing;
          if (options.signal?.aborted) {
            await discardUnregistered();
            return registry;
          }
          if (!replaced) continue;
        } else {
          // Transfer ownership to the Registry before awaiting; Registry closes it on failure.
          const registering = registry.register(entry.descriptor, entry.adapter);
          // Only transfer ownership after the Registry accepted the call into its queue.
          loaded.delete(candidate);
          await registering;
          if (options.signal?.aborted) {
            await discardUnregistered();
            return registry;
          }
        }
        entry.warmup?.();
      }
    } catch (error) {
      await discardUnregistered();
      throw error;
    }
    if (options.signal?.aborted) {
      await discardUnregistered();
      return registry;
    }
    if (index === 0) options.onUsageAdaptersLoaded?.(registry.usageAdapters);
  }
  return registry;
}
