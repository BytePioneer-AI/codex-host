/** Minimalist extension card and non-blank fading icon. */
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { HeartIcon } from "@solar-icons/react/dynamic/heart";
import {
  BoxIcon,
  ChartIcon,
  GitForkIcon,
  LinkIcon,
  PanelLeftCloseIcon,
  SparklesIcon,
} from "@solar-icons/react/linear";
import {
  IconCheckCircleFillRegular,
  IconCheckOutlineRegular,
  IconDownloadOutlineRegular,
  IconWarningTriangleOutlineRegular,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  EXTENSION_LIKES_MAX_PER_EXTENSION,
  type DesktopExtensionCategory,
  type DesktopExtensionTrustTier,
} from "@codexhost/shared-contracts";
import {
  acquireCatalogIconSlot,
  isIconAtHand,
  isRemoteCatalogIconUrl,
  keepLoadedIcon,
  observeElementNearViewport,
} from "./extension-icon-loader.ts";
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
  strokeWidth,
}: {
  category: DesktopExtensionCategory;
  size: number;
  strokeWidth?: number;
}): ReactNode {
  const shared = strokeWidth === undefined ? { size } : { size, strokeWidth };
  switch (category) {
    case "appearance":
      return <UiIcon icon={SparklesIcon} {...shared} />;
    case "interface":
      return <UiIcon icon={PanelLeftCloseIcon} {...shared} />;
    case "workflow":
      return <UiIcon icon={GitForkIcon} {...shared} />;
    case "analytics":
      return <UiIcon icon={ChartIcon} {...shared} />;
    case "integrations":
      return <UiIcon icon={LinkIcon} {...shared} />;
    default:
      return <UiIcon icon={BoxIcon} {...shared} />;
  }
}

/** True while a plugin page loads behind the list: unfinished icons leave the connections to it. */
export const IconLoadsPaused = createContext(false);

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
  // An icon at hand skips the fallback glyph, so coming back to the list does not flash every card.
  const [loadedSrc, setLoadedSrc] = useState<string | null>(() => {
    const url = parseSafeIconUrl(src);
    return url !== null && isIconAtHand(url) ? url : null;
  });
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const containerRef = useRef<HTMLSpanElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const loadSrcRef = useRef(loadSrc);
  loadSrcRef.current = loadSrc;
  const safeSyncUrl = parseSafeIconUrl(src);
  const resolvedAsyncUrl =
    !safeSyncUrl && loadSrcKey && asyncUrl?.key === loadSrcKey ? asyncUrl.url : null;
  const safeUrl = safeSyncUrl ?? resolvedAsyncUrl;
  const needsViewportGate =
    size === "card" &&
    (isRemoteCatalogIconUrl(safeSyncUrl) || (!safeSyncUrl && Boolean(loadSrcKey)));
  const [isNearViewport, setIsNearViewport] = useState(() => !needsViewportGate);
  const [slotGrantedFor, setSlotGrantedFor] = useState<string | null>(null);
  const releaseSlotRef = useRef<(() => void) | null>(null);
  const paused = useContext(IconLoadsPaused);
  const category = categories?.[0] ?? "tools";
  const glyphSize = size === "detail" ? 24 : size === "sidebar" ? 12 : 16;

  useEffect(() => {
    if (!needsViewportGate) {
      setIsNearViewport(true);
      return;
    }
    if (isNearViewport) return;
    return observeElementNearViewport(containerRef.current, () => {
      setIsNearViewport(true);
    });
  }, [needsViewportGate, isNearViewport]);

  useEffect(() => {
    if (!isNearViewport || safeSyncUrl || !loadSrcKey || !loadSrcRef.current) return;
    let cancelled = false;
    let releaseSlot: (() => void) | null = null;
    releaseSlot = acquireCatalogIconSlot(() => {
      if (cancelled || !loadSrcRef.current) {
        releaseSlot?.();
        return;
      }
      void loadSrcRef
        .current()
        .then(
          (result) => {
            if (cancelled) return;
            const safe = parseSafeIconUrl(result);
            if (safe) setAsyncUrl({ key: loadSrcKey, url: safe });
          },
          () => {
            // Keep category glyph fallback when icon loading fails.
          },
        )
        .finally(() => {
          releaseSlot?.();
          releaseSlot = null;
        });
    });
    return () => {
      cancelled = true;
      releaseSlot?.();
      releaseSlot = null;
    };
  }, [isNearViewport, safeSyncUrl, loadSrcKey]);

  const needsImageSlot =
    size === "card" &&
    safeUrl !== null &&
    isRemoteCatalogIconUrl(safeUrl) &&
    safeUrl !== failedSrc &&
    safeUrl !== loadedSrc;

  useEffect(() => {
    if (paused && needsImageSlot) {
      // Clearing the source cancels the request; unmounting alone can leave it running.
      imgRef.current?.removeAttribute("src");
      setSlotGrantedFor(null);
    }
    if (paused || !needsImageSlot || !isNearViewport || !safeUrl) {
      releaseSlotRef.current?.();
      releaseSlotRef.current = null;
      return;
    }
    let cancelled = false;
    const release = acquireCatalogIconSlot(() => {
      if (cancelled) {
        release();
        return;
      }
      setSlotGrantedFor(safeUrl);
    });
    releaseSlotRef.current = release;
    return () => {
      cancelled = true;
      release();
      if (releaseSlotRef.current === release) {
        releaseSlotRef.current = null;
      }
    };
  }, [paused, needsImageSlot, isNearViewport, safeUrl]);

  useEffect(() => {
    if (!safeUrl || safeUrl === failedSrc || safeUrl === loadedSrc) return;
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0) {
      releaseSlotRef.current?.();
      releaseSlotRef.current = null;
      keepLoadedIcon(safeUrl);
      setLoadedSrc(safeUrl);
    }
  }, [safeUrl, failedSrc, loadedSrc, slotGrantedFor]);

  const shouldTryImage =
    safeUrl !== null &&
    safeUrl !== failedSrc &&
    (!needsImageSlot || (isNearViewport && slotGrantedFor === safeUrl));
  const isImageLoaded = shouldTryImage && loadedSrc === safeUrl;

  const sizeClass =
    size === "detail" ? css.iconDetail : size === "sidebar" ? css.iconSidebar : css.iconCard;

  return (
    <span
      ref={containerRef}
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
          onLoad={() => {
            releaseSlotRef.current?.();
            releaseSlotRef.current = null;
            keepLoadedIcon(safeUrl);
            setLoadedSrc(safeUrl);
          }}
          onError={() => {
            releaseSlotRef.current?.();
            releaseSlotRef.current = null;
            setFailedSrc(safeUrl);
          }}
        />
      )}
    </span>
  );
}

export function ExtensionHeartIcon({
  filled,
  size = 12,
}: {
  readonly filled: boolean;
  readonly size?: number;
}): ReactNode {
  return <UiIcon icon={HeartIcon} size={size} weight={filled ? "Bold" : "Linear"} />;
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
  readonly archived?: boolean | undefined;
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
  archived = false,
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
              <ExtensionHeartIcon filled={liked} size={12} />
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
          <ExtensionHeartIcon filled={false} size={12} />
        </span>
        <span className={css.likeCount}>{formattedLikes}</span>
      </span>
    )
  ) : null;

  const categorySegment = primaryCategory !== undefined && (
    <span className={`${css.metaSegment} ${css.metaCategory}`}>
      <span className={css.metaCategoryIcon} aria-hidden="true">
        <CategoryGlyph category={primaryCategoryKey} size={12} strokeWidth={1.7} />
      </span>
      <span>{primaryCategory}</span>
    </span>
  );

  const isFeatured = layout === "featured";
  const metaLine = (primaryCategory !== undefined ||
    trimmedAuthor !== undefined ||
    versionSummary !== undefined ||
    formattedDownloads !== null ||
    likeNode !== null) && (
    <div className={css.metaLine} title={metaTitle}>
      {categorySegment}
      {!isFeatured && trimmedAuthor && (
        <span className={`${css.metaSegment} ${css.metaAuthor}`}>{trimmedAuthor}</span>
      )}
      {!isFeatured && versionNode}
      {downloadsNode}
      {likeNode}
    </div>
  );

  return (
    <article
      className={css.card}
      data-web-extension={cardKey}
      data-extension-id={extensionId}
      data-card-kind={cardKind}
      data-layout={layout}
      data-install-state={installState}
      data-archived={archived ? "true" : undefined}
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
      <div className={css.cardHeader}>
        <ExtensionIcon
          src={iconUrl}
          loadSrc={loadIcon}
          loadSrcKey={loadIconKey}
          categories={categories}
          size="card"
        />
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
      </div>

      {trimmedDescription !== "" && (
        <p className={css.cardDescription} title={trimmedDescription}>
          {trimmedDescription}
        </p>
      )}

      {attention !== undefined && (
        <div className={css.cardAttention} data-tone={attention.tone} role="alert">
          <IconWarningTriangleOutlineRegular size={13} className={css.cardAttentionIcon} />
          <span>{attention.text}</span>
        </div>
      )}

      <div className={css.cardFooter}>
        <div className={css.cardMetaSlot}>{metaLine}</div>
        <div className={css.cardAction} onClick={stopBubble} onKeyDown={stopBubble}>
          {update?.action}
          {secondaryAction}
          {actionControl}
        </div>
      </div>
    </article>
  );
}

/** Small check icon helper for the "Installed" button on Marketplace items. */
export function InstalledCheckIcon(): ReactNode {
  return <IconCheckOutlineRegular size={13} />;
}
