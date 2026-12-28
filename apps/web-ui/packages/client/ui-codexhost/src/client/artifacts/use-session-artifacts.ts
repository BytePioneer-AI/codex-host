/** Reactive hook for listing artifacts scoped to a session, project, or all artifacts. */
import { useEffect, useState, useSyncExternalStore } from "react";
import type { ArtifactSummary } from "@codexhost/shared-contracts/artifacts";
import { listArtifacts } from "./artifacts-api.ts";
import { artifactsStore } from "./artifacts-store.ts";
import { buildSessionArtifactsListParams, type SessionArtifactsScope } from "./session-binding.ts";

export interface UseSessionArtifactsOptions {
  readonly scope: SessionArtifactsScope;
  readonly sessionId: string;
  readonly projectPath?: string | undefined;
  readonly enabled?: boolean | undefined;
  readonly limit?: number | undefined;
}

export interface UseSessionArtifactsResult {
  readonly items: readonly ArtifactSummary[];
  readonly loading: boolean;
  readonly error: string | null;
}

export function useSessionArtifacts({
  scope,
  sessionId,
  projectPath,
  enabled = true,
  limit = 100,
}: UseSessionArtifactsOptions): UseSessionArtifactsResult {
  const [items, setItems] = useState<readonly ArtifactSummary[]>([]);
  const [loading, setLoading] = useState<boolean>(enabled);
  const [error, setError] = useState<string | null>(null);

  const revision = useSyncExternalStore(
    artifactsStore.subscribe,
    () => artifactsStore.getSnapshot().revision,
    () => artifactsStore.getSnapshot().revision,
  );

  useEffect(() => {
    if (!enabled) {
      setItems([]);
      setLoading(false);
      setError(null);
      return;
    }

    const params = buildSessionArtifactsListParams(scope, { sessionId, projectPath }, limit);
    if (params === null) {
      setItems([]);
      setLoading(false);
      setError(null);
      return;
    }

    const controller = new AbortController();
    setLoading(true);
    setError(null);

    void listArtifacts(params, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setItems(result.items);
        for (const item of result.items) {
          artifactsStore.recordSummary(item, params.hostId);
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setItems([]);
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => controller.abort();
  }, [enabled, limit, projectPath, revision, scope, sessionId]);

  return { items, loading, error };
}
