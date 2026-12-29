/** Viewer bar title slot: Artifact Switcher menu (main stage) and IME-guarded inline rename input. */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AltArrowDownIcon } from "@solar-icons/react/linear";
import type { ArtifactKind, ArtifactSummary } from "@codexhost/shared-contracts/artifacts";
import {
  Menu,
  observeComposition,
  UiIcon,
  type MenuEntry,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { artifactFormatExtensionBadge, artifactKindIcon } from "../artifact-format.ts";
import kindCss from "../artifact-kind.module.css";
import type { ArtifactsTranslate } from "../locales.ts";
import css from "./ArtifactViewerBar.module.css";

export interface ArtifactBarTitleProps {
  readonly artifactId: string;
  readonly title: string;
  readonly kind: ArtifactKind;
  readonly entryPath?: string | undefined;
  readonly surface: "sidebar" | "main" | "sheet";
  readonly isDeleted: boolean;
  readonly renaming: boolean;
  readonly switcherItems?: readonly ArtifactSummary[] | undefined;
  readonly onSwitchArtifact?: ((artifactId: string) => void) | undefined;
  readonly onStartRename: () => void;
  readonly onCancelRename: () => void;
  readonly onCommitRename: (nextTitle: string) => Promise<void>;
  readonly t: ArtifactsTranslate;
}

export function ArtifactBarTitle({
  artifactId,
  title,
  kind,
  entryPath,
  surface,
  isDeleted,
  renaming,
  switcherItems,
  onSwitchArtifact,
  onStartRename,
  onCancelRename,
  onCommitRename,
  t,
}: ArtifactBarTitleProps): ReactNode {
  const [titleDraft, setTitleDraft] = useState(title);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);

  useEffect(() => {
    setTitleDraft(title);
  }, [title]);

  useEffect(() => {
    if (!renaming) return;
    const input = titleInputRef.current;
    if (input === null) return;
    input.focus();
    input.select();
    const guard = observeComposition(input.ownerDocument);
    compositionRef.current = guard;
    return () => {
      guard.dispose();
      if (compositionRef.current === guard) compositionRef.current = null;
    };
  }, [renaming]);

  const commit = async (): Promise<void> => {
    const trimmed = titleDraft.trim();
    if (trimmed.length === 0 || trimmed === title) {
      setTitleDraft(title);
      onCancelRename();
      return;
    }
    await onCommitRename(trimmed);
  };

  const canSwitch =
    (surface === "main" || surface === "sidebar") &&
    onSwitchArtifact !== undefined &&
    switcherItems !== undefined &&
    switcherItems.length > 1;

  const switcherMenuItems = useMemo<readonly MenuEntry[]>(() => {
    if (!canSwitch || switcherItems === undefined) return [];
    return switcherItems.map((item) => ({
      id: item.id,
      label: item.title,
      value: t("version.label", { version: item.headVersion }),
      icon: (
        <span className={kindCss.mark} data-artifact-kind={item.kind} aria-hidden="true">
          {artifactKindIcon(item.kind, 11)}
        </span>
      ),
    }));
  }, [canSwitch, switcherItems, t]);

  const formatBadge = useMemo(
    () => (entryPath ? artifactFormatExtensionBadge(entryPath) : null),
    [entryPath],
  );

  if (renaming) {
    return (
      <input
        ref={titleInputRef}
        type="text"
        className={css.titleInput}
        value={titleDraft}
        aria-label={t("action.rename")}
        onChange={(event) => setTitleDraft(event.currentTarget.value)}
        onBlur={() => void commit()}
        onKeyDown={(event) => {
          if (compositionRef.current?.guards(event.nativeEvent) || event.nativeEvent.isComposing) {
            return;
          }
          if (event.key === "Enter") {
            event.preventDefault();
            void commit();
          } else if (event.key === "Escape") {
            event.preventDefault();
            setTitleDraft(title);
            onCancelRename();
          }
        }}
      />
    );
  }

  if (canSwitch) {
    return (
      <Menu
        open={switcherOpen}
        onClose={() => setSwitcherOpen(false)}
        items={switcherMenuItems}
        selectedId={artifactId}
        align="start"
        portal
        compact
        onSelect={(nextId) => {
          if (nextId !== artifactId) onSwitchArtifact?.(nextId);
        }}
        anchor={
          <button
            type="button"
            className={css.switcherTrigger}
            title={title}
            aria-label={t("action.switchArtifact")}
            aria-expanded={switcherOpen}
            onClick={() => setSwitcherOpen((prev) => !prev)}
          >
            <span className={kindCss.mark} data-artifact-kind={kind} aria-hidden="true">
              {artifactKindIcon(kind, 12)}
            </span>
            <span className={css.titleText}>{title}</span>
            {formatBadge !== null && (
              <span className={kindCss.formatBadge} data-artifact-format-badge={formatBadge}>
                {formatBadge}
              </span>
            )}
            <span className={css.chevron} aria-hidden="true">
              <UiIcon icon={AltArrowDownIcon} size={12} />
            </span>
          </button>
        }
      />
    );
  }

  return (
    <button
      type="button"
      className={css.switcherTrigger}
      title={title}
      disabled={isDeleted}
      onClick={() => {
        if (!isDeleted) onStartRename();
      }}
    >
      <span className={kindCss.mark} data-artifact-kind={kind} aria-hidden="true">
        {artifactKindIcon(kind, 12)}
      </span>
      <span className={css.titleText}>{title}</span>
      {formatBadge !== null && (
        <span className={kindCss.formatBadge} data-artifact-format-badge={formatBadge}>
          {formatBadge}
        </span>
      )}
    </button>
  );
}
