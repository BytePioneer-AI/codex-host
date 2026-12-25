/** Same-account devices list and one-click bidirectional pairing status card. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Button,
  SettingsGroup,
  SettingsRow,
  StateDot,
  Tag,
  relativeTime,
  settingsControlStyles,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import {
  accountApi,
  formatSasCode,
  subscribeAccountAuthUpdatedEvent,
  subscribeDevicePairChangedEvent,
  type AccountDeviceView,
  type OutgoingDevicePairView,
} from "./account-api.ts";
import { PlatformOsIcon, hostPlatformLabel, normalizeHostPlatform } from "./RemoteHostIcon.tsx";
import {
  REMOTE_PEERS_SERVER_CHANGED_EVENT,
  REMOTE_PEERS_UPDATED_EVENT,
  dispatchRemotePeersUpdated,
} from "./remote-peers-events.ts";
import css from "./AccountDevicesCard.module.css";

type Translate = PropsLocale<"codexhostImport">["t"];

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function isOutgoingActive(status: OutgoingDevicePairView["status"]): boolean {
  return status === "pending" || status === "verifying" || status === "approved";
}

function formatDeviceDescription(device: AccountDeviceView, t: Translate): string {
  const rel = device.lastSeenAt > 0 ? relativeTime(device.lastSeenAt, Date.now()) : null;
  const relText = rel !== null ? t(`accountSync.relative.${rel.unit}`, { n: rel.n }) : null;

  if (device.online) {
    if (!device.paired && !device.shareable) {
      return t("account.devices.statusOnlineNotShareable");
    }
    if (relText !== null) {
      return t("account.devices.statusOnlineWithTime", { time: relText });
    }
    return t("account.devices.online");
  }

  if (relText !== null) {
    return t("account.devices.statusOfflineWithTime", { time: relText });
  }
  return t("account.devices.offline");
}

function OutgoingPairBanner({
  outgoing,
  cancelling,
  onCancel,
  onDismiss,
  t,
}: {
  readonly outgoing: OutgoingDevicePairView;
  readonly cancelling: boolean;
  readonly onCancel: (requestId: string) => void;
  readonly onDismiss: (requestId: string) => void;
  readonly t: Translate;
}): ReactNode {
  const { status } = outgoing;

  if (status === "pending") {
    return (
      <div className={css.outgoingBanner} data-account-pair-outgoing="pending" role="status">
        <div className={css.outgoingHeader}>
          <div className={css.outgoingStatus}>
            <StateDot state="ongoing" />
            <p className={css.outgoingTitle}>
              {t("account.devices.outgoing.pending", { name: outgoing.targetName })}
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            className={css.actionButton}
            disabled={cancelling}
            aria-busy={cancelling}
            onClick={() => onCancel(outgoing.requestId)}
          >
            {t("account.devices.cancel")}
          </Button>
        </div>
      </div>
    );
  }

  if (status === "verifying") {
    const formattedCode = formatSasCode(outgoing.sasCode);
    return (
      <div className={css.outgoingBanner} data-account-pair-outgoing="verifying" role="status">
        <div className={css.outgoingHeader}>
          <div className={css.outgoingStatus}>
            <StateDot state="warning" />
            <p className={css.outgoingTitle}>
              {t("account.devices.outgoing.verifyingTitle", { name: outgoing.targetName })}
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            className={css.actionButton}
            disabled={cancelling}
            aria-busy={cancelling}
            onClick={() => onCancel(outgoing.requestId)}
          >
            {t("account.devices.cancel")}
          </Button>
        </div>
        {formattedCode !== "" && (
          <div className={css.sasBox}>
            <span className={css.sasLabel}>{t("account.devices.sasLabel")}</span>
            <code className={css.sasCode} data-account-pair-sas="">
              {formattedCode}
            </code>
          </div>
        )}
        <p className={css.outgoingHint}>
          {t("account.devices.outgoing.verifyingHint", { name: outgoing.targetName })}
        </p>
      </div>
    );
  }

  if (status === "approved") {
    return (
      <div className={css.outgoingBanner} data-account-pair-outgoing="approved" role="status">
        <div className={css.outgoingHeader}>
          <div className={css.outgoingStatus}>
            <StateDot state="ongoing" />
            <p className={css.outgoingTitle}>{t("account.devices.outgoing.approved")}</p>
          </div>
        </div>
      </div>
    );
  }

  if (status === "completed") {
    const messageKey =
      outgoing.bidirectional === false
        ? "account.devices.outgoing.completedOneWay"
        : "account.devices.outgoing.completed";
    return (
      <div className={css.outgoingBanner} data-account-pair-outgoing="completed" role="status">
        <div className={css.outgoingHeader}>
          <div className={css.outgoingStatus}>
            <StateDot state="done" />
            <p className={css.outgoingTitle}>{t(messageKey, { name: outgoing.targetName })}</p>
          </div>
          <Button
            variant="outline"
            size="sm"
            className={css.actionButton}
            onClick={() => onDismiss(outgoing.requestId)}
          >
            {t("account.devices.close")}
          </Button>
        </div>
      </div>
    );
  }

  const failureText =
    status === "rejected"
      ? t("account.devices.outgoing.rejected", { name: outgoing.targetName })
      : status === "expired"
        ? t("account.devices.outgoing.expired")
        : outgoing.error
          ? t("account.devices.outgoing.failedWithReason", { message: outgoing.error })
          : t("account.devices.outgoing.failed");

  return (
    <div className={css.outgoingBanner} data-account-pair-outgoing={status} role="alert">
      <div className={css.outgoingHeader}>
        <div className={css.outgoingStatus}>
          <StateDot state="error" />
          <p className={css.outgoingTitle}>{failureText}</p>
        </div>
        <Button
          variant="outline"
          size="sm"
          className={css.actionButton}
          onClick={() => onDismiss(outgoing.requestId)}
        >
          {t("account.devices.close")}
        </Button>
      </div>
    </div>
  );
}

/**
 * Displays other computers signed into the same CodexHost account and supports
 * one-click E2EE pairing. Quietly renders nothing when signed out or on older servers.
 */
export function AccountDevicesCard({
  t,
  signedIn,
}: {
  readonly t: Translate;
  readonly signedIn?: boolean | undefined;
}): ReactNode {
  const [supported, setSupported] = useState<boolean | null>(null);
  const [devices, setDevices] = useState<readonly AccountDeviceView[]>([]);
  const [outgoing, setOutgoing] = useState<OutgoingDevicePairView | null>(null);
  const [dismissedRequestId, setDismissedRequestId] = useState<string | null>(null);
  const [startingDeviceId, setStartingDeviceId] = useState<string | null>(null);
  const [cancellingRequestId, setCancellingRequestId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const completedNotifiedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const reloadDevicesOnly = useCallback(async (signal?: AbortSignal) => {
    try {
      const devicesRes = await accountApi.listDevices({ signal });
      if (signal?.aborted || !mountedRef.current) return;
      if (!devicesRes.supported) {
        setSupported(false);
        setDevices([]);
        return;
      }
      setSupported(true);
      setDevices(devicesRes.devices);
    } catch {
      // Keep current view stable on transient refresh errors.
    }
  }, []);

  const loadAll = useCallback(
    async (signal?: AbortSignal) => {
      if (signedIn === false) {
        setSupported(false);
        setDevices([]);
        setOutgoing(null);
        return;
      }
      try {
        if (signedIn !== true) {
          const auth = await accountApi.status({ signal });
          if (signal?.aborted || !mountedRef.current) return;
          if (!auth.supported || auth.state !== "signed-in") {
            setSupported(false);
            setDevices([]);
            setOutgoing(null);
            return;
          }
        }
        const [devicesRes, pairRes] = await Promise.all([
          accountApi.listDevices({ signal }),
          accountApi.devicePairStatus({ signal }),
        ]);
        if (signal?.aborted || !mountedRef.current) return;
        if (!devicesRes.supported) {
          setSupported(false);
          setDevices([]);
          setOutgoing(null);
          return;
        }
        setSupported(true);
        setDevices(devicesRes.devices);
        setOutgoing(pairRes.outgoing);
        if (pairRes.outgoing?.status === "completed") {
          completedNotifiedRef.current.add(pairRes.outgoing.requestId);
        }
      } catch {
        if (!signal?.aborted && mountedRef.current) {
          setSupported((prev) => (prev === true ? true : false));
        }
      }
    },
    [signedIn],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadAll(controller.signal);
    return () => controller.abort();
  }, [loadAll]);

  useEffect(() => {
    const unsubscribePair = subscribeDevicePairChangedEvent((pairStatus) => {
      if (!mountedRef.current) return;
      const nextOutgoing = pairStatus.outgoing;
      setOutgoing(nextOutgoing);
      if (nextOutgoing !== null && isOutgoingActive(nextOutgoing.status)) {
        setDismissedRequestId((prev) => (prev === nextOutgoing.requestId ? null : prev));
      }
      if (
        nextOutgoing?.status === "completed" &&
        !completedNotifiedRef.current.has(nextOutgoing.requestId)
      ) {
        completedNotifiedRef.current.add(nextOutgoing.requestId);
        void reloadDevicesOnly();
        dispatchRemotePeersUpdated();
      }
    });

    const unsubscribeAuth = subscribeAccountAuthUpdatedEvent(() => {
      void loadAll();
    });

    const onPeersChanged = () => {
      void reloadDevicesOnly();
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        void loadAll();
      }
    };

    window.addEventListener(REMOTE_PEERS_UPDATED_EVENT, onPeersChanged);
    window.addEventListener(REMOTE_PEERS_SERVER_CHANGED_EVENT, onPeersChanged);
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      unsubscribePair();
      unsubscribeAuth();
      window.removeEventListener(REMOTE_PEERS_UPDATED_EVENT, onPeersChanged);
      window.removeEventListener(REMOTE_PEERS_SERVER_CHANGED_EVENT, onPeersChanged);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [loadAll, reloadDevicesOnly]);

  const otherDevices = useMemo(() => {
    return devices
      .filter((device) => !device.isSelf)
      .slice()
      .sort((a, b) => {
        if (a.online !== b.online) return a.online ? -1 : 1;
        if (a.lastSeenAt !== b.lastSeenAt) return b.lastSeenAt - a.lastSeenAt;
        return a.name.localeCompare(b.name);
      });
  }, [devices]);

  const visibleOutgoing =
    outgoing !== null && outgoing.requestId !== dismissedRequestId ? outgoing : null;
  const hasActiveOutgoing = outgoing !== null && isOutgoingActive(outgoing.status);

  const handleStartPair = useCallback(
    async (device: AccountDeviceView) => {
      if (startingDeviceId !== null || hasActiveOutgoing) return;
      setStartingDeviceId(device.deviceId);
      setActionError(null);
      try {
        const started = await accountApi.devicePairStart(device.deviceId);
        if (!mountedRef.current) return;
        setDismissedRequestId(null);
        setOutgoing(started);
        if (
          started.status === "completed" &&
          !completedNotifiedRef.current.has(started.requestId)
        ) {
          completedNotifiedRef.current.add(started.requestId);
          void reloadDevicesOnly();
          dispatchRemotePeersUpdated();
        }
      } catch (cause) {
        if (mountedRef.current) {
          setActionError(t("account.devices.actionFailed", { message: messageOf(cause) }));
        }
      } finally {
        if (mountedRef.current) setStartingDeviceId(null);
      }
    },
    [hasActiveOutgoing, reloadDevicesOnly, startingDeviceId, t],
  );

  const handleCancelPair = useCallback(
    async (requestId: string) => {
      if (cancellingRequestId !== null) return;
      setCancellingRequestId(requestId);
      setActionError(null);
      try {
        await accountApi.devicePairCancel(requestId);
        if (!mountedRef.current) return;
        setDismissedRequestId(requestId);
        setOutgoing((prev) => (prev?.requestId === requestId ? null : prev));
      } catch (cause) {
        if (mountedRef.current) {
          setActionError(t("account.devices.actionFailed", { message: messageOf(cause) }));
        }
      } finally {
        if (mountedRef.current) setCancellingRequestId(null);
      }
    },
    [cancellingRequestId, t],
  );

  if (supported !== true) {
    return null;
  }

  return (
    <SettingsGroup title={t("account.devices.title")} className={css.cardGroup}>
      <div data-account-devices-card="">
        {actionError !== null && (
          <p className={css.errorBanner} role="alert">
            {actionError}
          </p>
        )}

        {visibleOutgoing !== null && (
          <OutgoingPairBanner
            outgoing={visibleOutgoing}
            cancelling={cancellingRequestId === visibleOutgoing.requestId}
            onCancel={(requestId) => void handleCancelPair(requestId)}
            onDismiss={(requestId) => setDismissedRequestId(requestId)}
            t={t}
          />
        )}

        {otherDevices.length === 0 ? (
          <p className={css.emptyNotice} data-account-devices-empty="">
            {t("account.devices.empty")}
          </p>
        ) : (
          otherDevices.map((device) => {
            const osKind = normalizeHostPlatform(device.platform);
            const osLabel = hostPlatformLabel(device.platform);
            const isStarting = startingDeviceId === device.deviceId;
            const isPairingThisDevice =
              hasActiveOutgoing && outgoing?.targetDeviceId === device.deviceId;

            return (
              <SettingsRow
                key={device.deviceId}
                data-account-device-id={device.deviceId}
                data-account-device-online={device.online ? "true" : "false"}
                title={
                  <span className={css.deviceTitleCore}>
                    <PlatformOsIcon
                      platform={device.platform}
                      size={osKind === "win32" ? 12 : 13}
                      className={css.osIcon}
                    />
                    <span className={css.deviceName} title={device.name}>
                      {device.name}
                    </span>
                  </span>
                }
                titleAccessory={
                  <span
                    className={css.statusDot}
                    data-online={device.online ? "true" : "false"}
                    role="img"
                    aria-label={t(
                      device.online ? "account.devices.online" : "account.devices.offline",
                    )}
                    title={osLabel}
                  />
                }
                description={
                  <span className={css.deviceMeta}>{formatDeviceDescription(device, t)}</span>
                }
                control={
                  device.paired ? (
                    <Tag tone="success">{t("account.devices.pairedTag")}</Tag>
                  ) : device.online ? (
                    <Button
                      variant="tinted"
                      size="sm"
                      className={`${settingsControlStyles.tintedAction} ${css.actionButton}`.trim()}
                      disabled={!device.shareable || startingDeviceId !== null || hasActiveOutgoing}
                      aria-busy={isStarting || isPairingThisDevice}
                      onClick={() => void handleStartPair(device)}
                    >
                      {t(
                        isStarting || isPairingThisDevice
                          ? "account.devices.connecting"
                          : "account.devices.connect",
                      )}
                    </Button>
                  ) : (
                    <span className={css.offlineText}>{t("account.devices.offline")}</span>
                  )
                }
              />
            );
          })
        )}
      </div>
    </SettingsGroup>
  );
}
