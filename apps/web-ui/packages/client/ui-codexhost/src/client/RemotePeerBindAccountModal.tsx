import { useEffect, useState, type ReactNode } from "react";
import { Button, Modal, StateDot } from "@deepseek-ai/dsh-client-ui-primitives";
import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import type { RemotePeerBindAccountResult } from "@codexhost/shared-contracts";
import { ApiError, remotePeersApi } from "./api.ts";
import { dispatchRemotePeersUpdated } from "./remote-peers-events.ts";
import type { RemotePeersTranslate } from "./RemotePeerPairing.tsx";
import type { RemotePeerSummaryWithSsh } from "./ssh-peer-contracts.ts";
import accountCss from "./AccountSettingsSection.module.css";
import css from "./RemotePeersPanel.module.css";

type Pending = Extract<RemotePeerBindAccountResult, { state: "pending" }>;
type Failure = Extract<RemotePeerBindAccountResult, { state: "error" }>;

const errors: Record<Failure["code"], Parameters<RemotePeersTranslate>[0]> = {
  "signed-out": "remotePeers.bind.signedOut",
  unavailable: "remotePeers.bind.unavailable",
  unsupported: "remotePeers.bind.unsupported",
  "account-conflict": "remotePeers.bind.accountConflict",
  "relay-conflict": "remotePeers.bind.relayConflict",
  busy: "remotePeers.bind.busy",
  expired: "remotePeers.bind.expired",
  "relay-failed": "remotePeers.bind.relayFailed",
  "relay-unconfirmed": "remotePeers.bind.relayUnconfirmed",
  failed: "remotePeers.bind.failed",
};

function verifiedPending(serviceUrl: string, requestId: string, pending: Pending): Pending {
  const url = new URL("/device", serviceUrl);
  url.searchParams.set("user_code", pending.userCode);
  if (
    pending.requestId !== requestId ||
    url.protocol !== "https:" ||
    url.origin !== serviceUrl ||
    url.href !== pending.verificationUriComplete
  ) {
    throw new Error("Invalid device authorization");
  }
  return { ...pending, verificationUriComplete: url.href };
}

export function RemotePeerBindAccountModal({
  peer,
  serviceUrl,
  t,
  onClose,
}: {
  peer: RemotePeerSummaryWithSsh;
  serviceUrl: string;
  t: RemotePeersTranslate;
  onClose: () => void;
}): ReactNode {
  const { peerId } = peer;
  const [attempt, setAttempt] = useState<AbortController | null>(null);
  const [result, setResult] = useState<RemotePeerBindAccountResult | null>(null);

  useEffect(() => {
    if (!attempt) return;
    const { signal } = attempt;
    // A lost start response must not leave us without the ID needed to cancel.
    const requestId = randomUUID();
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function cancel(): void {
      if (!active) return;
      active = false;
      void remotePeersApi
        .bindAccount({ peerId, action: "cancel", requestId })
        .catch(() => undefined);
    }

    async function advance(action: "start" | "status"): Promise<void> {
      if (signal.aborted) return;
      let next: RemotePeerBindAccountResult;
      try {
        next = await remotePeersApi.bindAccount({ peerId, action, requestId }, signal);
        if (!next?.state) throw new Error("Missing binding result");
      } catch (cause) {
        if (signal.aborted) return;
        cancel();
        setResult({
          state: "error",
          code: cause instanceof ApiError ? "failed" : "relay-unconfirmed",
        });
        return;
      }
      if (next.state === "connected") dispatchRemotePeersUpdated();
      if (signal.aborted) return;
      if (next.state !== "pending") {
        active = false;
        setResult(next);
        return;
      }
      const remaining = next.expiresAt - Date.now();
      if (remaining <= 0) {
        cancel();
        setResult({ state: "error", code: "expired" });
        return;
      }
      try {
        const pending = verifiedPending(serviceUrl, requestId, next);
        // Confirm receipt before opening a browser can suspend this tab.
        if (action === "start") {
          void advance("status");
          return;
        }
        setResult(pending);
      } catch {
        cancel();
        setResult({ state: "error", code: "failed" });
        return;
      }
      timer = setTimeout(() => void advance("status"), Math.min(2_000, remaining));
    }

    void advance("start");
    return () => {
      attempt.abort();
      clearTimeout(timer);
      cancel();
    };
  }, [attempt, peerId, serviceUrl]);

  function close(): void {
    attempt?.abort();
    onClose();
  }

  const starting = attempt !== null && result === null;
  const connected = result?.state === "connected";
  const unconfirmed = result?.state === "error" && result.code === "relay-unconfirmed";
  const pending = result?.state === "pending" ? result : null;
  let description = "";
  if (result === null) {
    description = t(starting ? "remotePeers.bind.inProgress" : "remotePeers.bind.description");
  } else if (connected) {
    description = t("remotePeers.bind.connected");
  } else if (pending) {
    description = t("remotePeers.bind.pending");
  }
  return (
    <Modal
      open
      title={t(connected ? "remotePeers.bind.linkedTitle" : "remotePeers.bind.title", {
        name: peer.name,
      })}
      description={description}
      className={css.confirm}
      closeLabel={t("connectDevices.close")}
      onClose={close}
      footer={
        <>
          <Button
            variant={connected ? "primary" : "ghost"}
            className={css.inlineAction}
            onClick={close}
          >
            {t(
              connected
                ? "remotePeers.bind.done"
                : unconfirmed
                  ? "connectDevices.close"
                  : "connectDevices.cancel",
            )}
          </Button>
          {pending ? (
            <Button
              variant="primary"
              className={css.inlineAction}
              onClick={() => {
                if (Date.now() < pending.expiresAt) {
                  window.open(pending.verificationUriComplete, "_blank", "noopener,noreferrer");
                }
              }}
            >
              {t("accountSync.openBrowser")}
            </Button>
          ) : !connected ? (
            <Button
              variant="primary"
              className={css.inlineAction}
              disabled={starting}
              aria-busy={starting}
              onClick={() => {
                setResult(null);
                setAttempt(new AbortController());
              }}
            >
              {starting && <StateDot state="ongoing" size={14} inheritColor />}
              {t(
                starting
                  ? "remotePeers.bind.starting"
                  : result
                    ? "remotePeers.retry"
                    : "remotePeers.bind.confirm",
              )}
            </Button>
          ) : null}
        </>
      }
    >
      {pending && (
        <div className={accountCss.codeBox} role="status">
          <div className={accountCss.codeMeta}>
            <span className={accountCss.pendingTitleRow}>
              <StateDot state="ongoing" size={12} />
              <span className={accountCss.codeLabel}>{t("accountSync.userCodeLabel")}</span>
            </span>
            <code className={accountCss.codeValue}>{pending.userCode}</code>
          </div>
        </div>
      )}
      {result?.state === "error" && (
        <p className={unconfirmed ? css.description : css.error} role="alert">
          {t(errors[result.code])}
        </p>
      )}
      {result?.state === "cancelled" && <p role="status">{t("remotePeers.bind.cancelled")}</p>}
    </Modal>
  );
}
