/** Same-account devices list and automatic zero-confirmation bidirectional pairing card. */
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
  subscribeAccountAuthUpdatedEvent,
  subscribeDevicePairChangedEvent,
  type AccountDeviceView,
  type IncomingDevicePairView,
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

const COMPLETED_NOTICE_AUTO_DISMISS_MS = 6_000;

interface CompletionNotice {
  readonly requestId: string;
  readonly name: string;
  readonly bidirectional?: boolean | undefined;
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function isOutgoingActive(status: OutgoingDevicePairView["status"]): boolean {
  return status === "pending" || status === "verifying" || status === "approved";
}

function isIncomingActive(status: IncomingDevicePairView["status"]): boolean {
  return status === "verifying" || status === "approved";
}

function formatDeviceDescription(device: AccountDeviceView, t: Translate): string {
  const rel = device.lastSeenAt > 0 ? relativeTime(device.lastSeenAt, Date.now()) : null;
  const relText = rel !== null ? t(`accountSync.relative.${rel.unit}`, { n: rel.n }) : null;

  if (device.online) {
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

function formatOutgoingFailure(outgoing: OutgoingDevicePairView, t: Translate): string {
  if (outgoing.status === "rejected") {
    return t("account.devices.outgoing.rejected", { name: outgoing.targetName });
  }
  if (outgoing.status === "expired") {
    return t("account.devices.outgoing.expired");
  }
  return outgoing.error
    ? t("account.devices.outgoing.failedWithReason", { message: outgoing.error })
    : t("account.devices.outgoing.failed");
}

/**
 * Displays other computers signed into the same CodexHost account and reflects
 * automatic zero-confirmation E2EE pairing (plus one-click manual connect).
 * Quietly renders nothing when signed out or on older servers.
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
  const [incoming, setIncoming] = useState<readonly IncomingDevicePairView[]>([]);
  const [completionNotice, setCompletionNotice] = useState<CompletionNotice | null>(null);
  const [dismissedRequestId, setDismissedRequestId] = useState<string | null>(null);
  const [startingDeviceId, setStartingDeviceId] = useState<string | null>(null);
  const [cancellingRequestId, setCancellingRequestId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const completedNotifiedRef = useRef<Set<string>>(new Set());
  const activeIncomingIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (completionNotice === null) return;
    const timer = window.setTimeout(() => {
      if (mountedRef.current) {
        setCompletionNotice((prev) =>
          prev?.requestId === completionNotice.requestId ? null : prev,
        );
      }
    }, COMPLETED_NOTICE_AUTO_DISMISS_MS);
    return () => window.clearTimeout(timer);
  }, [completionNotice]);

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

  const notifyPairCompleted = useCallback(
    (notice: CompletionNotice) => {
      if (completedNotifiedRef.current.has(notice.requestId)) return;
      completedNotifiedRef.current.add(notice.requestId);
      setCompletionNotice(notice);
      void reloadDevicesOnly();
      dispatchRemotePeersUpdated();
    },
    [reloadDevicesOnly],
  );

  const loadAll = useCallback(
    async (signal?: AbortSignal) => {
      if (signedIn === false) {
        setSupported(false);
        setDevices([]);
        setOutgoing(null);
        setIncoming([]);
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
            setIncoming([]);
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
          setIncoming([]);
          return;
        }
        setSupported(true);
        setDevices(devicesRes.devices);
        setOutgoing(pairRes.outgoing);
        setIncoming(pairRes.incoming);
        if (pairRes.outgoing?.status === "completed") {
          completedNotifiedRef.current.add(pairRes.outgoing.requestId);
        }
        const nextActiveIncoming = new Set<string>();
        for (const item of pairRes.incoming) {
          if (item.status === "completed") {
            completedNotifiedRef.current.add(item.requestId);
          } else if (isIncomingActive(item.status)) {
            nextActiveIncoming.add(item.requestId);
          }
        }
        activeIncomingIdsRef.current = nextActiveIncoming;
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
      const nextIncoming = pairStatus.incoming;
      setOutgoing(nextOutgoing);
      setIncoming(nextIncoming);

      if (nextOutgoing !== null && isOutgoingActive(nextOutgoing.status)) {
        setDismissedRequestId((prev) => (prev === nextOutgoing.requestId ? null : prev));
      }

      if (nextOutgoing?.status === "completed") {
        notifyPairCompleted({
          requestId: nextOutgoing.requestId,
          name: nextOutgoing.targetName,
          bidirectional: nextOutgoing.bidirectional,
        });
      }

      let anyCompletedIncoming = false;
      const nextActiveIncoming = new Set<string>();
      const currentIncomingIds = new Set<string>();
      for (const item of nextIncoming) {
        currentIncomingIds.add(item.requestId);
        if (item.status === "completed") {
          anyCompletedIncoming = true;
          notifyPairCompleted({
            requestId: item.requestId,
            name: item.fromName,
            bidirectional: item.bidirectional,
          });
        } else if (isIncomingActive(item.status)) {
          nextActiveIncoming.add(item.requestId);
        }
      }

      // If an active incoming auto-pair disappeared immediately on completion, refresh lists.
      let disappearedActiveIncoming = false;
      for (const prevId of activeIncomingIdsRef.current) {
        if (!currentIncomingIds.has(prevId)) {
          disappearedActiveIncoming = true;
          break;
        }
      }
      activeIncomingIdsRef.current = nextActiveIncoming;
      if (disappearedActiveIncoming && !anyCompletedIncoming) {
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
  }, [loadAll, notifyPairCompleted, reloadDevicesOnly]);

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

  const hasActiveOutgoing = outgoing !== null && isOutgoingActive(outgoing.status);
  const failedOutgoing =
    outgoing !== null &&
    !isOutgoingActive(outgoing.status) &&
    outgoing.status !== "completed" &&
    outgoing.requestId !== dismissedRequestId
      ? outgoing
      : null;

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
        if (started.status === "completed") {
          notifyPairCompleted({
            requestId: started.requestId,
            name: started.targetName,
            bidirectional: started.bidirectional,
          });
        }
      } catch (cause) {
        if (mountedRef.current) {
          setActionError(t("account.devices.actionFailed", { message: messageOf(cause) }));
        }
      } finally {
        if (mountedRef.current) setStartingDeviceId(null);
      }
    },
    [hasActiveOutgoing, notifyPairCompleted, startingDeviceId, t],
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
    <SettingsGroup
      title={t("account.devices.title")}
      description={t("account.devices.description")}
      className={css.cardGroup}
    >
      <div data-account-devices-card="">
        {actionError !== null && (
          <div className={css.noticeBanner} data-tone="error" role="alert">
            <div className={css.noticeContent}>
              <StateDot state="error" />
              <p className={css.noticeText}>{actionError}</p>
            </div>
            <Button
              variant="outline"
              size="sm"
              className={css.actionButton}
              onClick={() => setActionError(null)}
            >
              {t("account.devices.close")}
            </Button>
          </div>
        )}

        {failedOutgoing !== null && (
          <div
            className={css.noticeBanner}
            data-tone="error"
            data-account-pair-outgoing={failedOutgoing.status}
            role="alert"
          >
            <div className={css.noticeContent}>
              <StateDot state="error" />
              <p className={css.noticeText}>{formatOutgoingFailure(failedOutgoing, t)}</p>
            </div>
            <Button
              variant="outline"
              size="sm"
              className={css.actionButton}
              onClick={() => setDismissedRequestId(failedOutgoing.requestId)}
            >
              {t("account.devices.close")}
            </Button>
          </div>
        )}

        {completionNotice !== null && (
          <div
            className={css.noticeBanner}
            data-tone="success"
            data-account-pair-completed={completionNotice.requestId}
            role="status"
          >
            <div className={css.noticeContent}>
              <StateDot state="done" />
              <p className={css.noticeText}>
                {t(
                  completionNotice.bidirectional === false
                    ? "account.devices.outgoing.completedOneWay"
                    : "account.devices.outgoing.completed",
                  { name: completionNotice.name },
                )}
              </p>
            </div>
            <Button
              variant="outline"
              size="sm"
              className={css.actionButton}
              onClick={() => setCompletionNotice(null)}
            >
              {t("account.devices.close")}
            </Button>
          </div>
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
            const isOutgoingForDevice =
              hasActiveOutgoing && outgoing?.targetDeviceId === device.deviceId;
            const isIncomingForDevice = incoming.some(
              (item) => isIncomingActive(item.status) && item.fromDeviceId === device.deviceId,
            );
            const isPairingThisDevice = isStarting || isOutgoingForDevice || isIncomingForDevice;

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
                  ) : isPairingThisDevice ? (
                    <div className={css.pairingStatus} role="status" aria-live="polite">
                      <span className={css.pairingBadge}>
                        <StateDot state="ongoing" />
                        <span className={css.pairingText}>{t("account.devices.connecting")}</span>
                      </span>
                      {isOutgoingForDevice && outgoing !== null && (
                        <Button
                          variant="outline"
                          size="sm"
                          className={css.cancelButton}
                          disabled={cancellingRequestId === outgoing.requestId}
                          aria-busy={cancellingRequestId === outgoing.requestId}
                          onClick={() => void handleCancelPair(outgoing.requestId)}
                        >
                          {t("account.devices.cancel")}
                        </Button>
                      )}
                    </div>
                  ) : device.online ? (
                    device.shareable ? (
                      <Button
                        variant="tinted"
                        size="sm"
                        className={`${settingsControlStyles.tintedAction} ${css.actionButton}`.trim()}
                        disabled={startingDeviceId !== null || hasActiveOutgoing}
                        onClick={() => void handleStartPair(device)}
                      >
                        {t("account.devices.connect")}
                      </Button>
                    ) : (
                      <span className={css.mutedStatus}>
                        {t("account.devices.remoteAccessOff")}
                      </span>
                    )
                  ) : (
                    <span className={css.mutedStatus}>{t("account.devices.offline")}</span>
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
