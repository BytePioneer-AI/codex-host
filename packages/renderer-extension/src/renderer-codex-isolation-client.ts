import {
  CODEX_ISOLATION_GET_METHOD,
  CODEX_ISOLATION_SET_METHOD,
  codexIsolationSetParamsSchema,
  codexIsolationStateSchema,
  type CodexIsolationSetParams,
  type CodexIsolationState,
} from "@codexhost/shared-contracts";

export interface RendererCodexIsolationClient {
  getCodexIsolationSettings(): Promise<CodexIsolationState>;
  setCodexIsolationSettings(input: CodexIsolationSetParams): Promise<CodexIsolationState>;
}

/** Publish the confirmed active Codex home scope (`"shared"` or 32-hex) for browser caches. */
export function publishCodexHomeScope(scopeKey: string): void {
  const trimmed = scopeKey.trim();
  if (trimmed !== "shared" && !/^[0-9a-f]{32}$/u.test(trimmed)) return;
  (globalThis as { __CODEXHOST_CODEX_HOME_SCOPE__?: string }).__CODEXHOST_CODEX_HOME_SCOPE__ =
    trimmed;
}

const syncedClients = new WeakSet<object>();

/** Best-effort confirm active Codex home scope from the local Host on Desktop and Standalone Console. */
export function syncCodexHomeScopeFromClient(
  client: Partial<RendererCodexIsolationClient> | null | undefined,
): void {
  if (!client || typeof client.getCodexIsolationSettings !== "function") return;
  if (syncedClients.has(client)) return;
  syncedClients.add(client);
  void client
    .getCodexIsolationSettings()
    .then((state) => {
      publishCodexHomeScope(state.scopeKey);
    })
    .catch(() => {
      /* Older Hosts or remote SSH Hosts leave the scope unconfirmed so shared cache is never polluted. */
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
