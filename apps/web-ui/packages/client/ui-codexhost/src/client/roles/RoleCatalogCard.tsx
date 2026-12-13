/** Frosted collectible card for curated Role catalog entries in the Discover tab. */
import type { ReactNode } from "react";
import clsx from "clsx";
import { ROLE_LIKES_MAX_PER_ROLE } from "@codexhost/shared-contracts/roles";
import type { RoleCatalogEntry } from "@codexhost/shared-contracts";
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

export function GitHubMarkIcon({ size = 12 }: { size?: number }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}

export function isGitHubProfileUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.hostname !== "github.com") return false;
    const segments = parsed.pathname.split("/").filter(Boolean);
    return segments.length === 1;
  } catch {
    return false;
  }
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
        {entry.authorUrl ? (
          <a
            href={entry.authorUrl}
            target="_blank"
            rel="noopener noreferrer"
            className={css.authorLink}
            title={attribution}
            onClick={(event) => event.stopPropagation()}
          >
            {isGitHubProfileUrl(entry.authorUrl) && (
              <span className={css.authorIcon} aria-hidden="true">
                <GitHubMarkIcon size={12} />
              </span>
            )}
            <span className={css.authorText}>{entry.author}</span>
          </a>
        ) : (
          <span className={css.meta} title={attribution}>
            {attribution}
          </span>
        )}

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
