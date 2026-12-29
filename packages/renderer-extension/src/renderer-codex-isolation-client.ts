import { ZodError } from "zod";
import {
  CODEX_ISOLATION_GET_METHOD,
  CODEX_ISOLATION_SET_METHOD,
  codexIsolationSetParamsSchema,
  codexIsolationStateSchema,
  type CodexIsolationSetParams,
  type CodexIsolationState,
} from "@codexhost/shared-contracts";
import { isUnsupportedMethod } from "./renderer-request-sender.js";

export interface RendererCodexIsolationClient {
  getCodexIsolationSettings(): Promise<CodexIsolationState>;
  setCodexIsolationSettings(input: CodexIsolationSetParams): Promise<CodexIsolationState>;
}

// The Web gateway and the Desktop/Console renderer can confirm a scope after first paint.
const scopeListeners = Symbol.for("codexhost.codex-home-scope.listeners.v1");
const scopeHost = globalThis as typeof globalThis & {
  __CODEXHOST_CODEX_HOME_SCOPE__?: string;
  [scopeListeners]?: Set<(scope: string) => void>;
};
let scopeGeneration = 0;
let connectionGeneration = 0;

export function onCodexHomeScopeChanged(listener: () => void): () => void {
  const listeners = (scopeHost[scopeListeners] ??= new Set());
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function activeCodexHomeScope(explicit?: string | null): string | null {
  const candidate = explicit === undefined ? scopeHost.__CODEXHOST_CODEX_HOME_SCOPE__ : explicit;
  if (typeof candidate !== "string") return null;
  const trimmed = candidate.trim();
  return trimmed === "shared" || /^[0-9a-f]{32}$/u.test(trimmed) ? trimmed : null;
}

/** A Console request can outlive a disconnect and return to the same profile name. */
export function captureCodexHomeScope() {
  const scope = activeCodexHomeScope();
  const generation = scopeGeneration;
  return {
    scope,
    isCurrent: () => generation === scopeGeneration && scope === activeCodexHomeScope(),
  };
}

export function relayScope(): string {
  const g = (
    globalThis as {
      __CODEXHOST_RELAY_V2__?: { hostId?: unknown; getState?: () => { hostId?: unknown } };
    }
  ).__CODEXHOST_RELAY_V2__;
  if (typeof g !== "object" || g === null) return "";
  let hostId = typeof g.hostId === "string" ? g.hostId.trim() : "";
  if (!hostId) {
    try {
      const fromState = g.getState?.()?.hostId;
      hostId = typeof fromState === "string" ? fromState.trim() : "";
    } catch {
      hostId = "";
    }
  }
  return hostId ? encodeURIComponent(hostId) : "";
}

/** A retry can confirm the same connection. A replacement must discard its predecessor's edits. */
export function codexHomeConnectionKey(): string {
  return `${connectionGeneration}:${relayScope()}`;
}

export function retireCodexHomeConnection(): void {
  connectionGeneration++;
  if (activeCodexHomeScope() === null) {
    scopeGeneration++;
    notifyScopeListeners(null);
  } else publishCodexHomeScope(null);
}

export function scopedStorageKey(baseKey: string, codexScope: string): string {
  const relay = relayScope();
  const withRelay = relay ? `${baseKey}:${relay}` : baseKey;
  if (codexScope === "shared") return withRelay;
  return `${withRelay}:codex-profile:${codexScope}`;
}

/** A legacy Console Host without a scope must retire any previous binding. */
export function publishCodexHomeScope(scopeKey: string | null): void {
  const scope = activeCodexHomeScope(scopeKey);
  if (scopeKey !== null && scope === null) return;
  if (activeCodexHomeScope() === scope) return;
  scopeGeneration++;
  if (scope === null) delete scopeHost.__CODEXHOST_CODEX_HOME_SCOPE__;
  else scopeHost.__CODEXHOST_CODEX_HOME_SCOPE__ = scope;
  notifyScopeListeners(scope);
}

function notifyScopeListeners(scope: string | null): void {
  for (const listener of [...(scopeHost[scopeListeners] ?? [])]) {
    try {
      listener(scope ?? "unknown");
    } catch {
      // A failed cache consumer must not make a successful Host read look unavailable.
    }
  }
}

export function codexIsolationErrorCode(error: unknown): unknown {
  if (!error || typeof error !== "object") return undefined;
  const record = error as { code?: unknown; jsonRpcCode?: unknown };
  return record.jsonRpcCode ?? record.code;
}

export function isCodexIsolationUnavailable(error: unknown): boolean {
  return (
    isUnsupportedMethod(error, CODEX_ISOLATION_GET_METHOD) ||
    isUnsupportedMethod(error, CODEX_ISOLATION_SET_METHOD) ||
    codexIsolationErrorCode(error) === -32078
  );
}

type ScopeClient = { getCodexIsolationSettings?(): Promise<Pick<CodexIsolationState, "scopeKey">> };
let desktopClient: ScopeClient | null = null;
let accountClient: object | null = null;
let nextScopeProbeAt = 0;

/** A remote Composer's account requests do not belong to the local Desktop profile. */
export function activeCodexAccountScope(): string | null {
  return accountClient === desktopClient ? activeCodexHomeScope() : null;
}

/** Best-effort confirmation from the local Desktop client. */
export function syncCodexHomeScopeFromClient(
  client: ScopeClient | null | undefined,
  settingsClient: object | null = client ?? null,
): void {
  const accountChanged = accountClient !== settingsClient;
  accountClient = settingsClient;
  if ((client ?? null) !== desktopClient) {
    desktopClient = client ?? null;
    nextScopeProbeAt = 0;
    // A replacement may be offline or legacy. Retire the old binding before any
    // subscriber can issue a request or persist a filter for the new connection.
    retireCodexHomeConnection();
  } else if (accountChanged) {
    notifyScopeListeners(activeCodexHomeScope());
  }
  if (
    !client?.getCodexIsolationSettings ||
    client !== desktopClient ||
    Date.now() < nextScopeProbeAt
  )
    return;
  nextScopeProbeAt = Infinity;
  const generation = ++scopeGeneration;
  void client
    .getCodexIsolationSettings()
    .then((state) => {
      if (generation === scopeGeneration) publishCodexHomeScope(state.scopeKey);
    })
    .catch((error: unknown) => {
      if (generation !== scopeGeneration || isCodexIsolationUnavailable(error)) return;
      // An incompatible reply would otherwise trigger a new RPC on every
      // Composer scan. A transport failure can retry on the very next scan.
      nextScopeProbeAt = error instanceof ZodError ? Date.now() + 5_000 : 0;
    });
}

export function createRendererCodexIsolationClient(
  sendRequest: (method: string, params: Record<string, unknown>) => Promise<unknown>,
): RendererCodexIsolationClient {
  return {
    async getCodexIsolationSettings(): Promise<CodexIsolationState> {
      return codexIsolationStateSchema.parse(await sendRequest(CODEX_ISOLATION_GET_METHOD, {}));
    },
    async setCodexIsolationSettings(input: CodexIsolationSetParams): Promise<CodexIsolationState> {
      const params = codexIsolationSetParamsSchema.parse(input);
      return codexIsolationStateSchema.parse(await sendRequest(CODEX_ISOLATION_SET_METHOD, params));
    },
  };
}
