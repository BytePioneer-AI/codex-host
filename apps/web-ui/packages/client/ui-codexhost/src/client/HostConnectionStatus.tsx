import { useState, useSyncExternalStore } from "react";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { ConnectionHandle } from "@deepseek-ai/dsh-client-connection/client";
import {
  WEB_INITIAL_HISTORY_PROJECTION,
  isAcceptedInitialHistory,
} from "@codexhost/shared-contracts/constants";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {} from "@deepseek-ai/dsh-client-ui-chat/client";
import type { HostObservable, PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import { Toast, useSustainedRecovery } from "@deepseek-ai/dsh-client-ui-primitives";
import css from "./HostConnectionStatus.module.css";
import { computerOffline } from "./auth-watch.ts";

export type HostConnectionNotice =
  | {
      readonly kind: "connection";
      readonly state: "offline" | "computer" | "checking" | "reconnecting" | "host";
      readonly nativeReconnecting: boolean;
    }
  | {
      readonly kind: "history";
      readonly code: string;
      readonly message: string;
      readonly unsupported: boolean;
    }
  | {
      readonly kind: "error";
      readonly code?: string | undefined;
      readonly detail?: string | undefined;
      readonly unsupported: boolean;
    };

export interface ResolveHostConnectionNoticeInput {
  readonly carrier: "connected" | "connecting" | "disconnected" | undefined;
  readonly computer: boolean;
  readonly noticeRecovery: boolean;
  readonly host?: "connected" | "reconnecting" | undefined;
  readonly openState?: string | undefined;
  readonly openError?: { readonly code?: string; readonly message?: string } | null | undefined;
  readonly historyError?: { readonly code: string; readonly message: string } | null | undefined;
  readonly retryError?: string | undefined;
}

/**
 * Resolve at most one header notice by root-cause priority:
 * transport/host reconnection supersedes downstream history/open errors so the header
 * never stacks two redundant banners for the same disconnect.
 */
export function resolveHostConnectionNotice({
  carrier,
  computer,
  noticeRecovery,
  host,
  openState,
  openError,
  historyError,
  retryError,
}: ResolveHostConnectionNoticeInput): HostConnectionNotice | undefined {
  const nativeReconnecting = host === "reconnecting";
  if (carrier === "disconnected") {
    return { kind: "connection", state: "offline", nativeReconnecting };
  }
  if (carrier === undefined || carrier === "connecting") {
    if (computer) return { kind: "connection", state: "computer", nativeReconnecting };
    if (noticeRecovery) {
      return {
        kind: "connection",
        state: carrier === undefined ? "checking" : "reconnecting",
        nativeReconnecting,
      };
    }
    return undefined;
  }
  if (nativeReconnecting) {
    return { kind: "connection", state: "host", nativeReconnecting: true };
  }
  if (historyError) {
    return {
      kind: "history",
      code: historyError.code,
      message: retryError ?? historyError.message,
      unsupported: historyError.code === "remote/unsupported",
    };
  }
  if (openState === "error") {
    return {
      kind: "error",
      code: openError?.code,
      detail: retryError ?? openError?.message,
      unsupported: openError?.code === "remote/unsupported",
    };
  }
  return undefined;
}

export interface ResolveHostConnectionToastInput {
  readonly nativeInteractionError?: string | null | undefined;
  readonly nativeConnection?:
    | { readonly state: "connected" | "reconnecting"; readonly message?: string | undefined }
    | null
    | undefined;
  readonly notice?: HostConnectionNotice | undefined;
}

/**
 * Resolve the transient toast message for a session.
 * Explicit user-initiated interaction errors always surface as a toast; passive
 * `nativeConnection.message` text is suppressed whenever the host is reconnecting
 * or a connection notice banner is already shown.
 */
export function resolveHostConnectionToast({
  nativeInteractionError,
  nativeConnection,
  notice,
}: ResolveHostConnectionToastInput): string | undefined {
  if (nativeInteractionError) return nativeInteractionError;
  if (!nativeConnection?.message) return undefined;
  if (nativeConnection.state === "reconnecting" || notice?.kind === "connection") {
    return undefined;
  }
  return nativeConnection.message;
}

export function HostConnectionStatus({
  sessionId,
  useSession,
  useProjection,
  list,
  connection,
  retryHistory,
  t,
}: PropsRuntime<"conversation.header.notice"> & {
  list: HostObservable<SessionListState>;
  connection: Pick<ConnectionHandle, "state" | "reconnect">;
  retryHistory: (id: SessionId) => Promise<void>;
} & PropsLocale<"codexhostImport">) {
  const carrier = useSyncExternalStore(connection.state.subscribe, connection.state.getSnapshot);
  const computer = useSyncExternalStore(computerOffline.subscribe, computerOffline.getSnapshot);
  const nativeConnection = useSyncExternalStore(
    (fn) => list.subscribe(fn),
    () =>
      sessionId === undefined
        ? undefined
        : list.getSnapshot().byId[sessionId]?.projectionValues?.nativeConnection,
  );
  const host = nativeConnection?.state;
  const nativeInteractionError = useSyncExternalStore(
    (fn) => list.subscribe(fn),
    () =>
      sessionId === undefined
        ? undefined
        : list.getSnapshot().byId[sessionId]?.projectionValues?.nativeInteractionError,
  );
  const historyError = useSyncExternalStore(
    (fn) => list.subscribe(fn),
    () =>
      sessionId === undefined
        ? undefined
        : list.getSnapshot().byId[sessionId]?.projectionValues?.remoteHistoryError,
  );
  const openState = useSession((session) => session.openState);
  const openError = useSession((session) => session.openError);
  const initialHistory = useProjection(WEB_INITIAL_HISTORY_PROJECTION);
  const awaitingHistory = isAcceptedInitialHistory(openError?.code, initialHistory);
  const [retry, setRetry] = useState<{ id: SessionId; busy: boolean; error?: string }>();
  const retrying = retry?.id === sessionId && !!retry?.busy;
  const retryError = retry?.id === sessionId ? retry?.error : undefined;
  const retryRead = () => {
    if (sessionId === undefined || retrying) return;
    const id = sessionId;
    setRetry({ id, busy: true });
    void retryHistory(id).then(
      () => setRetry((current) => (current?.id === id ? { id, busy: false } : current)),
      (failure: unknown) =>
        setRetry((current) =>
          current?.id === id
            ? {
                id,
                busy: false,
                error: failure instanceof Error ? failure.message : String(failure),
              }
            : current,
        ),
    );
  };
  const [dismissed, setDismissed] = useState("");
  const recovering = carrier === undefined || carrier === "connecting";
  const noticeRecovery = useSustainedRecovery(recovering);
  const notice = resolveHostConnectionNotice({
    carrier,
    computer,
    noticeRecovery,
    host,
    openState: awaitingHistory ? undefined : openState,
    openError,
    historyError,
    retryError,
  });
  const error = resolveHostConnectionToast({
    nativeInteractionError,
    nativeConnection,
    notice,
  });
  const key = `${sessionId}:${error ?? ""}`;
  const lastSyncedAt = useSession((session) =>
    notice === undefined || notice.kind === "history" ? undefined : session.lastSyncedAt,
  );
  return (
    <>
      {notice?.kind === "connection" ? (
        <div
          className={css.status}
          role="status"
          data-web-connection={notice.state}
          data-native-connection={notice.nativeReconnecting ? "reconnecting" : undefined}
        >
          <div className={css.copy}>
            <span>{t(`connection.${notice.state}`)}</span>
            {lastSyncedAt !== undefined ? (
              <span className={css.detail}>
                {t("connection.lastSynced", {
                  time: new Date(lastSyncedAt).toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                  }),
                })}
              </span>
            ) : null}
          </div>
          <button type="button" className={css.retry} onClick={() => connection.reconnect()}>
            {t("connection.retry")}
          </button>
        </div>
      ) : notice?.kind === "history" ? (
        <div className={css.status} role="alert" data-remote-history-error={notice.code}>
          <div className={css.copy}>
            <span>
              {t(notice.unsupported ? "connection.unsupportedHistory" : "connection.historyStale")}
            </span>
            <span className={css.detail}>{notice.message}</span>
          </div>
          <button type="button" className={css.retry} disabled={retrying} onClick={retryRead}>
            {t(retrying ? "connection.retryingHistory" : "connection.retryHistory")}
          </button>
        </div>
      ) : notice?.kind === "error" ? (
        <div
          className={css.status}
          role="alert"
          data-web-connection="error"
          data-remote-history-error={notice.code}
        >
          <div className={css.copy}>
            <span>
              {t(notice.unsupported ? "connection.unsupportedHistory" : "connection.error")}
            </span>
            {notice.detail ? <span className={css.detail}>{notice.detail}</span> : null}
            {lastSyncedAt !== undefined ? (
              <span className={css.detail}>
                {t("connection.lastSynced", {
                  time: new Date(lastSyncedAt).toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                  }),
                })}
              </span>
            ) : null}
          </div>
          <button type="button" className={css.retry} disabled={retrying} onClick={retryRead}>
            {t(retrying ? "connection.retryingHistory" : "connection.retry")}
          </button>
        </div>
      ) : null}
      {error && dismissed !== key ? (
        <Toast key={key} text={error} holdMs={8000} onDone={() => setDismissed(key)} />
      ) : null}
    </>
  );
}
