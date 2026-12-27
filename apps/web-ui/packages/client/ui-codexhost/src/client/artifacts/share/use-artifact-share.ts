/** State and mutation hook with request generation & abort safety for dual-channel Artifact sharing. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ArtifactShareAccessMode,
  ArtifactShareProvider,
  ArtifactShareStatusResult,
  ArtifactShareTtlDays,
} from "@codexhost/shared-contracts/artifacts";
import {
  getArtifactShareStatus,
  publishArtifactShare,
  revokeArtifactShare,
  updateArtifactShare,
} from "../artifacts-api-extra.ts";
import { artifactsStore } from "../artifacts-store.ts";
import type { ArtifactsTranslate } from "../locales.ts";

export interface UseArtifactShareOptions {
  readonly open: boolean;
  readonly artifactId: string;
  readonly headVersion: number;
  readonly hostId?: string | undefined;
  readonly onNotify: (text: string, tone?: "success") => void;
  readonly t: ArtifactsTranslate;
}

export function useArtifactShare({
  open,
  artifactId,
  headVersion,
  hostId,
  onNotify,
  t,
}: UseArtifactShareOptions) {
  const [provider, setProvider] = useState<ArtifactShareProvider>("official");
  const [status, setStatus] = useState<ArtifactShareStatusResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [accessMode, setAccessMode] = useState<ArtifactShareAccessMode>("public");
  const [ttlDays, setTtlDays] = useState<ArtifactShareTtlDays>(30);
  const [oneTimeCode, setOneTimeCode] = useState<string | null>(null);

  const loadGenRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const activeKeyRef = useRef(`${hostId ?? ""}:${artifactId}`);
  activeKeyRef.current = `${hostId ?? ""}:${artifactId}`;

  useEffect(() => {
    loadGenRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setStatus(null);
    setError(null);
    setOneTimeCode(null);
    setLoading(false);
    setBusy(false);
  }, [artifactId, hostId]);

  const loadStatus = useCallback(async () => {
    const gen = loadGenRef.current + 1;
    loadGenRef.current = gen;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const next = await getArtifactShareStatus({
        artifactId,
        hostId,
        signal: controller.signal,
      });
      if (controller.signal.aborted || loadGenRef.current !== gen) return;
      setStatus(next);
    } catch (err: unknown) {
      if (controller.signal.aborted || loadGenRef.current !== gen) return;
      setError(err instanceof Error ? err.message : t("share.loadFailed"));
    } finally {
      if (!controller.signal.aborted && loadGenRef.current === gen) {
        setLoading(false);
      }
    }
  }, [artifactId, hostId, t]);

  useEffect(() => {
    if (!open) {
      loadGenRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      setOneTimeCode(null);
      setLoading(false);
      return;
    }
    void loadStatus();
    return () => {
      abortRef.current?.abort();
    };
  }, [open, loadStatus]);

  const activeShare = useMemo(
    () => status?.shares.find((s) => s.provider === provider) ?? null,
    [provider, status?.shares],
  );

  const selectProvider = useCallback((next: ArtifactShareProvider) => {
    setProvider(next);
    setError(null);
    setOneTimeCode(null);
  }, []);

  const handlePublish = useCallback(async () => {
    if (busy) return;
    const key = activeKeyRef.current;
    setBusy(true);
    setError(null);
    setOneTimeCode(null);
    try {
      const result = await publishArtifactShare({
        artifactId,
        version: headVersion,
        provider,
        ...(provider === "official" ? { accessMode, ttlDays } : { accessMode: "public" }),
        hostId,
      });
      if (activeKeyRef.current !== key) return;
      if (result.accessCode) setOneTimeCode(result.accessCode);
      await loadStatus();
      artifactsStore.notifyMutation(artifactId, hostId);
      onNotify(t("share.publishedToast"), "success");
    } catch (err: unknown) {
      if (activeKeyRef.current !== key) return;
      setError(err instanceof Error ? err.message : t("share.publishFailed"));
    } finally {
      if (activeKeyRef.current === key) setBusy(false);
    }
  }, [
    accessMode,
    artifactId,
    busy,
    headVersion,
    hostId,
    loadStatus,
    onNotify,
    provider,
    t,
    ttlDays,
  ]);

  const handleUpdate = useCallback(async () => {
    if (busy || activeShare === null) return;
    const key = activeKeyRef.current;
    setBusy(true);
    setError(null);
    setOneTimeCode(null);
    try {
      const result = await updateArtifactShare({
        artifactId,
        version: headVersion,
        provider,
        remoteRef: activeShare.remoteRef,
        ...(provider === "official" ? { accessMode: activeShare.accessMode, ttlDays } : {}),
        hostId,
      });
      if (activeKeyRef.current !== key) return;
      if (result.accessCode) setOneTimeCode(result.accessCode);
      await loadStatus();
      artifactsStore.notifyMutation(artifactId, hostId);
      onNotify(t("share.updatedToast", { version: headVersion }), "success");
    } catch (err: unknown) {
      if (activeKeyRef.current !== key) return;
      setError(err instanceof Error ? err.message : t("share.updateFailed"));
    } finally {
      if (activeKeyRef.current === key) setBusy(false);
    }
  }, [
    activeShare,
    artifactId,
    busy,
    headVersion,
    hostId,
    loadStatus,
    onNotify,
    provider,
    t,
    ttlDays,
  ]);

  const handleRevoke = useCallback(async (): Promise<boolean> => {
    if (busy || activeShare === null) return false;
    const key = activeKeyRef.current;
    setBusy(true);
    setError(null);
    try {
      await revokeArtifactShare({
        artifactId,
        provider,
        remoteRef: activeShare.remoteRef,
        hostId,
      });
      if (activeKeyRef.current !== key) return false;
      setOneTimeCode(null);
      await loadStatus();
      artifactsStore.notifyMutation(artifactId, hostId);
      onNotify(t("share.revokedToast"), "success");
      return true;
    } catch (err: unknown) {
      if (activeKeyRef.current !== key) return false;
      setError(err instanceof Error ? err.message : t("share.revokeFailed"));
      return false;
    } finally {
      if (activeKeyRef.current === key) setBusy(false);
    }
  }, [activeShare, artifactId, busy, hostId, loadStatus, onNotify, provider, t]);

  return {
    provider,
    selectProvider,
    status,
    activeShare,
    loading,
    busy,
    error,
    accessMode,
    setAccessMode,
    ttlDays,
    setTtlDays,
    oneTimeCode,
    handlePublish,
    handleUpdate,
    handleRevoke,
  };
}
