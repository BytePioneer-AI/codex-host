/** State and mutation hook for dual-channel Artifact online sharing. */
import { useCallback, useEffect, useMemo, useState } from "react";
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

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await getArtifactShareStatus({ artifactId, hostId });
      setStatus(next);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t("share.loadFailed"));
    } finally {
      setLoading(false);
    }
  }, [artifactId, hostId, t]);

  useEffect(() => {
    if (!open) {
      setOneTimeCode(null);
      return;
    }
    void loadStatus();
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
      if (result.accessCode) setOneTimeCode(result.accessCode);
      await loadStatus();
      artifactsStore.notifyMutation(artifactId, hostId);
      onNotify(t("share.publishedToast"), "success");
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t("share.publishFailed"));
    } finally {
      setBusy(false);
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
      if (result.accessCode) setOneTimeCode(result.accessCode);
      await loadStatus();
      artifactsStore.notifyMutation(artifactId, hostId);
      onNotify(t("share.updatedToast", { version: headVersion }), "success");
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t("share.updateFailed"));
    } finally {
      setBusy(false);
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
    setBusy(true);
    setError(null);
    try {
      await revokeArtifactShare({
        artifactId,
        provider,
        remoteRef: activeShare.remoteRef,
        hostId,
      });
      setOneTimeCode(null);
      await loadStatus();
      artifactsStore.notifyMutation(artifactId, hostId);
      onNotify(t("share.revokedToast"), "success");
      return true;
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t("share.revokeFailed"));
      return false;
    } finally {
      setBusy(false);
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
