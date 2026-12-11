import type { HarnessAdapter } from "@codexhost/harness-adapter";
import {
  harnessInstallationParamsSchema,
  harnessInstallationStateSchema,
  type HarnessInstallationState,
} from "@codexhost/shared-contracts";

export class HarnessInstallationError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = "HarnessInstallationError";
  }
}

export const HARNESS_INSTALLATION_CHECK_TTL_MS = 5 * 60_000;
const MAX_CACHED_INSTALLATION_CHECKS = 64;

interface AdapterCheckCacheState {
  generation: number;
  inFlight?: {
    readonly globalGeneration: number;
    readonly generation: number;
    readonly promise: Promise<HarnessInstallationState>;
  };
}

interface CachedCheckEntry {
  readonly adapter: HarnessAdapter;
  readonly globalGeneration: number;
  readonly generation: number;
  readonly state: HarnessInstallationState;
  readonly expiresAt: number;
}

const installing = new WeakMap<HarnessAdapter, Promise<HarnessInstallationState>>();
const adapterCheckStates = new WeakMap<HarnessAdapter, AdapterCheckCacheState>();
const cachedChecksByHarnessId = new Map<string, CachedCheckEntry>();
let globalCacheGeneration = 0;

function stateForAdapter(adapter: HarnessAdapter): AdapterCheckCacheState {
  let state = adapterCheckStates.get(adapter);
  if (!state) {
    state = { generation: 0 };
    adapterCheckStates.set(adapter, state);
  }
  return state;
}

function readCachedCheck(
  harnessId: string,
  adapter: HarnessAdapter,
  now = Date.now(),
): HarnessInstallationState | undefined {
  const cached = cachedChecksByHarnessId.get(harnessId);
  if (!cached) return undefined;
  const adapterState = adapterCheckStates.get(adapter);
  if (
    cached.adapter !== adapter ||
    cached.globalGeneration !== globalCacheGeneration ||
    cached.generation !== (adapterState?.generation ?? 0) ||
    cached.expiresAt <= now
  ) {
    cachedChecksByHarnessId.delete(harnessId);
    return undefined;
  }
  cachedChecksByHarnessId.delete(harnessId);
  cachedChecksByHarnessId.set(harnessId, cached);
  return cached.state;
}

function writeCachedCheck(
  harnessId: string,
  adapter: HarnessAdapter,
  globalGeneration: number,
  generation: number,
  state: HarnessInstallationState,
  now = Date.now(),
): void {
  const currentGeneration = stateForAdapter(adapter).generation;
  if (globalGeneration !== globalCacheGeneration || generation !== currentGeneration) return;
  cachedChecksByHarnessId.delete(harnessId);
  cachedChecksByHarnessId.set(harnessId, {
    adapter,
    globalGeneration,
    generation,
    state,
    expiresAt: now + HARNESS_INSTALLATION_CHECK_TTL_MS,
  });
  while (cachedChecksByHarnessId.size > MAX_CACHED_INSTALLATION_CHECKS) {
    const oldest = cachedChecksByHarnessId.keys().next();
    if (oldest.done) break;
    cachedChecksByHarnessId.delete(oldest.value);
  }
}

/** Invalidate cached Harness installation check results (single plugin or all). */
export function invalidateHarnessInstallationCache(
  harnessId?: string,
  adapter?: HarnessAdapter,
): void {
  if (adapter) {
    const state = stateForAdapter(adapter);
    state.generation += 1;
    delete state.inFlight;
  }
  if (harnessId === undefined) {
    globalCacheGeneration += 1;
    cachedChecksByHarnessId.clear();
    return;
  }
  const existing = cachedChecksByHarnessId.get(harnessId);
  if (existing && !adapter) {
    const state = stateForAdapter(existing.adapter);
    state.generation += 1;
    delete state.inFlight;
  }
  cachedChecksByHarnessId.delete(harnessId);
}

/** Public plugin capability only. The Renderer cannot supply commands, URLs or paths. */
export async function handleHarnessInstallation(
  params: unknown,
  adapters: ReadonlyMap<string, HarnessAdapter>,
): Promise<HarnessInstallationState> {
  const parsed = harnessInstallationParamsSchema.safeParse(params);
  if (!parsed.success)
    throw new HarnessInstallationError(-32602, "Invalid Harness installation request");
  const { harnessId, action, confirmedVersion } = parsed.data;
  const adapter = adapters.get(harnessId);
  if (!adapter?.installation)
    throw new HarnessInstallationError(
      -32078,
      "Harness version management is unavailable on this Host",
    );
  const install = adapter.install?.bind(adapter);
  const installation = adapter.installation.bind(adapter);
  if (action === "install" && !install)
    throw new HarnessInstallationError(
      -32078,
      "Automatic installation is unavailable on this Host. Use the official installation guide.",
    );
  try {
    const pending = installing.get(adapter);
    if (pending) return await pending;
    if (action === "check") {
      const cached = readCachedCheck(harnessId, adapter);
      if (cached) return cached;
      const checkState = stateForAdapter(adapter);
      if (
        checkState.inFlight?.globalGeneration === globalCacheGeneration &&
        checkState.inFlight.generation === checkState.generation
      ) {
        return await checkState.inFlight.promise;
      }
      const globalGeneration = globalCacheGeneration;
      const generation = checkState.generation;
      const checkPromise = (async () => {
        const raw = await (confirmedVersion === undefined
          ? installation("check")
          : installation("check", confirmedVersion));
        const validated = harnessInstallationStateSchema.parse(raw);
        if (adapters.get(harnessId) === adapter)
          writeCachedCheck(harnessId, adapter, globalGeneration, generation, validated);
        return validated;
      })();
      checkState.inFlight = { globalGeneration, generation, promise: checkPromise };
      try {
        return await checkPromise;
      } finally {
        if (checkState.inFlight?.promise === checkPromise) {
          delete checkState.inFlight;
        }
      }
    }
    invalidateHarnessInstallationCache(harnessId, adapter);
    if (action === "install") {
      const operation = (async () => {
        // Never overwrite an existing or merely unauthenticated installation.
        const inspection = await adapter.inspect({ refresh: true });
        if (inspection.status !== "notInstalled")
          throw new Error("Harness is already installed or its state is uncertain");
        if (!install || adapters.get(harnessId) !== adapter)
          throw new Error("Installation capability unavailable");
        await install();
        return harnessInstallationStateSchema.parse(await installation("check"));
      })();
      installing.set(adapter, operation);
      try {
        return await operation;
      } finally {
        installing.delete(adapter);
        invalidateHarnessInstallationCache(harnessId, adapter);
      }
    }
    try {
      return harnessInstallationStateSchema.parse(
        await (confirmedVersion === undefined
          ? installation(action)
          : installation(action, confirmedVersion)),
      );
    } finally {
      invalidateHarnessInstallationCache(harnessId, adapter);
    }
  } catch {
    // Native output may include credentials or paths. Never forward an arbitrary plugin exception.
    throw new HarnessInstallationError(
      -32077,
      action === "install"
        ? "Harness installation failed or its CLI version could not be confirmed. Check network access, prerequisites and installation permissions in the official guide, then diagnose the connection before retrying."
        : action === "update"
          ? "Harness update failed or its new version could not be confirmed. Check the native installation and check for updates again."
          : "Could not check Harness versions. Check the native installation and retry.",
    );
  }
}
