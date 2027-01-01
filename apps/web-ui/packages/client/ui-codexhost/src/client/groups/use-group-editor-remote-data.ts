/** Remote peer Harness catalog and Agent Role loading with retryable error state for GroupEditorModal. */
import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentRole } from "@codexhost/shared-contracts";
import type { ModelCatalog } from "@deepseek-ai/dsh-api-remotes/client";
import { groupsApi } from "./api.ts";

export interface RemoteCatalogCacheEntry {
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly value: ModelCatalog | null;
  readonly error: string | null;
}

export interface RemoteRolesCacheEntry {
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly roles: readonly AgentRole[];
  readonly error?: string | null;
}

export function useGroupEditorRemoteData(input: {
  readonly open: boolean;
  readonly modalResetKey: string;
  readonly onlineRemoteHostIds: readonly string[];
  readonly activeRemoteHostId: string | undefined;
  readonly onActiveHostEmptyRoles: () => void;
}) {
  const { open, modalResetKey, onlineRemoteHostIds, activeRemoteHostId, onActiveHostEmptyRoles } =
    input;
  const [remoteCatalogByHost, setRemoteCatalogByHost] = useState<
    Readonly<Record<string, RemoteCatalogCacheEntry>>
  >({});
  const [remoteRolesByHost, setRemoteRolesByHost] = useState<
    Readonly<Record<string, RemoteRolesCacheEntry>>
  >({});
  const [remoteCatalogReloadByHost, setRemoteCatalogReloadByHost] = useState<
    Readonly<Record<string, number>>
  >({});
  const [rolesRetrySeq, setRolesRetrySeq] = useState(0);
  const fetchedCatalogKeysRef = useRef<Set<string>>(new Set());
  const fetchedRolesKeysRef = useRef<Set<string>>(new Set());
  const remoteRolesRef = useRef(remoteRolesByHost);
  remoteRolesRef.current = remoteRolesByHost;
  const onEmptyRolesRef = useRef(onActiveHostEmptyRoles);
  onEmptyRolesRef.current = onActiveHostEmptyRoles;

  const resetRemoteData = useCallback(() => {
    fetchedCatalogKeysRef.current.clear();
    fetchedRolesKeysRef.current.clear();
    setRemoteCatalogByHost({});
    setRemoteRolesByHost({});
    setRemoteCatalogReloadByHost({});
  }, []);

  const retryRemoteCatalog = useCallback((hostId: string) => {
    setRemoteCatalogReloadByHost((prev) => ({
      ...prev,
      [hostId]: (prev[hostId] ?? 0) + 1,
    }));
  }, []);

  const retryRemoteRoles = useCallback(
    (hostId: string) => {
      fetchedRolesKeysRef.current.delete(`${modalResetKey}:${hostId}`);
      setRolesRetrySeq((n) => n + 1);
    },
    [modalResetKey],
  );

  const retryFailedRemoteRoles = useCallback(() => {
    let cleared = false;
    for (const [hostId, entry] of Object.entries(remoteRolesRef.current)) {
      if (entry.status === "error") {
        fetchedRolesKeysRef.current.delete(`${modalResetKey}:${hostId}`);
        cleared = true;
      }
    }
    if (cleared) setRolesRetrySeq((n) => n + 1);
  }, [modalResetKey]);

  // Allow failed role fetches to automatically retry once an offline host reconnects.
  useEffect(() => {
    const onlineSet = new Set(onlineRemoteHostIds);
    for (const [hostId, entry] of Object.entries(remoteRolesByHost)) {
      if (entry.status === "error" && !onlineSet.has(hostId)) {
        fetchedRolesKeysRef.current.delete(`${modalResetKey}:${hostId}`);
      }
    }
  }, [modalResetKey, onlineRemoteHostIds, remoteRolesByHost]);

  // Load remote Peers' Harness & Model catalogs (active host + copied/picked remote members).
  useEffect(() => {
    if (!open || onlineRemoteHostIds.length === 0) return;
    let cancelled = false;
    const inFlight = new Set<string>();
    for (const targetHostId of onlineRemoteHostIds) {
      const reloadSeq = remoteCatalogReloadByHost[targetHostId] ?? 0;
      const fetchKey = `${modalResetKey}:${targetHostId}:${String(reloadSeq)}`;
      if (fetchedCatalogKeysRef.current.has(fetchKey)) continue;
      fetchedCatalogKeysRef.current.add(fetchKey);
      inFlight.add(fetchKey);
      setRemoteCatalogByHost((prev) =>
        prev[targetHostId]?.status === "ready" && reloadSeq === 0
          ? prev
          : {
              ...prev,
              [targetHostId]: {
                status: "loading",
                value: prev[targetHostId]?.value ?? null,
                error: null,
              },
            },
      );
      void groupsApi
        .loadModelCatalog(targetHostId, reloadSeq > 0 ? { refresh: true } : undefined)
        .then((catalog) => {
          inFlight.delete(fetchKey);
          if (!cancelled) {
            setRemoteCatalogByHost((prev) => ({
              ...prev,
              [targetHostId]: { status: "ready", value: catalog, error: null },
            }));
          }
        })
        .catch((err: unknown) => {
          inFlight.delete(fetchKey);
          if (!cancelled) {
            setRemoteCatalogByHost((prev) => ({
              ...prev,
              [targetHostId]: {
                status: "error",
                value: null,
                error: err instanceof Error ? err.message : String(err),
              },
            }));
          }
        });
    }
    return () => {
      cancelled = true;
      for (const fetchKey of inFlight) fetchedCatalogKeysRef.current.delete(fetchKey);
    };
  }, [open, modalResetKey, onlineRemoteHostIds, remoteCatalogReloadByHost]);

  // Load remote Peers' Roles lists and cache per hostId; keep failures retryable instead of caching empty.
  useEffect(() => {
    if (!open || onlineRemoteHostIds.length === 0) return;
    let cancelled = false;
    const inFlight = new Set<string>();
    const locale =
      typeof document !== "undefined" ? document.documentElement.lang || undefined : undefined;
    for (const targetHostId of onlineRemoteHostIds) {
      const fetchKey = `${modalResetKey}:${targetHostId}`;
      if (fetchedRolesKeysRef.current.has(fetchKey)) continue;
      fetchedRolesKeysRef.current.add(fetchKey);
      inFlight.add(fetchKey);
      setRemoteRolesByHost((prev) =>
        prev[targetHostId]?.status === "ready"
          ? prev
          : {
              ...prev,
              [targetHostId]: {
                status: "loading",
                roles: prev[targetHostId]?.roles ?? [],
                error: null,
              },
            },
      );
      void groupsApi
        .listRoles(targetHostId, locale)
        .then((roles) => {
          inFlight.delete(fetchKey);
          if (cancelled) return;
          setRemoteRolesByHost((prev) => ({
            ...prev,
            [targetHostId]: { status: "ready", roles, error: null },
          }));
          if (targetHostId === activeRemoteHostId && roles.length === 0) {
            onEmptyRolesRef.current();
          }
        })
        .catch((err: unknown) => {
          inFlight.delete(fetchKey);
          if (cancelled) return;
          setRemoteRolesByHost((prev) => ({
            ...prev,
            [targetHostId]: {
              status: "error",
              roles: [],
              error: err instanceof Error ? err.message : String(err),
            },
          }));
        });
    }
    return () => {
      cancelled = true;
      for (const fetchKey of inFlight) fetchedRolesKeysRef.current.delete(fetchKey);
    };
  }, [open, modalResetKey, onlineRemoteHostIds, activeRemoteHostId, rolesRetrySeq]);

  return {
    remoteCatalogByHost,
    remoteRolesByHost,
    resetRemoteData,
    retryRemoteCatalog,
    retryRemoteRoles,
    retryFailedRemoteRoles,
  };
}
