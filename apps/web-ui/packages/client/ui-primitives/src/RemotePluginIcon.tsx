import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { HarnessPluginDescriptor } from "@codexhost/shared-contracts";
import {
  peerIdFromRemoteHostId,
  remotePeerHarnessPresentationPath,
} from "@codexhost/shared-contracts/remote-peers";
import { harnessIconSources } from "./harness-icon-sources.ts";

type Presentation = NonNullable<HarnessPluginDescriptor["iconStyle"]>;
type Presentations = Record<string, Presentation | null>;
type CatalogEntry = { icons: Presentations; stale: boolean; freshRevision: number };
const PEER_HARNESS_ICON_PREFIX = "/harness-icons/peer/";
const pending = new Map<string, Promise<CatalogEntry | null>>();
const catalogGeneration = new Map<string, number>();
const resolved = new Map<string, CatalogEntry>();
const unavailable = new Set<string>();
const subscribers = new Map<string, Set<() => void>>();
const scheduledRetries = new Map<
  string,
  { attempt: number; timer: ReturnType<typeof setTimeout> | undefined }
>();
const peerOnlineById = new Map<string, boolean>();
const peerAvailabilityListeners = new Set<() => void>();
const CATALOG_RETRY_DELAYS_MS = [1_500, 3_000, 6_000, 12_000] as const;
const BITMAP_RETRY_DELAYS_MS = [2_000, 4_000, 8_000] as const;

function peerIdFromIconUrl(url: string): string | undefined {
  if (!url.startsWith(PEER_HARNESS_ICON_PREFIX)) return undefined;
  const rest = url.slice(PEER_HARNESS_ICON_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return undefined;
  try {
    return decodeURIComponent(rest.slice(0, slash));
  } catch {
    return undefined;
  }
}

function normalizePeerId(idOrHostId: string): string | undefined {
  if (!idOrHostId) return undefined;
  return peerIdFromRemoteHostId(idOrHostId) ?? idOrHostId;
}

function isPeerUrlKnownOffline(url: string): boolean {
  const peerId = peerIdFromIconUrl(url);
  return peerId !== undefined && peerOnlineById.get(peerId) === false;
}

function subscribePeerAvailability(listener: () => void): () => void {
  peerAvailabilityListeners.add(listener);
  return () => {
    peerAvailabilityListeners.delete(listener);
  };
}

function notifyPeerAvailability(): void {
  for (const listener of [...peerAvailabilityListeners]) listener();
}

function pauseScheduledRetry(url: string): void {
  const state = scheduledRetries.get(url);
  if (!state || state.timer === undefined) return;
  clearTimeout(state.timer);
  state.timer = undefined;
}

function clearScheduledRetry(url: string): void {
  const state = scheduledRetries.get(url);
  if (!state) return;
  if (state.timer !== undefined) clearTimeout(state.timer);
  scheduledRetries.delete(url);
}

function invalidatePendingCatalog(url: string): void {
  catalogGeneration.set(url, (catalogGeneration.get(url) ?? 0) + 1);
  pending.delete(url);
}

function scheduleCatalogFetch(url: string): void {
  if (unavailable.has(url)) {
    clearScheduledRetry(url);
    return;
  }
  if (isPeerUrlKnownOffline(url)) {
    pauseScheduledRetry(url);
    return;
  }
  const existing = resolved.get(url);
  if (existing && !existing.stale) {
    clearScheduledRetry(url);
    return;
  }
  const activeSubs = subscribers.get(url);
  if (!activeSubs || activeSubs.size === 0) {
    pauseScheduledRetry(url);
    return;
  }
  let state = scheduledRetries.get(url);
  if (!state) {
    state = { attempt: 0, timer: undefined };
    scheduledRetries.set(url, state);
  }
  if (state.timer !== undefined) return;
  // While holding a stale snapshot with active subscribers, keep revalidating at the capped interval
  // until a fresh response lands; hard failures without any snapshot stay bounded.
  const delay = existing?.stale
    ? CATALOG_RETRY_DELAYS_MS[Math.min(state.attempt, CATALOG_RETRY_DELAYS_MS.length - 1)]
    : CATALOG_RETRY_DELAYS_MS[state.attempt];
  if (delay === undefined) return;
  state.attempt += 1;
  state.timer = setTimeout(() => {
    state.timer = undefined;
    if (!subscribers.get(url)?.size) return;
    if (unavailable.has(url) || isPeerUrlKnownOffline(url)) return;
    void load(url).catch(() => undefined);
  }, delay);
}

function subscribeCatalog(url: string, listener: () => void): () => void {
  let set = subscribers.get(url);
  if (!set) {
    set = new Set();
    subscribers.set(url, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0 && subscribers.get(url) === set) {
      subscribers.delete(url);
      // Cancel pending timers while nothing is mounted, keeping backoff attempt counts so
      // mount/unmount cycles do not reset retries back to 0.
      pauseScheduledRetry(url);
    }
  };
}

function notifyCatalog(url: string): void {
  const set = subscribers.get(url);
  if (!set) return;
  for (const listener of [...set]) listener();
}

/** One metadata request per catalog URL, shared by rows and picker entries. */
function load(url: string): Promise<CatalogEntry | null> {
  if (unavailable.has(url)) return Promise.resolve(null);
  const cached = resolved.get(url);
  if (cached && !cached.stale) return Promise.resolve(cached);
  const existing = pending.get(url);
  if (existing) return existing;
  const generation = catalogGeneration.get(url) ?? 0;
  const isCurrent = () => (catalogGeneration.get(url) ?? 0) === generation;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20_000);
  const request = fetch(url, {
    credentials: "same-origin",
    cache: cached?.stale ? "no-store" : "default",
    signal: controller.signal,
  })
    .then(async (response) => {
      if (!isCurrent()) return null;
      if (response.status === 404 || response.status === 410) {
        unavailable.add(url);
        clearScheduledRetry(url);
        pending.delete(url);
        return null;
      }
      if (!response.ok) throw new Error("Icon presentation unavailable");
      const value: unknown = await response.json();
      if (!isCurrent()) return null;
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error("Invalid icon catalog");
      const stale = response.headers.get("x-codexhost-icon-stale") === "1";
      const prev = resolved.get(url);
      const freshRevision =
        !stale && prev?.stale ? prev.freshRevision + 1 : (prev?.freshRevision ?? 0);
      const entry: CatalogEntry = {
        icons: value as Presentations,
        stale,
        freshRevision,
      };
      unavailable.delete(url);
      resolved.set(url, entry);
      pending.delete(url);
      if (entry.stale) {
        scheduleCatalogFetch(url);
      } else {
        clearScheduledRetry(url);
      }
      notifyCatalog(url);
      return entry;
    })
    .catch((error) => {
      if (isCurrent()) {
        pending.delete(url);
        scheduleCatalogFetch(url);
      }
      throw error;
    })
    .finally(() => clearTimeout(timeout));
  pending.set(url, request);
  return request;
}

export interface SyncRemotePeerIconAvailabilityOptions {
  /** Retry negative-cached 404 catalogs for Peers already recorded as online. */
  readonly retryUnavailable?: boolean;
}

/**
 * Publish known online/offline state for remote Peers so offline Peers skip catalog fetches
 * and Peers transitioning back to connected invalidate negative-cached 404s.
 */
export function syncRemotePeerIconAvailability(
  availability: Iterable<readonly [string, boolean]> | Readonly<Record<string, boolean>>,
  options?: SyncRemotePeerIconAvailabilityOptions,
): void {
  const entries: Iterable<readonly [string, boolean]> =
    Symbol.iterator in availability
      ? (availability as Iterable<readonly [string, boolean]>)
      : Object.entries(availability);
  const retryUnavailable = options?.retryUnavailable === true;
  let stateChanged = false;
  const recoveredUrls: string[] = [];
  for (const [rawId, online] of entries) {
    const peerId = normalizePeerId(rawId);
    if (!peerId) continue;
    const prev = peerOnlineById.get(peerId);
    const url = remotePeerHarnessPresentationPath(peerId);
    if (prev === online) {
      if (online && retryUnavailable && unavailable.delete(url)) {
        clearScheduledRetry(url);
        invalidatePendingCatalog(url);
        if (subscribers.get(url)?.size) {
          recoveredUrls.push(url);
        }
      }
      continue;
    }
    peerOnlineById.set(peerId, online);
    stateChanged = true;
    if (online) {
      const wasUnavailable = unavailable.delete(url);
      clearScheduledRetry(url);
      if (prev === false || wasUnavailable) {
        invalidatePendingCatalog(url);
      }
      const existing = resolved.get(url);
      if (subscribers.get(url)?.size && (wasUnavailable || !existing || existing.stale)) {
        recoveredUrls.push(url);
      }
    } else {
      pauseScheduledRetry(url);
      invalidatePendingCatalog(url);
    }
  }
  if (stateChanged) {
    notifyPeerAvailability();
  }
  for (const url of recoveredUrls) {
    void load(url).catch(() => undefined);
  }
}

/** True when any peer catalog is negative-cached or has mounted subscribers waiting for reconnect. */
export function hasPendingRemotePeerIconRecovery(): boolean {
  for (const url of unavailable) {
    if (peerIdFromIconUrl(url) !== undefined) return true;
  }
  for (const url of subscribers.keys()) {
    const peerId = peerIdFromIconUrl(url);
    if (peerId !== undefined && peerOnlineById.get(peerId) === false) return true;
  }
  return false;
}

/** Reset module-level catalog caches and timers (for isolated unit tests). */
export function resetRemotePluginIconStateForTest(): void {
  for (const url of [...scheduledRetries.keys()]) {
    clearScheduledRetry(url);
  }
  pending.clear();
  catalogGeneration.clear();
  resolved.clear();
  unavailable.clear();
  subscribers.clear();
  peerOnlineById.clear();
  peerAvailabilityListeners.clear();
}

/** A display-only consumer of validated plugin presentation data. Never insert
 * plugin SVG markup; render only the contract's path primitives. */
export function RemotePluginIcon({
  id,
  src,
  presentationUrl,
  presentation: presentationProp,
  hostOnline,
  size,
  className,
  fallback,
}: {
  id: string;
  src: string;
  presentationUrl: string;
  presentation?: Presentation | null | undefined;
  /** False when the owning remote Peer is known offline; skips requests until reconnected. */
  hostOnline?: boolean | undefined;
  size: number;
  className?: string;
  fallback: ReactNode;
}): ReactNode {
  const peerId = peerIdFromIconUrl(presentationUrl) ?? peerIdFromIconUrl(src);
  const knownPeerOnline = useSyncExternalStore(
    subscribePeerAvailability,
    () => (peerId === undefined ? undefined : peerOnlineById.get(peerId)),
    () => (peerId === undefined ? undefined : peerOnlineById.get(peerId)),
  );
  const peerOffline =
    peerId !== undefined &&
    (hostOnline === false || (hostOnline === undefined && knownPeerOnline === false));

  const [catalog, setCatalog] = useState<{
    url: string;
    icons: Presentations;
    freshRevision: number;
  } | null>(() => {
    const entry = resolved.get(presentationUrl);
    return entry
      ? { url: presentationUrl, icons: entry.icons, freshRevision: entry.freshRevision }
      : null;
  });
  const prevStateRef = useRef<{ url: string; peerOffline: boolean }>({
    url: presentationUrl,
    peerOffline,
  });

  useEffect(() => {
    const prev = prevStateRef.current;
    prevStateRef.current = { url: presentationUrl, peerOffline };
    const recoveredFromOffline = prev.url === presentationUrl && prev.peerOffline && !peerOffline;

    if (presentationUrl === "") return;
    let active = true;

    const unsubscribe = subscribeCatalog(presentationUrl, () => {
      if (!active) return;
      const entry = resolved.get(presentationUrl);
      if (entry) {
        setCatalog({
          url: presentationUrl,
          icons: entry.icons,
          freshRevision: entry.freshRevision,
        });
      }
    });

    if (peerOffline) {
      pauseScheduledRetry(presentationUrl);
      const existing = resolved.get(presentationUrl);
      if (existing) {
        setCatalog({
          url: presentationUrl,
          icons: existing.icons,
          freshRevision: existing.freshRevision,
        });
      }
      return () => {
        active = false;
        unsubscribe();
      };
    }

    if (recoveredFromOffline) {
      unavailable.delete(presentationUrl);
      clearScheduledRetry(presentationUrl);
    }

    const onOnline = () => {
      if (unavailable.has(presentationUrl)) return;
      const entry = resolved.get(presentationUrl);
      if (!entry || entry.stale) {
        clearScheduledRetry(presentationUrl);
        void load(presentationUrl).catch(() => undefined);
      }
    };
    if (typeof window !== "undefined") {
      window.addEventListener("online", onOnline);
    }

    const existing = resolved.get(presentationUrl);
    if (existing) {
      setCatalog({
        url: presentationUrl,
        icons: existing.icons,
        freshRevision: existing.freshRevision,
      });
      if (existing.stale && !unavailable.has(presentationUrl)) {
        scheduleCatalogFetch(presentationUrl);
      }
    } else if (!unavailable.has(presentationUrl)) {
      if (scheduledRetries.has(presentationUrl)) {
        scheduleCatalogFetch(presentationUrl);
      } else {
        void load(presentationUrl).then(
          (entry) => {
            if (active && entry) {
              setCatalog({
                url: presentationUrl,
                icons: entry.icons,
                freshRevision: entry.freshRevision,
              });
            }
          },
          () => {
            if (active) {
              setCatalog((current) => (current?.url === presentationUrl ? current : null));
            }
          },
        );
      }
    }

    return () => {
      active = false;
      unsubscribe();
      if (typeof window !== "undefined") {
        window.removeEventListener("online", onOnline);
      }
    };
  }, [presentationUrl, peerOffline]);
  // Avoid flashing a fixed-black, padded source image while vector metadata loads.
  const activeCatalog = catalog?.url === presentationUrl ? catalog : null;
  const inlinePresentation =
    presentationProp !== undefined
      ? presentationProp
      : presentationUrl === ""
        ? harnessIconSources(id).presentation
        : undefined;
  if (inlinePresentation === undefined && presentationUrl !== "" && !activeCatalog) return fallback;
  const presentation =
    inlinePresentation !== undefined ? inlinePresentation : activeCatalog?.icons[id];
  if (presentation?.vector) {
    const { paths, color, viewBox } = presentation.vector;
    return (
      <svg
        className={className}
        viewBox={viewBox}
        width={size}
        height={size}
        aria-hidden="true"
        focusable="false"
        style={{ fill: color, flex: "none" }}
      >
        {paths.map((path, index) => (
          <path key={index} d={path.d} fillRule={path.fillRule} fill={path.fill} />
        ))}
      </svg>
    );
  }
  if (!src || peerOffline) return fallback;
  const revision = activeCatalog?.freshRevision ?? 0;
  const bitmapSrc = revision > 0 ? `${src}${src.includes("?") ? "&" : "?"}v=${revision}` : src;
  return (
    <BitmapIcon
      key={bitmapSrc}
      src={bitmapSrc}
      size={size}
      className={className}
      presentation={presentation}
      fallback={fallback}
    />
  );
}

function BitmapIcon({
  src,
  size,
  className,
  presentation,
  fallback,
}: {
  src: string;
  size: number;
  className: string | undefined;
  presentation: Presentation | null | undefined;
  fallback: ReactNode;
}): ReactNode {
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!failed || src.startsWith("data:")) return;
    const delay = BITMAP_RETRY_DELAYS_MS[attempt];
    if (delay === undefined) return;
    const timer = setTimeout(() => {
      setAttempt((value) => value + 1);
      setFailed(false);
    }, delay);
    return () => clearTimeout(timer);
  }, [attempt, failed, src]);
  if (failed) return fallback;
  const imgSrc = attempt === 0 ? src : `${src}${src.includes("?") ? "&" : "?"}r=${attempt}`;
  return (
    <img
      src={imgSrc}
      width={size}
      height={size}
      className={className}
      alt=""
      aria-hidden="true"
      draggable={false}
      style={{
        objectFit: "contain",
        flex: "none",
        ...(presentation?.borderRadius === undefined
          ? {}
          : { borderRadius: `${presentation.borderRadius}%` }),
        ...(presentation?.background ? { background: presentation.background } : {}),
        ...(presentation?.paddingRatio
          ? {
              boxSizing: "border-box",
              padding: Math.max(1, Math.round(size * presentation.paddingRatio)),
            }
          : {}),
      }}
      onError={() => setFailed(true)}
    />
  );
}
