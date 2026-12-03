/** Frosted collectible card for curated Role catalog entries in the Discover tab. */
import type { ReactNode } from "react";
import clsx from "clsx";
import { ROLE_LIKES_MAX_PER_ROLE, type RoleCatalogEntry } from "@codexhost/shared-contracts";
import {
  IconPlusOutlineRegular,
  ROLE_ACCENT_SWATCHES,
  RoleAvatar,
  RoleBadgeGlyph,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { RoleHarnessIcon } from "./RoleHarnessIcon.tsx";
import type { RoleCatalogInstallState } from "./role-diff.ts";
import css from "./RoleCatalogCard.module.css";

export function HeartIcon({ filled, size = 13 }: { filled: boolean; size?: number }): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth={1.45}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 13.4s-4.9-3.1-5.8-6C1.6 5.4 2.7 3.2 4.8 3.2c1.3 0 2.4.7 3.2 1.8.8-1.1 1.9-1.8 3.2-1.8 2.1 0 3.2 2.2 2.6 4.2-.9 2.9-5.8 6-5.8 6Z" />
    </svg>
  );
}

export interface RoleCatalogCardProps {
  readonly entry: RoleCatalogEntry;
  readonly name: string;
  readonly description: string;
  readonly installState: RoleCatalogInstallState;
  readonly recommendedHarnessLabel?: string | undefined;
  readonly likes: number;
  readonly myLikes: number;
  readonly busy: boolean;
  readonly onPreview: () => void;
  readonly onQuickAdd: () => void;
  readonly onLike: () => void;
  readonly t: TranslateNS<"codexhostRoles">;
}

export function RoleCatalogCard({
  entry,
  name,
  description,
  installState,
  recommendedHarnessLabel,
  likes,
  myLikes,
  busy,
  onPreview,
  onQuickAdd,
  onLike,
  t,
}: RoleCatalogCardProps): ReactNode {
  const accent = ROLE_ACCENT_SWATCHES[entry.accentColor];
  const attribution = t("catalog.byAuthor", { author: entry.author });
  const liked = myLikes > 0;
  const maxed = myLikes >= ROLE_LIKES_MAX_PER_ROLE;
  const likeTooltip = maxed
    ? t("catalog.likeMaxed", {
        myLikes: String(myLikes),
        maxLikes: String(ROLE_LIKES_MAX_PER_ROLE),
      })
    : t("catalog.likeHint", {
        myLikes: String(myLikes),
        maxLikes: String(ROLE_LIKES_MAX_PER_ROLE),
      });

  return (
    <article
      className={css.card}
      style={{ ["--role-accent" as string]: accent }}
      data-role-catalog-card={entry.slug}
      data-install-state={installState}
    >
      <div className={css.chromeClip} aria-hidden="true">
        <div className={css.baseGradient} />
        <div className={css.auraWash} />
        <div className={css.dotGrid} />
        <div className={css.innerRim} />
      </div>

      <div className={css.topStrip}>
        <div className={css.topLeft}>
          {entry.official ? (
            <span className={css.officialBadge}>{t("catalog.official")}</span>
          ) : (
            <span className={css.authorBadge}>{entry.author}</span>
          )}
          {entry.recommendedHarnessId && recommendedHarnessLabel && (
            <span
              className={css.recommendedBadge}
              title={t("catalog.recommended", { harness: recommendedHarnessLabel })}
            >
              <RoleHarnessIcon harnessId={entry.recommendedHarnessId} size={11} />
              <span className={css.recommendedLabel}>{recommendedHarnessLabel}</span>
            </span>
          )}
        </div>

        {installState === "update" && (
          <span className={css.updateBadge}>{t("catalog.update")}</span>
        )}
        {installState === "installed" && (
          <span className={css.addedBadge}>{t("catalog.added")}</span>
        )}
      </div>

      <button
        type="button"
        className={css.bodyTrigger}
        aria-label={t("catalog.previewAria", { name })}
        disabled={busy}
        onClick={onPreview}
      >
        <div className={css.portraitStage}>
          <span className={css.portraitAura} aria-hidden="true" />
          <div className={css.medallion}>
            <RoleAvatar
              avatar={entry.avatar}
              size={76}
              shape="squircle"
              fallback={<RoleBadgeGlyph size={30} />}
            />
          </div>
        </div>
        <div className={css.copy}>
          <h3 className={css.name}>{name}</h3>
          <p className={css.description}>{description}</p>
        </div>
      </button>

      <footer className={css.footerBar}>
        <span className={css.meta} title={attribution}>
          {attribution}
        </span>

        <div className={css.footerActions}>
          <button
            type="button"
            className={clsx(
              css.likeButton,
              liked && css.likeButtonActive,
              maxed && css.likeButtonMaxed,
            )}
            aria-label={t("catalog.likeAria", {
              name,
              myLikes: String(myLikes),
              maxLikes: String(ROLE_LIKES_MAX_PER_ROLE),
            })}
            title={likeTooltip}
            data-role-like-button={entry.slug}
            data-my-likes={String(myLikes)}
            disabled={maxed}
            onClick={(event) => {
              event.stopPropagation();
              onLike();
            }}
          >
            <HeartIcon filled={liked} size={12.5} />
            <span className={css.likeCount}>{likes}</span>
          </button>

          {installState === "update" ? (
            <button
              type="button"
              className={clsx(css.actionButton, css.updateAction)}
              disabled={busy}
              onClick={onPreview}
            >
              <span>{t("catalog.viewUpdate")}</span>
              <span className={css.actionArrow} aria-hidden="true">
                →
              </span>
            </button>
          ) : installState === "installed" ? (
            <button
              type="button"
              className={clsx(css.actionButton, css.viewAction)}
              disabled={busy}
              onClick={onPreview}
            >
              <span>{t("catalog.view")}</span>
              <span className={css.actionArrow} aria-hidden="true">
                →
              </span>
            </button>
          ) : (
            <button
              type="button"
              className={clsx(css.actionButton, css.addAction)}
              disabled={busy}
              onClick={onQuickAdd}
            >
              <IconPlusOutlineRegular size={12} />
              <span>{busy ? t("catalog.adding") : t("catalog.add")}</span>
            </button>
          )}
        </div>
      </footer>
    </article>
  );
}
