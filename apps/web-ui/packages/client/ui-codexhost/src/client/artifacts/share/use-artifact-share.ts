/** State and mutation hook with request generation & abort safety for dual-channel Artifact sharing. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  generateArtifactShareAccessCode,
  normalizeArtifactShareAccessCode,
  type ArtifactShareAccessMode,
  type ArtifactShareOfficialProfile,
  type ArtifactShareProvider,
  type ArtifactShareProviderConfigSummary,
  type ArtifactShareRecord,
  type ArtifactShareStatusResult,
  type ArtifactShareTtlDays,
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
  suggestDefaultSharePath,
} from "./share-custom-address.ts";
import { prepareArtifactShareRenderedSvg } from "./share-diagram-svg.ts";

interface CachedShareAccountState {
  readonly authAvailable: boolean;
  readonly officialLoggedIn: boolean;
  readonly officialAccountEmail: string | null;
  readonly officialProfile: ArtifactShareOfficialProfile | null;
  readonly cloudflareConfigured: boolean;
  readonly cloudflareConfig: ArtifactShareProviderConfigSummary;
}

const MAX_CACHED_ARTIFACT_SHARES = 200;
let cachedAccountState: CachedShareAccountState | null = null;
const cachedSharesByArtifactKey = new Map<string, readonly ArtifactShareRecord[]>();

function makeShareCacheKey(artifactId: string, hostId?: string): string {
  return `${hostId ?? ""}:${artifactId}`;
}

function readCachedShareStatus(
  artifactId: string,
  hostId?: string,
): ArtifactShareStatusResult | null {
  if (cachedAccountState === null) return null;
  const shares = cachedSharesByArtifactKey.get(makeShareCacheKey(artifactId, hostId)) ?? [];
  return {
    ...cachedAccountState,
    shares,
  };
}

function writeCachedShareStatus(
  artifactId: string,
  hostId: string | undefined,
  next: ArtifactShareStatusResult,
): void {
  cachedAccountState = {
    authAvailable: next.authAvailable,
    officialLoggedIn: next.officialLoggedIn,
    officialAccountEmail: next.officialAccountEmail,
    officialProfile: next.officialProfile ?? null,
    cloudflareConfigured: next.cloudflareConfigured,
    cloudflareConfig: next.cloudflareConfig,
  };
  const key = makeShareCacheKey(artifactId, hostId);
  cachedSharesByArtifactKey.delete(key);
  cachedSharesByArtifactKey.set(key, next.shares);
  while (cachedSharesByArtifactKey.size > MAX_CACHED_ARTIFACT_SHARES) {
    const oldestKey = cachedSharesByArtifactKey.keys().next().value;
    if (oldestKey === undefined) break;
    cachedSharesByArtifactKey.delete(oldestKey);
  }
}

function resolveInitialSubdomain(profile: ArtifactShareOfficialProfile | null | undefined): string {
  if (!profile) return "";
  return profile.subdomains.length > 0 ? profile.subdomains[0]! : NEW_SUBDOMAIN_OPTION_VALUE;
}

/** Clear module-level share status caches (intended for tests or account sign-out cleanup). */
export function resetArtifactShareCache(): void {
  cachedAccountState = null;
  cachedSharesByArtifactKey.clear();
}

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
  const [status, setStatus] = useState<ArtifactShareStatusResult | null>(() =>
    readCachedShareStatus(artifactId, hostId),
  );
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [accessMode, setAccessMode] = useState<ArtifactShareAccessMode>("public");
  const [accessCodeInput, setAccessCodeInput] = useState<string>(() =>
    generateArtifactShareAccessCode(),
  );
  const [postPublishAccessMode, setPostPublishAccessMode] = useState<ArtifactShareAccessMode>(
    () =>
      readCachedShareStatus(artifactId, hostId)?.shares.find((s) => s.provider === "official")
        ?.accessMode ?? "public",
  );
  const [ttlDays, setTtlDays] = useState<ArtifactShareTtlDays>(30);
  const [oneTimeCode, setOneTimeCode] = useState<string | null>(null);

  const [selectedSubdomain, setSelectedSubdomain] = useState<string>(() =>
    resolveInitialSubdomain(readCachedShareStatus(artifactId, hostId)?.officialProfile),
  );
  const [newSubdomainInput, setNewSubdomainInput] = useState("");
  const [customPathInput, setCustomPathInput] = useState("");

  const customPathPrefilledRef = useRef(false);
  const loadGenRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const activeKeyRef = useRef(makeShareCacheKey(artifactId, hostId));
  activeKeyRef.current = makeShareCacheKey(artifactId, hostId);

  useEffect(() => {
    loadGenRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    customPathPrefilledRef.current = false;
    const cached = readCachedShareStatus(artifactId, hostId);
    setStatus(cached);
    setError(null);
    setOneTimeCode(null);
    setAccessCodeInput(generateArtifactShareAccessCode());
    setPostPublishAccessMode(
      cached?.shares.find((s) => s.provider === provider)?.accessMode ?? "public",
    );
    setLoading(false);
    setBusy(false);
    setSelectedSubdomain(resolveInitialSubdomain(cached?.officialProfile));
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
      writeCachedShareStatus(artifactId, hostId, next);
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
    const cached = readCachedShareStatus(artifactId, hostId);
    if (cached !== null) {
      setStatus((current) => current ?? cached);
      setSelectedSubdomain((current) => current || resolveInitialSubdomain(cached.officialProfile));
    }
    void loadStatus();
    return () => {
      abortRef.current?.abort();
    };
  }, [artifactId, hostId, open, loadStatus]);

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
        claimedSubdomains,
        maxSubdomains,
        selectedSubdomain,
        newSubdomainInput,
        customPathInput,
        baseDomain: officialProfile?.baseDomain,
      }),
    [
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

  useEffect(() => {
    if (activeShare === null) return;
    setPostPublishAccessMode(activeShare.accessMode);
  }, [activeShare?.accessMode, activeShare?.remoteRef]);

  useEffect(() => {
    if (!open || activeShare !== null || customPathPrefilledRef.current) return;
    customPathPrefilledRef.current = true;
    setCustomPathInput(suggestDefaultSharePath(artifactTitle, artifactId));
  }, [activeShare, artifactId, artifactTitle, hostId, open]);

  const normalizedAccessCode = useMemo(
    () => normalizeArtifactShareAccessCode(accessCodeInput),
    [accessCodeInput],
  );

  const isEditingAccessCode =
    provider === "official" &&
    (activeShare === null ? accessMode === "code" : postPublishAccessMode === "code");

  const accessCodeError =
    isEditingAccessCode && normalizedAccessCode === null ? t("share.accessCodeInvalid") : null;

  const regenerateAccessCode = useCallback(() => {
    setAccessCodeInput(generateArtifactShareAccessCode());
    setError(null);
  }, []);

  const selectProvider = useCallback((next: ArtifactShareProvider) => {
    setProvider(next);
    setError(null);
    setOneTimeCode(null);
  }, []);

  const handlePublish = useCallback(async () => {
    if (busy) return;
    if (provider === "official" && !customAddress.canPublish) return;
    if (provider === "official" && accessMode === "code" && normalizedAccessCode === null) return;
    const key = activeKeyRef.current;
    const claimedSubdomain =
      provider === "official" && customAddress.usingNewSubdomain
        ? customAddress.effectiveSubdomain
        : null;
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
              ...(accessMode === "code" && normalizedAccessCode !== null
                ? { accessCode: normalizedAccessCode }
                : {}),
              ttlDays,
              ...customAddress.publishParams,
            }
          : { accessMode: "public" }),
        ...(renderedSvg !== undefined ? { renderedSvg } : {}),
        hostId,
      });
      if (activeKeyRef.current !== key) return;
      if (result.accessCode) {
        setOneTimeCode(result.accessCode);
        setAccessCodeInput(result.accessCode);
      }
      if (claimedSubdomain !== null) {
        setSelectedSubdomain(claimedSubdomain);
        setNewSubdomainInput("");
      }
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
    customAddress.effectiveSubdomain,
    customAddress.publishParams,
    customAddress.usingNewSubdomain,
    headVersion,
    hostId,
    loadStatus,
    normalizedAccessCode,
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
        ...(provider === "official" ? { accessMode: activeShare.accessMode } : {}),
        ...(renderedSvg !== undefined ? { renderedSvg } : {}),
        hostId,
      });
      if (activeKeyRef.current !== key) return;
      if (result.accessCode) {
        setOneTimeCode(result.accessCode);
        setAccessCodeInput(result.accessCode);
      }
      await loadStatus();
      artifactsStore.notifyMutation(artifactId, hostId);
      onNotify(t("share.updatedToast", { version: headVersion }), "success");
    } catch (err: unknown) {
      if (activeKeyRef.current !== key) return;
      setError(err instanceof Error ? err.message : t("share.updateFailed"));
    } finally {
      if (activeKeyRef.current === key) setBusy(false);
    }
  }, [activeShare, artifactId, busy, headVersion, hostId, loadStatus, onNotify, provider, t]);

  const handleUpdateAccess = useCallback(
    async (nextMode: ArtifactShareAccessMode, rawCode?: string) => {
      if (busy || activeShare === null || provider !== "official") return;
      let nextCode: string | undefined;
      if (nextMode === "code") {
        const parsed = normalizeArtifactShareAccessCode(rawCode ?? accessCodeInput);
        if (parsed === null) {
          setError(t("share.accessCodeInvalid"));
          return;
        }
        nextCode = parsed;
      }
      const key = activeKeyRef.current;
      setBusy(true);
      setError(null);
      try {
        const result = await updateArtifactShare({
          artifactId,
          version: activeShare.publishedVersion,
          provider: "official",
          remoteRef: activeShare.remoteRef,
          accessMode: nextMode,
          ...(nextCode !== undefined ? { accessCode: nextCode } : {}),
          hostId,
        });
        if (activeKeyRef.current !== key) return;
        setPostPublishAccessMode(nextMode);
        if (nextMode === "code") {
          const applied = result.accessCode ?? nextCode ?? null;
          setOneTimeCode(applied);
          if (applied !== null) setAccessCodeInput(applied);
        } else {
          setOneTimeCode(null);
        }
        await loadStatus();
        artifactsStore.notifyMutation(artifactId, hostId);
        onNotify(
          nextMode === "code"
            ? t("share.accessUpdatedCodeToast")
            : t("share.accessUpdatedPublicToast"),
          "success",
        );
      } catch (err: unknown) {
        if (activeKeyRef.current !== key) return;
        setPostPublishAccessMode(activeShare.accessMode);
        setError(err instanceof Error ? err.message : t("share.updateFailed"));
      } finally {
        if (activeKeyRef.current === key) setBusy(false);
      }
    },
    [accessCodeInput, activeShare, artifactId, busy, hostId, loadStatus, onNotify, provider, t],
  );

  const selectPostPublishAccessMode = useCallback(
    (nextMode: ArtifactShareAccessMode) => {
      if (busy || activeShare === null || provider !== "official") return;
      setError(null);
      if (nextMode === "public") {
        setPostPublishAccessMode("public");
        if (activeShare.accessMode === "code") {
          void handleUpdateAccess("public");
        }
        return;
      }
      setPostPublishAccessMode("code");
      if (activeShare.accessMode !== "code" && normalizedAccessCode === null) {
        setAccessCodeInput(generateArtifactShareAccessCode());
      }
    },
    [activeShare, busy, handleUpdateAccess, normalizedAccessCode, provider],
  );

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
    accessCodeInput,
    setAccessCodeInput,
    normalizedAccessCode,
    accessCodeError,
    regenerateAccessCode,
    postPublishAccessMode,
    selectPostPublishAccessMode,
    ttlDays,
    setTtlDays,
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
    handleUpdateAccess,
    handleRevoke,
  };
}
