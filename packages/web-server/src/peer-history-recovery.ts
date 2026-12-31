import { RpcError } from "./transport.ts";

const TRANSIENT_HISTORY_HTTP_STATUSES = new Set([502, 503, 504]);
const DEFAULT_RECOVERY_DELAYS_MS: readonly number[] = [2_000, 5_000];

const CATALOG_FINGERPRINT_KEYS = [
  "title",
  "roleSnapshot",
  "remoteHost",
  "nativeConnection",
  "nativeDiscovery",
  "remoteHistoryError",
  "attachmentInput",
  "imageLimits",
  "threadTreeParent",
  "threadTreeDescendantCount",
] as const;

export interface PeerCatalogProjectionEntry {
  readonly online: boolean;
  readonly peerOwnershipAvailable?: boolean | undefined;
  readonly peerTreeParent?: string | null | undefined;
  readonly hadPeerTreeParent?: boolean | undefined;
}

export interface PeerCatalogProjectionSummary {
  readonly projections: {
    readonly values: Readonly<Record<string, unknown>>;
  };
}

/** True for transient remote-peer read failures that may succeed on a bounded background retry. */
export function isTransientPeerHistoryError(error: unknown): boolean {
  if (!(error instanceof RpcError)) return false;
  if (error.code === "remote/timeout") return true;
  if (error.code !== "remote/request-failed") return false;
  const status = (error.details as { httpStatus?: unknown } | undefined)?.httpStatus;
  return typeof status === "number" && TRANSIENT_HISTORY_HTTP_STATUSES.has(status);
}

/** Catalog-owned projections mirrored onto Peer views and replayed on `session/control` reconnect. */
export function peerCatalogProjectionEntries(
  entry: PeerCatalogProjectionEntry,
  nextSummary: PeerCatalogProjectionSummary,
): Array<[string, unknown]> {
  const values = nextSummary.projections.values;
  const entries: Array<[string, unknown]> = [
    ["title", values.title],
    ["remoteHost", values.remoteHost],
    [
      "nativeConnection",
      entry.online
        ? values.nativeConnection
        : {
            state: "reconnecting",
            message: "Remote peer offline; check its connection.",
          },
    ],
    ["nativeDiscovery", values.nativeDiscovery],
    ["remoteHistoryError", values.remoteHistoryError ?? null],
    ["attachmentInput", values.attachmentInput],
  ];
  if (values.roleSnapshot !== undefined) {
    entries.push(["roleSnapshot", values.roleSnapshot]);
  }
  if ("imageLimits" in values) {
    entries.push(["imageLimits", values.imageLimits]);
  }
  if (entry.peerOwnershipAvailable && entry.peerTreeParent !== undefined) {
    entries.push(["threadTreeParent", entry.peerTreeParent]);
  } else if (entry.hadPeerTreeParent) {
    entries.push(["threadTreeParent", null]);
  }
  if ("threadTreeDescendantCount" in values) {
    entries.push(["threadTreeDescendantCount", values.threadTreeDescendantCount]);
  }
  return entries;
}

/** Snapshot serialized fingerprints of catalog-owned projections before retiring a Peer view. */
export function captureCatalogFingerprints(
  projections: Record<string, unknown>,
): Map<string, string> {
  const fingerprints = new Map<string, string>();
  for (const key of CATALOG_FINGERPRINT_KEYS) {
    if (Object.hasOwn(projections, key)) {
      fingerprints.set(key, JSON.stringify(projections[key]) ?? "undefined");
    }
  }
  return fingerprints;
}

interface RecoveryState {
  timer?: NodeJS.Timeout;
  cancelled: boolean;
  attempt: number;
  running: boolean;
}

/**
 * Bounded per-session retry scheduler for transient Peer history failures outside the watched
 * `ChRealtime` loop (e.g. post-delivery refreshes and SWR background reconciliations).
 */
export class PeerHistoryRecovery {
  private readonly pending = new Map<string, RecoveryState>();

  schedule(
    sessionId: string,
    run: () => Promise<boolean>,
    delaysMs: readonly number[] = DEFAULT_RECOVERY_DELAYS_MS,
  ): void {
    if (this.pending.has(sessionId) || delaysMs.length === 0) return;
    const state: RecoveryState = { cancelled: false, attempt: 0, running: false };
    this.pending.set(sessionId, state);

    const arm = () => {
      if (state.cancelled || this.pending.get(sessionId) !== state) return;
      const delayMs = delaysMs[state.attempt];
      if (delayMs === undefined) {
        this.pending.delete(sessionId);
        return;
      }
      state.attempt += 1;
      state.timer = setTimeout(() => {
        delete state.timer;
        if (state.cancelled || this.pending.get(sessionId) !== state) return;
        state.running = true;
        void run().then(
          (settled) => {
            state.running = false;
            if (state.cancelled || this.pending.get(sessionId) !== state) return;
            if (settled) {
              this.pending.delete(sessionId);
            } else {
              arm();
            }
          },
          () => {
            state.running = false;
            if (state.cancelled || this.pending.get(sessionId) !== state) return;
            arm();
          },
        );
      }, delayMs);
      state.timer.unref();
    };

    arm();
  }

  cancel(sessionId: string): void {
    const state = this.pending.get(sessionId);
    if (!state) return;
    state.cancelled = true;
    if (state.timer !== undefined) clearTimeout(state.timer);
    this.pending.delete(sessionId);
  }

  cancelAll(): void {
    for (const state of this.pending.values()) {
      state.cancelled = true;
      if (state.timer !== undefined) clearTimeout(state.timer);
    }
    this.pending.clear();
  }
}
