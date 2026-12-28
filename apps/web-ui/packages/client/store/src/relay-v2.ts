/**
 * Feature detection and fixed-origin storage scoping helpers for the Relay v2 web shell.
 *
 * When not running inside Relay v2 (`getRelayV2HostId() === ""`), all scoping helpers return
 * the base key unchanged so local, LAN, Desktop, and Relay v1 origins retain 100% of existing
 * browser storage keys, IndexedDB names, and BroadcastChannel names.
 */

export interface CodexhostRelayV2State {
  readonly mounted?: boolean;
  readonly sessionState?: string;
  readonly appVersion?: string;
  readonly assetSource?: string;
  readonly hostId?: string;
  readonly noSw?: boolean;
}

export interface CodexhostRelayV2SavedHost {
  readonly hostId: string;
  readonly relayUrl: string;
  readonly name: string;
  readonly platform?: string;
  readonly active: boolean;
}

export interface CodexhostRelayV2Global {
  readonly hostId?: string;
  readonly noSw?: boolean;
  disconnect?: () => void;
  switchHost?: () => void;
  listSavedHosts?: () => readonly CodexhostRelayV2SavedHost[];
  connectSavedHost?: (hostId: string, relayUrl?: string) => boolean;
  signOut?: () => void | Promise<void>;
  updateCurrentHostKey?: (nextSecret: string) => boolean | Promise<boolean>;
  getCurrentHostName?: () => string;
  getState?: () => CodexhostRelayV2State;
}

/** Read the Relay v2 global bridge exposed before SPA mount, if present. */
export function getRelayV2Global(): CodexhostRelayV2Global | undefined {
  const candidate = (globalThis as { __CODEXHOST_RELAY_V2__?: unknown }).__CODEXHOST_RELAY_V2__;
  return typeof candidate === "object" && candidate !== null
    ? (candidate as CodexhostRelayV2Global)
    : undefined;
}

/** Return the active Relay v2 host ID, or empty string when not running under Relay v2. */
export function getRelayV2HostId(): string {
  const g = getRelayV2Global();
  if (g === undefined) return "";
  const direct = typeof g.hostId === "string" ? g.hostId.trim() : "";
  if (direct.length > 0) return direct;
  try {
    const fromState = g.getState?.()?.hostId;
    return typeof fromState === "string" ? fromState.trim() : "";
  } catch {
    return "";
  }
}

/** Return whether the Relay v2 web shell is operating without a Service Worker. */
export function isRelayV2NoSw(): boolean {
  const g = getRelayV2Global();
  if (g === undefined) return false;
  if (g.noSw === true) return true;
  try {
    const state = g.getState?.();
    return Boolean(
      state?.noSw || state?.assetSource === "cdn-nosw" || state?.assetSource === "tunnel-nosw",
    );
  } catch {
    return false;
  }
}

/** Return whether a Relay v2 session with a concrete host identity is active. */
export function isRelayV2Active(): boolean {
  return Boolean(getRelayV2Global() && getRelayV2HostId());
}

/**
 * Scope a host-bound storage key, IndexedDB database name, BroadcastChannel name, or Web Lock
 * name by the active Relay v2 `hostId`. Returns `baseKey` unchanged outside Relay v2.
 */
export function scopeRelayV2StorageKey(baseKey: string): string {
  const hostId = getRelayV2HostId();
  return hostId.length > 0 ? `${baseKey}:${encodeURIComponent(hostId)}` : baseKey;
}

/**
 * Scope a dot-delimited storage key prefix (for example `"dsh.sidebar-right.v1."`) so prefixes
 * for distinct hosts (and the unscoped default prefix) never overlap under `startsWith(...)`.
 */
export function scopeRelayV2StoragePrefix(basePrefix: string): string {
  const hostId = getRelayV2HostId();
  if (hostId.length === 0) return basePrefix;
  const encoded = encodeURIComponent(hostId);
  return basePrefix.endsWith(".")
    ? `${basePrefix.slice(0, -1)}:${encoded}.`
    : `${basePrefix}:${encoded}`;
}

/** Non-sensitive active Codex data profile scope injected by the Web server (`"shared"` or 32-hex). */
export function getCodexHomeScope(): string | undefined {
  const raw = (globalThis as { __CODEXHOST_CODEX_HOME_SCOPE__?: unknown })
    .__CODEXHOST_CODEX_HOME_SCOPE__;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed === "shared" || /^[0-9a-f]{32}$/u.test(trimmed)) return trimmed;
  return undefined;
}

const CODEX_HOME_SCOPE_LISTENERS_KEY = Symbol.for("codexhost.codex-home-scope.listeners.v1");

function getCodexHomeScopeListeners(): Set<(scope: string) => void> {
  const host = globalThis as Record<PropertyKey, unknown>;
  let listeners = host[CODEX_HOME_SCOPE_LISTENERS_KEY] as Set<(scope: string) => void> | undefined;
  if (listeners === undefined) {
    listeners = new Set();
    host[CODEX_HOME_SCOPE_LISTENERS_KEY] = listeners;
  }
  return listeners;
}

/** Subscribe to late confirmation of `__CODEXHOST_CODEX_HOME_SCOPE__` (e.g. Relay v2 `$events.ready`). */
export function onCodexHomeScopeConfirmed(listener: (scope: string) => void): () => void {
  const listeners = getCodexHomeScopeListeners();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * True when the active Codex profile scope has not yet been confirmed:
 * - server explicitly injected `"unknown"` (or another non-scope string), or
 * - running in a Relay v2 static shell before `$events.ready` reports the Host's scope.
 */
export function isCodexHomeScopeUnconfirmed(): boolean {
  const raw = (globalThis as { __CODEXHOST_CODEX_HOME_SCOPE__?: unknown })
    .__CODEXHOST_CODEX_HOME_SCOPE__;
  if (typeof raw === "string") return getCodexHomeScope() === undefined;
  return isRelayV2Active();
}

/** Scope a Codex profile-sensitive storage key by both Relay v2 host and non-shared Codex profile. */
export function scopeCodexProfileStorageKey(baseKey: string): string {
  const relayScoped = scopeRelayV2StorageKey(baseKey);
  const scope = getCodexHomeScope();
  if (scope === undefined || scope === "shared") return relayScoped;
  return `${relayScoped}:codex-profile:${scope}`;
}
