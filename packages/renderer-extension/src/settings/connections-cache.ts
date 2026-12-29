import type {
  RendererConnectionDiagnostics,
  RendererConnectionSnapshot,
} from "./connections-page.js";

export const CONNECTIONS_PROBE_CONCURRENCY = 2;

const documentSnapshots = new WeakMap<Document, RendererConnectionSnapshot>();
const boundedDiagnosticsCache = new WeakMap<
  RendererConnectionDiagnostics,
  RendererConnectionDiagnostics
>();

function createConcurrencyGate(limit: number) {
  let active = 0;
  const waiters: Array<() => void> = [];
  const release = (): void => {
    const next = waiters.shift();
    if (next) next();
    else active -= 1;
  };
  return async <T>(run: () => Promise<T>): Promise<T> => {
    if (active >= limit) {
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    } else {
      active += 1;
    }
    try {
      return await run();
    } finally {
      release();
    }
  };
}

function hasKnownConnectionsData(snapshot: RendererConnectionSnapshot): boolean {
  return snapshot.hosts.some(
    (host) =>
      host.agents.length > 0 ||
      Boolean(host.directoryError) ||
      host.directoryUnsupported === true ||
      Boolean(host.codex && host.codex.availability !== "checking"),
  );
}

/** Stores the latest populated Connections snapshot for immediate reuse on page remount. */
export function rememberConnectionsSnapshot(
  document: Document,
  snapshot: RendererConnectionSnapshot | null,
): void {
  if (snapshot && hasKnownConnectionsData(snapshot)) {
    documentSnapshots.set(document, snapshot);
  }
}

/**
 * Returns the live snapshot once populated, or falls back to the last known snapshot
 * for the same Document while diagnostics is still warming up so rows render immediately.
 */
export function resolveConnectionsSnapshot(
  document: Document,
  liveSnapshot: RendererConnectionSnapshot | null,
): RendererConnectionSnapshot | null {
  if (!liveSnapshot) return null;
  if (hasKnownConnectionsData(liveSnapshot)) {
    documentSnapshots.set(document, liveSnapshot);
    return liveSnapshot;
  }
  return documentSnapshots.get(document) ?? liveSnapshot;
}

/**
 * Wraps `diagnostics.installation(..., "check")` with a per-diagnostics bounded concurrency
 * gate (default <= 2) so mounting Connections never saturates browser HTTP/1.1 lanes.
 * Memoized in a WeakMap so connection-versions session stores preserve identity across mounts.
 */
export function boundConnectionsProbeDiagnostics(
  diagnostics: RendererConnectionDiagnostics | null,
  limit = CONNECTIONS_PROBE_CONCURRENCY,
): RendererConnectionDiagnostics | null {
  if (!diagnostics?.installation) return diagnostics;
  const existing = boundedDiagnosticsCache.get(diagnostics);
  if (existing) return existing;
  const gate = createConcurrencyGate(Math.max(1, limit));
  const rawInstallation = diagnostics.installation.bind(diagnostics);
  const wrapped: RendererConnectionDiagnostics = new Proxy(diagnostics, {
    get(target, prop, receiver) {
      if (prop === "installation") {
        return (
          hostId: string,
          agent: string,
          action: "check" | "update" | "install",
          confirmedVersion?: string,
        ) => {
          const invoke = () =>
            confirmedVersion === undefined
              ? rawInstallation(hostId, agent, action)
              : rawInstallation(hostId, agent, action, confirmedVersion);
          return action === "check" ? gate(invoke) : invoke();
        };
      }
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  boundedDiagnosticsCache.set(diagnostics, wrapped);
  return wrapped;
}
