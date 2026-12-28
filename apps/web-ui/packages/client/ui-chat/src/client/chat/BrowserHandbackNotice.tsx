/** Compact system event card rendered for `[codexhost browser handback]` wake-up notices. */
import type { ReactNode } from "react";
import { Globe02Icon } from "@hugeicons/core-free-icons";
import type { BrowserHandbackNotice as ParsedBrowserHandbackNotice } from "@codexhost/shared-contracts/constants";
import { UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ChatViewSlotProps } from "../contract/slots.ts";
import css from "./BrowserHandbackNotice.module.css";

function displayHostForUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.host || trimmed;
  } catch {
    return trimmed;
  }
}

export function BrowserHandbackNotice({
  notice,
  t,
}: {
  readonly notice: ParsedBrowserHandbackNotice;
  readonly t: ChatViewSlotProps["t"];
}): ReactNode {
  const host = displayHostForUrl(notice.url);
  const reason = notice.reason?.trim();

  return (
    <div
      className={css.card}
      data-browser-handback-notice=""
      data-browser-tab-key={notice.tabKey}
      role="status"
    >
      <span className={css.iconWrap} aria-hidden="true">
        <UiIcon icon={Globe02Icon} size={14} strokeWidth={1.65} />
      </span>
      <span className={css.body}>
        <span className={css.titleRow}>
          <span className={css.label}>{t("message.browserHandback.label")}</span>
          {host !== undefined && (
            <>
              <span className={css.dot} aria-hidden="true">
                ·
              </span>
              <span className={css.host} title={notice.url}>
                {host}
              </span>
            </>
          )}
        </span>
        {reason !== undefined && reason.length > 0 && (
          <span className={css.reason} title={reason}>
            {reason}
          </span>
        )}
      </span>
    </div>
  );
}
