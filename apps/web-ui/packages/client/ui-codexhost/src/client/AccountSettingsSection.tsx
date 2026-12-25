/** Account & Cloud Sync settings page. */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  Alert02Icon,
  CloudIcon,
  CloudUploadIcon,
  Copy01Icon,
  Globe02Icon,
  HardDriveIcon,
  Key01Icon,
  LinkSquare02Icon,
  PuzzleIcon,
  RefreshIcon,
  Tick02Icon,
  UserIcon,
} from "@hugeicons/core-free-icons";
import {
  Button,
  Checkbox,
  Modal,
  SettingsGroup,
  SettingsPage,
  SettingsRow,
  Skeleton,
  StateDot,
  Switch,
  Tag,
  UiIcon,
  relativeTime,
  settingsControlStyles,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import {
  accountApi,
  accountInitials,
  dispatchAccountAuthUpdatedEvent,
  formatSyncUsage,
  providerDisplayName,
  syncUsagePercent,
  type AccountStatus,
  type SyncDomainsConfig,
  type SyncStatus,
} from "./account-api.ts";
import { AccountDevicesCard } from "./AccountDevicesCard.tsx";
import { copyText } from "./api.ts";
import css from "./AccountSettingsSection.module.css";

type Translate = PropsLocale<"codexhostImport">["t"];

const DEVICE_POLL_INTERVAL_MS = 2_000;

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function formatClockTime(timestampMs: number): string {
  try {
    return new Date(timestampMs).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function formatLastSynced(lastSyncedAt: number | null, t: Translate): string {
  if (lastSyncedAt === null) return t("accountSync.neverSynced");
  const rel = relativeTime(lastSyncedAt, Date.now());
  return t("accountSync.lastSynced", {
    time: t(`accountSync.relative.${rel.unit}`, { n: rel.n }),
  });
}

function ProfileAvatar({
  displayName,
  email,
  avatarUrl,
}: {
  readonly displayName: string;
  readonly email: string | null;
  readonly avatarUrl: string | null;
}): ReactNode {
  const [imageFailed, setImageFailed] = useState(false);

  useEffect(() => {
    setImageFailed(false);
  }, [avatarUrl]);

  const showImage = avatarUrl !== null && avatarUrl.length > 0 && !imageFailed;

  return (
    <div className={css.avatar} aria-hidden="true">
      {showImage ? (
        <img
          src={avatarUrl}
          alt=""
          className={css.avatarImage}
          referrerPolicy="no-referrer"
          onError={() => setImageFailed(true)}
        />
      ) : (
        <span>{accountInitials(displayName, email)}</span>
      )}
    </div>
  );
}

function DeleteAccountModal({
  open,
  busy,
  error,
  onClose,
  onConfirm,
  t,
}: {
  readonly open: boolean;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
  readonly t: Translate;
}): ReactNode {
  const [acknowledged, setAcknowledged] = useState(false);

  useEffect(() => {
    if (!open) setAcknowledged(false);
  }, [open]);

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!busy) onClose();
      }}
      title={t("accountSync.deleteModalTitle")}
      closeLabel={t("accountSync.close")}
      className={css.deleteModal}
      footer={
        <>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {t("accountSync.cancel")}
          </Button>
          <Button
            variant="primary"
            className={css.dangerConfirm}
            disabled={busy || !acknowledged}
            aria-busy={busy}
            onClick={onConfirm}
          >
            {t(busy ? "accountSync.deleting" : "accountSync.deleteModalConfirm")}
          </Button>
        </>
      }
    >
      <div className={css.deleteModalBody}>
        <div className={css.deleteRiskRow}>
          <Tag tone="danger">{t("accountSync.deleteModalRisk")}</Tag>
        </div>
        <div className={css.deleteWarning}>
          <UiIcon icon={Alert02Icon} size={16} className={css.deleteWarningIcon} />
          <p>{t("accountSync.deleteModalDescription")}</p>
        </div>
        <Checkbox
          checked={acknowledged}
          disabled={busy}
          label={t("accountSync.deleteModalAcknowledge")}
          inputProps={{ "data-modal-autofocus": true }}
          onChange={setAcknowledged}
        />
        {error !== null && (
          <p className={css.error} role="alert">
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}

/** Account & Cloud Sync settings section. */
export function AccountSettingsSection({ t }: PropsLocale<"codexhostImport">): ReactNode {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [account, setAccount] = useState<AccountStatus | null>(null);
  const [sync, setSync] = useState<SyncStatus | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [authBusy, setAuthBusy] = useState(false);
  const [syncBusy, setSyncBusy] = useState(false);
  const [codeCopied, setCodeCopied] = useState(false);
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!codeCopied) return;
    const timer = window.setTimeout(() => setCodeCopied(false), 2_000);
    return () => window.clearTimeout(timer);
  }, [codeCopied]);

  const loadAll = useCallback(async (signal?: AbortSignal) => {
    setLoadError(null);
    try {
      const nextAccount = await accountApi.status({ signal });
      if (signal?.aborted || !mountedRef.current) return;
      setAccount(nextAccount);
      if (nextAccount.supported && nextAccount.state === "signed-in") {
        const nextSync = await accountApi.syncStatus({ signal });
        if (signal?.aborted || !mountedRef.current) return;
        setSync(nextSync);
      } else {
        setSync(null);
      }
    } catch (cause) {
      if (signal?.aborted || !mountedRef.current) return;
      setLoadError(messageOf(cause));
    } finally {
      if (!signal?.aborted && mountedRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    void loadAll(controller.signal);
    return () => controller.abort();
  }, [loadAll]);

  const isSigningIn = account?.state === "signing-in" && account.pendingDeviceCode !== null;
  const isSignedIn = account?.state === "signed-in" && account.user !== null;

  // Poll account status every 2 seconds while waiting for browser authorization.
  useEffect(() => {
    if (!isSigningIn) return;
    let cancelled = false;
    let timerId: number | undefined;
    const controller = new AbortController();

    const pollOnce = async () => {
      try {
        const nextAccount = await accountApi.status({ signal: controller.signal });
        if (cancelled || !mountedRef.current) return;
        setAccount(nextAccount);
        if (nextAccount.state === "signed-in") {
          setActionError(null);
          dispatchAccountAuthUpdatedEvent();
          return;
        }
        if (nextAccount.state === "signing-in" && nextAccount.pendingDeviceCode !== null) {
          timerId = window.setTimeout(() => void pollOnce(), DEVICE_POLL_INTERVAL_MS);
        }
      } catch {
        if (!cancelled && mountedRef.current) {
          timerId = window.setTimeout(() => void pollOnce(), DEVICE_POLL_INTERVAL_MS);
        }
      }
    };

    timerId = window.setTimeout(() => void pollOnce(), DEVICE_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      controller.abort();
      if (timerId !== undefined) window.clearTimeout(timerId);
    };
  }, [isSigningIn]);

  // Load sync status whenever entering the signed-in state without being aborted by isSigningIn cleanup.
  useEffect(() => {
    if (!isSignedIn) return;
    const controller = new AbortController();
    void accountApi
      .syncStatus({ signal: controller.signal })
      .then((nextSync) => {
        if (!controller.signal.aborted && mountedRef.current) {
          setSync(nextSync);
        }
      })
      .catch(() => {
        // Keep signed-in view responsive even if sync status fetch fails transiently.
      });
    return () => controller.abort();
  }, [isSignedIn]);

  const handleStartSignIn = useCallback(async () => {
    if (authBusy) return;
    setAuthBusy(true);
    setActionError(null);
    setCodeCopied(false);
    try {
      const pending = await accountApi.loginStart();
      if (!mountedRef.current) return;
      setAccount((prev) => ({
        supported: true,
        configured: prev?.configured ?? true,
        serviceUrl: prev?.serviceUrl ?? "",
        state: "signing-in",
        user: null,
        pendingDeviceCode: pending,
        lastError: null,
      }));
    } catch (cause) {
      if (!mountedRef.current) return;
      setActionError(t("accountSync.actionFailed", { message: messageOf(cause) }));
    } finally {
      if (mountedRef.current) setAuthBusy(false);
    }
  }, [authBusy, t]);

  const handleCancelSignIn = useCallback(async () => {
    if (authBusy) return;
    setAuthBusy(true);
    setActionError(null);
    try {
      await accountApi.loginCancel();
      if (!mountedRef.current) return;
      const refreshed = await accountApi.status();
      if (!mountedRef.current) return;
      setAccount(refreshed);
    } catch (cause) {
      if (!mountedRef.current) return;
      setActionError(t("accountSync.actionFailed", { message: messageOf(cause) }));
    } finally {
      if (mountedRef.current) setAuthBusy(false);
    }
  }, [authBusy, t]);

  const handleCopyCode = useCallback(
    (code: string) => {
      setActionError(null);
      void copyText(code).then(
        () => {
          if (mountedRef.current) setCodeCopied(true);
        },
        () => {
          if (mountedRef.current) setActionError(t("accountSync.copyFailed"));
        },
      );
    },
    [t],
  );

  const handleOpenBrowser = useCallback((url: string) => {
    window.open(url, "_blank", "noopener,noreferrer");
  }, []);

  const handleSignOut = useCallback(async () => {
    if (authBusy) return;
    setAuthBusy(true);
    setActionError(null);
    setSyncError(null);
    try {
      await accountApi.logout();
      if (!mountedRef.current) return;
      const refreshed = await accountApi.status();
      if (!mountedRef.current) return;
      setAccount(refreshed);
      setSync(null);
      dispatchAccountAuthUpdatedEvent();
    } catch (cause) {
      if (!mountedRef.current) return;
      setActionError(t("accountSync.actionFailed", { message: messageOf(cause) }));
    } finally {
      if (mountedRef.current) setAuthBusy(false);
    }
  }, [authBusy, t]);

  const handleToggleSync = useCallback(
    async (enabled: boolean) => {
      if (syncBusy) return;
      setSyncBusy(true);
      setSyncError(null);
      try {
        const next = await accountApi.syncSetConfig({ enabled });
        if (mountedRef.current) setSync(next);
      } catch (cause) {
        if (mountedRef.current) {
          setSyncError(t("accountSync.actionFailed", { message: messageOf(cause) }));
        }
      } finally {
        if (mountedRef.current) setSyncBusy(false);
      }
    },
    [syncBusy, t],
  );

  const handleToggleDomain = useCallback(
    async (domain: keyof SyncDomainsConfig, checked: boolean) => {
      if (syncBusy || sync === null) return;
      setSyncBusy(true);
      setSyncError(null);
      try {
        const next = await accountApi.syncSetConfig({
          domains: {
            ...sync.domains,
            [domain]: checked,
          },
        });
        if (mountedRef.current) setSync(next);
      } catch (cause) {
        if (mountedRef.current) {
          setSyncError(t("accountSync.actionFailed", { message: messageOf(cause) }));
        }
      } finally {
        if (mountedRef.current) setSyncBusy(false);
      }
    },
    [sync, syncBusy, t],
  );

  const handleSyncNow = useCallback(async () => {
    if (syncBusy) return;
    setSyncBusy(true);
    setSyncError(null);
    try {
      const next = await accountApi.syncRunNow();
      if (mountedRef.current) setSync(next);
    } catch (cause) {
      if (mountedRef.current) {
        setSyncError(t("accountSync.actionFailed", { message: messageOf(cause) }));
      }
    } finally {
      if (mountedRef.current) setSyncBusy(false);
    }
  }, [syncBusy, t]);

  const handleConfirmDelete = useCallback(async () => {
    if (deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await accountApi.deleteAccount();
      if (!mountedRef.current) return;
      setDeleteModalOpen(false);
      setSync(null);
      const refreshed = await accountApi.status().catch(() => ({
        supported: true,
        configured: account?.configured ?? true,
        serviceUrl: account?.serviceUrl ?? "",
        state: "signed-out" as const,
        user: null,
        pendingDeviceCode: null,
        lastError: null,
      }));
      if (mountedRef.current) {
        setAccount(refreshed);
        dispatchAccountAuthUpdatedEvent();
      }
    } catch (cause) {
      if (mountedRef.current) {
        setDeleteError(t("accountSync.actionFailed", { message: messageOf(cause) }));
      }
    } finally {
      if (mountedRef.current) setDeleteBusy(false);
    }
  }, [account?.configured, account?.serviceUrl, deleteBusy, t]);

  const renderBody = (): ReactNode => {
    if (loading) {
      return (
        <div role="status" aria-busy="true" className={css.stack} data-account-sync-loading="">
          <span className={css.srOnly}>{t("accountSync.loading")}</span>
          <SettingsGroup aria-label={t("accountSync.loading")}>
            <div className={css.skeletonBody} aria-hidden="true">
              <div className={css.skeletonRow}>
                <Skeleton width="46%" height={16} radius="var(--dsw-radius-xs)" />
                <Skeleton width={88} height={32} radius="var(--dsw-radius-sm)" />
              </div>
              <Skeleton width="78%" height={12} radius="var(--dsw-radius-xs)" />
              <Skeleton width="62%" height={12} radius="var(--dsw-radius-xs)" />
            </div>
          </SettingsGroup>
        </div>
      );
    }

    if (loadError !== null) {
      return (
        <div role="alert" className={css.lazyError}>
          <p className={css.error}>{t("accountSync.loadFailed", { message: loadError })}</p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setLoading(true);
              void loadAll();
            }}
          >
            {t("connection.retry")}
          </Button>
        </div>
      );
    }

    if (account === null || !account.supported) {
      return (
        <SettingsGroup aria-label={t("accountSync.unsupportedTitle")}>
          <div className={css.cardRow} data-account-sync-unsupported="">
            <div className={css.rowIdentity}>
              <div className={css.neutralAvatar} aria-hidden="true">
                <UiIcon icon={UserIcon} size={18} />
              </div>
              <div className={css.rowCopy}>
                <h3 className={css.rowTitle}>{t("accountSync.unsupportedTitle")}</h3>
                <p className={css.rowSubtitle}>{t("accountSync.unsupportedDescription")}</p>
              </div>
            </div>
            <Button
              variant="outline"
              className={css.inlineAction}
              onClick={() => {
                setLoading(true);
                void loadAll();
              }}
            >
              {t("connection.retry")}
            </Button>
          </div>
        </SettingsGroup>
      );
    }

    if (account.state === "signing-in" && account.pendingDeviceCode !== null) {
      const pending = account.pendingDeviceCode;
      const expiryLabel =
        pending.expiresAt > 0
          ? t("accountSync.expiresAt", { time: formatClockTime(pending.expiresAt) })
          : null;

      return (
        <SettingsGroup aria-label={t("accountSync.pendingTitle")}>
          <div className={css.pendingBody} data-account-sync-state="signing-in">
            <div className={css.rowCopy}>
              <div className={css.pendingTitleRow}>
                <StateDot state="ongoing" />
                <h3 className={css.rowTitle}>{t("accountSync.pendingTitle")}</h3>
              </div>
              <p className={css.rowSubtitle}>{t("accountSync.pendingDescription")}</p>
            </div>

            <div className={css.codeBox}>
              <div className={css.codeMeta}>
                <span className={css.codeLabel}>{t("accountSync.userCodeLabel")}</span>
                <code className={css.codeValue} data-account-user-code="">
                  {pending.userCode}
                </code>
              </div>
              <Button
                variant="tinted"
                className={settingsControlStyles.tintedAction}
                onClick={() => handleCopyCode(pending.userCode)}
              >
                <UiIcon icon={codeCopied ? Tick02Icon : Copy01Icon} size={14} />
                <span>{t(codeCopied ? "accountSync.copied" : "accountSync.copyCode")}</span>
              </Button>
            </div>

            <div className={css.actions}>
              <Button
                variant="primary"
                className={css.inlineAction}
                onClick={() => handleOpenBrowser(pending.verificationUriComplete)}
              >
                <span>{t("accountSync.openBrowser")}</span>
                <UiIcon icon={LinkSquare02Icon} size={14} />
              </Button>
              <Button
                variant="outline"
                className={css.inlineAction}
                disabled={authBusy}
                aria-busy={authBusy}
                onClick={() => void handleCancelSignIn()}
              >
                {t(authBusy ? "accountSync.cancelling" : "accountSync.cancelSignIn")}
              </Button>
            </div>

            <div className={css.pendingFooter}>
              <p className={css.meta}>
                {t("accountSync.pollingHint")}
                {expiryLabel !== null ? ` · ${expiryLabel}` : ""}
              </p>
              <a
                className={css.fallbackLink}
                href={pending.verificationUriComplete}
                target="_blank"
                rel="noopener noreferrer"
              >
                {pending.verificationUri}
              </a>
            </div>

            {(actionError ?? account.lastError) !== null && (
              <p className={css.error} role="alert">
                {actionError ?? account.lastError}
              </p>
            )}
          </div>
        </SettingsGroup>
      );
    }

    if (account.state === "signed-in" && account.user !== null) {
      const { user } = account;
      const syncSupported = sync !== null && sync.supported;
      const syncEnabled = syncSupported && sync.enabled;
      const isSyncing = syncBusy || (sync?.syncing ?? false);
      const shownSyncError = syncError ?? sync?.lastError ?? null;
      const usage = sync?.usage ?? null;
      const usagePct = usage !== null ? syncUsagePercent(usage) : 0;
      const authNoticeError = actionError ?? account.lastError;
      const syncHeaderSubtitle =
        sync === null
          ? t("accountSync.loading")
          : !syncSupported
            ? t("accountSync.syncUnsupported")
            : !syncEnabled
              ? t("accountSync.syncStatusDisabled")
              : shownSyncError !== null
                ? shownSyncError
                : isSyncing
                  ? t("accountSync.syncStatusEnabled", { status: t("accountSync.syncing") })
                  : t("accountSync.syncStatusEnabled", {
                      status: formatLastSynced(sync.lastSyncedAt, t),
                    });

      return (
        <div className={css.stack} data-account-sync-state="signed-in">
          <SettingsGroup aria-label={t("accountSync.profileGroup")}>
            <div className={css.cardBody}>
              <div className={css.cardRow}>
                <div className={css.rowIdentity}>
                  <ProfileAvatar
                    displayName={user.displayName}
                    email={user.email}
                    avatarUrl={user.avatarUrl}
                  />
                  <div className={css.rowCopy}>
                    <div className={css.profileNameRow}>
                      <p className={css.profileName} title={user.displayName}>
                        {user.displayName}
                      </p>
                      {user.providers.map((provider) => (
                        <Tag key={provider} tone="neutral" className={css.providerTag}>
                          {providerDisplayName(provider)}
                        </Tag>
                      ))}
                    </div>
                    {user.email !== null && (
                      <p className={css.profileEmail} title={user.email}>
                        {user.email}
                      </p>
                    )}
                  </div>
                </div>
                <Button
                  variant="outline"
                  className={css.inlineAction}
                  disabled={authBusy}
                  aria-busy={authBusy}
                  onClick={() => void handleSignOut()}
                >
                  {t(authBusy ? "accountSync.signingOut" : "accountSync.signOut")}
                </Button>
              </div>
              {authNoticeError !== null && (
                <div className={css.hairlineNotice}>
                  <p className={css.error} role="alert">
                    {authNoticeError}
                  </p>
                </div>
              )}
            </div>
          </SettingsGroup>

          <SettingsGroup
            aria-label={t("accountSync.syncGroup")}
            description={t("accountSync.storageBackendFooter")}
          >
            <div className={css.cardBody}>
              <div className={css.cardRow}>
                <div className={css.rowIdentity}>
                  <div
                    className={syncEnabled ? css.brandBadge : css.neutralBadge}
                    aria-hidden="true"
                  >
                    <UiIcon icon={CloudUploadIcon} size={18} />
                  </div>
                  <div className={css.rowCopy}>
                    <p className={css.rowTitle}>{t("accountSync.syncGroup")}</p>
                    <p
                      className={shownSyncError !== null ? css.rowError : css.rowSubtitle}
                      role={shownSyncError !== null ? "alert" : undefined}
                    >
                      {syncHeaderSubtitle}
                    </p>
                  </div>
                </div>
                {syncSupported && (
                  <Switch
                    checked={sync.enabled}
                    disabled={syncBusy}
                    label={t("accountSync.syncEnableTitle")}
                    onChange={(next) => void handleToggleSync(next)}
                  />
                )}
              </div>

              {syncEnabled && (
                <>
                  <div className={css.domainSection}>
                    <div className={css.domainItem}>
                      <Checkbox
                        checked={sync.domains.roles}
                        disabled={syncBusy}
                        label={t("accountSync.domainRoles")}
                        onChange={(checked) => void handleToggleDomain("roles", checked)}
                      />
                      <p className={css.domainHint}>{t("accountSync.domainRolesHint")}</p>
                    </div>
                    <div className={css.domainItem}>
                      <Checkbox
                        checked={sync.domains.preferences}
                        disabled={syncBusy}
                        label={t("accountSync.domainPreferences")}
                        onChange={(checked) => void handleToggleDomain("preferences", checked)}
                      />
                      <p className={css.domainHint}>{t("accountSync.domainPreferencesHint")}</p>
                    </div>
                    <div className={css.domainItem}>
                      <Checkbox
                        checked={sync.domains.skills}
                        disabled={syncBusy}
                        label={t("accountSync.domainSkills")}
                        onChange={(checked) => void handleToggleDomain("skills", checked)}
                      />
                      <p className={css.domainHint}>{t("accountSync.domainSkillsHint")}</p>
                    </div>
                  </div>

                  <div className={css.syncFooter}>
                    <div className={css.storageMeter}>
                      <div className={css.storageHead}>
                        <span className={css.storageLabel}>{t("accountSync.storageTitle")}</span>
                        <span className={css.storageText} data-account-sync-usage="">
                          {usage !== null
                            ? formatSyncUsage(usage)
                            : t("accountSync.storageUnavailable")}
                        </span>
                      </div>
                      <div className={css.storageBar} aria-hidden="true">
                        <div
                          className={css.storageFill}
                          style={{ width: `${String(usagePct)}%` }}
                        />
                      </div>
                    </div>
                    <Button
                      variant="tinted"
                      className={settingsControlStyles.tintedAction}
                      disabled={isSyncing}
                      aria-busy={isSyncing}
                      onClick={() => void handleSyncNow()}
                    >
                      <UiIcon
                        icon={RefreshIcon}
                        size={14}
                        className={isSyncing ? css.spinning : undefined}
                      />
                      <span>{t(isSyncing ? "accountSync.syncing" : "accountSync.syncNow")}</span>
                    </Button>
                  </div>
                </>
              )}
            </div>
          </SettingsGroup>

          <AccountDevicesCard t={t} signedIn />

          <SettingsGroup aria-label={t("accountSync.deleteTitle")}>
            <SettingsRow
              title={t("accountSync.deleteTitle")}
              description={t("accountSync.deleteDescription")}
              control={
                <Button
                  variant="outline"
                  className={`${css.inlineAction} ${css.dangerOutline}`}
                  disabled={authBusy || deleteBusy}
                  onClick={() => {
                    setDeleteError(null);
                    setDeleteModalOpen(true);
                  }}
                >
                  {t("accountSync.deleteButton")}
                </Button>
              }
            />
          </SettingsGroup>

          <DeleteAccountModal
            open={deleteModalOpen}
            busy={deleteBusy}
            error={deleteError}
            onClose={() => setDeleteModalOpen(false)}
            onConfirm={() => void handleConfirmDelete()}
            t={t}
          />
        </div>
      );
    }

    // Signed-out view: 3 calm native macOS-inspired groups.
    const signedOutError = actionError ?? account.lastError;
    const localFirstItems = [
      {
        key: "chats",
        icon: HardDriveIcon,
        title: t("accountSync.localItemChatsTitle"),
        desc: t("accountSync.localItemChatsDesc"),
      },
      {
        key: "keys",
        icon: Key01Icon,
        title: t("accountSync.localItemKeysTitle"),
        desc: t("accountSync.localItemKeysDesc"),
      },
      {
        key: "network",
        icon: Globe02Icon,
        title: t("accountSync.localItemNetworkTitle"),
        desc: t("accountSync.localItemNetworkDesc"),
      },
      {
        key: "agents",
        icon: PuzzleIcon,
        title: t("accountSync.localItemAgentsTitle"),
        desc: t("accountSync.localItemAgentsDesc"),
      },
    ] as const;

    return (
      <div className={css.stack} data-account-sync-state="signed-out">
        <SettingsGroup
          aria-label={t("accountSync.profileGroup")}
          description={t("accountSync.signedOutFooter")}
        >
          <div className={css.cardBody}>
            <div className={css.cardRow}>
              <div className={css.rowIdentity}>
                <div className={css.neutralAvatar} aria-hidden="true">
                  <UiIcon icon={UserIcon} size={18} />
                </div>
                <div className={css.rowCopy}>
                  <p className={css.rowTitle}>{t("accountSync.signedOutTitle")}</p>
                  <p className={css.rowSubtitle}>{t("accountSync.signedOutSubtitle")}</p>
                </div>
              </div>
              <Button
                variant="tinted"
                className={settingsControlStyles.tintedAction}
                disabled={authBusy}
                aria-busy={authBusy}
                onClick={() => void handleStartSignIn()}
              >
                {t(authBusy ? "accountSync.startingSignIn" : "accountSync.signIn")}
              </Button>
            </div>
            {signedOutError !== null && (
              <div className={css.hairlineNotice}>
                <p className={css.error} role="alert">
                  {signedOutError}
                </p>
              </div>
            )}
          </div>
        </SettingsGroup>

        <SettingsGroup
          title={t("accountSync.cloudServicesGroup")}
          description={t("accountSync.cloudServicesFooter")}
        >
          <div className={css.cardBody}>
            <div className={css.cardRow}>
              <div className={css.rowIdentity}>
                <div className={css.brandBadge} aria-hidden="true">
                  <UiIcon icon={CloudIcon} size={18} />
                </div>
                <div className={css.rowCopy}>
                  <p className={css.rowTitle}>{t("accountSync.cloudServicesGroup")}</p>
                  <p className={css.rowSubtitle}>{t("accountSync.cloudServicesSignedOut")}</p>
                </div>
              </div>
            </div>

            <div className={css.localFirstSection}>
              <p className={css.localFirstHeading}>{t("accountSync.localFirstHeading")}</p>
              <ul className={css.localFirstList}>
                {localFirstItems.map((item) => (
                  <li key={item.key} className={css.localFirstItem}>
                    <UiIcon icon={item.icon} size={15} className={css.localFirstIcon} />
                    <span className={css.localFirstText}>
                      <span className={css.localFirstPrimary}>{item.title}</span>
                      <span className={css.localFirstSep} aria-hidden="true">
                        {" · "}
                      </span>
                      <span className={css.localFirstSecondary}>{item.desc}</span>
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </SettingsGroup>

        <SettingsGroup aria-label={t("accountSync.syncGroup")}>
          <div className={css.cardRow}>
            <div className={css.rowIdentity}>
              <div className={css.neutralBadge} aria-hidden="true">
                <UiIcon icon={CloudUploadIcon} size={18} />
              </div>
              <div className={css.rowCopy}>
                <p className={css.rowTitle}>{t("accountSync.syncGroup")}</p>
                <p className={css.rowSubtitle}>{t("accountSync.syncTeaserDescription")}</p>
              </div>
            </div>
            <span className={css.teaserStatus}>{t("accountSync.syncEnableAfterSignIn")}</span>
          </div>
        </SettingsGroup>
      </div>
    );
  };

  return (
    <div className={css.host} data-account-sync-settings="">
      <SettingsPage
        title={t("accountSync.title")}
        description={t("accountSync.pageDescription")}
        width="default"
      >
        {renderBody()}
      </SettingsPage>
    </div>
  );
}
