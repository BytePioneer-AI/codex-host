/** Compact active-filter banner rendered above the Group Chat timeline. */
import { memo, type ReactNode } from "react";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import css from "./GroupChatPage.module.css";

export function FilterFunnelIcon({
  size = 13,
  className,
}: {
  readonly size?: number;
  readonly className?: string | undefined;
}): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <path
        d="M2.25 3.5h11.5l-4.4 5.15v3.6l-2.7 1.25V8.65L2.25 3.5Z"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export interface GroupFilterBannerProps {
  readonly selectedNames: string;
  readonly matchedCount: number;
  readonly hasMore: boolean;
  readonly loadingOlder: boolean;
  readonly onLoadEarlier: () => void;
  readonly onClear: () => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

export const GroupFilterBanner = memo(function GroupFilterBanner({
  selectedNames,
  matchedCount,
  hasMore,
  loadingOlder,
  onLoadEarlier,
  onClear,
  t,
}: GroupFilterBannerProps): ReactNode {
  return (
    <div
      className={css.filterBanner}
      role="region"
      aria-label={t("filter.bannerAria")}
      data-group-filter-banner=""
    >
      <div className={css.filterBannerInner}>
        <div className={css.filterBannerInfo}>
          <FilterFunnelIcon size={13} className={css.filterBannerIcon} />
          <span className={css.filterBannerNames} title={selectedNames}>
            {t("filter.showing", { names: selectedNames })}
          </span>
          <span className={css.filterBannerCount} data-group-filter-match-count="">
            {t("filter.loadedCount", { count: String(matchedCount) })}
          </span>
        </div>
        <div className={css.filterBannerActions}>
          {hasMore && (
            <button
              type="button"
              className={css.filterBannerAction}
              disabled={loadingOlder}
              data-group-filter-load-earlier=""
              onClick={onLoadEarlier}
            >
              {loadingOlder ? t("timeline.loadingEarlier") : t("filter.loadEarlier")}
            </button>
          )}
          <button
            type="button"
            className={css.filterBannerClear}
            data-group-filter-clear=""
            onClick={onClear}
          >
            {t("filter.clear")}
          </button>
        </div>
      </div>
    </div>
  );
});
