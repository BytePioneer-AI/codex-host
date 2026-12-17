/** Unified detail modal for installed Host extensions and Marketplace catalog entries. */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  Button,
  IconCheckCircleFillRegular,
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCloseOutlineRegular,
  IconDownloadOutlineRegular,
  IconInfoOutlineRegular,
  IconRightUpOutlineRegular,
  IconShieldOutlineRegular,
  IconTrashOutlineRegular,
  IconWarningTriangleOutlineRegular,
  Modal,
  Switch,
  useBackDismiss,
  usePortalContainer,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  EXTENSION_LIKES_MAX_PER_EXTENSION,
  compareExtensionVersions,
  resolveLocalizedExtensionText,
  type HostExtensionCatalogEntry,
  type HostExtensionChangelogEntry,
  type HostExtensionListItem,
  type JsonObject,
} from "@codexhost/shared-contracts";
import {
  webExtensionsMediaResolver,
  webExtensionsTransport,
  type ExtensionsHostKind,
  type ExtensionsMediaResolver,
  type ExtensionsTransport,
} from "./extensions-host-adapter.ts";
import {
  backendStateLabel,
  catalogCapabilities,
  categoryLabelForLocale,
  deriveHostCapabilityBadges,
  derivePlatformBadge,
  formatExtensionCount,
  formatPositiveExtensionCount,
  hasHostCatalogUpdate,
  hostDescription,
  hostDisplayName,
  isHostToggleBlocked,
  itemCapabilities,
  itemTargets,
  parseSafeHttpUrl,
  resolveExtensionDeprecation,
  resolveOptionalLocalizedText,
  type ExtensionLocale,
  type HostExtensionValidItem,
  type Translate,
} from "./web-extensions-helpers.ts";
import {
  ExtensionHeartIcon,
  ExtensionIcon,
  WebExtensionPlatformBadge,
} from "./WebExtensionCard.tsx";
import { WebExtensionMarkdown } from "./WebExtensionMarkdown.tsx";
import { WebExtensionSettingsForm } from "./WebExtensionSettingsForm.tsx";
import css from "./WebExtensionDetailModal.module.css";

export type ExtensionPendingAction = "install" | "update" | "toggle" | "uninstall";

export interface DetailModalTarget {
  readonly item?: HostExtensionListItem | undefined;
  readonly catalog?: HostExtensionCatalogEntry | undefined;
}

export interface WebExtensionDetailModalProps {
  readonly open: boolean;
  readonly target: DetailModalTarget | null;
  readonly pendingAction: ExtensionPendingAction | null;
  readonly globalBusy: boolean;
  readonly feedback: {
    readonly tone: "success" | "warning" | "danger";
    readonly text: string;
  } | null;
  readonly locale: ExtensionLocale;
  readonly host?: ExtensionsHostKind | undefined;
  readonly transport?:
    Pick<ExtensionsTransport, "settingsGet" | "settingsSet" | "classifyError"> | undefined;
  readonly media?: ExtensionsMediaResolver | undefined;
  readonly canInstall?: boolean | undefined;
  readonly canUninstall?: boolean | undefined;
  readonly hasCustomSettingsPage?: ((extensionId: string) => boolean) | undefined;
  readonly onOpenCustomSettingsPage?: ((extensionId: string) => void) | undefined;
  readonly onSettingsSaved?:
    ((extensionId: string, values: JsonObject, revision: number) => void) | undefined;
  readonly t: Translate;
  readonly onClose: () => void;
  readonly onToggle: (item: HostExtensionListItem, enabled: boolean) => void;
  readonly onInstallMarket: (entry: HostExtensionCatalogEntry) => void;
  readonly onUpdate: (item: HostExtensionValidItem, entry: HostExtensionCatalogEntry) => void;
  readonly onUninstall: (item: HostExtensionListItem) => void;
  readonly onOpenPage?: ((item: HostExtensionValidItem) => void) | undefined;
  readonly likes?: number | undefined;
  readonly myLikes?: number | undefined;
  readonly onLike?: ((extensionId: string) => void) | undefined;
  readonly catalogById?: ReadonlyMap<string, HostExtensionCatalogEntry> | undefined;
  readonly onSelectExtension?: ((extensionId: string) => void) | undefined;
}

const MARKDOWN_CLASSES = {
  root: css.markdown,
  paragraph: css.mdParagraph,
  h3: css.mdH3,
  h4: css.mdH4,
  h5: css.mdH5,
  list: css.mdList,
  orderedList: css.mdOrderedList,
  code: css.mdCode,
  pre: css.mdPre,
  quote: css.mdQuote,
  link: css.mdLink,
} as const;

function deepActiveElement(doc: Document): Element | null {
  let active: Element | null = doc.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active;
}

function ScreenshotLightbox({
  screenshots,
  activeIndex,
  displayName,
  t,
  onSelect,
  onImageError,
  onClose,
}: {
  readonly screenshots: readonly string[];
  readonly activeIndex: number;
  readonly displayName: string;
  readonly t: Translate;
  readonly onSelect: (index: number) => void;
  readonly onImageError?: ((index: number) => void) | undefined;
  readonly onClose: () => void;
}): ReactNode {
  const portalContainer = usePortalContainer();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const total = screenshots.length;
  const src = screenshots[activeIndex];
  const multi = total > 1;
  useBackDismiss(rootRef, src !== undefined, onClose);

  useEffect(() => {
    const active = deepActiveElement(document);
    const previous = active instanceof HTMLElement ? active : null;
    rootRef.current?.focus();
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      } else if (event.key === "ArrowLeft" && total > 1) {
        event.preventDefault();
        event.stopPropagation();
        onSelect((activeIndex - 1 + total) % total);
      } else if (event.key === "ArrowRight" && total > 1) {
        event.preventDefault();
        event.stopPropagation();
        onSelect((activeIndex + 1) % total);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      if (previous?.isConnected) previous.focus();
    };
  }, [activeIndex, onClose, onSelect, total]);

  if (src === undefined) return null;

  return createPortal(
    <div
      ref={rootRef}
      tabIndex={-1}
      className={css.lightbox}
      role="dialog"
      aria-modal="true"
      aria-label={t("extensions.screenshotsTitle")}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <img
        src={src}
        alt={t("extensions.screenshotAlt", { name: displayName, index: String(activeIndex + 1) })}
        className={css.lightboxImage}
        onError={() => onImageError?.(activeIndex)}
      />
      <button
        type="button"
        className={`${css.lightboxBtn} ${css.lightboxClose}`}
        aria-label={t("extensions.closePreview")}
        title={t("extensions.closePreview")}
        onClick={onClose}
      >
        <IconCloseOutlineRegular size={16} />
      </button>
      {multi && (
        <>
          <button
            type="button"
            className={`${css.lightboxBtn} ${css.lightboxNav} ${css.lightboxPrev}`}
            aria-label={t("extensions.previousScreenshot")}
            title={t("extensions.previousScreenshot")}
            onClick={() => onSelect((activeIndex - 1 + total) % total)}
          >
            <IconChevronLeftOutlineRegular size={18} />
          </button>
          <button
            type="button"
            className={`${css.lightboxBtn} ${css.lightboxNav} ${css.lightboxNext}`}
            aria-label={t("extensions.nextScreenshot")}
            title={t("extensions.nextScreenshot")}
            onClick={() => onSelect((activeIndex + 1) % total)}
          >
            <IconChevronRightOutlineRegular size={18} />
          </button>
          <span className={css.lightboxCount}>
            {activeIndex + 1} / {total}
          </span>
        </>
      )}
    </div>,
    portalContainer,
  );
}

type DetailViewTab = "overview" | "changelog";

function formatReleaseDate(publishedAt: string | undefined): string | null {
  if (!publishedAt) return null;
  const time = Date.parse(publishedAt);
  if (!Number.isFinite(time)) return null;
  return new Date(time).toISOString().slice(0, 10);
}

function resolveReleaseState(
  entry: HostExtensionChangelogEntry,
  installedVersion: string | undefined,
): "new" | "current" | "older" {
  if (!installedVersion) return "older";
  const cmp = compareExtensionVersions(entry.version, installedVersion);
  if (cmp > 0) return "new";
  if (cmp < 0) return "older";
  const normalize = (value: string) => value.trim().replace(/^v/iu, "").toLowerCase();
  return normalize(entry.version) === normalize(installedVersion) ? "current" : "older";
}

export function WebExtensionDetailModal({
  open,
  target,
  pendingAction,
  globalBusy,
  feedback,
  locale,
  host = "web",
  transport = webExtensionsTransport,
  media = webExtensionsMediaResolver,
  canInstall = true,
  canUninstall = true,
  hasCustomSettingsPage,
  onOpenCustomSettingsPage,
  onSettingsSaved,
  t,
  onClose,
  onToggle,
  onInstallMarket,
  onUpdate,
  onUninstall,
  onOpenPage,
  likes,
  myLikes = 0,
  onLike,
  catalogById,
  onSelectExtension,
}: WebExtensionDetailModalProps): ReactNode {
  const [confirmingUninstall, setConfirmingUninstall] = useState(false);
  const [activeScreenshotKey, setActiveScreenshotKey] = useState<string | null>(null);
  const [fallbackScreenshots, setFallbackScreenshots] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [asyncScreenshots, setAsyncScreenshots] = useState<Readonly<Record<string, string>>>({});
  const [activeTab, setActiveTab] = useState<DetailViewTab>("overview");
  const [likePopSeq, setLikePopSeq] = useState(0);
  const [likeFloat, setLikeFloat] = useState<{
    readonly seq: number;
    readonly label: string;
  } | null>(null);
  const likeSeqRef = useRef(0);
  const prevLikeTargetRef = useRef<{ readonly key: string; readonly myLikes: number }>({
    key: "",
    myLikes: 0,
  });

  const targetSignature =
    target === null ? "" : `host:${target.item?.id ?? target.catalog?.id ?? ""}`;
  const isInstalledTarget = target?.item !== undefined;
  const screenshotItems =
    open && target !== null ? media.resolveScreenshots(target.item, target.catalog) : [];
  const screenshotItemsRef = useRef(screenshotItems);
  screenshotItemsRef.current = screenshotItems;
  const screenshotSourcesSignature = screenshotItems
    .map((source) => `${source.key}:${source.src ?? ""}`)
    .join("\0");

  useEffect(() => {
    setConfirmingUninstall(false);
  }, [targetSignature, open, isInstalledTarget]);

  useEffect(() => {
    setActiveScreenshotKey(null);
    setActiveTab("overview");
    setLikePopSeq(0);
    setLikeFloat(null);
    prevLikeTargetRef.current = { key: targetSignature, myLikes };
  }, [targetSignature, open]);

  useEffect(() => {
    if (prevLikeTargetRef.current.key === targetSignature) {
      if (myLikes > prevLikeTargetRef.current.myLikes) {
        const nextSeq = likeSeqRef.current + 1;
        likeSeqRef.current = nextSeq;
        setLikePopSeq(nextSeq);
        setLikeFloat({
          seq: nextSeq,
          label: `${myLikes}/${EXTENSION_LIKES_MAX_PER_EXTENSION}`,
        });
      } else if (myLikes < prevLikeTargetRef.current.myLikes) {
        setLikeFloat(null);
      }
    }
    prevLikeTargetRef.current = { key: targetSignature, myLikes };
  }, [targetSignature, myLikes]);

  useEffect(() => {
    if (likeFloat === null) return;
    const timer = window.setTimeout(() => {
      setLikeFloat((current) => (current?.seq === likeFloat.seq ? null : current));
    }, 920);
    return () => {
      window.clearTimeout(timer);
    };
  }, [likeFloat]);

  useEffect(() => {
    setFallbackScreenshots(new Set());
    setAsyncScreenshots({});
  }, [screenshotSourcesSignature, open]);

  useEffect(() => {
    if (!open) return;
    const pending = screenshotItemsRef.current.filter(
      (item) => item.src === undefined && typeof item.load === "function",
    );
    if (pending.length === 0) return;
    let cancelled = false;
    for (const entry of pending) {
      void entry.load?.().then(
        (resolved) => {
          if (cancelled || !resolved) return;
          setAsyncScreenshots((prev) =>
            prev[entry.key] === resolved ? prev : { ...prev, [entry.key]: resolved },
          );
        },
        () => {
          // Ignore individual screenshot load failures.
        },
      );
    }
    return () => {
      cancelled = true;
    };
  }, [open, screenshotSourcesSignature]);

  if (!open || target === null) return null;

  const item = target.item;
  const catalogEntry = target.catalog;
  const validItem = item?.state === "valid" ? item : undefined;

  const displayName = item
    ? hostDisplayName(item, locale, catalogEntry)
    : catalogEntry
      ? resolveLocalizedExtensionText(catalogEntry.name, locale)
      : "";

  const iconUrl = media.resolveIconSync(item, catalogEntry);
  const loadCatalogIcon =
    !iconUrl && catalogEntry && media.loadCatalogIcon
      ? () => media.loadCatalogIcon!(catalogEntry)
      : undefined;
  const loadCatalogIconKey =
    loadCatalogIcon && catalogEntry ? `${catalogEntry.id}@${catalogEntry.version}` : undefined;
  const categories = validItem?.manifest.categories ?? catalogEntry?.categories;
  const author = validItem?.manifest.author ?? catalogEntry?.author;

  const installedVersion = validItem?.manifest.version;
  const catalogVersion = catalogEntry?.version;
  const updateAvailable = hasHostCatalogUpdate(item, catalogEntry);
  const changelog = catalogEntry?.changelog ?? [];
  const hasChangelog = changelog.length > 0;
  const currentTab: DetailViewTab = hasChangelog ? activeTab : "overview";

  const repositoryUrl = parseSafeHttpUrl(
    validItem?.manifest.repository ?? catalogEntry?.repository,
  );
  const formattedStars = formatPositiveExtensionCount(catalogEntry?.stars);
  const formattedDownloads = formatPositiveExtensionCount(catalogEntry?.downloads);
  const rawLikes = likes ?? catalogEntry?.likes;
  const normalizedLikes =
    typeof rawLikes === "number" && Number.isFinite(rawLikes) && rawLikes >= 0
      ? Math.floor(rawLikes)
      : 0;
  const showDetailLike =
    catalogEntry !== undefined && (onLike !== undefined || normalizedLikes > 0);
  const formattedLikes = formatExtensionCount(normalizedLikes);
  const detailLiked = myLikes > 0;
  const detailLikeMaxed = myLikes >= EXTENSION_LIKES_MAX_PER_EXTENSION;
  const detailLikeTooltip = onLike
    ? detailLikeMaxed
      ? t("extensions.likeMaxed", {
          myLikes: String(myLikes),
          maxLikes: String(EXTENSION_LIKES_MAX_PER_EXTENSION),
        })
      : t("extensions.likeHint", {
          myLikes: String(myLikes),
          maxLikes: String(EXTENSION_LIKES_MAX_PER_EXTENSION),
        })
    : t("extensions.likeCountLabel", { count: formattedLikes });

  const resolvedScreenshotEntries: {
    readonly key: string;
    readonly src: string;
    readonly fallbackSrc?: string | undefined;
  }[] = [];
  for (const source of screenshotItems) {
    const primary = source.src ?? asyncScreenshots[source.key];
    const effective =
      fallbackScreenshots.has(source.key) && source.fallbackSrc ? source.fallbackSrc : primary;
    if (effective) {
      resolvedScreenshotEntries.push({
        key: source.key,
        src: effective,
        fallbackSrc: source.fallbackSrc,
      });
    }
  }
  const screenshots = resolvedScreenshotEntries.map((entry) => entry.src);
  const handleScreenshotError = (idx: number): void => {
    const source = resolvedScreenshotEntries[idx];
    if (!source?.fallbackSrc || fallbackScreenshots.has(source.key)) return;
    setFallbackScreenshots((prev) => {
      if (prev.has(source.key)) return prev;
      const next = new Set(prev);
      next.add(source.key);
      return next;
    });
  };
  const activeScreenshotIndex =
    activeScreenshotKey !== null
      ? resolvedScreenshotEntries.findIndex((entry) => entry.key === activeScreenshotKey)
      : -1;
  const clampedScreenshotIndex = activeScreenshotIndex >= 0 ? activeScreenshotIndex : null;

  const rawDetails =
    resolveOptionalLocalizedText(validItem?.manifest.details, locale) ??
    resolveOptionalLocalizedText(catalogEntry?.details, locale) ??
    (item ? hostDescription(item, locale, catalogEntry) : null) ??
    (catalogEntry ? resolveOptionalLocalizedText(catalogEntry.description, locale) : null);

  const capabilities = validItem
    ? itemCapabilities(validItem)
    : catalogEntry
      ? catalogCapabilities(catalogEntry)
      : null;
  const deprecation = resolveExtensionDeprecation(catalogEntry, catalogById, locale, t);
  const targets = validItem ? itemTargets(validItem) : (catalogEntry?.targets ?? []);
  const platformBadge = derivePlatformBadge(targets, t);
  const platformIncompatible =
    platformBadge !== null && platformBadge.kind !== "both" && platformBadge.kind !== host;
  const capabilityBadges = deriveHostCapabilityBadges(capabilities, t);

  const statusBadge = (() => {
    if (!item) return null;
    if (item.state !== "valid") {
      return { label: t("extensions.state.error"), tone: "danger" as const };
    }
    if (item.backendState === "failed") {
      return { label: t("extensions.backend.failed"), tone: "danger" as const };
    }
    if (item.desktopConflictWith) {
      return { label: t("extensions.state.conflict"), tone: "warning" as const };
    }
    if (item.backendState === "starting") {
      return { label: t("extensions.backend.starting"), tone: "info" as const };
    }
    return item.enabled
      ? { label: t("extensions.enabled"), tone: "success" as const }
      : { label: t("extensions.disabled"), tone: "neutral" as const };
  })();

  const attentionMessages: { tone: "warning" | "danger"; text: string }[] = [];
  if (item && item.state !== "valid") {
    attentionMessages.push({
      tone: item.state === "incompatible" ? "warning" : "danger",
      text: item.error || t("extensions.manifestMissing"),
    });
  }
  if (validItem?.backendState === "failed") {
    attentionMessages.push({
      tone: "danger",
      text: validItem.backendError || t("extensions.backendFailedNotice"),
    });
  }
  if (validItem?.desktopConflictWith) {
    attentionMessages.push({
      tone: "warning",
      text: t("extensions.desktopConflictNotice", { other: validItem.desktopConflictWith }),
    });
  }

  const settingsSchema = validItem?.manifest.settingsSchema;
  const isInstalled = item !== undefined;
  const toggleBlocked = item ? isHostToggleBlocked(item) : false;
  const canOpenPage = Boolean(
    onOpenPage && validItem && validItem.enabled && validItem.manifest.page,
  );
  const canOpenCustomSettings = Boolean(
    onOpenCustomSettingsPage &&
    validItem &&
    validItem.enabled &&
    !validItem.manifest.page &&
    hasCustomSettingsPage?.(validItem.id),
  );
  const targetBusy = pendingAction !== null;
  const controlsDisabled = targetBusy || globalBusy;

  return (
    <Modal open={open} onClose={onClose} title={displayName} headless className={css.dialog}>
      <div
        className={css.surface}
        data-web-extension-detail={targetSignature}
        data-busy={targetBusy ? "true" : undefined}
      >
        <header className={css.header}>
          <div className={css.headerTop}>
            <div className={css.hero}>
              <ExtensionIcon
                src={iconUrl}
                loadSrc={loadCatalogIcon}
                loadSrcKey={loadCatalogIconKey}
                categories={categories}
                size="detail"
              />
              <div className={css.identity}>
                <div className={css.titleRow}>
                  <h2 className={css.title}>{displayName}</h2>
                  {catalogEntry && (
                    <span className={css.trustBadge} data-trust-tier={catalogEntry.trustTier}>
                      {catalogEntry.trustTier === "official" && (
                        <IconCheckCircleFillRegular size={11} />
                      )}
                      <span>
                        {t(
                          catalogEntry.trustTier === "official"
                            ? "extensions.trust.official"
                            : "extensions.trust.community",
                        )}
                      </span>
                    </span>
                  )}
                  {statusBadge && (
                    <span className={css.statusBadge} data-tone={statusBadge.tone}>
                      {statusBadge.label}
                    </span>
                  )}
                  {deprecation && (
                    <span className={css.deprecationBadge} data-deprecation-kind={deprecation.kind}>
                      {deprecation.badgeLabel}
                    </span>
                  )}
                  {updateAvailable &&
                    (hasChangelog ? (
                      <button
                        type="button"
                        className={`${css.updateChip} ${css.updateChipButton}`}
                        title={t("extensions.detailTabChangelog")}
                        onClick={() => setActiveTab("changelog")}
                      >
                        {t("extensions.updateAvailable")}
                      </button>
                    ) : (
                      <span className={css.updateChip}>{t("extensions.updateAvailable")}</span>
                    ))}
                </div>

                {platformBadge && (
                  <div>
                    <div className={css.platformRow}>
                      <span>{t("extensions.platform.label")}</span>
                      <WebExtensionPlatformBadge
                        badge={platformBadge}
                        incompatible={platformIncompatible}
                      />
                    </div>
                    {host === "web" && platformBadge.kind === "desktop" && (
                      <p className={css.platformNotice}>
                        {t("extensions.platform.desktopOnlyNotice")}
                      </p>
                    )}
                    {host === "desktop" && platformBadge.kind === "web" && (
                      <p className={css.platformNotice}>{t("extensions.platform.webOnlyNotice")}</p>
                    )}
                  </div>
                )}

                {capabilityBadges.length > 0 && (
                  <div className={css.capabilityChips}>
                    {capabilityBadges.map((badge) => (
                      <span
                        key={badge.kind}
                        className={css.capabilityChip}
                        data-capability={badge.kind}
                      >
                        {badge.label}
                      </span>
                    ))}
                  </div>
                )}

                <div className={css.metaRow}>
                  {author && (
                    <span className={css.author}>{t("extensions.authorBy", { author })}</span>
                  )}
                  {installedVersion ? (
                    <span className={css.version}>
                      {updateAvailable && catalogVersion
                        ? `v${installedVersion.replace(/^v/u, "")} → v${catalogVersion.replace(/^v/u, "")}`
                        : `v${installedVersion.replace(/^v/u, "")}`}
                    </span>
                  ) : (
                    catalogVersion && (
                      <span className={css.version}>v{catalogVersion.replace(/^v/u, "")}</span>
                    )
                  )}
                  {categories && categories.length > 0 && (
                    <div className={css.categories}>
                      {categories.map((cat) => (
                        <span key={cat} className={css.categoryChip}>
                          {categoryLabelForLocale(cat, locale)}
                        </span>
                      ))}
                    </div>
                  )}
                  {repositoryUrl && (
                    <a
                      href={repositoryUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={css.repoLink}
                      title={repositoryUrl}
                    >
                      <span>{t("extensions.githubRepo")}</span>
                      {formattedStars && (
                        <span className={css.repoStars}>· ★ {formattedStars}</span>
                      )}
                      <IconRightUpOutlineRegular size={11} />
                    </a>
                  )}
                  {formattedDownloads && (
                    <span
                      className={css.downloads}
                      title={t("extensions.downloadsLabel", { count: formattedDownloads })}
                    >
                      <IconDownloadOutlineRegular size={12} />
                      <span>{formattedDownloads}</span>
                    </span>
                  )}
                  {showDetailLike && catalogEntry && !onLike && (
                    <span
                      className={css.metaLikesStatic}
                      aria-label={detailLikeTooltip}
                      title={detailLikeTooltip}
                      data-detail-like-count={catalogEntry.id}
                    >
                      <span className={css.likeHeart}>
                        <ExtensionHeartIcon filled={false} size={12} />
                      </span>
                      <span className={css.likeCount}>{formattedLikes}</span>
                    </span>
                  )}
                </div>
              </div>
            </div>

            <div className={css.headerActions}>
              {showDetailLike && catalogEntry && onLike && (
                <span className={css.likeWrap}>
                  <button
                    type="button"
                    className={`${css.likeButton} ${detailLiked ? css.likeButtonActive : ""} ${detailLikeMaxed ? css.likeButtonMaxed : ""}`}
                    aria-label={t("extensions.likeAria", {
                      name: displayName,
                      myLikes: String(myLikes),
                      maxLikes: String(EXTENSION_LIKES_MAX_PER_EXTENSION),
                    })}
                    aria-disabled={detailLikeMaxed ? "true" : undefined}
                    title={detailLikeTooltip}
                    data-detail-like-button={catalogEntry.id}
                    data-liked={detailLiked ? "true" : undefined}
                    data-like-maxed={detailLikeMaxed ? "true" : undefined}
                    data-my-likes={String(myLikes)}
                    onClick={() => {
                      if (!detailLikeMaxed) onLike(catalogEntry.id);
                    }}
                  >
                    <span
                      key={likePopSeq}
                      className={
                        likePopSeq > 0 ? `${css.likeHeart} ${css.likeHeartPop}` : css.likeHeart
                      }
                    >
                      <ExtensionHeartIcon filled={detailLiked} size={14} />
                    </span>
                    <span className={css.likeCount}>{formattedLikes}</span>
                  </button>
                  {likeFloat !== null && (
                    <span
                      key={likeFloat.seq}
                      className={css.likeFloat}
                      aria-hidden="true"
                      data-detail-like-float={catalogEntry.id}
                    >
                      {likeFloat.label}
                    </span>
                  )}
                </span>
              )}

              <button
                type="button"
                className={css.closeButton}
                aria-label={t("extensions.close")}
                title={t("extensions.close")}
                onClick={onClose}
              >
                <IconCloseOutlineRegular size={15} />
              </button>
            </div>
          </div>

          <div className={css.actionBar}>
            <div className={css.actionGroup}>
              {!isInstalled && catalogEntry && (
                <>
                  <Button
                    variant={deprecation ? "outline" : "primary"}
                    size="sm"
                    disabled={controlsDisabled || !canInstall}
                    aria-busy={pendingAction === "install"}
                    onClick={() => onInstallMarket(catalogEntry)}
                  >
                    {t(
                      pendingAction === "install" ? "extensions.installing" : "extensions.install",
                    )}
                  </Button>
                </>
              )}

              {item && (
                <>
                  {updateAvailable && catalogEntry && validItem && (
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={controlsDisabled || !canInstall}
                      aria-busy={pendingAction === "update"}
                      onClick={() => onUpdate(validItem, catalogEntry)}
                    >
                      {pendingAction === "update"
                        ? t("extensions.updating")
                        : t("extensions.updateToVersion", {
                            version: catalogEntry.version.replace(/^v/u, ""),
                          })}
                    </Button>
                  )}

                  {canOpenPage && validItem && onOpenPage && (
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={controlsDisabled}
                      onClick={() => {
                        onClose();
                        onOpenPage(validItem);
                      }}
                    >
                      {t("extensions.page.open")}
                    </Button>
                  )}

                  {canOpenCustomSettings && validItem && onOpenCustomSettingsPage && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={controlsDisabled}
                      onClick={() => {
                        onClose();
                        onOpenCustomSettingsPage(validItem.id);
                      }}
                    >
                      {t("extensions.openExtensionSettings")}
                    </Button>
                  )}

                  <Switch
                    label={displayName}
                    checked={item.enabled}
                    disabled={controlsDisabled || toggleBlocked}
                    title={toggleBlocked ? t("extensions.toggleBlockedInvalid") : undefined}
                    onChange={(next) => onToggle(item, next)}
                  />
                </>
              )}

              {!isInstalled && catalogEntry && catalogEntry.trustTier === "community" && (
                <span className={css.communityNote}>{t("extensions.communityNotice")}</span>
              )}

              {isInstalled &&
                canUninstall &&
                item &&
                (confirmingUninstall ? (
                  <div className={css.confirmBox}>
                    <span className={css.confirmText}>
                      {t("extensions.uninstallConfirmPrompt")}
                    </span>
                    <Button
                      variant="outline"
                      size="sm"
                      className={css.dangerButton}
                      disabled={controlsDisabled}
                      aria-busy={pendingAction === "uninstall"}
                      onClick={() => onUninstall(item)}
                    >
                      {t(
                        pendingAction === "uninstall"
                          ? "extensions.uninstalling"
                          : "extensions.uninstallConfirm",
                      )}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={controlsDisabled}
                      onClick={() => setConfirmingUninstall(false)}
                    >
                      {t("extensions.cancel")}
                    </Button>
                  </div>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    className={css.dangerButton}
                    icon={<IconTrashOutlineRegular size={13} />}
                    disabled={controlsDisabled}
                    onClick={() => setConfirmingUninstall(true)}
                  >
                    {t("extensions.remove")}
                  </Button>
                ))}
            </div>

            {hasChangelog && (
              <div
                className={css.viewTabs}
                role="tablist"
                aria-label={t("extensions.detailTabsLabel")}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={currentTab === "overview"}
                  className={css.viewTab}
                  data-detail-tab="overview"
                  onClick={() => setActiveTab("overview")}
                >
                  {t("extensions.detailTabOverview")}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={currentTab === "changelog"}
                  className={css.viewTab}
                  data-detail-tab="changelog"
                  onClick={() => setActiveTab("changelog")}
                >
                  <span>{t("extensions.detailTabChangelog")}</span>
                  {updateAvailable && <span className={css.viewTabDot} aria-hidden="true" />}
                </button>
              </div>
            )}
          </div>
        </header>

        <div className={css.body}>
          {feedback && (
            <div
              className={css.inlineNotice}
              data-tone={feedback.tone}
              role={feedback.tone === "success" ? "status" : "alert"}
            >
              {feedback.text}
            </div>
          )}

          {attentionMessages.map((alert, idx) => (
            <div key={idx} className={css.alertBanner} data-tone={alert.tone} role="alert">
              <IconWarningTriangleOutlineRegular size={14} className={css.alertIcon} />
              <span>{alert.text}</span>
            </div>
          ))}

          {deprecation && (
            <div
              className={css.deprecationBanner}
              data-deprecation-kind={deprecation.kind}
              role="note"
            >
              <IconInfoOutlineRegular size={15} className={css.deprecationBannerIcon} />
              <div className={css.deprecationBannerBody}>
                <div className={css.deprecationBannerHeader}>
                  <span className={css.deprecationBannerTitle}>{deprecation.badgeLabel}</span>
                  {deprecation.since && (
                    <span className={css.deprecationSince}>
                      {t("extensions.deprecation.since", { since: deprecation.since })}
                    </span>
                  )}
                </div>
                <p className={css.deprecationBannerText}>{deprecation.detailNoticeText}</p>
                {deprecation.reasonText && (
                  <p className={css.deprecationBannerReason}>{deprecation.reasonText}</p>
                )}
                {deprecation.replacementEntry && onSelectExtension && (
                  <div className={css.deprecationBannerActions}>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => onSelectExtension(deprecation.replacementEntry!.id)}
                    >
                      {t("extensions.deprecation.viewReplacement", {
                        name: deprecation.replacementName ?? deprecation.replacementEntry.id,
                      })}
                    </Button>
                  </div>
                )}
              </div>
            </div>
          )}

          {currentTab === "changelog" ? (
            <section
              className={css.changelogList}
              role="tabpanel"
              aria-label={t("extensions.detailTabChangelog")}
            >
              {changelog.map((entry) => {
                const state = resolveReleaseState(entry, installedVersion);
                const dateLabel = formatReleaseDate(entry.publishedAt);
                const releaseUrl = parseSafeHttpUrl(entry.url);
                return (
                  <article
                    key={`${entry.version}-${entry.publishedAt ?? ""}`}
                    className={css.changelogItem}
                    data-release-state={state}
                  >
                    <header className={css.changelogItemHeader}>
                      <div className={css.changelogItemMeta}>
                        <span className={css.changelogVersion}>
                          v{entry.version.replace(/^v/u, "")}
                        </span>
                        {state === "new" && (
                          <span className={css.changelogBadge} data-tone="update">
                            {t("extensions.changelogNewBadge")}
                          </span>
                        )}
                        {state === "current" && (
                          <span className={css.changelogBadge} data-tone="current">
                            {t("extensions.changelogCurrentBadge")}
                          </span>
                        )}
                        {dateLabel && <time className={css.changelogDate}>{dateLabel}</time>}
                      </div>
                      {releaseUrl && (
                        <a
                          href={releaseUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className={css.changelogLink}
                          title={t("extensions.changelogViewRelease")}
                        >
                          <span>GitHub</span>
                          <IconRightUpOutlineRegular size={11} />
                        </a>
                      )}
                    </header>
                    <WebExtensionMarkdown content={entry.notes} classes={MARKDOWN_CLASSES} />
                  </article>
                );
              })}
            </section>
          ) : (
            <>
              {/* Declarative settings form for installed Host extensions */}
              {validItem && settingsSchema && settingsSchema.length > 0 && (
                <WebExtensionSettingsForm
                  extensionId={validItem.id}
                  enabled={validItem.enabled}
                  schema={settingsSchema}
                  locale={locale}
                  transport={transport}
                  onSettingsSaved={onSettingsSaved}
                  t={t}
                />
              )}

              {/* Safe-subset Markdown details or fallback description */}
              {rawDetails && (
                <section className={css.detailsSection}>
                  <WebExtensionMarkdown content={rawDetails} classes={MARKDOWN_CLASSES} />
                </section>
              )}

              {/* Screenshots gallery; clicking a thumbnail opens the floating viewport lightbox */}
              {screenshots.length > 0 && (
                <section className={css.screenshotsSection}>
                  <h3 className={css.sectionTitle}>{t("extensions.screenshotsTitle")}</h3>
                  <div className={css.galleryGrid}>
                    {resolvedScreenshotEntries.map((source, idx) => (
                      <button
                        key={source.key}
                        type="button"
                        className={css.thumb}
                        aria-pressed={activeScreenshotKey === source.key}
                        aria-label={t("extensions.screenshotPreviewLabel", {
                          index: String(idx + 1),
                          total: String(screenshots.length),
                        })}
                        onClick={() => setActiveScreenshotKey(source.key)}
                      >
                        <img
                          src={source.src}
                          alt={t("extensions.screenshotAlt", {
                            name: displayName,
                            index: String(idx + 1),
                          })}
                          loading="lazy"
                          onError={() => handleScreenshotError(idx)}
                        />
                      </button>
                    ))}
                  </div>
                </section>
              )}

              {/* Permissions, runtime capabilities, and trust notice */}
              <section className={css.trustCard}>
                <div className={css.trustHeader}>
                  <IconShieldOutlineRegular size={14} />
                  <h3 className={css.sectionTitle}>{t("extensions.trust.title")}</h3>
                </div>
                <p className={css.trustDescription}>{t("extensions.trust.nativeSummary")}</p>
                <div className={css.capabilityChips}>
                  {capabilities?.hasPage && (
                    <span className={css.capabilityChip}>{t("extensions.badge.page")}</span>
                  )}
                  {capabilities?.hasWidget && (
                    <span className={css.capabilityChip}>{t("extensions.badge.widget")}</span>
                  )}
                  {capabilities?.hasWeb && (
                    <span className={css.capabilityChip}>{t("extensions.capability.webUi")}</span>
                  )}
                  {capabilities?.hasDesktop && (
                    <span className={css.capabilityChip}>
                      {t("extensions.capability.desktopUi")}
                    </span>
                  )}
                  {capabilities?.hasBackend && (
                    <span className={css.capabilityChip}>
                      {validItem
                        ? t("extensions.capability.backendWithState", {
                            state: backendStateLabel(validItem.backendState, t),
                          })
                        : t("extensions.capability.backend")}
                    </span>
                  )}
                </div>
                {validItem && (
                  <p className={css.sourceLine}>
                    ID: <code>{validItem.id}</code>
                    {" · "}SHA-256: <code>{validItem.digest.slice(0, 12)}…</code>
                  </p>
                )}
              </section>
            </>
          )}
        </div>
      </div>

      {clampedScreenshotIndex !== null && (
        <ScreenshotLightbox
          screenshots={screenshots}
          activeIndex={clampedScreenshotIndex}
          displayName={displayName}
          t={t}
          onSelect={(idx) => setActiveScreenshotKey(resolvedScreenshotEntries[idx]?.key ?? null)}
          onImageError={handleScreenshotError}
          onClose={() => setActiveScreenshotKey(null)}
        />
      )}
    </Modal>
  );
}
