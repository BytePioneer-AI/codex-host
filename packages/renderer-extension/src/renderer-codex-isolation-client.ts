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

/** A legacy Console Host without a scope must retire any previous binding. */
export function publishCodexHomeScope(scopeKey: string | null): void {
  const scope = activeCodexHomeScope(scopeKey);
  if (scopeKey !== null && scope === null) return;
  scopeGeneration++;
  if (activeCodexHomeScope() === scope) return;
  if (scope === null) delete scopeHost.__CODEXHOST_CODEX_HOME_SCOPE__;
  else scopeHost.__CODEXHOST_CODEX_HOME_SCOPE__ = scope;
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

const syncedClients = new WeakSet<object>();

/** Best-effort confirmation from the local Desktop client. */
export function syncCodexHomeScopeFromClient(
  client: Partial<RendererCodexIsolationClient> | null | undefined,
): void {
  if (!client || typeof client.getCodexIsolationSettings !== "function") return;
  if (syncedClients.has(client)) return;
  syncedClients.add(client);
  const generation = ++scopeGeneration;
  void client
    .getCodexIsolationSettings()
    .then((state) => {
      if (generation === scopeGeneration) publishCodexHomeScope(state.scopeKey);
      else syncedClients.delete(client);
    })
    .catch((error: unknown) => {
      // Only explicit method absence or a remote Host is permanent for this connection.
      if (!isCodexIsolationUnavailable(error)) syncedClients.delete(client);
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
