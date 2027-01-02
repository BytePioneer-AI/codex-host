/** Preview, diff comparison, and opt-in install modal for a curated Role catalog entry. */
import { useEffect, useState, type ReactNode } from "react";
import clsx from "clsx";
import { ROLE_LIKES_MAX_PER_ROLE } from "@codexhost/shared-contracts/roles";
import type { AgentRole, RoleCatalogEntry } from "@codexhost/shared-contracts";
import {
  Button,
  Modal,
  ROLE_ACCENT_SWATCHES,
  RoleAvatar,
  RoleBadgeGlyph,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { GitHubMarkIcon, HeartIcon, isGitHubProfileUrl } from "./RoleCatalogCard.tsx";
import { RoleHarnessIcon } from "./RoleHarnessIcon.tsx";
import type { RoleCatalogComparison } from "./role-diff.ts";
import css from "./RolesPage.module.css";

export interface RoleCatalogPreviewModalProps {
  readonly entry: RoleCatalogEntry | null;
  readonly name: string;
  readonly description: string;
  readonly existingRole: AgentRole | undefined;
  readonly comparison: RoleCatalogComparison | null;
  readonly recommendedHarnessLabel?: string | undefined;
  readonly recommendedHarnessInstalled?: boolean;
  readonly fallbackHarnessLabel: string;
  readonly likes: number;
  readonly myLikes: number;
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly onInstall: (entry: RoleCatalogEntry) => void;
  readonly onCustomize: (entry: RoleCatalogEntry) => void;
  readonly onSaveAsCopy: (entry: RoleCatalogEntry, existing: AgentRole) => void;
  readonly onLike: (slug: string) => void;
  readonly t: TranslateNS<"codexhostRoles">;
}

export function RoleCatalogPreviewModal({
  entry,
  name,
  description,
  existingRole,
  comparison,
  recommendedHarnessLabel,
  recommendedHarnessInstalled = true,
  fallbackHarnessLabel,
  likes,
  myLikes,
  busy,
  onClose,
  onInstall,
  onCustomize,
  onSaveAsCopy,
  onLike,
  t,
}: RoleCatalogPreviewModalProps): ReactNode {
  const showDiffOption = existingRole !== undefined && comparison !== null && comparison.hasChanges;
  const [viewMode, setViewMode] = useState<"diff" | "full">("full");

  useEffect(() => {
    setViewMode(showDiffOption ? "diff" : "full");
  }, [entry?.slug, showDiffOption]);

  const hasProfileChanges =
    comparison !== null &&
    (comparison.nameChanged ||
      comparison.descriptionChanged ||
      comparison.avatarChanged ||
      comparison.accentColorChanged);

  return (
    <Modal
      open={entry !== null}
      dismissible={!busy}
      onClose={() => {
        if (!busy) onClose();
      }}
      title={entry === null ? "" : name}
      closeLabel={t("editor.close")}
      className={css.catalogModal}
      contentClassName={css.catalogModalContent}
      footer={
        entry === null ? null : existingRole !== undefined ? (
          <>
            <Button variant="outline" size="sm" disabled={busy} onClick={onClose}>
              {t("cancel")}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => onSaveAsCopy(entry, existingRole)}
            >
              {t("catalog.saveAsCopy")}
            </Button>
            <Button variant="primary" size="sm" disabled={busy} onClick={() => onInstall(entry)}>
              {busy ? t("catalog.adding") : t("catalog.overwrite")}
            </Button>
          </>
        ) : (
          <>
            <Button variant="outline" size="sm" disabled={busy} onClick={onClose}>
              {t("cancel")}
            </Button>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => onCustomize(entry)}>
              {t("catalog.customize")}
            </Button>
            <Button variant="primary" size="sm" disabled={busy} onClick={() => onInstall(entry)}>
              {busy ? t("catalog.adding") : t("catalog.addAction")}
            </Button>
          </>
        )
      }
    >
      {entry !== null && (
        <div className={css.previewBody}>
          <div className={css.previewIdentity}>
            <RoleAvatar
              avatar={entry.avatar}
              accentColor={entry.accentColor}
              size={52}
              shape="squircle"
              fallback={<RoleBadgeGlyph size={24} />}
            />
            <div className={css.previewHeading}>
              <div className={css.previewTags}>
                <span className={css.previewSlug}>@{entry.slug}</span>
                {entry.official && (
                  <span className={css.previewOfficial}>{t("catalog.official")}</span>
                )}
                {entry.recommendedHarnessId && recommendedHarnessLabel && (
                  <span className={css.previewRecommended}>
                    <RoleHarnessIcon harnessId={entry.recommendedHarnessId} size={12} />
                    <span>
                      {recommendedHarnessInstalled || existingRole !== undefined
                        ? t("catalog.recommended", { harness: recommendedHarnessLabel })
                        : t("catalog.recommendedFallback", {
                            harness: recommendedHarnessLabel,
                            fallback: fallbackHarnessLabel,
                          })}
                    </span>
                  </span>
                )}
                {existingRole !== undefined && comparison !== null && !comparison.hasChanges && (
                  <span className={css.upToDateChip}>{t("catalog.upToDate")}</span>
                )}
              </div>
              <p className={css.previewDescription}>{description}</p>
              <div className={css.previewMetaRow}>
                {entry.authorUrl ? (
                  <a
                    href={entry.authorUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={css.previewLink}
                  >
                    {isGitHubProfileUrl(entry.authorUrl) && <GitHubMarkIcon size={12} />}
                    <span>
                      {isGitHubProfileUrl(entry.authorUrl)
                        ? entry.author
                        : t("catalog.byAuthor", { author: entry.author })}
                    </span>
                    <span aria-hidden="true">↗</span>
                  </a>
                ) : (
                  <span className={css.previewAuthor}>
                    {t("catalog.byAuthor", { author: entry.author })}
                  </span>
                )}
                {entry.sourceUrl && (
                  <a
                    href={entry.sourceUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={css.previewLink}
                  >
                    {t("catalog.source")} ↗
                  </a>
                )}
                <button
                  type="button"
                  className={clsx(
                    css.previewLikeButton,
                    myLikes > 0 && css.previewLikeButtonActive,
                  )}
                  disabled={myLikes >= ROLE_LIKES_MAX_PER_ROLE}
                  title={
                    myLikes >= ROLE_LIKES_MAX_PER_ROLE
                      ? t("catalog.likeMaxed", {
                          myLikes: String(myLikes),
                          maxLikes: String(ROLE_LIKES_MAX_PER_ROLE),
                        })
                      : t("catalog.likeHint", {
                          myLikes: String(myLikes),
                          maxLikes: String(ROLE_LIKES_MAX_PER_ROLE),
                        })
                  }
                  onClick={() => onLike(entry.slug)}
                >
                  <HeartIcon filled={myLikes > 0} size={12} />
                  <span>{likes}</span>
                  {myLikes > 0 && (
                    <span className={css.previewLikeRatio}>
                      {myLikes}/{ROLE_LIKES_MAX_PER_ROLE}
                    </span>
                  )}
                </button>
              </div>
            </div>
          </div>

          {existingRole !== undefined && (
            <div className={css.existsNotice}>
              {t("catalog.existsNotice", { name: existingRole.name })}
            </div>
          )}

          {showDiffOption &&
            viewMode === "diff" &&
            hasProfileChanges &&
            existingRole &&
            comparison && (
              <div className={css.profileDiffBox} data-role-profile-diff="">
                <div className={css.profileDiffHeader}>{t("catalog.profileChanges")}</div>
                <div className={css.profileDiffRows}>
                  {comparison.nameChanged && (
                    <div className={css.profileDiffRow}>
                      <span className={css.profileDiffKey}>{t("editor.name")}</span>
                      <div className={css.profileDiffValues}>
                        <span className={css.diffOldText}>{existingRole.name}</span>
                        <span className={css.diffArrow} aria-hidden="true">
                          →
                        </span>
                        <span className={css.diffNewText}>{name}</span>
                      </div>
                    </div>
                  )}
                  {comparison.descriptionChanged && (
                    <div className={css.profileDiffRow}>
                      <span className={css.profileDiffKey}>{t("editor.description")}</span>
                      <div className={css.profileDiffValues}>
                        <span className={css.diffOldText}>{existingRole.description}</span>
                        <span className={css.diffArrow} aria-hidden="true">
                          →
                        </span>
                        <span className={css.diffNewText}>{description}</span>
                      </div>
                    </div>
                  )}
                  {comparison.avatarChanged && (
                    <div className={css.profileDiffRow}>
                      <span className={css.profileDiffKey}>{t("editor.portrait")}</span>
                      <div className={css.profileDiffValues}>
                        <RoleAvatar
                          avatar={existingRole.avatar}
                          size={26}
                          shape="squircle"
                          fallback={<RoleBadgeGlyph size={14} />}
                        />
                        <span className={css.diffArrow} aria-hidden="true">
                          →
                        </span>
                        <RoleAvatar
                          avatar={entry.avatar}
                          size={26}
                          shape="squircle"
                          fallback={<RoleBadgeGlyph size={14} />}
                        />
                      </div>
                    </div>
                  )}
                  {comparison.accentColorChanged && (
                    <div className={css.profileDiffRow}>
                      <span className={css.profileDiffKey}>{t("editor.accent")}</span>
                      <div className={css.profileDiffValues}>
                        <span className={css.diffSwatchItem}>
                          <span
                            className={css.diffSwatchDot}
                            style={{ background: ROLE_ACCENT_SWATCHES[existingRole.accentColor] }}
                          />
                          <span className={css.diffOldText}>
                            {t(`accent.${existingRole.accentColor}`)}
                          </span>
                        </span>
                        <span className={css.diffArrow} aria-hidden="true">
                          →
                        </span>
                        <span className={css.diffSwatchItem}>
                          <span
                            className={css.diffSwatchDot}
                            style={{ background: ROLE_ACCENT_SWATCHES[entry.accentColor] }}
                          />
                          <span className={css.diffNewText}>
                            {t(`accent.${entry.accentColor}`)}
                          </span>
                        </span>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}

          <div className={css.previewInstructionsBox}>
            <div className={css.previewInstructionsHeader}>
              <div className={css.previewInstructionsTitleGroup}>
                <span className={css.previewInstructionsLabel}>{t("card.instructionsLabel")}</span>
                {showDiffOption && comparison && comparison.instructionsChanged && (
                  <span className={css.diffStats}>
                    {comparison.addedLines > 0 && (
                      <span className={css.diffStatAdd}>+{comparison.addedLines}</span>
                    )}
                    {comparison.removedLines > 0 && (
                      <span className={css.diffStatRemove}>-{comparison.removedLines}</span>
                    )}
                  </span>
                )}
              </div>
              {showDiffOption ? (
                <div className={css.diffModeTabs} role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={viewMode === "diff"}
                    className={clsx(
                      css.diffModeButton,
                      viewMode === "diff" && css.diffModeButtonActive,
                    )}
                    data-role-diff-tab="diff"
                    onClick={() => setViewMode("diff")}
                  >
                    {t("catalog.diffTab")}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={viewMode === "full"}
                    className={clsx(
                      css.diffModeButton,
                      viewMode === "full" && css.diffModeButtonActive,
                    )}
                    data-role-diff-tab="full"
                    onClick={() => setViewMode("full")}
                  >
                    {t("catalog.fullTab")}
                  </button>
                </div>
              ) : (
                <span className={css.previewChip}>{t("card.markdownBadge")}</span>
              )}
            </div>

            {showDiffOption && viewMode === "diff" && comparison ? (
              comparison.instructionsChanged ? (
                <div className={css.diffScroll} data-role-instructions-diff="">
                  {comparison.rows.map((row, index) =>
                    row.type === "collapsed" ? (
                      <div key={`c-${String(index)}`} className={css.diffCollapsedRow}>
                        <span>{t("catalog.diffCollapsed", { count: String(row.count) })}</span>
                      </div>
                    ) : (
                      <div
                        key={`l-${String(index)}`}
                        className={clsx(
                          css.diffLine,
                          row.type === "added" && css.diffLineAdded,
                          row.type === "removed" && css.diffLineRemoved,
                        )}
                      >
                        <span className={css.diffLineNum} aria-hidden="true">
                          {row.type === "added"
                            ? (row.newLine ?? "")
                            : row.type === "removed"
                              ? (row.oldLine ?? "")
                              : (row.newLine ?? "")}
                        </span>
                        <span className={css.diffMarker} aria-hidden="true">
                          {row.type === "added" ? "+" : row.type === "removed" ? "-" : " "}
                        </span>
                        <span className={css.diffCode}>{row.text || " "}</span>
                      </div>
                    ),
                  )}
                </div>
              ) : (
                <div className={css.diffUnchangedNote}>{t("catalog.diffNoInstructionChanges")}</div>
              )
            ) : (
              <pre className={css.previewInstructionsText}>{entry.instructions}</pre>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}
