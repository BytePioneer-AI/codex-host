/** Global shell.overlay modal for incoming same-account 6-digit SAS pairing confirmation. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Modal, StateDot } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import {
  accountApi,
  formatSasCode,
  subscribeAccountAuthUpdatedEvent,
  subscribeDevicePairChangedEvent,
  type IncomingDevicePairView,
} from "./account-api.ts";
import { PlatformOsIcon, hostPlatformLabel, normalizeHostPlatform } from "./RemoteHostIcon.tsx";
import { dispatchRemotePeersUpdated } from "./remote-peers-events.ts";
import css from "./IncomingDevicePairOverlay.module.css";

type Props = PropsRuntime<"shell.overlay"> & PropsLocale<"codexhostImport">;

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

const COMPLETED_AUTO_CLOSE_MS = 1_300;

/**
 * Listens for incoming same-account pairing requests globally so the responder can
 * confirm the 6-digit SAS code regardless of which page or conversation is open.
 */
export function IncomingDevicePairOverlay({ t }: Props): ReactNode {
  const [incomingList, setIncomingList] = useState<readonly IncomingDevicePairView[]>([]);
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [transientCompleted, setTransientCompleted] = useState<IncomingDevicePairView | null>(null);
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const approvedIdsRef = useRef<Set<string>>(new Set());
  const completedIdsRef = useRef<Set<string>>(new Set());
  const lastActiveRef = useRef<IncomingDevicePairView | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const syncIncoming = useCallback(async (signal?: AbortSignal) => {
    try {
      const status = await accountApi.devicePairStatus({ signal });
      if (signal?.aborted || !mountedRef.current) return;
      setIncomingList(status.incoming);
    } catch {
      // Quietly ignore transient or unsupported status checks on mount.
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void syncIncoming(controller.signal);
    return () => controller.abort();
  }, [syncIncoming]);

  useEffect(() => {
    const unsubscribePair = subscribeDevicePairChangedEvent((pairStatus) => {
      if (!mountedRef.current) return;
      setIncomingList(pairStatus.incoming);
    });
    const unsubscribeAuth = subscribeAccountAuthUpdatedEvent(() => {
      void syncIncoming();
    });
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        void syncIncoming();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      unsubscribePair();
      unsubscribeAuth();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [syncIncoming]);

  const activeFromServer = useMemo(() => {
    return (
      incomingList.find((item) => {
        if (dismissedIds.has(item.requestId)) return false;
        if (item.status === "verifying" || item.status === "approved") return true;
        if (item.status === "completed" && approvedIdsRef.current.has(item.requestId)) return true;
        if (
          (item.status === "failed" || item.status === "expired") &&
          approvedIdsRef.current.has(item.requestId)
        ) {
          return true;
        }
        return false;
      }) ?? null
    );
  }, [dismissedIds, incomingList]);

  // If the server completed and deleted the request right after approval, show brief completion.
  useEffect(() => {
    const prev = lastActiveRef.current;
    if (
      prev !== null &&
      prev.status === "approved" &&
      activeFromServer === null &&
      !dismissedIds.has(prev.requestId) &&
      approvedIdsRef.current.has(prev.requestId) &&
      !completedIdsRef.current.has(prev.requestId)
    ) {
      completedIdsRef.current.add(prev.requestId);
      setTransientCompleted({ ...prev, status: "completed" });
      dispatchRemotePeersUpdated();
    }
    lastActiveRef.current = activeFromServer;
  }, [activeFromServer, dismissedIds]);

  const active = activeFromServer ?? transientCompleted;

  // Notify peer list and auto-close briefly after completion.
  useEffect(() => {
    if (active === null || active.status !== "completed") return;
    if (!completedIdsRef.current.has(active.requestId)) {
      completedIdsRef.current.add(active.requestId);
      dispatchRemotePeersUpdated();
    }
    const timer = window.setTimeout(() => {
      if (!mountedRef.current) return;
      setDismissedIds((prev) => new Set(prev).add(active.requestId));
      setTransientCompleted((prev) => (prev?.requestId === active.requestId ? null : prev));
    }, COMPLETED_AUTO_CLOSE_MS);
    return () => window.clearTimeout(timer);
  }, [active]);

  // Reset transient error when the active request changes.
  useEffect(() => {
    setActionError(null);
  }, [active?.requestId]);

  const dismissLocally = useCallback((requestId: string) => {
    setDismissedIds((prev) => new Set(prev).add(requestId));
    setTransientCompleted((prev) => (prev?.requestId === requestId ? null : prev));
    setActionError(null);
  }, []);

  const handleApprove = useCallback(async () => {
    if (active === null || approvingId !== null || rejectingId !== null) return;
    const requestId = active.requestId;
    setApprovingId(requestId);
    setActionError(null);
    approvedIdsRef.current.add(requestId);
    try {
      const result = await accountApi.devicePairApprove(requestId);
      if (!mountedRef.current) return;
      if (result.status === "completed") {
        setTransientCompleted({
          ...active,
          status: "completed",
          bidirectional: result.bidirectional,
        });
      } else {
        setIncomingList((prev) =>
          prev.map((item) =>
            item.requestId === requestId
              ? { ...item, status: "approved", bidirectional: result.bidirectional }
              : item,
          ),
        );
      }
    } catch (cause) {
      if (mountedRef.current) {
        approvedIdsRef.current.delete(requestId);
        setActionError(t("account.devices.actionFailed", { message: messageOf(cause) }));
      }
    } finally {
      if (mountedRef.current) setApprovingId(null);
    }
  }, [active, approvingId, rejectingId, t]);

  const handleReject = useCallback(async () => {
    if (active === null || approvingId !== null || rejectingId !== null) return;
    const requestId = active.requestId;
    setRejectingId(requestId);
    setActionError(null);
    try {
      await accountApi.devicePairReject(requestId);
    } catch {
      // Dismiss locally even if the request already expired on the server.
    } finally {
      if (mountedRef.current) {
        setRejectingId(null);
        dismissLocally(requestId);
      }
    }
  }, [active, approvingId, dismissLocally, rejectingId]);

  if (active === null) return null;

  const osKind = normalizeHostPlatform(active.fromPlatform);
  const osLabel = hostPlatformLabel(active.fromPlatform) ?? active.fromPlatform;
  const formattedSas = formatSasCode(active.sasCode);
  const isApproving = approvingId === active.requestId || active.status === "approved";
  const isRejecting = rejectingId === active.requestId;
  const isCompleted = active.status === "completed";
  const isFailed = active.status === "failed" || active.status === "expired";
  const busy = isApproving || isRejecting;

  const handleModalClose = (): void => {
    if (busy) return;
    if (active.status === "verifying") {
      void handleReject();
      return;
    }
    dismissLocally(active.requestId);
  };

  return (
    <Modal
      open
      onClose={handleModalClose}
      title={t("account.devices.incomingModal.title")}
      closeLabel={t("account.devices.close")}
      className={css.modal}
      footer={
        isCompleted || isFailed ? (
          <Button
            variant="outline"
            className={css.footerButton}
            onClick={() => dismissLocally(active.requestId)}
          >
            {t("account.devices.close")}
          </Button>
        ) : (
          <>
            <Button
              variant="outline"
              className={css.footerButton}
              disabled={busy}
              aria-busy={isRejecting}
              onClick={() => void handleReject()}
            >
              {t("account.devices.incomingModal.reject")}
            </Button>
            <Button
              variant="primary"
              className={css.footerButton}
              disabled={busy}
              aria-busy={isApproving}
              data-modal-autofocus
              onClick={() => void handleApprove()}
            >
              {t(
                isApproving
                  ? "account.devices.incomingModal.approving"
                  : "account.devices.incomingModal.approve",
              )}
            </Button>
          </>
        )
      }
    >
      <div className={css.body} data-incoming-device-pair={active.requestId}>
        <div className={css.deviceRow}>
          <div className={css.deviceIcon} aria-hidden="true">
            <PlatformOsIcon platform={active.fromPlatform} size={osKind === "win32" ? 14 : 16} />
          </div>
          <div className={css.deviceMeta}>
            <p className={css.deviceName} title={active.fromName}>
              {active.fromName}
            </p>
            {osLabel && <p className={css.devicePlatform}>{osLabel}</p>}
          </div>
        </div>

        <p className={css.description}>{t("account.devices.incomingModal.description")}</p>

        {formattedSas !== "" && (
          <div className={css.sasCapsule}>
            <span className={css.sasLabel}>{t("account.devices.sasLabel")}</span>
            <code className={css.sasCode} data-incoming-pair-sas="">
              {formattedSas}
            </code>
          </div>
        )}

        {isApproving && (
          <div className={css.statusRow} role="status">
            <StateDot state="ongoing" />
            <span>{t("account.devices.incomingModal.approving")}</span>
          </div>
        )}

        {isCompleted && (
          <div className={css.statusRow} role="status">
            <StateDot state="done" />
            <span>
              {t(
                active.bidirectional === false
                  ? "account.devices.incomingModal.completedOneWay"
                  : "account.devices.incomingModal.completed",
              )}
            </span>
          </div>
        )}

        {isFailed && (
          <p className={css.error} role="alert">
            {active.status === "expired"
              ? t("account.devices.outgoing.expired")
              : active.error
                ? t("account.devices.outgoing.failedWithReason", { message: active.error })
                : t("account.devices.outgoing.failed")}
          </p>
        )}

        {actionError !== null && (
          <p className={css.error} role="alert">
            {actionError}
          </p>
        )}
      </div>
    </Modal>
  );
}
