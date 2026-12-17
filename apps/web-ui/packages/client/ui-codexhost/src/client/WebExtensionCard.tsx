/** Kettu-inspired minimalist extension card / lightweight row and non-blank fading icon. */
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import {
  IconCheckCircleFillRegular,
  IconCheckOutlineRegular,
  IconDownloadOutlineRegular,
  IconInfoOutlineRegular,
  IconWarningTriangleOutlineRegular,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  EXTENSION_LIKES_MAX_PER_EXTENSION,
  type DesktopExtensionCategory,
  type DesktopExtensionTrustTier,
} from "@codexhost/shared-contracts";
import {
  categoryLabelForLocale,
  formatExtensionCount,
  formatPositiveExtensionCount,
  parseSafeIconUrl,
  type ExtensionLocale,
  type ExtensionPlatformBadge,
  type Translate,
} from "./web-extensions-helpers.ts";
import css from "./WebExtensionsSection.module.css";

function CategoryGlyph({
  category,
  size,
  strokeWidth = 1.9,
}: {
  category: DesktopExtensionCategory;
  size: number;
  strokeWidth?: number;
}): ReactNode {
  const shared = {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true as const,
  };
  switch (category) {
    case "appearance":
      return (
        <svg {...shared}>
          <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z" />
          <path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z" />
        </svg>
      );
    case "interface":
      return (
        <svg {...shared}>
          <rect x="3.5" y="4.5" width="17" height="15" rx="3" />
          <line x1="9.5" y1="4.5" x2="9.5" y2="19.5" />
        </svg>
      );
    case "workflow":
      return (
        <svg {...shared}>
          <circle cx="6.5" cy="7" r="2.5" />
          <circle cx="17.5" cy="7" r="2.5" />
          <circle cx="17.5" cy="17" r="2.5" />
          <path d="M9 7h6" />
          <path d="M6.5 9.5V13a4 4 0 0 0 4 4H15" />
        </svg>
      );
    case "analytics":
      return (
        <svg {...shared}>
          <line x1="6.5" y1="18.5" x2="6.5" y2="13" />
          <line x1="12" y1="18.5" x2="12" y2="6.5" />
          <line x1="17.5" y1="18.5" x2="17.5" y2="10.5" />
          <line x1="4" y1="18.5" x2="20" y2="18.5" />
        </svg>
      );
    case "integrations":
      return (
        <svg {...shared}>
          <path d="M10 14a4.2 4.2 0 0 0 6 0l2.5-2.5a4.2 4.2 0 0 0-6-6L11 7" />
          <path d="M14 10a4.2 4.2 0 0 0-6 0L5.5 12.5a4.2 4.2 0 0 0 6 6L13 17" />
        </svg>
      );
    default:
      return (
        <svg {...shared}>
          <path d="M12 3.5l7.5 4.25v8.5L12 20.5l-7.5-4.25v-8.5L12 3.5z" />
          <path d="M12 12l7.5-4.25" />
          <path d="M12 12v8.5" />
          <path d="M12 12L4.5 7.75" />
        </svg>
      );
  }
}

export function ExtensionIcon({
  src,
  loadSrc,
  loadSrcKey,
  categories,
  size,
}: {
  src?: string | undefined;
  loadSrc?: (() => Promise<string | null>) | undefined;
  loadSrcKey?: string | undefined;
  categories?: readonly DesktopExtensionCategory[] | undefined;
  size: "card" | "detail" | "sidebar";
}): ReactNode {
  const [asyncUrl, setAsyncUrl] = useState<{ readonly key: string; readonly url: string } | null>(
    null,
  );
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const loadSrcRef = useRef(loadSrc);
  loadSrcRef.current = loadSrc;
  const safeSyncUrl = parseSafeIconUrl(src);
  const resolvedAsyncUrl =
    !safeSyncUrl && loadSrcKey && asyncUrl?.key === loadSrcKey ? asyncUrl.url : null;
  const safeUrl = safeSyncUrl ?? resolvedAsyncUrl;
  const category = categories?.[0] ?? "tools";
  const glyphSize = size === "detail" ? 26 : size === "sidebar" ? 13 : 22;

  useEffect(() => {
    if (safeSyncUrl || !loadSrcKey || !loadSrcRef.current) return;
    let cancelled = false;
    void loadSrcRef.current().then(
      (result) => {
        if (cancelled) return;
        const safe = parseSafeIconUrl(result);
        if (safe) setAsyncUrl({ key: loadSrcKey, url: safe });
      },
      () => {
        // Keep category glyph fallback when icon loading fails.
      },
    );
    return () => {
      cancelled = true;
    };
  }, [safeSyncUrl, loadSrcKey]);

  useEffect(() => {
    if (!safeUrl || safeUrl === failedSrc || safeUrl === loadedSrc) return;
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0) {
      setLoadedSrc(safeUrl);
    }
  }, [safeUrl, failedSrc, loadedSrc]);

  const shouldTryImage = safeUrl !== null && safeUrl !== failedSrc;
  const isImageLoaded = shouldTryImage && loadedSrc === safeUrl;

  const sizeClass =
    size === "detail" ? css.iconDetail : size === "sidebar" ? css.iconSidebar : css.iconCard;

  return (
    <span
      className={`${css.icon} ${sizeClass}`}
      data-icon-kind={isImageLoaded ? "image" : "fallback"}
      data-icon-loaded={isImageLoaded ? "true" : undefined}
      data-icon-category={size === "sidebar" ? undefined : category}
      aria-hidden="true"
    >
      <span className={css.iconFallback} data-hidden={isImageLoaded ? "true" : undefined}>
        <CategoryGlyph category={category} size={glyphSize} />
      </span>
      {shouldTryImage && (
        <img
          ref={imgRef}
          src={safeUrl}
          alt=""
          loading="lazy"
          decoding="async"
          className={css.iconImg}
          data-extension-icon
          data-loaded={isImageLoaded ? "true" : undefined}
          onLoad={() => setLoadedSrc(safeUrl)}
          onError={() => setFailedSrc(safeUrl)}
        />
      )}
    </span>
  );
}

export function ExtensionHeartIcon({
  filled,
  size = 11.5,
}: {
  readonly filled: boolean;
  readonly size?: number;
}): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 13.4s-4.9-3.1-5.8-6C1.6 5.4 2.7 3.2 4.8 3.2c1.3 0 2.4.7 3.2 1.8.8-1.1 1.9-1.8 3.2-1.8 2.1 0 3.2 2.2 2.6 4.2-.9 2.9-5.8 6-5.8 6Z" />
    </svg>
  );
}

export function WebExtensionPlatformBadge({
  badge,
  incompatible = false,
}: {
  badge: ExtensionPlatformBadge;
  incompatible?: boolean | undefined;
}) {
  return (
    <span
      className={css.capBadge}
      data-platform={badge.kind}
      data-incompatible={incompatible ? "true" : undefined}
    >
      {badge.label}
    </span>
  );
}

export interface WebExtensionCardProps {
  readonly cardKey: string;
  readonly extensionId: string;
  readonly cardKind: "installed" | "market";
  readonly layout?: "featured" | "row" | undefined;
  readonly displayName: string;
  readonly description?: string | null | undefined;
  readonly iconUrl?: string | undefined;
  readonly loadIcon?: (() => Promise<string | null>) | undefined;
  readonly loadIconKey?: string | undefined;
  readonly author?: string | undefined;
  readonly version?: string | undefined;
  readonly downloads?: number | undefined;
  readonly likes?: number | undefined;
  readonly myLikes?: number | undefined;
  readonly onLike?: (() => void) | undefined;
  readonly trustTier?: DesktopExtensionTrustTier | undefined;
  readonly categories?: readonly DesktopExtensionCategory[] | undefined;
  /** Only shown when the extension is incompatible with the current host (e.g. Desktop-only in Web). */
  readonly incompatiblePlatformLabel?: string | undefined;
  readonly incompatiblePlatformTarget?: "desktop" | "web" | undefined;
  readonly installState?: "available" | "installed" | "installed-disabled" | "update" | undefined;
  readonly statusDot?:
    | { readonly tone: "info" | "warning" | "danger" | "neutral"; readonly label: string }
    | undefined;
  readonly stateBadge?: { readonly tone: "neutral"; readonly label: string } | undefined;
  readonly update?:
    { readonly version: string; readonly label: string; readonly action?: ReactNode } | undefined;
  readonly attention?: { readonly tone: "warning" | "danger"; readonly text: string } | undefined;
  readonly deprecated?: boolean | undefined;
  readonly deprecationBadge?:
    { readonly kind: "core" | "extension" | "retired"; readonly label: string } | undefined;
  readonly deprecationReason?: string | null | undefined;
  readonly deprecationAction?:
    { readonly label: string; readonly onSelect: () => void } | undefined;
  readonly deprecationNotice?:
    | {
        readonly text: string;
        readonly actionLabel?: string | undefined;
        readonly onAction?: (() => void) | undefined;
      }
    | undefined;
  readonly secondaryAction?: ReactNode;
  readonly actionControl: ReactNode;
  readonly busy?: boolean | undefined;
  readonly contentLocale: ExtensionLocale;
  readonly onOpenDetails: () => void;
  readonly t: Translate;
}

export function WebExtensionCard({
  cardKey,
  extensionId,
  cardKind,
  layout = "row",
  displayName,
  description,
  iconUrl,
  loadIcon,
  loadIconKey,
  author,
  version,
  downloads,
  likes,
  myLikes = 0,
  onLike,
  trustTier,
  categories,
  incompatiblePlatformLabel,
  incompatiblePlatformTarget = "desktop",
  installState,
  statusDot,
  stateBadge,
  update,
  attention,
  deprecated = false,
  deprecationBadge,
  deprecationReason,
  deprecationAction,
  deprecationNotice,
  secondaryAction,
  actionControl,
  busy = false,
  contentLocale,
  onOpenDetails,
  t,
}: WebExtensionCardProps): ReactNode {
  const trimmedAuthor = author?.trim() || undefined;
  const formattedVersion = version?.trim()
    ? version.trim().startsWith("v")
      ? version.trim()
      : `v${version.trim()}`
    : undefined;
  const formattedUpdateVersion = update?.version.trim()
    ? update.version.trim().startsWith("v")
      ? update.version.trim()
      : `v${update.version.trim()}`
    : undefined;
  const primaryCategoryKey: DesktopExtensionCategory = categories?.[0] ?? "tools";
  const primaryCategory =
    categories && categories.length > 0
      ? categoryLabelForLocale(categories[0]!, contentLocale)
      : undefined;
  const formattedDownloads = formatPositiveExtensionCount(downloads);
  const trimmedDescription = description?.trim() ?? "";
  const normalizedLikes =
    typeof likes === "number" && Number.isFinite(likes) && likes >= 0 ? Math.floor(likes) : 0;
  const showLikePill = onLike !== undefined || normalizedLikes > 0;
  const formattedLikes = formatExtensionCount(normalizedLikes);
  const liked = myLikes > 0;
  const maxed = myLikes >= EXTENSION_LIKES_MAX_PER_EXTENSION;
  const [likePopSeq, setLikePopSeq] = useState(0);
  const [likeFloatVisible, setLikeFloatVisible] = useState(false);
  const prevMyLikesRef = useRef(myLikes);
  useEffect(() => {
    if (myLikes > prevMyLikesRef.current) {
      setLikePopSeq((seq) => seq + 1);
      setLikeFloatVisible(true);
    } else if (myLikes < prevMyLikesRef.current) {
      setLikeFloatVisible(false);
    }
    prevMyLikesRef.current = myLikes;
  }, [myLikes]);

  useEffect(() => {
    if (!likeFloatVisible) return;
    const timer = window.setTimeout(() => setLikeFloatVisible(false), 950);
    return () => window.clearTimeout(timer);
  }, [likeFloatVisible, likePopSeq]);

  const metaParts: string[] = [];
  if (primaryCategory) metaParts.push(primaryCategory);
  if (trimmedAuthor) metaParts.push(trimmedAuthor);
  const versionSummary =
    formattedVersion && formattedUpdateVersion
      ? `${formattedVersion} → ${formattedUpdateVersion}`
      : (formattedVersion ?? (formattedUpdateVersion ? update?.label : undefined));
  const downloadsLabel = formattedDownloads
    ? t("extensions.installsCount", { count: formattedDownloads })
    : undefined;
  const metaTitle = [
    ...metaParts,
    ...(versionSummary ? [versionSummary] : []),
    ...(downloadsLabel ? [downloadsLabel] : []),
  ].join(" · ");

  const stopBubble = (event: MouseEvent | KeyboardEvent) => {
    event.stopPropagation();
  };

  const titleNode = (
    <div className={css.cardTitleGroup}>
      <h3 className={css.cardTitle} title={displayName}>
        {displayName}
      </h3>
      {trustTier === "official" && (
        <span
          className={css.verifiedIcon}
          role="img"
          aria-label={t("extensions.trust.official")}
          title={t("extensions.trust.official")}
        >
          <IconCheckCircleFillRegular size={13} />
        </span>
      )}
      {statusDot !== undefined && (
        <span
          className={css.statusDot}
          data-tone={statusDot.tone}
          role="img"
          aria-label={statusDot.label}
          title={statusDot.label}
        />
      )}
      {stateBadge !== undefined && (
        <span className={css.stateBadge} data-tone={stateBadge.tone}>
          {stateBadge.label}
        </span>
      )}
      {deprecationBadge !== undefined && (
        <span className={css.deprecationBadge} data-deprecation-kind={deprecationBadge.kind}>
          {deprecationBadge.label}
        </span>
      )}
      {incompatiblePlatformLabel && (
        <span
          className={css.compatHint}
          data-platform={incompatiblePlatformTarget}
          data-incompatible="true"
        >
          {incompatiblePlatformLabel}
        </span>
      )}
    </div>
  );

  const versionNode = versionSummary !== undefined && (
    <span
      className={`${css.metaSegment} ${formattedUpdateVersion ? css.metaVersionUpgrade : ""}`}
      title={update?.label ?? versionSummary}
      aria-label={update?.label ?? versionSummary}
    >
      {formattedVersion && <span>{formattedVersion}</span>}
      {formattedUpdateVersion && (
        <span className={css.metaUpdateTarget}>
          <span className={css.metaUpdateArrow} aria-hidden="true">
            →
          </span>
          <span>{formattedUpdateVersion}</span>
        </span>
      )}
    </span>
  );

  const downloadsNode = formattedDownloads !== null && (
    <span
      className={`${css.metaSegment} ${css.metaDownloads}`}
      aria-label={downloadsLabel}
      title={downloadsLabel}
    >
      <IconDownloadOutlineRegular size={11} aria-hidden="true" />
      <span>{formattedDownloads}</span>
    </span>
  );

  const likeTooltip = onLike
    ? maxed
      ? t("extensions.likeMaxed", {
          myLikes: String(myLikes),
          maxLikes: String(EXTENSION_LIKES_MAX_PER_EXTENSION),
        })
      : t("extensions.likeHint", {
          myLikes: String(myLikes),
          maxLikes: String(EXTENSION_LIKES_MAX_PER_EXTENSION),
        })
    : t("extensions.likeCountLabel", { count: formattedLikes });

  const likeNode = showLikePill ? (
    onLike ? (
      <span className={`${css.metaSegment} ${css.metaLikeSegment}`}>
        <span className={css.likeAnchor}>
          <button
            type="button"
            className={`${css.likeInlineBtn} ${liked ? css.likeInlineBtnActive : ""} ${maxed ? css.likeInlineBtnMaxed : ""}`}
            aria-label={t("extensions.likeAria", {
              name: displayName,
              myLikes: String(myLikes),
              maxLikes: String(EXTENSION_LIKES_MAX_PER_EXTENSION),
            })}
            aria-disabled={maxed ? "true" : undefined}
            title={likeTooltip}
            data-extension-like-button={extensionId}
            data-liked={liked ? "true" : undefined}
            data-like-maxed={maxed ? "true" : undefined}
            data-my-likes={String(myLikes)}
            onClick={(event) => {
              event.stopPropagation();
              if (!maxed) onLike();
            }}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (maxed && (event.key === "Enter" || event.key === " ")) {
                event.preventDefault();
              }
            }}
          >
            <span
              key={likePopSeq}
              className={likePopSeq > 0 ? `${css.likeHeart} ${css.likeHeartPop}` : css.likeHeart}
            >
              <ExtensionHeartIcon filled={liked} size={11.5} />
            </span>
            <span className={css.likeCount}>{formattedLikes}</span>
          </button>
          {likeFloatVisible && myLikes > 0 && (
            <span
              key={likePopSeq}
              className={css.likeFloatBadge}
              aria-hidden="true"
              data-extension-like-float={extensionId}
            >
              {myLikes}/{EXTENSION_LIKES_MAX_PER_EXTENSION}
            </span>
          )}
        </span>
      </span>
    ) : (
      <span
        className={`${css.metaSegment} ${css.metaLikeStatic}`}
        aria-label={likeTooltip}
        title={likeTooltip}
        data-extension-like-count={extensionId}
      >
        <span className={css.likeHeart}>
          <ExtensionHeartIcon filled={false} size={11.5} />
        </span>
        <span className={css.likeCount}>{formattedLikes}</span>
      </span>
    )
  ) : null;

  const categorySegment = primaryCategory !== undefined && (
    <span className={`${css.metaSegment} ${css.metaCategory}`}>
      <span className={css.metaCategoryIcon} aria-hidden="true">
        <CategoryGlyph category={primaryCategoryKey} size={12} strokeWidth={1.8} />
      </span>
      <span>{primaryCategory}</span>
    </span>
  );

  const metaLine = (primaryCategory !== undefined ||
    trimmedAuthor !== undefined ||
    versionSummary !== undefined ||
    formattedDownloads !== null ||
    likeNode !== null) && (
    <div className={css.metaLine} title={metaTitle}>
      {categorySegment}
      {trimmedAuthor && <span className={css.metaSegment}>{trimmedAuthor}</span>}
      {versionNode}
      {downloadsNode}
      {likeNode}
    </div>
  );

  const featuredMetaLine = (primaryCategory !== undefined ||
    trimmedAuthor !== undefined ||
    formattedUpdateVersion !== undefined ||
    formattedDownloads !== null ||
    likeNode !== null) && (
    <div className={css.metaLine} title={metaTitle}>
      {categorySegment}
      {formattedUpdateVersion ? (
        versionNode
      ) : trimmedAuthor ? (
        <span className={css.metaSegment}>{trimmedAuthor}</span>
      ) : (
        versionNode
      )}
      {downloadsNode}
      {likeNode}
    </div>
  );

  const actionNode = (
    <div className={css.cardAction} onClick={stopBubble} onKeyDown={stopBubble}>
      {update?.action}
      {secondaryAction}
      {actionControl}
    </div>
  );

  return (
    <article
      className={layout === "featured" ? css.featuredCard : css.rowCard}
      data-web-extension={cardKey}
      data-extension-id={extensionId}
      data-card-kind={cardKind}
      data-layout={layout}
      data-install-state={installState}
      data-deprecated={deprecated ? "true" : undefined}
      data-busy={busy ? "true" : undefined}
      data-update-available={update ? "true" : undefined}
      tabIndex={0}
      role="button"
      aria-haspopup="dialog"
      aria-label={t("extensions.openDetailsLabel", { name: displayName })}
      aria-description={incompatiblePlatformLabel}
      onClick={onOpenDetails}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpenDetails();
        }
      }}
    >
      {layout === "featured" ? (
        <>
          <div className={css.featuredTop}>
            <ExtensionIcon
              src={iconUrl}
              loadSrc={loadIcon}
              loadSrcKey={loadIconKey}
              categories={categories}
              size="card"
            />
            {actionNode}
          </div>
          <div className={css.featuredBody}>
            {titleNode}
            {featuredMetaLine}
            {trimmedDescription !== "" && (
              <p className={css.featuredDescription} title={trimmedDescription}>
                {trimmedDescription}
              </p>
            )}
          </div>
        </>
      ) : (
        <>
          <div className={css.rowIconWrap}>
            <ExtensionIcon
              src={iconUrl}
              loadSrc={loadIcon}
              loadSrcKey={loadIconKey}
              categories={categories}
              size="card"
            />
          </div>
          <div className={css.rowMain}>
            <div className={css.rowTop}>
              {titleNode}
              {actionNode}
            </div>
            {metaLine}
            {trimmedDescription !== "" && (
              <p className={css.rowDescription} title={trimmedDescription}>
                {trimmedDescription}
              </p>
            )}
            {(deprecationReason || deprecationAction) && (
              <div className={css.cardDeprecationReason}>
                {deprecationReason && <span>{deprecationReason}</span>}
                {deprecationAction && (
                  <button
                    type="button"
                    className={css.inlineReplacementLink}
                    data-action="open-replacement"
                    onClick={(event) => {
                      event.stopPropagation();
                      deprecationAction.onSelect();
                    }}
                    onKeyDown={(event) => event.stopPropagation()}
                  >
                    <span>{deprecationAction.label}</span>
                    <span aria-hidden="true">→</span>
                  </button>
                )}
              </div>
            )}
            {deprecationNotice !== undefined && (
              <div className={css.cardDeprecationNotice} role="note">
                <IconInfoOutlineRegular size={13} className={css.cardDeprecationNoticeIcon} />
                <div className={css.cardDeprecationNoticeBody}>
                  <span>{deprecationNotice.text}</span>
                  {deprecationNotice.actionLabel && deprecationNotice.onAction && (
                    <button
                      type="button"
                      className={css.inlineReplacementLink}
                      data-action="open-replacement"
                      onClick={(event) => {
                        event.stopPropagation();
                        deprecationNotice.onAction!();
                      }}
                      onKeyDown={(event) => event.stopPropagation()}
                    >
                      <span>{deprecationNotice.actionLabel}</span>
                      <span aria-hidden="true">→</span>
                    </button>
                  )}
                </div>
              </div>
            )}
            {attention !== undefined && (
              <div className={css.cardAttention} data-tone={attention.tone} role="alert">
                <IconWarningTriangleOutlineRegular size={13} className={css.cardAttentionIcon} />
                <span>{attention.text}</span>
              </div>
            )}
          </div>
        </>
      )}
    </article>
  );
}

/** Small check icon helper for the "Installed" button on Marketplace items. */
export function InstalledCheckIcon(): ReactNode {
  return <IconCheckOutlineRegular size={13} />;
}
