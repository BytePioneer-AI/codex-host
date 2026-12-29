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
import {
  NEW_SUBDOMAIN_OPTION_VALUE,
  resolveOfficialCustomAddressDraft,
  suggestCustomPathFromTitle,
  type OfficialShareAddressMode,
} from "./share-custom-address.ts";
import { prepareArtifactShareRenderedSvg } from "./share-diagram-svg.ts";

export interface UseArtifactShareOptions {
  readonly open: boolean;
  readonly artifactId: string;
  readonly artifactTitle?: string | undefined;
  readonly headVersion: number;
  readonly hostId?: string | undefined;
  readonly onNotify: (text: string, tone?: "success") => void;
  readonly t: ArtifactsTranslate;
}

export function useArtifactShare({
  open,
  artifactId,
  artifactTitle,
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

  const [addressMode, setAddressMode] = useState<OfficialShareAddressMode>("random");
  const [selectedSubdomain, setSelectedSubdomain] = useState("");
  const [newSubdomainInput, setNewSubdomainInput] = useState("");
  const [customPathInput, setCustomPathInput] = useState("");

  const customPathPrefilledRef = useRef(false);
  const loadGenRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const activeKeyRef = useRef(`${hostId ?? ""}:${artifactId}`);
  activeKeyRef.current = `${hostId ?? ""}:${artifactId}`;

  useEffect(() => {
    loadGenRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    customPathPrefilledRef.current = false;
    setStatus(null);
    setError(null);
    setOneTimeCode(null);
    setLoading(false);
    setBusy(false);
    setAddressMode("random");
    setSelectedSubdomain("");
    setNewSubdomainInput("");
    setCustomPathInput("");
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
      const next = await getArtifactShareStatus({ artifactId, hostId }, controller.signal);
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

  const officialProfile = status?.officialProfile ?? null;
  const claimedSubdomains = officialProfile?.subdomains ?? [];
  const maxSubdomains = officialProfile?.maxSubdomains ?? 1;

  useEffect(() => {
    if (officialProfile === null) return;
    if (claimedSubdomains.length > 0) {
      setSelectedSubdomain((current) => {
        if (current === NEW_SUBDOMAIN_OPTION_VALUE && claimedSubdomains.length < maxSubdomains) {
          return current;
        }
        if (claimedSubdomains.includes(current)) {
          return current;
        }
        return claimedSubdomains[0]!;
      });
    } else {
      setSelectedSubdomain(NEW_SUBDOMAIN_OPTION_VALUE);
    }
  }, [claimedSubdomains, maxSubdomains, officialProfile]);

  const customAddress = useMemo(
    () =>
      resolveOfficialCustomAddressDraft({
        addressMode,
        claimedSubdomains,
        maxSubdomains,
        selectedSubdomain,
        newSubdomainInput,
        customPathInput,
        baseDomain: officialProfile?.baseDomain,
      }),
    [
      addressMode,
      claimedSubdomains,
      customPathInput,
      maxSubdomains,
      newSubdomainInput,
      officialProfile?.baseDomain,
      selectedSubdomain,
    ],
  );

  const activeShare = useMemo(
    () => status?.shares.find((s) => s.provider === provider) ?? null,
    [provider, status?.shares],
  );

  const selectProvider = useCallback((next: ArtifactShareProvider) => {
    setProvider(next);
    setError(null);
    setOneTimeCode(null);
  }, []);

  const selectAddressMode = useCallback(
    (next: OfficialShareAddressMode) => {
      setAddressMode(next);
      setError(null);
      if (next === "custom" && !customPathPrefilledRef.current) {
        customPathPrefilledRef.current = true;
        if (customPathInput.length === 0) {
          const suggested = suggestCustomPathFromTitle(artifactTitle);
          if (suggested.length > 0) {
            setCustomPathInput(suggested);
          }
        }
      }
    },
    [artifactTitle, customPathInput.length],
  );

  const handlePublish = useCallback(async () => {
    if (busy) return;
    if (provider === "official" && !customAddress.canPublish) return;
    const key = activeKeyRef.current;
    setBusy(true);
    setError(null);
    setOneTimeCode(null);
    try {
      const renderedSvg = await prepareArtifactShareRenderedSvg({
        artifactId,
        version: headVersion,
        hostId,
      });
      if (activeKeyRef.current !== key) return;
      const result = await publishArtifactShare({
        artifactId,
        version: headVersion,
        provider,
        ...(provider === "official"
          ? {
              accessMode,
              ttlDays,
              ...customAddress.publishParams,
            }
          : { accessMode: "public" }),
        ...(renderedSvg !== undefined ? { renderedSvg } : {}),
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
    customAddress.canPublish,
    customAddress.publishParams,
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
      const renderedSvg = await prepareArtifactShareRenderedSvg({
        artifactId,
        version: headVersion,
        hostId,
      });
      if (activeKeyRef.current !== key) return;
      const result = await updateArtifactShare({
        artifactId,
        version: headVersion,
        provider,
        remoteRef: activeShare.remoteRef,
        ...(provider === "official" ? { accessMode: activeShare.accessMode, ttlDays } : {}),
        ...(renderedSvg !== undefined ? { renderedSvg } : {}),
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
    officialProfile,
    claimedSubdomains,
    activeShare,
    loading,
    busy,
    error,
    accessMode,
    setAccessMode,
    ttlDays,
    setTtlDays,
    addressMode,
    selectAddressMode,
    selectedSubdomain,
    setSelectedSubdomain,
    newSubdomainInput,
    setNewSubdomainInput,
    customPathInput,
    setCustomPathInput,
    customAddress,
    oneTimeCode,
    handlePublish,
    handleUpdate,
    handleRevoke,
  };
}
