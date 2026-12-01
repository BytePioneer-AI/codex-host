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
  IconRightUpOutlineRegular,
  IconShieldOutlineRegular,
  IconTrashOutlineRegular,
  IconWarningTriangleOutlineRegular,
  Modal,
  Switch,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  compareExtensionVersions,
  resolveLocalizedExtensionText,
  type HostExtensionCatalogEntry,
  type HostExtensionChangelogEntry,
  type HostExtensionListItem,
} from "@codexhost/shared-contracts";
import {
  backendStateLabel,
  catalogCapabilities,
  categoryLabelForLocale,
  deriveHostCapabilityBadges,
  derivePlatformBadge,
  formatPositiveExtensionCount,
  hasHostCatalogUpdate,
  hostDescription,
  hostDisplayName,
  isHostToggleBlocked,
  itemCapabilities,
  itemTargets,
  parseSafeHttpUrl,
  resolveHostIconUrl,
  resolveOptionalLocalizedText,
  resolveScreenshotSources,
  type ExtensionLocale,
  type HostExtensionValidItem,
  type Translate,
} from "./web-extensions-helpers.ts";
import { ExtensionIcon, WebExtensionPlatformBadge } from "./WebExtensionCard.tsx";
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
  readonly t: Translate;
  readonly onClose: () => void;
  readonly onToggle: (item: HostExtensionListItem, enabled: boolean) => void;
  readonly onInstallMarket: (entry: HostExtensionCatalogEntry) => void;
  readonly onUpdate: (item: HostExtensionValidItem, entry: HostExtensionCatalogEntry) => void;
  readonly onUninstall: (item: HostExtensionListItem) => void;
  readonly onOpenPage: (item: HostExtensionValidItem) => void;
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
  const rootRef = useRef<HTMLDivElement | null>(null);
  const total = screenshots.length;
  const src = screenshots[activeIndex];
  const multi = total > 1;

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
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
    document.body,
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
  t,
  onClose,
  onToggle,
  onInstallMarket,
  onUpdate,
  onUninstall,
  onOpenPage,
}: WebExtensionDetailModalProps): ReactNode {
  const [confirmingUninstall, setConfirmingUninstall] = useState(false);
  const [activeScreenshot, setActiveScreenshot] = useState<number | null>(null);
  const [fallbackScreenshots, setFallbackScreenshots] = useState<ReadonlySet<number>>(
    () => new Set(),
  );
  const [activeTab, setActiveTab] = useState<DetailViewTab>("overview");

  const targetSignature =
    target === null ? "" : `host:${target.item?.id ?? target.catalog?.id ?? ""}`;
  const isInstalledTarget = target?.item !== undefined;
  const screenshotSources =
    open && target !== null ? resolveScreenshotSources(target.item, target.catalog) : [];
  const screenshotSourcesSignature = screenshotSources.map((source) => source.src).join("\0");

  useEffect(() => {
    setConfirmingUninstall(false);
  }, [targetSignature, open, isInstalledTarget]);

  useEffect(() => {
    setActiveScreenshot(null);
    setActiveTab("overview");
  }, [targetSignature, open]);

  useEffect(() => {
    setFallbackScreenshots(new Set());
  }, [screenshotSourcesSignature, open]);

  if (!open || target === null) return null;

  const item = target.item;
  const catalogEntry = target.catalog;
  const validItem = item?.state === "valid" ? item : undefined;

  const displayName = item
    ? hostDisplayName(item, locale, catalogEntry)
    : catalogEntry
      ? resolveLocalizedExtensionText(catalogEntry.name, locale)
      : "";

  const iconUrl = resolveHostIconUrl(item, catalogEntry);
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

  const screenshots = screenshotSources.map((source, idx) =>
    fallbackScreenshots.has(idx) && source.fallbackSrc ? source.fallbackSrc : source.src,
  );
  const handleScreenshotError = (idx: number): void => {
    const source = screenshotSources[idx];
    if (!source?.fallbackSrc || fallbackScreenshots.has(idx)) return;
    setFallbackScreenshots((prev) => {
      if (prev.has(idx)) return prev;
      const next = new Set(prev);
      next.add(idx);
      return next;
    });
  };
  const clampedScreenshotIndex =
    activeScreenshot !== null && activeScreenshot < screenshots.length ? activeScreenshot : null;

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
  const targets = validItem ? itemTargets(validItem) : (catalogEntry?.targets ?? []);
  const platformBadge = derivePlatformBadge(targets, t);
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
  const canOpenPage = Boolean(validItem && validItem.enabled && validItem.manifest.page);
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
              <ExtensionIcon src={iconUrl} categories={categories} size="detail" />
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
                      <WebExtensionPlatformBadge badge={platformBadge} />
                    </div>
                    {platformBadge.kind === "desktop" && (
                      <p className={css.platformNotice}>
                        {t("extensions.platform.desktopOnlyNotice")}
                      </p>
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
                </div>
              </div>
            </div>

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

          <div className={css.actionBar}>
            <div className={css.actionGroup}>
              {!isInstalled && catalogEntry && (
                <>
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={controlsDisabled}
                    aria-busy={pendingAction === "install"}
                    onClick={() => onInstallMarket(catalogEntry)}
                  >
                    {t(
                      pendingAction === "install" ? "extensions.installing" : "extensions.install",
                    )}
                  </Button>
                  {catalogEntry.trustTier === "community" && (
                    <span className={css.communityNote}>{t("extensions.communityNotice")}</span>
                  )}
                </>
              )}

              {item && (
                <>
                  {updateAvailable && catalogEntry && validItem && (
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={controlsDisabled}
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

                  {canOpenPage && validItem && (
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

                  <Switch
                    label={displayName}
                    checked={item.enabled}
                    disabled={controlsDisabled || toggleBlocked}
                    title={toggleBlocked ? t("extensions.toggleBlockedInvalid") : undefined}
                    onChange={(next) => onToggle(item, next)}
                  />
                </>
              )}

              {isInstalled &&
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
                    {screenshotSources.map((source, idx) => (
                      <button
                        key={source.src}
                        type="button"
                        className={css.thumb}
                        aria-pressed={clampedScreenshotIndex === idx}
                        aria-label={t("extensions.screenshotPreviewLabel", {
                          index: String(idx + 1),
                          total: String(screenshots.length),
                        })}
                        onClick={() => setActiveScreenshot(idx)}
                      >
                        <img
                          src={screenshots[idx]}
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
          onSelect={setActiveScreenshot}
          onImageError={handleScreenshotError}
          onClose={() => setActiveScreenshot(null)}
        />
      )}
    </Modal>
  );
}
