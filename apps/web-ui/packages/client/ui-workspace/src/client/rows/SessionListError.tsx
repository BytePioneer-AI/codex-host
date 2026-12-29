import clsx from "clsx";
import { DangerCircleIcon, RefreshIcon } from "@solar-icons/react/linear";
import { Button, Skeleton, UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceBrowserProps } from "../contract/slots.ts";
import css from "./WorkspaceBrowser.module.css";

const PENDING_SKELETON_WIDTHS = ["72%", "58%", "84%", "64%", "76%"] as const;

type Props = Pick<WorkspaceBrowserProps, "refreshSessions" | "loadMoreSessions" | "t"> & {
  list: Pick<SessionListState, "listError" | "listErrorPage" | "loading" | "phase">;
  placement?: "inline" | "footer";
};

const HTTP_STATUS_DETAIL_RE = /\bHTTP\s+(\d{3})\b/i;
const CLIENT_API_PREFIX_RE = /^client api:\s*[^:]+:\s*/i;

/** Show the initial 5-row skeleton only while the first pull has not failed (or while actively retrying). */
export function shouldShowPendingSessionSkeleton(
  wide: boolean,
  list: Pick<SessionListState, "phase" | "listError" | "loading">,
): boolean {
  return wide && list.phase === "pending" && (!list.listError || list.loading === true);
}

/** True when the first session/list pull failed before any catalog snapshot arrived. */
export function isInitialSessionListError(
  list: Pick<SessionListState, "phase" | "listError">,
): boolean {
  return list.phase === "pending" && Boolean(list.listError);
}

/** Condense raw transport error strings into a compact, readable subtitle for the narrow sidebar. */
export function formatSessionListErrorDetail(rawError: string): string {
  const trimmed = rawError.trim();
  const statusMatch = HTTP_STATUS_DETAIL_RE.exec(trimmed);
  if (statusMatch?.[1] !== undefined) return `HTTP ${statusMatch[1]}`;
  return trimmed.replace(CLIENT_API_PREFIX_RE, "");
}

/** Staggered placeholder rows shown while the initial session list is loading or retrying. */
export function PendingSessionSkeleton({ t }: Pick<WorkspaceBrowserProps, "t">) {
  return (
    <div
      className={css.pendingSkeleton}
      role="status"
      aria-busy="true"
      aria-label={t("sessions.loading")}
    >
      <span className={css.srOnly}>{t("sessions.loading")}</span>
      {PENDING_SKELETON_WIDTHS.map((barWidth, index) => (
        <span key={index} className={css.pendingSkeletonRow} aria-hidden="true">
          <Skeleton width={barWidth} height={11} radius="var(--dsw-radius-xs)" />
        </span>
      ))}
    </div>
  );
}

/** Retry a failed general catalog read. Workspace retries live under the Workspace. */
export function SessionListError({
  list,
  refreshSessions,
  loadMoreSessions,
  t,
  placement = "footer",
}: Props) {
  if (!list.listError) return null;
  const detail = formatSessionListErrorDetail(list.listError);
  return (
    <div
      role="alert"
      className={clsx(
        css.sessionListError,
        placement === "inline" ? css.sessionListErrorInline : css.sessionListErrorFooter,
      )}
      data-session-list-error={placement}
    >
      <div className={css.sessionListErrorHeader}>
        <span className={css.sessionListErrorIcon} aria-hidden="true">
          <UiIcon icon={DangerCircleIcon} size={15} />
        </span>
        <div className={css.sessionListErrorBody}>
          <span className={css.sessionListErrorTitle}>{t("sessions.loadFailed")}</span>
          {detail !== "" && (
            <span className={css.sessionListErrorDetail} title={list.listError}>
              {detail}
            </span>
          )}
        </div>
      </div>
      <Button
        variant="outline"
        size="sm"
        className={css.sessionListErrorAction}
        icon={<UiIcon icon={RefreshIcon} size={13} />}
        disabled={list.loading}
        onClick={() => {
          if (list.listErrorPage === "more") loadMoreSessions();
          else refreshSessions();
        }}
      >
        {t("sessions.retry")}
      </Button>
    </div>
  );
}
