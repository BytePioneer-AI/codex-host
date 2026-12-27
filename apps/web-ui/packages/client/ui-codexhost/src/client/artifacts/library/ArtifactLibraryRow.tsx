/** Single virtualized row inside the global Artifacts library rail. */
import { memo, type ReactNode } from "react";
import clsx from "clsx";
import { Delete02Icon, RotateLeft01Icon } from "@hugeicons/core-free-icons";
import type { ArtifactSummary } from "@codexhost/shared-contracts/artifacts";
import { Button, Tag, UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import {
  artifactKindIcon,
  formatArtifactBytes,
  formatArtifactRelativeTime,
} from "../artifact-format.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import css from "./ArtifactsLibraryPage.module.css";

export interface ArtifactLibraryRowProps {
  readonly item: ArtifactSummary;
  readonly isTrash: boolean;
  readonly isSelected: boolean;
  readonly isBusy: boolean;
  readonly onSelect: (item: ArtifactSummary) => void;
  readonly onRestore: (item: ArtifactSummary) => void;
  readonly onRequestPurge: (item: ArtifactSummary) => void;
  readonly t: ArtifactsTranslate;
}

export const ArtifactLibraryRow = memo(function ArtifactLibraryRow({
  item,
  isTrash,
  isSelected,
  isBusy,
  onSelect,
  onRestore,
  onRequestPurge,
  t,
}: ArtifactLibraryRowProps): ReactNode {
  return (
    <div
      role={isTrash ? undefined : "button"}
      tabIndex={isTrash ? undefined : 0}
      className={clsx(css.itemRow, isSelected && css.itemRowSelected)}
      data-artifact-library-item={item.id}
      onClick={() => onSelect(item)}
      onKeyDown={(event) => {
        if (isTrash) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onSelect(item);
        }
      }}
    >
      <div className={css.itemMain}>
        <span className={css.itemIcon} aria-hidden="true">
          {artifactKindIcon(item.kind, 15)}
        </span>
        <div className={css.itemBody}>
          <div className={css.itemTitleLine}>
            <span className={css.itemTitle} title={item.title}>
              {item.title}
            </span>
            <Tag tone={isSelected ? "info" : "neutral"}>
              {t("version.label", { version: item.headVersion })}
            </Tag>
          </div>
          {item.excerpt.length > 0 && <p className={css.itemExcerpt}>{item.excerpt}</p>}
          <div className={css.itemMeta}>
            <span>{formatArtifactRelativeTime(item.updatedAt, t)}</span>
            <span>{formatArtifactBytes(item.totalBytes)}</span>
          </div>
        </div>
      </div>

      {isTrash && (
        <div className={css.trashActions}>
          <Button
            variant="outline"
            size="sm"
            disabled={isBusy}
            icon={<UiIcon icon={RotateLeft01Icon} size={13} />}
            onClick={(event) => {
              event.stopPropagation();
              onRestore(item);
            }}
          >
            {t("action.restore")}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={isBusy}
            aria-label={t("action.purge")}
            icon={<UiIcon icon={Delete02Icon} size={14} />}
            onClick={(event) => {
              event.stopPropagation();
              onRequestPurge(item);
            }}
          />
        </div>
      )}
    </div>
  );
});
